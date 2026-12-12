import { formatPercent, t } from '../core/i18n';
import { CONTEXT_MENU_STYLES } from './styles';

export const MIN_VOLUME_PERCENT = 0;
export const MAX_VOLUME_PERCENT = 200;
export const DEFAULT_VOLUME_PERCENT = 100;
export const SNAP_STEP_PERCENT = 10;
export const SNAP_STEP_RADIUS = 1.25;
export const SNAP_DEFAULT_RADIUS = 3;
export const SNAP_MIN_PERCENT = DEFAULT_VOLUME_PERCENT - SNAP_DEFAULT_RADIUS;
export const SNAP_MAX_PERCENT = DEFAULT_VOLUME_PERCENT + SNAP_DEFAULT_RADIUS;

const EDGE_SNAP_RADIUS = 0.5;
const SLIDER_INPUT_STEP = '0.1';
const VIEWPORT_MARGIN_PX = 8;
const DEFAULT_MENU_WIDTH_PX = 268;
const DEFAULT_MENU_HEIGHT_PX = 236;
const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_VOLUME_ON: readonly string[] = [
  'M11 5L6 9H2v6h4l5 4V5z',
  'M15.54 8.46a5 5 0 0 1 0 7.07',
  'M19.07 4.93a10 10 0 0 1 0 14.14',
];

const ICON_VOLUME_OFF: readonly string[] = [
  'M11 5L6 9H2v6h4l5 4V5z',
  'M23 9l-6 6',
  'M17 9l6 6',
];

const ICON_RESET: readonly string[] = [
  'M3 12a9 9 0 1 0 3-6.7L3 8',
  'M3 3v5h5',
];

const ICON_RESET_ALL: readonly string[] = [
  'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8',
  'M3 3v5h5',
  'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16',
  'M16 16h5v5',
];

export type ContextMenuNotice =
  | 'none'
  | 'audio-suspended'
  | 'mixed-mode'
  | 'unmapped';

export interface ContextMenuParticipantState {
  readonly participantId: string;
  readonly displayName: string;
  readonly gain: number;
  readonly muted: boolean;
  readonly notice?: ContextMenuNotice;
}

export interface ContextMenuOpenOptions {
  readonly x: number;
  readonly y: number;
  readonly participant: ContextMenuParticipantState;
  readonly hasAnyCustomVolumes?: boolean;
}

export interface ContextMenuCallbacks {
  readonly onVolumeChange: (
    participantId: string,
    gain: number,
    muted: boolean,
  ) => void;
  readonly onResetParticipant: (participantId: string) => void;
  readonly onResetAll: () => void;
  readonly onClose?: () => void;
}

export interface MenuPosition {
  readonly left: number;
  readonly top: number;
}

interface InternalMenuState {
  participantId: string;
  displayName: string;
  gain: number;
  muted: boolean;
  notice: ContextMenuNotice;
  lastNonZeroPercent: number;
  hasAnyCustomVolumes: boolean;
}

export function gainToPercent(gain: number): number {
  if (!Number.isFinite(gain)) {
    return DEFAULT_VOLUME_PERCENT;
  }
  const scaled = Math.round(gain * 100);
  return Math.max(MIN_VOLUME_PERCENT, Math.min(MAX_VOLUME_PERCENT, scaled));
}

export function percentToGain(percent: number): number {
  if (!Number.isFinite(percent)) {
    return 1;
  }
  const clamped = Math.max(
    MIN_VOLUME_PERCENT,
    Math.min(MAX_VOLUME_PERCENT, Math.round(percent)),
  );
  return Math.round(clamped) / 100;
}

function getDetentRadius(mark: number): number {
  if (mark === DEFAULT_VOLUME_PERCENT) {
    return SNAP_DEFAULT_RADIUS;
  }
  if (mark === MIN_VOLUME_PERCENT || mark === MAX_VOLUME_PERCENT) {
    return EDGE_SNAP_RADIUS;
  }
  return SNAP_STEP_RADIUS;
}

