import {
  buildParticipantStorageKey,
  type AdapterCallbacks,
  type MeetingAdapter,
  type ParticipantHitResult,
  type ParticipantSnapshot,
} from './base-adapter';

const TEAMS_HOSTS = new Set([
  'teams.microsoft.com',
  'teams.cloud.microsoft',
  'teams.live.com',
]);

const EXPLICIT_PARTICIPANT_CONTAINER_SELECTOR = [
  '[data-cid="calling-participant-stream"]',
  '[data-tid="myself-video"]',
  '[data-cid="roster-participant"]',
  '[data-tid="roster-participant"]',
  '[data-tid^="video-item-container-"]',
].join(', ');

const STAGE_TILE_CONTAINER_SELECTOR = [
  '[data-tid="only-videos-wrapper"] [role="menuitem"]',
  '[data-tid="stage-layout"] [role="menuitem"]',
  '[data-tid="MixedStage-wrapper"] [role="menuitem"]',
  '[data-tid="modern-stage-wrapper"] [role="menuitem"]',
].join(', ');

const PARTICIPANT_CONTAINER_SELECTOR = [
  EXPLICIT_PARTICIPANT_CONTAINER_SELECTOR,
  STAGE_TILE_CONTAINER_SELECTOR,
].join(', ');

const STAGE_TILE_MARKER_SELECTOR = [
  '[data-tid="participant-avatar"]',
  '[data-tid="calling-screen-avatar"]',
  '[data-tid="voice-level-stream-outline"]',
  '[data-tid="participant-speaker"]',
  '[data-tid^="video-item-container-"]',
  '[data-person-mri]',
  'video',
].join(', ');

const SELF_CONTAINER_SELECTOR = [
  '[data-tid="myself-video"]',
  '[data-cid="calling-self-video"]',
  '[data-tid="app-layout-area--preview"]',
  '[data-is-self="true"]',
  '[data-local-participant="true"]',
].join(', ');

const AVATAR_MRI_SELECTOR =
  '[data-tid="calling-screen-avatar"][data-person-mri], [data-person-mri]';
const AVATAR_SELECTOR =
  '[data-tid="calling-screen-avatar"], [data-tid="participant-avatar"]';
const SPEAKING_NODE_SELECTOR =
  '[data-tid="participant-speaker"], [data-tid="voice-level-stream-outline"]';
const EXPLICIT_SPEAKING_SELECTOR = [
  '[data-is-speaking="true"]',
  '[data-speaking="true"]',
  '[data-active-speaker="true"]',
  '[data-tid="active-speaker"]',
].join(', ');
const EXPLICIT_SPEAKING_STATE_SELECTOR = [
  '[data-is-speaking]',
  '[data-speaking]',
  '[data-active-speaker]',
].join(', ');
const DISPLAY_NAME_SELECTOR = [
  '[data-tid="participant-display-name"]',
  '[data-tid="calling-participant-name"]',
  '[data-tid="roster-participant-name"]',
  '[data-cid="roster-participant-name"]',
].join(', ');
const MUTED_NODE_SELECTOR = [
  '[data-is-muted="true"]',
  '[data-cid="roster-participant-muted"]',
  '[data-tid="roster-participant-muted"]',
  '[data-tid="participant-muted-icon"]',
  '[data-tid="calling-participant-muted"]',
  '[data-cid="calling-participant-muted"]',
].join(', ');
const UNMUTED_NODE_SELECTOR = [
  '[data-is-muted="false"]',
  '[data-cid="roster-participant-unmuted"]',
  '[data-tid="roster-participant-unmuted"]',
  '[data-tid="participant-unmuted-icon"]',
  '[data-tid="calling-participant-unmuted"]',
].join(', ');
const CALLMIXER_ROOT_SELECTOR = '[data-callmixer-root]';

const DEFAULT_SCAN_THROTTLE_MS = 100;
const DEFAULT_SPEAKING_PULSE_HOLD_MS = 700;
const STYLE_BURST_WINDOW_MS = 450;
const STYLE_BURST_MIN_MUTATIONS = 2;
const FALLBACK_DISPLAY_NAME = 'Participant';

