import { afterEach, describe, expect, it } from 'vitest';
import {
  detectLocale,
  formatPercent,
  getLocale,
  setLocale,
  t,
} from '../src/core/i18n';
import {
  clampMenuPosition,
  gainToPercent,
  percentToGain,
  shouldBypassForNativeMenu,
  snapVolumePercent,
} from '../src/ui/context-menu';

describe('i18n', () => {
  afterEach(() => {
    setLocale(null);
  });

  it('detects Turkish and falls back to English for other languages', () => {
    expect(detectLocale('tr')).toBe('tr');
    expect(detectLocale('tr-TR')).toBe('tr');
    expect(detectLocale('en-US')).toBe('en');
    expect(detectLocale('de-DE')).toBe('en');
  });

  it('formats percentages according to locale conventions', () => {
    expect(formatPercent(120, 'en')).toBe('120%');
    expect(formatPercent(120, 'tr')).toBe('%120');
    expect(formatPercent(245, 'tr')).toBe('%200');
    expect(formatPercent(-5, 'en')).toBe('0%');
  });

  it('supports runtime locale overrides', () => {
    setLocale('tr');
    expect(getLocale()).toBe('tr');
    expect(t('mutedBadge')).toBe('Susturuldu');

    setLocale('en');
    expect(getLocale()).toBe('en');
    expect(t('mutedBadge')).toBe('Muted');
  });
});

describe('context menu pure helpers', () => {
  it('snaps slider values within 97%–103% to 100% unless bypassed', () => {
    expect(snapVolumePercent(96)).toBeLessThan(100);
    expect(snapVolumePercent(97)).toBe(100);
    expect(snapVolumePercent(98)).toBe(100);
    expect(snapVolumePercent(100)).toBe(100);
    expect(snapVolumePercent(103)).toBe(100);
    expect(snapVolumePercent(104)).toBeGreaterThan(100);
    expect(snapVolumePercent(98, true)).toBe(98);
  });

  it('clamps out-of-range percentages and converts cleanly to gain', () => {
    expect(snapVolumePercent(-20)).toBe(0);
    expect(snapVolumePercent(250)).toBe(200);
    expect(gainToPercent(1.45)).toBe(145);
    expect(percentToGain(145)).toBe(1.45);
    expect(percentToGain(0)).toBe(0);
    expect(percentToGain(200)).toBe(2);
  });

  it('clamps menu coordinates inside viewport bounds', () => {
    expect(clampMenuPosition(100, 120, 268, 236, 1280, 720)).toEqual({
      left: 100,
      top: 120,
    });
    expect(clampMenuPosition(1200, 650, 268, 236, 1280, 720)).toEqual({
      left: 1004,
      top: 476,
    });
    expect(clampMenuPosition(-40, -10, 268, 236, 1280, 720)).toEqual({
      left: 8,
      top: 8,
    });
  });

  it('bypasses custom menu when Shift is held during right-click', () => {
    expect(shouldBypassForNativeMenu({ shiftKey: true })).toBe(true);
    expect(shouldBypassForNativeMenu({ shiftKey: false })).toBe(false);
  });
});