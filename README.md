# Antigravity Prism

[![Node](https://img.shields.io/badge/node-%3E%3D22.13%20(zero%20npm%20deps)-339933.svg)](https://nodejs.org/)
[![Contract](https://img.shields.io/badge/contract-prism.v1-0b5ea8.svg)](docs/PLUGIN_INTERFACE_SPEC.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Language**: **English** · **[简体中文 (README.zh-CN.md)](README.zh-CN.md)**

**Antigravity Prism** is an open-source, read-only, zero-dependency observability suite for Google Antigravity. The suite attributes Orchestrator dual-model workflows to explicit **Planner** and **Executor** roles across native Sidecar panels and the live chat stream. Because all telemetry is computed offline from local conversation SQLite databases and transcript logs, the suite consumes zero prompt tokens and introduces zero prompt-cache invalidation.

---

## Architecture and Decoupled Plugins

Antigravity Prism ships two native Sidecar plugins and a standalone chat-stream DOM renderer unified by the versioned **[Prism Telemetry & Attribution Contract v1](docs/PLUGIN_INTERFACE_SPEC.md)** (`prism.v1` and `prism.dom.v1`):

1. **`prism-token-analytics`** (Telemetry Provider · `127.0.0.1:18796`)
   - The provider scans local conversation SQLite databases in read-only mode to produce a 26-week activity heatmap, model/pool/scenario/project breakdowns, a multi-level subagent forest (`buildConversationForest`), Session-Mesh Git Worktree/Fork attribution (`readForkJobs`, `parseWorktreePath`), and `/btw` side-question deduplication (`forkStepIdx`).
   - It exposes local loopback `/api/v1/*` endpoints for global analytics, custom host pricing synchronization, and per-turn dual-model attribution.

2. **`orchestrator-lens`** (Dual-Model Attribution Consumer · `127.0.0.1:18798`)
   - The consumer queries `prism-token-analytics` on `127.0.0.1:18796` first so all Prism plugins share one pricing and accounting baseline. When `prism-token-analytics` is disabled or absent, the backend falls back to its vendored read-only `vendor/prism-core` engine without runtime errors.
   - It provides a native Sidecar panel displaying an active session switcher, Planner/Executor/Subagent totals, a per-turn collaboration timeline, and display toggles persisted to `~/.gemini/antigravity/plugin_data/orchestrator-lens/settings.json`.

3. **Live Chat-Stream DOM Renderer** (`chat-injector/orchestrator-lens-dom.js`)
   - **Multi-View Container Isolation**: The renderer isolates concurrent conversation containers by `[data-cascade-id]` across `[data-testid="conversation-view"]`, `[data-testid="side-question-tab-conversation"]`, and `[data-testid="subagent-tab-conversation"]`. In single-view layouts where `[data-testid="conversation-view"]` omits `data-cascade-id` and no side-question container is present, the renderer resolves the conversation ID from `/c/<cid>` while ignoring multi-pane `+` composite URLs.
   - **In-Place Incremental Reconciliation**: Injected DOM nodes are keyed by `data-ag-prism-key` and `data-ag-prism-sig` so only modified badges or footers are updated in place and stale nodes are garbage-collected per view.
   - **Collapsed Work Blocks**: The renderer attaches dual-tone relay pills (`Planner · <Model> (<N> steps) → Executor · <Model> (<M> steps)`) or compact single-model pills (`<Model> (<N> steps)`) next to `[data-testid="worked-for-collapsible"]`, adapts drawer placement when `[data-testid="step-plan-chip"]` occupies a header flex bar, and mounts clickable `exit_plan_mode` and `enter_plan_mode` drawers.
   - **Expanded Work Blocks**: The renderer annotates inner operation rows via native `data-step-index` with compact role or model micro-tags and left guide borders (`ag-prism-step-guide-plan`, `ag-prism-step-guide-exec`, `ag-prism-step-guide-relay`, `ag-prism-step-guide-neutral`). Secondary `[data-testid="tool-group-collapsible"]` headers receive stage pills (`ag-prism-subgrp-pill`) resolved from contained steps or from `focusSpans` and adjacent step bounds when collapsed. Every handoff boundary in the block mounts an inline divider banner (`ag-prism-handoff-divider`) with an expandable Plan or review report drawer.
   - **External Visible Responses and Per-Turn Footers**: The renderer mounts author role or model pills above `[data-testid="planner-response-text"]` and `[data-markdown-root]` blocks across dual-model, model-switched, and single-model turns (single-model process badges can be toggled via `singleModeBadgesEnabled`). At the bottom of every turn, it appends `ag-prism-turn-footer` detailing single-model or split dual-model (`Planner` and `Executor`) totals plus separate `Subagents / Forks` accounting with hover breakdowns.
   - **Frontend Extension Bus**: The renderer registers `window.__AGY_PRISM_BUS__` (`prism.dom.v1`) and `[data-prism-footer-slot="extra"]` slots for downstream UI extensions.

---

## Installation and Lifecycle Management

### Requirements

- **Node.js `>= 22.13`**: The suite uses built-in `node:sqlite` and `node:test`, requiring no external `npm install`.
- **Google Antigravity**: Supported on macOS, Linux, and Windows across Stable, Insiders, and CLI containers.
- **Optional Chat-Stream Hook Entrypoint**: Live chat-stream badges require a host `theme-patch/user/custom.js` entrypoint such as [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch). Without this entrypoint, both Sidecar panels operate standalone.

### Install

```bash
git clone https://github.com/TrustedInstaller64/antigravity-prism.git
cd antigravity-prism
node scripts/prism-ctl.mjs install --start-daemons
```

When `install` runs, `scripts/prism-ctl.mjs` executes the following sequence:
- It synchronizes `packages/prism-core/*` into each plugin's `vendor/prism-core/` directory and copies both plugin bundles into `~/.gemini/config/plugins/`.
- It idempotently injects the bounded `/* === ANTIGRAVITY-PRISM-DOM-HOOK:START === */` ... `/* === ANTIGRAVITY-PRISM-DOM-HOOK:END === */` block into `theme-patch/user/custom.js`, saving a `.prism-bak` backup before the first edit and preserving all surrounding user code.
- It removes duplicate legacy `chuanban-token-analytics` from the plugins directory (if the target is a symbolic link, only the link itself is unlinked without deleting target files) and sets `modules.tokenAnalytics: false` in `theme-patch/user/config.json` after creating a `.prism-bak` backup. Pass `--keep-legacy-token-analytics` to retain both installations side by side.
- It never reads or modifies `~/.gemini/config/config.json`. Enable `prism-token-analytics` and `orchestrator-lens` in Antigravity **Customizations -> Plugins**.

### CLI Reference (`scripts/prism-ctl.mjs`)

| Subcommand | Behavior |
| :--- | :--- |
| `install` | The command syncs `prism-core`, installs both plugins, installs the DOM hook (unless `--no-dom-hook` is set), retires legacy `chuanban-token-analytics` (unless `--keep-legacy-token-analytics` is set), and optionally starts daemons (`--start-daemons`). |
| `uninstall` | The command stops running daemons via `POST /api/yield`, removes the bounded DOM hook block from `custom.js`, and deletes both plugin directories from `--plugins-dir`. |
| `status` / `doctor` | The command outputs Node.js version, plugin installation state, DOM hook status, legacy conflict state, and live daemon/Sidecar capabilities on `:18796` and `:18798`. |
| `start-daemons` | The command spawns detached `--daemon` processes for installed plugins when their ports are not active. |
| `stop-daemons` | The command sends `POST /api/yield` to `:18796` and `:18798` to shut down active background daemons. |

Supported CLI flags:
- `--no-dom-hook`: Skips modifying `custom.js` during `install`.
- `--start-daemons`: Starts background daemons immediately after `install`.
- `--keep-legacy-token-analytics`: Preserves existing `chuanban-token-analytics` and leaves `modules.tokenAnalytics` unchanged.
- `--plugins-dir <dir>`: Overrides the target plugins directory (default: `~/.gemini/config/plugins`).
- `--custom-js <path>`: Overrides the target `custom.js` file path for the DOM hook.
- `--theme-config <path>`: Overrides the target `theme-patch/user/config.json` file path.

---

## Inter-Plugin Contract (`prism.v1`)

Full data schemas, HTTP route contracts, origin allowlist rules, and DOM bus interfaces are specified in **[docs/PLUGIN_INTERFACE_SPEC.md](docs/PLUGIN_INTERFACE_SPEC.md)**:
- **Layer 1 (ESM)**: `packages/prism-core/index.mjs` exports 4 constants and 21 functions/dictionaries.
- **Layer 2 (Loopback HTTP)**: `127.0.0.1:18796` (provider) and `127.0.0.1:18798` (consumer bridge), protected by `isTrustedLocalOrigin` CORS validation.
- **Layer 3 (Frontend DOM Bus)**: `window.__AGY_PRISM_BUS__` (`prism.dom.v1`).

---

## Credits and License (MIT)

Antigravity Prism is licensed under the **MIT License** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

`prism-token-analytics` and `packages/prism-core/sqlite_reader.mjs` derive from **Chuanban Token Analytics v6.2.2** in [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) by **忒修斯的船板 (Anarcadia)** under the MIT License.

| Component Area | Upstream `v6.2.2` (Anarcadia) | Antigravity Prism Extensions |
| :--- | :--- | :--- |
| SQLite and Protobuf Engine | Read-only `node:sqlite`, zero-copy varint decoder, `SLUG_LABELS`, offline pricing table | Multi-level `buildConversationForest`, Session-Mesh Worktree/Fork attribution (`readForkJobs`, `parseWorktreePath`), `/btw` `forkStepIdx` deduplication |
| Orchestrator Attribution | Session-level planning scenario classification | Per-turn state machine (`turn_attribution.mjs`), `workBlocks`/`visibleResponses`/`stepSpans`/`stepMeta`/`focusSpans` alignment, streaming `transcript_full.jsonl` handoff extraction |
| Inter-Plugin Contract | Standalone Sidecar dashboard | Versioned `prism.v1` ESM/HTTP/DOM Bus architecture, provider discovery with vendored fallback, isolated `prism-token-analytics` namespace |
| Chat-Stream DOM UI | — | Multi-view isolated `orchestrator-lens-dom.js`, 3-layer step/subgroup/handoff rendering, per-turn split footers, idempotent `install-dom-hook.mjs` |

---

## Verification

```bash
node scripts/sync-core.mjs --check
node --test tests/*.test.mjs
node scripts/privacy-audit.mjs
```
