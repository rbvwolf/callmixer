import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParticipantSnapshot } from '../src/adapters/base-adapter';
import { GoogleMeetAdapter } from '../src/adapters/google-meet';

class FakeNode {
  public parentElement: FakeElement | null = null;
  public get textContent(): string | null {
    if (this.childNodes.length === 0) {
      return this._textContent;
    }
    return this.childNodes.map((child) => child.textContent ?? '').join('');
  }

  public set textContent(value: string | null) {
    this._textContent = value;
  }

  private _textContent: string | null = null;
  public readonly childNodes: FakeNode[] = [];

  public appendChild<T extends FakeNode>(child: T): T {
    if (this instanceof FakeElement) {
      child.parentElement = this;
    }
    this.childNodes.push(child);
    return child;
  }
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

function matchesSingleSelector(el: FakeElement, selector: string): boolean {
  const s = selector.trim();
  if (!s) return false;

  // Support tag[attr] or tagName
  let rest = s;
  if (!rest.startsWith('[')) {
    const bracketIdx = rest.indexOf('[');
    const tag = (bracketIdx === -1 ? rest : rest.slice(0, bracketIdx)).toLowerCase();
    if (tag && el.tagName.toLowerCase() !== tag) {
      return false;
    }
    rest = bracketIdx === -1 ? '' : rest.slice(bracketIdx);
  }

  // Match all [attr] or [attr="val"] segments
  const attrPattern = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let match = attrPattern.exec(rest);
  if (!match && rest.length > 0) {
    return false;
  }
  while (match) {
    const attrName = match[1];
    const expectedVal = match[2];
    if (!attrName) return false;
    if (!el.hasAttribute(attrName)) return false;
    if (expectedVal !== undefined && el.getAttribute(attrName) !== expectedVal) {
      return false;
    }
    match = attrPattern.exec(rest);
  }

  return true;
}

function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
  return selectorList
    .split(',')
    .some((part) => matchesSingleSelector(el, part));
}

class FakeElement extends FakeNode {
  public readonly tagName: string;
  public ownerDocument: FakeDocument;
  private readonly attrs = new Map<string, string>();

  constructor(tagName: string, ownerDocument: FakeDocument, attrs?: Record<string, string>) {
    super();
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = ownerDocument;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  public setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  public getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  public hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  public closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this;
    while (current) {
      if (matchesSelectorList(current, selector)) {
        return current;
      }
      current = current.parentElement;
    }
    return null;
  }

  public querySelector(selector: string): FakeElement | null {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelectorList(child, selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  public querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelectorList(child, selector)) {
          results.push(child);
        }
        results.push(...child.querySelectorAll(selector));
      }
    }
    return results;
  }
}

class FakeHTMLElement extends FakeElement {}

class FakeDocument {
  public body: FakeHTMLElement;
  public documentElement: FakeHTMLElement;

  constructor() {
    this.documentElement = new FakeHTMLElement('html', this);
    this.body = new FakeHTMLElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  public createElement(
    tagName: string,
    attrs?: Record<string, string>,
  ): FakeHTMLElement {
    return new FakeHTMLElement(tagName, this, attrs);
  }

  public createTextNode(text: string): FakeText {
    return new FakeText(text);
  }

  public querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector);
  }

  public createTreeWalker(root: FakeNode, whatToShow: number): { nextNode(): FakeNode | null } {
    const nodes: FakeNode[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        if (whatToShow === 4 && child instanceof FakeText) {
          nodes.push(child);
        }
        visit(child);
      }
    };
    visit(root);
    let idx = 0;
    return {
      nextNode(): FakeNode | null {
        const next = nodes[idx] ?? null;
        idx += 1;
        return next;
      },
    };
  }
}

type MutationCallback = (records: MutationRecord[]) => void;

class FakeMutationObserver {
  public static instances: FakeMutationObserver[] = [];
  private readonly callback: MutationCallback;
  public disconnected = false;

  constructor(callback: MutationCallback) {
    this.callback = callback;
    FakeMutationObserver.instances.push(this);
  }

  public observe(_target: unknown, _options?: unknown): void {
    // No-op in unit mock
  }

  public disconnect(): void {
    this.disconnected = true;
  }

  public trigger(records: Array<Partial<MutationRecord>>): void {
    this.callback(records as MutationRecord[]);
  }
}

const g = globalThis as Record<string, unknown>;
const originalGlobals = {
  Node: g.Node,
  Element: g.Element,
  HTMLElement: g.HTMLElement,
  Document: g.Document,
  NodeFilter: g.NodeFilter,
  MutationObserver: g.MutationObserver,
};

function installDomGlobals(): void {
  FakeMutationObserver.instances = [];
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeHTMLElement;
  g.Document = FakeDocument;
  g.NodeFilter = { SHOW_TEXT: 4 };
  g.MutationObserver = FakeMutationObserver;
}

