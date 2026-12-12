import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdapterCallbacks,
  MeetingAdapter,
  ParticipantHitResult,
  ParticipantSnapshot,
} from '../src/adapters/base-adapter';
import type { TypedBridge } from '../src/core/bridge';
import { MixerController } from '../src/core/mixer-controller';
import { ParticipantStorage, type StorageBackend } from '../src/core/storage';
import {
  STORAGE_LIMITS,
  type AudioSlotState,
  type IsolatedToMainMessage,
  type MainToIsolatedMessage,
} from '../src/core/types';
import type {
  ContextMenuCallbacks,
  ContextMenuOpenOptions,
  ContextMenuParticipantState,
} from '../src/ui/context-menu';

const menuState = {
  lastCallbacks: null as ContextMenuCallbacks | null,
  openCalls: [] as ContextMenuOpenOptions[],
  updateCalls: [] as Array<
    Partial<Omit<ContextMenuParticipantState, 'participantId'>> & {
      readonly hasAnyCustomVolumes?: boolean;
    }
  >,
  closeCount: 0,
  destroyed: false,
  activeParticipantId: null as string | null,
};

vi.mock('../src/ui/context-menu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/ui/context-menu')>();

  class MockCallMixerContextMenu {
    constructor(callbacks: ContextMenuCallbacks) {
      menuState.lastCallbacks = callbacks;
    }

    public open(options: ContextMenuOpenOptions): void {
      menuState.openCalls.push(options);
      menuState.activeParticipantId = options.participant.participantId;
    }

    public updateParticipantState(
      patch: Partial<Omit<ContextMenuParticipantState, 'participantId'>> & {
        readonly hasAnyCustomVolumes?: boolean;
      },
    ): void {
      menuState.updateCalls.push(patch);
    }

    public close(): void {
      menuState.closeCount += 1;
      menuState.activeParticipantId = null;
    }

    public destroy(): void {
      menuState.destroyed = true;
      menuState.activeParticipantId = null;
    }

    public getActiveParticipantId(): string | null {
      return menuState.activeParticipantId;
    }
  }

  return {
    ...actual,
    CallMixerContextMenu: MockCallMixerContextMenu,
  };
});

class FakeEventTarget {
  private readonly listeners = new Map<
    string,
    Array<(event: unknown) => void>
  >();

  public addEventListener(
    type: string,
    listener: (event: unknown) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  public removeEventListener(
    type: string,
    listener: (event: unknown) => void,
  ): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }

  public dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

class FakeAdapter implements MeetingAdapter {
  public readonly platform = 'google-meet' as const;
  public readonly audioMode = 'multi-slot-csrc' as const;
  public callbacks: AdapterCallbacks | null = null;
  public hitResult: ParticipantHitResult | null = null;
  private participants: ParticipantSnapshot[] = [];

  public matches(hostname: string): boolean {
    return hostname === 'meet.google.com';
  }

  public start(callbacks: AdapterCallbacks): void {
    this.callbacks = callbacks;
  }

  public stop(): void {
    this.callbacks = null;
  }

  public resolveParticipantFromTarget(
    _target: EventTarget | null,
  ): ParticipantHitResult | null {
    return this.hitResult;
  }

  public getParticipants(): ParticipantSnapshot[] {
    return this.participants;
  }

