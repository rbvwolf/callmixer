import {
  AudioEngine,
  clampGain,
  configureSoftLimiter,
  uiGainToAudioGain,
} from '../core/audio-engine';
import { createMainBridge } from '../core/bridge';
import {
  AUDIO_LIMITS,
  type AudioEngineStatus,
  type AudioSlotState,
  type IsolatedToMainMessage,
  type PlatformAudioMode,
} from '../core/types';

const INSTALL_GUARD_KEY = '__CALLMIXER_MAIN_HOOK_V1__';
const IS_DEV = import.meta.env.DEV;

type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => unknown;

interface ExtendedWindow extends Window {
  HTMLMediaElement?: typeof HTMLMediaElement;
  HTMLIFrameElement?: typeof HTMLIFrameElement;
  MediaStream?: typeof MediaStream;
  MediaStreamTrack?: typeof MediaStreamTrack;
  AudioNode?: typeof AudioNode;
  AudioContext?: typeof AudioContext;
  AudioWorklet?: typeof AudioWorklet;
  AudioWorkletNode?: typeof AudioWorkletNode;
  MediaStreamAudioSourceNode?: typeof MediaStreamAudioSourceNode;
  MediaElementAudioSourceNode?: typeof MediaElementAudioSourceNode;
  MediaStreamTrackProcessor?: TrackProcessorCtor;
  RTCPeerConnection?: typeof RTCPeerConnection;
  webkitRTCPeerConnection?: typeof RTCPeerConnection;
  RTCRtpReceiver?: typeof RTCRtpReceiver;
}

interface TrackedHostMediaElement {
  getSrcObject: () => MediaProvider | null;
  getMuted: () => boolean;
  setMuted: (value: boolean) => void;
  getVolume: () => number;
  setVolume: (value: number) => void;
}

interface TrackedHostAudioSource {
  node: MediaStreamAudioSourceNode;
  stream: MediaStream;
}

function createAnalyserBuffer(size: number) {
  return new Float32Array(size);
}

interface SplicedWorkletChain {
  readonly slotId: string;
  readonly streamId: string;
  readonly csrc: number;
  readonly outputIndex: number;
  readonly gain: GainNode;
  readonly limiter: DynamicsCompressorNode;
  readonly analyser: AnalyserNode;
  readonly analyserBuffer: ReturnType<typeof createAnalyserBuffer>;
  readonly destinations: string[];
  uiGain: number;
  muted: boolean;
  audioLevel: number;
}

interface TrackedNetEqNode {
  readonly nodeId: number;
  readonly name: string;
  readonly node: AudioWorkletNode;
  readonly chains: Map<number, SplicedWorkletChain>;
}

function isRemoteAudioWorkletName(name: string): boolean {
  return name.toLowerCase().includes('neteq');
}

function detectAudioMode(hostname: string): PlatformAudioMode {
  return hostname === 'meet.google.com' ? 'multi-slot-csrc' : 'single-mixed-csrc';
}

function isMediaStreamLike(value: unknown): value is MediaStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as MediaStream).getAudioTracks === 'function'
  );
}

