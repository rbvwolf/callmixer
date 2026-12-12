import {
  AUDIO_LIMITS,
  STORAGE_LIMITS,
  type CallMixerPlatform,
  type StoredVolumeMap,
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

function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return AUDIO_LIMITS.DEFAULT_GAIN;
  return Math.min(AUDIO_LIMITS.MAX_GAIN, Math.max(AUDIO_LIMITS.MIN_GAIN, gain));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidStoredPref(value: unknown): value is StoredParticipantPref {
  if (!isRecord(value)) return false;
  return (
    typeof value.gain === 'number' &&
    typeof value.muted === 'boolean' &&
    typeof value.lastSeen === 'number'
  );
}

export class ParticipantStorage {
  private readonly backend: StorageBackend;
  private readonly maxEntries: number;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private cache: Map<string, StoredParticipantPref> = new Map();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingOps = new Set<Promise<unknown>>();
  private activeFlush: Promise<void> | null = null;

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
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }

    const loading = (async (): Promise<void> => {
      const raw = await this.backend.get(STORAGE_LIMITS.STORAGE_KEY);
      this.cache.clear();

      if (isRecord(raw)) {
        const sorted = Object.entries(raw)
          .filter((pair): pair is [string, StoredParticipantPref] => isValidStoredPref(pair[1]))
          .sort(([, a], [, b]) => a.lastSeen - b.lastSeen);

        for (const [hashedKey, entry] of sorted) {
          const gain = clampGain(entry.gain);
          if (gain === AUDIO_LIMITS.DEFAULT_GAIN && !entry.muted) continue;
          this.cache.set(hashedKey, {
            gain,
            muted: entry.muted,
            lastSeen: entry.lastSeen,
          });
        }
        this.evictIfNeeded();
      }

      this.loaded = true;
    })();

    this.loadPromise = loading;
    try {
      await loading;
    } finally {
      if (this.loadPromise === loading) {
        this.loadPromise = null;
      }
    }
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
      lastSeen: this.now(),
    };
    this.cache.delete(hashedKey);
    this.cache.set(hashedKey, refreshed);
    return { ...refreshed };
  }

  async set(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
    pref: { gain: number; muted: boolean },
  ): Promise<StoredParticipantPref | null> {
    return this.trackOp(this.setInternal(platform, rawParticipantKey, pref));
  }

  private async setInternal(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
    pref: { gain: number; muted: boolean },
  ): Promise<StoredParticipantPref | null> {
    await this.load();
    const hashedKey = await hashParticipantKey(platform, rawParticipantKey);
    const gain = clampGain(pref.gain);
    const muted = Boolean(pref.muted);

    // Persist only non-default entries; resetting to 100% deletes the key.
    if (gain === AUDIO_LIMITS.DEFAULT_GAIN && !muted) {
      if (this.cache.delete(hashedKey)) {
        this.scheduleFlush();
      }
      return null;
    }

    const entry: StoredParticipantPref = {
      gain,
      muted,
      lastSeen: this.now(),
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
    return this.trackOp(this.removeInternal(platform, rawParticipantKey));
  }

  private async removeInternal(
    platform: CallMixerPlatform,
    rawParticipantKey: string,
  ): Promise<void> {
    await this.load();
    const hashedKey = await hashParticipantKey(platform, rawParticipantKey);
    if (!this.cache.delete(hashedKey)) return;
    this.scheduleFlush();
  }

  async clearAll(): Promise<void> {
    return this.trackOp(this.clearAllInternal());
  }

  private async clearAllInternal(): Promise<void> {
    await this.load();
    if (this.cache.size === 0) return;
    this.cache.clear();
    this.scheduleFlush();
  }

  get size(): number {
    return this.cache.size;
  }

  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      if (this.pendingOps.size === 0 && !this.dirty) {
        return;
      }
    }

    const run = (async (): Promise<void> => {
      while (this.pendingOps.size > 0 || this.dirty) {
        if (this.pendingOps.size > 0) {
          await Promise.allSettled(Array.from(this.pendingOps));
        }

        if (this.flushTimer !== null) {
          clearTimeout(this.flushTimer);
          this.flushTimer = null;
        }

        if (!this.dirty) {
          continue;
        }

        this.dirty = false;
        const payload: StoredVolumeMap = {};
        for (const [key, value] of this.cache.entries()) {
          payload[key] = value;
        }
        await this.backend.set(STORAGE_LIMITS.STORAGE_KEY, payload);
      }
    })();

    this.activeFlush = run;
    try {
      await run;
    } finally {
      if (this.activeFlush === run) {
        this.activeFlush = null;
      }
    }
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.pendingOps.add(promise);
    return promise.finally(() => {
      this.pendingOps.delete(promise);
    });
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
