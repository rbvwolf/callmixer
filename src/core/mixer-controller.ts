import type {
  MeetingAdapter,
  ParticipantHitResult,
  ParticipantSnapshot,
} from '../adapters/base-adapter';
import {
  CallMixerContextMenu,
  shouldBypassForNativeMenu,
  type ContextMenuNotice,
} from '../ui/context-menu';
import type { TypedBridge } from './bridge';
import { CsrcCorrelator } from './correlator';
import type { ParticipantStorage } from './storage';
import {
  AUDIO_LIMITS,
  type AudioSlotState,
  type EngineStatusSnapshot,
  type IsolatedToMainMessage,
  type MainToIsolatedMessage,
} from './types';

interface VolumePreference {
  gain: number;
  muted: boolean;
}

export interface MixerControllerDependencies {
  readonly adapter: MeetingAdapter;
  readonly bridge: TypedBridge<IsolatedToMainMessage, MainToIsolatedMessage>;
  readonly storage: ParticipantStorage;
  readonly correlator?: CsrcCorrelator;
  readonly menu?: CallMixerContextMenu;
  readonly doc?: Document;
  readonly win?: Window;
}

function isDefaultPreference(pref: VolumePreference): boolean {
  return pref.gain === AUDIO_LIMITS.DEFAULT_GAIN && !pref.muted;
}

export class MixerController {
  private readonly adapter: MeetingAdapter;
  private readonly bridge: TypedBridge<
    IsolatedToMainMessage,
    MainToIsolatedMessage
  >;
  private readonly storage: ParticipantStorage;
  private readonly correlator: CsrcCorrelator;
  private readonly menu: CallMixerContextMenu;
  private readonly doc: Document;
  private readonly win: Window;

  private readonly prefsByParticipant = new Map<string, VolumePreference>();
  private readonly storageKeyByParticipant = new Map<string, string>();
  private readonly hydratedParticipants = new Set<string>();
  private readonly userEditedParticipants = new Set<string>();
  private readonly lastSlotsById = new Map<string, AudioSlotState>();
  private readonly fallbackSlotIdsByParticipant = new Map<string, Set<string>>();
  private readonly pendingVolumeDispatches = new Map<string, VolumePreference>();
  private readonly lastDispatchedByParticipant = new Map<string, VolumePreference>();

  private dispatchFrameId: number | null = null;
  private engineStatus: EngineStatusSnapshot | null = null;
  private unsubscribeBridge: (() => void) | null = null;
  private started = false;
  private destroyed = false;

  constructor(deps: MixerControllerDependencies) {
    this.adapter = deps.adapter;
    this.bridge = deps.bridge;
    this.storage = deps.storage;
    this.doc = deps.doc ?? document;
    this.win = deps.win ?? window;

    this.correlator =
      deps.correlator ??
      new CsrcCorrelator({
        onMappingResolved: (participantId, csrc, previousCsrc) => {
          this.handleMappingResolved(participantId, csrc, previousCsrc ?? null);
        },
      });

    this.menu =
      deps.menu ??
      new CallMixerContextMenu({
        onVolumeChange: (participantId, gain, muted) => {
          this.handleVolumeChange(participantId, gain, muted);
        },
        onResetParticipant: (participantId) => {
          this.handleResetParticipant(participantId);
        },
        onResetAll: () => {
          this.handleResetAll();
        },
      });
  }

  public start(): void {
    if (this.started || this.destroyed) return;
    this.started = true;

    void this.storage.load();

    this.unsubscribeBridge = this.bridge.onMessage((message) => {
      this.handleBridgeMessage(message);
    });

    this.adapter.start({
      onParticipantsChange: (participants) => {
        this.handleParticipantsChange(participants);
      },
    });

    this.doc.addEventListener('contextmenu', this.handleContextMenu, {
      capture: true,
    });
    this.win.addEventListener('pagehide', this.handlePageHide);

    this.bridge.send({ type: 'PING' });
    this.bridge.send({ type: 'REQUEST_STATUS' });
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.started = false;

    this.doc.removeEventListener('contextmenu', this.handleContextMenu, {
      capture: true,
    });
    this.win.removeEventListener('pagehide', this.handlePageHide);

    this.unsubscribeBridge?.();
    this.unsubscribeBridge = null;

    this.cancelPendingDispatches();
    this.adapter.stop();
    this.menu.destroy();
    this.bridge.destroy();
    this.lastSlotsById.clear();
    this.fallbackSlotIdsByParticipant.clear();
    this.lastDispatchedByParticipant.clear();
    void this.storage.flush();
  }

  private readonly handlePageHide = (): void => {
    this.destroy();
  };

