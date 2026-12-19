# Prism Inter-Plugin Interface Specification (`prism.v1`)

> Version: `1.0.0` (`schemaVersion: "prism.v1"`, DOM Bus `version: "prism.dom.v1"`)
> Scope: Standardized interfaces between `prism-token-analytics` (Telemetry Provider), `orchestrator-lens` (Dual-Model Attribution Consumer), and any future Antigravity observability / productivity plugins.

---

## 1. Design Principles

1. **Zero-Crash Decoupling (Provider + Self-Contained Fallback)**:
   Consumers (such as `orchestrator-lens` or future cost-alert / quota-watchdog plugins) SHOULD discover and query the local `prism-token-analytics` Telemetry Provider over loopback HTTP (`127.0.0.1:18796`) first so every plugin shares one authoritative pricing/analytics view. When the provider is offline or not installed, consumers MUST fall back cleanly to their bundled `prism-core` module without crashing.
2. **Strict Read-Only Telemetry**:
   All data providers operate strictly read-only on local Antigravity conversation SQLite databases and transcript logs—zero network calls, zero credential reads, zero writes to Antigravity state files (`config.json`, `conversations/*.db`).
3. **Additive Backward Compatibility**:
   Within major contract `prism.v1`, existing fields will never be renamed or removed; new capabilities are advertised via `/api/v1/capabilities` and optional fields.

---

## 2. Architecture Topology & Default Loopback Ports

| Component | Plugin ID | Role | Default Port | Override Env |
| :--- | :--- | :--- | :---: | :--- |
| Global Token Telemetry & Per-Turn Provider | `prism-token-analytics` | `telemetry-provider` | `127.0.0.1:18796` | `AGY_PRISM_TELEMETRY_PORT` |
| Dual-Model Attribution & DOM Bridge | `orchestrator-lens` | `attribution-consumer` | `127.0.0.1:18798` | `AGY_ORCHESTRATOR_LENS_PORT` |

Both plugins follow the **Dual-Stack Sidecar Takeover Protocol**:
- When running as a standalone background daemon (`--daemon`), the server accepts `POST /api/yield` (`200 { ok: true, yielding: true }`) and shuts down cleanly.
- When Antigravity launches the official plugin Sidecar, it calls `POST /api/yield` to take over the loopback port seamlessly (`409 { ok: false, reason: "sidecar-owner" }` if another non-yielding owner holds the port).
- When the user disables the plugin in Antigravity Customizations, the host stops the Sidecar and frontend consumers detect offline status to cleanly remove injected UI elements.

---

## 3. Core Data Schemas (`prism.v1`)

### 3.1 `TokenBucket`

Unified token accounting aligned with `prism-token-analytics`:

```ts
interface TokenBucket {
  inTok: number;        // Uncached fresh input tokens
  cacheRead: number;    // Prompt-cache read tokens
  outTok: number;       // Output tokens (includes thinking tokens)
  thinkTok: number;     // Thinking/reasoning subset of outTok (0 in transcript-only fallback)
  respTok: number;      // Visible response subset of outTok
  total: number;        // inTok + cacheRead + outTok (Primary display metric)
  billable: number;     // inTok + outTok (Net non-cached throughput)
  cacheHitRate: number; // cacheRead / (inTok + cacheRead), 0..1
  costUsd: number;      // Offline reference API cost estimate in USD
  calls: number;        // Number of model invocations aggregated
}
```

### 3.2 `ConversationAttributionV1`

Returned by `computeConversationAttribution(cid, opts)` (ESM), `GET :18796/api/v1/conversations/:cid/turns`, and wrapped in `GET :18798/api/v1/attribution?conversationId=:cid`:

```ts
interface ConversationAttributionV1 {
  schemaVersion: "prism.v1";
  conversationId: string;
  found: boolean;
  container: "stable" | "insiders" | "cli" | "none" | "unknown";
  dataSource: "sqlite+transcript" | "transcript-only" | "sqlite-only" | "none";
  pricingSource: "custom-host-config" | "builtin-default";
  isSideQuestion: boolean;
  forkParentId: string;
  forkStepIdx: number;
  updatedAt: string; // ISO-8601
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
  userPromptFingerprint: string; // Normalized prefix for DOM anchoring
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number;
  mode: "dual" | "single" | "switched";
  isDualMode: boolean;
  phases: PhaseSegmentV1[];
  handoffs: HandoffEventV1[];
  workBlocks: WorkBlockV1[];          // 1:1 aligned with [data-testid="worked-for-collapsible"]
  visibleResponses: VisibleResponseV1[]; // 1:1 aligned with [data-testid="planner-response-text"]
  footer: TurnFooterV1;
}

interface HandoffEventV1 {
  handoffId: string;
  stepIndex: number;
  toolName: "exit_plan_mode" | "enter_plan_mode";
  direction: "plan_to_exec" | "exec_to_plan_review";
  fromRole: "planner" | "executor" | "planner_review";
  fromModel: string;
  fromModelFull: string;
  toRole: "executor" | "planner_review";
  toModel: string;
  toModelFull: string;
  title: string;
  fullText: string;  // Full plan or review reason extracted from transcript_full.jsonl
  charCount: number;
  timestamp: string | null;
}
```

---

## 4. Layer 1 — ESM Core Programming Interface (`packages/prism-core`)

