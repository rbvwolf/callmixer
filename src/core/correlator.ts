import type { ParticipantSnapshot } from '../adapters/base-adapter';
import type { AudioSlotState } from './types';

export type ResolvedAudioTarget =
  | { readonly kind: 'csrc'; readonly csrc: number }
  | { readonly kind: 'single-slot'; readonly slotId: string }
  | { readonly kind: 'all-slots'; readonly slotIds: readonly string[] }
  | { readonly kind: 'unmapped' };

export interface CsrcCorrelatorOptions {
  readonly speakingAudioThreshold?: number;
  readonly activityWindowMs?: number;
  readonly minTickIntervalMs?: number;
  readonly domSpeakerConfirmTicks?: number;
  readonly soleUnmutedConfirmTicks?: number;
  readonly onMappingResolved?: (
    participantId: string,
    csrc: number,
    previousCsrc?: number | null,
  ) => void;
}

interface CandidateScoreState {
  score: number;
  lastTickAt: number;
}

const DEFAULT_SPEAKING_AUDIO_THRESHOLD = 0.015;
const DEFAULT_ACTIVITY_WINDOW_MS = 450;
const DEFAULT_MIN_TICK_INTERVAL_MS = 80;
const DEFAULT_DOM_SPEAKER_CONFIRM_TICKS = 2;
const DEFAULT_SOLE_UNMUTED_CONFIRM_TICKS = 3;

export class CsrcCorrelator {
  private readonly speakingAudioThreshold: number;
  private readonly activityWindowMs: number;
  private readonly minTickIntervalMs: number;
  private readonly domSpeakerConfirmTicks: number;
  private readonly soleUnmutedConfirmTicks: number;
  private readonly onMappingResolved:
    | ((
        participantId: string,
        csrc: number,
        previousCsrc?: number | null,
      ) => void)
    | undefined;

  private slots: AudioSlotState[] = [];
  private readonly remoteParticipants = new Map<string, ParticipantSnapshot>();
  private readonly participantToCsrc = new Map<string, number>();
  private readonly csrcToParticipant = new Map<number, string>();
  private readonly lastCsrcActiveAt = new Map<number, number>();
  private readonly lastParticipantSpeakingAt = new Map<string, number>();
  private readonly candidateScores = new Map<
    string,
    Map<number, CandidateScoreState>
  >();

  constructor(options?: CsrcCorrelatorOptions) {
    this.speakingAudioThreshold =
      options?.speakingAudioThreshold ?? DEFAULT_SPEAKING_AUDIO_THRESHOLD;
    this.activityWindowMs =
      options?.activityWindowMs ?? DEFAULT_ACTIVITY_WINDOW_MS;
    this.minTickIntervalMs =
      options?.minTickIntervalMs ?? DEFAULT_MIN_TICK_INTERVAL_MS;
    this.domSpeakerConfirmTicks =
      options?.domSpeakerConfirmTicks ?? DEFAULT_DOM_SPEAKER_CONFIRM_TICKS;
    this.soleUnmutedConfirmTicks =
      options?.soleUnmutedConfirmTicks ?? DEFAULT_SOLE_UNMUTED_CONFIRM_TICKS;
    this.onMappingResolved = options?.onMappingResolved;
  }

  public updateSlots(slots: AudioSlotState[], now = Date.now()): void {
    this.slots = slots.map((slot) => ({ ...slot }));

    for (const slot of this.slots) {
      if (
        slot.csrc !== null &&
        !slot.remoteMuted &&
        slot.audioLevel >= this.speakingAudioThreshold
      ) {
        this.lastCsrcActiveAt.set(slot.csrc, now);
      }
    }

    this.evaluate(now);
  }

  public updateParticipants(
    participants: ParticipantSnapshot[],
    now = Date.now(),
  ): void {
    this.remoteParticipants.clear();

    for (const participant of participants) {
      if (participant.isSelf) {
        continue;
      }
      this.remoteParticipants.set(participant.participantId, participant);
      if (participant.isSpeaking && participant.isRemoteMuted !== true) {
        this.lastParticipantSpeakingAt.set(participant.participantId, now);
      }
    }

    this.evaluate(now);
  }

  public getCsrcForParticipant(participantId: string): number | null {
    return this.participantToCsrc.get(participantId) ?? null;
  }

  public getParticipantForCsrc(csrc: number): string | null {
    return this.csrcToParticipant.get(csrc) ?? null;
  }

