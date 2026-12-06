import { AudioEngine } from '../core/audio-engine';
import { createMainBridge } from '../core/bridge';
import type {
  AudioEngineStatus,
  IsolatedToMainMessage,
  PlatformAudioMode,
} from '../core/types';

const INSTALL_GUARD_KEY = '__CALLMIXER_MAIN_HOOK_V1__';

function detectAudioMode(hostname: string): PlatformAudioMode {
  return hostname === 'meet.google.com' ? 'multi-slot-csrc' : 'single-mixed-csrc';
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

    const internalKeepAliveElements = new WeakSet<HTMLMediaElement>();
    const trackedHostElements = new Set<HTMLMediaElement>();
    const virtualMutedState = new WeakMap<HTMLMediaElement, boolean>();
    const nativeMutedDescriptor = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      'muted',
    );
    const nativeSrcObjectDescriptor = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      'srcObject',
    );

    const getNativeMuted = (el: HTMLMediaElement): boolean => {
      return Boolean(nativeMutedDescriptor?.get?.call(el));
    };
    const setNativeMuted = (el: HTMLMediaElement, value: boolean): void => {
      nativeMutedDescriptor?.set?.call(el, value);
    };

    let engine: AudioEngine;
    const bridge = createMainBridge(window);

    const streamHasManagedAudio = (srcObject: MediaProvider | null): boolean => {
      if (!(srcObject instanceof MediaStream)) return false;
      return srcObject.getAudioTracks().some((t) => engine.hasTrack(t.id));
    };

    const syncHostMediaSuppression = (status: AudioEngineStatus): void => {
      const shouldSuppress = status === 'running';
      for (const el of Array.from(trackedHostElements)) {
        const currentSrc = nativeSrcObjectDescriptor?.get?.call(el) as MediaProvider | null;
        if (!(currentSrc instanceof MediaStream)) {
          trackedHostElements.delete(el);
          virtualMutedState.delete(el);
          continue;
        }
        if (!streamHasManagedAudio(currentSrc)) continue;
        if (shouldSuppress) {
          if (!virtualMutedState.has(el)) {
            virtualMutedState.set(el, getNativeMuted(el));
          }
          setNativeMuted(el, true);
        } else if (virtualMutedState.has(el)) {
          setNativeMuted(el, Boolean(virtualMutedState.get(el)));
        }
      }
    };

    engine = new AudioEngine({
      mode: detectAudioMode(window.location.hostname),
      callbacks: {
        onKeepAliveElement(element) {
          internalKeepAliveElements.add(element);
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

    if (nativeSrcObjectDescriptor?.set && nativeSrcObjectDescriptor.get) {
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        configurable: true,
        enumerable: nativeSrcObjectDescriptor.enumerable ?? true,
        get() {
          return nativeSrcObjectDescriptor.get?.call(this) as MediaProvider | null;
        },
        set(value: MediaProvider | null) {
          nativeSrcObjectDescriptor.set?.call(this, value);
          const el = this as HTMLMediaElement;
          if (internalKeepAliveElements.has(el)) return;

          if (value instanceof MediaStream) {
            trackedHostElements.add(el);
            if (engine.getStatus() === 'running' && streamHasManagedAudio(value)) {
              if (!virtualMutedState.has(el)) {
                virtualMutedState.set(el, getNativeMuted(el));
              }
              setNativeMuted(el, true);
            }
          } else {
            trackedHostElements.delete(el);
            virtualMutedState.delete(el);
          }
        },
      });
    }

    if (nativeMutedDescriptor?.set && nativeMutedDescriptor.get) {
      Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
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
          return getNativeMuted(el);
        },
        set(value: boolean) {
          const el = this as HTMLMediaElement;
          const nextMuted = Boolean(value);
          const currentSrc = nativeSrcObjectDescriptor?.get?.call(el) as MediaProvider | null;
          if (!internalKeepAliveElements.has(el) && trackedHostElements.has(el)) {
            virtualMutedState.set(el, nextMuted);
            if (engine.getStatus() === 'running' && streamHasManagedAudio(currentSrc)) {
              // Keep native audio element muted to avoid double audio while preserving virtual state.
              setNativeMuted(el, true);
              return;
            }
          }
          setNativeMuted(el, nextMuted);
        },
      });
    }

    const NativeRTCPeerConnection = window.RTCPeerConnection;
    if (typeof NativeRTCPeerConnection === 'function') {
      let pcCounter = 0;

      class CallMixerRTCPeerConnection extends NativeRTCPeerConnection {
        constructor(configuration?: RTCConfiguration) {
          super(configuration);
          pcCounter += 1;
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
        }
      }

      window.RTCPeerConnection = CallMixerRTCPeerConnection;
    }

    const resumeOnGesture = (): void => {
      const status = engine.getStatus();
      if (status === 'suspended' || status === 'interrupted') {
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
      bridge.destroy();
      void engine.destroy();
    });
  },
});