const SELF_SUFFIX_PATTERN =
  /\((?:you|siz|sie|vous|tú|tu|você|sen)\)\s*$/i;
const SELF_ONLY_PATTERN = /^(?:you|siz|me|ben)$/i;
const SELF_ARIA_PATTERN =
  /\((?:you|siz|sie|vous|tú|tu|você)\)|\b(?:my\s+video|self\s+video|benim\s+videom|kendi\s+videonuz)\b/i;

const SPEAKING_ARIA_PATTERN =
  /(?:^|[,\s·|])(?:is\s+speaking|speaking|talking|active\s+speaker|konuşuyor|aktif\s+konuşmacı)(?:$|[,\s·|])/i;
const NOT_SPEAKING_ARIA_PATTERN =
  /\b(?:not\s+speaking|konuşmuyor)\b/i;

const REMOTE_MUTED_ARIA_PATTERN =
  /(?:^|[,\s·|])(?:muted|mic(?:rophone)?\s+(?:is\s+)?off|audio\s+muted|sesi?\s+kapalı|mikrofon\s+kapalı|susturuldu|stummgeschaltet|micro\s+désactivé|silenciado)(?:$|[,\s·|])/i;
const REMOTE_UNMUTED_ARIA_PATTERN =
  /(?:^|[,\s·|])(?:unmuted|mic(?:rophone)?\s+(?:is\s+)?on|sesi?\s+açık|mikrofon\s+açık|mikrofon\s+ein|micro\s+activé)(?:$|[,\s·|])/i;

const AVATAR_PREFIX_PATTERN =
  /^(?:profile\s+picture\s+(?:of|for)\s+|avatar\s+(?:of|for)\s+|photo\s+of\s+)/i;
const AVATAR_SUFFIX_PATTERN =
  /(?:'s\s+(?:profile\s+picture|avatar)|\s+(?:profil\s+resmi|avatarı?|avatar))$/i;

const STATUS_SEGMENT_PATTERN =
  /^(?:muted|unmuted|speaking|is\s+speaking|talking|not\s+speaking|unverified|doğrulanmadı|context\s+menu\s+available|has\s+context\s+menu|bağlam\s+menüsü\s+kullanılabilir|video\s+(?:on|off)|camera\s+(?:on|off)|mic(?:rophone)?\s+(?:on|off)|presenting|sharing(?:\s+screen)?|pinned|spotlighted|on\s+hold|in\s+meeting|hand\s+raised|raised\s+hand|organizer|presenter|attendee|sesi?\s+(?:kapalı|açık)|mikrofon\s+(?:kapalı|açık)|kamera\s+(?:kapalı|açık)|konuşuyor|susturuldu|sunuyor|sabitlendi|el\s+kaldırdı|beklemede|düzenleyen|sunucu|katılımcı)$/i;

const TRAILING_STATUS_PHRASE_PATTERN =
  /(?:\s*\((?:unverified|doğrulanmadı|external|dış|guest|konuk)\)|\s+(?:bağlam\s+menüsü\s+kullanılabilir|context\s+menu\s+available|has\s+context\s+menu|sesi?\s+(?:kapalı|açık)|mikrofon\s+(?:kapalı|açık)|kamera\s+(?:kapalı|açık)|doğrulanmadı|unverified|muted|unmuted|is\s+speaking|speaking|konuşuyor|susturuldu|video\s+(?:on|off)|camera\s+(?:on|off)|mic(?:rophone)?\s+(?:on|off)))\.?$/i;

const INTERACTIVE_OR_MEDIA_SKIP_SELECTOR =
  'button, [role="button"], [role="menu"], [role="menuitemcheckbox"], [role="menuitemradio"], video, img, svg';

const TEXT_SKIP_ANCESTOR_SELECTOR =
  'button, [role="button"], [role="menu"], [role="menuitemcheckbox"], [role="menuitemradio"], svg, script, style, [aria-hidden="true"], [data-tid="calling-screen-avatar"], [data-tid="participant-avatar"]';

const GENERIC_IDS = new Set([
  'myself-video',
  'calling-participant-stream',
  'participant-speaker',
  'roster-participant',
]);

export interface MsTeamsAdapterOptions {
  readonly doc?: Document;
  readonly now?: () => number;
  readonly scanThrottleMs?: number;
  readonly speakingPulseHoldMs?: number;
}

interface RawParticipantCandidate {
  readonly participantId: string;
  readonly storageKey: string;
  readonly displayName: string;
  readonly isSelf: boolean;
  readonly isRemoteMuted: boolean | null;
  readonly explicitSpeaking: boolean;
  readonly hasExplicitSpeakingState: boolean;
  readonly hasVisibleSpeakerNode: boolean;
  readonly hasActivePulse: boolean;
}

interface StylePulseWindow {
  firstAt: number;
  count: number;
}

function toElement(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object') return null;
  const node = target as { nodeType?: number; parentElement?: HTMLElement | null };
  if (node.nodeType === 1) {
    return target as HTMLElement;
  }
  if (node.nodeType === 3) {
    return node.parentElement ?? null;
  }
  return null;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isElementExplicitlyHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if (
    el.getAttribute('data-is-speaking') === 'false' ||
    el.getAttribute('data-speaking') === 'false' ||
    el.getAttribute('data-active-speaker') === 'false'
  ) {
    return true;
  }

  const style = el.getAttribute('style');
  if (style) {
    const normalizedStyle = style.toLowerCase();
    if (
      /display\s*:\s*none/.test(normalizedStyle) ||
      /visibility\s*:\s*hidden/.test(normalizedStyle) ||
      /opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)/.test(normalizedStyle)
    ) {
      return true;
    }
  }

  return false;
}

