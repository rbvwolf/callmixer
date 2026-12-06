export const CONTEXT_MENU_STYLES = `
:host {
  all: initial;
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  overflow: visible;
  z-index: 2147483647;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}

[hidden] {
  display: none !important;
}

.cm-menu {
  position: fixed;
  width: 268px;
  box-sizing: border-box;
  padding: 12px;
  border-radius: 10px;
  background: #1e1f22;
  color: #f2f3f5;
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.54), 0 2px 6px rgba(0, 0, 0, 0.36);
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  opacity: 0;
  transform: scale(0.97) translateY(-2px);
  transition: opacity 110ms ease-out, transform 110ms ease-out;
}

.cm-menu[data-open="true"] {
  opacity: 1;
  transform: scale(1) translateY(0);
}

.cm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}

.cm-title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cm-name {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  color: #f2f3f5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cm-subtitle {
  font-size: 11px;
  font-weight: 500;
  color: #949ba4;
  line-height: 1.2;
}

.cm-badge {
  flex-shrink: 0;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.01em;
  font-variant-numeric: tabular-nums;
  background: rgba(88, 101, 242, 0.18);
  color: #c9cdfb;
}

.cm-badge[data-state="boost"] {
  background: rgba(240, 178, 50, 0.2);
  color: #f7c96b;
}

.cm-badge[data-state="muted"] {
  background: rgba(242, 63, 67, 0.2);
  color: #ff8a8d;
}

.cm-notice {
  margin-bottom: 10px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(240, 178, 50, 0.12);
  border: 1px solid rgba(240, 178, 50, 0.25);
  color: #f5d08a;
  font-size: 11px;
  line-height: 1.35;
}

.cm-slider-section {
  padding: 6px 2px 10px;
}

.cm-slider-wrap {
  position: relative;
  display: flex;
  align-items: center;
  height: 22px;
}

.cm-detent {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 2px;
  height: 12px;
  transform: translate(-50%, -50%);
  border-radius: 1px;
  background: rgba(255, 255, 255, 0.28);
  pointer-events: none;
}

.cm-slider {
  --cm-slider-pct: 50%;
  --cm-accent: #5865f2;
  position: relative;
  z-index: 1;
  width: 100%;
  margin: 0;
  height: 6px;
  border-radius: 999px;
  appearance: none;
  -webkit-appearance: none;
  background: linear-gradient(
    to right,
    var(--cm-accent) 0%,
    var(--cm-accent) var(--cm-slider-pct),
    #4e5058 var(--cm-slider-pct),
    #4e5058 100%
  );
  outline: none;
  cursor: pointer;
}

.cm-slider:focus-visible {
  box-shadow: 0 0 0 2px rgba(88, 101, 242, 0.6);
}

.cm-slider::-webkit-slider-runnable-track {
  height: 6px;
  border-radius: 999px;
  background: transparent;
}

.cm-slider::-webkit-slider-thumb {
  appearance: none;
  -webkit-appearance: none;
  width: 14px;
  height: 14px;
  margin-top: -4px;
  border-radius: 50%;
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.25);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  transition: transform 90ms ease;
}

.cm-slider::-webkit-slider-thumb:hover {
  transform: scale(1.12);
}

.cm-slider::-moz-range-track {
  height: 6px;
  border-radius: 999px;
  background: transparent;
}

.cm-slider::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.25);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  transition: transform 90ms ease;
}

.cm-slider::-moz-range-thumb:hover {
  transform: scale(1.12);
}

.cm-scale {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 6px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #80848e;
}

.cm-scale-mid {
  all: unset;
  cursor: pointer;
  color: #b5bac1;
  padding: 1px 4px;
  border-radius: 4px;
}

.cm-scale-mid:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #f2f3f5;
}

.cm-divider {
  height: 1px;
  margin: 6px 0;
  background: rgba(255, 255, 255, 0.07);
}

.cm-actions {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cm-btn {
  all: unset;
  box-sizing: border-box;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: #dbdee1;
  cursor: pointer;
  transition: background-color 90ms ease, color 90ms ease;
}

.cm-btn:hover:not(:disabled) {
  background: #35373c;
  color: #ffffff;
}

.cm-btn:focus-visible {
  outline: 2px solid #5865f2;
  outline-offset: -1px;
}

.cm-btn:disabled {
  opacity: 0.42;
  cursor: default;
}

.cm-btn-danger:hover:not(:disabled) {
  background: rgba(242, 63, 67, 0.16);
  color: #ff8a8d;
}

.cm-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}

.cm-footer {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
  font-size: 10.5px;
  color: #80848e;
  text-align: center;
}

@media (prefers-reduced-motion: reduce) {
  .cm-menu,
  .cm-btn,
  .cm-slider::-webkit-slider-thumb,
  .cm-slider::-moz-range-thumb {
    transition: none;
  }
}
`;