Any Node.js Sidecar plugin or CLI script can import directly from `packages/prism-core/index.mjs` (or its vendored copy):

| Export | Purpose |
| :--- | :--- |
| `PRISM_CONTRACT_VERSION` | `"prism.v1"` |
| `computeAnalytics(options)` | Global 26-week heatmap, model/pool/scenario/project breakdowns, subagent forest, `/btw` deduplication |
| `computeConversationAttribution(cid, options)` | Async per-turn Orchestrator Planner/Executor/Subagent attribution + full handoff plans |
| `readHostPatchConfig(customPath?, geminiRoot?)` | Reads user's custom `tokenPricing` rules and `uiLang` without mutating host files |
| `resolveModelPricing(model, pool, customRules?)` | Resolves per-million-token reference pricing |
| `formatShortModelLabel(slug, rawLabel?)` | Converts raw slugs (`gemini-4-carbon-high`) to clean labels (`Carbon High`) |
| `isValidConversationId(cid)` | Strict path-traversal safe conversation ID validator |

---

## 5. Layer 2 — Local Loopback HTTP REST Contract (`/api/v1/*`)

### 5.1 Provider Endpoints (`prism-token-analytics` on `127.0.0.1:18796`)

| Method & Path | Query / Body | Response |
| :--- | :--- | :--- |
| `GET /api/v1/capabilities` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "prism-token-analytics", version, role: "telemetry-provider", endpoints: [...], features: [...] }` |
| `GET /api/v1/analytics` | `scope`, `range`, `days`, `date`, `pool`, `model`, `project`, `conversationId`, `force` | Global analytics payload (identical schema to `/api/analytics`, plus `schemaVersion: "prism.v1"`) |
| `GET /api/v1/conversations/:cid/turns` | `force=1` (optional) | `{ ok: true, schemaVersion: "prism.v1", provider: "prism-token-analytics", attribution: ConversationAttributionV1 }` |
| `GET /api/v1/pricing` | — | `{ ok: true, schemaVersion: "prism.v1", source, customRules, uiLang }` |
| `POST /api/yield` | — | Daemon handover for Sidecar ownership |

### 5.2 Consumer Bridge Endpoints (`orchestrator-lens` on `127.0.0.1:18798`)

| Method & Path | Query / Body | Response |
| :--- | :--- | :--- |
| `GET /api/v1/capabilities` | — | `{ ok: true, schemaVersion: "prism.v1", pluginId: "orchestrator-lens", version, role: "attribution-consumer", providerUrl, providerOnline, endpoints: [...], features: [...] }` |
| `GET /api/v1/attribution` | `conversationId=<cid>&force=1` | `{ ok: true, schemaVersion: "prism.v1", providerSource: "prism-token-analytics" \| "builtin-fallback", settings, attribution: ConversationAttributionV1 }` |
| `GET /api/v1/settings` | — | `{ ok: true, schemaVersion: "prism.v1", settings }` |
| `POST /api/v1/settings` | Partial JSON `{ processBadgesEnabled?, turnFooterEnabled?, handoffPlanExpandable?, showSubagentTokens? }` | `{ ok: true, schemaVersion: "prism.v1", settings }` |
| `POST /api/yield` | — | Daemon handover for Sidecar ownership |

---

## 6. Layer 3 — Frontend DOM Extension Bus (`window.__AGY_PRISM_BUS__`)

`chat-injector/orchestrator-lens-dom.js` exposes a lightweight, read-only pub/sub bus and stable DOM slots so **future UI plugins** (e.g., per-turn cost threshold alerts, one-click Plan Markdown exporter, latency flamegraph pills) can plug into each rendered turn without duplicating chat-stream DOM observers:

```js
// Read cached attribution for the active conversation
const bus = window.__AGY_PRISM_BUS__;
// bus.version === "prism.dom.v1"
const snapshot = bus.getSnapshot(); // { cid, online, providerSource, settings, attribution }
const turn = bus.getTurn(0);        // TurnAttributionV1 | null

// Subscribe to lifecycle events
const off = bus.subscribe("turn:rendered", ({ cid, turn, responseEl, footerSlotEl }) => {
  // Example: Future Cost Alert plugin appends a subtle warning badge into the official slot
  if (turn.footer.overall.costUsd > 1.0 && footerSlotEl) {
    // mount custom pill inside footerSlotEl (`[data-prism-footer-slot="extra"]`)
  }
});

// Register a declarative footer widget renderer (auto-cleaned on reload/uninstall)
const unregister = bus.registerFooterWidget("my-cost-alert", ({ turn, slotEl }) => {
  // return an HTMLElement or null
});
```

### Standard Extension Events
- `"attribution:updated"`: Fired whenever fresh `ConversationAttributionV1` data arrives for the current conversation.
- `"turn:rendered"`: Fired after a turn's process badges and footer are mounted/updated; receives `{ cid, turn, responseEl, footerSlotEl }`.
- `"handoff:toggled"`: Fired when a user expands or collapses an `exit_plan_mode` / `enter_plan_mode` handoff drawer.
- `"settings:changed"`: Fired when toggles change from the Sidecar panel or settings API.
- `"plugin:offline"`: Fired when the `orchestrator-lens` Sidecar goes offline and injected DOM nodes are cleared.