export default defineContentScript({
  matches: [
    'https://meet.google.com/*',
    'https://teams.microsoft.com/*',
    'https://teams.cloud.microsoft/*',
    'https://teams.live.com/*',
  ],
  runAt: 'document_start',
  world: 'MAIN',

  main() {
    const globalWin = window as unknown as Record<string, unknown>;
    if (globalWin[INSTALL_GUARD_KEY]) return;
    globalWin[INSTALL_GUARD_KEY] = true;

    const patchedWindows = new WeakSet<Window>();
    const internalKeepAliveElements = new WeakSet<HTMLMediaElement>();
    const internalAudioContexts = new WeakSet<AudioContext>();
    const silentStreamsByContext = new WeakMap<AudioContext, MediaStream>();
    const aliasedManagedTrackIds = new Set<string>();
    const trackedHostElements = new Map<HTMLMediaElement, TrackedHostMediaElement>();
    const virtualMutedState = new WeakMap<HTMLMediaElement, boolean>();
    const virtualVolumeState = new WeakMap<HTMLMediaElement, number>();
    const trackedHostAudioSources = new Set<TrackedHostAudioSource>();
    const suppressedHostAudioNodes = new WeakSet<AudioNode>();
    const trackedPeers = IS_DEV
      ? new Set<{
          pcId: string;
          pc: RTCPeerConnection;
          encodedInsertableStreams: boolean;
          configKeys: string[];
        }>()
      : null;
    const sinkIdElements = IS_DEV
      ? new Map<HTMLMediaElement, () => MediaProvider | null>()
      : null;
    const workletNodeNames = IS_DEV ? new Set<string>() : null;
    const workletNameByNode = IS_DEV ? new WeakMap<AudioNode, string>() : null;
    const trackedNetEqNodes = new Map<AudioNode, TrackedNetEqNode>();
    const workletChainsBySlotId = new Map<
      string,
      { node: AudioWorkletNode; chain: SplicedWorkletChain }
    >();
    const workletChainsByCsrc = new Map<
      number,
      { node: AudioWorkletNode; chain: SplicedWorkletChain }
    >();
    const workletCsrcPrefs = new Map<number, { gain: number; muted: boolean }>();
    const workletSlotPrefs = new Map<string, { gain: number; muted: boolean }>();
    let netEqNodeCounter = 0;
    let workletPollTimer: ReturnType<typeof setInterval> | null = null;

    const hookStats = IS_DEV
      ? {
          srcObjectHits: 0,
          srcObjectManagedHits: 0,
          streamCloneHits: 0,
          createMediaStreamSourceHits: 0,
          createMediaElementSourceHits: 0,
          mediaStreamAudioSourceNodeHits: 0,
          trackProcessorHits: 0,
          workletAddModuleHits: 0,
          workletNodeHits: 0,
          netEqConnectSplices: 0,
          sinkIdChanges: 0,
          ctxSinkIdChanges: 0,
          encodedStreamsHits: 0,
          pcCreated: 0,
        }
      : null;

    let silentTrackContext: AudioContext | null = null;
    let silentAudioTrack: MediaStreamTrack | null = null;
    let pcCounter = 0;

    let engine: AudioEngine;
    const bridge = createMainBridge(window);

    const isManagedTrackId = (trackId: string): boolean => {
      return engine.hasTrack(trackId) || aliasedManagedTrackIds.has(trackId);
    };

    const streamHasManagedAudio = (srcObject: MediaProvider | null): boolean => {
      if (!isMediaStreamLike(srcObject)) return false;
      return srcObject.getAudioTracks().some((t) => isManagedTrackId(t.id));
    };

    const getSilentStreamForContext = (ctx: AudioContext): MediaStream => {
      const cached = silentStreamsByContext.get(ctx);
      if (cached) return cached;
      const dest = ctx.createMediaStreamDestination();
      silentStreamsByContext.set(ctx, dest.stream);
      return dest.stream;
    };

    const getSilentAudioTrack = (): MediaStreamTrack | null => {
      if (silentAudioTrack && silentAudioTrack.readyState !== 'ended') {
        return silentAudioTrack;
      }
      const AudioCtx = window.AudioContext;
      if (typeof AudioCtx !== 'function') return null;
      if (!silentTrackContext || silentTrackContext.state === 'closed') {
        silentTrackContext = new AudioCtx();
        internalAudioContexts.add(silentTrackContext);
      }
      const dest = silentTrackContext.createMediaStreamDestination();
      silentAudioTrack = dest.stream.getAudioTracks()[0] ?? null;
      return silentAudioTrack;
    };

    const getWorkletSlotsSnapshot = (): AudioSlotState[] => {
      const slots: AudioSlotState[] = [];
      for (const { chain } of workletChainsBySlotId.values()) {
        slots.push({
          slotId: chain.slotId,
          streamId: chain.streamId,
          mid: String(chain.outputIndex),
          pcId: 'worklet',
          csrc: chain.csrc,
          audioLevel: chain.audioLevel,
          gain: chain.uiGain,
          muted: chain.muted,
          remoteMuted: false,
        });
      }
      return slots;
    };

    const getCombinedSlotsSnapshot = (): AudioSlotState[] => {
      if (workletChainsBySlotId.size > 0) {
        return getWorkletSlotsSnapshot();
      }
      return engine.getSlotsSnapshot();
    };

    const getEffectiveStatusSnapshot = () => {
      const base = engine.getStatusSnapshot();
      if (workletChainsBySlotId.size === 0) return base;

      let anyRunning = false;
      let anySuspended = false;
      for (const entry of trackedNetEqNodes.values()) {
        const state = entry.node.context.state;
        if (state === 'running') anyRunning = true;
        if (state === 'suspended') anySuspended = true;
      }
      const status: AudioEngineStatus = anyRunning
        ? 'running'
        : anySuspended
          ? 'suspended'
          : base.status;
      return {
        mode: base.mode,
        status,
        activeTrackCount: workletChainsBySlotId.size,
        suspended: status === 'suspended',
      };
    };

    const emitActiveSlots = (): void => {
      bridge.send({ type: 'AUDIO_SLOTS_UPDATE', slots: getCombinedSlotsSnapshot() });
    };

    const resumeWorkletContexts = (): void => {
      for (const entry of trackedNetEqNodes.values()) {
        if (entry.node.context.state === 'suspended') {
          void (entry.node.context as AudioContext).resume().catch(() => {});
        }
      }
    };

    const rampWorkletChain = (
      node: AudioWorkletNode,
      chain: SplicedWorkletChain,
      gain: number,
      muted: boolean,
    ): boolean => {
      const clamped = clampGain(gain);
      const nextMuted = Boolean(muted);
      if (
        Math.abs(chain.uiGain - clamped) < 0.0005 &&
        chain.muted === nextMuted
      ) {
        return false;
      }
      chain.uiGain = clamped;
      chain.muted = nextMuted;
      const target = nextMuted ? AUDIO_LIMITS.MIN_GAIN : uiGainToAudioGain(clamped);
      const now = node.context.currentTime;
      chain.gain.gain.cancelScheduledValues(now);
      chain.gain.gain.setValueAtTime(chain.gain.gain.value, now);
      chain.gain.gain.setTargetAtTime(
        target,
        now,
        AUDIO_LIMITS.RAMP_TIME_CONSTANT_SEC,
      );
      return true;
    };

    const applyWorkletSlotGain = (
      slotId: string,
      gain: number,
      muted: boolean,
    ): boolean => {
      const clamped = clampGain(gain);
      const nextMuted = Boolean(muted);
      if (clamped === AUDIO_LIMITS.DEFAULT_GAIN && !nextMuted) {
        workletSlotPrefs.delete(slotId);
      } else {
        workletSlotPrefs.set(slotId, { gain: clamped, muted: nextMuted });
      }

      const entry = workletChainsBySlotId.get(slotId);
      if (!entry) return false;
      if (rampWorkletChain(entry.node, entry.chain, clamped, nextMuted)) {
        emitActiveSlots();
      }
      return true;
    };

    const applyWorkletCsrcGain = (
      csrc: number,
      gain: number,
      muted: boolean,
    ): boolean => {
      const clamped = clampGain(gain);
      const nextMuted = Boolean(muted);
      if (clamped === AUDIO_LIMITS.DEFAULT_GAIN && !nextMuted) {
        workletCsrcPrefs.delete(csrc);
      } else {
        workletCsrcPrefs.set(csrc, { gain: clamped, muted: nextMuted });
      }

      const entry = workletChainsByCsrc.get(csrc);
      if (!entry) return false;
      if (rampWorkletChain(entry.node, entry.chain, clamped, nextMuted)) {
        emitActiveSlots();
      }
      return true;
    };

    const resetAllWorkletChains = (): void => {
      workletCsrcPrefs.clear();
      workletSlotPrefs.clear();
      let changed = false;
      for (const entry of workletChainsBySlotId.values()) {
        if (
          rampWorkletChain(
            entry.node,
            entry.chain,
            AUDIO_LIMITS.DEFAULT_GAIN,
            false,
          )
        ) {
          changed = true;
        }
      }
      if (changed) {
        emitActiveSlots();
      }
    };

    const measureWorkletRms = (chain: SplicedWorkletChain): number => {
      chain.analyser.getFloatTimeDomainData(chain.analyserBuffer);
      let sumSquares = 0;
      for (let i = 0; i < chain.analyserBuffer.length; i += 1) {
        const sample = chain.analyserBuffer[i] ?? 0;
        sumSquares += sample * sample;
      }
      return Math.sqrt(sumSquares / chain.analyserBuffer.length);
    };

    const pollWorkletLevels = (): void => {
      if (workletChainsBySlotId.size === 0) return;
      let shouldEmit = false;
      for (const { chain } of workletChainsBySlotId.values()) {
        const rms = measureWorkletRms(chain);
        const level = rms < 0.002 ? 0 : Math.min(1, Number(rms.toFixed(4)));
        const wasActive = chain.audioLevel >= 0.015;
        const isActive = level >= 0.015;
        if (wasActive !== isActive || Math.abs(chain.audioLevel - level) > 0.01) {
          chain.audioLevel = level;
          shouldEmit = true;
        } else if (isActive) {
          chain.audioLevel = level;
          shouldEmit = true;
        }
      }
      if (shouldEmit) {
        emitActiveSlots();
      }
    };

    const ensureWorkletPolling = (): void => {
      if (workletPollTimer !== null || workletChainsBySlotId.size === 0) return;
      workletPollTimer = setInterval(pollWorkletLevels, AUDIO_LIMITS.CSRC_POLL_INTERVAL_MS);
    };

    const stopWorkletPolling = (): void => {
      if (workletPollTimer === null) return;
      clearInterval(workletPollTimer);
      workletPollTimer = null;
    };

    const getOrCreateWorkletChain = (
      entry: TrackedNetEqNode,
      outputIndex: number,
      nativeConnect: (...a: unknown[]) => AudioNode | void,
    ): SplicedWorkletChain => {
      const existing = entry.chains.get(outputIndex);
      if (existing) return existing;

      const slotId = `neteq:${entry.nodeId}:${outputIndex}`;
      const streamId = `neteq-${entry.nodeId}-out-${outputIndex}`;
      const csrc = 900_000 + entry.nodeId * 100 + outputIndex;
      const pref = workletCsrcPrefs.get(csrc) ??
        workletSlotPrefs.get(slotId) ?? {
          gain: AUDIO_LIMITS.DEFAULT_GAIN,
          muted: false,
        };

      const ctx = entry.node.context;
      const gain = ctx.createGain();
      gain.gain.value = pref.muted
        ? AUDIO_LIMITS.MIN_GAIN
        : uiGainToAudioGain(pref.gain);

      const limiter = ctx.createDynamicsCompressor();
      configureSoftLimiter(limiter);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.2;

      nativeConnect.call(entry.node, gain, outputIndex, 0);
      nativeConnect.call(gain, limiter, 0, 0);
      nativeConnect.call(entry.node, analyser, outputIndex, 0);

      const chain: SplicedWorkletChain = {
        slotId,
        streamId,
        csrc,
        outputIndex,
        gain,
        limiter,
        analyser,
        analyserBuffer: createAnalyserBuffer(analyser.fftSize),
        destinations: [],
        uiGain: pref.gain,
        muted: pref.muted,
        audioLevel: 0,
      };
      entry.chains.set(outputIndex, chain);
      workletChainsBySlotId.set(slotId, { node: entry.node, chain });
      workletChainsByCsrc.set(csrc, { node: entry.node, chain });
      ensureWorkletPolling();
      bridge.send({ type: 'ENGINE_STATUS', status: getEffectiveStatusSnapshot() });
      emitActiveSlots();
      return chain;
    };

    const syncHostMediaSuppression = (status: AudioEngineStatus): void => {
      const shouldSuppress = status === 'running';
      for (const [el, access] of Array.from(trackedHostElements.entries())) {
        const currentSrc = access.getSrcObject();
        if (!isMediaStreamLike(currentSrc)) {
          trackedHostElements.delete(el);
          virtualMutedState.delete(el);
          virtualVolumeState.delete(el);
          continue;
        }
        if (!streamHasManagedAudio(currentSrc)) continue;
        if (shouldSuppress) {
          if (!virtualMutedState.has(el)) {
            virtualMutedState.set(el, access.getMuted());
          }
          if (!virtualVolumeState.has(el)) {
            virtualVolumeState.set(el, access.getVolume());
          }
          access.setMuted(true);
          access.setVolume(0);
        } else {
          if (virtualMutedState.has(el)) {
            access.setMuted(Boolean(virtualMutedState.get(el)));
          }
          if (virtualVolumeState.has(el)) {
            access.setVolume(Number(virtualVolumeState.get(el)));
          }
        }
      }

      if (shouldSuppress) {
        for (const entry of Array.from(trackedHostAudioSources)) {
          if (!streamHasManagedAudio(entry.stream)) continue;
          suppressedHostAudioNodes.add(entry.node);
          try {
            entry.node.disconnect();
          } catch {
            // Ignore disconnect errors on already-disconnected nodes.
          }
          trackedHostAudioSources.delete(entry);
        }
      }
    };

    const syncPeerReceivers = (pc: RTCPeerConnection, pcId: string): void => {
      if (typeof pc.getReceivers !== 'function') return;
      const transceivers =
        typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
      for (const receiver of pc.getReceivers()) {
        const track = receiver.track;
        if (!track || track.kind !== 'audio' || track.readyState === 'ended') {
          continue;
        }
        if (engine.hasTrack(track.id)) continue;
        const matchingTransceiver = transceivers.find((t) => t.receiver === receiver);
        engine.registerTrack({
          track,
          streamId: `receiver-${track.id}`,
          mid: matchingTransceiver?.mid ?? null,
          pcId,
          receiver,
        });
      }
    };

    const tryHookFrameWindow = (frameWin: Window | null): void => {
      if (!frameWin || patchedWindows.has(frameWin)) return;
      try {
        // Throws SecurityError on cross-origin iframes.
        void (frameWin as ExtendedWindow).HTMLMediaElement;
        installHooksOnWindow(frameWin);
      } catch {
        // Ignore cross-origin iframes.
      }
    };

    const installHooksOnWindow = (targetWin: Window): void => {
      if (patchedWindows.has(targetWin)) return;
      patchedWindows.add(targetWin);

      const extWin = targetWin as ExtendedWindow;
      const MediaProto = extWin.HTMLMediaElement?.prototype;
      const nativeMutedDescriptor = MediaProto
        ? Object.getOwnPropertyDescriptor(MediaProto, 'muted')
        : undefined;
      const nativeVolumeDescriptor = MediaProto
        ? Object.getOwnPropertyDescriptor(MediaProto, 'volume')
        : undefined;
      const nativeSrcObjectDescriptor = MediaProto
        ? Object.getOwnPropertyDescriptor(MediaProto, 'srcObject')
        : undefined;

      const makeAccess = (el: HTMLMediaElement): TrackedHostMediaElement => ({
        getSrcObject: () =>
          (nativeSrcObjectDescriptor?.get?.call(el) as MediaProvider | null) ?? null,
        getMuted: () => Boolean(nativeMutedDescriptor?.get?.call(el)),
        setMuted: (value: boolean) => {
          nativeMutedDescriptor?.set?.call(el, value);
        },
        getVolume: () => Number(nativeVolumeDescriptor?.get?.call(el) ?? 1),
        setVolume: (value: number) => {
          nativeVolumeDescriptor?.set?.call(el, value);
        },
      });

      if (MediaProto && nativeSrcObjectDescriptor?.set && nativeSrcObjectDescriptor.get) {
        Object.defineProperty(MediaProto, 'srcObject', {
          configurable: true,
          enumerable: nativeSrcObjectDescriptor.enumerable ?? true,
          get() {
            return nativeSrcObjectDescriptor.get?.call(this) as MediaProvider | null;
          },
          set(value: MediaProvider | null) {
            nativeSrcObjectDescriptor.set?.call(this, value);
            const el = this as HTMLMediaElement;
            if (internalKeepAliveElements.has(el)) return;

            if (isMediaStreamLike(value)) {
              if (IS_DEV && hookStats) hookStats.srcObjectHits += 1;
              const access = makeAccess(el);
              trackedHostElements.set(el, access);
              if (engine.getStatus() === 'running' && streamHasManagedAudio(value)) {
                if (IS_DEV && hookStats) hookStats.srcObjectManagedHits += 1;
                if (!virtualMutedState.has(el)) {
                  virtualMutedState.set(el, access.getMuted());
                }
                if (!virtualVolumeState.has(el)) {
                  virtualVolumeState.set(el, access.getVolume());
                }
                access.setMuted(true);
                access.setVolume(0);
              }
            } else {
              trackedHostElements.delete(el);
              virtualMutedState.delete(el);
              virtualVolumeState.delete(el);
            }
          },
        });
      }

      if (MediaProto && nativeMutedDescriptor?.set && nativeMutedDescriptor.get) {
        Object.defineProperty(MediaProto, 'muted', {
          configurable: true,
          enumerable: nativeMutedDescriptor.enumerable ?? true,
          get() {
            const el = this as HTMLMediaElement;
            if (
              !internalKeepAliveElements.has(el) &&
              trackedHostElements.has(el) &&
              virtualMutedState.has(el)
            ) {
              return Boolean(virtualMutedState.get(el));
            }
            return Boolean(nativeMutedDescriptor.get?.call(el));
          },
          set(value: boolean) {
            const el = this as HTMLMediaElement;
            const nextMuted = Boolean(value);
            const access = trackedHostElements.get(el);
            if (!internalKeepAliveElements.has(el) && access) {
              virtualMutedState.set(el, nextMuted);
              if (
                engine.getStatus() === 'running' &&
                streamHasManagedAudio(access.getSrcObject())
              ) {
                // Keep native audio element muted to avoid double audio while preserving virtual state.
                access.setMuted(true);
                access.setVolume(0);
                return;
              }
            }
            nativeMutedDescriptor.set?.call(el, nextMuted);
          },
        });
      }

      if (MediaProto && nativeVolumeDescriptor?.set && nativeVolumeDescriptor.get) {
        Object.defineProperty(MediaProto, 'volume', {
          configurable: true,
          enumerable: nativeVolumeDescriptor.enumerable ?? true,
          get() {
            const el = this as HTMLMediaElement;
            if (
              !internalKeepAliveElements.has(el) &&
              trackedHostElements.has(el) &&
              virtualVolumeState.has(el)
            ) {
              return Number(virtualVolumeState.get(el));
            }
            return Number(nativeVolumeDescriptor.get?.call(el) ?? 1);
          },
          set(value: number) {
            const el = this as HTMLMediaElement;
            const nextVolume = Number(value);
            const access = trackedHostElements.get(el);
            if (!internalKeepAliveElements.has(el) && access) {
              if (Number.isFinite(nextVolume) && nextVolume >= 0 && nextVolume <= 1) {
                virtualVolumeState.set(el, nextVolume);
              }
              if (
                engine.getStatus() === 'running' &&
                streamHasManagedAudio(access.getSrcObject())
              ) {
                access.setMuted(true);
                access.setVolume(0);
                return;
              }
            }
            nativeVolumeDescriptor.set?.call(el, value);
          },
        });
      }

      const mediaProtoWithSink = MediaProto as
        | (HTMLMediaElement & { setSinkId?: (sinkId: string) => Promise<void> })
        | undefined;
      const nativeSetSinkId = mediaProtoWithSink?.setSinkId;
      if (mediaProtoWithSink && typeof nativeSetSinkId === 'function') {
        mediaProtoWithSink.setSinkId = function setSinkId(
          this: HTMLMediaElement,
          sinkId: string,
        ): Promise<void> {
          if (!internalKeepAliveElements.has(this) && typeof sinkId === 'string') {
            if (IS_DEV && hookStats && sinkIdElements) {
              hookStats.sinkIdChanges += 1;
              sinkIdElements.set(
                this,
                () =>
                  (nativeSrcObjectDescriptor?.get?.call(this) as MediaProvider | null) ??
                  null,
              );
            }
            engine.setSinkId(sinkId);
          }
          return nativeSetSinkId.call(this, sinkId);
        };
      }

      const nativePlay = MediaProto?.play;
      if (MediaProto && typeof nativePlay === 'function') {
        MediaProto.play = function play(this: HTMLMediaElement): Promise<void> {
          if (!internalKeepAliveElements.has(this)) {
            const currentSrc =
              (nativeSrcObjectDescriptor?.get?.call(this) as MediaProvider | null) ?? null;
            if (isMediaStreamLike(currentSrc)) {
              const access = trackedHostElements.get(this) ?? makeAccess(this);
              trackedHostElements.set(this, access);
              if (
                engine.getStatus() === 'running' &&
                streamHasManagedAudio(currentSrc)
              ) {
                if (!virtualMutedState.has(this)) {
                  virtualMutedState.set(this, access.getMuted());
                }
                if (!virtualVolumeState.has(this)) {
                  virtualVolumeState.set(this, access.getVolume());
                }
                access.setMuted(true);
                access.setVolume(0);
              }
            }
          }
          return nativePlay.call(this);
        };
      }

      const TrackProto = extWin.MediaStreamTrack?.prototype;
      const nativeCloneTrack = TrackProto?.clone;
      if (TrackProto && typeof nativeCloneTrack === 'function') {
        TrackProto.clone = function clone(this: MediaStreamTrack): MediaStreamTrack {
          const cloned = nativeCloneTrack.call(this);
          if (isManagedTrackId(this.id)) {
            aliasedManagedTrackIds.add(cloned.id);
          }
          return cloned;
        };
      }

      const StreamProto = extWin.MediaStream?.prototype;
      const nativeAddTrack = StreamProto?.addTrack;
      if (StreamProto && typeof nativeAddTrack === 'function') {
        StreamProto.addTrack = function addTrack(
          this: MediaStream,
          track: MediaStreamTrack,
        ): void {
          nativeAddTrack.call(this, track);
          if (track.kind === 'audio' && isManagedTrackId(track.id)) {
            syncHostMediaSuppression(engine.getStatus());
          }
        };
      }

      const nativeCloneStream = StreamProto?.clone;
      if (StreamProto && typeof nativeCloneStream === 'function') {
        StreamProto.clone = function clone(this: MediaStream): MediaStream {
          const cloned = nativeCloneStream.call(this);
          if (streamHasManagedAudio(this)) {
            if (IS_DEV && hookStats) hookStats.streamCloneHits += 1;
            for (const track of cloned.getAudioTracks()) {
              aliasedManagedTrackIds.add(track.id);
            }
            syncHostMediaSuppression(engine.getStatus());
          }
          return cloned;
        };
      }

      const TargetAudioNode = extWin.AudioNode;
      const AudioNodeProto = TargetAudioNode?.prototype;
      const nativeConnect = AudioNodeProto?.connect;
      if (TargetAudioNode && AudioNodeProto && typeof nativeConnect === 'function') {
        AudioNodeProto.connect = function connect(
          this: AudioNode,
          ...args: unknown[]
        ): AudioNode | void {
          const netEqEntry = trackedNetEqNodes.get(this);
          if (netEqEntry) {
            const first = args[0];
            const outputIndex = typeof args[1] === 'number' ? args[1] : 0;
            const inputIndex = typeof args[2] === 'number' ? args[2] : undefined;
            const rawConnect = nativeConnect as (...a: unknown[]) => AudioNode | void;
            const chain = getOrCreateWorkletChain(netEqEntry, outputIndex, rawConnect);
            if (IS_DEV && hookStats && workletNameByNode) {
              const destWorkletName =
                first && typeof first === 'object'
                  ? workletNameByNode.get(first as AudioNode)
                  : undefined;
              const destLabel = destWorkletName
                ? `AudioWorkletNode(${destWorkletName})`
                : first && typeof first === 'object' && 'constructor' in first
                  ? String(
                      (first as { constructor?: { name?: string } }).constructor?.name ??
                        'object',
                    )
                  : typeof first;
              chain.destinations.push(destLabel);
              hookStats.netEqConnectSplices += 1;
            }

            if (first instanceof TargetAudioNode) {
              if (inputIndex !== undefined) {
                rawConnect.call(chain.limiter, first, 0, inputIndex);
              } else {
                rawConnect.call(chain.limiter, first, 0);
              }
              return first;
            }
            return rawConnect.call(chain.limiter, first, 0);
          }
          if (suppressedHostAudioNodes.has(this)) {
            const first = args[0];
            return first instanceof TargetAudioNode ? first : undefined;
          }
          return (nativeConnect as (...a: unknown[]) => AudioNode | void).apply(this, args);
        } as unknown as typeof AudioNodeProto.connect;
      }

      const nativeDisconnect = AudioNodeProto?.disconnect;
      if (AudioNodeProto && typeof nativeDisconnect === 'function') {
        const rawDisconnect = nativeDisconnect as (
          this: AudioNode,
          ...a: unknown[]
        ) => void;
        AudioNodeProto.disconnect = function disconnect(
          this: AudioNode,
          ...args: unknown[]
        ): void {
          const netEqEntry = trackedNetEqNodes.get(this);
          if (netEqEntry) {
            if (args.length === 0) {
              for (const chain of netEqEntry.chains.values()) {
                try {
                  rawDisconnect.call(chain.limiter);
                  rawDisconnect.call(chain.gain);
                  rawDisconnect.call(chain.analyser);
                } catch {
                  // Ignore already-disconnected chains.
                }
                workletChainsBySlotId.delete(chain.slotId);
                workletChainsByCsrc.delete(chain.csrc);
              }
              netEqEntry.chains.clear();
              rawDisconnect.call(this);
              if (workletChainsBySlotId.size === 0) {
                stopWorkletPolling();
              }
              emitActiveSlots();
              return;
            }
            for (const chain of netEqEntry.chains.values()) {
              try {
                rawDisconnect.apply(chain.limiter, args);
              } catch {
                // Ignore chains not connected to the specified target.
              }
            }
            return;
          }
          rawDisconnect.apply(this, args);
        } as unknown as typeof AudioNodeProto.disconnect;
      }

      const AudioCtxProto = extWin.AudioContext?.prototype;
      if (AudioCtxProto && typeof AudioCtxProto.createMediaStreamSource === 'function') {
        const nativeCreateMediaStreamSource = AudioCtxProto.createMediaStreamSource;
        AudioCtxProto.createMediaStreamSource = function createMediaStreamSource(
          this: AudioContext,
          mediaStream: MediaStream,
        ): MediaStreamAudioSourceNode {
          if (!internalAudioContexts.has(this)) {
            if (IS_DEV && hookStats) hookStats.createMediaStreamSourceHits += 1;
            if (streamHasManagedAudio(mediaStream)) {
              return nativeCreateMediaStreamSource.call(
                this,
                getSilentStreamForContext(this),
              );
            }
            const node = nativeCreateMediaStreamSource.call(this, mediaStream);
            if (isMediaStreamLike(mediaStream)) {
              trackedHostAudioSources.add({ node, stream: mediaStream });
            }
            return node;
          }
          return nativeCreateMediaStreamSource.call(this, mediaStream);
        };
      }

      if (AudioCtxProto && typeof AudioCtxProto.createMediaElementSource === 'function') {
        const nativeCreateMediaElementSource = AudioCtxProto.createMediaElementSource;
        AudioCtxProto.createMediaElementSource = function createMediaElementSource(
          this: AudioContext,
          mediaElement: HTMLMediaElement,
        ): MediaElementAudioSourceNode {
          const node = nativeCreateMediaElementSource.call(this, mediaElement);
          if (!internalAudioContexts.has(this)) {
            if (IS_DEV && hookStats) hookStats.createMediaElementSourceHits += 1;
            const src =
              (nativeSrcObjectDescriptor?.get?.call(mediaElement) as MediaProvider | null) ??
              null;
            if (streamHasManagedAudio(src)) {
              suppressedHostAudioNodes.add(node);
            }
          }
          return node;
        };
      }

      const NativeMediaStreamAudioSourceNode = extWin.MediaStreamAudioSourceNode;
      if (typeof NativeMediaStreamAudioSourceNode === 'function') {
        extWin.MediaStreamAudioSourceNode = new Proxy(
          NativeMediaStreamAudioSourceNode,
          {
            construct(target, args) {
              const context = args[0] as AudioContext | undefined;
              const options = args[1] as MediaStreamAudioSourceOptions | undefined;
              if (
                context &&
                !internalAudioContexts.has(context) &&
                options &&
                isMediaStreamLike(options.mediaStream)
              ) {
                if (IS_DEV && hookStats) hookStats.mediaStreamAudioSourceNodeHits += 1;
                if (streamHasManagedAudio(options.mediaStream)) {
                  const silentOptions: MediaStreamAudioSourceOptions = {
                    ...options,
                    mediaStream: getSilentStreamForContext(context),
                  };
                  return Reflect.construct(target, [context, silentOptions], target);
                }
                const node = Reflect.construct(
                  target,
                  args,
                  target,
                ) as MediaStreamAudioSourceNode;
                trackedHostAudioSources.add({ node, stream: options.mediaStream });
                return node;
              }
              return Reflect.construct(target, args, target);
            },
          },
        );
      }

      const NativeTrackProcessor = extWin.MediaStreamTrackProcessor;
      if (typeof NativeTrackProcessor === 'function') {
        extWin.MediaStreamTrackProcessor = new Proxy(NativeTrackProcessor, {
          construct(target, args) {
            const options = args[0] as { track?: MediaStreamTrack } | undefined;
            if (IS_DEV && hookStats) hookStats.trackProcessorHits += 1;
            if (
              options?.track &&
              options.track.kind === 'audio' &&
              isManagedTrackId(options.track.id)
            ) {
              const silentTrack = getSilentAudioTrack();
              if (silentTrack) {
                return Reflect.construct(
                  target,
                  [{ ...options, track: silentTrack }],
                  target,
                );
              }
            }
            return Reflect.construct(target, args, target);
          },
        });
      }

      if (IS_DEV && hookStats) {
        const WorkletProto = extWin.AudioWorklet?.prototype;
        const nativeAddModule = WorkletProto?.addModule;
        if (WorkletProto && typeof nativeAddModule === 'function') {
          WorkletProto.addModule = function addModule(
            this: AudioWorklet,
            moduleURL: string | URL,
            options?: WorkletOptions,
          ): Promise<void> {
            hookStats.workletAddModuleHits += 1;
            return nativeAddModule.call(this, moduleURL, options);
          };
        }

        const AudioCtxWithSink = AudioCtxProto as
          | (AudioContext & { setSinkId?: (sinkId: string) => Promise<void> })
          | undefined;
        const nativeCtxSetSinkId = AudioCtxWithSink?.setSinkId;
        if (AudioCtxWithSink && typeof nativeCtxSetSinkId === 'function') {
          AudioCtxWithSink.setSinkId = function setSinkId(
            this: AudioContext,
            sinkId: string,
          ): Promise<void> {
            if (!internalAudioContexts.has(this)) {
              hookStats.ctxSinkIdChanges += 1;
            }
            return nativeCtxSetSinkId.call(this, sinkId);
          };
        }
      }

      const NativeWorkletNode = extWin.AudioWorkletNode;
      if (typeof NativeWorkletNode === 'function') {
        extWin.AudioWorkletNode = new Proxy(NativeWorkletNode, {
          construct(target, args) {
            if (IS_DEV && hookStats) hookStats.workletNodeHits += 1;
            const context = args[0] as AudioContext | undefined;
            const name = args[1];
            const node = Reflect.construct(target, args, target) as AudioWorkletNode;
            if (typeof name === 'string') {
              if (IS_DEV && workletNodeNames && workletNameByNode) {
                workletNodeNames.add(name);
                workletNameByNode.set(node, name);
              }
              if (
                (!context || !internalAudioContexts.has(context)) &&
                isRemoteAudioWorkletName(name)
              ) {
                netEqNodeCounter += 1;
                trackedNetEqNodes.set(node, {
                  nodeId: netEqNodeCounter,
                  name,
                  node,
                  chains: new Map<number, SplicedWorkletChain>(),
                });
              }
            }
            return node;
          },
        });
      }

      if (IS_DEV && hookStats) {
        const ReceiverProto = extWin.RTCRtpReceiver?.prototype as
          | (RTCRtpReceiver & { createEncodedStreams?: () => unknown })
          | undefined;
        const nativeCreateEncodedStreams = ReceiverProto?.createEncodedStreams;
        if (ReceiverProto && typeof nativeCreateEncodedStreams === 'function') {
          ReceiverProto.createEncodedStreams = function createEncodedStreams(
            this: RTCRtpReceiver,
          ): unknown {
            hookStats.encodedStreamsHits += 1;
            return nativeCreateEncodedStreams.call(this);
          };
        }
      }

      const NativeRTCPeerConnection = extWin.RTCPeerConnection;
      if (typeof NativeRTCPeerConnection === 'function') {
        class CallMixerRTCPeerConnection extends NativeRTCPeerConnection {
          constructor(configuration?: RTCConfiguration) {
            super(configuration);
            pcCounter += 1;
            const pcId = `pc_${pcCounter}`;
            if (IS_DEV && hookStats && trackedPeers) {
              hookStats.pcCreated = pcCounter;
              const encodedInsertableStreams = Boolean(
                (configuration as Record<string, unknown> | undefined)
                  ?.encodedInsertableStreams,
              );
              const configKeys = Object.keys(
                (configuration as Record<string, unknown> | undefined) ?? {},
              );
              const peerEntry = {
                pcId,
                pc: this,
                encodedInsertableStreams,
                configKeys,
              };
              trackedPeers.add(peerEntry);
              this.addEventListener('connectionstatechange', () => {
                if (this.connectionState === 'closed') {
                  trackedPeers.delete(peerEntry);
                }
              });
            }

            this.addEventListener('track', (event: RTCTrackEvent) => {
              if (event.track.kind !== 'audio') return;
              const primaryStream = event.streams[0];
              const streamId = primaryStream ? primaryStream.id : `orphan-${event.track.id}`;
              const mid = event.transceiver?.mid ?? null;

              engine.registerTrack({
                track: event.track,
                streamId,
                mid,
                pcId,
                receiver: event.receiver,
              });
            });

            this.addEventListener('signalingstatechange', () => {
              syncPeerReceivers(this, pcId);
            });
          }
        }

        extWin.RTCPeerConnection = CallMixerRTCPeerConnection;
        if (extWin.webkitRTCPeerConnection === NativeRTCPeerConnection) {
          extWin.webkitRTCPeerConnection = CallMixerRTCPeerConnection;
        }
      }

      const IFrameProto = extWin.HTMLIFrameElement?.prototype;
      const contentWinDesc = IFrameProto
        ? Object.getOwnPropertyDescriptor(IFrameProto, 'contentWindow')
        : undefined;
      if (IFrameProto && contentWinDesc?.get) {
        Object.defineProperty(IFrameProto, 'contentWindow', {
          configurable: true,
          enumerable: contentWinDesc.enumerable ?? true,
          get() {
            const frameWin = (contentWinDesc.get?.call(this) as Window | null) ?? null;
            tryHookFrameWindow(frameWin);
            return frameWin;
          },
        });
      }

      const contentDocDesc = IFrameProto
        ? Object.getOwnPropertyDescriptor(IFrameProto, 'contentDocument')
        : undefined;
      if (IFrameProto && contentDocDesc?.get) {
        Object.defineProperty(IFrameProto, 'contentDocument', {
          configurable: true,
          enumerable: contentDocDesc.enumerable ?? true,
          get() {
            const frameDoc =
              (contentDocDesc.get?.call(this) as Document | null) ?? null;
            tryHookFrameWindow(frameDoc?.defaultView ?? null);
            return frameDoc;
          },
        });
      }

      try {
        const frames = targetWin.document?.querySelectorAll('iframe') ?? [];
        for (const frame of Array.from(frames)) {
          tryHookFrameWindow(frame.contentWindow);
        }
      } catch {
        // Ignore inaccessible frame lists.
      }
    };

    engine = new AudioEngine({
      mode: detectAudioMode(window.location.hostname),
      callbacks: {
        onKeepAliveElement(element) {
          internalKeepAliveElements.add(element);
        },
        onAudioContextCreated(ctx) {
          internalAudioContexts.add(ctx);
        },
        onStatusChange(snapshot) {
          syncHostMediaSuppression(snapshot.status);
          bridge.send({ type: 'ENGINE_STATUS', status: getEffectiveStatusSnapshot() });
        },
        onSlotsUpdate() {
          syncHostMediaSuppression(engine.getStatus());
          emitActiveSlots();
        },
      },
    });

    installHooksOnWindow(window);

    if (IS_DEV && hookStats && workletNodeNames && trackedPeers && sinkIdElements) {
      globalWin.__callmixerDiag = () => ({
        ...engine.getDiagnostics(),
        trackedHostElements: trackedHostElements.size,
        trackedHostAudioSources: trackedHostAudioSources.size,
        aliasedTracks: aliasedManagedTrackIds.size,
        workletNodeNames: Array.from(workletNodeNames),
        hookStats: { ...hookStats },
      });

      globalWin.__callmixerDeepDiag = async () => {
        const peers = await Promise.all(
          Array.from(trackedPeers).map(
            async ({ pcId, pc, encodedInsertableStreams, configKeys }) => {
            const inboundAudioStats: Array<Record<string, unknown>> = [];
            try {
              const stats = await pc.getStats();
              stats.forEach((report: Record<string, unknown>) => {
                if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                  inboundAudioStats.push({
                    mid: report.mid ?? null,
                    ssrc: report.ssrc ?? null,
                    packetsReceived: report.packetsReceived ?? 0,
                    bytesReceived: report.bytesReceived ?? 0,
                    audioLevel: report.audioLevel ?? null,
                    totalAudioEnergy: report.totalAudioEnergy ?? null,
                    trackIdentifier: report.trackIdentifier ?? null,
                  });
                }
              });
            } catch {
              // Ignore stats errors on closed connections.
            }

            return {
              pcId,
              connectionState: pc.connectionState,
              iceConnectionState: pc.iceConnectionState,
              signalingState: pc.signalingState,
              encodedInsertableStreams,
              configKeys,
              audioReceivers: pc
                .getReceivers()
                .filter((r) => r.track?.kind === 'audio')
                .map((r) => ({
                  trackId: r.track.id.slice(0, 12),
                  muted: r.track.muted,
                  enabled: r.track.enabled,
                  readyState: r.track.readyState,
                  hasTransform: Boolean(
                    (r as RTCRtpReceiver & { transform?: unknown }).transform,
                  ),
                  csrcCount: r.getContributingSources?.().length ?? 0,
                  ssrcCount: r.getSynchronizationSources?.().length ?? 0,
                  ssrcSample: r.getSynchronizationSources?.().slice(0, 2) ?? [],
                })),
              inboundAudioStats,
            };
          }),
        );

        const hostAudioSources = Array.from(trackedHostAudioSources).map((entry) => ({
          streamId: entry.stream.id,
          tracks: entry.stream.getAudioTracks().map((t) => ({
            id: t.id.slice(0, 12),
            muted: t.muted,
            enabled: t.enabled,
            readyState: t.readyState,
            managed: isManagedTrackId(t.id),
          })),
        }));

        const sinkElements = Array.from(sinkIdElements.entries()).map(([el, getSrc]) => {
          const srcObj = getSrc();
          return {
            tag: el.tagName,
            isConnected: el.isConnected,
            paused: el.paused,
            muted: el.muted,
            volume: el.volume,
            hasSrc: Boolean(el.currentSrc || el.src),
            hasSrcObject: Boolean(srcObj),
            streamId: isMediaStreamLike(srcObj) ? srcObj.id : null,
            trackCount: isMediaStreamLike(srcObj) ? srcObj.getAudioTracks().length : 0,
          };
        });

        const netEqNodes = Array.from(trackedNetEqNodes.values()).map((entry) => ({
          nodeId: entry.nodeId,
          name: entry.name,
          numberOfInputs: entry.node.numberOfInputs,
          numberOfOutputs: entry.node.numberOfOutputs,
          channelCount: entry.node.channelCount,
          ctxState: entry.node.context.state,
          splicedOutputs: Array.from(entry.chains.values()).map((chain) => ({
            slotId: chain.slotId,
            csrc: chain.csrc,
            outputIndex: chain.outputIndex,
            uiGain: chain.uiGain,
            gainParam: Number(chain.gain.gain.value.toFixed(3)),
            muted: chain.muted,
            rms: Number(measureWorkletRms(chain).toFixed(4)),
            destinations: [...chain.destinations],
          })),
        }));

        return {
          diag: (globalWin.__callmixerDiag as () => unknown)(),
          peers,
          hostAudioSources,
          sinkIdElements: sinkElements,
          netEqNodes,
        };
      };
    }

    const resumeOnGesture = (): void => {
      const status = engine.getStatus();
      if (status !== 'idle' && status !== 'closed') {
        void engine.resume();
      }
      resumeWorkletContexts();
    };
    window.addEventListener('pointerdown', resumeOnGesture, { capture: true, passive: true });
    window.addEventListener('keydown', resumeOnGesture, { capture: true, passive: true });

    bridge.onMessage((message: IsolatedToMainMessage) => {
      switch (message.type) {
        case 'PING':
          bridge.send({ type: 'BRIDGE_READY', timestamp: Date.now() });
          break;
        case 'REQUEST_STATUS':
          bridge.send({ type: 'ENGINE_STATUS', status: getEffectiveStatusSnapshot() });
          bridge.send({ type: 'AUDIO_SLOTS_UPDATE', slots: getCombinedSlotsSnapshot() });
          break;
        case 'RESUME_AUDIO':
          void engine.resume();
          resumeWorkletContexts();
          break;
        case 'SET_SLOT_GAIN':
          if (message.slotId.startsWith('neteq:')) {
            applyWorkletSlotGain(message.slotId, message.gain, message.muted);
          } else {
            engine.setSlotGain(message.slotId, message.gain, message.muted);
          }
          break;
        case 'SET_CSRC_GAIN':
          if (workletChainsByCsrc.has(message.csrc)) {
            applyWorkletCsrcGain(message.csrc, message.gain, message.muted);
          } else {
            engine.setCsrcGain(message.csrc, message.gain, message.muted);
          }
          break;
        case 'RESET_ALL':
          engine.resetAll();
          resetAllWorkletChains();
          break;
      }
    });

    bridge.send({ type: 'BRIDGE_READY', timestamp: Date.now() });

    window.addEventListener('pagehide', () => {
      window.removeEventListener('pointerdown', resumeOnGesture, { capture: true });
      window.removeEventListener('keydown', resumeOnGesture, { capture: true });
      stopWorkletPolling();
      trackedHostElements.clear();
      trackedHostAudioSources.clear();
      aliasedManagedTrackIds.clear();
      trackedPeers?.clear();
      sinkIdElements?.clear();
      workletNodeNames?.clear();
      trackedNetEqNodes.clear();
      workletChainsBySlotId.clear();
      workletChainsByCsrc.clear();
      workletCsrcPrefs.clear();
      workletSlotPrefs.clear();
      if (IS_DEV) {
        delete globalWin.__callmixerDiag;
        delete globalWin.__callmixerDeepDiag;
      }
      if (silentTrackContext && silentTrackContext.state !== 'closed') {
        void silentTrackContext.close().catch(() => {});
      }
      silentTrackContext = null;
      silentAudioTrack = null;
      bridge.destroy();
      void engine.destroy();
    });
  },
});