import {
  buildParticipantStorageKey,
  type AdapterCallbacks,
  type MeetingAdapter,
  type ParticipantHitResult,
  type ParticipantSnapshot,
} from './base-adapter';

const PARTICIPANT_CONTAINER_SELECTOR =
  '[data-participant-id], [data-requested-participant-id]';
const CALLMIXER_ROOT_SELECTOR = '[data-callmixer-root]';
const SPEAKING_SELECTOR =
  '[data-is-speaking="true"], [data-speaking="true"], [data-active-speaker="true"]';

const SCAN_THROTTLE_MS = 100;
const SPEAKING_PULSE_HOLD_MS = 650;
const STYLE_BURST_WINDOW_MS = 450;
const STYLE_BURST_MIN_MUTATIONS = 2;
const FALLBACK_DISPLAY_NAME = 'Participant';

// Filter Material Symbols / Google icon ligatures (e.g. "mic_off", "more_vert").
const ICON_LIGATURE_PATTERN = /^[a-z]+(?:_[a-z0-9]+)+$/;
const IGNORED_TEXT_ANCESTORS =
  'button, [role="button"], [role="menu"], [role="menuitem"], [role="toolbar"], [role="tooltip"], [aria-hidden="true"], script, style, svg';
const IGNORED_PULSE_ANCESTORS =
  'button, [role="button"], [role="menu"], [role="menuitem"], [role="tooltip"], video, img';

const SELF_ARIA_PATTERN =
  /^(mikrofonunuz|your microphone|votre micro|ihr mikrofon|su micrófono|il tuo microfono|seu microfone|ваш микрофон|arka planlar ve efektler|backgrounds and effects|apply visual effects|görsel efektler uygula|bu karoyu kaldır|remove this tile)/i;
const SELF_SUFFIX_PATTERN = /\((siz|you|tú|vous|du|tu|você|вы)\)\s*$/i;

const REMOTE_MUTED_ARIA_PATTERN =
  /sesini açamazsınız|can't unmute|cannot unmute|mikrofonu kapalı|\bis muted\b/i;
const REMOTE_UNMUTED_ARIA_PATTERN =
  /mikrofonunun sesini kapat|^mute\b/i;

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function getParticipantId(element: Element): string | null {
  const primary = element.getAttribute('data-participant-id')?.trim();
  if (primary) return primary;
  const requested = element
    .getAttribute('data-requested-participant-id')
    ?.trim();
  return requested || null;
}

function isSelfContainer(element: Element): boolean {
  if (
    element.hasAttribute('data-self-name') ||
    element.getAttribute('data-is-self') === 'true' ||
    element.getAttribute('data-local-participant') === 'true'
  ) {
    return true;
  }
  if (
    element.querySelector(
      '[data-self-name], [data-is-self="true"], [data-local-participant="true"]',
    ) !== null
  ) {
    return true;
  }

  const labeledNodes = element.querySelectorAll('[aria-label]');
  for (const node of labeledNodes) {
    const label = node.getAttribute('aria-label')?.trim();
    if (label && SELF_ARIA_PATTERN.test(label)) {
      return true;
    }
  }

  const rawText = element.textContent ?? '';
  if (SELF_SUFFIX_PATTERN.test(rawText.trim())) {
    return true;
  }

  return SELF_SUFFIX_PATTERN.test(extractDisplayName(element));
}

function detectRemoteMuted(element: Element): boolean | null {
  const ownAttr = element.getAttribute('data-is-muted');
  if (ownAttr === 'true') return true;
  if (ownAttr === 'false') return false;

  const indicator = element.querySelector('[data-is-muted]');
  const childAttr = indicator?.getAttribute('data-is-muted');
  if (childAttr === 'true') return true;
  if (childAttr === 'false') return false;

  const labeledNodes = element.querySelectorAll('[aria-label]');
  for (const node of labeledNodes) {
    const label = node.getAttribute('aria-label')?.trim();
    if (!label) continue;
    if (REMOTE_MUTED_ARIA_PATTERN.test(label)) return true;
    if (REMOTE_UNMUTED_ARIA_PATTERN.test(label)) return false;
  }

  return null;
}

