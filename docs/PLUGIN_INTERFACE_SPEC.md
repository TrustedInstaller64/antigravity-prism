# Prism Inter-Plugin Interface Specification (`prism.v1`)

> Version: `1.0.0` (`schemaVersion: "prism.v1"`, DOM Bus `version: "prism.dom.v1"`)
> Scope: Standardized interfaces across `packages/prism-core`, `prism-token-analytics` (Telemetry Provider), `orchestrator-lens` (Dual-Model Attribution Consumer), and downstream Antigravity observability plugins.

---

## 1. Design Principles

1. **Decoupled Provider Discovery with Vendored Fallback**:
   Consumers SHOULD query the local `prism-token-analytics` provider over loopback HTTP (`127.0.0.1:18796`) first so every plugin shares one authoritative pricing and accounting baseline. When the provider is offline or absent, consumers MUST fall back cleanly to their vendored `prism-core` engine without throwing unhandled errors.
2. **Strict Read-Only Telemetry**:
   All core readers and sidecars MUST operate strictly read-only on local Antigravity SQLite trajectory databases (`conversations/*.db`, `conversation_summaries.db`) and transcript logs (`transcript.jsonl`, `transcript_full.jsonl`). Implementations make zero external network requests, read zero credentials, and never mutate `~/.gemini/config/config.json` or conversation databases.
3. **Additive Backward Compatibility**:
   Within major contract `prism.v1`, existing response keys and schema fields MUST NOT be renamed or removed; new capabilities MUST be advertised additively via `/api/v1/capabilities` and optional fields.

---

## 2. Topology, Loopback Ports, and Lifecycle Takeover

| Component | Plugin ID | Role | Default Address | Port Override Env |
| :--- | :--- | :--- | :--- | :--- |
| Global Telemetry and Per-Turn Provider | `prism-token-analytics` | `telemetry-provider` | `127.0.0.1:18796` | `AGY_PRISM_TELEMETRY_PORT` |
| Dual-Model Attribution and DOM Bridge | `orchestrator-lens` | `attribution-consumer` | `127.0.0.1:18798` | `AGY_ORCHESTRATOR_LENS_PORT` |

Additional environment overrides recognized by the sidecars:
- `AG_TA_GEMINI_ROOT`: Overrides the root `~/.gemini` directory scanned for Antigravity containers (`stable`, `insiders`, `cli`).
- `AG_TA_FORK_JOBS_PATH`: Overrides `~/.gemini/session-mesh/state/fork-jobs.json`.
- `AG_TA_HOST_CONFIG_PATH`: Overrides `theme-patch/user/config.json` lookup for `tokenPricing` and `uiLang` / `modules.i18n`.
- `AGY_ORCHESTRATOR_LENS_DATA_DIR` (`orchestrator-lens` only): Overrides `~/.gemini/antigravity/plugin_data/orchestrator-lens`.

### Dual-Stack Sidecar Takeover Protocol

- **Daemon and Standalone Modes**: When started with `--daemon`, the HTTP server sets `allowYield: true` and handles `POST /api/yield` by returning `200 { "ok": true, "yielding": true }` and shutting down after `40ms`. In `--standalone` mode, `allowYield` is `false`.
- **Sidecar Takeover**: When Antigravity launches the official Sidecar (`ANTIGRAVITY_SIDECAR_WEB_PORT` set without `--daemon` or `--standalone`), `listenWithTakeover` catches `EADDRINUSE`, sends `POST /api/yield` to the existing daemon on `127.0.0.1:<port>`, and retries binding up to 6 times (`120ms` intervals). Once owned by the Sidecar, `POST /api/yield` returns `409 { "ok": false, "yielding": false, "reason": "sidecar-owner" }`.
- **Self-Retire on In-Place Update**: Both sidecars poll mtime/size signatures of their entrypoints and vendored `prism-core` modules every `3000ms` and exit cleanly (`process.exit(0)`) once file updates settle (`>= 250ms`) so Antigravity respawns the updated code.

---

## 3. Core Data Schemas (`prism.v1`)

### 3.1 `TokenBucket`

