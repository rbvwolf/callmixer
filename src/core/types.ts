export type CallMixerPlatform = 'google-meet' | 'ms-teams';

export type PlatformAudioMode = 'multi-slot-csrc' | 'single-mixed-csrc';

export type AudioEngineStatus = 'idle' | 'suspended' | 'running' | 'closed' | 'interrupted';

export interface AudioSlotState {
  slotId: string;
  streamId: string;
  mid: string | null;
  pcId: string;
  csrc: number | null;
  audioLevel: number;
  gain: number;
  muted: boolean;
  remoteMuted: boolean;
}

export interface EngineStatusSnapshot {
  mode: PlatformAudioMode;
  status: AudioEngineStatus;
  activeTrackCount: number;
  suspended: boolean;
}

export interface StoredParticipantPref {
  gain: number;
  muted: boolean;
  lastSeen: number;
}

export type StoredVolumeMap = Record<string, StoredParticipantPref>;

export type MainToIsolatedMessage =
  | { type: 'BRIDGE_READY'; timestamp: number }
  | { type: 'ENGINE_STATUS'; status: EngineStatusSnapshot }
  | { type: 'AUDIO_SLOTS_UPDATE'; slots: AudioSlotState[] };

export type IsolatedToMainMessage =
  | { type: 'PING' }
  | { type: 'REQUEST_STATUS' }
  | { type: 'RESUME_AUDIO' }
  | { type: 'SET_SLOT_GAIN'; slotId: string; gain: number; muted: boolean }
  | { type: 'SET_CSRC_GAIN'; csrc: number; gain: number; muted: boolean }
  | { type: 'RESET_ALL' };

export const AUDIO_LIMITS = {
  MIN_GAIN: 0,
  DEFAULT_GAIN: 1,
  MAX_GAIN: 2,
  RAMP_TIME_CONSTANT_SEC: 0.015,
  CSRC_POLL_INTERVAL_MS: 100,
} as const;

export const STORAGE_LIMITS = {
  STORAGE_KEY: 'cm_volumes_v1',
  MAX_ENTRIES: 500,
  WRITE_DEBOUNCE_MS: 200,
} as const;