export function snapVolumePercent(
  rawPercent: number,
  bypassSnap = false,
): number {
  if (!Number.isFinite(rawPercent)) {
    return DEFAULT_VOLUME_PERCENT;
  }
  const clamped = Math.max(
    MIN_VOLUME_PERCENT,
    Math.min(MAX_VOLUME_PERCENT, rawPercent),
  );
  if (bypassSnap) {
    return Math.round(clamped);
  }
  if (clamped <= MIN_VOLUME_PERCENT + EDGE_SNAP_RADIUS) {
    return MIN_VOLUME_PERCENT;
  }
  if (clamped >= MAX_VOLUME_PERCENT - EDGE_SNAP_RADIUS) {
    return MAX_VOLUME_PERCENT;
  }

  // Piecewise magnetic detents on every 10% mark (stronger at 100%)
  // while keeping all intermediate integers (e.g. 9, 11) continuously reachable.
  const lowMark =
    Math.floor(clamped / SNAP_STEP_PERCENT) * SNAP_STEP_PERCENT;
  const highMark = lowMark + SNAP_STEP_PERCENT;
  const lowEdge = lowMark + getDetentRadius(lowMark);
  const highEdge = highMark - getDetentRadius(highMark);

  if (clamped <= lowEdge) {
    return lowMark;
  }
  if (clamped >= highEdge) {
    return highMark;
  }

  const ratio = (clamped - lowEdge) / (highEdge - lowEdge);
  const innerSteps = SNAP_STEP_PERCENT - 1;
  const offset = Math.min(innerSteps - 1, Math.floor(ratio * innerSteps));
  return lowMark + 1 + offset;
}

export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN_PX,
): MenuPosition {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);

  const left = Math.max(margin, Math.min(Math.round(x), Math.round(maxLeft)));
  const top = Math.max(margin, Math.min(Math.round(y), Math.round(maxTop)));

  return { left, top };
}

export function shouldBypassForNativeMenu(
  event: Pick<MouseEvent, 'shiftKey'>,
): boolean {
  return event.shiftKey === true;
}

function createSvgIcon(paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }

  return svg;
}

function replaceChildrenWithNode(container: HTMLElement, child: Node): void {
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }
  container.appendChild(child);
}

export class CallMixerContextMenu {
  private readonly callbacks: ContextMenuCallbacks;

  private host: HTMLDivElement | null = null;
  private menuEl: HTMLDivElement | null = null;
  private nameEl: HTMLSpanElement | null = null;
  private subtitleEl: HTMLSpanElement | null = null;
  private badgeEl: HTMLSpanElement | null = null;
  private noticeEl: HTMLDivElement | null = null;
  private sliderEl: HTMLInputElement | null = null;
  private scaleMinEl: HTMLSpanElement | null = null;
  private scaleMidBtn: HTMLButtonElement | null = null;
  private scaleMaxEl: HTMLSpanElement | null = null;
  private muteBtn: HTMLButtonElement | null = null;
  private muteIconEl: HTMLSpanElement | null = null;
  private muteLabelEl: HTMLSpanElement | null = null;
  private resetBtn: HTMLButtonElement | null = null;
  private resetLabelEl: HTMLSpanElement | null = null;
  private resetAllBtn: HTMLButtonElement | null = null;
  private resetAllLabelEl: HTMLSpanElement | null = null;
  private footerEl: HTMLDivElement | null = null;

  private state: InternalMenuState | null = null;
  private openFlag = false;
  private altKeyPressed = false;

  constructor(callbacks: ContextMenuCallbacks) {
    this.callbacks = callbacks;
  }

  public isOpen(): boolean {
    return this.openFlag;
  }

  public getActiveParticipantId(): string | null {
    return this.openFlag && this.state ? this.state.participantId : null;
  }

  public open(options: ContextMenuOpenOptions): void {
    this.ensureMounted();
    if (!this.menuEl) {
      return;
    }

    const initialPercent = gainToPercent(options.participant.gain);
    const lastNonZero =
      initialPercent > 0 ? initialPercent : DEFAULT_VOLUME_PERCENT;

    this.state = {
      participantId: options.participant.participantId,
      displayName: options.participant.displayName,
      gain: percentToGain(initialPercent),
      muted: options.participant.muted,
      notice: options.participant.notice ?? 'none',
      lastNonZeroPercent: lastNonZero,
      hasAnyCustomVolumes: options.hasAnyCustomVolumes ?? false,
    };

    this.altKeyPressed = false;
    this.renderState();

    // Measure off-paint before clamping to prevent any visible jump
    this.menuEl.hidden = false;
    this.menuEl.style.visibility = 'hidden';
    this.menuEl.style.left = '0px';
    this.menuEl.style.top = '0px';

    const rect = this.menuEl.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : DEFAULT_MENU_WIDTH_PX;
    const height = rect.height > 0 ? rect.height : DEFAULT_MENU_HEIGHT_PX;

    const { left, top } = clampMenuPosition(
      options.x,
      options.y,
      width,
      height,
      window.innerWidth,
      window.innerHeight,
    );

    this.menuEl.style.left = `${left}px`;
    this.menuEl.style.top = `${top}px`;
    this.menuEl.style.visibility = 'visible';
    this.menuEl.dataset.open = 'true';

    if (!this.openFlag) {
      this.openFlag = true;
      this.attachGlobalListeners();
    }

    this.sliderEl?.focus({ preventScroll: true });
  }