```ts
interface TokenBucket {
  inTok: number;        // Uncached fresh input tokens
  cacheRead: number;    // Prompt-cache read tokens
  outTok: number;       // Total output tokens (includes thinkTok)
  thinkTok: number;     // Thinking/reasoning subset of outTok (0 in transcript-only fallback)
  respTok: number;      // Visible response subset of outTok
  total: number;        // inTok + cacheRead + outTok
  billable: number;     // inTok + outTok
  cacheHitRate: number; // cacheRead / (inTok + cacheRead), rounded to 4 decimals (0..1)
  costUsd: number;      // Offline reference API cost estimate in USD, rounded to 6 decimals
  calls: number;        // Aggregated model invocation count
}
```

### 3.2 `ConversationAttributionV1` and Sub-Structures

Returned by `computeConversationAttribution(cid, opts)` (ESM), `GET :18796/api/v1/conversations/:cid/turns`, `GET :18796/api/v1/turns`, and inside `attribution` from `GET :18798/api/v1/attribution`:

```ts
type AttributionRole = "planner" | "executor" | "planner_review" | "single";
type TurnMode = "dual" | "single" | "switched";

interface ConversationAttributionV1 {
  schemaVersion: "prism.v1";
  conversationId: string;
  found: boolean;
  error?: "invalid_conversation_id";
  container?: "stable" | "insiders" | "cli" | "none" | "unknown";
  dataSource?: "sqlite+transcript" | "transcript-only" | "sqlite-only" | "none";
  pricingSource?: "custom-host-config" | "builtin-default";
  isSideQuestion?: boolean;
  forkParentId?: string;
  forkStepIdx?: number;
  updatedAt?: string; // ISO-8601
  summary: {
    totalTurns: number;
    dualModeTurns: number;
    singleModeTurns: number;
    switchedTurns: number;
    totals: {
      planner: TokenBucket;
      executor: TokenBucket;
      single: TokenBucket;
      subagents: TokenBucket;
      overall: TokenBucket;
    };
  };
  turns: TurnAttributionV1[];
}

interface TurnAttributionV1 {
  turnIndex: number;
  userStepIndex: number;
  userPromptPreview: string;
  userPromptFingerprint: string; // Normalized prefix (max 48 chars) for DOM alignment
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number;
  mode: TurnMode;
  isDualMode: boolean;
  phases: PhaseSegmentV1[];
  handoffs: HandoffEventV1[];
  workBlocks: WorkBlockV1[];            // Aligned with [data-testid="worked-for-collapsible"]
  visibleResponses: VisibleResponseV1[]; // Aligned with external visible response blocks
  stepSpans: StepSpanV1[];              // Contiguous role/model spans covering trailing tool-result steps
  stepMeta: StepMetaV1[];               // Per-step bounds and token buckets for individual DOM rows
  focusSpans: FocusSpanV1[];            // Grouped `update_focus` spans for collapsed tool groups
  footer: TurnFooterV1;
}

interface ModelSummaryV1 {
  slug: string;
  label: string;
  shortLabel: string;
  steps: number;
  tokens: TokenBucket;
}

interface PhaseSegmentV1 {
  phaseId: string;
  role: AttributionRole;
  primaryModelLabel: string;
  primaryModelFull: string;
  stepRange: [number, number];
  stepCount: number;
  durationMs: number;
  models: ModelSummaryV1[];
  tokens: TokenBucket;
}

interface HandoffEventV1 {
  handoffId: string;
  stepIndex: number;
  toolName: "exit_plan_mode" | "enter_plan_mode";
  direction: "plan_to_exec" | "exec_to_plan_review";
  fromRole: AttributionRole;
  fromModel: string;
  fromModelFull: string;
  toRole: "executor" | "planner_review";
  toModel: string;
  toModelFull: string;
  nextPhaseStartStep: number | null; // Step index of the first post-handoff step, or null if trailing
  title: string;
  fullText: string; // Full plan or review reason (capped at 96,000 chars)
  charCount: number;
  timestamp: string | null;
}

interface WorkBlockSegmentV1 {
  role: AttributionRole;
  modelLabel: string;
  modelFull: string;
  stepCount: number;
  stepRange: [number, number];
  tokens: TokenBucket;
}

interface WorkBlockV1 {
  blockIndex: number;
  stepRange: [number, number];
  stepCount: number;
  isDualInBlock: boolean;
  segments: WorkBlockSegmentV1[];
  handoffs: HandoffEventV1[];
  tokens: TokenBucket;
}

interface VisibleResponseV1 {
  responseIndex: number;
  stepIndex: number;
  role: AttributionRole;
  modelSlug: string;
  modelLabel: string;
  modelFull: string;
  textPreview: string;
  textFingerprint: string;
  handoff: HandoffEventV1 | null;
  tokens: TokenBucket;
}

interface StepSpanV1 {
  startStep: number;
  endStep: number;
  role: AttributionRole;
  modelLabel: string;
  modelFull: string;
}

interface StepMetaV1 {
  stepIndex: number;
  endStep: number;
  role: AttributionRole;
  modelLabel: string;
  modelFull: string;
  tokens: TokenBucket;
}

interface FocusSpanV1 {
  focusTitle: string;
  startStep: number;
  endStep: number;
  roles: Array<{
    role: AttributionRole;
    modelLabel: string;
  }>;
}

interface RoleAggregateV1 {
  primaryModel: string;
  primaryModelFull: string;
  stepCount: number;
  models: ModelSummaryV1[];
  tokens: TokenBucket;
}

interface SubagentItemV1 {
  id: string;
  kind: "fork" | "fork-descendant" | "workflow" | "subagent";
  type: string;
  title: string;
  parentStepIdx: number;
  startedAtSec: number;
  endedAtSec: number;
  topModel: string;
  tokens: TokenBucket;
}

interface TurnFooterV1 {
  isDualMode: boolean;
  mode: TurnMode;
  planner: RoleAggregateV1 | null;
  executor: RoleAggregateV1 | null;
  single: RoleAggregateV1 | null;
  subagents: {
    count: number;
    items: SubagentItemV1[];
    tokens: TokenBucket;
  } | null;
  overall: TokenBucket;
}
```

