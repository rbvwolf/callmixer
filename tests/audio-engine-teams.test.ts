import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../src/core/audio-engine';

class FakeAudioParam {
  public value = 1;
  public cancelScheduledValues(): void {}
  public setValueAtTime(v: number): void {
    this.value = v;
  }
  public linearRampToValueAtTime(v: number): void {
    this.value = v;
  }
  public setTargetAtTime(v: number): void {
    this.value = v;
  }
}

class FakeAudioNode {
  public connect(): void {}
  public disconnect(): void {}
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
  public state: AudioContextState = 'running';
  public currentTime = 0;
  public sampleRate = 48_000;
  public destination = new FakeAudioNode();

  public createMediaStreamSource(): FakeAudioNode {
    return new FakeAudioNode();
  }
  public createGain(): FakeGainNode {
    return new FakeGainNode();
  }
  public createDynamicsCompressor(): FakeCompressorNode {
    return new FakeCompressorNode();
  }
  public async resume(): Promise<void> {
    this.state = 'running';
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

function createFakeTrack(id: string): MediaStreamTrack {
  return {
    id,
    kind: 'audio',
    enabled: true,
    muted: false,
    readyState: 'live',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as MediaStreamTrack;
}

const g = globalThis as Record<string, unknown>;
const originalGlobals = {
  AudioContext: g.AudioContext,
  MediaStream: g.MediaStream,
};

describe('AudioEngine single-mixed-csrc (MS Teams)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    g.AudioContext = FakeAudioContext;
    g.MediaStream = FakeMediaStream;
  });

  afterEach(() => {
    vi.useRealTimers();
    g.AudioContext = originalGlobals.AudioContext;
    g.MediaStream = originalGlobals.MediaStream;
  });

  it('does not fall back to getSynchronizationSources() when getContributingSources() has no fresh entries', () => {
    const getSynchronizationSources = vi.fn(() => [
      { timestamp: 1000, source: 99999, audioLevel: 0.5 },
    ]);
    const getContributingSources = vi.fn(() => []);
    const receiver = {
      getContributingSources,
      getSynchronizationSources,
    } as unknown as RTCRtpReceiver;

    const engine = new AudioEngine({ mode: 'single-mixed-csrc' });
    engine.registerTrack({
      track: createFakeTrack('track-1'),
      streamId: 'stream-1',
      mid: '0',
      pcId: 'pc-1',
      receiver,
    });

    vi.advanceTimersByTime(100);

    expect(getContributingSources).toHaveBeenCalled();
    expect(getSynchronizationSources).not.toHaveBeenCalled();
    expect(engine.getSlotsSnapshot()[0]?.csrc).toBeNull();

    engine.destroy();
  });

  it('prefers unmuted active CSRC during overlap and keeps muted CSRC when other is below active threshold', () => {
    let contributing: Array<{ timestamp: number; source: number; audioLevel?: number }> = [];
    const receiver = {
      getContributingSources: () => contributing,
      getSynchronizationSources: () => [],
    } as unknown as RTCRtpReceiver;

    const engine = new AudioEngine({ mode: 'single-mixed-csrc' });
    engine.registerTrack({
      track: createFakeTrack('track-2'),
      streamId: 'stream-2',
      mid: '0',
      pcId: 'pc-1',
      receiver,
    });

    // Locally mute csrc=414.
    engine.setCsrcGain(414, 0, true);

    // Overlap: muted 414 is louder (0.45), unmuted 627 is active (0.18) -> select 627.
    contributing = [
      { timestamp: 2000, source: 414, audioLevel: 0.45 },
      { timestamp: 2000, source: 627, audioLevel: 0.18 },
    ];
    vi.advanceTimersByTime(100);
    expect(engine.getSlotsSnapshot()[0]?.csrc).toBe(627);

    // Now 627 drops below active threshold (0.002 < 0.015) -> keep muted 414 selected.
    contributing = [
      { timestamp: 3000, source: 414, audioLevel: 0.45 },
      { timestamp: 3000, source: 627, audioLevel: 0.002 },
    ];
    vi.advanceTimersByTime(100);
    expect(engine.getSlotsSnapshot()[0]?.csrc).toBe(414);

    engine.destroy();
  });
});
