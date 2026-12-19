# Antigravity Prism

[![Node](https://img.shields.io/badge/node-%3E%3D22.13%20(zero%20npm%20deps)-339933.svg)](https://nodejs.org/)
[![Contract](https://img.shields.io/badge/contract-prism.v1-0b5ea8.svg)](docs/PLUGIN_INTERFACE_SPEC.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Language**: **English** · **[简体中文 (README.zh-CN.md)](README.zh-CN.md)**

**Antigravity Prism** is an open-source, strictly read-only, zero-dependency observability suite for Google Antigravity that refracts Orchestrator dual-model workflows into clear **Planner** vs **Executor** attribution—both inside the live chat stream and in native Sidecar panels—with zero prompt-token overhead and zero prompt-cache disruption.

---

## Included Plugins & Modular Architecture

Antigravity Prism ships two decoupled native UI plugins built around a shared, versioned inter-plugin contract (**[Prism Telemetry & Attribution Contract v1](docs/PLUGIN_INTERFACE_SPEC.md)**):

1. **`prism-token-analytics`** (Telemetry Provider · `127.0.0.1:18796`)
   - Enhanced local read-only SQLite Token Analytics dashboard (26-week heatmap, model/pool/scenario/project breakdown, multi-level subagent forest, Session-Mesh Worktree/Fork attribution, and `/btw` side-question deduplication).
   - Exposes standard `/api/v1/*` telemetry and per-turn attribution endpoints for `orchestrator-lens` and any future Antigravity observability plugin.
2. **`orchestrator-lens`** (Dual-Model Attribution Consumer · `127.0.0.1:18798`)
   - Consumes `prism-token-analytics` over `Prism v1` when available, and seamlessly falls back to its vendored read-only `prism-core` engine with **zero crashes** if `prism-token-analytics` is disabled or not installed.
   - Provides a native Sidecar panel (live Planner ↔ Executor timeline, expandable Plan viewer, and independent toggles) plus a pure, idempotent chat-stream DOM renderer (`chat-injector/orchestrator-lens-dom.js`):
     - **Collapsed `Worked for ...` blocks**: Dual-tone relay pills (`Planner · Carbon High (21 steps) → Executor · Neon XHigh (1 step)`) with one-click expandable `exit_plan_mode` / `enter_plan_mode` Plan & Review Report drawers.
     - **Expanded blocks**: Inline handoff divider banners and subtle role color guides.
     - **Visible responses**: Compact author role pills above each `planner-response-text` block (hidden on ordinary single-model turns to preserve native calm).
     - **Per-turn bottom token footer**: Displays single-model or split dual-model (`Planner` + `Executor`) total tokens—plus separate `Subagents / Forks` accounting—with hover breakdown (fresh input, cache hit rate, output/thinking tokens, reference cost estimate).
     - **Extensible Frontend Bus**: Exposes `window.__AGY_PRISM_BUS__` (`prism.dom.v1`) and reserved `[data-prism-footer-slot="extra"]` DOM slots so future plugins can mount custom widgets cleanly.

---

## Quick Start

### Requirements
- **Node.js `>= 22.13`** (uses built-in `node:sqlite` and `node:test`, zero third-party `npm install` needed).
- **Google Antigravity** (macOS / Linux / Windows).
- *Optional for live main chat-stream badges*: [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) (`user/custom.js` extension hook). Without it, both plugins' Sidecar panels still work 100% standalone.

### Install
```bash
git clone https://github.com/TrustedInstaller64/antigravity-prism.git
cd antigravity-prism
node scripts/prism-ctl.mjs install --start-daemons
```
- Copies self-contained `prism-token-analytics` and `orchestrator-lens` bundles into `~/.gemini/config/plugins/`.
- Idempotently appends a strictly bounded `START/END` hook block to `~/.gemini/antigravity/theme-patch/user/custom.js` (never touches your existing customizations, creates a `.prism-bak` backup first).
- Automatically retires duplicate legacy `chuanban-token-analytics` from `~/.gemini/config/plugins/` and idempotently sets `modules.tokenAnalytics: false` in `~/.gemini/antigravity/theme-patch/user/config.json` (saving a `.prism-bak` backup first) so theme-patch updates will not silently re-deploy the outdated bundled plugin. Pass `--keep-legacy-token-analytics` if you intentionally want both installed side by side.
- Enable both plugins in Antigravity **Customizations -> Plugins** (`prism-token-analytics` and `orchestrator-lens`).

### Check Status & Uninstall
```bash
node scripts/prism-ctl.mjs status
node scripts/prism-ctl.mjs uninstall
```

---

## Inter-Plugin Contract (`prism.v1`)

See **[docs/PLUGIN_INTERFACE_SPEC.md](docs/PLUGIN_INTERFACE_SPEC.md)** for full schemas and extension examples across all 3 layers:
- **Layer 1 (ESM)**: `packages/prism-core/index.mjs` (`computeAnalytics`, `computeConversationAttribution`, `resolveModelPricing`, etc.)
- **Layer 2 (Local Loopback HTTP)**: `/api/v1/capabilities`, `/api/v1/analytics`, `/api/v1/conversations/:cid/turns`, `/api/v1/pricing`, `/api/v1/attribution`, `/api/v1/settings`
- **Layer 3 (Frontend DOM Bus)**: `window.__AGY_PRISM_BUS__` (`getSnapshot`, `getTurn`, `subscribe`, `registerFooterWidget`)

---

## Credits & Upstream Attribution (MIT License)

This project is licensed under the **MIT License** ([LICENSE](LICENSE) · [NOTICE](NOTICE)).

`prism-token-analytics` and `packages/prism-core/sqlite_reader.mjs` build upon **Chuanban Token Analytics v6.2.2** from [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) by **忒修斯的船板 (Anarcadia)** (MIT License):

| Area | Upstream `v6.2.2` (Anarcadia) | Antigravity Prism Enhancements |
| :--- | :--- | :--- |
| SQLite & Protobuf reader | Read-only `node:sqlite`, zero-copy varint decoder, `SLUG_LABELS`, offline pricing baseline | Multi-level `buildConversationForest`, Session-Mesh Worktree/Fork attribution (`readForkJobs`, `parseWorktreePath`), `/btw` `forkStepIdx` deduplication |
| Orchestrator attribution | Session-level planning scenario tag | Per-turn state machine (`turn_attribution.mjs`), 1:1 `workBlocks`/`visibleResponses` alignment, streaming `transcript_full.jsonl` handoff Plan/Report extraction |
| Inter-plugin contract | Standalone Sidecar dashboard | Versioned `prism.v1` HTTP/ESM/DOM Bus architecture, provider discovery with zero-crash fallback, independent `prism-token-analytics` namespace |
| Live chat-stream UI | — | Pure `orchestrator-lens-dom.js` 3-layer badges, handoff Plan drawers, per-turn split token footers, idempotent `install-dom-hook.mjs` |

---

## Development & Verification
```bash
node scripts/sync-core.mjs --check
node --test tests/*.test.mjs
node scripts/privacy-audit.mjs
```