function cleanCandidateName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = normalizeWhitespace(raw);
  if (!value) return null;

  value = value.replace(AVATAR_PREFIX_PATTERN, '');
  value = value.replace(AVATAR_SUFFIX_PATTERN, '');
  value = normalizeWhitespace(value);
  if (!value) return null;

  // Strip trailing pipe or middle-dot status segments first.
  const delimiterSegments = value.split(/\s*[|·]\s*/).map((s) => s.trim()).filter(Boolean);
  while (
    delimiterSegments.length > 1 &&
    STATUS_SEGMENT_PATTERN.test(delimiterSegments[delimiterSegments.length - 1] ?? '')
  ) {
    delimiterSegments.pop();
  }
  value = delimiterSegments.join(' ').trim();

  // Strip only trailing comma-separated status phrases so "Doe, Jane" stays intact.
  const commaSegments = value.split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean);
  while (
    commaSegments.length > 1 &&
    STATUS_SEGMENT_PATTERN.test(commaSegments[commaSegments.length - 1] ?? '')
  ) {
    commaSegments.pop();
  }
  value = commaSegments.join(', ').trim();

  // Iteratively strip trailing space-separated Teams accessibility suffixes (e.g., "doğrulanmadı sesi kapalı").
  let prev = '';
  while (value !== prev) {
    prev = value;
    value = value.replace(TRAILING_STATUS_PHRASE_PATTERN, '').trim();
  }

  if (!value || value.length < 2) return null;
  if (STATUS_SEGMENT_PATTERN.test(value)) return null;
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(value)) return null;

  return value;
}

function extractDisplayName(container: HTMLElement, doc: Document): string {
  const explicitNameEl = container.querySelector(DISPLAY_NAME_SELECTOR);
  const explicitName = cleanCandidateName(explicitNameEl?.textContent);
  if (explicitName) return explicitName;

  const avatarEl = container.querySelector(AVATAR_SELECTOR);
  if (avatarEl) {
    const avatarLabel =
      cleanCandidateName(avatarEl.getAttribute('aria-label')) ??
      cleanCandidateName(avatarEl.getAttribute('title')) ??
      cleanCandidateName(avatarEl.querySelector('img[alt]')?.getAttribute('alt'));
    if (avatarLabel) return avatarLabel;
  }

  // Teams tiles render a clean visible name <span> while the container aria-label appends localized status text.
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  if (typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(container, showText);
    let current = walker.nextNode();
    while (current) {
      const parentEl = (current as Text).parentElement;
      if (
        parentEl &&
        !hasSkipAncestorInside(parentEl, container, TEXT_SKIP_ANCESTOR_SELECTOR)
      ) {
        const text = cleanCandidateName(current.textContent);
        if (text) return text;
      }
      current = walker.nextNode();
    }
  }

  const containerLabel =
    cleanCandidateName(container.getAttribute('aria-label')) ??
    cleanCandidateName(container.getAttribute('title'));
  if (containerLabel) return containerLabel;

  const videoSlugName = extractVideoContainerName(container);
  if (videoSlugName) return videoSlugName;

  return FALLBACK_DISPLAY_NAME;
}

