# Prism Token Analytics

Read-only offline SQLite token analytics dashboard and `Prism Telemetry & Attribution Contract v1` (`prism.v1`) provider plugin for Google Antigravity.

> **Upstream Attribution**: Derived in part from **Chuanban Token Analytics v6.2.2** in [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) by **忒修斯的船板 (Anarcadia)** under the MIT License. See root [LICENSE](../../LICENSE) and [NOTICE](../../NOTICE) for complete attribution details.

---

## Core Capabilities

- **Isolated Plugin Namespace**: The plugin uses the identifier `prism-token-analytics` so installations do not collide with upstream `chuanban-token-analytics`.
- **Multi-Container Read-Only Scanning**: The reader scans `~/.gemini/antigravity` (`stable`), `~/.gemini/antigravity-insiders` (`insiders`), and `~/.gemini/antigravity-cli` (`cli`) with incremental mtime/size (`-wal`-aware) caching, performing zero writes and zero network calls.
- **26-Week Activity and Multi-Dimensional Breakdown**: The dashboard provides a 26-week contribution heatmap, a 14-day bar chart, KPI summary cards, and breakdown tables by model, shared quota pool (`Gemini`, `Claude`, `Argon`), scenario (`tools`, `chat`, `planning`, `subagent`, `memory`, `internal`), project, and conversation tree.
- **Subagent Forest, Worktree Forks, and `/btw` Deduplication**:
  - `buildConversationForest` constructs a cycle-safe single-parent conversation forest that aggregates nested subagent and workflow token usage.
  - `readForkJobs` and `parseWorktreePath` attribute Session-Mesh Git Worktree forks (`<repo>-mf-<jobId>`) back to their canonical repository and parent conversation.
  - `/btw` side-question trajectories (`trajectoryType === 22`) exclude inherited parent steps up to `forkStepIdx`.
- **Host Configuration Sync**: `readHostPatchConfig` reads custom `tokenPricing` rules and language settings (`uiLang` and `modules.i18n`) from `theme-patch/user/config.json` without modifying host files.

---

## `Prism v1` Telemetry Provider API (`127.0.0.1:18796`)

When running as an official Antigravity Sidecar (`ANTIGRAVITY_SIDECAR_WEB_PORT`) or standalone daemon (`--daemon` or `--standalone`), the backend (`sidecars/token_analytics/main.mjs`) binds `127.0.0.1:18796` (configurable via `AGY_PRISM_TELEMETRY_PORT` or `--port`) and serves the following routes:

- `GET /api/health` — Returns runtime health, detected Antigravity containers, effective UI language, and Node.js version.
- `GET /api/v1/capabilities` — Advertises `schemaVersion: "prism.v1"`, `role: "telemetry-provider"`, supported endpoints, and active features.
- `GET /api/analytics` and `GET /api/v1/analytics` — Returns the global analytics payload supporting `scope`, `range`, `days`, `date`, `pool`, `model`, `project`, `conversationId`, and `force`.
- `GET /api/v1/conversations/:cid/turns` and `GET /api/v1/turns?conversationId=<cid>` — Returns per-turn Orchestrator dual-model attribution (`ConversationAttributionV1`), supporting optional `force=1`.
- `GET /api/v1/pricing` — Returns active custom `tokenPricing` rules and pricing source (`custom-host-config` or `builtin-default`).
- `POST /api/yield` — Allows the host Sidecar to take over the loopback port from an earlier `--daemon` instance.

All endpoints enforce `isTrustedLocalOrigin` CORS validation and return HTTP `403 { "ok": false, "error": "forbidden_origin" }` for untrusted `Origin` headers. Supported environment variables include `AG_TA_GEMINI_ROOT`, `AG_TA_FORK_JOBS_PATH`, `AG_TA_HOST_CONFIG_PATH`, and `AGY_PRISM_TELEMETRY_PORT`.

---

## Sidecar Views

Defined in `sidecars/token_analytics/sidecar.json`:
- `/pane` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)
- `/global` (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`)

See [docs/PLUGIN_INTERFACE_SPEC.md](../../docs/PLUGIN_INTERFACE_SPEC.md) for complete schemas.