  private handleBridgeMessage(message: MainToIsolatedMessage): void {
    if (this.destroyed) return;

    switch (message.type) {
      case 'BRIDGE_READY':
        this.bridge.send({ type: 'REQUEST_STATUS' });
        break;
      case 'ENGINE_STATUS':
        this.engineStatus = message.status;
        this.syncOpenMenuNotice();
        break;
      case 'AUDIO_SLOTS_UPDATE':
        this.lastSlotsById.clear();
        for (const slot of message.slots) {
          this.lastSlotsById.set(slot.slotId, { ...slot });
        }
        this.correlator.updateSlots(message.slots);
        this.applySingleSlotFallbackIfReady();
        this.syncOpenMenuNotice();
        break;
    }
  }

  private handleParticipantsChange(participants: ParticipantSnapshot[]): void {
    if (this.destroyed) return;

    for (const participant of participants) {
      if (participant.isSelf) continue;
      const previousKey = this.storageKeyByParticipant.get(
        participant.participantId,
      );
      this.storageKeyByParticipant.set(
        participant.participantId,
        participant.storageKey,
      );

      if (
        !this.hydratedParticipants.has(participant.participantId) ||
        (previousKey !== undefined && previousKey !== participant.storageKey)
      ) {
        this.hydratedParticipants.add(participant.participantId);
        void this.hydrateSavedPreference(
          participant.participantId,
          participant.storageKey,
        );
      }
    }

    this.correlator.updateParticipants(participants);
    this.applySingleSlotFallbackIfReady();
    this.syncOpenMenuNotice();
  }

  private async hydrateSavedPreference(
    participantId: string,
    storageKey: string,
  ): Promise<void> {
    const saved = await this.storage.get(this.adapter.platform, storageKey);
    if (this.destroyed || !saved) return;
    if (this.userEditedParticipants.has(participantId)) return;

    const pref: VolumePreference = {
      gain: saved.gain,
      muted: saved.muted,
    };
    if (isDefaultPreference(pref)) return;

    this.prefsByParticipant.set(participantId, pref);
    this.dispatchParticipantVolume(participantId, pref);

    if (this.menu.getActiveParticipantId() === participantId) {
      this.menu.updateParticipantState({
        gain: pref.gain,
        muted: pref.muted,
        notice: this.resolveNoticeForParticipant(participantId),
        hasAnyCustomVolumes: this.hasAnyCustomVolumes(),
      });
    }
  }

  private handleMappingResolved(
    participantId: string,
    csrc: number,
    previousCsrc: number | null = null,
  ): void {
    if (this.destroyed) return;

    const pref = this.prefsByParticipant.get(participantId);
    if (pref) {
      this.sendCsrcGain(csrc, pref);
    } else if (this.hasNonDefaultSlotForCsrc(csrc)) {
      this.sendCsrcGain(csrc, {
        gain: AUDIO_LIMITS.DEFAULT_GAIN,
        muted: false,
      });
    }

    if (
      previousCsrc !== null &&
      previousCsrc !== csrc &&
      this.correlator.getParticipantForCsrc(previousCsrc) === null &&
      this.hasNonDefaultSlotForCsrc(previousCsrc)
    ) {
      this.sendCsrcGain(previousCsrc, {
        gain: AUDIO_LIMITS.DEFAULT_GAIN,
        muted: false,
      });
    }

    const fallbackSlots = this.fallbackSlotIdsByParticipant.get(participantId);
    if (fallbackSlots) {
      this.fallbackSlotIdsByParticipant.delete(participantId);
      const defaultPref: VolumePreference = {
        gain: AUDIO_LIMITS.DEFAULT_GAIN,
        muted: false,
      };
      for (const slotId of fallbackSlots) {
        const slot = this.lastSlotsById.get(slotId);
        if (slot && slot.csrc === csrc) continue;
        if (slot?.csrc !== null && slot?.csrc !== undefined) {
          const owner = this.correlator.getParticipantForCsrc(slot.csrc);
          if (owner && this.prefsByParticipant.has(owner)) continue;
        }
        this.sendSlotGainIfChanged(slotId, defaultPref);
      }
    }

    if (this.menu.getActiveParticipantId() === participantId) {
      this.menu.updateParticipantState({
        notice: this.resolveNoticeForParticipant(participantId),
      });
    }
  }

