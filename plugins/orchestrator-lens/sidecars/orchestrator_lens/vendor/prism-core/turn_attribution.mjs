/**
 * Per-turn Orchestrator Dual-Model Attribution Engine (`turn_attribution.mjs`).
 *
 * Strictly read-only fusion of:
 *   1. Antigravity conversation SQLite trajectory DB (`conversations/<cid>.db`)
 *   2. Conversation transcript log (`brain/<cid>/.system_generated/logs/transcript.jsonl`)
 *   3. On-demand streaming single-line extraction from `transcript_full.jsonl`
 *      for truncated `exit_plan_mode.args.plan` and `enter_plan_mode.args.reason`
 *   4. Subagent & Session-Mesh Fork child trajectories (`fork-jobs.json` + parent links)
 *
 * Implements `Prism Telemetry & Attribution Contract v1` (`prism.v1`).
 * Zero external dependencies; degrades gracefully to transcript-only mode if
 * `node:sqlite` or `.db` is unavailable.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import {
  classifyPool,
  discoverContainers,
  estimateCallCost,
  getFileSig,
  hasSqliteSupport,
  normalizeModelLabel,
  parseConversationDbCached,
  readForkJobs,
  readHostPatchConfig,
  resolveModelPricing,
} from "./sqlite_reader.mjs";

const SAFE_CID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_CACHE_ENTRIES = 64;
const MAX_HANDOFF_TEXT_CHARS = 96_000;
const MAX_SUBAGENT_SCAN_DBS = 400;

const attributionCache = new Map(); // cacheKey -> { sig, result }

export function isValidConversationId(cid) {
  const s = String(cid || "").trim();
  return Boolean(s && s !== "." && SAFE_CID_RE.test(s) && !s.includes(".."));
}

function safeNonNegInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function safeNonNegNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createEmptyTokenBucket() {
  return {
    inTok: 0,
    cacheRead: 0,
    outTok: 0,
    thinkTok: 0,
    respTok: 0,
    total: 0,
    billable: 0,
    cacheHitRate: 0,
    costUsd: 0,
    calls: 0,
  };
}

export function mergeTokenBuckets(target, add) {
  if (!add) return target;
  target.inTok += safeNonNegInt(add.inTok);
  target.cacheRead += safeNonNegInt(add.cacheRead);
  target.outTok += safeNonNegInt(add.outTok);
  target.thinkTok += safeNonNegInt(add.thinkTok);
  target.respTok += safeNonNegInt(add.respTok);
  target.total = target.inTok + target.cacheRead + target.outTok;
  target.billable = target.inTok + target.outTok;
  target.costUsd += safeNonNegNum(add.costUsd);
  target.calls += safeNonNegInt(add.calls);
  const denom = target.inTok + target.cacheRead;
  target.cacheHitRate = denom > 0 ? target.cacheRead / denom : 0;
  return target;
}

function finalizeBucket(b) {
  b.total = b.inTok + b.cacheRead + b.outTok;
  b.billable = b.inTok + b.outTok;
  const denom = b.inTok + b.cacheRead;
  b.cacheHitRate = denom > 0 ? Number((b.cacheRead / denom).toFixed(4)) : 0;
  b.costUsd = Number(b.costUsd.toFixed(6));
  return b;
}

export function formatShortModelLabel(slug, rawLabel = "") {
  const full = normalizeModelLabel({ label: rawLabel, slug });
  if (!full || full === "Unknown") return "Model";
  let s = full
    .replace(/^Orchestrator\s*\((.+)\)$/i, "$1")
    .replace(/^Gemini\s+4\s+/i, "")
    .replace(/^Gemini\s+(?=(?:Carbon|Neon|Argon|Hydrogen|Helium|Pro|Flash|Ultra)\b)/i, "")
    .replace(/^Gemini\s+3\.8\s+/i, "3.8 ")
    .replace(/\s*\(Orchestrator\)\s*/i, "")
    .replace(/\s*·\s*/g, " ")
    .replace(/\s*\((Low|Medium|High|XHigh|Extra High|Max|Thinking)\)\s*$/i, " $1")
    .replace(/\bExtra High\b/i, "XHigh")
    .replace(/\s+/g, " ")
    .trim();
  return s || full;
}

