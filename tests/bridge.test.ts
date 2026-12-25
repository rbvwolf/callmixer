import { describe, expect, it, vi } from 'vitest';
import { createIsolatedBridge, createMainBridge } from '../src/core/bridge';
import type { IsolatedToMainMessage, MainToIsolatedMessage } from '../src/core/types';

describe('createMainBridge & createIsolatedBridge', () => {
  it('performs round-trip MAIN <-> ISOLATED messaging with JSON string detail and sig cm_v1', () => {
    const target = new EventTarget();
    const rawEvents: CustomEvent<unknown>[] = [];

    target.addEventListener('callmixer:main-to-isolated', (ev) => {
      rawEvents.push(ev as CustomEvent<unknown>);
    });
    target.addEventListener('callmixer:isolated-to-main', (ev) => {
      rawEvents.push(ev as CustomEvent<unknown>);
    });

    const mainBridge = createMainBridge(target);
    const isolatedBridge = createIsolatedBridge(target);

    const receivedAtIsolated: MainToIsolatedMessage[] = [];
    const receivedAtMain: IsolatedToMainMessage[] = [];

    isolatedBridge.onMessage((msg) => receivedAtIsolated.push(msg));
    mainBridge.onMessage((msg) => receivedAtMain.push(msg));

    mainBridge.send({ type: 'BRIDGE_READY', timestamp: 1234 });
    isolatedBridge.send({
      type: 'SET_SLOT_GAIN',
      slotId: 'slot-1',
      gain: 1.5,
      muted: false,
    });

    expect(receivedAtIsolated).toEqual([
      { type: 'BRIDGE_READY', timestamp: 1234 },
    ]);
    expect(receivedAtMain).toEqual([
      { type: 'SET_SLOT_GAIN', slotId: 'slot-1', gain: 1.5, muted: false },
    ]);

    expect(rawEvents).toHaveLength(2);
    for (const ev of rawEvents) {
      expect(typeof ev.detail).toBe('string');
      const parsed = JSON.parse(ev.detail as string) as { sig: string; payload: unknown };
      expect(parsed.sig).toBe('cm_v1');
    }

    mainBridge.destroy();
    isolatedBridge.destroy();
  });

  it('safely ignores malformed JSON, wrong signatures, and non-matching payloads without throwing', () => {
    const target = new EventTarget();
    const mainBridge = createMainBridge(target);
    const handler = vi.fn();
    mainBridge.onMessage(handler);

    const dispatch = (detail: unknown) => {
      expect(() =>
        target.dispatchEvent(new CustomEvent('callmixer:isolated-to-main', { detail })),
      ).not.toThrow();
    };

    dispatch(null);
    dispatch(42);
    dispatch({ sig: 'cm_v1', payload: { type: 'PING' } }); // not a JSON string
    dispatch('{not valid json');
    dispatch(JSON.stringify({ sig: 'wrong_sig', payload: { type: 'PING' } }));
    dispatch(JSON.stringify({ sig: 'cm_v1', payload: null }));
    dispatch(JSON.stringify({ sig: 'cm_v1', payload: { notType: 'PING' } }));
    dispatch(JSON.stringify({ sig: 'cm_v1', payload: { type: 123 } }));

    expect(handler).not.toHaveBeenCalled();

    // Valid message after invalid ones still delivers.
    dispatch(JSON.stringify({ sig: 'cm_v1', payload: { type: 'PING' } }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ type: 'PING' });

    mainBridge.destroy();
  });

  it('detaches listeners on destroy() so subsequent events are not delivered', () => {
    const target = new EventTarget();
    const mainBridge = createMainBridge(target);
    const isolatedBridge = createIsolatedBridge(target);

    const handler = vi.fn();
    mainBridge.onMessage(handler);

    isolatedBridge.send({ type: 'PING' });
    expect(handler).toHaveBeenCalledTimes(1);

    mainBridge.destroy();

    isolatedBridge.send({ type: 'REQUEST_STATUS' });
    expect(handler).toHaveBeenCalledTimes(1);

    // Calling send or onMessage after destroy is a no-op.
    const isolatedHandler = vi.fn();
    isolatedBridge.onMessage(isolatedHandler);
    mainBridge.send({ type: 'BRIDGE_READY', timestamp: 9999 });
    expect(isolatedHandler).not.toHaveBeenCalled();

    isolatedBridge.destroy();
  });
});