  public updateParticipantState(
    patch: Partial<Omit<ContextMenuParticipantState, 'participantId'>> & {
      readonly hasAnyCustomVolumes?: boolean;
    },
  ): void {
    if (!this.openFlag || !this.state) {
      return;
    }

    if (patch.displayName !== undefined) {
      this.state.displayName = patch.displayName;
    }
    if (patch.gain !== undefined) {
      const pct = gainToPercent(patch.gain);
      this.state.gain = percentToGain(pct);
      if (pct > 0) {
        this.state.lastNonZeroPercent = pct;
      }
    }
    if (patch.muted !== undefined) {
      this.state.muted = patch.muted;
    }
    if (patch.notice !== undefined) {
      this.state.notice = patch.notice;
    }
    if (patch.hasAnyCustomVolumes !== undefined) {
      this.state.hasAnyCustomVolumes = patch.hasAnyCustomVolumes;
    }

    this.renderState();
  }

  public close(): void {
    if (!this.openFlag) {
      return;
    }

    this.openFlag = false;
    this.altKeyPressed = false;
    this.detachGlobalListeners();

    if (this.menuEl) {
      this.menuEl.dataset.open = 'false';
      this.menuEl.hidden = true;
    }

    this.callbacks.onClose?.();
  }

  public destroy(): void {
    this.close();
    if (this.host?.parentNode) {
      this.host.parentNode.removeChild(this.host);
    }
    this.host = null;
    this.menuEl = null;
    this.state = null;
  }