  private applySingleSlotFallbackIfReady(): void {
    for (const [participantId, pref] of this.prefsByParticipant.entries()) {
      const target = this.correlator.resolveAudioTarget(participantId);
      if (target.kind === 'single-slot') {
        this.trackFallbackSlot(participantId, target.slotId);
        this.sendSlotGainIfChanged(target.slotId, pref);
      } else if (target.kind === 'all-slots') {
        for (const slotId of target.slotIds) {
          this.trackFallbackSlot(participantId, slotId);
          this.sendSlotGainIfChanged(slotId, pref);
        }
      }
    }
  }

  private sendSlotGainIfChanged(slotId: string, pref: VolumePreference): void {
    const current = this.lastSlotsById.get(slotId);
    if (
      current &&
      Math.abs(current.gain - pref.gain) < 0.0005 &&
      current.muted === pref.muted
    ) {
      return;
    }
    if (current) {
      current.gain = pref.gain;
      current.muted = pref.muted;
    }
    this.bridge.send({
      type: 'SET_SLOT_GAIN',
      slotId,
      gain: pref.gain,
      muted: pref.muted,
    });
  }

  private sendCsrcGain(csrc: number, pref: VolumePreference): void {
    for (const slot of this.lastSlotsById.values()) {
      if (slot.csrc === csrc) {
        slot.gain = pref.gain;
        slot.muted = pref.muted;
      }
    }
    this.bridge.send({
      type: 'SET_CSRC_GAIN',
      csrc,
      gain: pref.gain,
      muted: pref.muted,
    });
  }

  private hasNonDefaultSlotForCsrc(csrc: number): boolean {
    for (const slot of this.lastSlotsById.values()) {
      if (
        slot.csrc === csrc &&
        (Math.abs(slot.gain - AUDIO_LIMITS.DEFAULT_GAIN) >= 0.0005 || slot.muted)
      ) {
        return true;
      }
    }
    return false;
  }

  private trackFallbackSlot(participantId: string, slotId: string): void {
    let slots = this.fallbackSlotIdsByParticipant.get(participantId);
    if (!slots) {
      slots = new Set<string>();
      this.fallbackSlotIdsByParticipant.set(participantId, slots);
    }
    slots.add(slotId);
  }

