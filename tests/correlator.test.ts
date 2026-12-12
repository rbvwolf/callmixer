import { describe, expect, it, vi } from 'vitest';
import type { ParticipantSnapshot } from '../src/adapters/base-adapter';
import { CsrcCorrelator } from '../src/core/correlator';
import type { AudioSlotState } from '../src/core/types';

function makeParticipant(
  id: string,
  overrides?: Partial<ParticipantSnapshot>,
): ParticipantSnapshot {
  return {
    participantId: id,
    storageKey: `name:${id}`,
    displayName: id,
    isSpeaking: false,
    isRemoteMuted: null,
    isSelf: false,
    lastSeenAt: 1000,
    ...overrides,
  };
}

function makeSlot(
  slotId: string,
  overrides?: Partial<AudioSlotState>,
): AudioSlotState {
  return {
    slotId,
    streamId: `stream-${slotId}`,
    mid: slotId,
    pcId: 'pc-1',
    csrc: null,
    audioLevel: 0,
    gain: 1,
    muted: false,
    remoteMuted: false,
    ...overrides,
  };
}

describe('CsrcCorrelator', () => {
  it('Tier 1: confirms CSRC mapping after 2 unambiguous ticks >= 80ms apart and fires onMappingResolved', () => {
    const onMappingResolved = vi.fn();
    const correlator = new CsrcCorrelator({ onMappingResolved });

    const participants = [
      makeParticipant('p1', { isSpeaking: true, isRemoteMuted: false }),
      makeParticipant('p2', { isSpeaking: false, isRemoteMuted: false }),
    ];

    // Tick 1 at t = 1000
    correlator.updateParticipants(participants, 1000);
    correlator.updateSlots([makeSlot('0', { csrc: 101, audioLevel: 0.12 })], 1000);
    expect(correlator.getCsrcForParticipant('p1')).toBeNull();
    expect(onMappingResolved).not.toHaveBeenCalled();

    // Too early tick at t = 1050 (< 80ms gap) should not confirm
    correlator.updateSlots([makeSlot('0', { csrc: 101, audioLevel: 0.15 })], 1050);
    expect(correlator.getCsrcForParticipant('p1')).toBeNull();
    expect(onMappingResolved).not.toHaveBeenCalled();

    // Tick 2 at t = 1090 (>= 80ms gap) confirms mapping
    correlator.updateSlots([makeSlot('0', { csrc: 101, audioLevel: 0.14 })], 1090);
    expect(correlator.getCsrcForParticipant('p1')).toBe(101);
    expect(correlator.getParticipantForCsrc(101)).toBe('p1');
    expect(correlator.resolveAudioTarget('p1')).toEqual({
      kind: 'csrc',
      csrc: 101,
    });
    expect(onMappingResolved).toHaveBeenCalledTimes(1);
    expect(onMappingResolved).toHaveBeenCalledWith('p1', 101, null);
  });

  it('Anti-crosstalk: does not bind when 2 unmapped CSRCs or 2 unmapped DOM speakers are active simultaneously', () => {
    const onMappingResolved = vi.fn();
    const correlator = new CsrcCorrelator({ onMappingResolved });

    // Case A: 2 unmapped CSRCs active at once
    correlator.updateParticipants(
      [
        makeParticipant('p1', { isSpeaking: true, isRemoteMuted: false }),
        makeParticipant('p2', { isSpeaking: false, isRemoteMuted: false }),
      ],
      1000,
    );
    correlator.updateSlots(
      [
        makeSlot('0', { csrc: 101, audioLevel: 0.15 }),
        makeSlot('1', { csrc: 202, audioLevel: 0.2 }),
      ],
      1000,
    );
    correlator.updateSlots(
      [
        makeSlot('0', { csrc: 101, audioLevel: 0.15 }),
        makeSlot('1', { csrc: 202, audioLevel: 0.2 }),
      ],
      1100,
    );
    expect(correlator.getCsrcForParticipant('p1')).toBeNull();
    expect(correlator.getCsrcForParticipant('p2')).toBeNull();
    expect(onMappingResolved).not.toHaveBeenCalled();

    // Case B: 1 active CSRC but 2 unmapped DOM speakers active at once
    const correlatorB = new CsrcCorrelator({ onMappingResolved });
    correlatorB.updateParticipants(
      [
        makeParticipant('p1', { isSpeaking: true, isRemoteMuted: false }),
        makeParticipant('p2', { isSpeaking: true, isRemoteMuted: false }),
      ],
      2000,
    );
    correlatorB.updateSlots([makeSlot('0', { csrc: 303, audioLevel: 0.18 })], 2000);
    correlatorB.updateSlots([makeSlot('0', { csrc: 303, audioLevel: 0.18 })], 2100);

    expect(correlatorB.getCsrcForParticipant('p1')).toBeNull();
    expect(correlatorB.getCsrcForParticipant('p2')).toBeNull();
    expect(onMappingResolved).not.toHaveBeenCalled();
  });

  it('Tier 2: mute-elimination binds sole unmuted participant after 3 ticks', () => {
    const onMappingResolved = vi.fn();
    const correlator = new CsrcCorrelator({ onMappingResolved });

    const participants = [
      makeParticipant('p1', { isSpeaking: false, isRemoteMuted: true }),
      makeParticipant('p2', { isSpeaking: false, isRemoteMuted: false }),
      makeParticipant('p3', { isSpeaking: false, isRemoteMuted: true }),
    ];

    correlator.updateParticipants(participants, 1000);

    // Tick 1
    correlator.updateSlots([makeSlot('0', { csrc: 404, audioLevel: 0.1 })], 1000);
    expect(correlator.getCsrcForParticipant('p2')).toBeNull();

    // Tick 2 (>= 80ms later)
    correlator.updateSlots([makeSlot('0', { csrc: 404, audioLevel: 0.12 })], 1100);
    expect(correlator.getCsrcForParticipant('p2')).toBeNull();

    // Tick 3 (>= 80ms later) confirms sole unmuted participant
    correlator.updateSlots([makeSlot('0', { csrc: 404, audioLevel: 0.14 })], 1200);
    expect(correlator.getCsrcForParticipant('p2')).toBe(404);
    expect(onMappingResolved).toHaveBeenCalledTimes(1);
    expect(onMappingResolved).toHaveBeenCalledWith('p2', 404, null);
  });

  it('Tier 3: 1-on-1 instant CSRC bind and single-slot fallback when csrc is null', () => {
    // Single-slot fallback when WebRTC does not populate CSRC
    const fallbackCorrelator = new CsrcCorrelator();
    fallbackCorrelator.updateParticipants(
      [makeParticipant('p1', { isRemoteMuted: false })],
      1000,
    );
    fallbackCorrelator.updateSlots(
      [makeSlot('slot-0', { csrc: null, audioLevel: 0.1 })],
      1000,
    );

    expect(fallbackCorrelator.getCsrcForParticipant('p1')).toBeNull();
    expect(fallbackCorrelator.resolveAudioTarget('p1')).toEqual({
      kind: 'single-slot',
      slotId: 'slot-0',
    });

    // Multi-slot 1-on-1 fallback (Meet allocates 3 audio slots; 1 unmuted, 2 remoteMuted)
    const multiSlotFallback = new CsrcCorrelator();
    multiSlotFallback.updateParticipants(
      [makeParticipant('p1', { isRemoteMuted: false })],
      1000,
    );
    multiSlotFallback.updateSlots(
      [
        makeSlot('slot-3', { mid: '3', csrc: null, remoteMuted: false }),
        makeSlot('slot-4', { mid: '4', csrc: null, remoteMuted: true }),
        makeSlot('slot-5', { mid: '5', csrc: null, remoteMuted: true }),
      ],
      1000,
    );
    expect(multiSlotFallback.resolveAudioTarget('p1')).toEqual({
      kind: 'single-slot',
      slotId: 'slot-3',
    });

    // Multi-slot 1-on-1 fallback when 2 slots are unmuted (e.g. Meet mid=3,4 unmuted)
    const twoUnmutedFallback = new CsrcCorrelator();
    twoUnmutedFallback.updateParticipants(
      [makeParticipant('p1', { isRemoteMuted: false })],
      1000,
    );
    twoUnmutedFallback.updateSlots(
      [
        makeSlot('slot-3', { mid: '3', csrc: null, remoteMuted: false }),
        makeSlot('slot-4', { mid: '4', csrc: null, remoteMuted: false }),
        makeSlot('slot-5', { mid: '5', csrc: null, remoteMuted: true }),
      ],
      1000,
    );
    expect(twoUnmutedFallback.resolveAudioTarget('p1')).toEqual({
      kind: 'all-slots',
      slotIds: ['slot-3', 'slot-4'],
    });

    // 1-on-1 instant CSRC bind when a CSRC appears
    const onMappingResolved = vi.fn();
    const instantCorrelator = new CsrcCorrelator({ onMappingResolved });
    instantCorrelator.updateParticipants(
      [
        makeParticipant('self', { isSelf: true }),
        makeParticipant('p1', { isSpeaking: false, isRemoteMuted: false }),
      ],
      1000,
    );
    instantCorrelator.updateSlots(
      [makeSlot('slot-0', { csrc: 505, audioLevel: 0.09 })],
      1000,
    );

    expect(instantCorrelator.getCsrcForParticipant('p1')).toBe(505);
    expect(instantCorrelator.resolveAudioTarget('p1')).toEqual({
      kind: 'csrc',
      csrc: 505,
    });
    expect(onMappingResolved).toHaveBeenCalledTimes(1);
    expect(onMappingResolved).toHaveBeenCalledWith('p1', 505, null);
  });

  it('passes previousCsrc when a participant is re-mapped to a new CSRC', () => {
    const onMappingResolved = vi.fn();
    const correlator = new CsrcCorrelator({ onMappingResolved });

    const participants = [
      makeParticipant('p1', { isSpeaking: false, isRemoteMuted: false }),
    ];

    // Initial 1-on-1 instant bind to CSRC 101
    correlator.updateParticipants(participants, 1000);
    correlator.updateSlots([makeSlot('0', { csrc: 101, audioLevel: 0.12 })], 1000);
    expect(onMappingResolved).toHaveBeenCalledWith('p1', 101, null);

    // Re-map to new CSRC 202 after 2 unambiguous ticks >= 80ms apart
    correlator.updateParticipants(participants, 2000);
    correlator.updateSlots([makeSlot('0', { csrc: 202, audioLevel: 0.14 })], 2000);
    correlator.updateParticipants(participants, 2100);
    correlator.updateSlots([makeSlot('0', { csrc: 202, audioLevel: 0.15 })], 2100);

    expect(correlator.getCsrcForParticipant('p1')).toBe(202);
    expect(onMappingResolved).toHaveBeenLastCalledWith('p1', 202, 101);
  });
});