function hasSkipAncestorInside(
  el: Element,
  container: HTMLElement,
  selector: string,
): boolean {
  let current: Element | null = el;
  while (current && current !== container) {
    if (current.matches(selector)) return true;
    current = current.parentElement;
  }
  return false;
}

function extractVideoContainerName(container: HTMLElement): string | null {
  const directTid = container.getAttribute('data-tid');
  const tid = directTid?.startsWith('video-item-container-')
    ? directTid
    : (container
        .querySelector('[data-tid^="video-item-container-"]')
        ?.getAttribute('data-tid') ?? null);
  if (!tid) return null;
  const raw = tid.slice('video-item-container-'.length).replace(/[-_]+/g, ' ');
  return cleanCandidateName(raw);
}

function extractPersonMri(container: HTMLElement): string | null {
  const direct = container.getAttribute('data-person-mri')?.trim();
  if (direct) return direct;

  const nested = container
    .querySelector(AVATAR_MRI_SELECTOR)
    ?.getAttribute('data-person-mri')
    ?.trim();
  return nested || null;
}

function resolveParticipantIdentity(
  container: HTMLElement,
  displayName: string,
): { participantId: string; storageKey: string } | null {
  const mri = extractPersonMri(container);
  if (mri) {
    return {
      participantId: mri,
      storageKey: `mri:${mri}`,
    };
  }

  const attrCandidates = [
    container.getAttribute('data-participant-id'),
    container.getAttribute('data-user-id'),
    container.getAttribute('data-mri'),
    container.getAttribute('data-stream-id'),
    container.getAttribute('id'),
  ];

  for (const rawId of attrCandidates) {
    const trimmed = rawId?.trim();
    if (trimmed && !GENERIC_IDS.has(trimmed.toLowerCase())) {
      return {
        participantId: trimmed,
        storageKey: buildParticipantStorageKey(
          trimmed,
          displayName,
          FALLBACK_DISPLAY_NAME,
        ),
      };
    }
  }

  if (displayName !== FALLBACK_DISPLAY_NAME) {
    const normalizedName = displayName.trim().toLowerCase().replace(/\s+/g, ' ');
    const syntheticId = `name:${normalizedName}`;
    return {
      participantId: syntheticId,
      storageKey: buildParticipantStorageKey(
        syntheticId,
        displayName,
        FALLBACK_DISPLAY_NAME,
      ),
    };
  }

  return null;
}

function isSelfContainer(container: HTMLElement, displayName: string): boolean {
  if (
    container.matches(SELF_CONTAINER_SELECTOR) ||
    Boolean(container.closest(SELF_CONTAINER_SELECTOR)) ||
    Boolean(container.querySelector(SELF_CONTAINER_SELECTOR))
  ) {
    return true;
  }

  const containerAria = container.getAttribute('aria-label') ?? '';
  if (containerAria && SELF_ARIA_PATTERN.test(containerAria)) {
    return true;
  }

  if (SELF_SUFFIX_PATTERN.test(displayName) || SELF_ONLY_PATTERN.test(displayName)) {
    return true;
  }

  return false;
}

function detectRemoteMuted(container: HTMLElement): boolean | null {
  if (
    container.matches(MUTED_NODE_SELECTOR) ||
    Boolean(container.querySelector(MUTED_NODE_SELECTOR))
  ) {
    return true;
  }

  if (
    container.matches(UNMUTED_NODE_SELECTOR) ||
    Boolean(container.querySelector(UNMUTED_NODE_SELECTOR))
  ) {
    return false;
  }

  const labels: string[] = [];
  const containerAria = container.getAttribute('aria-label');
  if (containerAria) labels.push(containerAria);

  const labeledNodes = container.querySelectorAll('[aria-label]');
  for (const node of labeledNodes) {
    // Skip interactive buttons (e.g., "Mute participant" action buttons) to avoid false positives.
    if (node.matches('button, [role="button"]') || node.closest('button, [role="button"]')) {
      continue;
    }
    const label = node.getAttribute('aria-label');
    if (label) labels.push(label);
  }

  for (const label of labels) {
    if (REMOTE_UNMUTED_ARIA_PATTERN.test(label)) return false;
    if (REMOTE_MUTED_ARIA_PATTERN.test(label)) return true;
  }

  return null;
}

