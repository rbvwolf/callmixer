import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParticipantSnapshot } from '../src/adapters/base-adapter';
import { MsTeamsAdapter } from '../src/adapters/ms-teams';

class FakeNode {
  public readonly nodeType: number;
  public parentElement: FakeElement | null = null;
  public readonly childNodes: FakeNode[] = [];
  private _textContent: string | null = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  public get textContent(): string | null {
    if (this.childNodes.length === 0) {
      return this._textContent;
    }
    return this.childNodes.map((child) => child.textContent ?? '').join('');
  }

  public set textContent(value: string | null) {
    this._textContent = value;
  }

  public appendChild<T extends FakeNode>(child: T): T {
    if (this instanceof FakeElement) {
      child.parentElement = this;
    }
    this.childNodes.push(child);
    return child;
  }

  public addEventListener(): void {
    // No-op in unit mock
  }

  public removeEventListener(): void {
    // No-op in unit mock
  }

  public dispatchEvent(): boolean {
    return true;
  }
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super(3);
    this.textContent = text;
  }
}

function matchesCompoundSelector(el: FakeElement, selector: string): boolean {
  const s = selector.trim();
  if (!s) return false;

  let rest = s;
  if (!rest.startsWith('[')) {
    const bracketIdx = rest.indexOf('[');
    const tag = (bracketIdx === -1 ? rest : rest.slice(0, bracketIdx)).toLowerCase();
    if (tag && el.tagName.toLowerCase() !== tag) {
      return false;
    }
    rest = bracketIdx === -1 ? '' : rest.slice(bracketIdx);
  }

  const attrPattern = /\[([^\]=^]+)(\^=|=)?(?:"([^"]*)")?\]/g;
  let match = attrPattern.exec(rest);
  if (!match && rest.length > 0) {
    return false;
  }
  while (match) {
    const attrName = match[1];
    const op = match[2];
    const expectedVal = match[3];
    if (!attrName) return false;
    if (!el.hasAttribute(attrName)) return false;
    if (expectedVal !== undefined) {
      const actual = el.getAttribute(attrName) ?? '';
      if (op === '^=') {
        if (!actual.startsWith(expectedVal)) return false;
      } else if (actual !== expectedVal) {
        return false;
      }
    }
    match = attrPattern.exec(rest);
  }

  return true;
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;

  const targetPart = parts[parts.length - 1]!;
  if (!matchesCompoundSelector(el, targetPart)) {
    return false;
  }

  let ancestor = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const needed = parts[i]!;
    while (ancestor && !matchesCompoundSelector(ancestor, needed)) {
      ancestor = ancestor.parentElement;
    }
    if (!ancestor) return false;
    ancestor = ancestor.parentElement;
  }

  return true;
}

function matchesSelectorList(el: FakeElement, selectorList: string): boolean {
  return selectorList.split(',').some((part) => matchesSimpleSelector(el, part));
}

class FakeElement extends FakeNode {
  public readonly tagName: string;
  public ownerDocument: FakeDocument;
  private readonly attrs = new Map<string, string>();

