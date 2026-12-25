import {
  AUDIO_LIMITS,
  type AudioEngineStatus,
  type AudioSlotState,
  type EngineStatusSnapshot,
  type PlatformAudioMode,
} from './types';

export interface AudioEngineCallbacks {
  onStatusChange?: (snapshot: EngineStatusSnapshot) => void;
  onSlotsUpdate?: (slots: AudioSlotState[]) => void;
  onKeepAliveElement?: (element: HTMLAudioElement) => void;
  onAudioContextCreated?: (ctx: AudioContext) => void;
}

export interface RegisterTrackParams {
  track: MediaStreamTrack;
  streamId: string;
  mid: string | null;
  pcId: string;
  receiver?: RTCRtpReceiver;
}

interface CsrcPreference {
  gain: number;
  muted: boolean;
}

interface ManagedTrackNode {
  slot: AudioSlotState;
  track: MediaStreamTrack;
  receiver: RTCRtpReceiver | null;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  limiter: DynamicsCompressorNode;
  analyser: AnalyserNode | null;
  analyserData: Uint8Array<ArrayBuffer> | null;
  keepAliveAudio: HTMLAudioElement | null;
  lastCsrcTimestamp: number;
  lastSourceSeenAt: number;
  boundCsrc: number | null;
  cleanupListeners: () => void;
}

export function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return AUDIO_LIMITS.DEFAULT_GAIN;
  return Math.min(AUDIO_LIMITS.MAX_GAIN, Math.max(AUDIO_LIMITS.MIN_GAIN, gain));
}

export function uiGainToAudioGain(uiGain: number): number {
  const clamped = clampGain(uiGain);
  if (clamped <= 0) return 0;
  if (clamped <= 1) {
    return Math.pow(clamped, 1.6);
  }
  return Math.pow(4, clamped - 1);
}