Conversation ID validation: `isValidConversationId(cid)` accepts non-empty strings up to 128 characters matching `/^[A-Za-z0-9_.-]{1,128}$/` and rejects `"."` or `".."`. When an invalid identifier is supplied, HTTP handlers return `400 { ok: false, schemaVersion: "prism.v1", error: "invalid_conversation_id" }`.

---

## 4. Layer 1 — ESM Core Programming Interface (`packages/prism-core/index.mjs`)

Node.js plugins and scripts may import directly from `packages/prism-core/index.mjs` (or a plugin's synchronized `vendor/prism-core/index.mjs`).

### 4.1 Exported Constants (4)

| Constant | Value | Purpose |
| :--- | :--- | :--- |
| `PRISM_CONTRACT_VERSION` | `"prism.v1"` | Wire contract schema identifier |
| `PRISM_DOM_BUS_VERSION` | `"prism.dom.v1"` | Frontend DOM extension bus version |
| `DEFAULT_TELEMETRY_PROVIDER_PORT` | `18796` | Default loopback port for `prism-token-analytics` |
| `DEFAULT_LENS_BRIDGE_PORT` | `18798` | Default loopback port for `orchestrator-lens` |

### 4.2 Exported Functions and Dictionaries (21)

From `packages/prism-core/sqlite_reader.mjs` (16 exports):

| Export | Signature / Type | Purpose |
| :--- | :--- | :--- |
| `SLUG_LABELS` | `Record<string, string>` | Canonical mapping from model slugs to display labels |
| `classifyPool` | `(opts: { label?, slug?, modelEnum?, usedClaude?, apiProvider? }) => "Argon" \| "Claude" \| "Gemini"` | Maps a model invocation to its shared quota pool |
| `computeAnalytics` | `(opts?: { scope?, days?, range?, date?, pool?, model?, project?, force?, edition?, currentConversationId?, customPricing?, geminiRoot?, homeDir?, forkJobsPath?, hostConfigPath? }) => object` | Computes the 26-week heatmap, KPIs, model/pool/scenario/project tables, and multi-level subagent/fork forest |
| `discoverContainers` | `(opts?: string \| { geminiRoot?, homeDir? }) => Array<{ id, label, dir, dbCount }>` | Discovers existing `insiders`, `stable`, and `cli` Antigravity data containers |
| `estimateCallCost` | `(call, rateOverride?) => number` | Estimates USD reference cost from `inTok`, `cacheRead`, `outTok`, and pricing rules |
| `getFileSig` | `(filePath: string) => { sig: string; mtimeSec: number } \| null` | Builds incremental cache signatures incorporating `-wal` mtime and size |
| `hasSqliteSupport` | `() => boolean` | Reports whether built-in `node:sqlite` (`DatabaseSync`) is available |
| `normalizeModelLabel` | `(opts: { label?, slug?, modelEnum?, enumId? }) => string` | Resolves a normalized model display label |
| `parseConversationDb` | `(dbPath: string, sigInfo?) => object \| null` | Reads and decodes Protobuf `gen_metadata` and `steps` from a single trajectory `.db` |
| `parseConversationDbCached` | `(dbPath: string, sigInfo?, opts?: { force? }) => object \| null` | Cached wrapper (LRU capacity 2000) around `parseConversationDb` |
| `parseCustomPricingRules` | `(raw: object) => Array<{ keyNorm, rate }>` | Parses `tokenPricing` overrides from host configuration |
| `parseWorktreePath` | `(rawPath: string) => { repoName, shortJobId, jobId, worktreePath } \| null` | Extracts Session-Mesh worktree metadata from `<repo>-mf-<jobId>` paths |
| `readForkJobs` | `(forkJobsPath?: string) => { byForkConvId: Map, byJobId: Map }` | Reads and caches Session-Mesh `fork-jobs.json` parent and descendant links |
| `readHostPatchConfig` | `(customConfigPath?, geminiRoot?) => { found, path, uiLang, i18nEnabled, customRules, rawTokenPricing }` | Reads host `theme-patch/user/config.json` without mutating host files |
| `resolveEffectiveUiLang` | `(hostCfg, edition?: "zh" \| "en") => "en" \| "zh-CN"` | Resolves active UI language from `modules.i18n`, `uiLang`, and edition |
| `resolveModelPricing` | `(modelName, poolName, customRules?) => { in, cache, out, approx, custom }` | Resolves per-million-token reference pricing rules |

From `packages/prism-core/turn_attribution.mjs` (5 exports):

| Export | Signature | Purpose |
| :--- | :--- | :--- |
| `computeConversationAttribution` | `async (conversationId, opts?: { geminiRoot?, homeDir?, forkJobsPath?, hostConfigPath?, force? }) => Promise<ConversationAttributionV1>` | Fuses SQLite usage, `transcript.jsonl`, targeted `transcript_full.jsonl`, and child subagent/fork DBs into per-turn attribution |
| `createEmptyTokenBucket` | `() => TokenBucket` | Returns a zero-initialized `TokenBucket` |
| `formatShortModelLabel` | `(slug: string, rawLabel?: string) => string` | Shortens verbose model names (for example, `Gemini 4 Carbon (High)` to `Carbon High`) |
| `isValidConversationId` | `(cid: string) => boolean` | Validates path-safe conversation identifiers (`SAFE_CID_RE`, rejecting `..` and `.`) |
| `mergeTokenBuckets` | `(target: TokenBucket, add: Partial<TokenBucket>) => TokenBucket` | Accumulates token and cost counts and recalculates `total`, `billable`, and `cacheHitRate` |

---

## 5. Layer 2 — Local Loopback HTTP REST Contract

### 5.1 Origin Allowlist and CORS Security (`isTrustedLocalOrigin`)

Both HTTP servers (`127.0.0.1:18796` and `127.0.0.1:18798`) enforce `applyCorsHeaders` before dispatching any route:
- Requests without an `Origin` header (such as CLI tools or local Node.js server-to-server requests) are permitted.
- Requests carrying an `Origin` header MUST match one of the following local patterns:
  - `/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i`
  - `/^(vscode-file|vscode-webview|app|antigravity):\/\//i`
  - `/^file:\/\/$/i`
- Any non-matching `Origin` is rejected with HTTP `403`, `Cache-Control: no-store`, and JSON body:
  ```json
  { "ok": false, "error": "forbidden_origin" }
  ```
- Trusted `Origin` requests receive `Vary: Origin`, `Access-Control-Allow-Origin: <origin>`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type`, and `Access-Control-Allow-Private-Network: true`. Preflight `OPTIONS` requests return `204`.

### 5.2 Telemetry Provider Endpoints (`prism-token-analytics` on `127.0.0.1:18796`)

| Method and Path | Parameters / Body | Response Payload |
| :--- | :--- | :--- |
| `GET /api/health` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "prism-token-analytics", version, edition, uiLang, nodeVersion, containers }` |
| `GET /api/v1/capabilities` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "prism-token-analytics", version, role: "telemetry-provider", mode, pid, endpoints, features }` |
| `GET /api/analytics` | `scope`, `range`, `days`, `date`, `pool`, `model`, `project`, `conversationId`, `force` | Global analytics payload wrapped with `schemaVersion: "prism.v1"` |
| `GET /api/v1/analytics` | Same as `/api/analytics` | Identical global analytics payload wrapped with `schemaVersion: "prism.v1"` |
| `GET /api/v1/conversations/:cid/turns` | Path param `:cid`; optional query `force=1` or `force=true` | `200 { ok: true, schemaVersion: "prism.v1", provider: "prism-token-analytics", attribution: ConversationAttributionV1 }` (or `400` on invalid `:cid`) |
| `GET /api/v1/turns` | Query `conversationId=<cid>`, optional `force=1` or `force=true` | Identical response to `/api/v1/conversations/:cid/turns` (or `400` on missing/invalid `conversationId`) |
| `GET /api/v1/pricing` | — | `{ ok: true, schemaVersion: "prism.v1", source: "custom-host-config" \| "builtin-default", hostConfigFound, uiLang, customRules }` |
| `POST /api/yield` | — | `200 { ok: true, yielding: true }` in `--daemon` mode; `409 { ok: false, yielding: false, reason: "sidecar-owner" }` otherwise |

Static UI routes served on `:18796`: `GET /`, `GET /pane`, `GET /global`, `GET /index.html`, `GET /preload.js`, `GET /styles.css`, `GET /app.js`.

### 5.3 Attribution Consumer Bridge Endpoints (`orchestrator-lens` on `127.0.0.1:18798`)

| Method and Path | Parameters / Body | Response Payload |
| :--- | :--- | :--- |
| `GET /api/health` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "orchestrator-lens", version, mode, pid, providerOnline, activeContext, settings }` |
| `GET /api/v1/capabilities` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "orchestrator-lens", version, role: "attribution-consumer", mode, pid, providerUrl, providerOnline, activeContext, endpoints, features }` |
| `GET /api/v1/attribution` | Optional `conversationId`, `force` (`1`/`true`), `focused` (`1`), `activeCids` (comma-separated list, max 8 valid IDs) | `{ ok: true, schemaVersion: "prism.v1", providerSource: "prism-token-analytics" \| "builtin-fallback", settings, activeContext: { focusedCid, activeCids, updatedAt }, attribution: ConversationAttributionV1 \| null }` |
| `GET /api/v1/settings` | — | `{ ok: true, schemaVersion: "prism.v1", settings }` |
| `POST /api/v1/settings` | JSON body (max 64 KB) with partial boolean flags: `{ processBadgesEnabled?, singleModeBadgesEnabled?, turnFooterEnabled?, handoffPlanExpandable?, showSubagentTokens? }` | `200 { ok: true, schemaVersion: "prism.v1", settings }` (or `400` on invalid JSON / body too large) |
| `POST /api/yield` | — | `200 { ok: true, yielding: true }` in `--daemon` mode; `409 { ok: false, yielding: false, reason: "sidecar-owner" }` otherwise |

Resolution rules for `GET /api/v1/attribution`:
- When `activeCids` or `focused=1` is supplied, `recordWindowContext` updates the bridge's `activeContext` (`focusedCid`, `activeCids`, `updatedAt`) so the Sidecar panel follows the focused chat view or switches across concurrent `/btw` and subagent panes.
- When `conversationId` is omitted from the query string, `fallbackToFocused` resolves `activeContext.focusedCid || activeContext.activeCids[0]`; if none is available, the handler returns `200` with `attribution: null`. When `conversationId` is explicitly present in the query string and invalid, the handler returns `400 { ok: false, schemaVersion: "prism.v1", error: "invalid_conversation_id", settings, activeContext }`.
- Upstream provider query timeouts: capability probes use `800ms`, standard turn attribution queries use `5000ms`, and forced refresh queries (`force=1`) use `8000ms` before falling back to the vendored `prism-core` engine.

Static UI routes served on `:18798`: `GET /`, `GET /pane`, `GET /global`, `GET /index.html`, `GET /preload.js`, `GET /styles.css`, `GET /app.js`.

---

## 6. Layer 3 — Frontend DOM Extension Bus (`window.__AGY_PRISM_BUS__`)

`chat-injector/orchestrator-lens-dom.js` registers `window.__AGY_PRISM_BUS__` (`prism.dom.v1`) so downstream UI plugins can subscribe to multi-view turn rendering and mount custom footer elements without installing separate `MutationObserver` loops.

### 6.1 Bus Properties and Methods

| Member | Type / Signature | Description |
| :--- | :--- | :--- |
| `version` | `"prism.dom.v1"` | Frontend DOM bus contract version |
| `bridgeBase` | `string` | Active consumer bridge URL (`window.__AGY_PRISM_LENS_URL__` or `"http://127.0.0.1:18798"`) |
| `getSnapshot(optionalCid?)` | `(optionalCid?: string) => SnapshotV1` | Returns `{ cid, focusedCid, activeCids, online, providerSource, settings, attribution, sessions }` where `sessions` maps each active `cid` to `{ providerSource, found, isSideQuestion, turnsCount }` |
| `getTurn(turnIndex, optionalCid?)` | `(turnIndex: number, optionalCid?: string) => TurnAttributionV1 \| null` | Returns the matching turn from the specified or focused conversation |
| `refresh()` | `() => void` | Triggers an immediate attribution poll across all visible conversation views |
| `subscribe(eventName, handler)` | `(eventName: string, handler: (detail: any) => void) => () => boolean` | Subscribes to a bus lifecycle event and returns an unsubscribe function |
| `registerFooterWidget(widgetId, renderFn)` | `(widgetId: string, renderFn: (ctx) => Element \| null) => () => void` | Registers a custom renderer invoked with `{ cid, viewType, viewEl, turn, responseEl, slotEl }`; returned `Element` nodes are mounted inside `[data-prism-footer-slot="extra"]` (`data-ag-prism-key="${cid}:fw:${turn.turnIndex}:${widgetId}"`) |

### 6.2 Extension Events

| Event Name | Payload | Trigger Condition |
| :--- | :--- | :--- |
| `"attribution:updated"` | `{ cid, providerSource, attribution }` | Fired per active conversation when attribution JSON is fetched |
| `"turn:rendered"` | `{ cid, viewType, viewEl, turn, responseEl, footerSlotEl }` | Fired after a turn's process badges, response headers, footer, and registered footer widgets are reconciled (`viewType` is `"main" \| "side-question" \| "subagent"`) |
| `"handoff:toggled"` | `{ cid, handoffId, open, handoff }` | Fired when a user opens or closes a handoff Plan or review drawer |
| `"settings:changed"` | `{ settings }` | Fired when `settings` from the bridge differ from the previous snapshot |
| `"plugin:offline"` | `{ reason: "bridge-unreachable" }` | Fired after 3 consecutive failed bridge polls (`9000ms` per-poll timeout) when injected DOM nodes are cleared |

### 6.3 Usage Example

```js
const bus = window.__AGY_PRISM_BUS__;
if (bus && bus.version === "prism.dom.v1") {
  // Inspect active multi-view sessions (example placeholder UUID)
  const snap = bus.getSnapshot("00000000-0000-4000-8000-000000000000");
  console.log(snap.focusedCid, snap.activeCids, snap.sessions);

  // Subscribe to turn rendering across main, side-question, and subagent views
  const off = bus.subscribe("turn:rendered", ({ cid, viewType, turn, footerSlotEl }) => {
    if (viewType === "main" && turn.footer.overall.costUsd > 1.0 && footerSlotEl) {
      // Custom read-only action
    }
  });

  // Register a declarative footer widget inside [data-prism-footer-slot="extra"]
  const unregister = bus.registerFooterWidget("cost-guard", ({ turn }) => {
    if ((turn.footer?.overall?.costUsd || 0) < 1.0) return null;
    const badge = document.createElement("span");
    badge.className = "ag-prism-foot-chip";
    badge.textContent = "High Cost";
    return badge;
  });
}
```