  constructor(
    tagName: string,
    ownerDocument: FakeDocument,
    attrs?: Record<string, string>,
  ) {
    super(1);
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

  public removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  public matches(selectorList: string): boolean {
    return matchesSelectorList(this, selectorList);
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
  public defaultView: { MutationObserver: typeof FakeMutationObserver };

  constructor() {
    this.documentElement = new FakeHTMLElement('html', this);
    this.body = new FakeHTMLElement('body', this);
    this.documentElement.appendChild(this.body);
    this.defaultView = { MutationObserver: FakeMutationObserver };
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

  public createTreeWalker(
    root: FakeNode,
    whatToShow: number,
  ): { nextNode(): FakeNode | null } {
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

function makeAdapter(doc: FakeDocument, now = () => Date.now()): MsTeamsAdapter {
  return new MsTeamsAdapter({
    doc: doc as unknown as Document,
    now,
    scanThrottleMs: 50,
    speakingPulseHoldMs: 700,
  });
}

describe('MsTeamsAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installDomGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreDomGlobals();
  });

  it('matches MS Teams hostnames and rejects Google Meet', () => {
    const doc = new FakeDocument();
    const adapter = makeAdapter(doc);

    expect(adapter.matches('teams.microsoft.com')).toBe(true);
    expect(adapter.matches('teams.cloud.microsoft')).toBe(true);
    expect(adapter.matches('teams.live.com')).toBe(true);
    expect(adapter.matches(' TEAMS.MICROSOFT.COM ')).toBe(true);
    expect(adapter.matches('meet.google.com')).toBe(false);
    expect(adapter.matches('example.com')).toBe(false);
  });

  it('extracts persistent data-person-mri storageKey and falls back to name: key when absent', () => {
    const doc = new FakeDocument();

    const mriTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
    });
    const avatar = doc.createElement('div', {
      'data-tid': 'calling-screen-avatar',
      'data-person-mri': '8:orgid:1111-2222',
      'aria-label': 'Jane Doe',
    });
    mriTile.appendChild(avatar);
    doc.body.appendChild(mriTile);

    const noMriTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
    });
    const noMriName = doc.createElement('span', {
      'data-tid': 'participant-display-name',
    });
    noMriName.appendChild(doc.createTextNode('Alice Smith'));
    noMriTile.appendChild(noMriName);
    doc.body.appendChild(noMriTile);

    const adapter = makeAdapter(doc);
    const snapshots: ParticipantSnapshot[][] = [];
    adapter.start({
      onParticipantsChange: (list) => snapshots.push(list),
    });

    const latest = snapshots[snapshots.length - 1] ?? [];
    expect(latest).toHaveLength(2);

    const jane = latest.find((p) => p.displayName === 'Jane Doe');
    expect(jane?.participantId).toBe('8:orgid:1111-2222');
    expect(jane?.storageKey).toBe('mri:8:orgid:1111-2222');

    const alice = latest.find((p) => p.displayName === 'Alice Smith');
    expect(alice?.participantId).toBe('name:alice smith');
    expect(alice?.storageKey).toBe('name:alice smith');

    expect(adapter.resolveParticipantFromTarget(avatar)?.storageKey).toBe(
      'mri:8:orgid:1111-2222',
    );
    expect(adapter.resolveParticipantFromTarget(noMriName)?.storageKey).toBe(
      'name:alice smith',
    );

    adapter.stop();
  });

  it('cleans trailing status suffixes in aria-label while preserving "Doe, Jane"', () => {
    const doc = new FakeDocument();

    const tile1 = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-1',
      'aria-label': 'Jane Doe, muted, video off',
    });
    const tile2 = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-2',
      'aria-label': 'Doe, Jane, muted',
    });
    doc.body.appendChild(tile1);
    doc.body.appendChild(tile2);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants.find((p) => p.participantId === 'mri-1')?.displayName).toBe(
      'Jane Doe',
    );
    expect(participants.find((p) => p.participantId === 'mri-2')?.displayName).toBe(
      'Doe, Jane',
    );

    adapter.stop();
  });

  it('excludes self tiles (standalone, nested, and (You)/(Siz) suffixes) from hit-testing and marks isSelf: true', () => {
    const doc = new FakeDocument();

    const standaloneSelf = doc.createElement('div', {
      'data-tid': 'myself-video',
      'data-person-mri': 'self-1',
    });
    const standaloneName = doc.createElement('span', {
      'data-tid': 'participant-display-name',
    });
    standaloneName.appendChild(doc.createTextNode('Me'));
    standaloneSelf.appendChild(standaloneName);
    doc.body.appendChild(standaloneSelf);

    const nestedWrapper = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'self-2',
    });
    const nestedSelf = doc.createElement('div', {
      'data-tid': 'myself-video',
    });
    const nestedName = doc.createElement('span', {
      'data-tid': 'participant-display-name',
    });
    nestedName.appendChild(doc.createTextNode('Kaan'));
    nestedSelf.appendChild(nestedName);
    nestedWrapper.appendChild(nestedSelf);
    doc.body.appendChild(nestedWrapper);

    const youSuffixTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'self-3',
      'aria-label': 'Kaan (You)',
    });
    doc.body.appendChild(youSuffixTile);

    const sizSuffixTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'self-4',
      'aria-label': 'Kaan (Siz)',
    });
    doc.body.appendChild(sizSuffixTile);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants).toHaveLength(4);
    for (const p of participants) {
      expect(p.isSelf).toBe(true);
    }

    expect(adapter.resolveParticipantFromTarget(standaloneSelf)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(standaloneName)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(nestedSelf)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(nestedName)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(youSuffixTile)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(sizSuffixTile)).toBeNull();

    adapter.stop();
  });

  it('detects remote mute without false positives on interactive Mute buttons', () => {
    const doc = new FakeDocument();

    const rosterMuted = doc.createElement('div', {
      'data-cid': 'roster-participant',
      'data-person-mri': 'muted-1',
    });
    rosterMuted.appendChild(
      doc.createElement('span', { 'data-tid': 'roster-participant-muted' }),
    );
    const mutedName = doc.createElement('span', {
      'data-tid': 'roster-participant-name',
    });
    mutedName.appendChild(doc.createTextNode('Bob'));
    rosterMuted.appendChild(mutedName);
    doc.body.appendChild(rosterMuted);

    const ariaMuted = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'muted-2',
      'aria-label': 'Carol, muted',
    });
    doc.body.appendChild(ariaMuted);

    const buttonOnlyTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'unmuted-1',
    });
    const nameEl = doc.createElement('span', {
      'data-tid': 'participant-display-name',
    });
    nameEl.appendChild(doc.createTextNode('Jane'));
    buttonOnlyTile.appendChild(nameEl);
    const muteBtn = doc.createElement('button', {
      'aria-label': 'Mute Jane',
    });
    buttonOnlyTile.appendChild(muteBtn);
    doc.body.appendChild(buttonOnlyTile);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants.find((p) => p.participantId === 'muted-1')?.isRemoteMuted).toBe(
      true,
    );
    expect(participants.find((p) => p.participantId === 'muted-2')?.isRemoteMuted).toBe(
      true,
    );
    expect(participants.find((p) => p.participantId === 'unmuted-1')?.isRemoteMuted).toBeNull();

    adapter.stop();
  });

  it('detects speaking via dynamic speaker mount, explicit data-is-speaking, and pulse decay', () => {
    const doc = new FakeDocument();

    const tileA = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-a',
      'aria-label': 'Alice',
    });
    const tileB = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-b',
      'aria-label': 'Bob',
    });
    doc.body.appendChild(tileA);
    doc.body.appendChild(tileB);

    let nowMs = 1_000;
    const adapter = makeAdapter(doc, () => nowMs);
    adapter.start({ onParticipantsChange: () => undefined });

    expect(adapter.getParticipants().every((p) => !p.isSpeaking)).toBe(true);

    // 1) Dynamic [data-tid="participant-speaker"] mount triggers speaking pulse.
    const speakerNode = doc.createElement('div', {
      'data-tid': 'participant-speaker',
    });
    tileA.appendChild(speakerNode);
    const observer = FakeMutationObserver.instances[0]!;
    observer.trigger([
      {
        type: 'childList',
        target: tileA as unknown as Node,
        addedNodes: [speakerNode] as unknown as NodeList,
      },
    ]);
    vi.advanceTimersByTime(60);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-a')?.isSpeaking,
    ).toBe(true);
    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-b')?.isSpeaking,
    ).toBe(false);

    // Hide speaker node and let pulse decay past 700ms.
    speakerNode.setAttribute('hidden', '');
    observer.trigger([
      {
        type: 'attributes',
        attributeName: 'hidden',
        target: speakerNode as unknown as Node,
      },
    ]);
    nowMs += 800;
    vi.advanceTimersByTime(800);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-a')?.isSpeaking,
    ).toBe(false);

    // 2) Explicit data-is-speaking="true".
    tileB.setAttribute('data-is-speaking', 'true');
    observer.trigger([
      {
        type: 'attributes',
        attributeName: 'data-is-speaking',
        target: tileB as unknown as Node,
      },
    ]);
    vi.advanceTimersByTime(60);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-b')?.isSpeaking,
    ).toBe(true);

    adapter.stop();
  });

  it('guards against static [data-tid="participant-speaker"] wrappers on all remote tiles', () => {
    const doc = new FakeDocument();

    const tileA = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-a',
      'aria-label': 'Alice',
    });
    tileA.appendChild(doc.createElement('div', { 'data-tid': 'participant-speaker' }));

    const tileB = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-b',
      'aria-label': 'Bob',
    });
    tileB.appendChild(doc.createElement('div', { 'data-tid': 'participant-speaker' }));

    doc.body.appendChild(tileA);
    doc.body.appendChild(tileB);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants).toHaveLength(2);
    expect(participants.every((p) => !p.isSpeaking)).toBe(true);

    adapter.stop();
  });

  it('merges duplicate DOM entries (video tile + roster row) with the same data-person-mri', () => {
    const doc = new FakeDocument();

    const videoTile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
    });
    const avatar = doc.createElement('div', {
      'data-tid': 'calling-screen-avatar',
      'data-person-mri': '8:orgid:shared-mri',
      'aria-label': 'Jane Doe',
    });
    videoTile.appendChild(avatar);
    doc.body.appendChild(videoTile);

    const rosterRow = doc.createElement('div', {
      'data-cid': 'roster-participant',
      'data-person-mri': '8:orgid:shared-mri',
    });
    const rosterName = doc.createElement('span', {
      'data-tid': 'roster-participant-name',
    });
    rosterName.appendChild(doc.createTextNode('Jane Doe'));
    rosterRow.appendChild(rosterName);
    rosterRow.appendChild(
      doc.createElement('span', { 'data-tid': 'roster-participant-muted' }),
    );
    doc.body.appendChild(rosterRow);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants).toHaveLength(1);
    expect(participants[0]?.participantId).toBe('8:orgid:shared-mri');
    expect(participants[0]?.storageKey).toBe('mri:8:orgid:shared-mri');
    expect(participants[0]?.displayName).toBe('Jane Doe');
    expect(participants[0]?.isRemoteMuted).toBe(true);

    adapter.stop();
  });

  it('prefers clean visible span name over noisy aria-label and cleans that aria-label when no span text exists', () => {
    const doc = new FakeDocument();
    const noisyAria =
      'Ahmet Yilmaz doğrulanmadı sesi kapalı, bağlam menüsü kullanılabilir';

    const tileWithSpan = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-span',
      'aria-label': noisyAria,
    });
    const nameSpan = doc.createElement('span');
    nameSpan.appendChild(doc.createTextNode('Ahmet Yilmaz'));
    tileWithSpan.appendChild(nameSpan);
    doc.body.appendChild(tileWithSpan);

    const tileAriaOnly = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-aria',
      'aria-label': noisyAria,
    });
    doc.body.appendChild(tileAriaOnly);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants.find((p) => p.participantId === 'mri-span')?.displayName).toBe(
      'Ahmet Yilmaz',
    );
    expect(participants.find((p) => p.participantId === 'mri-aria')?.displayName).toBe(
      'Ahmet Yilmaz',
    );

    adapter.stop();
  });

  it('detects remote mute via [data-cid="roster-participant-muted"] in addition to data-tid', () => {
    const doc = new FakeDocument();

    const rosterCidMuted = doc.createElement('div', {
      'data-cid': 'roster-participant',
      'data-person-mri': 'mri-cid-muted',
    });
    rosterCidMuted.appendChild(
      doc.createElement('span', { 'data-cid': 'roster-participant-muted' }),
    );
    const nameEl = doc.createElement('span', {
      'data-cid': 'roster-participant-name',
    });
    nameEl.appendChild(doc.createTextNode('Deniz'));
    rosterCidMuted.appendChild(nameEl);
    doc.body.appendChild(rosterCidMuted);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(
      participants.find((p) => p.participantId === 'mri-cid-muted')?.isRemoteMuted,
    ).toBe(true);

    adapter.stop();
  });

  it('handles [data-tid="voice-level-stream-outline"] with explicit data-is-speaking false/true', () => {
    const doc = new FakeDocument();

    const tile = doc.createElement('div', {
      'data-cid': 'calling-participant-stream',
      'data-person-mri': 'mri-outline',
      'aria-label': 'Elif',
    });
    doc.body.appendChild(tile);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });
    const observer = FakeMutationObserver.instances[0]!;

    // Mount outline with data-is-speaking="false" (e.g., on unmute) -> no false speaking pulse.
    const outline = doc.createElement('div', {
      'data-tid': 'voice-level-stream-outline',
      'data-is-speaking': 'false',
    });
    tile.appendChild(outline);
    observer.trigger([
      {
        type: 'childList',
        target: tile as unknown as Node,
        addedNodes: [outline] as unknown as NodeList,
      },
    ]);
    vi.advanceTimersByTime(60);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-outline')?.isSpeaking,
    ).toBe(false);

    // Toggle to "true" -> isSpeaking becomes true.
    outline.setAttribute('data-is-speaking', 'true');
    observer.trigger([
      {
        type: 'attributes',
        attributeName: 'data-is-speaking',
        target: outline as unknown as Node,
      },
    ]);
    vi.advanceTimersByTime(60);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-outline')?.isSpeaking,
    ).toBe(true);

    // Toggle back to "false" -> immediate isSpeaking: false on next scan without waiting for decay.
    outline.setAttribute('data-is-speaking', 'false');
    observer.trigger([
      {
        type: 'attributes',
        attributeName: 'data-is-speaking',
        target: outline as unknown as Node,
      },
    ]);
    vi.advanceTimersByTime(60);

    expect(
      adapter.getParticipants().find((p) => p.participantId === 'mri-outline')?.isSpeaking,
    ).toBe(false);

    adapter.stop();
  });

  it('resolves remote tiles inside only-videos-wrapper role=menu -> role=menuitem and skips avatar initials', () => {
    const doc = new FakeDocument();

    const wrapper = doc.createElement('div', {
      role: 'menu',
      'data-tid': 'only-videos-wrapper',
    });
    const tile = doc.createElement('div', {
      role: 'menuitem',
    });
    const avatar = doc.createElement('div', {
      'data-tid': 'participant-avatar',
    });
    const initials = doc.createElement('span');
    initials.appendChild(doc.createTextNode('JD'));
    avatar.appendChild(initials);
    tile.appendChild(avatar);

    const nameSpan = doc.createElement('span');
    nameSpan.appendChild(doc.createTextNode('Jane Doe'));
    tile.appendChild(nameSpan);

    wrapper.appendChild(tile);
    doc.body.appendChild(wrapper);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants).toHaveLength(1);
    expect(participants[0]?.displayName).toBe('Jane Doe');
    expect(participants[0]?.storageKey).toBe('name:jane doe');

    const hit = adapter.resolveParticipantFromTarget(nameSpan);
    expect(hit?.element).toBe(tile);
    expect(hit?.displayName).toBe('Jane Doe');

    adapter.stop();
  });

  it('deduplicates nested video-item-container inside role=menuitem and uses slug only when no visible span exists', () => {
    const doc = new FakeDocument();

    const wrapper = doc.createElement('div', {
      role: 'menu',
      'data-tid': 'only-videos-wrapper',
    });

    // Tile with slug only (no visible span)
    const slugTile = doc.createElement('div', { role: 'menuitem' });
    const slugInner = doc.createElement('div', {
      'data-tid': 'video-item-container-alice',
    });
    const videoEl = doc.createElement('video');
    slugInner.appendChild(videoEl);
    slugTile.appendChild(slugInner);
    wrapper.appendChild(slugTile);

    // Tile with both slug and visible span
    const namedTile = doc.createElement('div', { role: 'menuitem' });
    const namedInner = doc.createElement('div', {
      'data-tid': 'video-item-container-bob',
    });
    const namedSpan = doc.createElement('span');
    namedSpan.appendChild(doc.createTextNode('Bob Marley'));
    namedInner.appendChild(namedSpan);
    namedTile.appendChild(namedInner);
    wrapper.appendChild(namedTile);

    doc.body.appendChild(wrapper);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants).toHaveLength(2);
    expect(participants.some((p) => p.displayName === 'alice')).toBe(true);
    expect(participants.some((p) => p.displayName === 'Bob Marley')).toBe(true);

    const videoHit = adapter.resolveParticipantFromTarget(videoEl);
    expect(videoHit?.element).toBe(slugTile);
    expect(videoHit?.displayName).toBe('alice');

    adapter.stop();
  });

  it('ignores non-participant menuitem elements inside stage-layout and excludes app-layout-area--preview as self', () => {
    const doc = new FakeDocument();

    const stage = doc.createElement('div', {
      'data-tid': 'stage-layout',
    });
    const actionItem = doc.createElement('div', {
      role: 'menuitem',
      'aria-label': 'More actions',
    });
    const actionText = doc.createElement('span');
    actionText.appendChild(doc.createTextNode('More actions'));
    actionItem.appendChild(actionText);
    stage.appendChild(actionItem);

    const previewSelf = doc.createElement('div', {
      'data-tid': 'app-layout-area--preview',
    });
    const previewTile = doc.createElement('div', {
      role: 'menuitem',
    });
    const previewVideo = doc.createElement('video');
    const previewName = doc.createElement('span');
    previewName.appendChild(doc.createTextNode('Kaan'));
    previewTile.appendChild(previewVideo);
    previewTile.appendChild(previewName);
    previewSelf.appendChild(previewTile);
    stage.appendChild(previewSelf);

    doc.body.appendChild(stage);

    const adapter = makeAdapter(doc);
    adapter.start({ onParticipantsChange: () => undefined });

    const participants = adapter.getParticipants();
    expect(participants.every((p) => p.isSelf)).toBe(true);
    expect(participants.some((p) => p.displayName === 'More actions')).toBe(false);

    expect(adapter.resolveParticipantFromTarget(actionItem)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(actionText)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(previewTile)).toBeNull();
    expect(adapter.resolveParticipantFromTarget(previewVideo)).toBeNull();

    adapter.stop();
  });
});
