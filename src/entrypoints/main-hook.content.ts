import { AudioEngine } from '../core/audio-engine';
import { createMainBridge } from '../core/bridge';
import type {
  AudioEngineStatus,
  IsolatedToMainMessage,
  PlatformAudioMode,
} from '../core/types';

const INSTALL_GUARD_KEY = '__CALLMIXER_MAIN_HOOK_V1__';

type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => unknown;

interface ExtendedWindow extends Window {
  HTMLMediaElement?: typeof HTMLMediaElement;
  HTMLIFrameElement?: typeof HTMLIFrameElement;
  MediaStream?: typeof MediaStream;
  MediaStreamTrack?: typeof MediaStreamTrack;
  AudioNode?: typeof AudioNode;
  AudioContext?: typeof AudioContext;
  AudioWorklet?: typeof AudioWorklet;
  MediaStreamAudioSourceNode?: typeof MediaStreamAudioSourceNode;
  MediaElementAudioSourceNode?: typeof MediaElementAudioSourceNode;
  MediaStreamTrackProcessor?: TrackProcessorCtor;
  RTCPeerConnection?: typeof RTCPeerConnection;
  webkitRTCPeerConnection?: typeof RTCPeerConnection;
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
    const hookStats = {
      srcObjectHits: 0,
      srcObjectManagedHits: 0,
      streamCloneHits: 0,
      createMediaStreamSourceHits: 0,
      createMediaElementSourceHits: 0,
      mediaStreamAudioSourceNodeHits: 0,
      trackProcessorHits: 0,
      workletAddModuleHits: 0,
      sinkIdChanges: 0,
      pcCreated: 0,
    };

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
              hookStats.srcObjectHits += 1;
              const access = makeAccess(el);
              trackedHostElements.set(el, access);
              if (engine.getStatus() === 'running' && streamHasManagedAudio(value)) {
                hookStats.srcObjectManagedHits += 1;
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
            hookStats.sinkIdChanges += 1;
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
            hookStats.streamCloneHits += 1;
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
          if (suppressedHostAudioNodes.has(this)) {
            const first = args[0];
            return first instanceof TargetAudioNode ? first : undefined;
          }
          return (nativeConnect as (...a: unknown[]) => AudioNode | void).apply(this, args);
        } as unknown as typeof AudioNodeProto.connect;
      }

      const AudioCtxProto = extWin.AudioContext?.prototype;
      if (AudioCtxProto && typeof AudioCtxProto.createMediaStreamSource === 'function') {
        const nativeCreateMediaStreamSource = AudioCtxProto.createMediaStreamSource;
        AudioCtxProto.createMediaStreamSource = function createMediaStreamSource(
          this: AudioContext,
          mediaStream: MediaStream,
        ): MediaStreamAudioSourceNode {
          if (!internalAudioContexts.has(this)) {
            hookStats.createMediaStreamSourceHits += 1;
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
            hookStats.createMediaElementSourceHits += 1;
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
                hookStats.mediaStreamAudioSourceNodeHits += 1;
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
            hookStats.trackProcessorHits += 1;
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

      const NativeRTCPeerConnection = extWin.RTCPeerConnection;
      if (typeof NativeRTCPeerConnection === 'function') {
        class CallMixerRTCPeerConnection extends NativeRTCPeerConnection {
          constructor(configuration?: RTCConfiguration) {
            super(configuration);
            pcCounter += 1;
            hookStats.pcCreated = pcCounter;
            const pcId = `pc_${pcCounter}`;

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
          bridge.send({ type: 'ENGINE_STATUS', status: snapshot });
        },
        onSlotsUpdate(slots) {
          syncHostMediaSuppression(engine.getStatus());
          bridge.send({ type: 'AUDIO_SLOTS_UPDATE', slots });
        },
      },
    });

    installHooksOnWindow(window);

    globalWin.__callmixerDiag = () => ({
      ...engine.getDiagnostics(),
      trackedHostElements: trackedHostElements.size,
      trackedHostAudioSources: trackedHostAudioSources.size,
      aliasedTracks: aliasedManagedTrackIds.size,
      hookStats: { ...hookStats },
    });

    const resumeOnGesture = (): void => {
      const status = engine.getStatus();
      if (status !== 'idle' && status !== 'closed') {
        void engine.resume();
      }
    };
    window.addEventListener('pointerdown', resumeOnGesture, { capture: true, passive: true });
    window.addEventListener('keydown', resumeOnGesture, { capture: true, passive: true });

    bridge.onMessage((message: IsolatedToMainMessage) => {
      switch (message.type) {
        case 'PING':
          bridge.send({ type: 'BRIDGE_READY', timestamp: Date.now() });
          break;
        case 'REQUEST_STATUS':
          bridge.send({ type: 'ENGINE_STATUS', status: engine.getStatusSnapshot() });
          bridge.send({ type: 'AUDIO_SLOTS_UPDATE', slots: engine.getSlotsSnapshot() });
          break;
        case 'RESUME_AUDIO':
          void engine.resume();
          break;
        case 'SET_SLOT_GAIN':
          engine.setSlotGain(message.slotId, message.gain, message.muted);
          break;
        case 'SET_CSRC_GAIN':
          engine.setCsrcGain(message.csrc, message.gain, message.muted);
          break;
        case 'RESET_ALL':
          engine.resetAll();
          break;
      }
    });

    bridge.send({ type: 'BRIDGE_READY', timestamp: Date.now() });

    window.addEventListener('pagehide', () => {
      window.removeEventListener('pointerdown', resumeOnGesture, { capture: true });
      window.removeEventListener('keydown', resumeOnGesture, { capture: true });
      trackedHostElements.clear();
      trackedHostAudioSources.clear();
      aliasedManagedTrackIds.clear();
      delete globalWin.__callmixerDiag;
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