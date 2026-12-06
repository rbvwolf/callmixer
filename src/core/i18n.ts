export type SupportedLocale = 'en' | 'tr';

export interface I18nMessages {
  readonly volumeLabel: string;
  readonly mutedBadge: string;
  readonly muteAction: string;
  readonly unmuteAction: string;
  readonly resetAction: string;
  readonly resetAllAction: string;
  readonly nativeMenuHint: string;
  readonly menuAriaLabel: string;
  readonly sliderAriaLabel: string;
  readonly audioSuspendedNotice: string;
  readonly mixedModeNotice: string;
  readonly unmappedNotice: string;
}

export type I18nKey = keyof I18nMessages;

const DICTIONARIES: Record<SupportedLocale, I18nMessages> = {
  en: {
    volumeLabel: 'User Volume',
    mutedBadge: 'Muted',
    muteAction: 'Mute',
    unmuteAction: 'Unmute',
    resetAction: 'Reset to 100%',
    resetAllAction: 'Reset All',
    nativeMenuHint: 'Shift + Right-Click for native menu',
    menuAriaLabel: 'CallMixer volume controls',
    sliderAriaLabel: 'Participant volume percentage',
    audioSuspendedNotice: 'Interact with slider to resume audio',
    mixedModeNotice: 'Server-mixed audio: applies while speaking',
    unmappedNotice: 'Waiting for participant to speak',
  },
  tr: {
    volumeLabel: 'Kullanıcı Sesi',
    mutedBadge: 'Susturuldu',
    muteAction: 'Sustur',
    unmuteAction: 'Sesi Aç',
    resetAction: '%100 Sıfırla',
    resetAllAction: 'Tümünü Sıfırla',
    nativeMenuHint: 'Yerel menü için Shift + Sağ Tık',
    menuAriaLabel: 'CallMixer ses kontrolleri',
    sliderAriaLabel: 'Katılımcı ses yüzdesi',
    audioSuspendedNotice: 'Sesi etkinleştirmek için kaydırıcıyı oynatın',
    mixedModeNotice: 'Sunucu miksli ses: konuşurken uygulanır',
    unmappedNotice: 'Katılımcının konuşması bekleniyor',
  },
};

let localeOverride: SupportedLocale | null = null;

export function detectLocale(language?: string): SupportedLocale {
  const raw = (
    language ?? (typeof navigator !== 'undefined' ? navigator.language : 'en')
  )
    .trim()
    .toLowerCase();

  return raw.startsWith('tr') ? 'tr' : 'en';
}

export function getLocale(): SupportedLocale {
  return localeOverride ?? detectLocale();
}

export function setLocale(locale: SupportedLocale | null): void {
  localeOverride = locale;
}

export function t(key: I18nKey, locale?: SupportedLocale): string {
  const activeLocale = locale ?? getLocale();
  return DICTIONARIES[activeLocale][key];
}

export function formatPercent(
  percent: number,
  locale?: SupportedLocale,
): string {
  const activeLocale = locale ?? getLocale();
  const clamped = Math.max(0, Math.min(200, Math.round(percent)));
  return activeLocale === 'tr' ? `%${clamped}` : `${clamped}%`;
}