function hasExplicitSpeakingSignal(element: Element): boolean {
  if (
    element.getAttribute('data-is-speaking') === 'true' ||
    element.getAttribute('data-speaking') === 'true' ||
    element.getAttribute('data-active-speaker') === 'true'
  ) {
    return true;
  }

  if (element.querySelector(SPEAKING_SELECTOR) !== null) {
    return true;
  }

  const levelEl = element.hasAttribute('data-audio-level')
    ? element
    : element.querySelector('[data-audio-level]');
  if (levelEl) {
    const rawLevel = Number(levelEl.getAttribute('data-audio-level'));
    if (Number.isFinite(rawLevel) && rawLevel > 0) {
      return true;
    }
  }

  return false;
}

function cleanCandidateName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0 || cleaned.length > 120) return null;
  if (ICON_LIGATURE_PATTERN.test(cleaned)) return null;
  return cleaned;
}

function extractDisplayName(element: Element): string {
  const directAttr = cleanCandidateName(
    element.getAttribute('data-participant-name') ??
      element.getAttribute('data-self-name') ??
      element.querySelector('[data-participant-name]')?.getAttribute(
        'data-participant-name',
      ),
  );
  if (directAttr) return directAttr;

  // People sidebar rows use role="listitem" with the participant's name as aria-label.
  if (element.getAttribute('role') === 'listitem') {
    const listLabel = cleanCandidateName(element.getAttribute('aria-label'));
    if (listLabel) return listLabel;
  }

  const avatarAlt = cleanCandidateName(
    element.querySelector('img[alt]')?.getAttribute('alt'),
  );
  if (avatarAlt) return avatarAlt;

  const textCandidates: string[] = [];
  const doc = element.ownerDocument;
  if (doc && typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const parentEl = node.parentElement;
      if (parentEl && !parentEl.closest(IGNORED_TEXT_ANCESTORS)) {
        const candidate = cleanCandidateName(node.textContent);
        if (candidate) {
          textCandidates.push(candidate);
        }
      }
      node = walker.nextNode();
    }
  }

  // Prefer multi-character human names over single-letter avatar initials.
  const multiChar = textCandidates.find((text) => text.length >= 2);
  if (multiChar) return multiChar;
  if (textCandidates[0]) return textCandidates[0];

  const fallbackAria = cleanCandidateName(element.getAttribute('aria-label'));
  if (fallbackAria) return fallbackAria;

  return FALLBACK_DISPLAY_NAME;
}

function snapshotsEqual(
  prev: readonly ParticipantSnapshot[],
  next: readonly ParticipantSnapshot[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      !a ||
      !b ||
      a.participantId !== b.participantId ||
      a.displayName !== b.displayName ||
      a.isSpeaking !== b.isSpeaking ||
      a.isRemoteMuted !== b.isRemoteMuted ||
      a.isSelf !== b.isSelf
    ) {
      return false;
    }
  }
  return true;
}

export class GoogleMeetAdapter implements MeetingAdapter {
  public readonly platform = 'google-meet' as const;
  public readonly audioMode = 'multi-slot-csrc' as const;

  private readonly root: ParentNode;
  private readonly now: () => number;

  private callbacks: AdapterCallbacks | null = null;
  private observer: MutationObserver | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private decayTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly speakingPulses = new Map<string, number>();
  private readonly stylePulseTracker = new Map<
    string,
    { count: number; windowStart: number }
  >();
  private readonly selfParticipantIds = new Set<string>();
  private lastSnapshots: ParticipantSnapshot[] = [];
  private started = false;

  constructor(options?: { root?: ParentNode; now?: () => number }) {
    this.root = options?.root ?? document;
    this.now = options?.now ?? (() => Date.now());
  }

