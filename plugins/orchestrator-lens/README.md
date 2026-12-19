# Orchestrator Lens

Real-time dual-model attribution UI plugin for Google Antigravity Orchestrator (`Planner` vs `Executor`), implementing `Prism Telemetry & Attribution Contract v1` (`prism.v1` and `prism.dom.v1`).

---

## Architecture and Vendored Fallback

`orchestrator-lens` (`sidecars/orchestrator_lens/main.mjs`) operates as an `attribution-consumer` on `127.0.0.1:18798` (configurable via `AGY_ORCHESTRATOR_LENS_PORT` or `--port`):
1. **Provider Discovery**: The backend queries `prism-token-analytics` (`127.0.0.1:18796/api/v1/conversations/:cid/turns`, configurable via `AGY_PRISM_TELEMETRY_PORT`) first so custom `tokenPricing` rules and telemetry remain unified across plugins (`providerSource: "prism-token-analytics"`).
2. **Self-Contained Fallback**: When `prism-token-analytics` is offline, disabled, or not installed, `orchestrator-lens` falls back to its vendored read-only `vendor/prism-core` engine (`providerSource: "builtin-fallback"`) without runtime errors.
3. **Persistent Settings**: User toggles are stored in `~/.gemini/antigravity/plugin_data/orchestrator-lens/settings.json` (overridable via `AGY_ORCHESTRATOR_LENS_DATA_DIR`) using atomic writes (`0o600`), without modifying `~/.gemini/config/config.json`.

Default settings (`DEFAULT_LENS_SETTINGS`):
- `processBadgesEnabled: true`
- `singleModeBadgesEnabled: true`
- `turnFooterEnabled: true`
- `handoffPlanExpandable: true`
- `showSubagentTokens: true`

---

## Chat-Stream Visualization (`chat-injector/orchestrator-lens-dom.js`)

When mounted into `theme-patch/user/custom.js` via `scripts/install-dom-hook.mjs`, the frontend renderer connects to `http://127.0.0.1:18798` (or `window.__AGY_PRISM_LENS_URL__`) and provides the following capabilities:

1. **Multi-View Container Isolation**: The renderer tracks active containers independently by `[data-cascade-id]` across `[data-testid="conversation-view"]`, `[data-testid="side-question-tab-conversation"]`, and `[data-testid="subagent-tab-conversation"]` (with single-view fallback to `/c/<cid>` when `data-cascade-id` is omitted and no side-question view exists).
2. **In-Place Incremental Reconciliation**: The renderer uses `data-ag-prism-key` and `data-ag-prism-sig` to update only changed elements and clears injected UI nodes when the Sidecar goes offline for three consecutive polls (`9000ms` per-poll timeout).
3. **Collapsed and Expanded Work Blocks**:
   - **Collapsed `[data-testid="worked-for-collapsible"]`**: Displays dual-tone relay pills (`Planner · <Model> (<N> steps) → Executor · <Model> (<M> steps)`) or compact single-model pills (`<Model> (<N> steps)`), and mounts expandable `exit_plan_mode` / `enter_plan_mode` Plan and review report drawers (adapting placement when `[data-testid="step-plan-chip"]` occupies a header flex bar).
   - **Expanded Work Blocks**: Adds per-row role or model micro-tags and left guide borders (`ag-prism-step-guide-plan`, `ag-prism-step-guide-exec`, `ag-prism-step-guide-relay`, `ag-prism-step-guide-neutral`) via native `data-step-index`, secondary `[data-testid="tool-group-collapsible"]` stage pills (`ag-prism-subgrp-pill`) resolved via contained steps or `focusSpans`, and inline handoff divider banners (`ag-prism-handoff-divider`) with drawers at every handoff boundary.
4. **Visible Response Headers and Per-Turn Footers**: The renderer mounts author role or model pills above `[data-testid="planner-response-text"]` and `[data-markdown-root]` on dual-model, switched, and single-model turns (single-model process badges can be toggled independently via `singleModeBadgesEnabled`), and appends a bottom `ag-prism-turn-footer` showing single-model or split dual-model totals plus separate `Subagents / Forks` accounting with hover tooltips.
5. **DOM Extension Bus**: The renderer exposes `window.__AGY_PRISM_BUS__` (`prism.dom.v1`) and `[data-prism-footer-slot="extra"]` slots.

---

## Bridge HTTP Endpoints (`127.0.0.1:18798`)

- `GET /api/health` — Returns bridge status, `providerOnline`, `activeContext`, and current `settings`.
- `GET /api/v1/capabilities` — Advertises `schemaVersion: "prism.v1"`, `role: "attribution-consumer"`, `providerUrl`, `providerOnline`, `activeContext`, `endpoints`, and `features`.
- `GET /api/v1/attribution` — Accepts `conversationId`, `force`, `focused`, and `activeCids`; tracks active window context and returns `ConversationAttributionV1` alongside `activeContext` and `settings`.
- `GET /api/v1/settings` and `POST /api/v1/settings` — Reads and updates display toggle flags (64 KB JSON body limit).
- `POST /api/yield` — Supports daemon-to-Sidecar port takeover.

All HTTP endpoints enforce `isTrustedLocalOrigin` CORS validation and return `403 { "ok": false, "error": "forbidden_origin" }` for untrusted origins. Sidecar views `/pane` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) and `/global` (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`) are declared in `sidecars/orchestrator_lens/sidecar.json`.

See [docs/PLUGIN_INTERFACE_SPEC.md](../../docs/PLUGIN_INTERFACE_SPEC.md) for complete schemas and bus APIs.