export function configureSoftLimiter(limiter: DynamicsCompressorNode): void {
  limiter.threshold.value = -1.5;
  limiter.knee.value = 3;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.12;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private readonly mode: PlatformAudioMode;
  private readonly callbacks: AudioEngineCallbacks;
  private readonly tracks = new Map<string, ManagedTrackNode>();
  private readonly csrcPrefs = new Map<number, CsrcPreference>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private preferredSinkId = '';
  private destroyed = false;

  constructor(options?: {
    mode?: PlatformAudioMode;
    callbacks?: AudioEngineCallbacks;
  }) {
    this.mode = options?.mode ?? 'multi-slot-csrc';
    this.callbacks = options?.callbacks ?? {};
  }

  getStatus(): AudioEngineStatus {
    if (this.destroyed) return 'closed';
    if (!this.ctx) return 'idle';
    return this.ctx.state;
  }

  getStatusSnapshot(): EngineStatusSnapshot {
    const status = this.getStatus();
    return {
      mode: this.mode,
      status,
      activeTrackCount: this.tracks.size,
      suspended: status === 'suspended',
    };
  }

  getSlotsSnapshot(): AudioSlotState[] {
    return Array.from(this.tracks.values(), (node) => ({ ...node.slot }));
  }

  hasTrack(trackId: string): boolean {
    return this.tracks.has(trackId);
  }

  setSinkId(sinkId: string): void {
    if (this.destroyed || typeof sinkId !== 'string') return;
    this.preferredSinkId = sinkId;
    if (this.ctx) {
      this.applySinkId(this.ctx, sinkId);
    }
  }

  getDiagnostics(): Record<string, unknown> {
    return {
      status: this.getStatus(),
      ctxState: this.ctx?.state ?? null,
      sampleRate: this.ctx?.sampleRate ?? null,
      sinkId: this.preferredSinkId || 'default',
      slots: Array.from(this.tracks.values(), (node) => ({
        mid: node.slot.mid,
        streamId: node.slot.streamId,
        remoteMuted: node.slot.remoteMuted,
        trackEnabled: node.track.enabled,
        trackMuted: node.track.muted,
        trackReadyState: node.track.readyState,
        keepAlivePaused: node.keepAliveAudio?.paused ?? null,
        keepAliveMuted: node.keepAliveAudio?.muted ?? null,
        gainSlot: node.slot.gain,
        gainParam: Number(node.gain.gain.value.toFixed(3)),
        muted: node.slot.muted,
        csrc: node.slot.csrc,
        rms: Number(this.measureAnalyserLevel(node).toFixed(4)),
      })),
    };
  }

  async resume(): Promise<AudioEngineStatus> {
    if (this.destroyed) return 'closed';
    if (!this.ctx) return 'idle';
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      try {
        await this.ctx.resume();
      } catch {
        // Autoplay policy may reject before a user gesture.
      }
    }
    this.resumeKeepAliveElements();
    this.emitStatus();
    return this.getStatus();
  }

  registerTrack(params: RegisterTrackParams): AudioSlotState | null {
    if (this.destroyed) return null;
    const { track, streamId, mid, pcId, receiver } = params;
    if (track.kind !== 'audio' || track.readyState === 'ended') return null;

    const existing = this.tracks.get(track.id);
    if (existing) {
      existing.slot.streamId = streamId;
      existing.slot.mid = mid;
      existing.slot.pcId = pcId;
      if (receiver) existing.receiver = receiver;
      this.emitSlots();
      return { ...existing.slot };
    }

    const ctx = this.ensureContext();
    if (!ctx) return null;

    const isolatedStream = new MediaStream([track]);
    const keepAliveAudio = this.createKeepAliveAudio(isolatedStream);

    const source = ctx.createMediaStreamSource(isolatedStream);
    const gain = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor();
    configureSoftLimiter(limiter);
    gain.gain.value = AUDIO_LIMITS.DEFAULT_GAIN;

    let analyser: AnalyserNode | null = null;
    let analyserData: Uint8Array<ArrayBuffer> | null = null;
    if (typeof ctx.createAnalyser === 'function') {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.2;
      analyserData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      source.connect(analyser);
    }

    source.connect(gain);
    gain.connect(limiter);
    limiter.connect(ctx.destination);

    const slot: AudioSlotState = {
      slotId: track.id,
      streamId,
      mid,
      pcId,
      csrc: null,
      audioLevel: 0,
      gain: AUDIO_LIMITS.DEFAULT_GAIN,
      muted: false,
      remoteMuted: track.muted,
    };

    const onEnded = (): void => {
      this.removeTrack(track.id);
    };
    const onMuteChange = (): void => {
      const node = this.tracks.get(track.id);
      if (!node) return;
      node.slot.remoteMuted = track.muted;
      this.emitSlots();
    };

    track.addEventListener('ended', onEnded);
    track.addEventListener('mute', onMuteChange);
    track.addEventListener('unmute', onMuteChange);

    const managed: ManagedTrackNode = {
      slot,
      track,
      receiver: receiver ?? null,
      source,
      gain,
      limiter,
      analyser,
      analyserData,
      keepAliveAudio,
      lastCsrcTimestamp: 0,
      lastSourceSeenAt: 0,
      boundCsrc: null,
      cleanupListeners: () => {
        track.removeEventListener('ended', onEnded);
        track.removeEventListener('mute', onMuteChange);
        track.removeEventListener('unmute', onMuteChange);
      },
    };

    this.tracks.set(track.id, managed);
    this.ensurePolling();
    if (ctx.state === 'suspended') {
      void this.resume();
    }

    this.emitStatus();
    this.emitSlots();
    return { ...slot };
  }

  setSlotGain(slotId: string, gain: number, muted: boolean): AudioSlotState | null {
    const node = this.tracks.get(slotId);
    if (!node || !this.ctx) return null;

    this.resumeNodeKeepAlive(node);
    const nextGain = clampGain(gain);
    const nextMuted = Boolean(muted);
    if (
      Math.abs(node.slot.gain - nextGain) < 0.0005 &&
      node.slot.muted === nextMuted
    ) {
      return { ...node.slot };
    }

    node.slot.gain = nextGain;
    node.slot.muted = nextMuted;
    this.applyGainRamp(node);
    this.emitSlots();
    return { ...node.slot };
  }

  setCsrcGain(csrc: number, gain: number, muted: boolean): void {
    const clamped = clampGain(gain);
    const nextMuted = Boolean(muted);

    if (clamped === AUDIO_LIMITS.DEFAULT_GAIN && !nextMuted) {
      this.csrcPrefs.delete(csrc);
    } else {
      this.csrcPrefs.set(csrc, { gain: clamped, muted: nextMuted });
    }

    let updated = false;
    for (const node of this.tracks.values()) {
      if (node.slot.csrc === csrc || node.boundCsrc === csrc) {
        this.resumeNodeKeepAlive(node);
        node.slot.gain = clamped;
        node.slot.muted = nextMuted;
        this.applyGainRamp(node);
        updated = true;
      }
    }
    if (updated) {
      this.emitSlots();
    }
  }

  resetAll(): void {
    this.csrcPrefs.clear();
    for (const node of this.tracks.values()) {
      node.slot.gain = AUDIO_LIMITS.DEFAULT_GAIN;
      node.slot.muted = false;
      this.applyGainRamp(node);
    }
    this.emitSlots();
  }

  removeTrack(trackId: string): void {
    const node = this.tracks.get(trackId);
    if (!node) return;

    this.tracks.delete(trackId);
    node.cleanupListeners();
    this.disconnectNode(node);

    if (this.tracks.size === 0) {
      this.stopPolling();
      if (this.ctx && this.ctx.state === 'running') {
        void this.ctx.suspend().catch(() => {});
      }
    }

    this.emitStatus();
    this.emitSlots();
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopPolling();
    this.csrcPrefs.clear();

    for (const node of this.tracks.values()) {
      node.cleanupListeners();
      this.disconnectNode(node);
    }
    this.tracks.clear();

    if (this.ctx && this.ctx.state !== 'closed') {
      try {
        await this.ctx.close();
      } catch {
        // Ignore close errors during tab teardown.
      }
    }
    this.ctx = null;
    this.emitStatus();
  }

  private ensureContext(): AudioContext | null {
    if (this.destroyed) return null;
    if (this.ctx) return this.ctx;

    const AudioCtx =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    const ctx = new AudioCtx({ latencyHint: 'interactive' });
    this.callbacks.onAudioContextCreated?.(ctx);
    if (this.preferredSinkId) {
      this.applySinkId(ctx, this.preferredSinkId);
    }
    ctx.addEventListener('statechange', () => {
      this.emitStatus();
    });
    this.ctx = ctx;
    this.emitStatus();
    return ctx;
  }

  private applySinkId(ctx: AudioContext, sinkId: string): void {
    const sinkable = ctx as AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    };
    if (typeof sinkable.setSinkId === 'function') {
      void sinkable.setSinkId(sinkId).catch(() => {});
    }
  }

  private createKeepAliveAudio(stream: MediaStream): HTMLAudioElement | null {
    if (typeof document === 'undefined') return null;
    // Chromium requires a muted <audio> sink for remote WebRTC streams to pump audio frames.
    const audio = document.createElement('audio');
    this.callbacks.onKeepAliveElement?.(audio);
    audio.muted = true;
    audio.volume = 0;
    audio.autoplay = true;
    audio.srcObject = stream;
    void audio.play().catch(() => {});
    return audio;
  }

  private resumeNodeKeepAlive(node: ManagedTrackNode): void {
    if (node.keepAliveAudio && node.keepAliveAudio.paused) {
      void node.keepAliveAudio.play().catch(() => {});
    }
  }

  private resumeKeepAliveElements(): void {
    for (const node of this.tracks.values()) {
      this.resumeNodeKeepAlive(node);
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer !== null || this.tracks.size === 0) return;
    this.pollTimer = setInterval(() => {
      this.pollContributingSources();
    }, AUDIO_LIMITS.CSRC_POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private pollContributingSources(): void {
    if (this.destroyed || this.tracks.size === 0) return;
    const now = Date.now();
    let changed = false;

    for (const node of this.tracks.values()) {
      if (!node.receiver) {
        continue;
      }

      const contributing =
        typeof node.receiver.getContributingSources === 'function'
          ? node.receiver.getContributingSources()
          : [];
      let picked = this.pickDominantSource(contributing, node.lastCsrcTimestamp);

      // Google Meet uses dedicated per-slot SSRC streams without CSRC headers.
      if (
        !picked.dominant &&
        this.mode !== 'single-mixed-csrc' &&
        typeof node.receiver.getSynchronizationSources === 'function'
      ) {
        const syncSources = node.receiver.getSynchronizationSources();
        picked = this.pickDominantSource(syncSources, node.lastCsrcTimestamp);
      }

      const dominant = picked.dominant;
      let nextCsrc: number | null = null;
      let nextLevel = 0;
      if (dominant) {
        node.lastCsrcTimestamp = picked.maxTimestamp;
        node.lastSourceSeenAt = now;
        nextCsrc = dominant.source;
        nextLevel =
          typeof dominant.audioLevel === 'number'
            ? dominant.audioLevel
            : this.measureAnalyserLevel(node);
      } else if (node.boundCsrc !== null && now - node.lastSourceSeenAt <= 500) {
        nextCsrc = node.boundCsrc;
        nextLevel = node.slot.remoteMuted ? 0 : this.measureAnalyserLevel(node);
      } else if (!node.slot.remoteMuted) {
        nextLevel = this.measureAnalyserLevel(node);
      }

      if (nextCsrc !== null && nextCsrc !== node.boundCsrc) {
        const previousBoundCsrc = node.boundCsrc;
        node.boundCsrc = nextCsrc;
        const pref = this.csrcPrefs.get(nextCsrc);
        if (pref) {
          node.slot.gain = pref.gain;
          node.slot.muted = pref.muted;
          this.applyGainRamp(node);
          changed = true;
        } else if (previousBoundCsrc !== null) {
          node.slot.gain = AUDIO_LIMITS.DEFAULT_GAIN;
          node.slot.muted = false;
          this.applyGainRamp(node);
          changed = true;
        }
      }

      if (node.slot.csrc !== nextCsrc || Math.abs(node.slot.audioLevel - nextLevel) > 0.005) {
        node.slot.csrc = nextCsrc;
        node.slot.audioLevel = nextLevel;
        changed = true;
      }
    }

    if (changed) {
      this.emitSlots();
    }
  }

  private isCsrcLocallyMuted(csrc: number): boolean {
    const pref = this.csrcPrefs.get(csrc);
    if (!pref) return false;
    return pref.muted || pref.gain <= AUDIO_LIMITS.MIN_GAIN;
  }

  private pickDominantSource(
    sources: ReadonlyArray<{ timestamp: number; source: number; audioLevel?: number }>,
    lastTimestamp: number,
  ): {
    dominant: { timestamp: number; source: number; audioLevel?: number } | null;
    maxTimestamp: number;
  } {
    let maxTimestamp = lastTimestamp;
    const fresh: Array<{ timestamp: number; source: number; audioLevel?: number }> = [];
    for (const src of sources) {
      if (src.timestamp <= lastTimestamp) continue;
      if (src.timestamp > maxTimestamp) {
        maxTimestamp = src.timestamp;
      }
      fresh.push(src);
    }
    if (fresh.length === 0) {
      return { dominant: null, maxTimestamp };
    }

    let pool = fresh;
    if (this.mode === 'single-mixed-csrc' && fresh.length > 1) {
      const activeSpeakers = fresh.filter(
        (src) => src.audioLevel === undefined || src.audioLevel >= 0.015,
      );
      if (activeSpeakers.length > 1) {
        const unmutedSpeakers = activeSpeakers.filter(
          (src) => !this.isCsrcLocallyMuted(src.source),
        );
        pool = unmutedSpeakers.length > 0 ? unmutedSpeakers : activeSpeakers;
      }
    }

    let dominant: { timestamp: number; source: number; audioLevel?: number } | null = null;
    for (const src of pool) {
      if (!dominant) {
        dominant = src;
        continue;
      }
      const srcLevel = src.audioLevel ?? 0;
      const domLevel = dominant.audioLevel ?? 0;
      if (srcLevel > domLevel || (srcLevel === domLevel && src.timestamp > dominant.timestamp)) {
        dominant = src;
      }
    }
    return { dominant, maxTimestamp };
  }

  private measureAnalyserLevel(node: ManagedTrackNode): number {
    if (!node.analyser || !node.analyserData) return 0;
    node.analyser.getByteTimeDomainData(node.analyserData);
    let sumSquares = 0;
    for (let i = 0; i < node.analyserData.length; i += 1) {
      const sample = ((node.analyserData[i] ?? 128) - 128) / 128;
      sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / node.analyserData.length);
    return Math.min(1, rms * 2.5);
  }

  private applyGainRamp(node: ManagedTrackNode): void {
    if (!this.ctx) return;
    const target = node.slot.muted ? 0 : uiGainToAudioGain(node.slot.gain);
    const now = this.ctx.currentTime;
    const param = node.gain.gain;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.setTargetAtTime(target, now, AUDIO_LIMITS.RAMP_TIME_CONSTANT_SEC);
  }

  private disconnectNode(node: ManagedTrackNode): void {
    try {
      node.analyser?.disconnect();
      node.source.disconnect();
      node.gain.disconnect();
      node.limiter.disconnect();
    } catch {
      // Ignore disconnect errors on already-torn-down nodes.
    }
    if (node.keepAliveAudio) {
      node.keepAliveAudio.pause();
      node.keepAliveAudio.srcObject = null;
      node.keepAliveAudio = null;
    }
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange?.(this.getStatusSnapshot());
  }

  private emitSlots(): void {
    this.callbacks.onSlotsUpdate?.(this.getSlotsSnapshot());
  }
}
