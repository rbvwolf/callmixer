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
  keepAliveAudio: HTMLAudioElement | null;
  lastCsrcTimestamp: number;
  boundCsrc: number | null;
  cleanupListeners: () => void;
}

function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return AUDIO_LIMITS.DEFAULT_GAIN;
  return Math.min(AUDIO_LIMITS.MAX_GAIN, Math.max(AUDIO_LIMITS.MIN_GAIN, gain));
}

function configureSoftLimiter(limiter: DynamicsCompressorNode): void {
  limiter.threshold.value = -3;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private readonly mode: PlatformAudioMode;
  private readonly callbacks: AudioEngineCallbacks;
  private readonly tracks = new Map<string, ManagedTrackNode>();
  private readonly csrcPrefs = new Map<number, CsrcPreference>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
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
      keepAliveAudio,
      lastCsrcTimestamp: 0,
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

    node.slot.gain = clampGain(gain);
    node.slot.muted = Boolean(muted);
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
    ctx.addEventListener('statechange', () => {
      this.emitStatus();
    });
    this.ctx = ctx;
    this.emitStatus();
    return ctx;
  }

  private createKeepAliveAudio(stream: MediaStream): HTMLAudioElement | null {
    if (typeof document === 'undefined') return null;
    // Chromium requires a muted <audio> sink for remote WebRTC streams to pump audio frames.
    const audio = document.createElement('audio');
    this.callbacks.onKeepAliveElement?.(audio);
    audio.muted = true;
    audio.autoplay = true;
    audio.srcObject = stream;
    void audio.play().catch(() => {});
    return audio;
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
    let changed = false;

    for (const node of this.tracks.values()) {
      if (!node.receiver || typeof node.receiver.getContributingSources !== 'function') {
        continue;
      }
      const sources = node.receiver.getContributingSources();
      let dominant: RTCRtpContributingSource | null = null;

      for (const src of sources) {
        if (src.timestamp <= node.lastCsrcTimestamp) continue;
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

      let nextCsrc: number | null = null;
      let nextLevel = 0;
      if (dominant) {
        node.lastCsrcTimestamp = dominant.timestamp;
        nextCsrc = dominant.source;
        nextLevel = dominant.audioLevel ?? 0;
      }

      if (nextCsrc !== null && nextCsrc !== node.boundCsrc) {
        node.boundCsrc = nextCsrc;
        const pref = this.csrcPrefs.get(nextCsrc);
        node.slot.gain = pref ? pref.gain : AUDIO_LIMITS.DEFAULT_GAIN;
        node.slot.muted = pref ? pref.muted : false;
        this.applyGainRamp(node);
        changed = true;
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

  private applyGainRamp(node: ManagedTrackNode): void {
    if (!this.ctx) return;
    const target = node.slot.muted ? 0 : node.slot.gain;
    const now = this.ctx.currentTime;
    const param = node.gain.gain;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.setTargetAtTime(target, now, AUDIO_LIMITS.RAMP_TIME_CONSTANT_SEC);
  }

  private disconnectNode(node: ManagedTrackNode): void {
    try {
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
