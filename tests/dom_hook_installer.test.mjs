import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  HOOK_END_MARKER,
  HOOK_START_MARKER,
  getDomHookStatus,
  installDomHook,
  uninstallDomHook,
} from "../scripts/install-dom-hook.mjs";
import { resolveThemeConfigPath } from "../scripts/prism-ctl.mjs";

const DOM_JS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "chat-injector",
  "orchestrator-lens-dom.js"
);
const PRISM_CTL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "prism-ctl.mjs"
);

test("chat-injector/orchestrator-lens-dom.js compiles cleanly inside theme-patch new Function('ctx', 'boot', src)", () => {
  const src = fs.readFileSync(DOM_JS_PATH, "utf8");
  const compiled = new Function("ctx", "boot", src);
  assert.equal(typeof compiled, "function");
  // Safe no-op in headless Node without window/document
  assert.doesNotThrow(() => compiled({}, {}));
  // Verify multi-view per-conversation isolation selectors are present
  assert.match(src, /side-question-tab-conversation/);
  assert.match(src, /subagent-tab-conversation/);
  assert.match(src, /data-cascade-id/);
  assert.match(src, /discoverConversationViews/);
});

test("install-dom-hook is strictly idempotent across 10 runs, preserves private user code byte-for-byte, and uninstalls cleanly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dom-hook-test-"));
  try {
    const target = path.join(dir, "custom.js");
    // Private user code with special regex chars ($1, $$, unicode, CRLF/LF mix)
    const privateCode =
      "(function (ctx) {\n" +
      "  const keep = 'private $1 $$ $& 中文配置';\n" +
      "  window.__private_user_hook__ = keep;\n" +
      "})(ctx);\n";
    fs.writeFileSync(target, privateCode, "utf8");

    const st0 = getDomHookStatus({ targetPath: target });
    assert.equal(st0.exists, true);
    assert.equal(st0.installed, false);

    // First install
    const r1 = installDomHook({ targetPath: target, backup: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.changed, true);
    assert.equal(r1.status, "installed");
    assert.ok(r1.backupPath && fs.existsSync(r1.backupPath));
    assert.equal(fs.readFileSync(r1.backupPath, "utf8"), privateCode);

    const afterFirst = fs.readFileSync(target, "utf8");
    assert.ok(afterFirst.includes(privateCode.trim()));
    assert.equal(afterFirst.split(HOOK_START_MARKER).length - 1, 1);
    assert.equal(afterFirst.split(HOOK_END_MARKER).length - 1, 1);

    // 10 repeated installs must be strictly idempotent (zero duplicate blocks, byte-for-byte identical)
    for (let i = 0; i < 10; i += 1) {
      const ri = installDomHook({ targetPath: target, backup: true });
      assert.equal(ri.ok, true);
      assert.equal(ri.changed, false);
      assert.equal(ri.status, "already-up-to-date");
      assert.equal(fs.readFileSync(target, "utf8"), afterFirst);
    }

    const st1 = getDomHookStatus({ targetPath: target });
    assert.equal(st1.installed, true);

    // Uninstall restores original private content cleanly
    const u1 = uninstallDomHook({ targetPath: target });
    assert.equal(u1.ok, true);
    assert.equal(u1.changed, true);
    assert.equal(u1.status, "uninstalled");
    assert.equal(fs.readFileSync(target, "utf8"), privateCode);

    // Repeated uninstall is safe no-op
    const u2 = uninstallDomHook({ targetPath: target });
    assert.equal(u2.changed, false);
    assert.equal(u2.status, "not-installed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Lightweight DOM harness to execute real `chat-injector/orchestrator-lens-dom.js` in Node VM
function createMockDomEnv({ cid, attribution, settings = {} }) {
  const observerRecords = [];
  let activeObserver = null;

  function matchesSimple(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith("#")) return el.id === s.slice(1);
    if (s.startsWith(".")) return el.classList.contains(s.slice(1));
    const attrM = s.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:(\$?=)"([^"]*)")?\]$/i);
    if (attrM) {
      const [, tag, attr, op, val] = attrM;
      if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      if (!el.attrs.has(attr)) return false;
      if (val === undefined) return true;
      return op === "$=" ? String(el.attrs.get(attr)).endsWith(val) : el.attrs.get(attr) === val;
    }
    const multiAttrRe = /^((?:\[[a-z0-9_-]+(?:="[^"]*")?\])+)$/i;
    if (multiAttrRe.test(s)) {
      const parts = s.match(/\[[a-z0-9_-]+(?:="[^"]*")?\]/gi) || [];
      return parts.every((p) => matchesSimple(el, p));
    }
    if (/^[a-z0-9_-]+$/i.test(s)) return el.tagName.toLowerCase() === s.toLowerCase();
    return false;
  }

  function matchesSelector(el, selector) {
    const groups = selector.split(",").map((g) => g.trim()).filter(Boolean);
    return groups.some((group) => {
      const tokens = group.split(/\s+/).filter(Boolean);
      if (tokens.length === 1) return matchesSimple(el, tokens[0]);
      if (!matchesSimple(el, tokens[tokens.length - 1])) return false;
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      while (cur && ti >= 0) {
        if (matchesSimple(cur, tokens[ti])) ti -= 1;
        cur = cur.parentElement;
      }
      return ti < 0;
    });
  }

  function notifyMutation(record) {
    observerRecords.push(record);
    if (activeObserver) {
      activeObserver._enqueue(record);
    }
  }

  class MockElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || "DIV").toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this._text = "";
      this.style = {};
      this._listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const cur = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => cur.add(c));
          this.className = [...cur].join(" ");
        },
        remove: (...cls) => {
          const cur = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => cur.delete(c));
          this.className = [...cur].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    get id() { return this.attrs.get("id") || ""; }
    set id(v) { this.attrs.set("id", String(v)); }
    get className() { return this.attrs.get("class") || ""; }
    set className(v) { this.attrs.set("class", String(v)); }
    get title() { return this.attrs.get("title") || ""; }
    set title(v) { this.attrs.set("title", String(v)); }
    get isConnected() {
      let p = this;
      while (p) {
        if (p === doc.documentElement) return true;
        p = p.parentElement;
      }
      return false;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join(" ");
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? "");
    }
    get innerText() { return this.textContent; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) {
      const prev = this.attrs.get(k);
      this.attrs.set(k, String(v));
      if (this.isConnected && prev !== String(v)) {
        notifyMutation({ type: "attributes", target: this, attributeName: k, addedNodes: [], removedNodes: [] });
      }
    }
    removeAttribute(k) { this.attrs.delete(k); }
    contains(other) {
      let p = other;
      while (p) {
        if (p === this) return true;
        p = p.parentElement;
      }
      return false;
    }
    closest(sel) {
      let p = this;
      while (p) {
        if (matchesSelector(p, sel)) return p;
        p = p.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      if (this.isConnected) {
        notifyMutation({ type: "childList", target: this, addedNodes: [child], removedNodes: [] });
      }
      return child;
    }
    remove() {
      const p = this.parentElement;
      if (!p) return;
      const wasConnected = p.isConnected;
      const idx = p.children.indexOf(this);
      if (idx >= 0) p.children.splice(idx, 1);
      this.parentElement = null;
      if (wasConnected) {
        notifyMutation({ type: "childList", target: p, addedNodes: [], removedNodes: [this] });
      }
    }
    replaceWith(nextEl) {
      const p = this.parentElement;
      if (!p) return;
      if (nextEl.parentElement) nextEl.remove();
      const idx = p.children.indexOf(this);
      if (idx >= 0) {
        p.children[idx] = nextEl;
        nextEl.parentElement = p;
        this.parentElement = null;
        if (p.isConnected) {
          notifyMutation({ type: "childList", target: p, addedNodes: [nextEl], removedNodes: [this] });
        }
      }
    }
    insertAdjacentElement(pos, el) {
      if (el.parentElement) el.remove();
      if (pos === "afterbegin") {
        el.parentElement = this;
        this.children.unshift(el);
        if (this.isConnected) {
          notifyMutation({ type: "childList", target: this, addedNodes: [el], removedNodes: [] });
        }
        return el;
      }
      if (pos === "beforeend") return this.appendChild(el);
      const p = this.parentElement;
      if (!p) return el;
      const idx = p.children.indexOf(this);
      if (idx < 0) return el;
      el.parentElement = p;
      const insertIdx = pos === "beforebegin" ? idx : idx + 1;
      p.children.splice(insertIdx, 0, el);
      if (p.isConnected) {
        notifyMutation({ type: "childList", target: p, addedNodes: [el], removedNodes: [] });
      }
      return el;
    }
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, new Set());
      this._listeners.get(ev).add(fn);
    }
    removeEventListener(ev, fn) { this._listeners.get(ev)?.delete(fn); }
    cloneNode() {
      const c = new MockElement(this.tagName);
      c._text = this._text;
      return c;
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
  }

  const doc = {
    documentElement: new MockElement("html"),
    head: new MockElement("head"),
    body: new MockElement("body"),
    visibilityState: "visible",
    activeElement: null,
    _listeners: new Map(),
    createElement(tag) { return new MockElement(tag); },
    getElementById(id) { return this.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, new Set());
      this._listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { this._listeners.get(ev)?.delete(fn); },
  };
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  let observerFlushCount = 0;
  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._queue = [];
      this._filter = null;
      this._connected = false;
    }
    observe(_target, opts = {}) {
      this._connected = true;
      this._filter = Array.isArray(opts.attributeFilter) ? new Set(opts.attributeFilter) : null;
      activeObserver = this;
    }
    disconnect() {
      this._connected = false;
      if (activeObserver === this) activeObserver = null;
    }
    _enqueue(rec) {
      if (!this._connected) return;
      if (rec.type === "attributes" && this._filter && !this._filter.has(rec.attributeName)) return;
      this._queue.push(rec);
    }
    flush() {
      if (!this._queue.length) return 0;
      const batch = this._queue.splice(0);
      observerFlushCount += 1;
      this._cb(batch);
      return batch.length;
    }
  }

  let scheduledCount = 0;
  const scheduled = new Map();
  let nextTimerId = 1;
  const mockSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    scheduledCount += 1;
    scheduled.set(id, { fn, ms });
    return id;
  };
  const mockClearTimeout = (id) => { scheduled.delete(id); };
  const flushTimersByMaxDelay = (maxMs) => {
    let ran = 0;
    for (const [id, item] of [...scheduled.entries()]) {
      if (item.ms <= maxMs) {
        scheduled.delete(id);
        item.fn();
        ran += 1;
      }
    }
    return ran;
  };

  const liveSettings = {
    processBadgesEnabled: true,
    singleModeBadgesEnabled: true,
    handoffPlanExpandable: true,
    turnFooterEnabled: true,
    showSubagentTokens: true,
    ...settings,
  };

  const sandbox = {
    window: null,
    document: doc,
    Element: MockElement,
    MutationObserver: MockMutationObserver,
    AbortController,
    CSS: { escape: (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1") },
    setTimeout: mockSetTimeout,
    clearTimeout: mockClearTimeout,
    requestAnimationFrame: (fn) => mockSetTimeout(fn, 16),
    fetch: async () => ({
      ok: true,
      async json() {
        return {
          ok: true,
          providerSource: "prism-token-analytics",
          settings: { ...liveSettings },
          attribution,
        };
      },
    }),
    console,
    location: { pathname: `/c/${cid}` },
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  return {
    sandbox,
    doc,
    setSettings: (patch) => Object.assign(liveSettings, patch),
    createEl: (tag, attrs = {}, text = "") => {
      const el = new MockElement(tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      if (text) el.textContent = text;
      return el;
    },
    flushObserver: () => (activeObserver ? activeObserver.flush() : 0),
    flushRenderTimers: () => flushTimersByMaxDelay(300),
    getScheduledCount: () => scheduledCount,
    getObserverFlushCount: () => observerFlushCount,
    pendingRenderTimers: () => [...scheduled.values()].filter((t) => t.ms <= 300).length,
  };
}

test("orchestrator-lens-dom.js renders permanent step tags, subgroup pills, multi-handoffs & markdown headers idempotently with zero self-trigger loop", async () => {
  const cid = "conv-dom-perm-001";
  const attribution = {
    schemaVersion: "prism.v1",
    conversationId: cid,
    found: true,
    isSideQuestion: false,
    turns: [
      {
        turnIndex: 0,
        userStepIndex: 1,
        userPromptPreview: "Verify live AX window",
        userPromptFingerprint: "Verify live AX window",
        durationMs: 480000,
        mode: "dual",
        isDualMode: true,
        handoffs: [
          {
            handoffId: "t0-h0",
            stepIndex: 12,
            nextPhaseStartStep: 14,
            toolName: "enter_plan_mode",
            direction: "exec_to_plan_review",
            fromRole: "executor",
            fromModel: "Neon XHigh",
            toRole: "planner_review",
            toModel: "Carbon High",
            title: "Plan review request",
            fullText: "Full review reason body",
          },
          {
            handoffId: "t0-h1",
            stepIndex: 16,
            nextPhaseStartStep: 18,
            toolName: "exit_plan_mode",
            direction: "plan_to_exec",
            fromRole: "planner_review",
            fromModel: "Carbon High",
            toRole: "executor",
            toModel: "Neon XHigh",
            title: "Revised plan handoff",
            fullText: "Full revised plan body",
          },
        ],
        workBlocks: [
          {
            blockIndex: 0,
            stepRange: [10, 18],
            stepCount: 5,
            isDualInBlock: true,
            segments: [
              { role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)", stepCount: 2, stepRange: [10, 12], tokens: { total: 3000, inTok: 1000, cacheRead: 1800, outTok: 200 } },
              { role: "planner_review", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)", stepCount: 2, stepRange: [14, 16], tokens: { total: 4000, inTok: 1200, cacheRead: 2500, outTok: 300 } },
              { role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)", stepCount: 1, stepRange: [18, 18], tokens: { total: 2000, inTok: 500, cacheRead: 1400, outTok: 100 } },
            ],
            handoffs: [
              {
                handoffId: "t0-h0",
                stepIndex: 12,
                nextPhaseStartStep: 14,
                toolName: "enter_plan_mode",
                direction: "exec_to_plan_review",
                fromRole: "executor",
                fromModel: "Neon XHigh",
                toRole: "planner_review",
                toModel: "Carbon High",
                title: "Plan review request",
                fullText: "Full review reason body",
              },
              {
                handoffId: "t0-h1",
                stepIndex: 16,
                nextPhaseStartStep: 18,
                toolName: "exit_plan_mode",
                direction: "plan_to_exec",
                fromRole: "planner_review",
                fromModel: "Carbon High",
                toRole: "executor",
                toModel: "Neon XHigh",
                title: "Revised plan handoff",
                fullText: "Full revised plan body",
              },
            ],
            tokens: { total: 9000, inTok: 2700, cacheRead: 5700, outTok: 600 },
          },
        ],
        visibleResponses: [
          {
            responseIndex: 0,
            stepIndex: 20,
            role: "executor",
            modelLabel: "Neon XHigh",
            modelFull: "Gemini Neon (XHigh)",
            textFingerprint: "已完成 live AX 真机实测与无痕校验",
            handoff: null,
            tokens: { total: 1500, inTok: 300, cacheRead: 1000, outTok: 200 },
          },
        ],
        stepSpans: [
          { startStep: 10, endStep: 13, role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)" },
          { startStep: 14, endStep: 17, role: "planner_review", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)" },
          { startStep: 18, endStep: 25, role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)" },
        ],
        stepMeta: [
          { stepIndex: 10, endStep: 11, role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)", tokens: { total: 1500, inTok: 500, cacheRead: 900, outTok: 100 } },
          { stepIndex: 12, endStep: 13, role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)", tokens: { total: 1500, inTok: 500, cacheRead: 900, outTok: 100 } },
          { stepIndex: 14, endStep: 15, role: "planner_review", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)", tokens: { total: 2000, inTok: 600, cacheRead: 1250, outTok: 150 } },
          { stepIndex: 16, endStep: 17, role: "planner_review", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)", tokens: { total: 2000, inTok: 600, cacheRead: 1250, outTok: 150 } },
          { stepIndex: 18, endStep: 19, role: "executor", modelLabel: "Neon XHigh", modelFull: "Gemini Neon (XHigh)", tokens: { total: 2000, inTok: 500, cacheRead: 1400, outTok: 100 } },
        ],
        focusSpans: [
          {
            focusTitle: "已探索文件、已运行命令",
            startStep: 10,
            endStep: 19,
            roles: [
              { role: "executor", modelLabel: "Neon XHigh" },
              { role: "planner_review", modelLabel: "Carbon High" },
              { role: "executor", modelLabel: "Neon XHigh" },
            ],
          },
        ],
        footer: {
          isDualMode: true,
          mode: "dual",
          planner: { primaryModel: "Carbon High", primaryModelFull: "Gemini Carbon (High)", stepCount: 2, tokens: { total: 4000, inTok: 1200, cacheRead: 2500, outTok: 300 } },
          executor: { primaryModel: "Neon XHigh", primaryModelFull: "Gemini Neon (XHigh)", stepCount: 4, tokens: { total: 6500, inTok: 1800, cacheRead: 4200, outTok: 500 } },
          single: null,
          subagents: null,
          overall: { total: 10500, inTok: 3000, cacheRead: 6700, outTok: 800 },
        },
      },
    ],
  };

  const env = createMockDomEnv({ cid, attribution });
  const { doc, createEl } = env;

  // Build authentic Antigravity DOM with `step-plan-chip` (1/4 步) + collapsed subgroup + non-planner-response-text Markdown
  const viewEl = createEl("div", { "data-testid": "conversation-view", "data-cascade-id": cid });
  const userEl = createEl("div", { "data-testid": "user-message" });
  userEl.appendChild(createEl("div", { "data-testid": "user-message-content" }, "Verify live AX window"));
  const respEl = createEl("div", { "data-testid": "agent-response" });

  const workCard = createEl("div", { class: "relative" });
  const headerFlexBar = createEl("div", { class: "flex items-center" });
  const workedBtn = createEl("button", { "data-testid": "worked-for-collapsible", "aria-expanded": "true" }, "已工作 8m");
  const planChip = createEl("button", { "data-testid": "step-plan-chip" }, "1/4 步");
  headerFlexBar.appendChild(workedBtn);
  headerFlexBar.appendChild(planChip);
  workCard.appendChild(headerFlexBar);

  const scrollBox = createEl("div", { class: "overflow-y-auto" });
  const stepRowsWrap = createEl("div", { "data-step-rows": "true" });
  const subGroupWrap = createEl("div", { class: "subgroup-wrap" });
  const subGroupBtn = createEl("button", { "data-testid": "tool-group-collapsible", "aria-expanded": "false", "aria-label": "已探索文件、已运行命令" }, "已探索文件、已运行命令");
  subGroupWrap.appendChild(subGroupBtn);
  stepRowsWrap.appendChild(subGroupWrap);
  scrollBox.appendChild(stepRowsWrap);
  workCard.appendChild(scrollBox);
  respEl.appendChild(workCard);

  // Markdown visible response WITHOUT `data-testid="planner-response-text"` (real Antigravity layout!)
  const mdStep = createEl("div", { class: "px-2 py-1", "data-step-index": "20" });
  mdStep.appendChild(createEl("div", { "data-markdown-root": "true" }, "已完成 live AX 真机实测与无痕校验"));
  respEl.appendChild(mdStep);

  viewEl.appendChild(userEl);
  viewEl.appendChild(respEl);
  doc.body.appendChild(viewEl);

  const src = fs.readFileSync(DOM_JS_PATH, "utf8");
  const cleanupFns = [];
  env.sandbox.ctx = { onCleanup: (fn) => cleanupFns.push(fn) };
  vm.runInNewContext(src, env.sandbox);

  // Wait for initial async fetchAttributionOnce + flush initial render timer
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env.flushRenderTimers();

  // Phase A: Subgroup collapsed — subgroup pill + both handoff dividers (idempotent order) + Markdown header + footer
  const sgPillsA = subGroupBtn.querySelectorAll(".ag-prism-subgrp-pill");
  assert.equal(sgPillsA.length, 1);
  assert.equal(sgPillsA[0].classList.contains("relay"), true);
  assert.equal(subGroupWrap.classList.contains("ag-prism-step-guide-relay"), true);
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider").length, 2);
  assert.equal(mdStep.querySelectorAll(".ag-prism-resp-header").length, 1);
  assert.match(mdStep.querySelector(".ag-prism-resp-header").textContent, /执行 · Neon XHigh/);
  assert.equal(respEl.querySelectorAll(".ag-prism-turn-footer").length, 1);
  // Drawer host placed OUTSIDE horizontal flex header bar
  const drawerHost = workCard.querySelector('[data-ag-prism-key$=":drawerHost"]');
  assert.ok(drawerHost);
  assert.equal(drawerHost.parentElement, workCard);

  // Phase B: User expands secondary tool-group-collapsible and real step rows mount (including system-message-row)
  subGroupBtn.setAttribute("aria-expanded", "true");
  const innerList = createEl("div", { class: "subgroup-body" });
  const row10 = createEl("div", { class: "flex flex-row", "data-step-index": "10" }, "已思考 15s");
  const row13 = createEl("div", { class: "flex flex-row", "data-step-index": "13" }, "enter_plan_mode");
  const sysRow = createEl("div", { class: "flex flex-row", "data-step-index": "13" });
  sysRow.appendChild(createEl("div", { "data-testid": "system-message-row" }, "[plan review]"));
  const row14 = createEl("div", { class: "flex flex-row", "data-step-index": "14" }, "已思考 23s");
  const row17 = createEl("div", { class: "flex flex-row", "data-step-index": "17" }, "exit_plan_mode");
  const row18 = createEl("div", { class: "flex flex-row", "data-step-index": "18" }, "已分析 ax_offload_helper.swift");
  // Malformed data-step-index rows (empty, whitespace, non-numeric) MUST NEVER be treated as Step #0
  const emptyStepRow = createEl("div", { class: "flex flex-row", "data-step-index": "" }, "empty step attr");
  const blankStepRow = createEl("div", { class: "flex flex-row", "data-step-index": "   " }, "blank step attr");
  const nanStepRow = createEl("div", { class: "flex flex-row", "data-step-index": "abc" }, "nan step attr");
  // Duplicate stepIndex=20 inside expanded step-rows MUST NOT shadow external Markdown step 20 (C-01)
  const innerDupStep20 = createEl("div", { class: "flex flex-row", "data-step-index": "20" }, "inner echo 20");
  [row10, row13, sysRow, row14, row17, row18, emptyStepRow, blankStepRow, nanStepRow, innerDupStep20].forEach((r) => innerList.appendChild(r));
  subGroupWrap.appendChild(innerList);

  env.flushObserver();
  env.flushRenderTimers();

  // Every non-system inner operation row has exact role micro-tag & left guide bar
  assert.equal(row10.querySelector(".ag-prism-step-tag")?.textContent, "执行");
  assert.equal(row10.classList.contains("ag-prism-step-guide-exec"), true);
  assert.equal(row13.querySelector(".ag-prism-step-tag")?.textContent, "执行");
  assert.equal(sysRow.querySelector(".ag-prism-step-tag"), null);
  assert.equal(emptyStepRow.querySelector(".ag-prism-step-tag"), null);
  assert.equal(blankStepRow.querySelector(".ag-prism-step-tag"), null);
  assert.equal(nanStepRow.querySelector(".ag-prism-step-tag"), null);
  assert.equal(row14.querySelector(".ag-prism-step-tag")?.textContent, "复审");
  assert.equal(row14.classList.contains("ag-prism-step-guide-plan"), true);
  assert.equal(row17.querySelector(".ag-prism-step-tag")?.textContent, "复审");
  assert.equal(row18.querySelector(".ag-prism-step-tag")?.textContent, "执行");
  assert.equal(mdStep.querySelectorAll(".ag-prism-resp-header").length, 1);

  // Both handoff dividers now permanently sit directly below enter_plan_mode (13) and exit_plan_mode (17)
  const dividers = workCard.querySelectorAll(".ag-prism-handoff-divider");
  assert.equal(dividers.length, 2);
  assert.equal(dividers[0].previousElementSibling, row13);
  assert.equal(dividers[1].previousElementSibling, row17);

  // Phase C: Self-trigger & out-of-view mutation immunity — own writes & unrelated sidebar timers MUST schedule ZERO renders
  env.flushObserver();
  assert.equal(env.pendingRenderTimers(), 0, "own Prism UI mutations must never schedule another renderAll");
  const unrelatedSidebarBtn = createEl("button", { class: "sidebar-timer" }, "00:01");
  doc.body.appendChild(unrelatedSidebarBtn);
  unrelatedSidebarBtn.appendChild(createEl("span", {}, "00:02"));
  env.flushObserver();
  assert.equal(env.pendingRenderTimers(), 0, "out-of-view DOM mutations must not schedule redundant renders");

  // Phase D: 5 consecutive refreshes preserve exact DOM node references (strict idempotency, zero flicker)
  const snapRefs = {
    workRow: workCard.querySelector(".ag-prism-work-row"),
    tag10: row10.querySelector(".ag-prism-step-tag"),
    tag14: row14.querySelector(".ag-prism-step-tag"),
    div0: dividers[0],
    div1: dividers[1],
    mdHdr: mdStep.querySelector(".ag-prism-resp-header"),
    foot: respEl.querySelector(".ag-prism-turn-footer"),
  };
  for (let i = 0; i < 5; i += 1) {
    env.sandbox.__AGY_PRISM_BUS__.refresh();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    env.flushRenderTimers();
    env.flushObserver();
    assert.equal(env.pendingRenderTimers(), 0);
  }
  assert.equal(workCard.querySelector(".ag-prism-work-row"), snapRefs.workRow);
  assert.equal(row10.querySelector(".ag-prism-step-tag"), snapRefs.tag10);
  assert.equal(row14.querySelector(".ag-prism-step-tag"), snapRefs.tag14);
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider")[0], snapRefs.div0);
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider")[1], snapRefs.div1);
  assert.equal(mdStep.querySelector(".ag-prism-resp-header"), snapRefs.mdHdr);
  assert.equal(respEl.querySelector(".ag-prism-turn-footer"), snapRefs.foot);

  // Phase E: Open Layer 1 handoff drawer, then disable `handoffPlanExpandable` -> open drawer & drawerHost MUST be GC'd (C-02/FAIL-2)
  const planBtn = workCard.querySelector(".ag-prism-plan-btn");
  assert.ok(planBtn);
  for (const fn of planBtn._listeners.get("click") || []) fn({ stopPropagation() {} });
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-drawer").length, 1);
  env.setSettings({ handoffPlanExpandable: false });
  env.sandbox.__AGY_PRISM_BUS__.refresh();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env.flushRenderTimers();
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-drawer").length, 0);
  assert.equal(workCard.querySelectorAll('[data-ag-prism-key$=":drawerHost"]').length, 0);
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider").length, 0);
  env.setSettings({ handoffPlanExpandable: true });
  env.sandbox.__AGY_PRISM_BUS__.refresh();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env.flushRenderTimers();
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider").length, 2);

  // Phase F: Collapsing worked-for-collapsible cleans inner decorations while preserving outer badges
  workedBtn.setAttribute("aria-expanded", "false");
  stepRowsWrap.remove();
  env.flushObserver();
  env.flushRenderTimers();
  assert.equal(workCard.querySelectorAll(".ag-prism-work-row").length, 1);
  assert.equal(workCard.querySelectorAll(".ag-prism-step-tag").length, 0);
  assert.equal(workCard.querySelectorAll(".ag-prism-handoff-divider").length, 0);
  assert.equal(mdStep.querySelectorAll(".ag-prism-resp-header").length, 1);
  assert.equal(respEl.querySelectorAll(".ag-prism-turn-footer").length, 1);

  cleanupFns.forEach((fn) => fn());
  assert.equal(doc.querySelectorAll('[data-ag-prism-ui="1"]').length, 0);
});

test("orchestrator-lens-dom.js renders single-model work block pills, inner step tags, fallback work blocks & respects singleModeBadgesEnabled toggle", async () => {
  const cid = "conv-dom-single-001";
  const attribution = {
    schemaVersion: "prism.v1",
    conversationId: cid,
    found: true,
    isSideQuestion: false,
    turns: [
      {
        turnIndex: 0,
        userStepIndex: 1,
        userPromptPreview: "Complete full task under full access",
        userPromptFingerprint: "Complete full task under full access",
        durationMs: 180000,
        mode: "single",
        isDualMode: false,
        handoffs: [],
        // Intentionally empty workBlocks to also verify buildFallbackWorkBlock from stepMeta
        workBlocks: [],
        visibleResponses: [
          {
            responseIndex: 0,
            stepIndex: 8,
            role: "single",
            modelLabel: "Carbon High",
            modelFull: "Gemini Carbon (High)",
            textFingerprint: "文档重写与线上 CI 验证均已执行完毕",
            handoff: null,
            tokens: { total: 4200, inTok: 800, cacheRead: 3000, outTok: 400 },
          },
        ],
        stepSpans: [
          { startStep: 2, endStep: 10, role: "single", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)" },
        ],
        stepMeta: [
          { stepIndex: 2, endStep: 4, role: "single", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)", tokens: { total: 3200, inTok: 1000, cacheRead: 2000, outTok: 200 } },
          { stepIndex: 5, endStep: 7, role: "single", modelLabel: "Carbon High", modelFull: "Gemini Carbon (High)", tokens: { total: 3800, inTok: 1200, cacheRead: 2350, outTok: 250 } },
        ],
        focusSpans: [
          {
            focusTitle: "已探索",
            startStep: 2,
            endStep: 7,
            roles: [{ role: "single", modelLabel: "Carbon High" }],
          },
        ],
        footer: {
          isDualMode: false,
          mode: "single",
          planner: null,
          executor: null,
          single: { primaryModel: "Carbon High", primaryModelFull: "Gemini Carbon (High)", stepCount: 3, tokens: { total: 11200, inTok: 3000, cacheRead: 7350, outTok: 850 } },
          subagents: null,
          overall: { total: 11200, inTok: 3000, cacheRead: 7350, outTok: 850 },
        },
      },
    ],
  };

  const env = createMockDomEnv({ cid, attribution });
  const { doc, createEl } = env;

  const viewEl = createEl("div", { "data-testid": "conversation-view", "data-cascade-id": cid });
  const userEl = createEl("div", { "data-testid": "user-message" });
  userEl.appendChild(createEl("div", { "data-testid": "user-message-content" }, "Complete full task under full access"));
  const respEl = createEl("div", { "data-testid": "agent-response" });

  const workCard = createEl("div", { class: "relative" });
  const workedBtn = createEl("button", { "data-testid": "worked-for-collapsible", "aria-expanded": "true" }, "已工作 3m");
  workCard.appendChild(workedBtn);
  const stepRowsWrap = createEl("div", { "data-step-rows": "true" });
  const row2 = createEl("div", { class: "flex flex-row", "data-step-index": "2" }, "已运行 列出工作区与项目目录");
  const subWrap = createEl("div", { class: "subgroup-wrap" });
  const subBtn = createEl("button", { "data-testid": "tool-group-collapsible", "aria-expanded": "false", "aria-label": "已探索" }, "已探索");
  subWrap.appendChild(subBtn);
  stepRowsWrap.appendChild(row2);
  stepRowsWrap.appendChild(subWrap);
  workCard.appendChild(stepRowsWrap);
  respEl.appendChild(workCard);

  const mdStep = createEl("div", { class: "px-2 py-1", "data-step-index": "8" });
  mdStep.appendChild(createEl("div", { "data-markdown-root": "true" }, "文档重写与线上 CI 验证均已执行完毕"));
  respEl.appendChild(mdStep);

  viewEl.appendChild(userEl);
  viewEl.appendChild(respEl);
  doc.body.appendChild(viewEl);

  const src = fs.readFileSync(DOM_JS_PATH, "utf8");
  const cleanupFns = [];
  env.sandbox.ctx = { onCleanup: (fn) => cleanupFns.push(fn) };
  vm.runInNewContext(src, env.sandbox);

  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env.flushRenderTimers();

  // Single-model process badges mount cleanly with compact model label & neutral guide bar
  const workRow = workCard.querySelector(".ag-prism-work-row");
  assert.ok(workRow, "single-model work block row must mount");
  assert.match(workRow.textContent, /Carbon High \(2步\)/);
  assert.equal(row2.querySelector(".ag-prism-step-tag")?.textContent, "Carbon High");
  assert.equal(row2.classList.contains("ag-prism-step-guide-neutral"), true);
  assert.equal(subBtn.querySelector(".ag-prism-subgrp-pill")?.textContent, "Carbon High");
  assert.equal(subWrap.classList.contains("ag-prism-step-guide-neutral"), true);
  assert.equal(mdStep.querySelector(".ag-prism-resp-header")?.textContent.trim(), "Carbon High");
  assert.equal(respEl.querySelectorAll(".ag-prism-turn-footer").length, 1);

  // Toggling singleModeBadgesEnabled=false cleanly removes process badges & neutral guide bars while keeping turn footer
  env.setSettings({ singleModeBadgesEnabled: false });
  env.sandbox.__AGY_PRISM_BUS__.refresh();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  env.flushRenderTimers();

  assert.equal(workCard.querySelector(".ag-prism-work-row"), null);
  assert.equal(row2.querySelector(".ag-prism-step-tag"), null);
  assert.equal(row2.classList.contains("ag-prism-step-guide-neutral"), false);
  assert.equal(subWrap.classList.contains("ag-prism-step-guide-neutral"), false);
  assert.equal(mdStep.querySelector(".ag-prism-resp-header"), null);
  assert.equal(respEl.querySelectorAll(".ag-prism-turn-footer").length, 1);

  cleanupFns.forEach((fn) => fn());
});

test("prism-ctl.mjs install retires legacy chuanban-token-analytics, disables theme-patch auto-reinstall idempotently, and respects --keep-legacy-token-analytics", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-ctl-legacy-test-"));
  try {
    const pluginsDir = path.join(dir, "plugins");
    const userDir = path.join(dir, "theme-patch", "user");
    fs.mkdirSync(path.join(pluginsDir, "chuanban-token-analytics", "sidecars"), { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const legacyDir = path.join(pluginsDir, "chuanban-token-analytics");
    fs.writeFileSync(
      path.join(legacyDir, "plugin.json"),
      JSON.stringify({ name: "chuanban-token-analytics", version: "6.2.2" }, null, 2),
      "utf8"
    );
    fs.writeFileSync(path.join(legacyDir, "sidecars", "dummy.txt"), "legacy", "utf8");

    const customJs = path.join(userDir, "custom.js");
    fs.writeFileSync(customJs, "window.__keep_private__ = true;\n", "utf8");

    const themeCfgPath = path.join(userDir, "config.json");
    const origThemeCfg = {
      enabled: true,
      installedLocale: "zh-CN",
      modules: { i18n: true, tokenAnalytics: true, customJs: true },
      themeVars: { "--ag-chat-font-size": "15px" },
    };
    const origThemeRaw = JSON.stringify(origThemeCfg, null, 2) + "\n";
    fs.writeFileSync(themeCfgPath, origThemeRaw, "utf8");

    // 1. --keep-legacy-token-analytics leaves legacy plugin & theme-patch config untouched
    const keepOut = JSON.parse(
      execFileSync(
        process.execPath,
        [PRISM_CTL_PATH, "install", "--plugins-dir", pluginsDir, "--custom-js", customJs, "--keep-legacy-token-analytics"],
        { encoding: "utf8" }
      )
    );
    assert.equal(keepOut.ok, true);
    assert.equal(keepOut.legacyCleanup.skipped, true);
    assert.equal(fs.existsSync(legacyDir), true);
    assert.equal(JSON.parse(fs.readFileSync(themeCfgPath, "utf8")).modules.tokenAnalytics, true);

    // 2. Default install removes chuanban-token-analytics, backs up & disables theme-patch tokenAnalytics
    const run1 = JSON.parse(
      execFileSync(
        process.execPath,
        [PRISM_CTL_PATH, "install", "--plugins-dir", pluginsDir, "--custom-js", customJs],
        { encoding: "utf8" }
      )
    );
    assert.equal(run1.ok, true);
    assert.equal(run1.legacyCleanup.removedPluginDir, true);
    assert.equal(run1.legacyCleanup.pluginStatus, "removed");
    assert.equal(run1.legacyCleanup.themePatchTokenAnalyticsDisabled, true);
    assert.equal(run1.legacyCleanup.themeConfigStatus, "disabled");
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, "prism-token-analytics", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(pluginsDir, "orchestrator-lens", "plugin.json")), true);

    const bakPath = `${themeCfgPath}.prism-bak`;
    assert.equal(fs.existsSync(bakPath), true);
    assert.equal(fs.readFileSync(bakPath, "utf8"), origThemeRaw);

    const updatedCfg = JSON.parse(fs.readFileSync(themeCfgPath, "utf8"));
    assert.equal(updatedCfg.modules.tokenAnalytics, false);
    assert.equal(updatedCfg.modules.i18n, true);
    assert.equal(updatedCfg.modules.customJs, true);
    assert.deepEqual(updatedCfg.themeVars, origThemeCfg.themeVars);

    // 3. Repeated install is strictly idempotent and preserves original backup
    const run2 = JSON.parse(
      execFileSync(
        process.execPath,
        [PRISM_CTL_PATH, "install", "--plugins-dir", pluginsDir, "--custom-js", customJs],
        { encoding: "utf8" }
      )
    );
    assert.equal(run2.legacyCleanup.removedPluginDir, false);
    assert.equal(run2.legacyCleanup.pluginStatus, "not-present");
    assert.equal(run2.legacyCleanup.themePatchTokenAnalyticsDisabled, false);
    assert.equal(run2.legacyCleanup.themeConfigStatus, "already-disabled");
    assert.equal(fs.readFileSync(bakPath, "utf8"), origThemeRaw);

    // 4. Safety guard: refuses to delete a folder whose plugin.json declares a different plugin name
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "plugin.json"), JSON.stringify({ name: "unrelated-plugin" }), "utf8");
    const run3 = JSON.parse(
      execFileSync(
        process.execPath,
        [PRISM_CTL_PATH, "install", "--plugins-dir", pluginsDir, "--custom-js", customJs],
        { encoding: "utf8" }
      )
    );
    assert.equal(run3.legacyCleanup.removedPluginDir, false);
    assert.equal(run3.legacyCleanup.pluginStatus, "skipped-name-mismatch");
    assert.equal(fs.existsSync(legacyDir), true);

    // 5. Symlink guard (P-02): unlinks symlink without deleting target directory's plugin.json
    fs.rmSync(legacyDir, { recursive: true, force: true });
    const extTarget = path.join(dir, "external-legacy-repo");
    fs.mkdirSync(extTarget, { recursive: true });
    const extManifest = path.join(extTarget, "plugin.json");
    fs.writeFileSync(extManifest, JSON.stringify({ name: "chuanban-token-analytics" }), "utf8");
    fs.symlinkSync(extTarget, legacyDir, "dir");
    const run4 = JSON.parse(
      execFileSync(
        process.execPath,
        [PRISM_CTL_PATH, "install", "--plugins-dir", pluginsDir, "--custom-js", customJs],
        { encoding: "utf8" }
      )
    );
    assert.equal(run4.legacyCleanup.removedPluginDir, true);
    assert.equal(run4.legacyCleanup.pluginStatus, "removed-symlink");
    assert.throws(() => fs.lstatSync(legacyDir));
    assert.equal(fs.existsSync(extManifest), true, "external symlink target plugin.json MUST remain intact");

    // 6. Insiders path discovery (P-03): resolves antigravity-insiders config.json when stable is absent
    const fakeHome = path.join(dir, "fake-home");
    const insidersCfg = path.join(fakeHome, ".gemini", "antigravity-insiders", "theme-patch", "user", "config.json");
    fs.mkdirSync(path.dirname(insidersCfg), { recursive: true });
    fs.writeFileSync(insidersCfg, "{}", "utf8");
    assert.equal(resolveThemeConfigPath("", "", fakeHome), insidersCfg);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
