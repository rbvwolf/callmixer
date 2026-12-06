import type { IsolatedToMainMessage, MainToIsolatedMessage } from './types';

const CHANNEL_MAIN_TO_ISOLATED = 'callmixer:main-to-isolated';
const CHANNEL_ISOLATED_TO_MAIN = 'callmixer:isolated-to-main';
const ENVELOPE_SIGNATURE = 'cm_v1';

interface BridgeEnvelope<T> {
  sig: typeof ENVELOPE_SIGNATURE;
  payload: T;
}

export interface TypedBridge<TSend, TReceive> {
  send(message: TSend): void;
  onMessage(handler: (message: TReceive) => void): () => void;
  destroy(): void;
}

function isValidEnvelope<T>(value: unknown): value is BridgeEnvelope<T> {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.sig !== ENVELOPE_SIGNATURE) return false;
  if (typeof candidate.payload !== 'object' || candidate.payload === null) return false;
  const payload = candidate.payload as Record<string, unknown>;
  return typeof payload.type === 'string';
}

function createChannelBridge<TSend, TReceive>(
  outboundChannel: string,
  inboundChannel: string,
  target: EventTarget = window,
): TypedBridge<TSend, TReceive> {
  const handlers = new Set<(message: TReceive) => void>();
  let destroyed = false;

  const listener: EventListener = (event: Event) => {
    if (destroyed) return;
    const customEvent = event as CustomEvent<unknown>;
    if (typeof customEvent.detail !== 'string') return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(customEvent.detail);
    } catch {
      return;
    }

    if (!isValidEnvelope<TReceive>(parsed)) return;

    for (const handler of handlers) {
      try {
        handler(parsed.payload);
      } catch {
        // Isolate listener failures to avoid breaking other subscribers.
      }
    }
  };

  target.addEventListener(inboundChannel, listener);

  return {
    send(message: TSend): void {
      if (destroyed) return;
      const envelope: BridgeEnvelope<TSend> = {
        sig: ENVELOPE_SIGNATURE,
        payload: message,
      };
      // JSON string detail avoids Firefox MV3 XrayWrapper cross-world errors.
      const serialized = JSON.stringify(envelope);
      target.dispatchEvent(new CustomEvent(outboundChannel, { detail: serialized }));
    },

    onMessage(handler: (message: TReceive) => void): () => void {
      if (destroyed) return () => {};
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      handlers.clear();
      target.removeEventListener(inboundChannel, listener);
    },
  };
}

export function createMainBridge(
  target: EventTarget = window,
): TypedBridge<MainToIsolatedMessage, IsolatedToMainMessage> {
  return createChannelBridge<MainToIsolatedMessage, IsolatedToMainMessage>(
    CHANNEL_MAIN_TO_ISOLATED,
    CHANNEL_ISOLATED_TO_MAIN,
    target,
  );
}

export function createIsolatedBridge(
  target: EventTarget = window,
): TypedBridge<IsolatedToMainMessage, MainToIsolatedMessage> {
  return createChannelBridge<IsolatedToMainMessage, MainToIsolatedMessage>(
    CHANNEL_ISOLATED_TO_MAIN,
    CHANNEL_MAIN_TO_ISOLATED,
    target,
  );
}
