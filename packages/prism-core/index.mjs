/**
 * Antigravity Prism Core (`packages/prism-core`)
 *
 * Shared read-only telemetry & Orchestrator dual-model attribution engine
 * implementing Prism Telemetry & Attribution Contract v1 (`prism.v1`).
 *
 * Derived in part from Chuanban Token Analytics v6.2.2 by Anarcadia (MIT).
 * See root LICENSE and NOTICE for complete attribution details.
 */

export const PRISM_CONTRACT_VERSION = "prism.v1";
export const PRISM_DOM_BUS_VERSION = "prism.dom.v1";
export const DEFAULT_TELEMETRY_PROVIDER_PORT = 18796;
export const DEFAULT_LENS_BRIDGE_PORT = 18798;

export {
  SLUG_LABELS,
  classifyPool,
  computeAnalytics,
  discoverContainers,
  estimateCallCost,
  getFileSig,
  hasSqliteSupport,
  normalizeModelLabel,
  parseConversationDb,
  parseConversationDbCached,
  parseCustomPricingRules,
  parseWorktreePath,
  readForkJobs,
  readHostPatchConfig,
  resolveEffectiveUiLang,
  resolveModelPricing,
} from "./sqlite_reader.mjs";

export {
  computeConversationAttribution,
  createEmptyTokenBucket,
  formatShortModelLabel,
  isValidConversationId,
  mergeTokenBuckets,
} from "./turn_attribution.mjs";
