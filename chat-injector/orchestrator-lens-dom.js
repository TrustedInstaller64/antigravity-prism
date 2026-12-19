/**
 * Antigravity Prism — Orchestrator Lens Main Chat-Stream DOM Renderer
 *
 * Pure, standalone frontend module (0 private settings, 0 hardcoded host paths).
 * Connects to the local `orchestrator-lens` Sidecar bridge (`http://127.0.0.1:18798`)
 * and renders:
 *   1. Collapsed `Worked for ...` dual-model relay pills + expandable Plan drawer
 *   2. Expanded `exit_plan_mode` / `enter_plan_mode` handoff divider banners & soft role guides
 *   3. Author role pills above visible assistant responses (`planner-response-text`)
 *   4. Per-turn single/dual-model (+ separate subagent/fork) token footer at the bottom of every turn
 *   5. `window.__AGY_PRISM_BUS__` (`prism.dom.v1`) extension bus for future plugins
 *
 * Lifecycle guarantee:
 *   When `orchestrator-lens` is disabled in Antigravity Customizations (Sidecar offline),
 *   all injected DOM nodes are removed automatically.
 */
(function initAntigravityPrismLensDom(ctx) {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const BRIDGE_BASE =
    (typeof window.__AGY_PRISM_LENS_URL__ === "string" && window.__AGY_PRISM_LENS_URL__.trim()) ||
    "http://127.0.0.1:18798";
  const STYLE_ID = "ag-prism-lens-style";
  const TOOLTIP_ID = "ag-prism-lens-tooltip";
  const POLL_ACTIVE_MS = 2200;
  const POLL_OFFLINE_MS = 6500;
  const FETCH_TIMEOUT_MS = 9000;
  const OFFLINE_FAILURE_THRESHOLD = 3;
  const BUS_VERSION = "prism.dom.v1";
  const MAX_CACHED_SESSIONS = 16;
  const STEP_GUIDE_CLASSES = [
    "ag-prism-step-guide-plan",
    "ag-prism-step-guide-exec",
    "ag-prism-step-guide-relay",
    "ag-prism-step-guide-neutral",
  ];
  const STEP_GUIDE_SELECTOR = STEP_GUIDE_CLASSES.map((c) => `.${c}`).join(", ");
  const VIEW_SELECTOR =
    '[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="subagent-tab-conversation"][data-cascade-id]';
  const ANY_VIEW_SELECTOR = `${VIEW_SELECTOR}, [data-testid="conversation-view"]`;

  const STYLE_CSS = `
/* === Antigravity Prism · Orchestrator Lens (Light & Dark Adaptive Optical Glass) === */
.ag-prism-work-row {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 2px 0 4px 8px;
  vertical-align: middle;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
}

.ag-prism-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 560;
  line-height: 1.45;
  letter-spacing: 0.01em;
  border: 1px solid rgba(15, 23, 42, 0.14);
  background: rgba(15, 23, 42, 0.045);
  color: rgba(15, 23, 42, 0.78);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  transition: filter 140ms ease, transform 140ms ease, background-color 140ms ease;
  user-select: none;
}

.ag-prism-pill.plan {
  background: rgba(14, 116, 204, 0.10);
  border-color: rgba(14, 116, 204, 0.28);
  color: #0b5ea8;
}

.ag-prism-pill.exec {
  background: rgba(217, 119, 6, 0.10);
  border-color: rgba(217, 119, 6, 0.28);
  color: #9a4e04;
}

.ag-prism-pill.sub {
  background: rgba(13, 148, 136, 0.10);
  border-color: rgba(13, 148, 136, 0.26);
  color: #0f766e;
}

.ag-prism-pill.relay {
  padding: 2px 8px;
  gap: 6px;
  background: linear-gradient(90deg, rgba(14, 116, 204, 0.09) 0%, rgba(217, 119, 6, 0.09) 100%);
  border-color: rgba(14, 116, 204, 0.22);
  color: rgba(15, 23, 42, 0.84);
}

.ag-prism-seg-plan { color: #0b5ea8; font-weight: 600; }
.ag-prism-seg-exec { color: #9a4e04; font-weight: 600; }
.ag-prism-seg-arrow { opacity: 0.45; font-size: 10px; }

.ag-prism-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ag-prism-dot.plan { background: #0ea5e9; box-shadow: 0 0 6px rgba(14, 165, 233, 0.55); }
.ag-prism-dot.exec { background: #f59e0b; box-shadow: 0 0 6px rgba(245, 158, 11, 0.55); }
.ag-prism-dot.sub { background: #14b8a6; }
.ag-prism-dot.neutral { background: #64748b; }

.ag-prism-plan-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 540;
  border: 1px dashed rgba(14, 116, 204, 0.34);
  background: rgba(14, 116, 204, 0.05);
  color: #0b5ea8;
  cursor: pointer;
  line-height: 1.45;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.ag-prism-plan-btn:hover { background: rgba(14, 116, 204, 0.12); border-style: solid; }
.ag-prism-plan-btn.exec-back {
  border-color: rgba(217, 119, 6, 0.36);
  background: rgba(217, 119, 6, 0.06);
  color: #9a4e04;
}
.ag-prism-plan-btn.exec-back:hover { background: rgba(217, 119, 6, 0.14); }

.ag-prism-handoff-drawer {
  margin: 6px 0 10px;
  border-radius: 12px;
  border: 1px solid rgba(14, 116, 204, 0.22);
  background: rgba(255, 255, 255, 0.72);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  overflow: hidden;
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.06);
}
.ag-prism-handoff-drawer.exec-back {
  border-color: rgba(217, 119, 6, 0.24);
}
.ag-prism-handoff-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  font-size: 11.5px;
  font-weight: 600;
  background: rgba(14, 116, 204, 0.06);
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  color: #0b5ea8;
}
.ag-prism-handoff-drawer.exec-back .ag-prism-handoff-drawer-head {
  background: rgba(217, 119, 6, 0.07);
  color: #9a4e04;
}
.ag-prism-handoff-close {
  border: none;
  background: transparent;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
  font-size: 12px;
  padding: 1px 6px;
  border-radius: 6px;
}
.ag-prism-handoff-close:hover { opacity: 1; background: rgba(127, 127, 127, 0.14); }
.ag-prism-handoff-pre {
  margin: 0;
  padding: 10px 13px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  font-size: 11.5px;
  line-height: 1.58;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
  color: inherit;
}

.ag-prism-handoff-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 8px 0;
  font-size: 11px;
  font-weight: 560;
  color: #0b5ea8;
  cursor: pointer;
  user-select: none;
}
.ag-prism-handoff-divider.exec-back { color: #9a4e04; }
.ag-prism-handoff-divider::before,
.ag-prism-handoff-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(14, 116, 204, 0.34), transparent);
}
.ag-prism-handoff-divider.exec-back::before,
.ag-prism-handoff-divider.exec-back::after {
  background: linear-gradient(90deg, transparent, rgba(217, 119, 6, 0.36), transparent);
}

.ag-prism-step-guide-plan {
  border-left: 2px solid rgba(14, 116, 204, 0.44) !important;
  padding-left: 7px !important;
  border-radius: 2px;
}
.ag-prism-step-guide-exec {
  border-left: 2px solid rgba(217, 119, 6, 0.46) !important;
  padding-left: 7px !important;
  border-radius: 2px;
}
.ag-prism-step-guide-relay {
  border-left: 2px solid transparent !important;
  border-image: linear-gradient(180deg, rgba(14, 116, 204, 0.52), rgba(217, 119, 6, 0.54)) 1 !important;
  padding-left: 7px !important;
}
.ag-prism-step-guide-neutral {
  border-left: 2px solid rgba(100, 116, 139, 0.36) !important;
  padding-left: 7px !important;
  border-radius: 2px;
}

.ag-prism-step-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  align-self: flex-start;
  height: 17px;
  padding: 0 5.5px;
  margin: 5px 6px 0 0;
  border-radius: 999px;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.01em;
  border: 1px solid rgba(15, 23, 42, 0.12);
  background: rgba(15, 23, 42, 0.045);
  color: rgba(15, 23, 42, 0.7);
  user-select: none;
  white-space: nowrap;
}
.ag-prism-step-tag.plan {
  background: rgba(14, 116, 204, 0.09);
  border-color: rgba(14, 116, 204, 0.25);
  color: #0b5ea8;
}
.ag-prism-step-tag.exec {
  background: rgba(217, 119, 6, 0.09);
  border-color: rgba(217, 119, 6, 0.26);
  color: #9a4e04;
}

.ag-prism-subgrp-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  margin-left: 6px;
  padding: 1px 6.5px;
  border-radius: 999px;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 10px;
  font-weight: 560;
  line-height: 1.35;
  border: 1px solid rgba(15, 23, 42, 0.12);
  background: rgba(15, 23, 42, 0.04);
  color: rgba(15, 23, 42, 0.72);
  user-select: none;
  white-space: nowrap;
}
.ag-prism-subgrp-pill.plan {
  background: rgba(14, 116, 204, 0.09);
  border-color: rgba(14, 116, 204, 0.24);
  color: #0b5ea8;
}
.ag-prism-subgrp-pill.exec {
  background: rgba(217, 119, 6, 0.09);
  border-color: rgba(217, 119, 6, 0.25);
  color: #9a4e04;
}
.ag-prism-subgrp-pill.relay {
  background: linear-gradient(90deg, rgba(14, 116, 204, 0.08) 0%, rgba(217, 119, 6, 0.09) 100%);
  border-color: rgba(100, 116, 139, 0.26);
}

.ag-prism-resp-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 0 6px;
}

.ag-prism-turn-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
  padding-top: 6px;
  border-top: 1px solid rgba(15, 23, 42, 0.07);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11.5px;
  color: rgba(15, 23, 42, 0.58);
}

.ag-prism-foot-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid transparent;
  cursor: default;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.ag-prism-foot-chip:hover {
  background: rgba(15, 23, 42, 0.05);
  border-color: rgba(15, 23, 42, 0.12);
}
.ag-prism-foot-chip.plan { color: #0b5ea8; }
.ag-prism-foot-chip.exec { color: #9a4e04; }
.ag-prism-foot-chip.sub { color: #0f766e; }
.ag-prism-foot-sep { opacity: 0.36; user-select: none; }
.ag-prism-foot-num {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  font-weight: 560;
}
.ag-prism-footer-extra {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

#${TOOLTIP_ID} {
  position: fixed;
  z-index: 2147483646;
  max-width: 310px;
  padding: 10px 12px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.94);
  color: #14202b;
  border: 1px solid rgba(15, 23, 42, 0.14);
  backdrop-filter: blur(22px) saturate(180%);
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11.5px;
  line-height: 1.5;
  pointer-events: none;
  opacity: 0;
  transition: opacity 120ms ease;
}
#${TOOLTIP_ID}[data-open="1"] { opacity: 1; }
#${TOOLTIP_ID} .ag-pt-title { font-weight: 650; margin-bottom: 5px; font-size: 12px; }
#${TOOLTIP_ID} .ag-pt-row {
  display: flex;
  justify-content: space-between;
  gap: 14px;
  color: rgba(20, 32, 43, 0.78);
}
#${TOOLTIP_ID} .ag-pt-row strong {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  font-weight: 600;
  color: #14202b;
}

/* === Dark Mode Optical Calibration === */
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-pill {
  border-color: rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: rgba(241, 245, 249, 0.84);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-pill.plan {
  background: rgba(56, 189, 248, 0.16);
  border-color: rgba(56, 189, 248, 0.36);
  color: #93dcff;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-pill.exec {
  background: rgba(251, 191, 36, 0.15);
  border-color: rgba(251, 191, 36, 0.35);
  color: #fcd34d;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-pill.sub {
  background: rgba(45, 212, 191, 0.14);
  border-color: rgba(45, 212, 191, 0.32);
  color: #7cece0;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-pill.relay {
  background: linear-gradient(90deg, rgba(56, 189, 248, 0.14) 0%, rgba(251, 191, 36, 0.14) 100%);
  border-color: rgba(148, 163, 184, 0.28);
  color: rgba(241, 245, 249, 0.9);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-step-tag.plan,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-subgrp-pill.plan {
  background: rgba(56, 189, 248, 0.15);
  border-color: rgba(56, 189, 248, 0.34);
  color: #93dcff;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-step-tag.exec,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-subgrp-pill.exec {
  background: rgba(251, 191, 36, 0.14);
  border-color: rgba(251, 191, 36, 0.34);
  color: #fcd34d;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-subgrp-pill.relay {
  background: linear-gradient(90deg, rgba(56, 189, 248, 0.13) 0%, rgba(251, 191, 36, 0.13) 100%);
  border-color: rgba(148, 163, 184, 0.28);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-step-guide-plan {
  border-left-color: rgba(56, 189, 248, 0.52) !important;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-step-guide-exec {
  border-left-color: rgba(251, 191, 36, 0.52) !important;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-step-guide-neutral {
  border-left-color: rgba(148, 163, 184, 0.44) !important;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-dot.neutral {
  background: #94a3b8;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-seg-plan,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-foot-chip.plan,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-handoff-divider {
  color: #93dcff;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-seg-exec,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-foot-chip.exec,
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-handoff-divider.exec-back {
  color: #fcd34d;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-foot-chip.sub {
  color: #7cece0;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-plan-btn {
  border-color: rgba(56, 189, 248, 0.38);
  background: rgba(56, 189, 248, 0.10);
  color: #93dcff;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-plan-btn.exec-back {
  border-color: rgba(251, 191, 36, 0.38);
  background: rgba(251, 191, 36, 0.10);
  color: #fcd34d;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-handoff-drawer {
  background: rgba(22, 28, 38, 0.86);
  border-color: rgba(56, 189, 248, 0.28);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.36);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-handoff-drawer-head {
  background: rgba(56, 189, 248, 0.10);
  border-bottom-color: rgba(255, 255, 255, 0.08);
  color: #93dcff;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-handoff-drawer.exec-back .ag-prism-handoff-drawer-head {
  background: rgba(251, 191, 36, 0.10);
  color: #fcd34d;
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-turn-footer {
  border-top-color: rgba(255, 255, 255, 0.08);
  color: rgba(241, 245, 249, 0.62);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) .ag-prism-foot-chip:hover {
  background: rgba(255, 255, 255, 0.07);
  border-color: rgba(255, 255, 255, 0.14);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) #${TOOLTIP_ID} {
  background: rgba(22, 28, 38, 0.95);
  color: #eef3f8;
  border-color: rgba(255, 255, 255, 0.14);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.48);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) #${TOOLTIP_ID} .ag-pt-row {
  color: rgba(238, 243, 248, 0.72);
}
:is(html[data-ag-theme-mode="dark"] body, body.dark, body.theme-dark) #${TOOLTIP_ID} .ag-pt-row strong {
  color: #eef3f8;
}
`.trim();

  const state = {
    disposed: false,
    online: false,
    consecutiveFailures: 0,
    cid: "",
    focusedCid: "",
    activeCids: [],
    observedViewsSig: "",
    providerSource: "",
    settings: {
      processBadgesEnabled: true,
      singleModeBadgesEnabled: true,
      turnFooterEnabled: true,
      handoffPlanExpandable: true,
      showSubagentTokens: true,
    },
    attribution: null,
    sessions: new Map(), // cid -> { attribution, providerSource, fetchedAt }
    openHandoffIds: new Set(), // `${cid}::${handoffId}`
    inFlight: false,
    pollTimer: null,
    renderTimer: null,
    scrollTimer: null,
    clickTimers: new Set(),
    observer: null,
    listeners: new Map(), // event -> Set<fn>
    footerWidgets: new Map(), // id -> fn({ cid, viewType, viewEl, turn, responseEl, slotEl })
  };

  function emit(eventName, detail) {
    const set = state.listeners.get(eventName);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(detail);
      } catch {}
    }
  }

  function ensureStyle() {
    let el = document.getElementById(STYLE_ID);
    if (!el) {
      el = document.createElement("style");
      el.id = STYLE_ID;
      el.setAttribute("data-ag-prism-ui", "1");
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== STYLE_CSS) el.textContent = STYLE_CSS;
  }

  function ensureTooltip() {
    let tip = document.getElementById(TOOLTIP_ID);
    if (!tip) {
      tip = document.createElement("div");
      tip.id = TOOLTIP_ID;
      tip.setAttribute("data-ag-prism-ui", "1");
      tip.setAttribute("role", "tooltip");
      document.body.appendChild(tip);
    }
    return tip;
  }

  function hideTooltip() {
    const tip = document.getElementById(TOOLTIP_ID);
    if (tip) tip.setAttribute("data-open", "0");
  }

  function showTooltip(anchorEl, title, rows) {
    const tip = ensureTooltip();
    tip.textContent = "";
    const head = document.createElement("div");
    head.className = "ag-pt-title";
    head.textContent = title;
    tip.appendChild(head);
    for (const [k, v] of rows) {
      const row = document.createElement("div");
      row.className = "ag-pt-row";
      const kSpan = document.createElement("span");
      kSpan.textContent = k;
      const vStrong = document.createElement("strong");
      vStrong.textContent = v;
      row.appendChild(kSpan);
      row.appendChild(vStrong);
      tip.appendChild(row);
    }
    const rect = anchorEl.getBoundingClientRect();
    tip.setAttribute("data-open", "1");
    const tipRect = tip.getBoundingClientRect();
    let left = Math.min(window.innerWidth - tipRect.width - 12, Math.max(12, rect.left));
    let top = rect.top - tipRect.height - 8;
    if (top < 12) top = rect.bottom + 8;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function bindTokenHover(el, title, bucket, extraRows = []) {
    if (!el || !bucket) return;
    el.addEventListener("mouseenter", () => {
      const hitPct = `${Math.round((Number(bucket.cacheHitRate) || 0) * 100)}%`;
      const rows = [
        ["总计 Total", fmtTokFull(bucket.total)],
        ["新增输入", fmtTokFull(bucket.inTok)],
        ["缓存读取", `${fmtTokFull(bucket.cacheRead)} (${hitPct})`],
        [
          "输出 (含思考)",
          bucket.thinkTok > 0
            ? `${fmtTokFull(bucket.outTok)} (思考 ${fmtTok(bucket.thinkTok)})`
            : fmtTokFull(bucket.outTok),
        ],
      ];
      if (bucket.costUsd >= 0.0005) {
        rows.push(["参考估价", `$${Number(bucket.costUsd).toFixed(4)}`]);
      }
      for (const r of extraRows) rows.push(r);
      showTooltip(el, title, rows);
    });
    el.addEventListener("mouseleave", hideTooltip);
  }

  function fmtTok(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(Math.round(v));
  }

  function fmtTokFull(n) {
    return `${fmtTok(n)} (${Math.round(Number(n) || 0).toLocaleString()})`;
  }

  function fmtDuration(ms) {
    const s = Math.round((Number(ms) || 0) / 1000);
    if (s <= 0) return "";
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  }

  function normText(str, maxLen = 48) {
    return String(str || "")
      .replace(/^您说\s*/, "")
      .replace(/[`*_#>\[\]()~]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
  }

  function resolveFallbackSingleUrlCid() {
    try {
      const loc = String(window.location?.pathname || window.location?.href || "");
      const m = loc.match(/\/c\/([^/?#]+)/);
      if (!m || !m[1]) return "";
      const decoded = decodeURIComponent(m[1]).trim();
      // Ignore multi-pane composite URLs like `/c/id1+id2`
      if (!decoded || decoded.includes("+")) return "";
      return decoded;
    } catch {}
    return "";
  }

  function resolveUrlFocusedCid() {
    try {
      const sp = new URLSearchParams(window.location?.search || "");
      const focused = String(sp.get("focused") || "").trim();
      if (focused) return focused;
    } catch {}
    return "";
  }

  function classifyViewType(el) {
    const tid = el?.getAttribute?.("data-testid") || "";
    if (tid === "side-question-tab-conversation") return "side-question";
    if (tid === "subagent-tab-conversation") return "subagent";
    return "main";
  }

  function discoverConversationViews() {
    const views = [];
    const seenEls = new Set();
    try {
      const nodes = document.querySelectorAll(VIEW_SELECTOR);
      for (const el of nodes) {
        if (!(el instanceof Element) || seenEls.has(el)) continue;
        const cid = String(el.getAttribute("data-cascade-id") || "").trim();
        if (!cid) continue;
        seenEls.add(el);
        views.push({ el, cid, viewType: classifyViewType(el) });
      }
      // Backwards-compatible fallback if a single conversation-view omits data-cascade-id
      if (views.length === 0) {
        const hasSide = Boolean(document.querySelector('[data-testid="side-question-tab-conversation"]'));
        const plainViews = Array.from(document.querySelectorAll('[data-testid="conversation-view"]'));
        if (!hasSide && plainViews.length === 1) {
          const singleCid = resolveFallbackSingleUrlCid();
          if (singleCid) {
            views.push({ el: plainViews[0], cid: singleCid, viewType: "main" });
          }
        }
      }
    } catch {}
    return views;
  }

  function computeViewsSig(views) {
    return views.map((v) => `${v.viewType}:${v.cid}`).join("|");
  }

  function ownsNode(viewEl, node) {
    if (!viewEl || !(node instanceof Element)) return false;
    const owner = node.closest(VIEW_SELECTOR);
    return !owner || owner === viewEl;
  }

  function ownsToResponse(responseEl, node) {
    if (!responseEl || !(node instanceof Element)) return false;
    return node.closest('[data-testid="agent-response"]') === responseEl;
  }

  function resolveFocusedCidFromTarget(target) {
    if (!(target instanceof Element)) return "";
    const direct = target.closest(VIEW_SELECTOR);
    if (direct) return String(direct.getAttribute("data-cascade-id") || "").trim();
    const sideScope = target.closest(
      '[data-testid="side-question-tab-content"], [data-testid="side-question-tab-composer"], [data-media-drop-scope="subpane"]'
    );
    if (sideScope) {
      const sideConv = sideScope.querySelector(
        '[data-testid="side-question-tab-conversation"][data-cascade-id], [data-testid="subagent-tab-conversation"][data-cascade-id]'
      );
      if (sideConv) return String(sideConv.getAttribute("data-cascade-id") || "").trim();
    }
    const paneScope = target.closest("[data-pane-id]");
    if (paneScope) {
      const conv = paneScope.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      if (conv) return String(conv.getAttribute("data-cascade-id") || "").trim();
    }
    return "";
  }

  function scopedHandoffKey(cid, handoffId) {
    return `${cid || ""}::${handoffId || ""}`;
  }

  function clearPrismUiInView(viewEl) {
    if (!viewEl) return;
    hideTooltip();
    viewEl.querySelectorAll('[data-ag-prism-ui="1"]').forEach((n) => {
      if (n.id === STYLE_ID) return;
      if (ownsNode(viewEl, n)) n.remove();
    });
    viewEl.querySelectorAll(STEP_GUIDE_SELECTOR).forEach((el) => {
      if (ownsNode(viewEl, el)) {
        el.classList.remove(...STEP_GUIDE_CLASSES);
      }
    });
  }

  function clearAllPrismUi() {
    hideTooltip();
    document.querySelectorAll('[data-ag-prism-ui="1"]').forEach((n) => {
      if (n.id === STYLE_ID) return;
      n.remove();
    });
    document.querySelectorAll(STEP_GUIDE_SELECTOR).forEach((el) => {
      el.classList.remove(...STEP_GUIDE_CLASSES);
    });
  }

  function roleTone(role) {
    if (role === "planner" || role === "planner_review") return "plan";
    if (role === "executor") return "exec";
    return "neutral";
  }

  function roleText(role) {
    if (role === "planner") return "编排";
    if (role === "planner_review") return "编排复审";
    if (role === "executor") return "执行";
    return "模型";
  }

  function roleShortTag(role) {
    if (role === "planner") return "编排";
    if (role === "planner_review") return "复审";
    if (role === "executor") return "执行";
    return "模型";
  }

  function markUiAlive(node, liveSet) {
    if (!node || !(node instanceof Element)) return;
    liveSet.add(node);
    node.querySelectorAll('[data-ag-prism-ui="1"]').forEach((child) => liveSet.add(child));
  }

  function setRoleGuideClass(el, tone, liveGuidedEls) {
    if (!el || !(el instanceof Element)) return;
    const want =
      tone === "plan"
        ? "ag-prism-step-guide-plan"
        : tone === "exec"
          ? "ag-prism-step-guide-exec"
          : tone === "relay"
            ? "ag-prism-step-guide-relay"
            : tone === "neutral"
              ? "ag-prism-step-guide-neutral"
              : "";
    for (const cls of STEP_GUIDE_CLASSES) {
      if (cls === want) {
        if (!el.classList.contains(cls)) el.classList.add(cls);
      } else if (el.classList.contains(cls)) {
        el.classList.remove(cls);
      }
    }
    if (want) liveGuidedEls.add(el);
  }

  function findManagedUiNode(searchRoot, key) {
    if (!searchRoot || !key) return null;
    const nodes = searchRoot.querySelectorAll("[data-ag-prism-key]");
    for (const n of nodes) {
      if (n.getAttribute("data-ag-prism-key") === key) return n;
    }
    return null;
  }

  function resolveWorkBlockRoot(btn, responseEl) {
    if (!btn) return null;
    let cur = btn.parentElement;
    let best = cur;
    let depth = 0;
    while (cur && cur !== responseEl && depth < 4) {
      const workedInCur = Array.from(cur.querySelectorAll('[data-testid="worked-for-collapsible"]')).filter((b) =>
        ownsToResponse(responseEl, b)
      );
      if (workedInCur.length !== 1) break;
      best = cur;
      if (cur.querySelector('[data-step-rows="true"], .overflow-y-auto')) {
        break;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return best || btn.parentElement;
  }

  function resolveStepAttribution(stepIdx, turn, block) {
    const spans = Array.isArray(turn?.stepSpans) ? turn.stepSpans : [];
    const metas = Array.isArray(turn?.stepMeta) ? turn.stepMeta : [];
    let matchedSpan = null;
    if (Number.isFinite(stepIdx)) {
      for (const sp of spans) {
        if (stepIdx >= sp.startStep && stepIdx <= sp.endStep) {
          matchedSpan = sp;
          break;
        }
      }
      if (!matchedSpan && spans.length > 0) {
        for (let i = spans.length - 1; i >= 0; i -= 1) {
          if (stepIdx >= spans[i].startStep) {
            matchedSpan = spans[i];
            break;
          }
        }
        if (!matchedSpan) matchedSpan = spans[0];
      }
    }
    let matchedMeta = null;
    if (Number.isFinite(stepIdx) && metas.length > 0) {
      for (const m of metas) {
        if (stepIdx >= m.stepIndex && stepIdx <= m.endStep) {
          matchedMeta = m;
          break;
        }
      }
    }
    if (matchedSpan) {
      return {
        role: matchedSpan.role,
        modelLabel: matchedSpan.modelLabel,
        modelFull: matchedSpan.modelFull || matchedSpan.modelLabel,
        tokens: matchedMeta?.tokens || null,
      };
    }
    const segs = Array.isArray(block?.segments) ? block.segments : [];
    if (Number.isFinite(stepIdx) && segs.length > 0) {
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        const nextSeg = segs[i + 1];
        const s0 = seg.stepRange?.[0] ?? 0;
        const s1 = nextSeg ? (nextSeg.stepRange?.[0] ?? Infinity) - 1 : Infinity;
        if (stepIdx >= s0 && stepIdx <= s1) {
          return {
            role: seg.role,
            modelLabel: seg.modelLabel,
            modelFull: seg.modelFull || seg.modelLabel,
            tokens: matchedMeta?.tokens || seg.tokens || null,
          };
        }
      }
      const fallbackSeg = segs[segs.length - 1];
      return {
        role: fallbackSeg.role,
        modelLabel: fallbackSeg.modelLabel,
        modelFull: fallbackSeg.modelFull || fallbackSeg.modelLabel,
        tokens: fallbackSeg.tokens || null,
      };
    }
    return null;
  }

  function parseStepIndexAttr(el) {
    if (!el || typeof el.getAttribute !== "function") return null;
    const raw = el.getAttribute("data-step-index");
    if (raw === null || raw === undefined) return null;
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }

  function resolveRolesForCollapsedSubgroup(tgBtn, tgWrap, turn, block) {
    const rawLabel = String(tgBtn.getAttribute("aria-label") || tgBtn.innerText || tgBtn.textContent || "")
      .replace(/\s+\d+[ms](?:\s+\d+s)?\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    const focusSpans = Array.isArray(turn?.focusSpans) ? turn.focusSpans : [];
    if (rawLabel && focusSpans.length > 0) {
      for (const fs of focusSpans) {
        const ft = String(fs.focusTitle || "").trim();
        if (ft && (rawLabel.includes(ft.slice(0, 18)) || ft.includes(rawLabel.slice(0, 18)))) {
          if (Array.isArray(fs.roles) && fs.roles.length > 0) return fs.roles;
        }
      }
    }

    const parentRows = tgWrap?.parentElement;
    if (parentRows) {
      const siblings = Array.from(parentRows.children);
      const myIdx = siblings.indexOf(tgWrap);
      let prevStep = -Infinity;
      let nextStep = Infinity;
      for (let i = myIdx - 1; i >= 0; i -= 1) {
        const direct = parseStepIndexAttr(siblings[i]);
        if (direct !== null) {
          prevStep = direct;
          break;
        }
        const nested = siblings[i].querySelectorAll?.("[data-step-index]");
        if (nested && nested.length > 0) {
          let hit = null;
          for (let k = nested.length - 1; k >= 0; k -= 1) {
            const val = parseStepIndexAttr(nested[k]);
            if (val !== null) {
              hit = val;
              break;
            }
          }
          if (hit !== null) {
            prevStep = hit;
            break;
          }
        }
      }
      for (let i = myIdx + 1; i < siblings.length; i += 1) {
        const direct = parseStepIndexAttr(siblings[i]);
        if (direct !== null) {
          nextStep = direct;
          break;
        }
        const nested = siblings[i].querySelectorAll?.("[data-step-index]");
        if (nested && nested.length > 0) {
          let hit = null;
          for (let k = 0; k < nested.length; k += 1) {
            const val = parseStepIndexAttr(nested[k]);
            if (val !== null) {
              hit = val;
              break;
            }
          }
          if (hit !== null) {
            nextStep = hit;
            break;
          }
        }
      }
      const spans = Array.isArray(turn?.stepSpans) ? turn.stepSpans : [];
      if (spans.length > 0 && (Number.isFinite(prevStep) || Number.isFinite(nextStep))) {
        const lo = Number.isFinite(prevStep) ? prevStep + 1 : block?.stepRange?.[0] ?? -Infinity;
        const hi = Number.isFinite(nextStep) ? nextStep - 1 : block?.stepRange?.[1] ?? Infinity;
        const hitRoles = [];
        for (const sp of spans) {
          if (sp.endStep >= lo && sp.startStep <= hi) {
            const last = hitRoles[hitRoles.length - 1];
            if (!last || last.role !== sp.role || last.modelLabel !== sp.modelLabel) {
              hitRoles.push({ role: sp.role, modelLabel: sp.modelLabel });
            }
          }
        }
        if (hitRoles.length > 0) return hitRoles;
      }
    }

    return (block?.segments || []).map((s) => ({ role: s.role, modelLabel: s.modelLabel }));
  }

  function buildSubgroupPillElement(roles, turnMode, key, sig) {
    const pill = document.createElement("span");
    pill.setAttribute("data-ag-prism-ui", "1");
    pill.setAttribute("data-ag-prism-key", key);
    pill.setAttribute("data-ag-prism-sig", sig);
    const tones = new Set(roles.map((r) => roleTone(r.role)));
    const pillTone = roles.length >= 2 && tones.size >= 2 ? "relay" : roleTone(roles[0]?.role);
    pill.className = `ag-prism-subgrp-pill ${pillTone}`;

    roles.forEach((r, idx) => {
      if (idx > 0) {
        const arr = document.createElement("span");
        arr.className = "ag-prism-seg-arrow";
        arr.textContent = "→";
        pill.appendChild(arr);
      }
      const sp = document.createElement("span");
      const t = roleTone(r.role);
      if (pillTone === "relay") {
        sp.className = t === "plan" ? "ag-prism-seg-plan" : t === "exec" ? "ag-prism-seg-exec" : "";
      }
      sp.textContent = turnMode === "switched" || r.role === "single" ? r.modelLabel : roleShortTag(r.role);
      pill.appendChild(sp);
    });
    return { pill, pillTone };
  }

  function createHandoffDrawer(cid, handoff) {
    const isBack = handoff.direction === "exec_to_plan_review";
    const key = scopedHandoffKey(cid, handoff.handoffId);
    const drawer = document.createElement("div");
    drawer.className = `ag-prism-handoff-drawer${isBack ? " exec-back" : ""}`;
    drawer.setAttribute("data-ag-prism-ui", "1");
    drawer.setAttribute("data-prism-drawer-for", key);

    const head = document.createElement("div");
    head.className = "ag-prism-handoff-drawer-head";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = isBack
      ? `↩ 执行回退报告（${handoff.fromModel} → ${handoff.toModel || "编排模型"}）：${handoff.title}`
      : `⇄ 编排移交方案（${handoff.fromModel} → ${handoff.toModel || "执行模型"}）：${handoff.title}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ag-prism-handoff-close";
    closeBtn.textContent = "收起 ✕";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.openHandoffIds.delete(key);
      drawer.remove();
      emit("handoff:toggled", { cid, handoffId: handoff.handoffId, open: false, handoff });
    });
    head.appendChild(titleSpan);
    head.appendChild(closeBtn);

    const pre = document.createElement("pre");
    pre.className = "ag-prism-handoff-pre";
    pre.textContent = handoff.fullText || "(未记录正文内容)";

    drawer.appendChild(head);
    drawer.appendChild(pre);
    return drawer;
  }

  function findDrawerByKey(container, key) {
    if (!container || !key) return null;
    const nodes = container.querySelectorAll("[data-prism-drawer-for]");
    for (const n of nodes) {
      if (n.getAttribute("data-prism-drawer-for") === key) return n;
    }
    return null;
  }

  function toggleHandoffDrawer(cid, anchorContainer, handoff) {
    const key = scopedHandoffKey(cid, handoff.handoffId);
    const existing = findDrawerByKey(anchorContainer, key);
    if (existing) {
      state.openHandoffIds.delete(key);
      existing.remove();
      emit("handoff:toggled", { cid, handoffId: handoff.handoffId, open: false, handoff });
      return;
    }
    state.openHandoffIds.add(key);
    anchorContainer.appendChild(createHandoffDrawer(cid, handoff));
    emit("handoff:toggled", { cid, handoffId: handoff.handoffId, open: true, handoff });
  }

  function extractUserBubbleText(node) {
    const contentEl = node.querySelector('[data-testid="user-message-content"]');
    if (contentEl) return contentEl.innerText || contentEl.textContent || "";
    if (node.querySelector('[data-testid="side-question-origin"]')) {
      const clone = node.cloneNode(true);
      clone.querySelectorAll('[data-testid="side-question-origin"]').forEach((n) => n.remove());
      return clone.textContent || "";
    }
    return node.innerText || node.textContent || "";
  }

  function findTurnDomPairsInView(viewEl) {
    const allNodes = Array.from(
      viewEl.querySelectorAll(
        '[data-testid="user-message"], [data-testid="side-question-followup-user"], [data-testid="agent-response"]'
      )
    );
    const pairs = [];
    let lastUserFp = "";
    for (const node of allNodes) {
      if (!ownsNode(viewEl, node)) continue;
      const tid = node.getAttribute("data-testid");
      if (tid === "user-message" || tid === "side-question-followup-user") {
        lastUserFp = normText(extractUserBubbleText(node), 48);
      } else if (tid === "agent-response") {
        const respFps = [];
        const seenFp = new Set();
        const pushFp = (el) => {
          const fp = normText(el.innerText || el.textContent || "", 48);
          if (fp.length >= 6 && !seenFp.has(fp)) {
            seenFp.add(fp);
            respFps.push(fp);
          }
        };
        node.querySelectorAll('[data-testid="planner-response-text"]').forEach((el) => {
          if (ownsToResponse(node, el)) pushFp(el);
        });
        node.querySelectorAll("[data-step-index] [data-markdown-root]").forEach((md) => {
          if (!ownsToResponse(node, md)) return;
          if (md.closest('[data-testid="system-message-row"], [data-testid="thinking-collapsible-trigger"]')) return;
          pushFp(md);
        });
        pairs.push({ responseEl: node, userFp: lastUserFp, respFps });
        lastUserFp = "";
      }
    }
    return pairs;
  }

  function matchPrefixFp(a, b, len) {
    if (!a || !b) return false;
    const na = a.slice(0, len);
    const nb = b.slice(0, len);
    return Boolean(na.length >= 6 && nb.length >= 6 && (a.startsWith(nb) || b.startsWith(na)));
  }

  function alignDomPairsToTurns(pairs, rawTurns) {
    // Only align against turns that actually produced model work, visible text, or tokens
    const turns = (rawTurns || []).filter(
      (t) =>
        (t.workBlocks?.length || 0) > 0 ||
        (t.visibleResponses?.length || 0) > 0 ||
        (t.footer?.overall?.total || 0) > 0
    );
    if (turns.length === 0 || pairs.length === 0) return [];

    const matched = pairs.map((pair) => ({ pair, turn: null, turnPos: -1 }));
    const usedPos = new Set();

    // Pass 1A: Match by normalized user prompt fingerprint
    for (let i = matched.length - 1; i >= 0; i -= 1) {
      const p = matched[i].pair;
      if (!p.userFp || p.userFp.length < 6) continue;
      for (let t = turns.length - 1; t >= 0; t -= 1) {
        if (usedPos.has(t)) continue;
        if (matchPrefixFp(p.userFp, turns[t].userPromptFingerprint || "", 24)) {
          matched[i].turn = turns[t];
          matched[i].turnPos = t;
          usedPos.add(t);
          break;
        }
      }
    }

    // Pass 1B: Match by visible assistant response text fingerprints (immune to virtual-scroll
    // unloading the preceding user-message above the viewport!)
    for (let i = matched.length - 1; i >= 0; i -= 1) {
      if (matched[i].turn) continue;
      const respFps = matched[i].pair.respFps || [];
      if (respFps.length === 0) continue;
      for (let t = turns.length - 1; t >= 0; t -= 1) {
        if (usedPos.has(t)) continue;
        const visList = turns[t].visibleResponses || [];
        if (visList.length === 0) continue;
        let hit = false;
        for (const rfp of respFps) {
          for (const vr of visList) {
            if (matchPrefixFp(rfp, vr.textFingerprint || "", 20)) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
        if (hit) {
          matched[i].turn = turns[t];
          matched[i].turnPos = t;
          usedPos.add(t);
          break;
        }
      }
    }

    // Pass 2: Monotone bounded positional fallback for remaining unmatched in-progress turns
    for (let i = matched.length - 1; i >= 0; i -= 1) {
      if (matched[i].turn) continue;
      let lowerBound = -1;
      for (let l = i - 1; l >= 0; l -= 1) {
        if (matched[l].turnPos >= 0) {
          lowerBound = matched[l].turnPos;
          break;
        }
      }
      let upperBound = turns.length;
      for (let r = i + 1; r < matched.length; r += 1) {
        if (matched[r].turnPos >= 0) {
          upperBound = matched[r].turnPos;
          break;
        }
      }
      for (let pos = upperBound - 1; pos > lowerBound; pos -= 1) {
        if (!usedPos.has(pos)) {
          matched[i].turn = turns[pos];
          matched[i].turnPos = pos;
          usedPos.add(pos);
          break;
        }
      }
    }

    return matched.filter((m) => Boolean(m.turn));
  }

  function reconcileWorkBlockBadge(cid, responseEl, btn, block, turn, settings, liveUiNodes, liveGuidedEls) {
    const workRoot = resolveWorkBlockRoot(btn, responseEl) || btn.parentElement;
    if (!workRoot) return;

    const baseKey = `${cid}:wb:${turn.turnIndex}:${block.blockIndex}`;
    const rowKey = `${baseKey}:row`;
    const drawerHostKey = `${baseKey}:drawerHost`;
    const segs = block.segments || [];
    const handoffExpand = settings.handoffPlanExpandable !== false;
    const rowSig = JSON.stringify({
      m: turn.mode,
      s: segs.map((x) => [x.role, x.modelLabel, x.stepCount, x.tokens?.total || 0]),
      h: handoffExpand ? (block.handoffs || []).map((h) => [h.handoffId, h.direction, h.title]) : [],
    });

    const isHeaderFlexBar = Boolean(
      btn.parentElement && btn.parentElement !== workRoot && btn.parentElement.querySelector('[data-testid="step-plan-chip"]')
    );
    let drawerHost = findManagedUiNode(workRoot, drawerHostKey);
    if (!drawerHost && handoffExpand && (block.handoffs?.length || 0) > 0) {
      drawerHost = document.createElement("div");
      drawerHost.setAttribute("data-ag-prism-ui", "1");
      drawerHost.setAttribute("data-ag-prism-key", drawerHostKey);
    }

    let row = findManagedUiNode(workRoot, rowKey);
    if (!row || row.getAttribute("data-ag-prism-sig") !== rowSig) {
      const freshRow = document.createElement("span");
      freshRow.className = "ag-prism-work-row";
      freshRow.setAttribute("data-ag-prism-ui", "1");
      freshRow.setAttribute("data-ag-prism-key", rowKey);
      freshRow.setAttribute("data-ag-prism-sig", rowSig);

      const pill = document.createElement("span");
      if (segs.length >= 2) {
        pill.className = "ag-prism-pill relay";
        segs.forEach((seg, idx) => {
          if (idx > 0) {
            const arrow = document.createElement("span");
            arrow.className = "ag-prism-seg-arrow";
            arrow.textContent = "→";
            pill.appendChild(arrow);
          }
          const sp = document.createElement("span");
          const tone = roleTone(seg.role);
          sp.className = tone === "plan" ? "ag-prism-seg-plan" : tone === "exec" ? "ag-prism-seg-exec" : "";
          sp.textContent =
            turn.mode === "switched"
              ? `${seg.modelLabel} (${seg.stepCount}步)`
              : `${roleText(seg.role)} · ${seg.modelLabel} (${seg.stepCount}步)`;
          pill.appendChild(sp);
        });
        bindTokenHover(
          pill,
          `接力协作工作块（共 ${block.stepCount} 步）`,
          block.tokens,
          segs.map((s) => [`${roleText(s.role)} · ${s.modelLabel}`, `${s.stepCount} 步 · ${fmtTok(s.tokens?.total)}`])
        );
      } else if (segs.length === 1) {
        const seg = segs[0];
        const tone = roleTone(seg.role);
        pill.className = `ag-prism-pill ${tone}`;
        const dot = document.createElement("span");
        dot.className = `ag-prism-dot ${tone}`;
        pill.appendChild(dot);
        const txt = document.createElement("span");
        txt.textContent =
          turn.mode === "switched"
            ? `${seg.modelLabel} · ${seg.stepCount}步`
            : seg.role === "single"
              ? `${seg.modelLabel} (${seg.stepCount}步)`
              : `${roleText(seg.role)} · ${seg.modelLabel} (${seg.stepCount}步)`;
        pill.appendChild(txt);
        const hoverHeading =
          seg.role === "single"
            ? `单模执行 · ${seg.modelFull || seg.modelLabel}`
            : `${roleText(seg.role)} · ${seg.modelFull || seg.modelLabel}`;
        bindTokenHover(pill, hoverHeading, seg.tokens, [
          ["步骤数", `${seg.stepCount} 步`],
        ]);
      }
      freshRow.appendChild(pill);

      if (handoffExpand && Array.isArray(block.handoffs) && block.handoffs.length > 0 && drawerHost) {
        for (const h of block.handoffs) {
          const isBack = h.direction === "exec_to_plan_review";
          const hBtn = document.createElement("button");
          hBtn.type = "button";
          hBtn.className = `ag-prism-plan-btn${isBack ? " exec-back" : ""}`;
          hBtn.textContent = isBack ? "↩ 回退报告" : "⇄ 移交方案";
          hBtn.title = h.title || "";
          hBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleHandoffDrawer(cid, drawerHost, h);
          });
          freshRow.appendChild(hBtn);
        }
      }

      if (row) {
        row.replaceWith(freshRow);
      } else {
        btn.insertAdjacentElement("afterend", freshRow);
      }
      row = freshRow;
    }
    markUiAlive(row, liveUiNodes);

    if (drawerHost && handoffExpand && Array.isArray(block.handoffs) && block.handoffs.length > 0) {
      if (!drawerHost.isConnected) {
        if (isHeaderFlexBar) {
          btn.parentElement.insertAdjacentElement("afterend", drawerHost);
        } else {
          row.insertAdjacentElement("afterend", drawerHost);
        }
      }
      for (const h of block.handoffs) {
        const hKey = scopedHandoffKey(cid, h.handoffId);
        const existingDrawer = findDrawerByKey(drawerHost, hKey);
        if (state.openHandoffIds.has(hKey)) {
          if (!existingDrawer) {
            drawerHost.appendChild(createHandoffDrawer(cid, h));
          }
        } else if (existingDrawer) {
          existingDrawer.remove();
        }
      }
      markUiAlive(drawerHost, liveUiNodes);
    }

    // Layer 2: Permanent deterministic per-step role tags, subgroup pills & all handoff dividers
    const ariaExp = btn.getAttribute("aria-expanded");
    const dataState = btn.getAttribute("data-state");
    const isExpanded =
      ariaExp === "true" ||
      dataState === "open" ||
      (ariaExp !== "false" &&
        dataState !== "closed" &&
        Boolean(workRoot.querySelector('[data-step-rows="true"]')));
    if (!isExpanded) return;

    const stepRows = Array.from(workRoot.querySelectorAll("[data-step-index]")).filter((el) => {
      if (!ownsToResponse(responseEl, el)) return false;
      if (el.querySelector('[data-testid="system-message-row"]')) return false;
      const parentStep = el.parentElement?.closest("[data-step-index]");
      if (parentStep && workRoot.contains(parentStep)) return false;
      if (parseStepIndexAttr(el) === null) return false;
      return true;
    });

    // 2A. Decorate every visible inner operation row with left role guide + inline compact role micro-tag
    for (const rowEl of stepRows) {
      const sNum = parseStepIndexAttr(rowEl);
      if (sNum === null) continue;
      const info = resolveStepAttribution(sNum, turn, block);
      if (!info) continue;
      const tone = roleTone(info.role);
      setRoleGuideClass(rowEl, tone, liveGuidedEls);

      const tagKey = `${cid}:st:${turn.turnIndex}:${sNum}`;
      const tagText = turn.mode === "switched" || info.role === "single" ? info.modelLabel : roleShortTag(info.role);
      const tagSig = `${tone}|${tagText}|${info.modelFull}|${info.tokens?.total || 0}`;
      let tag = findManagedUiNode(rowEl, tagKey);
      if (!tag || tag.getAttribute("data-ag-prism-sig") !== tagSig) {
        const freshTag = document.createElement("span");
        freshTag.className = `ag-prism-step-tag ${tone}`;
        freshTag.setAttribute("data-ag-prism-ui", "1");
        freshTag.setAttribute("data-ag-prism-key", tagKey);
        freshTag.setAttribute("data-ag-prism-sig", tagSig);
        freshTag.textContent = tagText;
        const stepHoverTitle =
          info.role === "single"
            ? `Step #${sNum} · 单模执行 · ${info.modelFull}`
            : `Step #${sNum} · ${roleText(info.role)} · ${info.modelFull}`;
        if (info.tokens) {
          bindTokenHover(freshTag, stepHoverTitle, info.tokens);
        } else {
          freshTag.title = stepHoverTitle;
        }
        if (tag) {
          tag.replaceWith(freshTag);
        } else {
          rowEl.insertAdjacentElement("afterbegin", freshTag);
        }
        tag = freshTag;
      }
      markUiAlive(tag, liveUiNodes);
    }

    // 2B. Decorate every secondary collapsible group (`tool-group-collapsible`) whether collapsed or expanded
    const subGroupBtns = Array.from(workRoot.querySelectorAll('[data-testid="tool-group-collapsible"]')).filter((el) =>
      ownsToResponse(responseEl, el)
    );
    subGroupBtns.forEach((tgBtn, tgIdx) => {
      const tgWrap = tgBtn.parentElement;
      if (!tgWrap) return;
      const innerStepEls = Array.from(tgWrap.querySelectorAll("[data-step-index]")).filter(
        (el) =>
          !el.querySelector('[data-testid="system-message-row"]') &&
          ownsToResponse(responseEl, el) &&
          parseStepIndexAttr(el) !== null
      );
      let roles = [];
      if (innerStepEls.length > 0) {
        for (const el of innerStepEls) {
          const sNum = parseStepIndexAttr(el);
          if (sNum === null) continue;
          const info = resolveStepAttribution(sNum, turn, block);
          if (!info) continue;
          const last = roles[roles.length - 1];
          if (!last || last.role !== info.role || last.modelLabel !== info.modelLabel) {
            roles.push({ role: info.role, modelLabel: info.modelLabel });
          }
        }
      } else {
        roles = resolveRolesForCollapsedSubgroup(tgBtn, tgWrap, turn, block);
      }
      if (roles.length === 0) return;

      const sgKey = `${cid}:sg:${turn.turnIndex}:${block.blockIndex}:${tgIdx}`;
      const sgSig = JSON.stringify([turn.mode, roles]);
      let sgPill = findManagedUiNode(tgBtn, sgKey);
      let pillTone =
        roles.length >= 2 && new Set(roles.map((r) => roleTone(r.role))).size >= 2 ? "relay" : roleTone(roles[0].role);
      if (!sgPill || sgPill.getAttribute("data-ag-prism-sig") !== sgSig) {
        const built = buildSubgroupPillElement(roles, turn.mode, sgKey, sgSig);
        pillTone = built.pillTone;
        if (sgPill) {
          sgPill.replaceWith(built.pill);
        } else {
          tgBtn.appendChild(built.pill);
        }
        sgPill = built.pill;
      }
      markUiAlive(sgPill, liveUiNodes);
      setRoleGuideClass(tgWrap, pillTone, liveGuidedEls);
    });

    // 2C. Mount permanent handoff divider banners after EVERY handoff point in this block
    if (handoffExpand && Array.isArray(block.handoffs) && block.handoffs.length > 0) {
      const lastInsertedAfter = new Map(); // anchorEl -> tail element inserted for this anchor
      for (const h of block.handoffs) {
        const upperStep =
          typeof h.nextPhaseStartStep === "number" && Number.isFinite(h.nextPhaseStartStep)
            ? h.nextPhaseStartStep
            : Infinity;
        let anchorEl = null;

        for (const rowEl of stepRows) {
          const sNum = parseStepIndexAttr(rowEl);
          if (sNum !== null && sNum >= h.stepIndex && sNum < upperStep) {
            const txt = rowEl.innerText || rowEl.textContent || "";
            if (/\b(?:exit_plan_mode|enter_plan_mode)\b|退出计划|进入计划/i.test(txt)) {
              anchorEl = rowEl;
              break;
            }
          }
        }
        if (!anchorEl) {
          for (let i = stepRows.length - 1; i >= 0; i -= 1) {
            const sNum = parseStepIndexAttr(stepRows[i]);
            if (sNum !== null && sNum >= h.stepIndex && sNum < upperStep) {
              anchorEl = stepRows[i];
              break;
            }
          }
        }
        if (!anchorEl && subGroupBtns.length > 0) {
          const collapsedBtn = subGroupBtns.find((b) => b.getAttribute("aria-expanded") !== "true") || subGroupBtns[0];
          anchorEl = collapsedBtn.parentElement;
        }
        if (!anchorEl) continue;

        const expectedPrev = lastInsertedAfter.get(anchorEl) || anchorEl;
        const isBack = h.direction === "exec_to_plan_review";
        const divKey = `${cid}:div:${h.handoffId}`;
        const inlineDrawerKey = `${cid}:div-drawer:${h.handoffId}`;
        const divSig = `${h.direction}|${h.toModel}|${h.title}`;

        let inlineDrawerHost = findManagedUiNode(workRoot, inlineDrawerKey);
        if (!inlineDrawerHost) {
          inlineDrawerHost = document.createElement("div");
          inlineDrawerHost.setAttribute("data-ag-prism-ui", "1");
          inlineDrawerHost.setAttribute("data-ag-prism-key", inlineDrawerKey);
        }

        let divider = findManagedUiNode(workRoot, divKey);
        const needsReinsert = !divider || divider.previousElementSibling !== expectedPrev;
        if (!divider || divider.getAttribute("data-ag-prism-sig") !== divSig || needsReinsert) {
          const freshDiv = document.createElement("div");
          freshDiv.className = `ag-prism-handoff-divider${isBack ? " exec-back" : ""}`;
          freshDiv.setAttribute("data-ag-prism-ui", "1");
          freshDiv.setAttribute("data-ag-prism-key", divKey);
          freshDiv.setAttribute("data-ag-prism-sig", divSig);
          freshDiv.textContent = isBack
            ? `↩ 回退至编排模型复审 · ${h.toModel || "Planner"}（点击查看回退报告）`
            : `⇄ 交接给执行模型 · ${h.toModel || "Executor"}（点击查看移交方案）`;
          freshDiv.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleHandoffDrawer(cid, inlineDrawerHost, h);
          });
          if (divider) divider.remove();
          expectedPrev.insertAdjacentElement("afterend", freshDiv);
          divider = freshDiv;
        }
        if (inlineDrawerHost.previousElementSibling !== divider) {
          divider.insertAdjacentElement("afterend", inlineDrawerHost);
        }
        lastInsertedAfter.set(anchorEl, inlineDrawerHost);
        const hKey = scopedHandoffKey(cid, h.handoffId);
        const existingInlineDrawer = findDrawerByKey(inlineDrawerHost, hKey);
        if (state.openHandoffIds.has(hKey)) {
          if (!existingInlineDrawer) {
            inlineDrawerHost.appendChild(createHandoffDrawer(cid, h));
          }
        } else if (existingInlineDrawer) {
          existingInlineDrawer.remove();
        }
        markUiAlive(divider, liveUiNodes);
        markUiAlive(inlineDrawerHost, liveUiNodes);
      }
    }
  }

  function reconcileTurnFooter(cid, responseEl, turn, settings, liveUiNodes) {
    const ft = turn.footer;
    if (!ft || !ft.overall || ft.overall.total <= 0) return null;

    const footKey = `${cid}:foot:${turn.turnIndex}`;
    const footSig = JSON.stringify({
      d: ft.isDualMode,
      dur: Math.round((Number(turn.durationMs) || 0) / 1000),
      p: ft.planner ? [ft.planner.primaryModel, ft.planner.tokens?.total || 0, ft.planner.stepCount] : null,
      e: ft.executor ? [ft.executor.primaryModel, ft.executor.tokens?.total || 0, ft.executor.stepCount] : null,
      s: ft.single ? [ft.single.primaryModel, ft.single.tokens?.total || 0, ft.single.stepCount] : null,
      sub:
        settings.showSubagentTokens !== false && ft.subagents
          ? [ft.subagents.count, ft.subagents.tokens?.total || 0]
          : null,
      w: [...state.footerWidgets.keys()].sort(),
    });

    const existing = findManagedUiNode(responseEl, footKey);
    if (existing && existing.getAttribute("data-ag-prism-sig") === footSig && existing.parentElement === responseEl) {
      markUiAlive(existing, liveUiNodes);
      return existing.querySelector(".ag-prism-footer-extra");
    }

    const foot = document.createElement("div");
    foot.className = "ag-prism-turn-footer";
    foot.setAttribute("data-ag-prism-ui", "1");
    foot.setAttribute("data-ag-prism-key", footKey);
    foot.setAttribute("data-ag-prism-sig", footSig);
    foot.setAttribute("data-prism-turn-index", String(turn.turnIndex));

    const addSep = () => {
      const sep = document.createElement("span");
      sep.className = "ag-prism-foot-sep";
      sep.textContent = "·";
      foot.appendChild(sep);
    };

    const addChip = (toneClass, label, tokenCount, hoverTitle, bucket, extraRows = []) => {
      const chip = document.createElement("span");
      chip.className = `ag-prism-foot-chip ${toneClass}`;
      if (toneClass === "plan" || toneClass === "exec" || toneClass === "sub") {
        const dot = document.createElement("span");
        dot.className = `ag-prism-dot ${toneClass}`;
        chip.appendChild(dot);
      }
      const lbl = document.createElement("span");
      lbl.textContent = label;
      const num = document.createElement("span");
      num.className = "ag-prism-foot-num";
      num.textContent = fmtTok(tokenCount);
      chip.appendChild(lbl);
      chip.appendChild(num);
      bindTokenHover(chip, hoverTitle, bucket, extraRows);
      foot.appendChild(chip);
    };

    let hasItem = false;
    const dur = fmtDuration(turn.durationMs);
    const durRow = dur ? [["轮次耗时", dur]] : [];

    if (ft.isDualMode) {
      if (ft.planner && ft.planner.tokens.total > 0) {
        addChip(
          "plan",
          `编排 ${ft.planner.primaryModel}`,
          ft.planner.tokens.total,
          `编排模型 · ${ft.planner.primaryModelFull}`,
          ft.planner.tokens,
          [["阶段步数", `${ft.planner.stepCount} 步`], ...durRow]
        );
        hasItem = true;
      }
      if (ft.executor && ft.executor.tokens.total > 0) {
        if (hasItem) addSep();
        addChip(
          "exec",
          `执行 ${ft.executor.primaryModel}`,
          ft.executor.tokens.total,
          `执行模型 · ${ft.executor.primaryModelFull}`,
          ft.executor.tokens,
          [["阶段步数", `${ft.executor.stepCount} 步`], ...durRow]
        );
        hasItem = true;
      }
    } else if (ft.single && ft.single.tokens.total > 0) {
      addChip(
        "neutral",
        ft.single.primaryModel,
        ft.single.tokens.total,
        `单模执行 · ${ft.single.primaryModelFull}`,
        ft.single.tokens,
        [["调用步数", `${ft.single.stepCount} 步`], ...durRow]
      );
      hasItem = true;
    }

    if (settings.showSubagentTokens !== false && ft.subagents && ft.subagents.tokens.total > 0) {
      if (hasItem) addSep();
      const subRows = (ft.subagents.items || [])
        .slice(0, 6)
        .map((it) => [it.title || it.type || it.id.slice(0, 8), `${it.topModel} · ${fmtTok(it.tokens?.total)}`]);
      addChip(
        "sub",
        ft.subagents.count > 1 ? `子代理(${ft.subagents.count})` : "子代理",
        ft.subagents.tokens.total,
        `本轮派生子代理 / Fork（${ft.subagents.count} 个）`,
        ft.subagents.tokens,
        subRows
      );
      hasItem = true;
    }

    if (!hasItem) {
      if (existing) existing.remove();
      return null;
    }

    const extraSlot = document.createElement("span");
    extraSlot.className = "ag-prism-footer-extra";
    extraSlot.setAttribute("data-prism-footer-slot", "extra");
    foot.appendChild(extraSlot);

    if (existing) {
      existing.replaceWith(foot);
    } else {
      responseEl.appendChild(foot);
    }
    markUiAlive(foot, liveUiNodes);
    return extraSlot;
  }

  function reconcileVisibleResponseHeaders(cid, responseEl, turn, settings, liveUiNodes) {
    const visList = turn.visibleResponses || [];
    if (visList.length === 0) return;

    const handoffExpand = settings.handoffPlanExpandable !== false;
    const matchedTargets = [];
    const usedVis = new Set();
    const usedAnchors = new Set();

    // Pass 1: Deterministic match by native `data-step-index` (only OUTSIDE `[data-step-rows="true"]`)
    for (let j = 0; j < visList.length; j += 1) {
      const vr = visList[j];
      if (!Number.isFinite(vr.stepIndex) || vr.stepIndex <= 0) continue;
      const stepEl = Array.from(responseEl.querySelectorAll(`[data-step-index="${vr.stepIndex}"]`)).find(
        (el) =>
          ownsToResponse(responseEl, el) &&
          !el.closest('[data-step-rows="true"]') &&
          !el.querySelector('[data-testid="system-message-row"]')
      );
      if (!stepEl) continue;
      const anchorEl =
        stepEl.querySelector('[data-testid="planner-response-text"]') ||
        stepEl.querySelector("[data-markdown-root]") ||
        stepEl;
      if (usedAnchors.has(anchorEl)) continue;
      usedVis.add(j);
      usedAnchors.add(anchorEl);
      matchedTargets.push({ anchorEl, match: vr, scopeEl: anchorEl.parentElement || responseEl });
    }

    // Pass 2: Fallback text-fingerprint match for any remaining top-level `planner-response-text` blocks
    const respEls = Array.from(responseEl.querySelectorAll('[data-testid="planner-response-text"]')).filter(
      (el) => ownsToResponse(responseEl, el) && !usedAnchors.has(el) && !el.closest('[data-step-rows="true"]')
    );
    for (let i = 0; i < respEls.length; i += 1) {
      const el = respEls[i];
      const elFp = normText(el.innerText || el.textContent || "", 36);
      let match = null;
      if (elFp.length >= 6) {
        const needle = elFp.slice(0, 20);
        for (let j = 0; j < visList.length; j += 1) {
          if (usedVis.has(j)) continue;
          const vfp = visList[j].textFingerprint || "";
          if (vfp && (vfp.startsWith(needle) || needle.startsWith(vfp.slice(0, 20)))) {
            match = visList[j];
            usedVis.add(j);
            break;
          }
        }
      }
      if (!match) {
        for (let j = 0; j < visList.length; j += 1) {
          if (!usedVis.has(j)) {
            match = visList[j];
            usedVis.add(j);
            break;
          }
        }
      }
      if (!match) continue;
      usedAnchors.add(el);
      matchedTargets.push({ anchorEl: el, match, scopeEl: el.parentElement || responseEl });
    }

    for (const { anchorEl, match, scopeEl } of matchedTargets) {
      const hdrKey = `${cid}:rh:${turn.turnIndex}:${match.responseIndex}`;
      const drawerKey = `${hdrKey}:drawer`;
      const tone = roleTone(match.role);
      const labelTxt =
        turn.mode === "switched" || match.role === "single"
          ? match.modelLabel
          : `${roleText(match.role)} · ${match.modelLabel}`;
      const hdrSig = JSON.stringify([
        tone,
        labelTxt,
        match.tokens?.total || 0,
        handoffExpand && match.handoff ? match.handoff.handoffId : "",
      ]);

      let respDrawerHost = findManagedUiNode(scopeEl, drawerKey);
      if (!respDrawerHost && handoffExpand && match.handoff) {
        respDrawerHost = document.createElement("div");
        respDrawerHost.setAttribute("data-ag-prism-ui", "1");
        respDrawerHost.setAttribute("data-ag-prism-key", drawerKey);
      }

      let hdr = findManagedUiNode(scopeEl, hdrKey);
      if (!hdr || hdr.getAttribute("data-ag-prism-sig") !== hdrSig) {
        const freshHdr = document.createElement("div");
        freshHdr.className = "ag-prism-resp-header";
        freshHdr.setAttribute("data-ag-prism-ui", "1");
        freshHdr.setAttribute("data-ag-prism-key", hdrKey);
        freshHdr.setAttribute("data-ag-prism-sig", hdrSig);
        const pill = document.createElement("span");
        pill.className = `ag-prism-pill ${tone}`;
        const dot = document.createElement("span");
        dot.className = `ag-prism-dot ${tone}`;
        pill.appendChild(dot);
        const txt = document.createElement("span");
        txt.textContent = labelTxt;
        pill.appendChild(txt);
        const respHoverTitle =
          match.role === "single"
            ? `单模执行 · ${match.modelFull || match.modelLabel}`
            : `${roleText(match.role)} · ${match.modelFull || match.modelLabel}`;
        bindTokenHover(pill, respHoverTitle, match.tokens);
        freshHdr.appendChild(pill);

        if (handoffExpand && match.handoff && respDrawerHost) {
          const h = match.handoff;
          const isBack = h.direction === "exec_to_plan_review";
          const hBtn = document.createElement("button");
          hBtn.type = "button";
          hBtn.className = `ag-prism-plan-btn${isBack ? " exec-back" : ""}`;
          hBtn.textContent = isBack ? "↩ 回退报告" : "⇄ 移交方案";
          hBtn.title = h.title || "";
          hBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleHandoffDrawer(cid, respDrawerHost, h);
          });
          freshHdr.appendChild(hBtn);
        }

        if (hdr) {
          hdr.replaceWith(freshHdr);
        } else {
          anchorEl.insertAdjacentElement("beforebegin", freshHdr);
        }
        hdr = freshHdr;
      }
      markUiAlive(hdr, liveUiNodes);

      if (respDrawerHost && handoffExpand && match.handoff) {
        if (respDrawerHost.previousElementSibling !== hdr) {
          hdr.insertAdjacentElement("afterend", respDrawerHost);
        }
        const hKey = scopedHandoffKey(cid, match.handoff.handoffId);
        const existingD = findDrawerByKey(respDrawerHost, hKey);
        if (state.openHandoffIds.has(hKey)) {
          if (!existingD) respDrawerHost.appendChild(createHandoffDrawer(cid, match.handoff));
        } else if (existingD) {
          existingD.remove();
        }
        markUiAlive(respDrawerHost, liveUiNodes);
      }
    }
  }

  function mergeWorkBlocks(blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) return null;
    if (blocks.length === 1) return blocks[0];
    const segs = [];
    const handoffs = [];
    const tokens = { inTok: 0, cacheRead: 0, outTok: 0, thinkTok: 0, respTok: 0, total: 0, billable: 0, costUsd: 0, calls: 0 };
    let stepCount = 0;
    let minStep = Infinity;
    let maxStep = -Infinity;
    for (const b of blocks) {
      stepCount += b.stepCount || 0;
      if (Array.isArray(b.stepRange)) {
        if (b.stepRange[0] < minStep) minStep = b.stepRange[0];
        if (b.stepRange[1] > maxStep) maxStep = b.stepRange[1];
      }
      if (b.tokens) {
        for (const k of ["inTok", "cacheRead", "outTok", "thinkTok", "respTok", "total", "billable", "costUsd", "calls"]) {
          tokens[k] += Number(b.tokens[k]) || 0;
        }
      }
      for (const h of b.handoffs || []) handoffs.push(h);
      for (const s of b.segments || []) {
        const prev = segs[segs.length - 1];
        if (prev && prev.role === s.role && prev.modelLabel === s.modelLabel) {
          prev.stepCount += s.stepCount || 0;
          prev.stepRange = [Math.min(prev.stepRange[0], s.stepRange?.[0] ?? prev.stepRange[0]), Math.max(prev.stepRange[1], s.stepRange?.[1] ?? prev.stepRange[1])];
          const pt = { ...(prev.tokens || {}) };
          for (const k of ["inTok", "cacheRead", "outTok", "thinkTok", "respTok", "total", "billable", "costUsd", "calls"]) {
            pt[k] = (Number(pt[k]) || 0) + (Number(s.tokens?.[k]) || 0);
          }
          const segDenom = (Number(pt.inTok) || 0) + (Number(pt.cacheRead) || 0);
          pt.cacheHitRate = segDenom > 0 ? Number(((Number(pt.cacheRead) || 0) / segDenom).toFixed(4)) : 0;
          prev.tokens = pt;
        } else {
          segs.push({ ...s, stepRange: Array.isArray(s.stepRange) ? [...s.stepRange] : [0, 0], tokens: s.tokens ? { ...s.tokens } : null });
        }
      }
    }
    const denom = tokens.inTok + tokens.cacheRead;
    tokens.cacheHitRate = denom > 0 ? Number((tokens.cacheRead / denom).toFixed(4)) : 0;
    return {
      blockIndex: blocks[0].blockIndex,
      stepRange: [Number.isFinite(minStep) ? minStep : 0, Number.isFinite(maxStep) ? maxStep : 0],
      stepCount,
      isDualInBlock: segs.length >= 2 || handoffs.length > 0,
      segments: segs,
      handoffs,
      tokens,
    };
  }

  function buildFallbackWorkBlock(turn, blockIndex = 0) {
    const metas = Array.isArray(turn?.stepMeta) ? turn.stepMeta : [];
    if (metas.length === 0) return null;
    const segs = [];
    const tokens = { inTok: 0, cacheRead: 0, outTok: 0, thinkTok: 0, respTok: 0, total: 0, billable: 0, costUsd: 0, calls: 0 };
    for (const m of metas) {
      if (m.tokens) {
        for (const k of ["inTok", "cacheRead", "outTok", "thinkTok", "respTok", "total", "billable", "costUsd", "calls"]) {
          tokens[k] += Number(m.tokens[k]) || 0;
        }
      }
      const prev = segs[segs.length - 1];
      if (prev && prev.role === m.role && prev.modelLabel === m.modelLabel) {
        prev.stepCount += 1;
        prev.stepRange[1] = m.stepIndex;
        const pt = { ...(prev.tokens || {}) };
        for (const k of ["inTok", "cacheRead", "outTok", "thinkTok", "respTok", "total", "billable", "costUsd", "calls"]) {
          pt[k] = (Number(pt[k]) || 0) + (Number(m.tokens?.[k]) || 0);
        }
        const segDenom = pt.inTok + pt.cacheRead;
        pt.cacheHitRate = segDenom > 0 ? Number((pt.cacheRead / segDenom).toFixed(4)) : 0;
        prev.tokens = pt;
      } else {
        const pt = m.tokens ? { ...m.tokens } : { ...tokens, total: 0, inTok: 0, cacheRead: 0, outTok: 0 };
        segs.push({
          role: m.role,
          modelLabel: m.modelLabel,
          modelFull: m.modelFull || m.modelLabel,
          stepCount: 1,
          stepRange: [m.stepIndex, m.stepIndex],
          tokens: pt,
        });
      }
    }
    const denom = tokens.inTok + tokens.cacheRead;
    tokens.cacheHitRate = denom > 0 ? Number((tokens.cacheRead / denom).toFixed(4)) : 0;
    const handoffs = Array.isArray(turn?.handoffs) ? [...turn.handoffs] : [];
    return {
      blockIndex,
      stepRange: [metas[0].stepIndex, metas[metas.length - 1].stepIndex],
      stepCount: metas.length,
      isDualInBlock: segs.length >= 2 || handoffs.length > 0,
      segments: segs,
      handoffs,
      tokens,
    };
  }

  function renderView(view, session, settings) {
    const { el: viewEl, cid, viewType } = view;
    const attribution = session?.attribution;
    if (!attribution || !attribution.found) {
      clearPrismUiInView(viewEl);
      return;
    }

    ensureStyle();
    const turns = attribution.turns || [];
    const pairs = findTurnDomPairsInView(viewEl);
    const aligned = alignDomPairsToTurns(pairs, turns);
    const liveUiNodes = new Set();
    const liveGuidedEls = new Set();

    for (const { pair, turn } of aligned) {
      const responseEl = pair.responseEl;
      const shouldShowProcess =
        settings.processBadgesEnabled !== false &&
        (turn.mode === "dual" ||
          turn.mode === "switched" ||
          (turn.mode === "single" && settings.singleModeBadgesEnabled !== false));

      if (shouldShowProcess) {
        // Layer 1 & 2: Collapsed/Expanded worked-for-collapsible blocks + permanent inner operations
        const workedBtns = Array.from(responseEl.querySelectorAll('[data-testid="worked-for-collapsible"]')).filter(
          (b) => ownsToResponse(responseEl, b)
        );
        const blocks = turn.workBlocks || [];
        for (let i = 0; i < workedBtns.length; i += 1) {
          const blk =
            i < blocks.length
              ? i === workedBtns.length - 1 && blocks.length > workedBtns.length
                ? mergeWorkBlocks(blocks.slice(i))
                : blocks[i]
              : i === 0
                ? buildFallbackWorkBlock(turn, i)
                : null;
          if (blk) {
            reconcileWorkBlockBadge(cid, responseEl, workedBtns[i], blk, turn, settings, liveUiNodes, liveGuidedEls);
          }
        }

        // Layer 3: All visible assistant response blocks (by exact stepIndex + text fallback)
        reconcileVisibleResponseHeaders(cid, responseEl, turn, settings, liveUiNodes);
      }

      // Per-turn bottom single/dual-model Token footer (idempotent in-place)
      let footerSlotEl = null;
      if (settings.turnFooterEnabled !== false) {
        footerSlotEl = reconcileTurnFooter(cid, responseEl, turn, settings, liveUiNodes);
      }

      // Run external plugins registered on `window.__AGY_PRISM_BUS__`
      if (footerSlotEl && state.footerWidgets.size > 0) {
        for (const [wid, renderer] of state.footerWidgets.entries()) {
          const wKey = `${cid}:fw:${turn.turnIndex}:${wid}`;
          let wHost = findManagedUiNode(footerSlotEl, wKey);
          if (!wHost) {
            try {
              const node = renderer({ cid, viewType, viewEl, turn, responseEl, slotEl: footerSlotEl });
              if (node instanceof Element) {
                node.setAttribute("data-ag-prism-ui", "1");
                node.setAttribute("data-ag-prism-key", wKey);
                footerSlotEl.appendChild(node);
                wHost = node;
              }
            } catch {}
          }
          if (wHost) markUiAlive(wHost, liveUiNodes);
        }
      }

      emit("turn:rendered", { cid, viewType, viewEl, turn, responseEl, footerSlotEl });
    }

    // Garbage-collect only stale Prism UI nodes & guide classes within this viewEl (zero flicker!)
    viewEl.querySelectorAll('[data-ag-prism-ui="1"]').forEach((n) => {
      if (n.id === STYLE_ID) return;
      if (ownsNode(viewEl, n) && !liveUiNodes.has(n)) {
        n.remove();
      }
    });
    viewEl.querySelectorAll(STEP_GUIDE_SELECTOR).forEach((el) => {
      if (ownsNode(viewEl, el) && !liveGuidedEls.has(el)) {
        el.classList.remove(...STEP_GUIDE_CLASSES);
      }
    });
  }

  function renderAll() {
    if (state.disposed) return;
    if (!state.online) {
      clearAllPrismUi();
      return;
    }

    const views = discoverConversationViews();
    if (views.length === 0) {
      clearAllPrismUi();
      return;
    }

    const settings = state.settings || {};
    for (const view of views) {
      const session = state.sessions.get(view.cid);
      renderView(view, session, settings);
    }
  }

  function scheduleRender(delayMs = 120) {
    if (state.disposed) return;
    if (state.renderTimer) clearTimeout(state.renderTimer);
    state.renderTimer = setTimeout(() => {
      state.renderTimer = null;
      renderAll();
    }, delayMs);
  }

  function pruneSessionCache(activeSet) {
    if (state.sessions.size <= MAX_CACHED_SESSIONS) return;
    for (const key of state.sessions.keys()) {
      if (state.sessions.size <= MAX_CACHED_SESSIONS) break;
      if (!activeSet.has(key)) state.sessions.delete(key);
    }
  }

  async function fetchAttributionOnce() {
    if (state.disposed || state.inFlight) return;
    if (document.visibilityState === "hidden") {
      scheduleNextPoll();
      return;
    }

    const views = discoverConversationViews();
    state.observedViewsSig = computeViewsSig(views);
    const uniqueCids = [...new Set(views.map((v) => v.cid).filter(Boolean))];
    state.activeCids = uniqueCids;

    if (uniqueCids.length === 0) {
      if (state.cid || state.focusedCid) {
        state.cid = "";
        state.focusedCid = "";
        state.attribution = null;
        clearAllPrismUi();
      }
      scheduleNextPoll();
      return;
    }

    const urlFocused = resolveUrlFocusedCid();
    const activeTargetCid = resolveFocusedCidFromTarget(document.activeElement);
    const activeSet = new Set(uniqueCids);
    const focusedCid =
      (activeTargetCid && activeSet.has(activeTargetCid) && activeTargetCid) ||
      (state.focusedCid && activeSet.has(state.focusedCid) && state.focusedCid) ||
      (urlFocused && activeSet.has(urlFocused) && urlFocused) ||
      uniqueCids[0];
    state.focusedCid = focusedCid;

    state.inFlight = true;
    let fetchTimeoutId = null;
    try {
      const ctrl = new AbortController();
      fetchTimeoutId = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      const activeParam = encodeURIComponent(uniqueCids.join(","));

      const settled = await Promise.all(
        uniqueCids.map(async (cid) => {
          try {
            const isFocused = cid === focusedCid ? "1" : "0";
            const res = await fetch(
              `${BRIDGE_BASE}/api/v1/attribution?conversationId=${encodeURIComponent(cid)}&focused=${isFocused}&activeCids=${activeParam}`,
              { cache: "no-store", signal: ctrl.signal }
            );
            if (!res.ok) return { cid, ok: false };
            const data = await res.json();
            if (!data || !data.ok) return { cid, ok: false };
            return { cid, ok: true, data };
          } catch {
            return { cid, ok: false };
          }
        })
      );

      const okItems = settled.filter((r) => r.ok && r.data);
      if (okItems.length === 0) {
        throw new Error("All bridge requests failed");
      }

      const prevSettingsJson = JSON.stringify(state.settings);
      state.online = true;
      state.consecutiveFailures = 0;

      for (const item of okItems) {
        const { cid, data } = item;
        const pSrc = data.providerSource || "builtin-fallback";
        if (data.settings) state.settings = data.settings;
        state.sessions.set(cid, {
          attribution: data.attribution || null,
          providerSource: pSrc,
          fetchedAt: Date.now(),
        });
        emit("attribution:updated", {
          cid,
          providerSource: pSrc,
          attribution: data.attribution || null,
        });
      }
      pruneSessionCache(activeSet);

      const primarySession = state.sessions.get(focusedCid) || state.sessions.get(uniqueCids[0]) || null;
      state.cid = focusedCid;
      state.providerSource = primarySession?.providerSource || state.providerSource || "builtin-fallback";
      state.attribution = primarySession?.attribution || null;

      if (JSON.stringify(state.settings) !== prevSettingsJson) {
        emit("settings:changed", { settings: { ...state.settings } });
      }
      scheduleRender(40);
    } catch {
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures >= OFFLINE_FAILURE_THRESHOLD && state.online) {
        state.online = false;
        state.attribution = null;
        clearAllPrismUi();
        emit("plugin:offline", { reason: "bridge-unreachable" });
      }
    } finally {
      if (fetchTimeoutId) clearTimeout(fetchTimeoutId);
      state.inFlight = false;
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    if (state.disposed) return;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const delay = state.online ? POLL_ACTIVE_MS : POLL_OFFLINE_MS;
    state.pollTimer = setTimeout(fetchAttributionOnce, delay);
  }

  // Expose Prism Frontend DOM Extension Bus (`prism.dom.v1`)
  const bus = {
    version: BUS_VERSION,
    bridgeBase: BRIDGE_BASE,
    getSnapshot(optionalCid = "") {
      const targetCid = String(optionalCid || state.focusedCid || state.cid || "").trim();
      const entry = targetCid ? state.sessions.get(targetCid) : null;
      const sessionsSummary = {};
      for (const cid of state.activeCids) {
        const s = state.sessions.get(cid);
        if (s) {
          sessionsSummary[cid] = {
            providerSource: s.providerSource,
            found: Boolean(s.attribution?.found),
            isSideQuestion: Boolean(s.attribution?.isSideQuestion),
            turnsCount: s.attribution?.turns?.length || 0,
          };
        }
      }
      return {
        cid: targetCid,
        focusedCid: state.focusedCid,
        activeCids: [...state.activeCids],
        online: state.online,
        providerSource: entry?.providerSource || state.providerSource,
        settings: { ...state.settings },
        attribution: entry?.attribution || (optionalCid ? null : state.attribution),
        sessions: sessionsSummary,
      };
    },
    getTurn(turnIndex, optionalCid = "") {
      const targetCid = String(optionalCid || state.focusedCid || state.cid || "").trim();
      const attr = (targetCid ? state.sessions.get(targetCid)?.attribution : null) || state.attribution;
      const turns = attr?.turns;
      if (!Array.isArray(turns)) return null;
      return turns.find((t) => t.turnIndex === turnIndex) || null;
    },
    refresh() {
      fetchAttributionOnce();
    },
    subscribe(eventName, handler) {
      if (typeof handler !== "function") return () => {};
      let set = state.listeners.get(eventName);
      if (!set) {
        set = new Set();
        state.listeners.set(eventName, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    registerFooterWidget(widgetId, renderFn) {
      if (!widgetId || typeof renderFn !== "function") return () => {};
      state.footerWidgets.set(String(widgetId), renderFn);
      scheduleRender(40);
      return () => {
        state.footerWidgets.delete(String(widgetId));
        scheduleRender(40);
      };
    },
  };
  window.__AGY_PRISM_BUS__ = bus;

  function isOwnPrismNode(n) {
    return Boolean(n && n.nodeType === 1 && n.getAttribute?.("data-ag-prism-ui") === "1");
  }

  function isOwnPrismMutation(m) {
    const target = m.target instanceof Element ? m.target : m.target?.parentElement;
    if (target && target.closest('[data-ag-prism-ui="1"]')) return true;
    if (m.type === "childList") {
      const added = Array.from(m.addedNodes || []);
      const removed = Array.from(m.removedNodes || []);
      if (added.length + removed.length > 0 && added.every(isOwnPrismNode) && removed.every(isOwnPrismNode)) {
        return true;
      }
    }
    return false;
  }

  // MutationObserver ignoring our own injected elements & detecting SPA multi-view route/tab/step changes
  state.observer = new MutationObserver((mutations) => {
    const liveSig = computeViewsSig(discoverConversationViews());
    if (liveSig !== state.observedViewsSig) {
      state.observedViewsSig = liveSig;
      fetchAttributionOnce();
      return;
    }
    if (!state.online) return;
    for (const m of mutations) {
      if (isOwnPrismMutation(m)) continue;
      const target = m.target instanceof Element ? m.target : m.target?.parentElement;
      if (target && !target.closest(ANY_VIEW_SELECTOR)) continue;
      scheduleRender(60);
      break;
    }
  });
  if (document.body) {
    state.observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "data-state", "data-cascade-id", "data-step-index"],
    });
  }

  const onCollapsibleClick = (e) => {
    if (!state.online || state.disposed) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t || !t.closest('[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"]')) return;
    const scheduleBurst = (delayMs) => {
      const id = setTimeout(() => {
        state.clickTimers.delete(id);
        if (!state.disposed && state.online) renderAll();
      }, delayMs);
      state.clickTimers.add(id);
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!state.disposed && state.online) renderAll();
      });
    }
    scheduleBurst(75);
    scheduleBurst(220);
  };

  const onScrollCapture = (e) => {
    if (!state.online || state.disposed) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t && !t.closest(ANY_VIEW_SELECTOR)) return;
    if (state.scrollTimer) return;
    state.scrollTimer = setTimeout(() => {
      state.scrollTimer = null;
      if (!state.disposed && state.online) renderAll();
    }, 75);
  };

  const onFocusOrPointer = (e) => {
    const hitCid = resolveFocusedCidFromTarget(e.target);
    if (hitCid && hitCid !== state.focusedCid) {
      state.focusedCid = hitCid;
      if (state.online && !state.inFlight) {
        fetchAttributionOnce();
      }
    }
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") fetchAttributionOnce();
  };
  const onNav = () => {
    state.observedViewsSig = computeViewsSig(discoverConversationViews());
    fetchAttributionOnce();
  };
  document.addEventListener("click", onCollapsibleClick, { capture: true, passive: true });
  document.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
  document.addEventListener("focusin", onFocusOrPointer, true);
  document.addEventListener("pointerdown", onFocusOrPointer, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("popstate", onNav);

  state.observedViewsSig = computeViewsSig(discoverConversationViews());
  ensureStyle();
  fetchAttributionOnce();

  function cleanup() {
    state.disposed = true;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (state.renderTimer) clearTimeout(state.renderTimer);
    if (state.scrollTimer) clearTimeout(state.scrollTimer);
    for (const id of state.clickTimers) clearTimeout(id);
    state.clickTimers.clear();
    try { state.observer?.disconnect(); } catch {}
    document.removeEventListener("click", onCollapsibleClick, { capture: true });
    document.removeEventListener("scroll", onScrollCapture, { capture: true });
    document.removeEventListener("focusin", onFocusOrPointer, true);
    document.removeEventListener("pointerdown", onFocusOrPointer, { capture: true });
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("popstate", onNav);
    clearAllPrismUi();
    const st = document.getElementById(STYLE_ID);
    if (st) st.remove();
    if (window.__AGY_PRISM_BUS__ === bus) {
      try { delete window.__AGY_PRISM_BUS__; } catch { window.__AGY_PRISM_BUS__ = undefined; }
    }
  }

  if (ctx && typeof ctx.onCleanup === "function") {
    ctx.onCleanup(cleanup);
  }
})(typeof ctx !== "undefined" ? ctx : typeof window !== "undefined" ? window.__AG_PATCH_CTX__ : undefined);