  private ensureMounted(): void {
    if (this.host && this.menuEl) {
      if (!this.host.isConnected) {
        const mountTarget = document.documentElement ?? document.body;
        mountTarget.appendChild(this.host);
      }
      return;
    }

    const host = document.createElement('div');
    host.setAttribute('data-callmixer-root', 'true');
    const shadow = host.attachShadow({ mode: 'open' });
    this.applyStyles(shadow);

    const menu = document.createElement('div');
    menu.className = 'cm-menu';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-modal', 'false');
    menu.hidden = true;

    menu.addEventListener('contextmenu', (event: MouseEvent) => {
      if (!shouldBypassForNativeMenu(event)) {
        event.preventDefault();
      }
    });

    // Header
    const header = document.createElement('div');
    header.className = 'cm-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'cm-title-wrap';

    const nameEl = document.createElement('span');
    nameEl.className = 'cm-name';

    const subtitleEl = document.createElement('span');
    subtitleEl.className = 'cm-subtitle';

    titleWrap.appendChild(nameEl);
    titleWrap.appendChild(subtitleEl);

    const badgeEl = document.createElement('span');
    badgeEl.className = 'cm-badge';
    badgeEl.setAttribute('aria-live', 'polite');

    header.appendChild(titleWrap);
    header.appendChild(badgeEl);

    // Optional notice banner
    const noticeEl = document.createElement('div');
    noticeEl.className = 'cm-notice';
    noticeEl.hidden = true;

    // Slider section
    const sliderSection = document.createElement('div');
    sliderSection.className = 'cm-slider-section';

    const sliderWrap = document.createElement('div');
    sliderWrap.className = 'cm-slider-wrap';

    const detent = document.createElement('div');
    detent.className = 'cm-detent';
    detent.setAttribute('aria-hidden', 'true');

    const slider = document.createElement('input');
    slider.className = 'cm-slider';
    slider.type = 'range';
    slider.min = String(MIN_VOLUME_PERCENT);
    slider.max = String(MAX_VOLUME_PERCENT);
    slider.step = SLIDER_INPUT_STEP;
    slider.value = String(DEFAULT_VOLUME_PERCENT);

    slider.addEventListener('input', this.handleSliderInput);
    slider.addEventListener('keydown', this.handleSliderKeyDown);
    slider.addEventListener('dblclick', this.handleResetSingle);

    sliderWrap.appendChild(detent);
    sliderWrap.appendChild(slider);

    const scale = document.createElement('div');
    scale.className = 'cm-scale';

    const scaleMin = document.createElement('span');
    const scaleMid = document.createElement('button');
    scaleMid.type = 'button';
    scaleMid.className = 'cm-scale-mid';
    scaleMid.addEventListener('click', this.handleResetSingle);
    const scaleMax = document.createElement('span');

    scale.appendChild(scaleMin);
    scale.appendChild(scaleMid);
    scale.appendChild(scaleMax);

    sliderSection.appendChild(sliderWrap);
    sliderSection.appendChild(scale);

    // Divider 1
    const divider1 = document.createElement('div');
    divider1.className = 'cm-divider';

    // Actions
    const actions = document.createElement('div');
    actions.className = 'cm-actions';

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'cm-btn';
    const muteIconEl = document.createElement('span');
    muteIconEl.className = 'cm-btn-icon';
    const muteLabelEl = document.createElement('span');
    muteBtn.appendChild(muteIconEl);
    muteBtn.appendChild(muteLabelEl);
    muteBtn.addEventListener('click', this.handleToggleMute);

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'cm-btn';
    const resetIconEl = document.createElement('span');
    resetIconEl.className = 'cm-btn-icon';
    resetIconEl.appendChild(createSvgIcon(ICON_RESET));
    const resetLabelEl = document.createElement('span');
    resetBtn.appendChild(resetIconEl);
    resetBtn.appendChild(resetLabelEl);
    resetBtn.addEventListener('click', this.handleResetSingle);

    const divider2 = document.createElement('div');
    divider2.className = 'cm-divider';

    const resetAllBtn = document.createElement('button');
    resetAllBtn.type = 'button';
    resetAllBtn.className = 'cm-btn cm-btn-danger';
    const resetAllIconEl = document.createElement('span');
    resetAllIconEl.className = 'cm-btn-icon';
    resetAllIconEl.appendChild(createSvgIcon(ICON_RESET_ALL));
    const resetAllLabelEl = document.createElement('span');
    resetAllBtn.appendChild(resetAllIconEl);
    resetAllBtn.appendChild(resetAllLabelEl);
    resetAllBtn.addEventListener('click', this.handleResetAll);

    actions.appendChild(muteBtn);
    actions.appendChild(resetBtn);
    actions.appendChild(divider2);
    actions.appendChild(resetAllBtn);

    // Footer hint
    const footerEl = document.createElement('div');
    footerEl.className = 'cm-footer';

    menu.appendChild(header);
    menu.appendChild(noticeEl);
    menu.appendChild(sliderSection);
    menu.appendChild(divider1);
    menu.appendChild(actions);
    menu.appendChild(footerEl);

    shadow.appendChild(menu);

    const mountTarget = document.documentElement ?? document.body;
    mountTarget.appendChild(host);

    this.host = host;
    this.menuEl = menu;
    this.nameEl = nameEl;
    this.subtitleEl = subtitleEl;
    this.badgeEl = badgeEl;
    this.noticeEl = noticeEl;
    this.sliderEl = slider;
    this.scaleMinEl = scaleMin;
    this.scaleMidBtn = scaleMid;
    this.scaleMaxEl = scaleMax;
    this.muteBtn = muteBtn;
    this.muteIconEl = muteIconEl;
    this.muteLabelEl = muteLabelEl;
    this.resetBtn = resetBtn;
    this.resetLabelEl = resetLabelEl;
    this.resetAllBtn = resetAllBtn;
    this.resetAllLabelEl = resetAllLabelEl;
    this.footerEl = footerEl;
  }