  public matches(hostname: string): boolean {
    return hostname.toLowerCase() === 'meet.google.com';
  }

  public start(callbacks: AdapterCallbacks): void {
    if (this.started) return;
    this.started = true;
    this.callbacks = callbacks;

    this.scanAndEmit(true);

    if (typeof MutationObserver === 'function') {
      const observeTarget =
        this.root instanceof Document
          ? (this.root.body ?? this.root.documentElement)
          : this.root;

      if (observeTarget) {
        this.observer = new MutationObserver(this.handleMutations);
        this.observer.observe(observeTarget, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: [
            'data-participant-id',
            'data-requested-participant-id',
            'data-is-muted',
            'data-is-speaking',
            'data-speaking',
            'data-active-speaker',
            'data-audio-level',
            'style',
            'class',
          ],
        });
      }
    }
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;
    this.callbacks = null;

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.decayTimer !== null) {
      clearTimeout(this.decayTimer);
      this.decayTimer = null;
    }
    this.speakingPulses.clear();
    this.stylePulseTracker.clear();
    this.selfParticipantIds.clear();
    this.lastSnapshots = [];
  }

  public getParticipants(): ParticipantSnapshot[] {
    return this.lastSnapshots.map((item) => ({ ...item }));
  }

  public resolveParticipantFromTarget(
    target: EventTarget | null,
  ): ParticipantHitResult | null {
    const el = toElement(target);
    if (!el) return null;
    if (el.closest(CALLMIXER_ROOT_SELECTOR)) return null;

    const container = el.closest(PARTICIPANT_CONTAINER_SELECTOR);
    if (!(container instanceof HTMLElement)) return null;

    const participantId = getParticipantId(container);
    if (!participantId) return null;

    if (isSelfContainer(container) || this.selfParticipantIds.has(participantId)) {
      this.selfParticipantIds.add(participantId);
      return null;
    }

    const cached = this.lastSnapshots.find(
      (item) => item.participantId === participantId,
    );
    if (cached?.isSelf) return null;

    const extractedName = extractDisplayName(container);
    const displayName =
      extractedName !== FALLBACK_DISPLAY_NAME
        ? extractedName
        : (cached?.displayName ?? FALLBACK_DISPLAY_NAME);

    return {
      participantId,
      storageKey: buildParticipantStorageKey(
        participantId,
        displayName,
        FALLBACK_DISPLAY_NAME,
      ),
      displayName,
      element: container,
    };
  }

  private readonly handleMutations = (records: MutationRecord[]): void => {
    if (!this.started) return;

    let shouldScan = false;
    const timestamp = this.now();

    for (const record of records) {
      if (record.type === 'childList') {
        shouldScan = true;
        continue;
      }

      if (record.type === 'attributes') {
        const attr = record.attributeName;
        if (attr === 'style' || attr === 'class') {
          const targetEl = toElement(record.target);
          if (!targetEl) continue;
          if (targetEl.closest(IGNORED_PULSE_ANCESTORS)) continue;
          const container = targetEl.closest(
            PARTICIPANT_CONTAINER_SELECTOR,
          );
          if (!container) continue;
          const participantId = getParticipantId(container);
          if (!participantId) continue;
          if (
            isSelfContainer(container) ||
            this.selfParticipantIds.has(participantId) ||
            detectRemoteMuted(container) === true
          ) {
            continue;
          }

          const tracker = this.stylePulseTracker.get(participantId);
          if (!tracker || timestamp - tracker.windowStart > STYLE_BURST_WINDOW_MS) {
            this.stylePulseTracker.set(participantId, {
              count: 1,
              windowStart: timestamp,
            });
          } else {
            tracker.count += 1;
            if (tracker.count >= STYLE_BURST_MIN_MUTATIONS) {
              this.speakingPulses.set(participantId, timestamp);
              shouldScan = true;
            }
          }
          continue;
        }

        shouldScan = true;
      }
    }

    if (shouldScan) {
      this.scheduleScan();
    }
  };

  private scheduleScan(): void {
    if (this.scanTimer !== null) return;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.scanAndEmit(false);
    }, SCAN_THROTTLE_MS);
  }

  private schedulePulseDecay(now: number): void {
    if (this.decayTimer !== null) {
      clearTimeout(this.decayTimer);
      this.decayTimer = null;
    }
    if (this.speakingPulses.size === 0) return;

    let soonestRemaining = SPEAKING_PULSE_HOLD_MS;
    for (const pulseAt of this.speakingPulses.values()) {
      const remaining = SPEAKING_PULSE_HOLD_MS - (now - pulseAt);
      if (remaining < soonestRemaining) {
        soonestRemaining = remaining;
      }
    }

    const delay = Math.max(50, soonestRemaining + 20);
    this.decayTimer = setTimeout(() => {
      this.decayTimer = null;
      this.scanAndEmit(false);
    }, delay);
  }

  private scanAndEmit(force: boolean): void {
    if (!this.started) return;

    const now = this.now();
    for (const [id, pulseAt] of this.speakingPulses.entries()) {
      if (now - pulseAt > SPEAKING_PULSE_HOLD_MS) {
        this.speakingPulses.delete(id);
      }
    }

    const nodes = this.root.querySelectorAll(PARTICIPANT_CONTAINER_SELECTOR);
    const merged = new Map<string, ParticipantSnapshot>();

    for (const node of nodes) {
      const participantId = getParticipantId(node);
      if (!participantId) continue;

      const isSelf =
        isSelfContainer(node) || this.selfParticipantIds.has(participantId);
      if (isSelf) {
        this.selfParticipantIds.add(participantId);
      }
      const isRemoteMuted = detectRemoteMuted(node);
      const displayName = extractDisplayName(node);
      const pulseAt = this.speakingPulses.get(participantId);
      const hasRecentPulse =
        pulseAt !== undefined && now - pulseAt <= SPEAKING_PULSE_HOLD_MS;
      const isSpeaking =
        isRemoteMuted !== true &&
        (hasExplicitSpeakingSignal(node) || hasRecentPulse);

      const existing = merged.get(participantId);
      if (!existing) {
        merged.set(participantId, {
          participantId,
          storageKey: buildParticipantStorageKey(
            participantId,
            displayName,
            FALLBACK_DISPLAY_NAME,
          ),
          displayName,
          isSpeaking,
          isRemoteMuted,
          isSelf,
          lastSeenAt: now,
        });
        continue;
      }

      const bestName =
        existing.displayName !== FALLBACK_DISPLAY_NAME
          ? existing.displayName
          : displayName;
      const resolvedMute =
        existing.isRemoteMuted !== null ? existing.isRemoteMuted : isRemoteMuted;
      const mergedSelf = existing.isSelf || isSelf;
      const mergedSpeaking =
        resolvedMute !== true && (existing.isSpeaking || isSpeaking);

      merged.set(participantId, {
        participantId,
        storageKey: buildParticipantStorageKey(
          participantId,
          bestName,
          FALLBACK_DISPLAY_NAME,
        ),
        displayName: bestName,
        isSpeaking: mergedSpeaking,
        isRemoteMuted: resolvedMute,
        isSelf: mergedSelf,
        lastSeenAt: now,
      });
    }

    for (const snapshot of merged.values()) {
      if (snapshot.isSelf) {
        this.selfParticipantIds.add(snapshot.participantId);
      }
    }

    const nextSnapshots = Array.from(merged.values()).sort((a, b) =>
      a.participantId.localeCompare(b.participantId),
    );

    this.schedulePulseDecay(now);

    if (force || !snapshotsEqual(this.lastSnapshots, nextSnapshots)) {
      this.lastSnapshots = nextSnapshots;
      this.callbacks?.onParticipantsChange(this.getParticipants());
    }
  }
}