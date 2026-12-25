import { afterEach, describe, expect, it } from 'vitest';
import {
  detectLocale,
  formatPercent,
  getLocale,
  setLocale,
  t,
} from '../src/core/i18n';

describe('i18n', () => {
  afterEach(() => {
    setLocale(null);
  });

  it('uses en locale strings and formats percentage as 120%', () => {
    setLocale('en');
    expect(getLocale()).toBe('en');
    expect(t('volumeLabel')).toBe('User Volume');
    expect(t('mutedBadge')).toBe('Muted');
    expect(t('resetAction')).toBe('Reset to 100%');
    expect(formatPercent(120)).toBe('120%');
  });

  it('detects/overrides tr locale and formats percentage as %120', () => {
    expect(detectLocale('tr')).toBe('tr');
    expect(detectLocale('tr-TR')).toBe('tr');

    setLocale('tr');
    expect(getLocale()).toBe('tr');
    expect(t('volumeLabel')).toBe('Kullanıcı Sesi');
    expect(t('mutedBadge')).toBe('Susturuldu');
    expect(t('resetAction')).toBe('%100 Sıfırla');
    expect(formatPercent(120)).toBe('%120');
  });

  it('falls back to en for unsupported locale codes', () => {
    expect(detectLocale('de-DE')).toBe('en');
    expect(detectLocale('fr')).toBe('en');
    expect(detectLocale('ja-JP')).toBe('en');
    expect(detectLocale('')).toBe('en');
  });
});
