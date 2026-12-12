import type { CallMixerPlatform, PlatformAudioMode } from '../core/types';

export interface ParticipantSnapshot {
  readonly participantId: string;
  readonly storageKey: string;
  readonly displayName: string;
  readonly isSpeaking: boolean;
  readonly isRemoteMuted: boolean | null;
  readonly isSelf: boolean;
  readonly lastSeenAt: number;
}

export interface ParticipantHitResult {
  readonly participantId: string;
  readonly storageKey: string;
  readonly displayName: string;
  readonly element: HTMLElement;
}

export interface AdapterCallbacks {
  readonly onParticipantsChange: (participants: ParticipantSnapshot[]) => void;
}

export interface MeetingAdapter {
  readonly platform: CallMixerPlatform;
  readonly audioMode: PlatformAudioMode;
  matches(hostname: string): boolean;
  start(callbacks: AdapterCallbacks): void;
  stop(): void;
  resolveParticipantFromTarget(
    target: EventTarget | null,
  ): ParticipantHitResult | null;
  getParticipants(): ParticipantSnapshot[];
}

export function buildParticipantStorageKey(
  participantId: string,
  displayName: string,
  fallbackName = 'Participant',
): string {
  const normalizedName = displayName.trim().toLowerCase().replace(/\s+/g, ' ');
  if (
    normalizedName.length >= 2 &&
    normalizedName !== fallbackName.toLowerCase()
  ) {
    return `name:${normalizedName}`;
  }
  return `id:${participantId.trim()}`;
}