function normalizeFingerprint(text, maxLen = 48) {
  return String(text || "")
    .replace(/<USER_REQUEST>|<\/USER_REQUEST>|<ADDITIONAL_METADATA>[\s\S]*$/gi, " ")
    .replace(/[`*_#>\[\]()~]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function extractUserPromptText(rawContent) {
  const s = String(rawContent || "");
  const m = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = (m ? m[1] : s).replace(/\s+/g, " ").trim();
  return body;
}

function parseIsoMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : 0;
}

function extractToolCalls(rec) {
  const out = [];
  for (const key of ["tool_calls", "toolCalls"]) {
    if (Array.isArray(rec?.[key])) {
      for (const item of rec[key]) {
        if (item && typeof item === "object") out.push(item);
      }
    }
  }
  for (const key of ["tool_call", "toolCall"]) {
    if (rec?.[key] && typeof rec[key] === "object") out.push(rec[key]);
  }
  return out;
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {}
    }
  }
  return {};
}

function extractMessageText(rec) {
  const content = rec?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .join("\n");
  }
  if (typeof rec?.message === "string") return rec.message;
  if (rec?.message && typeof rec.message === "object" && typeof rec.message.content === "string") {
    return rec.message.content;
  }
  return "";
}

function extractHandoffTitle(toolName, text) {
  const raw = String(text || "").trim();
  if (!raw) {
    return toolName === "exit_plan_mode" ? "移交执行计划" : "回退编排模型复审";
  }
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim();
    if (clean.length >= 2) {
      return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean;
    }
  }
  return raw.slice(0, 72);
}

function clampHandoffText(text) {
  const s = String(text || "");
  if (s.length <= MAX_HANDOFF_TEXT_CHARS) return s;
  return `${s.slice(0, MAX_HANDOFF_TEXT_CHARS)}\n\n… [内容过长，已截断显示前 ${MAX_HANDOFF_TEXT_CHARS} 字符]`;
}

async function readFullHandoffPayloads(fullPath, neededSteps) {
  const found = new Map();
  if (!fullPath || !neededSteps || neededSteps.size === 0 || !fs.existsSync(fullPath)) {
    return found;
  }
  const stream = fs.createReadStream(fullPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes("exit_plan_mode") && !line.includes("enter_plan_mode")) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const stepIdx = Number(rec?.step_index ?? rec?.stepIdx ?? rec?.stepIndex);
      if (!neededSteps.has(stepIdx)) continue;
      for (const tc of extractToolCalls(rec)) {
        const fnName = String(tc.name || tc.toolName || tc.function?.name || "").trim();
        if (fnName !== "exit_plan_mode" && fnName !== "enter_plan_mode") continue;
        const args = parseToolArgs(tc.args ?? tc.arguments ?? tc.function?.arguments);
        const fullText = fnName === "exit_plan_mode" ? String(args.plan || "") : String(args.reason || "");
        if (fullText) {
          found.set(stepIdx, clampHandoffText(fullText));
        }
      }
      if (found.size >= neededSteps.size) {
        rl.close();
        stream.destroy();
        break;
      }
    }
  } catch {
    // Fail-open: return whatever was extracted
  } finally {
    try { rl.close(); } catch {}
    try { stream.destroy(); } catch {}
  }
  return found;
}

function locateConversationArtifacts(cid, { geminiRoot = "", homeDir = "" } = {}) {
  const containers = discoverContainers({ geminiRoot, homeDir });
  const baseGemini = geminiRoot
    ? path.resolve(geminiRoot)
    : homeDir
      ? path.join(path.resolve(homeDir), ".gemini")
      : path.join(os.homedir(), ".gemini");

  // Also check explicit container candidates if discoverContainers missed brain-only dirs
  const searchRoots = [];
  const seen = new Set();
  for (const c of containers) {
    const rootDir = c.dir || c.root;
    if (rootDir && !seen.has(rootDir)) {
      seen.add(rootDir);
      searchRoots.push({
        key: c.id || c.key || path.basename(rootDir),
        label: c.label || c.id || path.basename(rootDir),
        root: rootDir,
        convDir: c.convDir || path.join(rootDir, "conversations"),
      });
    }
  }
  for (const def of [
    { key: "stable", label: "Stable", dir: "antigravity" },
    { key: "insiders", label: "Insiders", dir: "antigravity-insiders" },
    { key: "cli", label: "CLI", dir: "antigravity-cli" },
  ]) {
    const r = path.join(baseGemini, def.dir);
    if (!seen.has(r) && fs.existsSync(r)) {
      seen.add(r);
      searchRoots.push({ key: def.key, label: def.label, root: r, convDir: path.join(r, "conversations") });
    }
  }

  let best = null;
  for (const c of searchRoots) {
    const dbPath = path.join(c.convDir || path.join(c.root, "conversations"), `${cid}.db`);
    const logDir = path.join(c.root, "brain", cid, ".system_generated", "logs");
    const transcriptPath = path.join(logDir, "transcript.jsonl");
    const fullTranscriptPath = path.join(logDir, "transcript_full.jsonl");
    const hasDb = fs.existsSync(dbPath);
    const hasTranscript = fs.existsSync(transcriptPath);
    if (hasDb || hasTranscript) {
      const candidate = {
        containerKey: c.key,
        containerLabel: c.label,
        containerRoot: c.root,
        convDir: c.convDir || path.join(c.root, "conversations"),
        dbPath: hasDb ? dbPath : "",
        transcriptPath: hasTranscript ? transcriptPath : "",
        fullTranscriptPath: fs.existsSync(fullTranscriptPath) ? fullTranscriptPath : "",
        score: (hasDb ? 2 : 0) + (hasTranscript ? 2 : 0),
      };
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
      if (candidate.score === 4) break;
    }
  }
  return { found: best, searchRoots };
}

function collectSubagentUsage(cid, searchRoots, { forkJobsPath = "", customPricingRules = [], force = false } = {}) {
  const results = [];
  if (!hasSqliteSupport()) return results;

  const forkJobs = readForkJobs(forkJobsPath);
  const childForkMeta = new Map(); // childCid -> { jobId, title, createdAtSec }
  for (const job of forkJobs.byJobId.values()) {
    if (String(job.parentConversationId || "").trim() === cid) {
      const createdAtSec = Math.floor(parseIsoMs(job.createdAt) / 1000);
      if (job.forkConversationId) {
        childForkMeta.set(job.forkConversationId, {
          jobId: job.jobId,
          title: job.title || `Fork ${job.jobId}`,
          createdAtSec,
          kind: "fork",
        });
      }
      if (Array.isArray(job.descendantConversationIds)) {
        for (const dcid of job.descendantConversationIds) {
          if (dcid && !childForkMeta.has(dcid)) {
            childForkMeta.set(dcid, {
              jobId: job.jobId,
              title: job.title || `Fork ${job.jobId}`,
              createdAtSec,
              kind: "fork-descendant",
            });
          }
        }
      }
    }
  }

  const seenChild = new Set();
  for (const root of searchRoots) {
    const convDir = root.convDir;
    if (!convDir || !fs.existsSync(convDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(convDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Prioritize known fork child DBs first, then recent DBs (capped for O(1)-ish performance)
    const dbFiles = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".db")) continue;
      const childCid = ent.name.slice(0, -3);
      if (childCid === cid || seenChild.has(childCid)) continue;
      const fullP = path.join(convDir, ent.name);
      const sig = getFileSig(fullP);
      if (!sig) continue;
      dbFiles.push({
        childCid,
        fullP,
        sig,
        priority: childForkMeta.has(childCid) ? 1 : 0,
      });
    }
    dbFiles.sort((a, b) => b.priority - a.priority || b.sig.mtimeSec - a.sig.mtimeSec);
    const bounded = dbFiles.slice(0, MAX_SUBAGENT_SCAN_DBS);

    for (const item of bounded) {
      const parsed = parseConversationDbCached(item.fullP, item.sig, { force });
      if (!parsed || !parsed.calls || parsed.calls.length === 0) continue;
      const meta = parsed.trajMeta || {};
      // Strictly exclude /btw side questions from parent subagent accounting
      if (meta.trajectoryType === 22) continue;

      const forkInfo = childForkMeta.get(item.childCid);
      const isDirectChild =
        meta.parentId === cid ||
        meta.workflowParentId === cid ||
        Boolean(forkInfo);
      if (!isDirectChild) continue;

      seenChild.add(item.childCid);
      const bucket = createEmptyTokenBucket();
      let minTs = Infinity;
      let maxTs = 0;
      const modelCounts = new Map();

      for (const c of parsed.calls) {
        if (c.isForeignCascade) continue;
        const rate = resolveModelPricing(c.model, c.pool, customPricingRules);
        const costUsd = estimateCallCost(c, rate);
        mergeTokenBuckets(bucket, {
          inTok: c.inTok,
          cacheRead: c.cacheRead,
          outTok: c.outTok,
          thinkTok: c.thinkTok,
          respTok: c.respTok,
          costUsd,
          calls: 1,
        });
        if (c.ts > 0 && c.ts < minTs) minTs = c.ts;
        if (c.ts > maxTs) maxTs = c.ts;
        modelCounts.set(c.model, (modelCounts.get(c.model) || 0) + c.total);
      }
      if (bucket.calls === 0) continue;
      finalizeBucket(bucket);

      let topModel = "";
      let topModelTok = -1;
      for (const [m, t] of modelCounts.entries()) {
        if (t > topModelTok) {
          topModelTok = t;
          topModel = m;
        }
      }

      results.push({
        id: item.childCid,
        kind: forkInfo ? forkInfo.kind : meta.workflowParentId === cid ? "workflow" : "subagent",
        type: forkInfo ? `fork:${forkInfo.jobId}` : meta.subagentType || (meta.workflowParentId === cid ? "workflow" : "subagent"),
        title: forkInfo?.title || meta.workflowRoleTitle || meta.subagentType || item.childCid.slice(0, 8),
        parentStepIdx: meta.workflowParentId === cid && meta.workflowStepIdx > 0 ? meta.workflowStepIdx : -1,
        startedAtSec: Number.isFinite(minTs) ? minTs : forkInfo?.createdAtSec || 0,
        endedAtSec: maxTs || 0,
        topModel: formatShortModelLabel("", topModel),
        tokens: bucket,
      });
    }
  }
  return results;
}

function buildStepBucket(rec, sqlCall, customPricingRules) {
  let inTok = safeNonNegInt(rec.input_tokens);
  let cacheRead = safeNonNegInt(rec.cache_read_tokens);
  let outTok = safeNonNegInt(rec.output_tokens);
  let thinkTok = 0;
  let respTok = 0;

  if (sqlCall) {
    // SQLite gen_metadata provides exact thinking/response output split and authoritative usage
    inTok = safeNonNegInt(sqlCall.inTok);
    cacheRead = safeNonNegInt(sqlCall.cacheRead);
    outTok = safeNonNegInt(sqlCall.outTok);
    thinkTok = safeNonNegInt(sqlCall.thinkTok);
    respTok = safeNonNegInt(sqlCall.respTok);
  }

  const slug = String(rec.model || sqlCall?.rawSlug || "").trim();
  const modelLabel = normalizeModelLabel({ label: sqlCall?.model || "", slug });
  const shortLabel = formatShortModelLabel(slug, modelLabel);
  const pool = sqlCall?.pool || classifyPool({ label: modelLabel, slug });
  const rate = resolveModelPricing(modelLabel, pool, customPricingRules);
  const costUsd = estimateCallCost({ model: modelLabel, pool, inTok, cacheRead, outTok }, rate);

  const bucket = createEmptyTokenBucket();
  mergeTokenBuckets(bucket, {
    inTok,
    cacheRead,
    outTok,
    thinkTok,
    respTok,
    costUsd,
    calls: inTok + cacheRead + outTok > 0 ? 1 : 0,
  });
  finalizeBucket(bucket);

  return {
    slug,
    modelLabel,
    shortLabel,
    pool,
    bucket,
  };
}

function summarizeRoleAggregate(steps) {
  if (!steps || steps.length === 0) return null;
  const totalBucket = createEmptyTokenBucket();
  const byModel = new Map();
  for (const st of steps) {
    mergeTokenBuckets(totalBucket, st.bucket);
    const key = st.shortLabel || st.modelLabel || "Model";
    let entry = byModel.get(key);
    if (!entry) {
      entry = {
        slug: st.slug,
        label: st.modelLabel,
        shortLabel: key,
        steps: 0,
        tokens: createEmptyTokenBucket(),
      };
      byModel.set(key, entry);
    }
    entry.steps += 1;
    mergeTokenBuckets(entry.tokens, st.bucket);
  }
  finalizeBucket(totalBucket);
  const models = [...byModel.values()]
    .map((m) => ({ ...m, tokens: finalizeBucket(m.tokens) }))
    .sort((a, b) => b.tokens.total - a.tokens.total || b.steps - a.steps);
  return {
    primaryModel: models[0]?.shortLabel || "Model",
    primaryModelFull: models[0]?.label || "Model",
    stepCount: steps.length,
    models,
    tokens: totalBucket,
  };
}

function buildFallbackFromSqliteOnly(cid, parsedDb, containerInfo, customPricingRules, pricingSource) {
  const isSideQuestion = parsedDb?.trajMeta?.trajectoryType === 22;
  const forkStepIdx = Number.isFinite(parsedDb?.trajMeta?.forkStepIdx) ? parsedDb.trajMeta.forkStepIdx : -1;
  const calls = (parsedDb?.calls || []).filter((c) => {
    if (c.isForeignCascade) return false;
    if (isSideQuestion && forkStepIdx >= 0 && c.refStep > 0 && c.refStep <= forkStepIdx) return false;
    return true;
  });
  const bucket = createEmptyTokenBucket();
  const modelMap = new Map();
  let minTs = Infinity;
  let maxTs = 0;

  for (const c of calls) {
    const rate = resolveModelPricing(c.model, c.pool, customPricingRules);
    const costUsd = estimateCallCost(c, rate);
    mergeTokenBuckets(bucket, {
      inTok: c.inTok,
      cacheRead: c.cacheRead,
      outTok: c.outTok,
      thinkTok: c.thinkTok,
      respTok: c.respTok,
      costUsd,
      calls: 1,
    });
    const shortL = formatShortModelLabel(c.rawSlug || "", c.model);
    modelMap.set(shortL, (modelMap.get(shortL) || 0) + c.total);
    if (c.ts > 0 && c.ts < minTs) minTs = c.ts;
    if (c.ts > maxTs) maxTs = c.ts;
  }
  finalizeBucket(bucket);
  const primaryModel = [...modelMap.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "Model";

  const turns = calls.length > 0
    ? [
        {
          turnIndex: 0,
          userStepIndex: 0,
          userPromptPreview: "",
          userPromptFingerprint: "",
          startedAt: Number.isFinite(minTs) ? new Date(minTs * 1000).toISOString() : null,
          completedAt: maxTs > 0 ? new Date(maxTs * 1000).toISOString() : null,
          durationMs: Number.isFinite(minTs) && maxTs >= minTs ? (maxTs - minTs) * 1000 : 0,
          mode: "single",
          isDualMode: false,
          phases: [
            {
              phaseId: "t0-p0",
              role: "single",
              primaryModelLabel: primaryModel,
              primaryModelFull: primaryModel,
              stepRange: [0, calls.length],
              stepCount: calls.length,
              durationMs: Number.isFinite(minTs) && maxTs >= minTs ? (maxTs - minTs) * 1000 : 0,
              models: [{ slug: "", label: primaryModel, shortLabel: primaryModel, steps: calls.length, tokens: { ...bucket } }],
              tokens: { ...bucket },
            },
          ],
          handoffs: [],
          workBlocks: [],
          visibleResponses: [],
          footer: {
            isDualMode: false,
            mode: "single",
            planner: null,
            executor: null,
            single: {
              primaryModel,
              primaryModelFull: primaryModel,
              stepCount: calls.length,
              models: [{ slug: "", label: primaryModel, shortLabel: primaryModel, steps: calls.length, tokens: { ...bucket } }],
              tokens: { ...bucket },
            },
            subagents: null,
            overall: { ...bucket },
          },
        },
      ]
    : [];

  return {
    schemaVersion: "prism.v1",
    conversationId: cid,
    found: Boolean(parsedDb),
    container: containerInfo?.containerKey || "unknown",
    dataSource: "sqlite-only",
    pricingSource,
    isSideQuestion: parsedDb?.trajMeta?.trajectoryType === 22,
    forkParentId: parsedDb?.trajMeta?.forkParentId || "",
    forkStepIdx: parsedDb?.trajMeta?.forkStepIdx ?? -1,
    updatedAt: new Date().toISOString(),
    summary: {
      totalTurns: turns.length,
      dualModeTurns: 0,
      singleModeTurns: turns.length,
      switchedTurns: 0,
      totals: {
        planner: createEmptyTokenBucket(),
        executor: createEmptyTokenBucket(),
        single: { ...bucket },
        subagents: createEmptyTokenBucket(),
        overall: { ...bucket },
      },
    },
    turns,
  };
}

export async function computeConversationAttribution(
  conversationId,
  {
    geminiRoot = "",
    homeDir = "",
    forkJobsPath = "",
    hostConfigPath = "",
    force = false,
  } = {}
) {
  const cid = String(conversationId || "").trim();
  if (!isValidConversationId(cid)) {
    return {
      schemaVersion: "prism.v1",
      conversationId: cid,
      found: false,
      error: "invalid_conversation_id",
      turns: [],
      summary: {
        totalTurns: 0,
        dualModeTurns: 0,
        singleModeTurns: 0,
        switchedTurns: 0,
        totals: {
          planner: createEmptyTokenBucket(),
          executor: createEmptyTokenBucket(),
          single: createEmptyTokenBucket(),
          subagents: createEmptyTokenBucket(),
          overall: createEmptyTokenBucket(),
        },
      },
    };
  }

  const resolvedGemini = geminiRoot
    ? path.resolve(geminiRoot)
    : homeDir
      ? path.join(path.resolve(homeDir), ".gemini")
      : path.join(os.homedir(), ".gemini");

  const hostCfg = readHostPatchConfig(hostConfigPath, resolvedGemini);
  const customPricingRules = hostCfg.customRules || [];
  const pricingSource = customPricingRules.length > 0 ? "custom-host-config" : "builtin-default";

  const { found: loc, searchRoots } = locateConversationArtifacts(cid, { geminiRoot, homeDir });
  if (!loc) {
    return {
      schemaVersion: "prism.v1",
      conversationId: cid,
      found: false,
      container: "none",
      dataSource: "none",
      pricingSource,
      isSideQuestion: false,
      forkParentId: "",
      forkStepIdx: -1,
      updatedAt: new Date().toISOString(),
      summary: {
        totalTurns: 0,
        dualModeTurns: 0,
        singleModeTurns: 0,
        switchedTurns: 0,
        totals: {
          planner: createEmptyTokenBucket(),
          executor: createEmptyTokenBucket(),
          single: createEmptyTokenBucket(),
          subagents: createEmptyTokenBucket(),
          overall: createEmptyTokenBucket(),
        },
      },
      turns: [],
    };
  }

  const dbSig = loc.dbPath ? getFileSig(loc.dbPath) : null;
  const trSig = loc.transcriptPath ? getFileSig(loc.transcriptPath) : null;
  const fullSig = loc.fullTranscriptPath ? getFileSig(loc.fullTranscriptPath) : null;
  const fjPath = forkJobsPath || path.join(resolvedGemini, "session-mesh", "state", "fork-jobs.json");
  const fjSig = getFileSig(fjPath);
  const hcSig = hostCfg.path ? getFileSig(hostCfg.path) : null;

  const cacheKey = `${resolvedGemini}|${cid}`;
  const combinedSig = [
    dbSig ? `${dbSig.size}:${dbSig.mtimeSec}` : "-",
    trSig ? `${trSig.size}:${trSig.mtimeSec}` : "-",
    fullSig ? `${fullSig.size}:${fullSig.mtimeSec}` : "-",
    fjSig ? `${fjSig.size}:${fjSig.mtimeSec}` : "-",
    hcSig ? `${hcSig.size}:${hcSig.mtimeSec}` : "-",
  ].join("|");

  if (!force) {
    const cached = attributionCache.get(cacheKey);
    if (cached && cached.sig === combinedSig) {
      return cached.result;
    }
  }

  let parsedDb = null;
  if (loc.dbPath && dbSig && hasSqliteSupport()) {
    parsedDb = parseConversationDbCached(loc.dbPath, dbSig, { force });
  }

  if (!loc.transcriptPath || !trSig) {
    const fallbackRes = buildFallbackFromSqliteOnly(cid, parsedDb, loc, customPricingRules, pricingSource);
    attributionCache.set(cacheKey, { sig: combinedSig, result: fallbackRes });
    return fallbackRes;
  }

  // Index SQLite calls by step index for high-precision merging (thinkTok / respTok / costUsd)
  const sqlCallByStep = new Map();
  if (parsedDb?.calls) {
    for (const c of parsedDb.calls) {
      if (c.isForeignCascade) continue;
      if (Array.isArray(c.stepIndices) && c.stepIndices.length > 0) {
        for (const sIdx of c.stepIndices) {
          if (!sqlCallByStep.has(sIdx)) sqlCallByStep.set(sIdx, c);
        }
      }
      if (c.refStep > 0 && !sqlCallByStep.has(c.refStep)) {
        sqlCallByStep.set(c.refStep, c);
      }
    }
  }

  const isSideQuestion = parsedDb?.trajMeta?.trajectoryType === 22;
  const forkParentId = parsedDb?.trajMeta?.forkParentId || "";
  const forkStepIdx = Number.isFinite(parsedDb?.trajMeta?.forkStepIdx) ? parsedDb.trajMeta.forkStepIdx : -1;

  // Read transcript.jsonl line-by-line
  let rawLines = [];
  try {
    rawLines = fs.readFileSync(loc.transcriptPath, "utf8").split(/\r?\n/);
  } catch {
    rawLines = [];
  }

  const rawTurns = [];
  let curTurn = null;
  const neededFullSteps = new Set();

  for (const line of rawLines) {
    if (!line || line[0] !== "{") continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;

    const rawStep = rec.step_index ?? rec.stepIdx ?? rec.stepIndex;
    const hasExplicitStep = rawStep !== undefined && rawStep !== null && rawStep !== "";
    const stepIndex = safeNonNegInt(rawStep, 0);
    const typ = String(rec.type || "").toUpperCase();
    const src = String(rec.source || "").toUpperCase();
    const createdMs = parseIsoMs(rec.created_at);

    // For /btw side questions, strip ALL inherited parent history records up to forkStepIdx
    // before turn grouping so inherited PLANNER_RESPONSE records never synthesize phantom turns.
    if (isSideQuestion && forkStepIdx >= 0 && hasExplicitStep && stepIndex <= forkStepIdx) {
      continue;
    }

    if (typ === "USER_INPUT" && src === "USER_EXPLICIT") {
      const promptText = extractUserPromptText(rec.content);
      const promptFp = normalizeFingerprint(promptText, 48);
      // Same step_index with identical prompt and existing model steps -> checkpoint replay; keep records
      if (
        curTurn &&
        stepIndex > 0 &&
        curTurn.userStepIndex === stepIndex &&
        promptFp === curTurn.userPromptFingerprint &&
        curTurn.records.some((r) => r.kind === "model_step")
      ) {
        if (!curTurn.userPromptPreview && promptText) {
          curTurn.userPromptPreview = promptText.slice(0, 120);
        }
        if (createdMs > 0 && (!curTurn.startedAtMs || createdMs < curTurn.startedAtMs)) {
          curTurn.startedAtMs = createdMs;
        }
        continue;
      }
      // Revert / edit-and-resend: drop rolled-back tail turns whose userStepIndex >= stepIndex
      if (stepIndex > 0) {
        while (rawTurns.length > 0 && rawTurns[rawTurns.length - 1].userStepIndex >= stepIndex) {
          rawTurns.pop();
        }
      }
      curTurn = {
        userStepIndex: stepIndex,
        userPromptPreview: promptText.slice(0, 120),
        userPromptFingerprint: promptFp,
        startedAtMs: createdMs,
        completedAtMs: createdMs,
        records: [],
      };
      rawTurns.push(curTurn);
      continue;
    }

    if (!curTurn) {
      // Handle conversations starting without an explicit USER_INPUT record
      if (typ === "PLANNER_RESPONSE") {
        curTurn = {
          userStepIndex: Math.max(0, stepIndex - 1),
          userPromptPreview: "",
          userPromptFingerprint: "",
          startedAtMs: createdMs,
          completedAtMs: createdMs,
          records: [],
        };
        rawTurns.push(curTurn);
      } else {
        continue;
      }
    }

    if (createdMs > curTurn.completedAtMs) curTurn.completedAtMs = createdMs;

    if (typ === "SYSTEM_MESSAGE") {
      const txt = extractMessageText(rec);
      if (/Plan mode is off:\s*this turn runs on the execution model/i.test(txt)) {
        curTurn.records.push({ kind: "sys_exec_start", stepIndex, createdMs });
      } else if (/\[plan review\]\s*Plan mode is on:\s*this turn runs on the planning model/i.test(txt)) {
        curTurn.records.push({ kind: "sys_plan_review_start", stepIndex, createdMs });
      }
      continue;
    }

    if (typ !== "PLANNER_RESPONSE") continue;

    const toolCalls = extractToolCalls(rec);
    const toolNames = [];
    let handoffTool = null;
    let focusTitle = "";

    for (const tc of toolCalls) {
      const fnName = String(tc.name || tc.toolName || tc.function?.name || "").trim();
      if (!fnName) continue;
      toolNames.push(fnName);
      if (fnName === "update_focus") {
        const fArgs = parseToolArgs(tc.args ?? tc.arguments ?? tc.function?.arguments);
        const fTxt = String(fArgs.focus || "").replace(/\s+/g, " ").trim();
        if (fTxt) focusTitle = fTxt.slice(0, 120);
      } else if (fnName === "exit_plan_mode" || fnName === "enter_plan_mode") {
        const args = parseToolArgs(tc.args ?? tc.arguments ?? tc.function?.arguments);
        const textVal = fnName === "exit_plan_mode" ? String(args.plan || "") : String(args.reason || "");
        const hasTrunc = Array.isArray(rec.truncated_fields) && rec.truncated_fields.length > 0;
        if (hasTrunc || !textVal || textVal.includes("... [truncated")) {
          neededFullSteps.add(stepIndex);
        }
        handoffTool = {
          toolName: fnName,
          inlineText: textVal,
        };
      }
    }

    const msgText = extractMessageText(rec).trim();
    const sqlCall = sqlCallByStep.get(stepIndex) || null;
    const stepStats = buildStepBucket(rec, sqlCall, customPricingRules);

    curTurn.records.push({
      kind: "model_step",
      stepIndex,
      createdMs,
      toolNames,
      focusTitle,
      handoffTool,
      hasVisibleText: msgText.length > 0,
      textPreview: msgText.slice(0, 120),
      textFingerprint: normalizeFingerprint(msgText, 48),
      sqlIsPlanning: Boolean(sqlCall?.isPlanning),
      ...stepStats,
    });
  }

  // Stream-read full plan/reason text only for truncated handoff steps
  const fullHandoffs = await readFullHandoffPayloads(loc.fullTranscriptPath, neededFullSteps);

  // Collect child subagents & Session-Mesh Forks and map them to turns
  const subagentsAll = collectSubagentUsage(cid, searchRoots, {
    forkJobsPath: fjPath,
    customPricingRules,
    force,
  });

  const turnsOut = [];
  const overallPlanner = createEmptyTokenBucket();
  const overallExecutor = createEmptyTokenBucket();
  const overallSingle = createEmptyTokenBucket();
  const overallSubagents = createEmptyTokenBucket();
  const overallTotal = createEmptyTokenBucket();
  let dualModeTurns = 0;
  let singleModeTurns = 0;
  let switchedTurns = 0;

  for (let tIdx = 0; tIdx < rawTurns.length; tIdx += 1) {
    const rt = rawTurns[tIdx];
    const modelSteps = rt.records.filter((r) => r.kind === "model_step");
    const hasExplicitOrchestratorSignal = rt.records.some(
      (r) =>
        r.kind === "sys_exec_start" ||
        r.kind === "sys_plan_review_start" ||
        Boolean(r.handoffTool)
    );

    // State machine assigning role to each model_step
    let activeRole = hasExplicitOrchestratorSignal ? "planner" : "single";
    const annotatedSteps = [];
    const handoffs = [];

    for (const ev of rt.records) {
      if (ev.kind === "sys_exec_start") {
        activeRole = "executor";
        continue;
      }
      if (ev.kind === "sys_plan_review_start") {
        activeRole = "planner_review";
        continue;
      }
      if (ev.kind !== "model_step") continue;

      let stepRole = activeRole;
      if (ev.handoffTool?.toolName === "exit_plan_mode") {
        stepRole = activeRole === "planner_review" ? "planner_review" : "planner";
      } else if (ev.handoffTool?.toolName === "enter_plan_mode") {
        stepRole = "executor";
      }

      const stepObj = { ...ev, role: stepRole };
      annotatedSteps.push(stepObj);

      if (ev.handoffTool) {
        const fullText = clampHandoffText(
          fullHandoffs.get(ev.stepIndex) || ev.handoffTool.inlineText || ""
        );
        const direction =
          ev.handoffTool.toolName === "exit_plan_mode" ? "plan_to_exec" : "exec_to_plan_review";
        handoffs.push({
          handoffId: `t${tIdx}-h${handoffs.length}`,
          stepIndex: ev.stepIndex,
          toolName: ev.handoffTool.toolName,
          direction,
          fromRole: stepRole,
          fromModel: ev.shortLabel,
          fromModelFull: ev.modelLabel,
          toRole: direction === "plan_to_exec" ? "executor" : "planner_review",
          toModel: "",
          toModelFull: "",
          title: extractHandoffTitle(ev.handoffTool.toolName, fullText),
          fullText,
          charCount: fullText.length,
          timestamp: ev.createdMs > 0 ? new Date(ev.createdMs).toISOString() : null,
        });
        // Immediate fallback transition in case SYSTEM_MESSAGE was absent/trimmed
        activeRole = direction === "plan_to_exec" ? "executor" : "planner_review";
      }
    }

    // Backfill `toModel` and `nextPhaseStartStep` on each handoff from the next step after that handoff
    for (const h of handoffs) {
      const nextStep = annotatedSteps.find((s) => s.stepIndex > h.stepIndex);
      if (nextStep) {
        h.toModel = nextStep.shortLabel;
        h.toModelFull = nextStep.modelLabel;
        h.nextPhaseStartStep = nextStep.stepIndex;
      } else {
        h.nextPhaseStartStep = null;
      }
    }

    // Assign subagents belonging to this turn window before filtering empty cancelled turns
    const turnStartSec = rt.startedAtMs > 0 ? Math.floor(rt.startedAtMs / 1000) : 0;
    const nextRt = rawTurns[tIdx + 1];
    const nextStartSec = nextRt && nextRt.startedAtMs > 0 ? Math.floor(nextRt.startedAtMs / 1000) : Infinity;
    const nextUserStep = nextRt ? nextRt.userStepIndex : Infinity;

    const turnSubagents = [];
    for (const sub of subagentsAll) {
      if (sub._assigned) continue;
      const matchByStep =
        sub.parentStepIdx >= 0 &&
        sub.parentStepIdx >= rt.userStepIndex &&
        sub.parentStepIdx < nextUserStep;
      const matchByTime =
        sub.parentStepIdx < 0 &&
        turnStartSec > 0 &&
        sub.startedAtSec >= turnStartSec - 2 &&
        sub.startedAtSec < nextStartSec;
      if (matchByStep || matchByTime) {
        sub._assigned = true;
        turnSubagents.push(sub);
      }
    }

    // Skip cancelled / empty USER_INPUT shell turns with zero model responses and zero subagents
    // (they never render an `agent-response` in the chat DOM)
    if (annotatedSteps.length === 0 && turnSubagents.length === 0) {
      continue;
    }

    const outTurnIdx = turnsOut.length;
    for (let hIdx = 0; hIdx < handoffs.length; hIdx += 1) {
      handoffs[hIdx].handoffId = `t${outTurnIdx}-h${hIdx}`;
    }

    const uniqueModels = [...new Set(annotatedSteps.map((s) => s.shortLabel).filter(Boolean))];
    let mode = "single";
    if (hasExplicitOrchestratorSignal) {
      mode = "dual";
    } else if (uniqueModels.length >= 2) {
      mode = "switched";
    }

    if (mode === "dual") dualModeTurns += 1;
    else if (mode === "switched") switchedTurns += 1;
    else singleModeTurns += 1;

    // Group contiguous steps into ordered phases
    const phases = [];
    for (const st of annotatedSteps) {
      const phaseKey = mode === "switched" ? `model:${st.shortLabel}` : `role:${st.role}`;
      const prev = phases[phases.length - 1];
      if (prev && prev._key === phaseKey) {
        prev._steps.push(st);
        prev.stepRange[1] = st.stepIndex;
        if (st.createdMs > prev._endMs) prev._endMs = st.createdMs;
      } else {
        phases.push({
          _key: phaseKey,
          phaseId: `t${outTurnIdx}-p${phases.length}`,
          role: st.role,
          stepRange: [st.stepIndex, st.stepIndex],
          _startMs: st.createdMs,
          _endMs: st.createdMs,
          _steps: [st],
        });
      }
    }

    const finalizedPhases = phases.map((p) => {
      const agg = summarizeRoleAggregate(p._steps);
      return {
        phaseId: p.phaseId,
        role: p.role,
        primaryModelLabel: agg.primaryModel,
        primaryModelFull: agg.primaryModelFull,
        stepRange: p.stepRange,
        stepCount: agg.stepCount,
        durationMs: p._endMs >= p._startMs ? p._endMs - p._startMs : 0,
        models: agg.models,
        tokens: agg.tokens,
      };
    });

    // Build 1:1 DOM-aligned `workBlocks` (each contiguous run of non-visible steps -> worked-for-collapsible)
    // and `visibleResponses` (each visible-text step -> planner-response-text)
    const workBlocks = [];
    const visibleResponses = [];
    let openWorkSteps = [];
    const handoffByStep = new Map(handoffs.map((h) => [h.stepIndex, h]));

    const flushWorkBlock = () => {
      if (openWorkSteps.length === 0) return;
      const segs = [];
      const blockHandoffs = [];
      const blockTokens = createEmptyTokenBucket();
      for (const st of openWorkSteps) {
        mergeTokenBuckets(blockTokens, st.bucket);
        const segKey = mode === "switched" ? st.shortLabel : `${st.role}|${st.shortLabel}`;
        const prevSeg = segs[segs.length - 1];
        if (prevSeg && prevSeg._key === segKey) {
          prevSeg.stepCount += 1;
          prevSeg.stepRange[1] = st.stepIndex;
          mergeTokenBuckets(prevSeg.tokens, st.bucket);
        } else {
          const tb = createEmptyTokenBucket();
          mergeTokenBuckets(tb, st.bucket);
          segs.push({
            _key: segKey,
            role: st.role,
            modelLabel: st.shortLabel,
            modelFull: st.modelLabel,
            stepCount: 1,
            stepRange: [st.stepIndex, st.stepIndex],
            tokens: tb,
          });
        }
        const h = handoffByStep.get(st.stepIndex);
        if (h) blockHandoffs.push(h);
      }
      finalizeBucket(blockTokens);
      const cleanSegs = segs.map(({ _key, ...rest }) => ({ ...rest, tokens: finalizeBucket(rest.tokens) }));
      const roleSet = new Set(cleanSegs.map((s) => (s.role === "planner_review" ? "planner" : s.role)));
      workBlocks.push({
        blockIndex: workBlocks.length,
        stepRange: [openWorkSteps[0].stepIndex, openWorkSteps[openWorkSteps.length - 1].stepIndex],
        stepCount: openWorkSteps.length,
        isDualInBlock: roleSet.size >= 2 || blockHandoffs.length > 0 || cleanSegs.length >= 2,
        segments: cleanSegs,
        handoffs: blockHandoffs,
        tokens: blockTokens,
      });
      openWorkSteps = [];
    };

    for (const st of annotatedSteps) {
      if (!st.hasVisibleText) {
        openWorkSteps.push(st);
      } else {
        flushWorkBlock();
        visibleResponses.push({
          responseIndex: visibleResponses.length,
          stepIndex: st.stepIndex,
          role: st.role,
          modelSlug: st.slug,
          modelLabel: st.shortLabel,
          modelFull: st.modelLabel,
          textPreview: st.textPreview,
          textFingerprint: st.textFingerprint,
          handoff: handoffByStep.get(st.stepIndex) || null,
          tokens: st.bucket,
        });
      }
    }
    flushWorkBlock();

    const plannerSteps = annotatedSteps.filter((s) => s.role === "planner" || s.role === "planner_review");
    const executorSteps = annotatedSteps.filter((s) => s.role === "executor");
    const singleSteps = annotatedSteps.filter((s) => s.role === "single");

    const plannerAgg = mode === "dual" ? summarizeRoleAggregate(plannerSteps) : null;
    const executorAgg = mode === "dual" ? summarizeRoleAggregate(executorSteps) : null;
    const singleAgg = mode !== "dual" ? summarizeRoleAggregate(annotatedSteps) : null;

    let subagentsAgg = null;
    if (turnSubagents.length > 0) {
      const subBucket = createEmptyTokenBucket();
      for (const s of turnSubagents) mergeTokenBuckets(subBucket, s.tokens);
      finalizeBucket(subBucket);
      subagentsAgg = {
        count: turnSubagents.length,
        items: turnSubagents.map(({ _assigned, ...clean }) => clean),
        tokens: subBucket,
      };
    }

    const turnOverall = createEmptyTokenBucket();
    if (plannerAgg) {
      mergeTokenBuckets(turnOverall, plannerAgg.tokens);
      mergeTokenBuckets(overallPlanner, plannerAgg.tokens);
    }
    if (executorAgg) {
      mergeTokenBuckets(turnOverall, executorAgg.tokens);
      mergeTokenBuckets(overallExecutor, executorAgg.tokens);
    }
    if (singleAgg) {
      mergeTokenBuckets(turnOverall, singleAgg.tokens);
      mergeTokenBuckets(overallSingle, singleAgg.tokens);
    }
    if (subagentsAgg) {
      mergeTokenBuckets(turnOverall, subagentsAgg.tokens);
      mergeTokenBuckets(overallSubagents, subagentsAgg.tokens);
    }
    finalizeBucket(turnOverall);
    mergeTokenBuckets(overallTotal, turnOverall);

    // Build contiguous step-index spans covering each model step AND its trailing tool-result steps
    const maxTurnStepBound = Number.isFinite(nextUserStep)
      ? Math.max(annotatedSteps[annotatedSteps.length - 1]?.stepIndex || 0, nextUserStep - 1)
      : (annotatedSteps[annotatedSteps.length - 1]?.stepIndex || 0) + 64;

    const stepSpans = [];
    for (const st of annotatedSteps) {
      const spanKey = `${st.role}|${st.shortLabel}`;
      const prev = stepSpans[stepSpans.length - 1];
      if (prev && prev._key === spanKey) {
        prev.endStep = st.stepIndex;
      } else {
        stepSpans.push({
          _key: spanKey,
          startStep: st.stepIndex,
          endStep: st.stepIndex,
          role: st.role,
          modelLabel: st.shortLabel,
          modelFull: st.modelLabel,
        });
      }
    }
    const cleanStepSpans = stepSpans.map((sp, idx) => {
      const nextSp = stepSpans[idx + 1];
      const extendedEnd = nextSp ? Math.max(sp.endStep, nextSp.startStep - 1) : Math.max(sp.endStep, maxTurnStepBound);
      return {
        startStep: sp.startStep,
        endStep: extendedEnd,
        role: sp.role,
        modelLabel: sp.modelLabel,
        modelFull: sp.modelFull,
      };
    });

    const stepMeta = annotatedSteps.map((st, idx) => {
      const nextSt = annotatedSteps[idx + 1];
      return {
        stepIndex: st.stepIndex,
        endStep: nextSt ? Math.max(st.stepIndex, nextSt.stepIndex - 1) : Math.max(st.stepIndex, maxTurnStepBound),
        role: st.role,
        modelLabel: st.shortLabel,
        modelFull: st.modelLabel,
        tokens: st.bucket,
      };
    });

    // Group `update_focus` tool calls into spans (split on visible text boundaries)
    // so collapsed secondary tool-group headers can show exact roles
    const focusSpans = [];
    let activeFocus = null;
    for (let i = 0; i < annotatedSteps.length; i += 1) {
      const st = annotatedSteps[i];
      if (st.hasVisibleText) {
        activeFocus = null;
        continue;
      }
      if (st.focusTitle) {
        activeFocus = {
          focusTitle: st.focusTitle,
          startStep: st.stepIndex,
          endStep: st.stepIndex,
          roles: [{ role: st.role, modelLabel: st.shortLabel }],
        };
        focusSpans.push(activeFocus);
      } else if (activeFocus) {
        activeFocus.endStep = st.stepIndex;
        const lastR = activeFocus.roles[activeFocus.roles.length - 1];
        if (!lastR || lastR.role !== st.role || lastR.modelLabel !== st.shortLabel) {
          activeFocus.roles.push({ role: st.role, modelLabel: st.shortLabel });
        }
      }
    }
    for (let i = 0; i < focusSpans.length; i += 1) {
      const nextStepAfter = annotatedSteps.find((s) => s.stepIndex > focusSpans[i].endStep);
      const upperBound = nextStepAfter ? nextStepAfter.stepIndex - 1 : maxTurnStepBound;
      focusSpans[i].endStep = Math.max(focusSpans[i].endStep, upperBound);
    }

    turnsOut.push({
      turnIndex: outTurnIdx,
      userStepIndex: rt.userStepIndex,
      userPromptPreview: rt.userPromptPreview,
      userPromptFingerprint: rt.userPromptFingerprint,
      startedAt: rt.startedAtMs > 0 ? new Date(rt.startedAtMs).toISOString() : null,
      completedAt: rt.completedAtMs > 0 ? new Date(rt.completedAtMs).toISOString() : null,
      durationMs: rt.completedAtMs >= rt.startedAtMs ? rt.completedAtMs - rt.startedAtMs : 0,
      mode,
      isDualMode: mode === "dual",
      phases: finalizedPhases,
      handoffs,
      workBlocks,
      visibleResponses,
      stepSpans: cleanStepSpans,
      stepMeta,
      focusSpans,
      footer: {
        isDualMode: mode === "dual",
        mode,
        planner: plannerAgg,
        executor: executorAgg,
        single: singleAgg,
        subagents: subagentsAgg,
        overall: turnOverall,
      },
    });
  }

  // Attach any orphan subagents with missing timestamps to the last turn if turns exist
  const unassignedSubs = subagentsAll.filter((s) => !s._assigned);
  if (unassignedSubs.length > 0 && turnsOut.length > 0) {
    const lastTurn = turnsOut[turnsOut.length - 1];
    const subBucket = lastTurn.footer.subagents
      ? { ...lastTurn.footer.subagents.tokens }
      : createEmptyTokenBucket();
    const existingItems = lastTurn.footer.subagents ? [...lastTurn.footer.subagents.items] : [];
    for (const s of unassignedSubs) {
      mergeTokenBuckets(subBucket, s.tokens);
      mergeTokenBuckets(overallSubagents, s.tokens);
      mergeTokenBuckets(lastTurn.footer.overall, s.tokens);
      mergeTokenBuckets(overallTotal, s.tokens);
      const { _assigned, ...clean } = s;
      existingItems.push(clean);
    }
    finalizeBucket(subBucket);
    finalizeBucket(lastTurn.footer.overall);
    lastTurn.footer.subagents = {
      count: existingItems.length,
      items: existingItems,
      tokens: subBucket,
    };
  }

  finalizeBucket(overallPlanner);
  finalizeBucket(overallExecutor);
  finalizeBucket(overallSingle);
  finalizeBucket(overallSubagents);
  finalizeBucket(overallTotal);

  const result = {
    schemaVersion: "prism.v1",
    conversationId: cid,
    found: true,
    container: loc.containerKey,
    dataSource: parsedDb ? "sqlite+transcript" : "transcript-only",
    pricingSource,
    isSideQuestion,
    forkParentId,
    forkStepIdx,
    updatedAt: new Date().toISOString(),
    summary: {
      totalTurns: turnsOut.length,
      dualModeTurns,
      singleModeTurns,
      switchedTurns,
      totals: {
        planner: overallPlanner,
        executor: overallExecutor,
        single: overallSingle,
        subagents: overallSubagents,
        overall: overallTotal,
      },
    },
    turns: turnsOut,
  };

  if (attributionCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = attributionCache.keys().next().value;
    if (oldestKey) attributionCache.delete(oldestKey);
  }
  attributionCache.set(cacheKey, { sig: combinedSig, result });
  return result;
}