  public resolveAudioTarget(participantId: string): ResolvedAudioTarget {
    const csrc = this.participantToCsrc.get(participantId);
    if (csrc !== undefined) {
      return { kind: 'csrc', csrc };
    }

    // Fallback for 1-on-1 calls where WebRTC does not populate CSRC headers.
    if (
      this.remoteParticipants.size === 1 &&
      this.remoteParticipants.has(participantId)
    ) {
      if (this.slots.length === 1) {
        const onlySlot = this.slots[0];
        if (onlySlot && onlySlot.csrc === null) {
          return { kind: 'single-slot', slotId: onlySlot.slotId };
        }
      } else if (this.slots.length > 1) {
        // Meet allocates 3 audio slots; in a 1-on-1 call only 1 slot is usually unmuted,
        // though 2+ slots can initially report unmuted or all 3 can start muted.
        const unmutedSlots = this.slots.filter((slot) => !slot.remoteMuted);
        const soleUnmutedSlot = unmutedSlots[0];
        if (unmutedSlots.length === 1 && soleUnmutedSlot) {
          return { kind: 'single-slot', slotId: soleUnmutedSlot.slotId };
        }
        const targetSlots = unmutedSlots.length > 0 ? unmutedSlots : this.slots;
        return {
          kind: 'all-slots',
          slotIds: targetSlots.map((slot) => slot.slotId),
        };
      }
    }

    return { kind: 'unmapped' };
  }

  public resetMappings(): void {
    this.participantToCsrc.clear();
    this.csrcToParticipant.clear();
    this.lastCsrcActiveAt.clear();
    this.lastParticipantSpeakingAt.clear();
    this.candidateScores.clear();
  }

  private evaluate(now: number): void {
    this.pruneStaleActivity(now);

    const activeAllCsrcs: number[] = [];
    const activeUnmappedCsrcs: number[] = [];
    for (const [csrc, activeAt] of this.lastCsrcActiveAt.entries()) {
      if (now - activeAt <= this.activityWindowMs) {
        activeAllCsrcs.push(csrc);
        if (!this.csrcToParticipant.has(csrc)) {
          activeUnmappedCsrcs.push(csrc);
        }
      }
    }

    if (activeUnmappedCsrcs.length === 0) {
      this.evaluateSlotTakeover(activeAllCsrcs, now);
      return;
    }

    // Strict anti-crosstalk rule: never guess when multiple unmapped CSRCs speak together.
    if (activeUnmappedCsrcs.length !== 1) {
      return;
    }

    const activeCsrc = activeUnmappedCsrcs[0];
    if (activeCsrc === undefined) {
      return;
    }

    const unmappedRemotes: ParticipantSnapshot[] = [];
    for (const participant of this.remoteParticipants.values()) {
      if (!this.participantToCsrc.has(participant.participantId)) {
        unmappedRemotes.push(participant);
      }
    }

    if (unmappedRemotes.length === 0) {
      this.evaluateSlotMigration(activeCsrc, now);
      return;
    }

    // Tier 1: Exactly one unmapped participant has a recent DOM speaking signal.
    const speakingCandidates = unmappedRemotes.filter((participant) => {
      if (participant.isRemoteMuted === true) {
        return false;
      }
      const spokenAt = this.lastParticipantSpeakingAt.get(
        participant.participantId,
      );
      return spokenAt !== undefined && now - spokenAt <= this.activityWindowMs;
    });

    if (speakingCandidates.length === 1) {
      const candidate = speakingCandidates[0];
      if (candidate) {
        this.recordEvidence(
          candidate.participantId,
          activeCsrc,
          this.domSpeakerConfirmTicks,
          now,
        );
      }
      return;
    }

    // Multiple people visibly speaking at once -> ambiguous, skip.
    if (speakingCandidates.length > 1) {
      return;
    }

    // Tier 3 (fast path): 1-on-1 call with a single remote participant who is not muted.
    const soleRemote = unmappedRemotes[0];
    if (
      this.remoteParticipants.size === 1 &&
      unmappedRemotes.length === 1 &&
      soleRemote &&
      soleRemote.isRemoteMuted !== true
    ) {
      this.confirmMapping(soleRemote.participantId, activeCsrc);
      return;
    }

    // Tier 2: Mute-elimination when all other unmapped participants are explicitly muted.
    const explicitlyUnmuted = unmappedRemotes.filter(
      (p) => p.isRemoteMuted === false,
    );
    const unknownMuteState = unmappedRemotes.filter(
      (p) => p.isRemoteMuted === null,
    );

    if (explicitlyUnmuted.length === 1 && unknownMuteState.length === 0) {
      const soleUnmuted = explicitlyUnmuted[0];
      if (soleUnmuted) {
        this.recordEvidence(
          soleUnmuted.participantId,
          activeCsrc,
          this.soleUnmutedConfirmTicks,
          now,
        );
      }
    }
  }

  private isCsrcRecentlyActive(csrc: number, now: number): boolean {
    const activeAt = this.lastCsrcActiveAt.get(csrc);
    return activeAt !== undefined && now - activeAt <= this.activityWindowMs;
  }

