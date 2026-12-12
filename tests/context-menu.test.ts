import { describe, expect, it } from 'vitest';
import {
  SNAP_MAX_PERCENT,
  SNAP_MIN_PERCENT,
  snapVolumePercent,
} from '../src/ui/context-menu';

describe('snapVolumePercent piecewise magnetic snapping', () => {
  it('snaps to 100 within [SNAP_MIN_PERCENT, SNAP_MAX_PERCENT] ([97, 103])', () => {
    expect(SNAP_MIN_PERCENT).toBe(97);
    expect(SNAP_MAX_PERCENT).toBe(103);

    expect(snapVolumePercent(97)).toBe(100);
    expect(snapVolumePercent(98.5)).toBe(100);
    expect(snapVolumePercent(100)).toBe(100);
    expect(snapVolumePercent(101.5)).toBe(100);
    expect(snapVolumePercent(103)).toBe(100);

    expect(snapVolumePercent(96.9)).toBeLessThan(100);
    expect(snapVolumePercent(103.1)).toBeGreaterThan(100);
  });

  it('snaps to every 10% mark within ±1.25%', () => {
    expect(snapVolumePercent(9.2)).toBe(10);
    expect(snapVolumePercent(10.8)).toBe(10);
    expect(snapVolumePercent(49.0)).toBe(50);

    for (let mark = 10; mark <= 190; mark += 10) {
      if (mark === 100) {
        continue;
      }
      expect(snapVolumePercent(mark - 1.25)).toBe(mark);
      expect(snapVolumePercent(mark)).toBe(mark);
      expect(snapVolumePercent(mark + 1.25)).toBe(mark);
    }
  });

  it('is monotonically non-decreasing across 0.0..200.0 at 0.1 step and reaches every integer 0..200', () => {
    const reached = new Set<number>();
    let prev = snapVolumePercent(0);
    reached.add(prev);

    for (let tenth = 1; tenth <= 2000; tenth += 1) {
      const raw = tenth / 10;
      const snapped = snapVolumePercent(raw);
      expect(snapped).toBeGreaterThanOrEqual(prev);
      reached.add(snapped);
      prev = snapped;
    }

    for (let n = 0; n <= 200; n += 1) {
      expect(reached.has(n)).toBe(true);
    }
    expect(reached.has(9)).toBe(true);
    expect(reached.has(11)).toBe(true);
    expect(reached.has(99)).toBe(true);
    expect(reached.has(101)).toBe(true);
  });

  it('bypasses snapping and rounds linearly when bypassSnap is true', () => {
    expect(snapVolumePercent(98, true)).toBe(98);
    expect(snapVolumePercent(98.4, true)).toBe(98);
    expect(snapVolumePercent(98.6, true)).toBe(99);
    expect(snapVolumePercent(10, true)).toBe(10);
    expect(snapVolumePercent(9.2, true)).toBe(9);
    expect(snapVolumePercent(10.8, true)).toBe(11);
    expect(snapVolumePercent(49.0, true)).toBe(49);
  });
});
