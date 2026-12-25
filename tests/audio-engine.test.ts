import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine, uiGainToAudioGain } from '../src/core/audio-engine';
import { AUDIO_LIMITS } from '../src/core/types';

class FakeAudioParam {
  public value = 1;
  public cancelScheduledValues = vi.fn();
  public setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
}

class FakeAudioNode {
  public connect = vi.fn();
  public disconnect = vi.fn();
}

class FakeGainNode extends FakeAudioNode {
  public gain = new FakeAudioParam();
}

class FakeCompressorNode extends FakeAudioNode {
  public threshold = new FakeAudioParam();
  public knee = new FakeAudioParam();
  public ratio = new FakeAudioParam();
  public attack = new FakeAudioParam();
  public release = new FakeAudioParam();
}

class FakeAudioContext {
  public static lastInstance: FakeAudioContext | null = null;
  public state: AudioContextState = 'running';
  public currentTime = 1.5;
  public sampleRate = 48_000;
  public destination = new FakeAudioNode();
  public lastGainNode: FakeGainNode | null = null;

  constructor() {
    FakeAudioContext.lastInstance = this;
  }

  public createMediaStreamSource(): FakeAudioNode {
    return new FakeAudioNode();
  }
  public createGain(): FakeGainNode {
    const node = new FakeGainNode();
    this.lastGainNode = node;
    return node;
  }
  public createDynamicsCompressor(): FakeCompressorNode {
    return new FakeCompressorNode();
  }
  public async resume(): Promise<void> {
    this.state = 'running';
  }
  public async suspend(): Promise<void> {
    this.state = 'suspended';
  }
  public async close(): Promise<void> {
    this.state = 'closed';
  }
  public addEventListener(): void {}
  public removeEventListener(): void {}
}

class FakeMediaStream {
  constructor(public readonly tracks: unknown[] = []) {}
}

function createFakeAudioElement(): HTMLAudioElement {
  return {
    muted: false,
    volume: 1,
    autoplay: false,
    paused: true,
    srcObject: null,
    play: vi.fn(async () => undefined),
    pause: vi.fn(),
  } as unknown as HTMLAudioElement;
}

