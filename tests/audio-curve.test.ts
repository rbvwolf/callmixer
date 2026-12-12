import { describe, expect, it } from 'vitest';
import { clampGain, uiGainToAudioGain } from '../src/core/audio-engine';

describe('audio-engine gain curve', () => {
  it('clampGain clamps negative to 0, >2 to 2, and non-finite to 1', () => {
    expect(clampGain(-0.5)).toBe(0);
    expect(clampGain(0)).toBe(0);
    expect(clampGain(1.25)).toBe(1.25);
    expect(clampGain(2)).toBe(2);
    expect(clampGain(3.5)).toBe(2);
    expect(clampGain(Number.NaN)).toBe(1);
    expect(clampGain(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampGain(Number.NEGATIVE_INFINITY)).toBe(1);
  });

  it('uiGainToAudioGain maps key points and is strictly monotonically increasing', () => {
    expect(uiGainToAudioGain(0)).toBe(0);
    expect(uiGainToAudioGain(0.5)).toBeCloseTo(0.3299, 3);
    expect(uiGainToAudioGain(1.0)).toBe(1.0);
    expect(uiGainToAudioGain(1.5)).toBe(2.0);
    expect(uiGainToAudioGain(2.0)).toBe(4.0);

    const points = [0, 0.05, 0.2, 0.4, 0.5, 0.75, 1.0, 1.2, 1.5, 1.7, 2.0];
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1]!;
      const curr = points[i]!;
      expect(uiGainToAudioGain(curr)).toBeGreaterThan(uiGainToAudioGain(prev));
    }
  });
});