  public emitParticipants(next: ParticipantSnapshot[]): void {
    this.participants = next;
    this.callbacks?.onParticipantsChange(next);
  }
}

class FakeBridge
  implements TypedBridge<IsolatedToMainMessage, MainToIsolatedMessage>
{
  public readonly sent: IsolatedToMainMessage[] = [];
  private readonly handlers = new Set<(msg: MainToIsolatedMessage) => void>();

  public send(message: IsolatedToMainMessage): void {
    this.sent.push(message);
  }

  public onMessage(
    handler: (message: MainToIsolatedMessage) => void,
  ): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  public emitIncoming(message: MainToIsolatedMessage): void {
    for (const handler of this.handlers) {
      handler(message);
    }
  }

  public destroy(): void {
    this.handlers.clear();
  }
}

function createMemoryBackend(): {
  backend: StorageBackend;
  store: Map<string, unknown>;
} {
  const store = new Map<string, unknown>();
  return {
    store,
    backend: {
      async get(key: string): Promise<unknown> {
        return store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        store.set(key, value);
      },
    },
  };
}

function makeSlot(
  slotId: string,
  csrc: number | null,
  audioLevel: number,
): AudioSlotState {
  return {
    slotId,
    streamId: `stream-${slotId}`,
    mid: slotId,
    pcId: 'pc-1',
    csrc,
    audioLevel,
    gain: 1,
    muted: false,
    remoteMuted: false,
  };
}

function makeContextMenuEvent(shiftKey: boolean) {
  return {
    shiftKey,
    clientX: 120,
    clientY: 240,
    target: {},
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

function createHarness(
  existingStore?: Map<string, unknown>,
) {
  const adapter = new FakeAdapter();
  const bridge = new FakeBridge();
  const { backend, store } = createMemoryBackend();
  if (existingStore) {
    for (const [k, v] of existingStore.entries()) {
      store.set(k, v);
    }
  }
  const storage = new ParticipantStorage({ backend, debounceMs: 0 });
  const doc = new FakeEventTarget();
  const win = new FakeEventTarget();

  const controller = new MixerController({
    adapter,
    bridge,
    storage,
    doc: doc as unknown as Document,
    win: win as unknown as Window,
  });

  return { adapter, bridge, storage, store, doc, win, controller };
}

describe('MixerController', () => {
  beforeEach(() => {
    menuState.lastCallbacks = null;
    menuState.openCalls = [];
    menuState.updateCalls = [];
    menuState.closeCount = 0;
    menuState.destroyed = false;
    menuState.activeParticipantId = null;
  });

  it('opens context menu on right-click with preventDefault and bypasses on Shift + Right-Click', () => {
    const { adapter, doc, controller } = createHarness();
    controller.start();

    adapter.hitResult = {
      participantId: 'p1',
      storageKey: 'name:alice',
      displayName: 'Alice',
      element: {} as HTMLElement,
    };

    const normalEvent = makeContextMenuEvent(false);
    doc.dispatch('contextmenu', normalEvent);
    expect(normalEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(normalEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(menuState.openCalls).toHaveLength(1);
    expect(menuState.openCalls[0]?.participant.participantId).toBe('p1');

    const shiftEvent = makeContextMenuEvent(true);
    doc.dispatch('contextmenu', shiftEvent);
    expect(shiftEvent.preventDefault).not.toHaveBeenCalled();
    expect(shiftEvent.stopPropagation).not.toHaveBeenCalled();
    expect(menuState.closeCount).toBe(1);

    controller.destroy();
  });

  it('stores hashed preference for unmapped participant and auto-dispatches SET_CSRC_GAIN once correlation resolves', async () => {
    const { adapter, bridge, storage, store, controller } = createHarness();
    controller.start();

    const participants: ParticipantSnapshot[] = [
      {
        participantId: 'p1',
        storageKey: 'name:alice',
        displayName: 'Alice',
        isSpeaking: true,
        isRemoteMuted: false,
        isSelf: false,
        lastSeenAt: 1000,
      },
      {
        participantId: 'p2',
        storageKey: 'name:bob',
        displayName: 'Bob',
        isSpeaking: false,
        isRemoteMuted: false,
        isSelf: false,
        lastSeenAt: 1000,
      },
    ];
    adapter.emitParticipants(participants);

    // Change volume before p1 is mapped to a CSRC
    menuState.lastCallbacks?.onVolumeChange('p1', 1.6, false);
    await storage.flush();

    // Hashed preference persisted in storage without raw name
    const persisted = store.get(STORAGE_LIMITS.STORAGE_KEY) as Record<
      string,
      { gain: number; muted: boolean }
    >;
    expect(persisted).toBeDefined();
    const keys = Object.keys(persisted);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(keys[0]).not.toContain('alice');
    expect(persisted[keys[0] ?? '']).toMatchObject({ gain: 1.6, muted: false });

    // No SET_CSRC_GAIN yet while unmapped
    expect(
      bridge.sent.filter((m) => m.type === 'SET_CSRC_GAIN'),
    ).toHaveLength(0);

    // Resolve CSRC mapping across 2 ticks >= 80ms apart
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      adapter.emitParticipants(participants);
      bridge.emitIncoming({
        type: 'AUDIO_SLOTS_UPDATE',
        slots: [makeSlot('0', 777, 0.2)],
      });

      vi.setSystemTime(1100);
      adapter.emitParticipants(participants);
      bridge.emitIncoming({
        type: 'AUDIO_SLOTS_UPDATE',
        slots: [makeSlot('0', 777, 0.2)],
      });
    } finally {
      vi.useRealTimers();
    }

    expect(bridge.sent).toContainEqual({
      type: 'SET_CSRC_GAIN',
      csrc: 777,
      gain: 1.6,
      muted: false,
    });

    controller.destroy();
  });

  it('hydrates previously stored participant volume on join and applies it when mapped', async () => {
    // Seed storage via a separate ParticipantStorage instance
    const seed = createMemoryBackend();
    const seeder = new ParticipantStorage({ backend: seed.backend, debounceMs: 0 });
    await seeder.set('google-meet', 'name:alice', { gain: 0.45, muted: true });
    await flushAsync();

    const { adapter, bridge, controller } = createHarness(seed.store);
    controller.start();
    await flushAsync();

    // Alice joins as sole remote -> Tier 3 instant CSRC bind when slot arrives
    adapter.emitParticipants([
      {
        participantId: 'p1',
        storageKey: 'name:alice',
        displayName: 'Alice',
        isSpeaking: false,
        isRemoteMuted: false,
        isSelf: false,
        lastSeenAt: 1000,
      },
    ]);
    await flushAsync();

    bridge.emitIncoming({
      type: 'AUDIO_SLOTS_UPDATE',
      slots: [makeSlot('0', 888, 0.1)],
    });

    expect(bridge.sent).toContainEqual({
      type: 'SET_CSRC_GAIN',
      csrc: 888,
      gain: 0.45,
      muted: true,
    });

    controller.destroy();
  });

  it('resets single participant and resets all, clearing memory/storage and sending bridge messages', async () => {
    const { adapter, bridge, storage, store, controller } = createHarness();
    controller.start();

    // Map p1 as sole remote participant
    adapter.emitParticipants([
      {
        participantId: 'p1',
        storageKey: 'name:alice',
        displayName: 'Alice',
        isSpeaking: false,
        isRemoteMuted: false,
        isSelf: false,
        lastSeenAt: 1000,
      },
    ]);
    bridge.emitIncoming({
      type: 'AUDIO_SLOTS_UPDATE',
      slots: [makeSlot('0', 999, 0.1)],
    });

    menuState.lastCallbacks?.onVolumeChange('p1', 1.8, false);
    await storage.flush();
    expect(storage.size).toBe(1);

    // Reset single participant
    menuState.lastCallbacks?.onResetParticipant('p1');
    await storage.flush();
    expect(storage.size).toBe(0);
    expect(bridge.sent).toContainEqual({
      type: 'SET_CSRC_GAIN',
      csrc: 999,
      gain: 1,
      muted: false,
    });

    // Re-add preference then Reset All
    menuState.lastCallbacks?.onVolumeChange('p1', 0.5, true);
    await storage.flush();
    expect(storage.size).toBe(1);

    menuState.lastCallbacks?.onResetAll();
    await storage.flush();
    expect(storage.size).toBe(0);
    const persistedAfterResetAll = store.get(
      STORAGE_LIMITS.STORAGE_KEY,
    ) as Record<string, unknown>;
    expect(Object.keys(persistedAfterResetAll)).toHaveLength(0);
    expect(bridge.sent).toContainEqual({ type: 'RESET_ALL' });

    controller.destroy();
  });

  it('does not re-dispatch SET_SLOT_GAIN when AUDIO_SLOTS_UPDATE already reflects applied gain', async () => {
    const { adapter, bridge, controller } = createHarness();
    controller.start();

    adapter.emitParticipants([
      {
        participantId: 'p1',
        storageKey: 'name:alice',
        displayName: 'Alice',
        isSpeaking: false,
        isRemoteMuted: false,
        isSelf: false,
        lastSeenAt: 1000,
      },
    ]);

    bridge.emitIncoming({
      type: 'AUDIO_SLOTS_UPDATE',
      slots: [
        makeSlot('slot-3', null, 0),
        makeSlot('slot-4', null, 0),
      ],
    });

    menuState.lastCallbacks?.onVolumeChange('p1', 0.35, false);
    await flushAsync();

    const initialSlotCommands = bridge.sent.filter(
      (m) => m.type === 'SET_SLOT_GAIN',
    );
    expect(initialSlotCommands).toHaveLength(2);

    // Bridge echoes back updated slots -> should NOT re-send SET_SLOT_GAIN
    bridge.emitIncoming({
      type: 'AUDIO_SLOTS_UPDATE',
      slots: [
        { ...makeSlot('slot-3', null, 0), gain: 0.35, muted: false },
        { ...makeSlot('slot-4', null, 0), gain: 0.35, muted: false },
      ],
    });

    const afterEchoSlotCommands = bridge.sent.filter(
      (m) => m.type === 'SET_SLOT_GAIN',
    );
    expect(afterEchoSlotCommands).toHaveLength(2);

    controller.destroy();
  });
});
