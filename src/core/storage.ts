import {
  AUDIO_LIMITS,
  STORAGE_LIMITS,
  type CallMixerPlatform,
  type StorageSchemaV1,
  type StoredParticipantPref,
} from './types';

export interface StorageBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

interface BrowserStorageArea {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

function resolveBrowserStorageArea(): BrowserStorageArea | null {
  const g = globalThis as unknown as {
    browser?: { storage?: { local?: BrowserStorageArea } };
    chrome?: { storage?: { local?: BrowserStorageArea } };
  };
  return g.browser?.storage?.local ?? g.chrome?.storage?.local ?? null;
}

export function createExtensionStorageBackend(): StorageBackend {
  return {
    async get(key: string): Promise<unknown> {
      const area = resolveBrowserStorageArea();
      if (!area) return undefined;
      const result = await area.get(key);
      return result?.[key];
    },
    async set(key: string, value: unknown): Promise<void> {
      const area = resolveBrowserStorageArea();
      if (!area) return;
      await area.set({ [key]: value });
    },
  };
}

export async function hashParticipantKey(
  platform: CallMixerPlatform,
  rawParticipantKey: string,
): Promise<string> {
  const normalized = `${platform}:${rawParticipantKey.trim()}`;
  const encoded = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return AUDIO_LIMITS.DEFAULT_VOLUME;
  return Math.min(AUDIO_LIMITS.MAX_VOLUME, Math.max(AUDIO_LIMITS.MIN_VOLUME, volume));
}

function isValidSchema(value: unknown): value is StorageSchemaV1 {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return obj.version === 1 && typeof obj.entries === 'object' && obj.entries !== null;
}

export class ParticipantStorage {
  private readonly backend: StorageBackend;
  private readonly maxEntries: number;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private cache: Map<string, StoredParticipantPref> = new Map();
  private loaded = false;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options?: {
    backend?: StorageBackend;
    maxEntries?: number;
    debounceMs?: number;
    now?: () => number;
  }) {
    this.backend = options?.backend ?? createExtensionStorageBackend();
    this.maxEntries = options?.maxEntries ?? STORAGE_LIMITS.MAX_ENTRIES;
    this.debounceMs = options?.debounceMs ?? STORAGE_LIMITS.WRITE_DEBOUNCE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    const raw = await this.backend.get(STORAGE_LIMITS.STORAGE_KEY);
    this.cache.clear();

    if (isValidSchema(raw)) {
      const sorted = Object.entries(raw.entries)
        .filter(([, entry]) => {
          return (
            typeof entry === 'object' &&
            entry !== null &&
            typeof entry.volume === 'number' &&
            typeof entry.muted === 'boolean' &&
            typeof entry.updatedAt === 'number'
          );
        })
        .sort(([, a], [, b]) => a.updatedAt - b.updatedAt);

      for (const [hashedKey, entry] of sorted) {
        this.cache.set(hashedKey, {
          volume: clampVolume(entry.volume),
          muted: entry.muted,
          updatedAt: entry.updatedAt,
        });
      }
      this.evictIfNeeded();
    }

    this.loaded = true;
  }

  async get(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
  ): Promise<StoredParticipantPref | null> {
    await this.load();
    const hashedKey = await hashParticipantKey(platform, rawParticipantKey);
    const existing = this.cache.get(hashedKey);
    if (!existing) return null;

    // Touch entry to refresh LRU recency.
    const refreshed: StoredParticipantPref = {
      ...existing,
      updatedAt: this.now(),
    };
    this.cache.delete(hashedKey);
    this.cache.set(hashedKey, refreshed);
    return { ...refreshed };
  }

  async set(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
    pref: { volume: number; muted: boolean },
  ): Promise<StoredParticipantPref> {
    await this.load();
    const hashedKey = await hashParticipantKey(platform, rawParticipantKey);
    const entry: StoredParticipantPref = {
      volume: clampVolume(pref.volume),
      muted: Boolean(pref.muted),
      updatedAt: this.now(),
    };

    this.cache.delete(hashedKey);
    this.cache.set(hashedKey, entry);
    this.evictIfNeeded();
    this.scheduleFlush();
    return { ...entry };
  }

  async remove(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
  ): Promise<void> {
    await this.load();
    const hashedKey = await hashParticipantKey(platform, rawParticipantKey);
    if (!this.cache.delete(hashedKey)) return;
    this.scheduleFlush();
  }

  get size(): number {
    return this.cache.size;
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;

    const entries: Record<string, StoredParticipantPref> = {};
    for (const [key, value] of this.cache.entries()) {
      entries[key] = value;
    }

    const payload: StorageSchemaV1 = {
      version: 1,
      entries,
    };
    await this.backend.set(STORAGE_LIMITS.STORAGE_KEY, payload);
  }

  private evictIfNeeded(): void {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.debounceMs);
  }
}