  private applyStyles(shadow: ShadowRoot): void {
    if (
      'adoptedStyleSheets' in shadow &&
      typeof CSSStyleSheet !== 'undefined'
    ) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CONTEXT_MENU_STYLES);
        shadow.adoptedStyleSheets = [sheet];
        return;
      } catch {
        // Fall back to <style> textContent if constructable stylesheets fail
      }
    }
    const style = document.createElement('style');
    style.textContent = CONTEXT_MENU_STYLES;
    shadow.appendChild(style);
  }

  private renderState(): void {
    if (
      !this.state ||
      !this.menuEl ||
      !this.nameEl ||
      !this.subtitleEl ||
      !this.badgeEl ||
      !this.noticeEl ||
      !this.sliderEl ||
      !this.scaleMinEl ||
      !this.scaleMidBtn ||
      !this.scaleMaxEl ||
      !this.muteBtn ||
      !this.muteIconEl ||
      !this.muteLabelEl ||
      !this.resetBtn ||
      !this.resetLabelEl ||
      !this.resetAllBtn ||
      !this.resetAllLabelEl ||
      !this.footerEl
    ) {
      return;
    }

    const { displayName, gain, muted, notice, hasAnyCustomVolumes } =
      this.state;
    const effectivePercent = muted ? 0 : gainToPercent(gain);

    this.menuEl.setAttribute('aria-label', t('menuAriaLabel'));
    this.nameEl.textContent = displayName;
    this.nameEl.title = displayName;
    this.subtitleEl.textContent = t('volumeLabel');

    // Badge text and visual state
    if (muted) {
      this.badgeEl.textContent = t('mutedBadge');
      this.badgeEl.dataset.state = 'muted';
    } else {
      this.badgeEl.textContent = formatPercent(effectivePercent);
      this.badgeEl.dataset.state =
        effectivePercent > DEFAULT_VOLUME_PERCENT ? 'boost' : 'normal';
    }

    // Notice banner
    const noticeText = this.resolveNoticeText(notice);
    if (noticeText) {
      this.noticeEl.textContent = noticeText;
      this.noticeEl.hidden = false;
    } else {
      this.noticeEl.textContent = '';
      this.noticeEl.hidden = true;
    }

    // Slider
    this.sliderEl.setAttribute('aria-label', t('sliderAriaLabel'));
    this.sliderEl.value = String(effectivePercent);
    const fillPct = (effectivePercent / MAX_VOLUME_PERCENT) * 100;
    this.sliderEl.style.setProperty('--cm-slider-pct', `${fillPct}%`);
    const accent = muted
      ? '#f23f43'
      : effectivePercent > DEFAULT_VOLUME_PERCENT
        ? '#f0b232'
        : '#5865f2';
    this.sliderEl.style.setProperty('--cm-accent', accent);

    // Scale labels
    this.scaleMinEl.textContent = formatPercent(MIN_VOLUME_PERCENT);
    this.scaleMidBtn.textContent = formatPercent(DEFAULT_VOLUME_PERCENT);
    this.scaleMaxEl.textContent = formatPercent(MAX_VOLUME_PERCENT);

    // Mute / Unmute button
    replaceChildrenWithNode(
      this.muteIconEl,
      createSvgIcon(muted ? ICON_VOLUME_ON : ICON_VOLUME_OFF),
    );
    this.muteLabelEl.textContent = muted ? t('unmuteAction') : t('muteAction');

    // Reset button
    const isDefault = !muted && gainToPercent(gain) === DEFAULT_VOLUME_PERCENT;
    this.resetLabelEl.textContent = t('resetAction');
    this.resetBtn.disabled = isDefault;

    // Reset All button
    this.resetAllLabelEl.textContent = t('resetAllAction');
    this.resetAllBtn.disabled = !hasAnyCustomVolumes && isDefault;

    // Footer hint
    this.footerEl.textContent = t('nativeMenuHint');
  }

  private resolveNoticeText(notice: ContextMenuNotice): string | null {
    switch (notice) {
      case 'audio-suspended':
        return t('audioSuspendedNotice');
      case 'mixed-mode':
        return t('mixedModeNotice');
      case 'unmapped':
        return t('unmappedNotice');
      case 'none':
        return null;
    }
  }

  private applySliderPercent(nextPercent: number): void {
    if (!this.state || !this.sliderEl) {
      return;
    }

    const clampedPercent = Math.max(
      MIN_VOLUME_PERCENT,
      Math.min(MAX_VOLUME_PERCENT, Math.round(nextPercent)),
    );
    const nextMuted = clampedPercent === 0;
    const nextGain = nextMuted
      ? percentToGain(this.state.lastNonZeroPercent)
      : percentToGain(clampedPercent);

    if (this.state.muted === nextMuted && this.state.gain === nextGain) {
      // Keep the range thumb visually pinned on the active magnetic detent
      this.sliderEl.value = String(clampedPercent);
      return;
    }

    this.state.muted = nextMuted;
    if (!nextMuted) {
      this.state.lastNonZeroPercent = clampedPercent;
    }
    this.state.gain = nextGain;

    this.state.hasAnyCustomVolumes =
      this.state.hasAnyCustomVolumes ||
      this.state.muted ||
      clampedPercent !== DEFAULT_VOLUME_PERCENT;

    this.renderState();
    this.callbacks.onVolumeChange(
      this.state.participantId,
      this.state.gain,
      this.state.muted,
    );
  }

  private readonly handleSliderInput = (): void => {
    if (!this.state || !this.sliderEl) {
      return;
    }

    const rawPercent = Number(this.sliderEl.value);
    const snappedPercent = snapVolumePercent(rawPercent, this.altKeyPressed);
    this.applySliderPercent(snappedPercent);
  };

  private readonly handleSliderKeyDown = (event: KeyboardEvent): void => {
    if (
      !this.state ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }

    const currentPercent = this.state.muted ? 0 : gainToPercent(this.state.gain);
    let nextPercent: number | null = null;

    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        nextPercent = currentPercent - 1;
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        nextPercent = currentPercent + 1;
        break;
      case 'PageDown':
        nextPercent = currentPercent - SNAP_STEP_PERCENT;
        break;
      case 'PageUp':
        nextPercent = currentPercent + SNAP_STEP_PERCENT;
        break;
      case 'Home':
        nextPercent = MIN_VOLUME_PERCENT;
        break;
      case 'End':
        nextPercent = MAX_VOLUME_PERCENT;
        break;
      default:
        return;
    }

    event.preventDefault();
    this.applySliderPercent(nextPercent);
  };

  private readonly handleToggleMute = (): void => {
    if (!this.state) {
      return;
    }

    if (this.state.muted) {
      const restoredPercent =
        this.state.lastNonZeroPercent > 0
          ? this.state.lastNonZeroPercent
          : DEFAULT_VOLUME_PERCENT;
      this.state.muted = false;
      this.state.gain = percentToGain(restoredPercent);
    } else {
      const currentPercent = gainToPercent(this.state.gain);
      if (currentPercent > 0) {
        this.state.lastNonZeroPercent = currentPercent;
      }
      this.state.muted = true;
    }

    this.state.hasAnyCustomVolumes =
      this.state.hasAnyCustomVolumes ||
      this.state.muted ||
      gainToPercent(this.state.gain) !== DEFAULT_VOLUME_PERCENT;

    this.renderState();
    this.callbacks.onVolumeChange(
      this.state.participantId,
      this.state.gain,
      this.state.muted,
    );
  };

  private readonly handleResetSingle = (): void => {
    if (!this.state) {
      return;
    }

    this.state.muted = false;
    this.state.gain = 1;
    this.state.lastNonZeroPercent = DEFAULT_VOLUME_PERCENT;

    this.renderState();
    this.callbacks.onResetParticipant(this.state.participantId);
  };

  private readonly handleResetAll = (): void => {
    if (!this.state) {
      return;
    }

    this.state.muted = false;
    this.state.gain = 1;
    this.state.lastNonZeroPercent = DEFAULT_VOLUME_PERCENT;
    this.state.hasAnyCustomVolumes = false;

    this.renderState();
    this.callbacks.onResetAll();
  };

  private readonly handleGlobalPointerDown = (event: PointerEvent): void => {
    if (!this.host) {
      return;
    }
    const path = event.composedPath();
    if (!path.includes(this.host)) {
      this.close();
    }
  };

  private readonly handleGlobalKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Alt') {
      this.altKeyPressed = true;
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    }
  };

  private readonly handleGlobalKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Alt') {
      this.altKeyPressed = false;
    }
  };

  private readonly handleGlobalScroll = (event: Event): void => {
    if (this.host && event.composedPath().includes(this.host)) {
      return;
    }
    this.close();
  };

  private readonly handleGlobalDismiss = (): void => {
    this.close();
  };

  private attachGlobalListeners(): void {
    window.addEventListener('pointerdown', this.handleGlobalPointerDown, {
      capture: true,
    });
    window.addEventListener('keydown', this.handleGlobalKeyDown, {
      capture: true,
    });
    window.addEventListener('keyup', this.handleGlobalKeyUp, {
      capture: true,
    });
    window.addEventListener('scroll', this.handleGlobalScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', this.handleGlobalDismiss, {
      passive: true,
    });
    window.addEventListener('blur', this.handleGlobalDismiss);
  }

  private detachGlobalListeners(): void {
    window.removeEventListener('pointerdown', this.handleGlobalPointerDown, {
      capture: true,
    });
    window.removeEventListener('keydown', this.handleGlobalKeyDown, {
      capture: true,
    });
    window.removeEventListener('keyup', this.handleGlobalKeyUp, {
      capture: true,
    });
    window.removeEventListener('scroll', this.handleGlobalScroll, {
      capture: true,
    });
    window.removeEventListener('resize', this.handleGlobalDismiss);
    window.removeEventListener('blur', this.handleGlobalDismiss);
  }
}