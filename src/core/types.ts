export type CallMixerPlatform = 'google-meet' | 'ms-teams';

export type AudioEngineStatus = 'idle' | 'suspended' | 'running' | 'closed';

export interface TrackDescriptor {
  trackId: string;
  streamId: string;
  mid: string | null;
  pcId: string;
  muted: boolean;
  volume: number;
  remoteMuted: boolean;
}

export interface StoredParticipantPref {
  volume: number;
  muted: boolean;
  updatedAt: number;
}

export interface StorageSchemaV1 {
  version: 1;
  entries: Record<string, StoredParticipantPref>;
}

export interface AudioSnapshot {
  status: AudioEngineStatus;
  tracks: TrackDescriptor[];
}

export type MainToIsolatedMessage =
  | { type: 'BRIDGE_READY'; timestamp: number }
  | { type: 'AUDIO_STATE_CHANGED'; status: AudioEngineStatus }
  | { type: 'TRACK_ADDED'; track: TrackDescriptor }
  | { type: 'TRACK_REMOVED'; trackId: string }
  | { type: 'TRACK_UPDATED'; track: TrackDescriptor }
  | { type: 'SNAPSHOT_RESPONSE'; snapshot: AudioSnapshot };

export type IsolatedToMainMessage =
  | { type: 'PING' }
  | { type: 'REQUEST_SNAPSHOT' }
  | { type: 'RESUME_AUDIO' }
  | { type: 'SET_TRACK_VOLUME'; trackId: string; volume: number }
  | { type: 'SET_TRACK_MUTE'; trackId: string; muted: boolean }
  | { type: 'RESET_TRACK'; trackId: string };

export const AUDIO_LIMITS = {
  MIN_VOLUME: 0,
  DEFAULT_VOLUME: 1,
  MAX_VOLUME: 2,
  RAMP_TIME_CONSTANT_SEC: 0.015,
} as const;

export const STORAGE_LIMITS = {
  STORAGE_KEY: 'callmixer:prefs:v1',
  MAX_ENTRIES: 500,
  WRITE_DEBOUNCE_MS: 200,
} as const;