function createFakeTrack(id: string): MediaStreamTrack {
  return {
    id,
    kind: 'audio',
    enabled: true,
    muted: false,
    readyState: 'live',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaStreamTrack;
}

const g = globalThis as Record<string, unknown>;
const originalGlobals = {
  AudioContext: g.AudioContext,
  MediaStream: g.MediaStream,
  document: g.document,
};

describe('AudioEngine multi-slot-csrc', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeAudioContext.lastInstance = null;
    g.AudioContext = FakeAudioContext;
    g.MediaStream = FakeMediaStream;
    g.document = {
      createElement: (tag: string) =>
        tag === 'audio' ? createFakeAudioElement() : ({} as HTMLElement),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    g.AudioContext = originalGlobals.AudioContext;
    g.MediaStream = originalGlobals.MediaStream;
    g.document = originalGlobals.document;
  });

  it('registerTrack creates a slot with default gain 1.0 and fires callbacks', async () => {
    const onKeepAliveElement = vi.fn();
    const onAudioContextCreated = vi.fn();
    const onSlotsUpdate = vi.fn();

    const engine = new AudioEngine({
      mode: 'multi-slot-csrc',
      callbacks: {
        onKeepAliveElement,
        onAudioContextCreated,
        onSlotsUpdate,
      },
    });

    const slot = engine.registerTrack({
      track: createFakeTrack('t-1'),
      streamId: 'stream-1',
      mid: '0',
      pcId: 'pc-1',
    });

    expect(slot).not.toBeNull();
    expect(slot?.slotId).toBe('t-1');
    expect(slot?.gain).toBe(AUDIO_LIMITS.DEFAULT_GAIN);
    expect(slot?.muted).toBe(false);
    expect(onAudioContextCreated).toHaveBeenCalledTimes(1);
    expect(onKeepAliveElement).toHaveBeenCalledTimes(1);
    expect(onSlotsUpdate).toHaveBeenCalled();
    expect(engine.hasTrack('t-1')).toBe(true);

    await engine.destroy();
  });

  it('setSlotGain and setCsrcGain update gain/muted state and ramp via setTargetAtTime', async () => {
    let contributing = [{ timestamp: 1000, source: 777, audioLevel: 0.4 }];
    const receiver = {
      getContributingSources: () => contributing,
      getSynchronizationSources: () => [],
    } as unknown as RTCRtpReceiver;

    const engine = new AudioEngine({ mode: 'multi-slot-csrc' });
    engine.registerTrack({
      track: createFakeTrack('t-2'),
      streamId: 'stream-2',
      mid: '1',
      pcId: 'pc-1',
      receiver,
    });

    const gainParam = FakeAudioContext.lastInstance!.lastGainNode!.gain;

    // setSlotGain ramps via setTargetAtTime.
    const updated = engine.setSlotGain('t-2', 1.5, false);
    expect(updated?.gain).toBe(1.5);
    expect(updated?.muted).toBe(false);
    expect(gainParam.setTargetAtTime).toHaveBeenLastCalledWith(
      uiGainToAudioGain(1.5),
      1.5,
      AUDIO_LIMITS.RAMP_TIME_CONSTANT_SEC,
    );

    // Poll binds csrc=777, then setCsrcGain updates and mutes that bound slot.
    vi.advanceTimersByTime(AUDIO_LIMITS.CSRC_POLL_INTERVAL_MS);
    expect(engine.getSlotsSnapshot()[0]?.csrc).toBe(777);

    engine.setCsrcGain(777, 0.8, true);
    const afterCsrc = engine.getSlotsSnapshot()[0];
    expect(afterCsrc?.gain).toBe(0.8);
    expect(afterCsrc?.muted).toBe(true);
    expect(gainParam.setTargetAtTime).toHaveBeenLastCalledWith(
      0,
      1.5,
      AUDIO_LIMITS.RAMP_TIME_CONSTANT_SEC,
    );

    contributing = [];
    await engine.destroy();
  });

  it('resetAll() restores all slots to default gain and clears saved CSRC prefs', async () => {
    let contributing = [{ timestamp: 1000, source: 555, audioLevel: 0.3 }];
    const receiver = {
      getContributingSources: () => contributing,
      getSynchronizationSources: () => [],
    } as unknown as RTCRtpReceiver;

    const engine = new AudioEngine({ mode: 'multi-slot-csrc' });
    engine.registerTrack({
      track: createFakeTrack('t-3'),
      streamId: 'stream-3',
      mid: '0',
      pcId: 'pc-1',
      receiver,
    });

    vi.advanceTimersByTime(AUDIO_LIMITS.CSRC_POLL_INTERVAL_MS);
    engine.setCsrcGain(555, 0.4, true);
    expect(engine.getSlotsSnapshot()[0]?.muted).toBe(true);

    engine.resetAll();
    const afterReset = engine.getSlotsSnapshot()[0];
    expect(afterReset?.gain).toBe(AUDIO_LIMITS.DEFAULT_GAIN);
    expect(afterReset?.muted).toBe(false);

    // Subsequent poll for the same CSRC should NOT reapply the cleared mute pref.
    contributing = [{ timestamp: 2000, source: 555, audioLevel: 0.35 }];
    vi.advanceTimersByTime(AUDIO_LIMITS.CSRC_POLL_INTERVAL_MS);
    expect(engine.getSlotsSnapshot()[0]?.gain).toBe(AUDIO_LIMITS.DEFAULT_GAIN);
    expect(engine.getSlotsSnapshot()[0]?.muted).toBe(false);

    await engine.destroy();
  });

  it('removeTrack() and destroy() detach tracks and transition status to closed', async () => {
    const engine = new AudioEngine({ mode: 'multi-slot-csrc' });
    const track = createFakeTrack('t-4');
    engine.registerTrack({
      track,
      streamId: 'stream-4',
      mid: '0',
      pcId: 'pc-1',
    });

    expect(engine.hasTrack('t-4')).toBe(true);
    engine.removeTrack('t-4');
    expect(engine.hasTrack('t-4')).toBe(false);
    expect(engine.getSlotsSnapshot()).toHaveLength(0);
    expect(track.removeEventListener).toHaveBeenCalled();

    await engine.destroy();
    expect(engine.getStatus()).toBe('closed');
  });
});