  private readonly handleContextMenu = (event: MouseEvent): void => {
    if (this.destroyed) return;

    // Shift + Right-Click always passes through to the native browser/app menu.
    if (shouldBypassForNativeMenu(event)) {
      this.menu.close();
      return;
    }

    const hit = this.adapter.resolveParticipantFromTarget(event.target);
    if (!hit) {
      this.menu.close();
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    this.openMenuForHit(hit, event.clientX, event.clientY);
  };

  private openMenuForHit(
    hit: ParticipantHitResult,
    x: number,
    y: number,
  ): void {
    this.storageKeyByParticipant.set(hit.participantId, hit.storageKey);

    if (!this.hydratedParticipants.has(hit.participantId)) {
      this.hydratedParticipants.add(hit.participantId);
      void this.hydrateSavedPreference(hit.participantId, hit.storageKey);
    }

    const pref = this.prefsByParticipant.get(hit.participantId) ?? {
      gain: AUDIO_LIMITS.DEFAULT_GAIN,
      muted: false,
    };

    this.menu.open({
      x,
      y,
      participant: {
        participantId: hit.participantId,
        displayName: hit.displayName,
        gain: pref.gain,
        muted: pref.muted,
        notice: this.resolveNoticeForParticipant(hit.participantId),
      },
      hasAnyCustomVolumes: this.hasAnyCustomVolumes(),
    });
  }

  private handleVolumeChange(
    participantId: string,
    gain: number,
    muted: boolean,
  ): void {
    if (this.destroyed) return;

    this.userEditedParticipants.add(participantId);

    if (this.engineStatus?.suspended) {
      this.bridge.send({ type: 'RESUME_AUDIO' });
    }

    const pref: VolumePreference = { gain, muted };
    if (isDefaultPreference(pref)) {
      this.prefsByParticipant.delete(participantId);
    } else {
      this.prefsByParticipant.set(participantId, pref);
    }

    const storageKey =
      this.storageKeyByParticipant.get(participantId) ?? `id:${participantId}`;
    void this.storage.set(this.adapter.platform, storageKey, pref);

    this.scheduleParticipantVolumeDispatch(participantId, pref);
  }

  private handleResetParticipant(participantId: string): void {
    if (this.destroyed) return;

    this.userEditedParticipants.add(participantId);
    this.prefsByParticipant.delete(participantId);
    this.pendingVolumeDispatches.delete(participantId);
    this.fallbackSlotIdsByParticipant.delete(participantId);
    this.lastDispatchedByParticipant.delete(participantId);

    const storageKey =
      this.storageKeyByParticipant.get(participantId) ?? `id:${participantId}`;
    void this.storage.remove(this.adapter.platform, storageKey);

    this.dispatchParticipantVolume(participantId, {
      gain: AUDIO_LIMITS.DEFAULT_GAIN,
      muted: false,
    });
  }

  private handleResetAll(): void {
    if (this.destroyed) return;

    this.cancelPendingDispatches();
    this.prefsByParticipant.clear();
    this.fallbackSlotIdsByParticipant.clear();
    this.lastDispatchedByParticipant.clear();
    void this.storage.clearAll();
    this.bridge.send({ type: 'RESET_ALL' });
  }

  private scheduleParticipantVolumeDispatch(
    participantId: string,
    pref: VolumePreference,
  ): void {
    const prev = this.lastDispatchedByParticipant.get(participantId);
    const isImmediate =
      this.dispatchFrameId === null ||
      !prev ||
      prev.muted !== pref.muted ||
      pref.gain === AUDIO_LIMITS.MIN_GAIN ||
      pref.gain === AUDIO_LIMITS.DEFAULT_GAIN ||
      typeof this.win.requestAnimationFrame !== 'function';

    if (isImmediate) {
      this.pendingVolumeDispatches.delete(participantId);
      this.lastDispatchedByParticipant.set(participantId, { ...pref });
      this.dispatchParticipantVolume(participantId, pref);
      if (
        this.dispatchFrameId === null &&
        typeof this.win.requestAnimationFrame === 'function'
      ) {
        this.dispatchFrameId = this.win.requestAnimationFrame(() => {
          this.flushPendingVolumeDispatches();
        });
      }
      return;
    }

    this.pendingVolumeDispatches.set(participantId, pref);
  }

  private flushPendingVolumeDispatches(): void {
    this.dispatchFrameId = null;
    if (this.destroyed || this.pendingVolumeDispatches.size === 0) return;
    const batch = Array.from(this.pendingVolumeDispatches.entries());
    this.pendingVolumeDispatches.clear();
    for (const [participantId, pref] of batch) {
      this.lastDispatchedByParticipant.set(participantId, { ...pref });
      this.dispatchParticipantVolume(participantId, pref);
    }
  }

  private cancelPendingDispatches(): void {
    if (
      this.dispatchFrameId !== null &&
      typeof this.win.cancelAnimationFrame === 'function'
    ) {
      this.win.cancelAnimationFrame(this.dispatchFrameId);
    }
    this.dispatchFrameId = null;
    this.pendingVolumeDispatches.clear();
  }

  private dispatchParticipantVolume(
    participantId: string,
    pref: VolumePreference,
  ): void {
    const target = this.correlator.resolveAudioTarget(participantId);
    if (target.kind === 'csrc') {
      this.sendCsrcGain(target.csrc, pref);
      return;
    }

    if (target.kind === 'single-slot') {
      if (!isDefaultPreference(pref)) {
        this.trackFallbackSlot(participantId, target.slotId);
      }
      const current = this.lastSlotsById.get(target.slotId);
      if (current) {
        current.gain = pref.gain;
        current.muted = pref.muted;
      }
      this.bridge.send({
        type: 'SET_SLOT_GAIN',
        slotId: target.slotId,
        gain: pref.gain,
        muted: pref.muted,
      });
      return;
    }

    if (target.kind === 'all-slots') {
      for (const slotId of target.slotIds) {
        if (!isDefaultPreference(pref)) {
          this.trackFallbackSlot(participantId, slotId);
        }
        const current = this.lastSlotsById.get(slotId);
        if (current) {
          current.gain = pref.gain;
          current.muted = pref.muted;
        }
        this.bridge.send({
          type: 'SET_SLOT_GAIN',
          slotId,
          gain: pref.gain,
          muted: pref.muted,
        });
      }
    }
  }

  private resolveNoticeForParticipant(
    participantId: string,
  ): ContextMenuNotice {
    if (this.engineStatus?.suspended) {
      return 'audio-suspended';
    }
    const target = this.correlator.resolveAudioTarget(participantId);
    if (target.kind === 'unmapped') {
      return 'unmapped';
    }
    if (this.adapter.audioMode === 'single-mixed-csrc') {
      return 'mixed-mode';
    }
    return 'none';
  }

  private syncOpenMenuNotice(): void {
    const activeId = this.menu.getActiveParticipantId();
    if (!activeId) return;
    this.menu.updateParticipantState({
      notice: this.resolveNoticeForParticipant(activeId),
      hasAnyCustomVolumes: this.hasAnyCustomVolumes(),
    });
  }

  private hasAnyCustomVolumes(): boolean {
    return this.prefsByParticipant.size > 0 || this.storage.size > 0;
  }
}