function restoreDomGlobals(): void {
  g.Node = originalGlobals.Node;
  g.Element = originalGlobals.Element;
  g.HTMLElement = originalGlobals.HTMLElement;
  g.Document = originalGlobals.Document;
  g.NodeFilter = originalGlobals.NodeFilter;
  g.MutationObserver = originalGlobals.MutationObserver;
}

describe('GoogleMeetAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installDomGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreDomGlobals();
  });

  it('resolves right-click on [data-participant-id] video tile and [role="listitem"][data-participant-id] sidebar row', () => {
    const doc = new FakeDocument();
    const videoTile = doc.createElement('div', {
      'data-participant-id': 'spaces/abc/devices/1',
    });
    const innerSpan = doc.createElement('span');
    innerSpan.appendChild(doc.createTextNode('Alice Johnson'));
    videoTile.appendChild(innerSpan);
    doc.body.appendChild(videoTile);

    const sidebarRow = doc.createElement('div', {
      role: 'listitem',
      'data-participant-id': 'spaces/abc/devices/2',
      'aria-label': 'Bob Smith',
    });
    const rowChild = doc.createElement('div');
    sidebarRow.appendChild(rowChild);
    doc.body.appendChild(sidebarRow);

    const adapter = new GoogleMeetAdapter({
      root: doc as unknown as ParentNode,
    });

    const hit1 = adapter.resolveParticipantFromTarget(
      innerSpan as unknown as EventTarget,
    );
    expect(hit1).not.toBeNull();
    expect(hit1?.participantId).toBe('spaces/abc/devices/1');
    expect(hit1?.displayName).toBe('Alice Johnson');
    expect(hit1?.storageKey).toBe('name:alice johnson');

    const hit2 = adapter.resolveParticipantFromTarget(
      rowChild as unknown as EventTarget,
    );
    expect(hit2).not.toBeNull();
    expect(hit2?.participantId).toBe('spaces/abc/devices/2');
    expect(hit2?.displayName).toBe('Bob Smith');
    expect(hit2?.storageKey).toBe('name:bob smith');
  });

  it('ignores self-view tiles with [data-self-name] or [data-is-self="true"]', () => {
    const doc = new FakeDocument();
    const selfTileByName = doc.createElement('div', {
      'data-participant-id': 'spaces/abc/devices/self1',
      'data-self-name': 'You',
    });
    const selfChild1 = doc.createElement('span');
    selfTileByName.appendChild(selfChild1);
    doc.body.appendChild(selfTileByName);

    const selfTileByAttr = doc.createElement('div', {
      'data-participant-id': 'spaces/abc/devices/self2',
    });
    const selfChild2 = doc.createElement('div', { 'data-is-self': 'true' });
    selfTileByAttr.appendChild(selfChild2);
    doc.body.appendChild(selfTileByAttr);

    const adapter = new GoogleMeetAdapter({
      root: doc as unknown as ParentNode,
    });

    expect(
      adapter.resolveParticipantFromTarget(selfChild1 as unknown as EventTarget),
    ).toBeNull();
    expect(
      adapter.resolveParticipantFromTarget(selfChild2 as unknown as EventTarget),
    ).toBeNull();
  });

  it('extracts clean display name while ignoring Material Icon ligatures and buttons', () => {
    const doc = new FakeDocument();
    const tile = doc.createElement('div', {
      'data-participant-id': 'spaces/abc/devices/3',
    });

    const muteBtn = doc.createElement('button');
    muteBtn.appendChild(doc.createTextNode('Mute microphone'));
    tile.appendChild(muteBtn);

    const iconSpan = doc.createElement('span');
    iconSpan.appendChild(doc.createTextNode('mic_off'));
    tile.appendChild(iconSpan);

    const menuIcon = doc.createElement('span');
    menuIcon.appendChild(doc.createTextNode('more_vert'));
    tile.appendChild(menuIcon);

    const initialBadge = doc.createElement('span');
    initialBadge.appendChild(doc.createTextNode('C'));
    tile.appendChild(initialBadge);

    const nameEl = doc.createElement('span');
    nameEl.appendChild(doc.createTextNode('Carol   Vance'));
    tile.appendChild(nameEl);

    doc.body.appendChild(tile);

    const adapter = new GoogleMeetAdapter({
      root: doc as unknown as ParentNode,
    });
    const hit = adapter.resolveParticipantFromTarget(
      tile as unknown as EventTarget,
    );
    expect(hit?.displayName).toBe('Carol Vance');
  });

  it('detects data-is-muted, explicit data-is-speaking="true", and speech pulse mutations inside [data-is-muted="false"]', () => {
    let nowMs = 1000;
    const doc = new FakeDocument();

    const mutedTile = doc.createElement('div', {
      'data-participant-id': 'p-muted',
      'data-participant-name': 'Muted User',
      'data-is-muted': 'true',
      'data-is-speaking': 'true',
    });
    doc.body.appendChild(mutedTile);

    const explicitSpeakerTile = doc.createElement('div', {
      'data-participant-id': 'p-explicit',
      'data-participant-name': 'Explicit Speaker',
      'data-is-muted': 'false',
      'data-is-speaking': 'true',
    });
    doc.body.appendChild(explicitSpeakerTile);

    const pulseTile = doc.createElement('div', {
      'data-participant-id': 'p-pulse',
      'data-participant-name': 'Pulse Speaker',
    });
    const unmutedIndicator = doc.createElement('div', {
      'data-is-muted': 'false',
    });
    const waveBar = doc.createElement('div', { class: 'wave' });
    unmutedIndicator.appendChild(waveBar);
    pulseTile.appendChild(unmutedIndicator);
    doc.body.appendChild(pulseTile);

    const emissions: ParticipantSnapshot[][] = [];
    const adapter = new GoogleMeetAdapter({
      root: doc as unknown as ParentNode,
      now: () => nowMs,
    });
    adapter.start({
      onParticipantsChange: (list) => {
        emissions.push(list);
      },
    });

    const initial = emissions[0];
    expect(initial).toBeDefined();
    expect(initial?.find((p) => p.participantId === 'p-muted')).toMatchObject({
      isRemoteMuted: true,
      isSpeaking: false,
    });
    expect(initial?.find((p) => p.participantId === 'p-explicit')).toMatchObject({
      isRemoteMuted: false,
      isSpeaking: true,
    });
    expect(initial?.find((p) => p.participantId === 'p-pulse')).toMatchObject({
      isRemoteMuted: false,
      isSpeaking: false,
    });

    // Single style mutation is ignored as anti-noise burst filter
    const observer = FakeMutationObserver.instances[0];
    expect(observer).toBeDefined();
    nowMs = 1100;
    observer?.trigger([
      {
        type: 'attributes',
        attributeName: 'style',
        target: waveBar as unknown as Node,
      },
    ]);
    vi.advanceTimersByTime(100);
    expect(emissions).toHaveLength(1);

    // Second style mutation within 450ms burst window activates speaking pulse
    nowMs = 1150;
    observer?.trigger([
      {
        type: 'attributes',
        attributeName: 'style',
        target: waveBar as unknown as Node,
      },
    ]);

    vi.advanceTimersByTime(100);

    const afterPulse = emissions[emissions.length - 1];
    expect(afterPulse?.find((p) => p.participantId === 'p-pulse')).toMatchObject({
      isRemoteMuted: false,
      isSpeaking: true,
    });

    // After SPEAKING_PULSE_HOLD_MS (650ms) passes, pulse decays back to false
    nowMs = 1900;
    vi.advanceTimersByTime(700);
    const afterDecay = emissions[emissions.length - 1];
    expect(afterDecay?.find((p) => p.participantId === 'p-pulse')).toMatchObject({
      isRemoteMuted: false,
      isSpeaking: false,
    });

    adapter.stop();
  });

  it('detects Meet 2026 self tiles via aria-label or (Siz) suffix and remote mute via aria-label', () => {
    const doc = new FakeDocument();

    const selfByAria = doc.createElement('div', {
      'data-participant-id': 'self-aria',
    });
    const micBtn = doc.createElement('button', {
      'aria-label': 'Mikrofonunuz',
    });
    selfByAria.appendChild(micBtn);
    doc.body.appendChild(selfByAria);

    const selfBySuffix = doc.createElement('div', {
      'data-participant-id': 'self-suffix',
    });
    const suffixSpan = doc.createElement('span');
    suffixSpan.appendChild(doc.createTextNode('Muhammet (Siz)'));
    selfBySuffix.appendChild(suffixSpan);
    doc.body.appendChild(selfBySuffix);

    const remoteMutedByAria = doc.createElement('div', {
      'data-participant-id': 'remote-aria-muted',
      'data-participant-name': 'Zeynep',
    });
    remoteMutedByAria.appendChild(
      doc.createElement('button', {
        'aria-label': 'Zeynep adlı kullanıcının mikrofonunun sesini açamazsınız',
      }),
    );
    doc.body.appendChild(remoteMutedByAria);

    const adapter = new GoogleMeetAdapter({
      root: doc as unknown as ParentNode,
    });

    expect(
      adapter.resolveParticipantFromTarget(micBtn as unknown as EventTarget),
    ).toBeNull();
    expect(
      adapter.resolveParticipantFromTarget(suffixSpan as unknown as EventTarget),
    ).toBeNull();

    const emissions: ParticipantSnapshot[][] = [];
    adapter.start({
      onParticipantsChange: (list) => {
        emissions.push(list);
      },
    });

    const initial = emissions[0];
    expect(initial?.find((p) => p.participantId === 'self-aria')?.isSelf).toBe(true);
    expect(initial?.find((p) => p.participantId === 'self-suffix')?.isSelf).toBe(true);
    expect(
      initial?.find((p) => p.participantId === 'remote-aria-muted'),
    ).toMatchObject({
      isSelf: false,
      isRemoteMuted: true,
    });

    adapter.stop();
  });
});
