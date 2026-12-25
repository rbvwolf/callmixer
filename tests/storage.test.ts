import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ParticipantStorage,
  hashParticipantKey,
  type StorageBackend,
} from '../src/core/storage';
import { STORAGE_LIMITS, type StoredVolumeMap } from '../src/core/types';

function createMemoryBackend(initial?: Record<string, unknown>): {
  backend: StorageBackend;
  store: Map<string, unknown>;
  setCalls: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, unknown>(Object.entries(initial ?? {}));
  const setCalls = vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  const backend: StorageBackend = {
    async get(key: string): Promise<unknown> {
      return store.get(key);
    },
    set: setCalls,
  };
  return { backend, store, setCalls };
}

describe('hashParticipantKey', () => {
  it('returns deterministic 64-char SHA-256 hex digest with platform namespacing and no raw PII', async () => {
    const rawKey = 'mri:8:orgid:jane.doe@example.com';
    const meetHash1 = await hashParticipantKey('google-meet', rawKey);
    const meetHash2 = await hashParticipantKey('google-meet', `  ${rawKey}  `);
    const teamsHash = await hashParticipantKey('ms-teams', rawKey);

    expect(meetHash1).toMatch(/^[0-9a-f]{64}$/);
    expect(meetHash1).toBe(meetHash2);
    expect(meetHash1).not.toBe(teamsHash);
    expect(meetHash1).not.toContain('jane');
    expect(meetHash1).not.toContain('example.com');
  });
});

describe('ParticipantStorage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores only SHA-256 hashed keys with zero raw PII in storage', async () => {
    const { backend, store } = createMemoryBackend();
    const storage = new ParticipantStorage({ backend, debounceMs: 100 });
    const rawName = 'name:Jane Doe secret@corp.com';

    await storage.set('ms-teams', rawName, { gain: 1.5, muted: false });
    await storage.flush();

    const persisted = store.get(STORAGE_LIMITS.STORAGE_KEY) as StoredVolumeMap;
    const keys = Object.keys(persisted);
    expect(keys).toHaveLength(1);

    const expectedHash = await hashParticipantKey('ms-teams', rawName);
    expect(keys[0]).toBe(expectedHash);
    expect(JSON.stringify(persisted)).not.toContain('Jane');
    expect(JSON.stringify(persisted)).not.toContain('secret@corp.com');
    expect(persisted[expectedHash]?.gain).toBe(1.5);
    expect(persisted[expectedHash]?.muted).toBe(false);
  });

  it('prunes entries reset to default gain=1.0 and muted=false instead of storing them', async () => {
    const { backend, store } = createMemoryBackend();
    const storage = new ParticipantStorage({ backend, debounceMs: 100 });

    await storage.set('google-meet', 'user-1', { gain: 1.4, muted: false });
    await storage.flush();
    expect(storage.size).toBe(1);

    // Resetting to default removes the entry.
    const result = await storage.set('google-meet', 'user-1', {
      gain: 1.0,
      muted: false,
    });
    await storage.flush();

    expect(result).toBeNull();
    expect(storage.size).toBe(0);
    expect(store.get(STORAGE_LIMITS.STORAGE_KEY)).toEqual({});

    // Setting default directly on an unknown key does not store it.
    await storage.set('google-meet', 'user-2', { gain: 1.0, muted: false });
    await storage.flush();
    expect(storage.size).toBe(0);
  });

  it('evicts the oldest lastSeen entries when exceeding STORAGE_LIMITS.MAX_ENTRIES (500)', async () => {
    const { backend, store } = createMemoryBackend();
    let nowMs = 1_000;
    const storage = new ParticipantStorage({
      backend,
      debounceMs: 100,
      now: () => nowMs,
    });

    const total = STORAGE_LIMITS.MAX_ENTRIES + 5;
    for (let i = 0; i < total; i += 1) {
      nowMs = 1_000 + i * 10;
      await storage.set('ms-teams', `user-${i}`, { gain: 0.5, muted: false });
    }
    await storage.flush();

    expect(storage.size).toBe(STORAGE_LIMITS.MAX_ENTRIES);
    const persisted = store.get(STORAGE_LIMITS.STORAGE_KEY) as StoredVolumeMap;
    expect(Object.keys(persisted)).toHaveLength(STORAGE_LIMITS.MAX_ENTRIES);

    // First 5 oldest entries were evicted.
    for (let i = 0; i < 5; i += 1) {
      expect(await storage.get('ms-teams', `user-${i}`)).toBeNull();
    }
    // Newest entry is still present.
    const newest = await storage.get('ms-teams', `user-${total - 1}`);
    expect(newest?.gain).toBe(0.5);
  });

  it('debounces writes, supports explicit flush(), and clears entries with clearAll()', async () => {
    const { backend, store, setCalls } = createMemoryBackend();
    const storage = new ParticipantStorage({ backend, debounceMs: 200 });

    await storage.set('google-meet', 'alice', { gain: 1.2, muted: false });
    await storage.set('google-meet', 'bob', { gain: 0.8, muted: true });

    // Debounced: no backend.set call yet.
    expect(setCalls).not.toHaveBeenCalled();

    // Advance past debounce window -> single batched write.
    await vi.advanceTimersByTimeAsync(210);
    expect(setCalls).toHaveBeenCalledTimes(1);
    expect(Object.keys(store.get(STORAGE_LIMITS.STORAGE_KEY) as StoredVolumeMap)).toHaveLength(2);

    // Explicit flush() writes immediately without waiting for timer.
    await storage.set('google-meet', 'carol', { gain: 1.8, muted: false });
    expect(setCalls).toHaveBeenCalledTimes(1);
    await storage.flush();
    expect(setCalls).toHaveBeenCalledTimes(2);
    expect(storage.size).toBe(3);

    // clearAll() removes all entries and persists empty map.
    await storage.clearAll();
    await storage.flush();
    expect(storage.size).toBe(0);
    expect(store.get(STORAGE_LIMITS.STORAGE_KEY)).toEqual({});
  });
});