function hasExplicitSpeakingStateAttr(container: HTMLElement): boolean {
  return (
    container.matches(EXPLICIT_SPEAKING_STATE_SELECTOR) ||
    Boolean(container.querySelector(EXPLICIT_SPEAKING_STATE_SELECTOR))
  );
}

function detectSpeakingSignals(container: HTMLElement): {
  explicitSpeaking: boolean;
  hasExplicitSpeakingState: boolean;
  hasVisibleSpeakerNode: boolean;
} {
  let explicitSpeaking =
    container.matches(EXPLICIT_SPEAKING_SELECTOR) ||
    Boolean(container.querySelector(EXPLICIT_SPEAKING_SELECTOR));
  const hasExplicitSpeakingState = hasExplicitSpeakingStateAttr(container);

  if (!explicitSpeaking) {
    const containerAria = container.getAttribute('aria-label') ?? '';
    if (
      containerAria &&
      SPEAKING_ARIA_PATTERN.test(containerAria) &&
      !NOT_SPEAKING_ARIA_PATTERN.test(containerAria)
    ) {
      explicitSpeaking = true;
    }
  }

  const speakerNode = container.matches('[data-tid="participant-speaker"]')
    ? container
    : container.querySelector('[data-tid="participant-speaker"]');

  let hasVisibleSpeakerNode = false;
  if (speakerNode) {
    const speakerAria = speakerNode.getAttribute('aria-label') ?? '';
    if (
      speakerAria &&
      SPEAKING_ARIA_PATTERN.test(speakerAria) &&
      !NOT_SPEAKING_ARIA_PATTERN.test(speakerAria)
    ) {
      explicitSpeaking = true;
    }
    if (!hasExplicitSpeakingState) {
      hasVisibleSpeakerNode = !isElementExplicitlyHidden(speakerNode);
    }
  }

  return { explicitSpeaking, hasExplicitSpeakingState, hasVisibleSpeakerNode };
}

function isValidParticipantContainer(element: HTMLElement): boolean {
  if (element.matches(EXPLICIT_PARTICIPANT_CONTAINER_SELECTOR)) {
    return true;
  }
  return Boolean(element.querySelector(STAGE_TILE_MARKER_SELECTOR));
}