  private evaluateSlotMigration(activeCsrc: number, now: number): void {
    const dormantMapped: ParticipantSnapshot[] = [];
    for (const participant of this.remoteParticipants.values()) {
      const boundCsrc = this.participantToCsrc.get(participant.participantId);
      if (
        boundCsrc !== undefined &&
        boundCsrc !== activeCsrc &&
        !this.isCsrcRecentlyActive(boundCsrc, now)
      ) {
        dormantMapped.push(participant);
      }
    }

    if (dormantMapped.length === 0) return;

    // 1-on-1 slot migration: sole remote moved to a different output slot.
    const soleDormant = dormantMapped[0];
    if (
      this.remoteParticipants.size === 1 &&
      dormantMapped.length === 1 &&
      soleDormant &&
      soleDormant.isRemoteMuted !== true
    ) {
      this.confirmMapping(soleDormant.participantId, activeCsrc);
      return;
    }

    const speakingMapped = dormantMapped.filter((participant) => {
      if (participant.isRemoteMuted === true) return false;
      const spokenAt = this.lastParticipantSpeakingAt.get(participant.participantId);
      return spokenAt !== undefined && now - spokenAt <= this.activityWindowMs;
    });

    if (speakingMapped.length === 1 && speakingMapped[0]) {
      this.recordEvidence(
        speakingMapped[0].participantId,
        activeCsrc,
        this.domSpeakerConfirmTicks,
        now,
      );
    }
  }

  private evaluateSlotTakeover(activeAllCsrcs: number[], now: number): void {
    if (activeAllCsrcs.length !== 1) return;
    const activeCsrc = activeAllCsrcs[0];
    if (activeCsrc === undefined) return;

    const currentOwnerId = this.csrcToParticipant.get(activeCsrc);
    if (!currentOwnerId) return;

    const currentOwner = this.remoteParticipants.get(currentOwnerId);
    const ownerSpokenAt = this.lastParticipantSpeakingAt.get(currentOwnerId);
    const ownerIsQuiet =
      !currentOwner ||
      currentOwner.isRemoteMuted === true ||
      ownerSpokenAt === undefined ||
      now - ownerSpokenAt > this.activityWindowMs * 2;
    if (!ownerIsQuiet) return;

    const speakingUnmapped: ParticipantSnapshot[] = [];
    for (const participant of this.remoteParticipants.values()) {
      if (this.participantToCsrc.has(participant.participantId)) continue;
      if (participant.isRemoteMuted === true) continue;
      const spokenAt = this.lastParticipantSpeakingAt.get(participant.participantId);
      if (spokenAt !== undefined && now - spokenAt <= this.activityWindowMs) {
        speakingUnmapped.push(participant);
      }
    }

    if (speakingUnmapped.length === 1 && speakingUnmapped[0]) {
      this.recordEvidence(
        speakingUnmapped[0].participantId,
        activeCsrc,
        this.domSpeakerConfirmTicks,
        now,
      );
    }
  }

  private recordEvidence(
    participantId: string,
    csrc: number,
    threshold: number,
    now: number,
  ): void {
    let byCsrc = this.candidateScores.get(participantId);
    if (!byCsrc) {
      byCsrc = new Map<number, CandidateScoreState>();
      this.candidateScores.set(participantId, byCsrc);
    }

    const existing = byCsrc.get(csrc);
    if (existing) {
      if (now - existing.lastTickAt < this.minTickIntervalMs) {
        return;
      }
      existing.score += 1;
      existing.lastTickAt = now;
      if (existing.score >= threshold) {
        this.confirmMapping(participantId, csrc);
      }
      return;
    }

    if (threshold <= 1) {
      this.confirmMapping(participantId, csrc);
      return;
    }

    byCsrc.set(csrc, { score: 1, lastTickAt: now });
  }

  private confirmMapping(participantId: string, csrc: number): void {
    const previousCsrc = this.participantToCsrc.get(participantId);
    if (previousCsrc !== undefined && previousCsrc !== csrc) {
      this.csrcToParticipant.delete(previousCsrc);
    }

    const previousParticipant = this.csrcToParticipant.get(csrc);
    if (
      previousParticipant !== undefined &&
      previousParticipant !== participantId
    ) {
      this.participantToCsrc.delete(previousParticipant);
    }

    this.participantToCsrc.set(participantId, csrc);
    this.csrcToParticipant.set(csrc, participantId);
    this.candidateScores.delete(participantId);

    for (const scores of this.candidateScores.values()) {
      scores.delete(csrc);
    }

    this.onMappingResolved?.(participantId, csrc, previousCsrc ?? null);
  }

  private pruneStaleActivity(now: number): void {
    const expiry = this.activityWindowMs * 2;
    for (const [csrc, activeAt] of this.lastCsrcActiveAt.entries()) {
      if (now - activeAt > expiry) {
        this.lastCsrcActiveAt.delete(csrc);
      }
    }
    for (const [participantId, spokenAt] of this.lastParticipantSpeakingAt.entries()) {
      if (now - spokenAt > expiry) {
        this.lastParticipantSpeakingAt.delete(participantId);
      }
    }
  }
}