function findOuterParticipantContainer(element: HTMLElement): HTMLElement | null {
  let cursor: HTMLElement | null = element;
  let outer: HTMLElement | null = null;

  while (cursor) {
    const match = cursor.closest(
      PARTICIPANT_CONTAINER_SELECTOR,
    ) as HTMLElement | null;
    if (!match) break;
    if (isValidParticipantContainer(match)) {
      outer = match;
    }
    cursor = match.parentElement;
  }

  return outer;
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
      a.storageKey !== b.storageKey ||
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

export class MsTeamsAdapter implements MeetingAdapter {
  public readonly platform = 'ms-teams' as const;
  public readonly audioMode = 'single-mixed-csrc' as const;

  private readonly doc: Document;
  private readonly now: () => number;
  private readonly scanThrottleMs: number;
  private readonly speakingPulseHoldMs: number;

  private callbacks: AdapterCallbacks | null = null;
  private observer: MutationObserver | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private decayTimer: ReturnType<typeof setTimeout> | null = null;
  private speakingPulses = new Map<string, number>();
  private stylePulseTracker = new Map<string, StylePulseWindow>();
  private selfParticipantIds = new Set<string>();
  private lastSnapshots: ParticipantSnapshot[] = [];
  private started = false;

  public constructor(options: MsTeamsAdapterOptions = {}) {
    this.doc = options.doc ?? document;
    this.now = options.now ?? (() => Date.now());
    this.scanThrottleMs = options.scanThrottleMs ?? DEFAULT_SCAN_THROTTLE_MS;
    this.speakingPulseHoldMs =
      options.speakingPulseHoldMs ?? DEFAULT_SPEAKING_PULSE_HOLD_MS;
  }

  public matches(hostname: string): boolean {
    return TEAMS_HOSTS.has(hostname.trim().toLowerCase());
  }

  public start(callbacks: AdapterCallbacks): void {
    if (this.started) return;
    this.started = true;
    this.callbacks = callbacks;

    const ObserverCtor =
      this.doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    const root = this.doc.body ?? this.doc.documentElement;
    if (ObserverCtor && root) {
      this.observer = new ObserverCtor((mutations) => {
        this.handleMutations(mutations);
      });
      this.observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-cid',
          'data-tid',
          'data-person-mri',
          'data-participant-id',
          'data-is-speaking',
          'data-speaking',
          'data-active-speaker',
          'data-is-muted',
          'data-is-self',
          'aria-label',
          'aria-hidden',
          'hidden',
          'style',
          'class',
        ],
      });
    }

    this.scan();
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;

    this.observer?.disconnect();
    this.observer = null;

    if (this.scanTimer !== null) {
      globalThis.clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }

    if (this.decayTimer !== null) {
      globalThis.clearTimeout(this.decayTimer);
      this.decayTimer = null;
    }

    this.speakingPulses.clear();
    this.stylePulseTracker.clear();
    this.selfParticipantIds.clear();
    this.lastSnapshots = [];
    this.callbacks = null;
  }

  public resolveParticipantFromTarget(
    target: EventTarget | null,
  ): ParticipantHitResult | null {
    const element = toElement(target);
    if (!element) return null;
    if (element.closest(CALLMIXER_ROOT_SELECTOR)) return null;
    if (element.closest(SELF_CONTAINER_SELECTOR)) return null;

    const container = findOuterParticipantContainer(element);
    if (!container) return null;

    const displayName = extractDisplayName(container, this.doc);
    if (isSelfContainer(container, displayName)) return null;

    const identity = resolveParticipantIdentity(container, displayName);
    if (!identity) return null;
    if (this.selfParticipantIds.has(identity.participantId)) return null;

    return {
      participantId: identity.participantId,
      storageKey: identity.storageKey,
      displayName,
      element: container,
    };
  }

  public getParticipants(): ParticipantSnapshot[] {
    return this.lastSnapshots.map((snapshot) => ({ ...snapshot }));
  }

  private handleMutations(mutations: readonly MutationRecord[]): void {
    const timestamp = this.now();
    let relevantChange = false;

    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        relevantChange = true;
        for (const added of mutation.addedNodes) {
          const addedEl = toElement(added);
          if (!addedEl) continue;
          if (addedEl.closest(CALLMIXER_ROOT_SELECTOR)) continue;

          const speakerEl = addedEl.matches(SPEAKING_NODE_SELECTOR)
            ? addedEl
            : addedEl.querySelector(SPEAKING_NODE_SELECTOR);
          if (speakerEl && !isElementExplicitlyHidden(speakerEl)) {
            const container = findOuterParticipantContainer(addedEl);
            if (container && !hasExplicitSpeakingStateAttr(container)) {
              this.recordContainerPulse(container, timestamp);
            }
          }
        }
        continue;
      }

      if (mutation.type === 'attributes') {
        const targetEl = toElement(mutation.target);
        if (!targetEl || targetEl.closest(CALLMIXER_ROOT_SELECTOR)) continue;

        const container = findOuterParticipantContainer(targetEl);
        if (!container) continue;

        relevantChange = true;
        const attr = mutation.attributeName;
        const isSpeakerNode =
          targetEl.matches(SPEAKING_NODE_SELECTOR) ||
          Boolean(targetEl.closest(SPEAKING_NODE_SELECTOR));

        if (isSpeakerNode) {
          if (isElementExplicitlyHidden(targetEl)) {
            this.clearContainerPulse(container);
          } else if (!hasExplicitSpeakingStateAttr(container)) {
            this.recordContainerPulse(container, timestamp);
          }
          continue;
        }

        if (
          !hasExplicitSpeakingStateAttr(container) &&
          (attr === 'style' || attr === 'class') &&
          !targetEl.matches(INTERACTIVE_OR_MEDIA_SKIP_SELECTOR) &&
          !hasSkipAncestorInside(
            targetEl,
            container,
            INTERACTIVE_OR_MEDIA_SKIP_SELECTOR,
          )
        ) {
          this.recordStyleBurst(container, timestamp);
        }
      }
    }

    if (relevantChange) {
      this.scheduleScan();
    }
  }

  private recordContainerPulse(container: HTMLElement, timestamp: number): void {
    const displayName = extractDisplayName(container, this.doc);
    if (isSelfContainer(container, displayName)) return;

    const identity = resolveParticipantIdentity(container, displayName);
    if (!identity) return;

    this.speakingPulses.set(identity.participantId, timestamp + this.speakingPulseHoldMs);
    this.schedulePulseDecay();
  }

  private clearContainerPulse(container: HTMLElement): void {
    const displayName = extractDisplayName(container, this.doc);
    const identity = resolveParticipantIdentity(container, displayName);
    if (!identity) return;

    this.speakingPulses.delete(identity.participantId);
  }

  private recordStyleBurst(container: HTMLElement, timestamp: number): void {
    const displayName = extractDisplayName(container, this.doc);
    if (isSelfContainer(container, displayName)) return;

    const identity = resolveParticipantIdentity(container, displayName);
    if (!identity) return;

    const existing = this.stylePulseTracker.get(identity.participantId);
    if (!existing || timestamp - existing.firstAt > STYLE_BURST_WINDOW_MS) {
      this.stylePulseTracker.set(identity.participantId, {
        firstAt: timestamp,
        count: 1,
      });
      return;
    }

    existing.count += 1;
    if (existing.count >= STYLE_BURST_MIN_MUTATIONS) {
      this.speakingPulses.set(
        identity.participantId,
        timestamp + this.speakingPulseHoldMs,
      );
      this.schedulePulseDecay();
    }
  }

  private scheduleScan(): void {
    if (this.scanTimer !== null || !this.started) return;
    this.scanTimer = globalThis.setTimeout(() => {
      this.scanTimer = null;
      this.scan();
    }, this.scanThrottleMs);
  }

  private schedulePulseDecay(): void {
    if (this.decayTimer !== null || !this.started) return;

    const now = this.now();
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const expiresAt of this.speakingPulses.values()) {
      if (expiresAt < nextExpiry) {
        nextExpiry = expiresAt;
      }
    }

    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.max(25, nextExpiry - now + 10);

    this.decayTimer = globalThis.setTimeout(() => {
      this.decayTimer = null;
      this.scan();
    }, delay);
  }

  private pruneExpiredPulses(timestamp: number): void {
    for (const [id, expiresAt] of this.speakingPulses.entries()) {
      if (expiresAt <= timestamp) {
        this.speakingPulses.delete(id);
      }
    }
    for (const [id, windowState] of this.stylePulseTracker.entries()) {
      if (timestamp - windowState.firstAt > STYLE_BURST_WINDOW_MS) {
        this.stylePulseTracker.delete(id);
      }
    }
  }

  private scan(): void {
    if (!this.started) return;
    const timestamp = this.now();
    this.pruneExpiredPulses(timestamp);

    const nodes = this.doc.querySelectorAll(PARTICIPANT_CONTAINER_SELECTOR);
    const mergedById = new Map<string, RawParticipantCandidate>();

    for (const node of nodes) {
      const container = node as HTMLElement;
      if (container.closest(CALLMIXER_ROOT_SELECTOR)) continue;
      if (!isValidParticipantContainer(container)) continue;

      // Skip inner matches when an outer participant stream container owns them.
      if (
        container.parentElement &&
        findOuterParticipantContainer(container.parentElement)
      ) {
        continue;
      }

      const displayName = extractDisplayName(container, this.doc);
      const isSelf = isSelfContainer(container, displayName);
      const identity = resolveParticipantIdentity(container, displayName);
      if (!identity) continue;

      if (isSelf) {
        this.selfParticipantIds.add(identity.participantId);
      }

      const resolvedSelf = isSelf || this.selfParticipantIds.has(identity.participantId);
      const isRemoteMuted = resolvedSelf ? null : detectRemoteMuted(container);
      const { explicitSpeaking, hasExplicitSpeakingState, hasVisibleSpeakerNode } = resolvedSelf
        ? {
            explicitSpeaking: false,
            hasExplicitSpeakingState: false,
            hasVisibleSpeakerNode: false,
          }
        : detectSpeakingSignals(container);
      const pulseUntil = this.speakingPulses.get(identity.participantId) ?? 0;
      const hasActivePulse =
        !resolvedSelf && !hasExplicitSpeakingState && pulseUntil > timestamp;

      const existing = mergedById.get(identity.participantId);
      if (!existing) {
        mergedById.set(identity.participantId, {
          participantId: identity.participantId,
          storageKey: identity.storageKey,
          displayName,
          isSelf: resolvedSelf,
          isRemoteMuted,
          explicitSpeaking,
          hasExplicitSpeakingState,
          hasVisibleSpeakerNode,
          hasActivePulse,
        });
      } else {
        const mergedDisplayName =
          existing.displayName !== FALLBACK_DISPLAY_NAME
            ? existing.displayName
            : displayName;
        const mergedStorageKey = existing.storageKey.startsWith('mri:')
          ? existing.storageKey
          : identity.storageKey.startsWith('mri:')
            ? identity.storageKey
            : existing.storageKey;
        const mergedSelf = existing.isSelf || resolvedSelf;
        const mergedExplicitSpeaking =
          !mergedSelf && (existing.explicitSpeaking || explicitSpeaking);
        const mergedExplicitState =
          existing.hasExplicitSpeakingState || hasExplicitSpeakingState;
        const mergedVisibleSpeaker =
          !mergedSelf &&
          !mergedExplicitState &&
          (existing.hasVisibleSpeakerNode || hasVisibleSpeakerNode);
        const mergedPulse =
          !mergedSelf &&
          !mergedExplicitState &&
          (existing.hasActivePulse || hasActivePulse);

        let mergedMuted: boolean | null = null;
        if (!mergedSelf) {
          if (existing.isRemoteMuted !== null && isRemoteMuted !== null) {
            mergedMuted =
              mergedExplicitSpeaking || mergedPulse
                ? existing.isRemoteMuted && isRemoteMuted
                : existing.isRemoteMuted;
          } else {
            mergedMuted = existing.isRemoteMuted ?? isRemoteMuted;
          }
        }

        mergedById.set(identity.participantId, {
          participantId: identity.participantId,
          storageKey: mergedStorageKey,
          displayName: mergedDisplayName,
          isSelf: mergedSelf,
          isRemoteMuted: mergedMuted,
          explicitSpeaking: mergedExplicitSpeaking,
          hasExplicitSpeakingState: mergedExplicitState,
          hasVisibleSpeakerNode: mergedVisibleSpeaker,
          hasActivePulse: mergedPulse,
        });
      }
    }

    const candidates = Array.from(mergedById.values());
    const remotes = candidates.filter((c) => !c.isSelf);

    // Guard against Teams layouts that keep [data-tid="participant-speaker"] statically mounted on every tile.
    const speakerNodeIsStaticWrapper =
      remotes.length >= 2 &&
      remotes.every((c) => c.hasVisibleSpeakerNode && !c.explicitSpeaking);

    const nextSnapshots: ParticipantSnapshot[] = candidates.map((candidate) => {
      const isSpeaking = candidate.isSelf
        ? false
        : candidate.explicitSpeaking ||
          candidate.hasActivePulse ||
          (!speakerNodeIsStaticWrapper && candidate.hasVisibleSpeakerNode);

      return {
        participantId: candidate.participantId,
        storageKey: candidate.storageKey,
        displayName: candidate.displayName,
        isSpeaking,
        isRemoteMuted: candidate.isRemoteMuted,
        isSelf: candidate.isSelf,
        lastSeenAt: timestamp,
      };
    });

    if (this.speakingPulses.size > 0) {
      this.schedulePulseDecay();
    }

    if (!snapshotsEqual(this.lastSnapshots, nextSnapshots)) {
      this.lastSnapshots = nextSnapshots;
      this.callbacks?.onParticipantsChange(this.getParticipants());
    }
  }
}