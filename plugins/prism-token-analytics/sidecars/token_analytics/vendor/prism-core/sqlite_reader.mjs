/**
 * Pure read-only local SQLite + Protobuf Token Analytics engine for Antigravity Sidecar.
 *
 * Derived in part from Chuanban Token Analytics v6.2.2 by 忒修斯的船板 (Anarcadia) (MIT License),
 * with multi-level subagent/Fork/worktree attribution enhancements by TrustedInstaller64.
 * See root LICENSE and NOTICE for complete attribution details.
 *
 * - Zero external dependencies (Node >= 22.13 `node:sqlite`).
 * - Strictly read-only: never writes to conversation DBs, never reads credentials,
 *   never makes network calls.
 * - Supports Insiders (`~/.gemini/antigravity-insiders`), Stable (`~/.gemini/antigravity`),
 *   CLI (`~/.gemini/antigravity-cli`), and combined multi-container views with mtime/size incremental caching.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let DatabaseSync = null;
try {
  const mod = await import("node:sqlite");
  DatabaseSync = mod.DatabaseSync;
} catch {
  DatabaseSync = null;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

const SLUG_LABELS = {
  "gemini-pro-orchestrator": "Orchestrator (Carbon)",
  "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
  "gemini-pro-orchestrator-g1-pro": "Orchestrator (Argon)",
  "gemini-pro-orchestrator-argon": "Orchestrator (Argon)",
  "gemini-pro-orchestrator-carbon": "Orchestrator (Carbon)",
  "gemini-flash-worker-agy": "Gemini 4 Hydrogen (Orchestrator)",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
  "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh": "Gemini 4 Hydrogen (Extra High)",
  "gemini-4-hydrogen-sonar": "Gemini 4 Hydrogen (Sonar)",
  "gemini-4-hydrogen-tiered-high": "Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-tiered-xhigh": "Gemini 4 Hydrogen (Extra High)",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-4-argon-b": "Gemini 4 Argon (High)",
  "gemini-4-argon-low": "Gemini 4 Argon (Low)",
  "gemini-4-argon-medium": "Gemini 4 Argon (Medium)",
  "gemini-4-argon-high": "Gemini 4 Argon (High)",
  "gemini-4-argon-trial": "Gemini 4 Argon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-carbon-low": "Gemini 4 Carbon (Low)",
  "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
  "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-neon-low": "Gemini 4 Neon (Low)",
  "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
  "gemini-4-neon-high": "Gemini 4 Neon (High)",
  "gemini-4-neon-xhigh": "Gemini 4 Neon (XHigh)",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-3.8-flash-n": "Gemini 3.8 Flash",
  "gemini-3.8-flash-low": "Gemini 3.8 Flash (Low)",
  "gemini-3.8-flash-medium": "Gemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-high": "Gemini 3.8 Flash (High)",
  "gemini-3.8-flash-tiered": "Gemini 3.8 Flash",
  "gemini-3.7-flash": "Gemini 3.7 Flash",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash Lite",
  "gemini-3-pro": "Gemini 3 Pro",
  "gemini-2.5-pro": "Gemini 2.5 Pro",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-sonnet-5-5-low": "Claude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium": "Claude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high": "Claude Sonnet 5.5 (High)",
  "claude-opus-4-6": "Claude Opus 4.6",
  "claude-opus-4-6-thinking": "Claude Opus 4.6 (Thinking)",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-opus-5-5-low": "Claude Opus 5.5 (Low)",
  "claude-opus-5-5-medium": "Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-high": "Claude Opus 5.5 (High)",
  "claude-opus-5-5-max": "Claude Opus 5.5 (Max)",
  "gpt-oss-120b-medium": "GPT-OSS 120B (Medium)",
  "gpt-oss-120b-maas": "GPT-OSS 120B",
  "gpt-oss-20b-maas": "GPT-OSS 20B",
};

const MEM_FILE_RE = /(?:^|[\\/])MEMORY\.md$|[\\/]\.gemini[\\/]antigravity(?:-(?:insiders|cli))?[\\/]knowledge[\\/]|[\\/]memories[\\/]/i;

// --- Minimal zero-copy Protobuf wire reader ---
function readVarint(buf, pos) {
  let lo = 0;
  let hi = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length && shift < 64) {
    const b = buf[i++];
    if (shift < 28) {
      lo |= (b & 0x7f) << shift;
    } else if (shift === 28) {
      lo |= (b & 0x0f) << 28;
      hi |= (b & 0x70) >>> 4;
    } else {
      hi |= (b & 0x7f) << (shift - 32);
    }
    if ((b & 0x80) === 0) {
      const val = hi === 0 ? lo >>> 0 : (hi >>> 0) * 4294967296 + (lo >>> 0);
      return { val, next: i };
    }
    shift += 7;
  }
  return null;
}

function parseProtoAll(buf, allowPartial = false) {
  const out = [];
  if (!buf || !buf.length) return out;
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let i = 0;
  while (i < view.length) {
    const tag = readVarint(view, i);
    if (!tag) break;
    i = tag.next;
    const f = tag.val >>> 3;
    const w = tag.val & 7;
    if (f === 0) break;
    if (w === 0) {
      const v = readVarint(view, i);
      if (!v) break;
      out.push({ f, w, v: v.val });
      i = v.next;
    } else if (w === 1) {
      if (i + 8 > view.length) break;
      out.push({ f, w, buf: view.subarray(i, i + 8) });
      i += 8;
    } else if (w === 2) {
      const len = readVarint(view, i);
      if (!len) break;
      i = len.next;
      const end = i + len.val;
      if (end > view.length) {
        if (allowPartial && i < view.length) {
          out.push({ f, w, buf: view.subarray(i), partial: true });
        }
        break;
      }
      out.push({ f, w, buf: view.subarray(i, end) });
      i = end;
    } else if (w === 5) {
      if (i + 4 > view.length) break;
      out.push({ f, w, buf: view.subarray(i, i + 4) });
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function parsePackedVarints(buf) {
  const out = [];
  if (!buf || !buf.length) return out;
  let i = 0;
  while (i < buf.length) {
    const r = readVarint(buf, i);
    if (!r) break;
    out.push(r.val);
    i = r.next;
  }
  return out;
}

const getField = (fields, n) => fields.find((x) => x.f === n);
const getAllFields = (fields, n) => fields.filter((x) => x.f === n);
const fieldToStr = (fld) => (fld?.buf ? textDecoder.decode(fld.buf) : "");

// --- Offline API Pricing (aligned with v6.1.7, supports user/config.json tokenPricing override) ---
export function parseCustomPricingRules(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    const keyNorm = String(k || "").trim().toLowerCase();
    if (!keyNorm || !v) continue;
    const inR = Number(Array.isArray(v) ? v[0] : v.in ?? v.input);
    const cacheR = Number(Array.isArray(v) ? v[1] : v.cache ?? v.cacheRead);
    const outR = Number(Array.isArray(v) ? v[2] : v.out ?? v.output);
    if (Number.isFinite(inR) && Number.isFinite(outR)) {
      out.push({
        keyNorm,
        rate: {
          in: Math.max(0, inR),
          cache: Number.isFinite(cacheR) ? Math.max(0, cacheR) : Math.max(0, inR * 0.1),
          out: Math.max(0, outR),
          approx: Boolean(v.approx),
          custom: true,
        },
      });
    }
  }
  return out;
}

export function resolveEffectiveUiLang(hostCfg, edition = "zh") {
  const explicit = hostCfg?.uiLang === "en" || hostCfg?.uiLang === "zh-CN" ? hostCfg.uiLang : "";
  // Appearance [ EN | 中文 ] toggle persists `modules.i18n: false` (EN) / `true` (中文) via daemon.mjs
  if (hostCfg?.i18nEnabled === false) {
    return "en";
  }
  if (explicit) {
    return explicit;
  }
  if (edition === "en") {
    return "en";
  }
  return "zh-CN";
}

export function readHostPatchConfig(customConfigPath = "", geminiRoot = "") {
  const baseGemini = geminiRoot ? path.resolve(geminiRoot) : path.join(os.homedir(), ".gemini");
  const candidates = customConfigPath
    ? [customConfigPath]
    : [
        path.join(baseGemini, "antigravity", "theme-patch", "user", "config.json"),
        path.join(baseGemini, "antigravity-insiders", "theme-patch", "user", "config.json"),
        path.join(baseGemini, "antigravity-cli", "theme-patch", "user", "config.json"),
      ];
  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const rawText = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
      const raw = JSON.parse(rawText);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const uiLang = raw.uiLang === "en" || raw.uiLang === "zh-CN" ? raw.uiLang : "";
        const i18nEnabled =
          raw.modules && typeof raw.modules === "object" && typeof raw.modules.i18n === "boolean"
            ? raw.modules.i18n
            : null;
        const customRules = parseCustomPricingRules(raw.tokenPricing);
        return {
          found: true,
          path: cfgPath,
          uiLang,
          i18nEnabled,
          customRules,
          rawTokenPricing: raw.tokenPricing && typeof raw.tokenPricing === "object" ? raw.tokenPricing : null,
        };
      }
    } catch {}
  }
  return { found: false, path: "", uiLang: "", i18nEnabled: null, customRules: [], rawTokenPricing: null };
}

export function resolveModelPricing(modelName, poolName, customRules = []) {
  const s = String(modelName || "").trim().toLowerCase();
  const p = String(poolName || "").trim();
  if (Array.isArray(customRules) && customRules.length > 0) {
    for (const entry of customRules) {
      if (s === entry.keyNorm || s.includes(entry.keyNorm)) {
        return entry.rate;
      }
    }
  }
  if (s.includes("opus 5") || s.includes("opus-5")) return { in: 4.0, cache: 0.2, out: 20.0, approx: false, custom: false };
  if (s.includes("opus")) return { in: 5.0, cache: 0.5, out: 25.0, approx: false, custom: false };
  if (s.includes("sonnet 5") || s.includes("sonnet-5")) return { in: 2.0, cache: 0.1, out: 10.0, approx: false, custom: false };
  if (s.includes("sonnet")) return { in: 3.0, cache: 0.3, out: 15.0, approx: false, custom: false };
  if (s.includes("haiku 5") || s.includes("haiku-5")) return { in: 0.1, cache: 0.01, out: 0.5, approx: false, custom: false };
  if (s.includes("haiku")) return { in: 1.0, cache: 0.1, out: 5.0, approx: false, custom: false };
  if (s.includes("gpt-oss 120b") || s.includes("gpt-oss-120b")) return { in: 0.15, cache: 0.04, out: 0.6, approx: false, custom: false };
  if (s.includes("gpt-oss 20b") || s.includes("gpt-oss-20b") || s.includes("gpt-oss")) return { in: 0.075, cache: 0.02, out: 0.3, approx: false, custom: false };
  if (s.includes("hydrogen")) return { in: 0.75, cache: 0.075, out: 3.75, approx: true, custom: false };
  if (s.includes("3.8 flash") || s.includes("3.8-flash")) return { in: 0.75, cache: 0.075, out: 3.75, approx: false, custom: false };
  if (s.includes("3.7 flash") || s.includes("3.7-flash") || s.includes("3.6 flash")) return { in: 0.75, cache: 0.075, out: 3.75, approx: true, custom: false };
  if (s.includes("flash lite") || s.includes("flash-lite")) return { in: 0.3, cache: 0.03, out: 2.5, approx: false, custom: false };
  if (s.includes("flash")) return { in: 0.3, cache: 0.03, out: 2.5, approx: false, custom: false };
  if (s.includes("2.5 pro") || s.includes("2.5-pro")) return { in: 1.25, cache: 0.125, out: 10.0, approx: false, custom: false };
  if (s.includes("3 pro") || s.includes("3.1 pro") || s.includes("3-pro") || s.includes("3.1-pro")) return { in: 2.0, cache: 0.2, out: 12.0, approx: false, custom: false };
  if (s.includes("carbon") || s.includes("neon") || s.includes("argon") || s.includes("orchestrator") || s.includes("gemini 4")) {
    return { in: 2.0, cache: 0.2, out: 12.0, approx: true, custom: false };
  }
  if (p === "Claude") return { in: 2.0, cache: 0.1, out: 10.0, approx: true, custom: false };
  return { in: 2.0, cache: 0.2, out: 12.0, approx: true, custom: false };
}

function estimateCallCost(call, rateOverride = null) {
  const r = rateOverride || resolveModelPricing(call.model, call.pool);
  return (call.inTok / 1e6) * r.in + (call.cacheRead / 1e6) * r.cache + (call.outTok / 1e6) * r.out;
}

function classifyPool({ label = "", slug = "", modelEnum = "", usedClaude = "", apiProvider = 0 }) {
  const combined = `${label} ${slug} ${modelEnum}`.toLowerCase();
  if (combined.includes("argon")) return "Argon";
  if (combined.includes("claude") || combined.includes("gpt")) return "Claude";
  if (combined.includes("gemini") || combined.includes("orchestrator")) return "Gemini";
  if (apiProvider === 26 || apiProvider === 31 || apiProvider === 32) return "Claude";
  if (String(usedClaude).toLowerCase() === "true") return "Claude";
  return "Gemini";
}

function normalizeModelLabel({ label = "", slug = "", modelEnum = "", enumId = 0 }) {
  const tl = String(label || "").trim();
  if (tl) return tl;
  const ts = String(slug || "").trim();
  if (ts && SLUG_LABELS[ts]) return SLUG_LABELS[ts];
  if (ts) return ts;
  if (modelEnum) return String(modelEnum).trim();
  return `model-${enumId || "unknown"}`;
}

function formatOrchestratorLabel(label) {
  const tl = String(label || "").trim();
  if (!tl || /orchestrator/i.test(tl)) return tl;
  let core = tl.replace(/^Gemini\s+4\s+/i, "");
  const m = core.match(/^(.+?)\s*\(([^()]+)\)$/);
  if (m) core = `${m[1].trim()} · ${m[2].trim()}`;
  return `Orchestrator (${core})`;
}

function normalizeSlashPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    s = s.slice(7);
    try { s = decodeURIComponent(s); } catch {}
  }
  s = s.replace(/\\/g, "/");
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  if (!s.startsWith("//")) s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, "");
  return s || "/";
}

const NORM_TMP = normalizeSlashPath(os.tmpdir()).toLowerCase();
function isTempPath(p) {
  if (!p) return false;
  const low = p.toLowerCase();
  if (NORM_TMP.length > 1 && (low === NORM_TMP || low.startsWith(`${NORM_TMP}/`))) return true;
  return /^(?:\/private)?\/tmp(?:\/|$)|^\/var\/folders(?:\/|$)|^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/i.test(low);
}

const WORKTREE_RE = /(?:^|\/)worktrees\/([^/]+)-mf-([^/]+)(?:\/|$)/i;

export function parseWorktreePath(rawPath) {
  const norm = normalizeSlashPath(rawPath);
  if (!norm) return null;
  const m = norm.match(WORKTREE_RE);
  if (!m) return null;
  const repoName = String(m[1] || "").trim();
  const shortJobId = String(m[2] || "").trim().replace(/^mf-/i, "");
  if (!repoName || !shortJobId) return null;
  return {
    repoName,
    shortJobId,
    jobId: `mf-${shortJobId}`,
    worktreePath: norm,
  };
}

function extractWorkspacePaths(workspaceUris) {
  if (Array.isArray(workspaceUris)) {
    return workspaceUris.map(normalizeSlashPath).filter(Boolean);
  }
  const str = String(workspaceUris || "").trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const arr = JSON.parse(str);
      if (Array.isArray(arr)) return arr.map(normalizeSlashPath).filter(Boolean);
    } catch {}
  } else {
    const p = normalizeSlashPath(str);
    if (p) return [p];
  }
  return [];
}

function detectWorktreeFromUris(...uriSources) {
  for (const src of uriSources) {
    for (const p of extractWorkspacePaths(src)) {
      const hit = parseWorktreePath(p);
      if (hit) return hit;
    }
  }
  return null;
}

function projectFromExplicitPath(rawPath) {
  const norm = normalizeSlashPath(rawPath);
  if (!norm || norm === "/") return null;
  if (parseWorktreePath(norm)) return null;
  const parts = norm.split("/").filter(Boolean);
  const name = parts[parts.length - 1] || norm;
  return { key: norm.toLowerCase(), name, path: norm, isWorktree: false };
}

function normalizeProject(workspaceUris, projectId = "") {
  const paths = extractWorkspacePaths(workspaceUris);
  const realNonTemp = paths.find((p) => !parseWorktreePath(p) && !isTempPath(p));
  if (realNonTemp) {
    const parts = realNonTemp.split("/").filter(Boolean);
    const name = parts[parts.length - 1] || realNonTemp;
    return { key: realNonTemp.toLowerCase(), name, path: realNonTemp, isWorktree: false };
  }
  const wt = paths.map(parseWorktreePath).find(Boolean);
  if (wt) {
    return {
      key: wt.repoName.toLowerCase(),
      name: wt.repoName,
      path: "",
      isWorktree: true,
      worktreeRepo: wt.repoName,
      worktreeJobId: wt.jobId,
    };
  }
  const nonTemp = paths.find((p) => !isTempPath(p));
  const chosen = nonTemp || paths[0] || "";
  if (!chosen || (projectId === "outside-of-project" && !nonTemp)) {
    return { key: "__none__", name: "未绑定项目", path: "", isWorktree: false };
  }
  if (isTempPath(chosen)) {
    return { key: "__tmp__", name: "临时目录 (/tmp)", path: "/tmp", isWorktree: false };
  }
  const parts = chosen.split("/").filter(Boolean);
  const name = parts[parts.length - 1] || chosen;
  return { key: chosen.toLowerCase(), name, path: chosen, isWorktree: false };
}

function toLocalDateStr(tsSec) {
  const d = new Date(tsSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function inspectStepMeta(metaBuf, isToolStep) {
  let ts = 0;
  let isExitPlan = false;
  let hasMemoryPath = false;
  if (!metaBuf || !metaBuf.length) return { ts, isExitPlan, hasMemoryPath };
  let toolChecked = !isToolStep;
  for (const fld of parseProtoAll(metaBuf, true)) {
    if (ts === 0 && fld.w === 2 && fld.buf.length >= 2 && fld.buf.length <= 24) {
      const sub = parseProtoAll(fld.buf);
      const sec = getField(sub, 1)?.v;
      if (sec && sec > 1700000000 && sec < 1950000000) ts = sec;
    } else if (!toolChecked && fld.f === 4 && fld.w === 2 && fld.buf.length >= 8) {
      toolChecked = true;
      let tName = "";
      let tArgs = null;
      for (const tc of parseProtoAll(fld.buf, true)) {
        if (tc.f === 2 && tc.w === 2 && !tc.partial) tName = textDecoder.decode(tc.buf);
        else if (tc.f === 3 && tc.w === 2) tArgs = tc.buf;
      }
      if (tName === "exit_plan_mode") isExitPlan = true;
      if (/^memory_/i.test(tName)) {
        hasMemoryPath = true;
      } else if (tArgs && tArgs.length > 0) {
        const sample = textDecoder.decode(tArgs.length > 2048 ? tArgs.subarray(0, 2048) : tArgs);
        if (/memory|memories|knowledge/i.test(sample) && MEM_FILE_RE.test(sample)) {
          hasMemoryPath = true;
        }
      }
    }
    if (ts > 0 && toolChecked) break;
  }
  return { ts, isExitPlan, hasMemoryPath };
}

function getFileSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    let walSig = "";
    try {
      const wst = fs.statSync(`${filePath}-wal`);
      walSig = `|${Math.trunc(wst.mtimeMs)}:${wst.size}`;
    } catch {}
    return { sig: `${Math.trunc(st.mtimeMs)}:${st.size}${walSig}`, mtimeSec: Math.floor(st.mtimeMs / 1000) };
  } catch {
    return null;
  }
}

function openRoDb(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
}

// --- Incremental Caches ---
const dbCache = new Map();        // dbPath -> { sig, parsed }
const summariesCache = new Map(); // summariesDbPath -> { sig, map }
const forkJobsCache = new Map();  // forkJobsPath -> { sig, data }

export function readForkJobs(forkJobsPath = "") {
  const resolvedPath = forkJobsPath
    ? path.resolve(forkJobsPath)
    : path.join(os.homedir(), ".gemini", "session-mesh", "state", "fork-jobs.json");
  const empty = () => ({ byForkConvId: new Map(), byJobId: new Map() });
  const sigInfo = getFileSig(resolvedPath);
  if (!sigInfo) {
    forkJobsCache.delete(resolvedPath);
    return empty();
  }
  const cached = forkJobsCache.get(resolvedPath);
  if (cached && cached.sig === sigInfo.sig) return cached.data;

  const byForkConvId = new Map();
  const byJobId = new Map();
  try {
    const rawText = fs.readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, "");
    const raw = JSON.parse(rawText);
    let entries = [];
    if (Array.isArray(raw)) {
      entries = raw.map((v, i) => [String(v?.jobId || v?.id || i), v]);
    } else if (raw && typeof raw === "object") {
      const bag = raw.jobs && typeof raw.jobs === "object" ? raw.jobs : raw;
      if (Array.isArray(bag)) {
        entries = bag.map((v, i) => [String(v?.jobId || v?.id || i), v]);
      } else {
        entries = Object.entries(bag);
      }
    }
    for (const [k, v] of entries) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rawJobId = String(v.jobId || v.id || k || "").trim();
      if (!rawJobId) continue;
      const shortJobId = rawJobId.replace(/^mf-/i, "");
      const canonicalJobId = shortJobId ? `mf-${shortJobId}` : rawJobId;
      const forkConversationId = String(
        v.forkConversationId || v.conversationId || v.childConversationId || v.workerConversationId || ""
      ).trim();
      const parentConversationId = String(
        v.parentConversationId || v.mainConversationId || v.sourceConversationId || v.callerConversationId || v.parentId || ""
      ).trim();
      const rawProjRoot = normalizeSlashPath(v.projectRoot || v.repoRoot || v.mainProjectRoot || v.targetRepo || "");
      const rawWsPath = normalizeSlashPath(v.workspacePath || v.worktreePath || v.cwd || "");
      const projFromRoot = projectFromExplicitPath(rawProjRoot);
      const projFromWs = projectFromExplicitPath(rawWsPath);
      const wtInfo = parseWorktreePath(rawWsPath) || parseWorktreePath(rawProjRoot);
      const explicitProj = projFromRoot || projFromWs || null;
      const repoName = explicitProj?.name || wtInfo?.repoName || String(v.repoName || v.projectName || "").trim();
      const title = String(v.title || v.taskTitle || v.goal || v.summary || "").trim();
      const createdAt = String(v.createdAt || v.startedAt || v.updatedAt || "").trim();
      const rawDescendants = Array.isArray(v.descendantConversationIds)
        ? v.descendantConversationIds
        : Array.isArray(v.childConversationIds)
          ? v.childConversationIds
          : [];
      const descendantConversationIds = [
        ...new Set(rawDescendants.map((x) => String(x || "").trim()).filter(Boolean)),
      ];

      if (!forkConversationId && !parentConversationId && !explicitProj && !wtInfo && !title) continue;

      const rec = {
        jobId: rawJobId,
        shortJobId,
        canonicalJobId,
        forkConversationId,
        parentConversationId,
        projectRoot: explicitProj?.path || "",
        explicitProj,
        worktreePath: wtInfo?.worktreePath || "",
        repoName,
        title,
        createdAt,
        descendantConversationIds,
      };
      if (forkConversationId) byForkConvId.set(forkConversationId, rec);
      byJobId.set(rawJobId, rec);
      byJobId.set(canonicalJobId, rec);
      if (shortJobId) byJobId.set(shortJobId, rec);
    }
  } catch {
    return empty();
  }
  const data = { byForkConvId, byJobId };
  forkJobsCache.set(resolvedPath, { sig: sigInfo.sig, data });
  return data;
}

function readSummaries(appDataDir) {
  const summariesPath = path.join(appDataDir, "conversation_summaries.db");
  const sigInfo = getFileSig(summariesPath);
  if (!sigInfo) return new Map();
  const cached = summariesCache.get(summariesPath);
  if (cached && cached.sig === sigInfo.sig) return cached.map;

  const map = new Map();
  let db = null;
  try {
    db = openRoDb(summariesPath);
    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, project_id, source,
                parent_conversation_id, agent_name, last_modified_time
         FROM conversation_summaries`
      )
      .all();
    for (const r of rows) {
      map.set(r.conversation_id, {
        title: String(r.title || "").trim(),
        workspaceUris: r.workspace_uris || "",
        projectId: String(r.project_id || "").trim(),
        source: String(r.source || "").trim(),
        parentId: String(r.parent_conversation_id || "").trim(),
        agentName: String(r.agent_name || "").trim(),
        lastModified: r.last_modified_time ? Math.floor(Date.parse(String(r.last_modified_time).replace(" ", "T")) / 1000) || 0 : 0,
      });
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
  summariesCache.set(summariesPath, { sig: sigInfo.sig, map });
  return map;
}

function extractUserPromptSnippet(payloadBuf, maxChars = 40) {
  if (!payloadBuf) return "";
  try {
    const top = parseProtoAll(payloadBuf);
    for (const f19 of getAllFields(top, 19)) {
      if (!f19?.buf) continue;
      const sub = parseProtoAll(f19.buf);
      const txt = fieldToStr(getField(sub, 2)).replace(/\s+/g, " ").trim();
      if (txt) {
        return txt.length > maxChars ? `${txt.slice(0, maxChars - 1)}…` : txt;
      }
    }
  } catch {}
  return "";
}

function parseConversationDb(dbPath, sigInfo) {
  const dbId = path.basename(dbPath, ".db");
  let db = null;
  try {
    db = openRoDb(dbPath);
    let trajParentId = "";
    let trajRootId = "";
    let workflowParentId = "";
    let workflowStepIdx = -1;
    let workflowRoleTitle = "";
    let trajWorkspaceUri = "";
    let trajProjectId = "";
    let trajectoryType = 0;
    let forkParentId = "";
    let forkStepIdx = -1;

    try {
      const tmRow = db.prepare("SELECT trajectory_type FROM trajectory_meta LIMIT 1").get();
      if (tmRow && tmRow.trajectory_type != null) {
        trajectoryType = Number(tmRow.trajectory_type) || 0;
      }
    } catch {}

    try {
      const prefRows = db.prepare("SELECT idx, data FROM parent_references ORDER BY idx DESC").all();
      for (const pr of prefRows) {
        if (!pr?.data) continue;
        const pf = parseProtoAll(pr.data);
        const pCid = fieldToStr(getField(pf, 6)).trim();
        if (pCid && pCid !== dbId) {
          forkParentId = pCid;
          forkStepIdx = Number(getField(pf, 2)?.v ?? -1);
          break;
        }
      }
    } catch {}

    const isSideQuestion = trajectoryType === 22;

    try {
      const mrow = db.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get();
      if (mrow?.data) {
        const mf = parseProtoAll(mrow.data);
        trajParentId = fieldToStr(getField(mf, 5)).trim();
        trajRootId = fieldToStr(getField(mf, 6)).trim();
        trajWorkspaceUri = fieldToStr(getField(mf, 7)).trim();
        trajProjectId = fieldToStr(getField(mf, 18)).trim();
        if (!trajWorkspaceUri) {
          const wsField = getField(mf, 1);
          if (wsField?.buf) {
            const wsSub = parseProtoAll(wsField.buf);
            trajWorkspaceUri = fieldToStr(getField(wsSub, 1)).trim() || fieldToStr(getField(wsSub, 2)).trim();
          }
        }
        const wfOuter = getField(mf, 12);
        if (wfOuter?.buf) {
          const wfSub = parseProtoAll(wfOuter.buf);
          const wfInfo = getField(wfSub, 1);
          if (wfInfo?.buf) {
            const wfFields = parseProtoAll(wfInfo.buf);
            const wfCid = fieldToStr(getField(wfFields, 1)).trim();
            if (wfCid && wfCid !== dbId) {
              workflowParentId = wfCid;
              workflowStepIdx = Number(getField(wfFields, 2)?.v ?? -1);
            }
            const wfDesc = fieldToStr(getField(wfFields, 4)).replace(/\s+/g, " ").trim();
            if (wfDesc) {
              workflowRoleTitle = wfDesc.length > 72 ? `${wfDesc.slice(0, 71)}…` : wfDesc;
            }
          }
        }
      }
    } catch {}

    const gmCnt = db.prepare("SELECT COUNT(*) AS cnt FROM gen_metadata").get();
    if (!gmCnt || Number(gmCnt.cnt) === 0) {
      return {
        dbId,
        mtimeSec: sigInfo.mtimeSec,
        trajMeta: {
          trajectoryType,
          forkParentId,
          forkStepIdx,
          firstForeignCascadeId: "",
          sideQuestionTitle: "",
          parentId: trajParentId,
          rootId: trajRootId,
          workflowParentId,
          workflowStepIdx,
          workflowRoleTitle,
          nativeCallCount: 0,
          subagentType: "",
          workspaceUri: trajWorkspaceUri,
          projectId: trajProjectId,
        },
        calls: [],
      };
    }

    const stepTs = new Map();
    const stepByIdx = new Map();
    const compactionSteps = new Set();
    let sideQuestionTitle = "";
    try {
      const stepRows = isSideQuestion
        ? db
            .prepare(
              "SELECT idx, step_type, metadata, CASE WHEN step_type = 14 THEN step_payload ELSE NULL END AS step_payload FROM steps ORDER BY idx ASC"
            )
            .all()
        : db.prepare("SELECT idx, step_type, metadata FROM steps").all();
      for (const sr of stepRows) {
        const info = inspectStepMeta(sr.metadata, sr.step_type === 132);
        if (info.ts > 0) stepTs.set(sr.idx, info.ts);
        if (sr.step_type === 23) compactionSteps.add(sr.idx);
        stepByIdx.set(sr.idx, { stepType: sr.step_type, hasMemoryPath: info.hasMemoryPath, isExitPlan: info.isExitPlan });
        if (isSideQuestion && !sideQuestionTitle && sr.step_type === 14 && sr.idx > forkStepIdx && sr.step_payload) {
          sideQuestionTitle = extractUserPromptSnippet(sr.step_payload);
        }
      }
    } catch {}

    const sortedStepIdxs = [...stepTs.keys()].sort((a, b) => a - b);
    const lookupTs = (idx) => {
      if (stepTs.has(idx)) return stepTs.get(idx);
      let lo = 0;
      let hi = sortedStepIdxs.length - 1;
      let best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (sortedStepIdxs[mid] <= idx) { best = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (best >= 0) return stepTs.get(sortedStepIdxs[best]);
      return sortedStepIdxs.length > 0 ? stepTs.get(sortedStepIdxs[0]) : sigInfo.mtimeSec;
    };

    const gmRows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all();
    const state = { firstParentCascadeId: "", firstRootCascadeId: "", firstSubagentType: "", firstForeignCascadeId: "" };
    let nativeCallCount = 0;
    const calls = [];

    for (const row of gmRows) {
      if (!row?.data) continue;
      const top = parseProtoAll(row.data);
      const chatField = getField(top, 1);
      if (!chatField?.buf) continue;
      const chat = parseProtoAll(chatField.buf);
      const usageField = getField(chat, 4);
      if (!usageField?.buf) continue;
      const usage = parseProtoAll(usageField.buf);

      const kv = {};
      for (const entry of getAllFields(chat, 20)) {
        const pair = parseProtoAll(entry.buf);
        const k = fieldToStr(getField(pair, 1));
        if (k) kv[k] = fieldToStr(getField(pair, 2));
      }

      const cascadeId = String(kv.cascade_id || "").trim();
      const reqId = String(kv.request_id || "").trim();
      const isForeignCascade = Boolean(cascadeId && dbId && cascadeId !== dbId);
      if (isForeignCascade && !state.firstForeignCascadeId) {
        state.firstForeignCascadeId = cascadeId;
      }

      const inTok = getField(usage, 2)?.v || 0;
      const outTok = getField(usage, 3)?.v || 0;
      const cacheRead = getField(usage, 5)?.v || 0;
      const thinkTok = getField(usage, 9)?.v || 0;
      const respTok = getField(usage, 10)?.v || 0;
      if (inTok === 0 && cacheRead === 0 && outTok === 0) continue;

      const stepIndicesField = getField(top, 2);
      const stepIndices = stepIndicesField?.buf ? parsePackedVarints(stepIndicesField.buf) : [];
      const refStep = stepIndices.length > 0 ? stepIndices[0] : Number(kv.last_step_index) || 0;
      const ts = lookupTs(refStep);

      let hasStep132 = false;
      let hasStep15 = false;
      let hasLinked = false;
      let hasMemory = false;
      let hasExitPlan = false;
      let hasCompaction = false;
      for (const sIdx of stepIndices) {
        const info = stepByIdx.get(sIdx);
        if (info) {
          hasLinked = true;
          if (info.stepType === 132) hasStep132 = true;
          else if (info.stepType === 15) hasStep15 = true;
          if (info.hasMemoryPath) hasMemory = true;
          if (info.isExitPlan) hasExitPlan = true;
        }
        if (compactionSteps.has(sIdx) || compactionSteps.has(sIdx - 1) || compactionSteps.has(sIdx + 1)) {
          hasCompaction = true;
        }
      }

      const slug = fieldToStr(getField(chat, 19));
      const rawLabel = fieldToStr(getField(chat, 21));
      const enumId = getField(usage, 1)?.v || getField(chat, 3)?.v || 0;
      const apiProvider = getField(usage, 6)?.v || 0;
      const baseLabel = normalizeModelLabel({ label: rawLabel, slug, modelEnum: kv.model_enum || "", enumId });
      const pool = classifyPool({ label: baseLabel, slug, modelEnum: kv.model_enum || "", usedClaude: kv.used_claude || "", apiProvider });

      const slugLower = String(slug || "").toLowerCase();
      const isPlanning = !slugLower.includes("worker") && (slugLower.includes("orchestrator") || /^orchestrator\b/i.test(baseLabel) || hasExitPlan);

      let baseScenario = "internal";
      if (isPlanning) baseScenario = "planning";
      else if (hasCompaction || hasMemory) baseScenario = "memory";
      else if (hasLinked) baseScenario = hasStep132 ? "tools" : hasStep15 ? "chat" : "internal";

      const subagentType = String(kv.subagent_type || "").trim();
      const parentCascadeId = String(kv.parent_cascade_id || "").trim();
      const rootCascadeId = String(kv.root_cascade_id || "").trim();
      if (!isForeignCascade) {
        if (!state.firstParentCascadeId && parentCascadeId) state.firstParentCascadeId = parentCascadeId;
        if (!state.firstRootCascadeId && rootCascadeId) state.firstRootCascadeId = rootCascadeId;
        if (!state.firstSubagentType && subagentType) state.firstSubagentType = subagentType;
      }

      const isSubagent =
        !isSideQuestion &&
        Boolean(trajParentId || workflowParentId || state.firstParentCascadeId || (!isForeignCascade && subagentType));
      const model = isPlanning && !isSubagent ? formatOrchestratorLabel(baseLabel) : baseLabel;

      const call = {
        reqId,
        ts,
        refStep,
        stepIndices,
        rawSlug: slug,
        isPlanning,
        model,
        pool,
        inTok,
        cacheRead,
        outTok,
        thinkTok,
        respTok,
        total: inTok + cacheRead + outTok,
        billable: inTok + outTok,
        weighted: Math.round(inTok + cacheRead * 0.1 + outTok * 6),
        baseScenario,
        subagentType: isForeignCascade ? "" : subagentType,
        isForeignCascade,
        foreignCascadeId: isForeignCascade ? cascadeId : "",
      };
      call.costUsd = estimateCallCost(call);
      if (!isForeignCascade) nativeCallCount += 1;
      calls.push(call);
    }

    return {
      dbId,
      mtimeSec: sigInfo.mtimeSec,
      trajMeta: {
        trajectoryType,
        forkParentId,
        forkStepIdx,
        firstForeignCascadeId: state.firstForeignCascadeId,
        sideQuestionTitle,
        parentId: trajParentId || state.firstParentCascadeId,
        rootId: trajRootId || state.firstRootCascadeId,
        workflowParentId,
        workflowStepIdx,
        workflowRoleTitle,
        nativeCallCount,
        subagentType: state.firstSubagentType,
        workspaceUri: trajWorkspaceUri,
        projectId: trajProjectId,
      },
      calls,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function discoverContainers(opts = {}) {
  const o = typeof opts === "string" ? { geminiRoot: opts } : opts || {};
  const geminiRoot = o.geminiRoot
    ? path.resolve(o.geminiRoot)
    : o.homeDir
      ? path.join(path.resolve(o.homeDir), ".gemini")
      : path.join(os.homedir(), ".gemini");
  const candidates = [
    { id: "insiders", label: "Insiders", dir: path.join(geminiRoot, "antigravity-insiders") },
    { id: "stable", label: "Stable", dir: path.join(geminiRoot, "antigravity") },
    { id: "cli", label: "CLI", dir: path.join(geminiRoot, "antigravity-cli") },
  ];
  const out = [];
  for (const c of candidates) {
    const convDir = path.join(c.dir, "conversations");
    let count = 0;
    try {
      count = fs.readdirSync(convDir).filter((f) => f.endsWith(".db")).length;
    } catch {}
    if (fs.existsSync(c.dir)) {
      out.push({ id: c.id, label: c.label, dir: c.dir, dbCount: count });
    }
  }
  return out;
}

function normalizeRangeSpec(rangeRaw, daysRaw) {
  const r = String(rangeRaw || "").trim().toLowerCase();
  if (r === "today" || r === "1d") return { range: "today", days: 1 };
  if (r === "7d" || r === "7") return { range: "7d", days: 7 };
  if (r === "30d" || r === "30") return { range: "30d", days: 30 };
  if (r === "90d" || r === "90") return { range: "90d", days: 90 };
  if (r === "all" || r === "0") return { range: "all", days: 0 };
  const n = Number(daysRaw);
  if (n === 1) return { range: "today", days: 1 };
  if (n === 7) return { range: "7d", days: 7 };
  if (n === 90) return { range: "90d", days: 90 };
  if (n === 0) return { range: "all", days: 0 };
  return { range: "30d", days: 30 };
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildConversationForest(recordMap, resolveParentFn) {
  const parentOf = new Map();
  for (const rec of recordMap.values()) {
    const pid = resolveParentFn(rec, recordMap);
    if (pid && pid !== rec.id && recordMap.has(pid)) {
      parentOf.set(rec.id, pid);
    }
  }

  // Enforce strict single-parent DAG (break any residual cycle)
  const stateMap = new Map(); // 1 = visiting, 2 = done
  for (const id of recordMap.keys()) {
    if (stateMap.get(id) === 2) continue;
    const pathIds = [];
    const inPath = new Set();
    let cur = id;
    while (cur && !inPath.has(cur) && stateMap.get(cur) !== 2) {
      inPath.add(cur);
      pathIds.push(cur);
      cur = parentOf.get(cur) || "";
    }
    if (cur && inPath.has(cur)) {
      const lastId = pathIds[pathIds.length - 1];
      parentOf.delete(lastId);
    }
    for (const pid of pathIds) stateMap.set(pid, 2);
  }

  const childrenByParent = new Map();
  const seenChildId = new Set();
  for (const rec of recordMap.values()) {
    const pid = parentOf.get(rec.id);
    if (!pid || seenChildId.has(rec.id)) continue;
    seenChildId.add(rec.id);
    let arr = childrenByParent.get(pid);
    if (!arr) {
      arr = [];
      childrenByParent.set(pid, arr);
    }
    arr.push(rec.id);
  }

  const builtById = new Map();
  const visiting = new Set();

  const dfsBuild = (id) => {
    if (builtById.has(id)) return builtById.get(id);
    const rec = recordMap.get(id);
    if (!rec || visiting.has(id)) return null;
    visiting.add(id);

    const rawKidIds = childrenByParent.get(id) || [];
    const kids = [];
    for (const kidId of rawKidIds) {
      const childNode = dfsBuild(kidId);
      if (childNode && childNode.callsWithSubagents > 0) kids.push(childNode);
    }
    visiting.delete(id);

    kids.sort(
      (a, b) =>
        b.weightedWithSubagents - a.weightedWithSubagents ||
        b.totalWithSubagents - a.totalWithSubagents ||
        cmpCodeUnit(a.id, b.id)
    );

    let subTotal = 0;
    let subWeighted = 0;
    let subBillable = 0;
    let subInput = 0;
    let subCache = 0;
    let subOutput = 0;
    let subThinking = 0;
    let subCalls = 0;
    let subCost = 0;
    let maxLastTs = rec.lastTs || 0;
    let subagentCount = 0;
    let forkCount = 0;
    let btwCount = 0;

    for (const k of kids) {
      subTotal += k.totalWithSubagents;
      subWeighted += k.weightedWithSubagents;
      subBillable += k.billableWithSubagents;
      subInput += k.inputWithSubagents;
      subCache += k.cacheReadWithSubagents;
      subOutput += k.outputWithSubagents;
      subThinking += k.thinkingWithSubagents;
      subCalls += k.callsWithSubagents;
      subCost += k.costWithSubagents;
      if ((k.lastTs || 0) > maxLastTs) maxLastTs = k.lastTs;
      if (k.isFork) forkCount += 1 + (k.forkCount || 0);
      else forkCount += k.forkCount || 0;
      if (k.isSideQuestion) btwCount += 1 + (k.btwCount || 0);
      else btwCount += k.btwCount || 0;
      if (!k.isFork && !k.isSideQuestion) subagentCount += 1 + (k.subagentCount || 0);
      else subagentCount += k.subagentCount || 0;
    }

    const node = {
      ...rec,
      lastTs: maxLastTs,
      selfLastTs: rec.lastTs || 0,
      totalWithSubagents: rec.total + subTotal,
      weightedWithSubagents: rec.weighted + subWeighted,
      billableWithSubagents: rec.billable + subBillable,
      inputWithSubagents: rec.input + subInput,
      cacheReadWithSubagents: rec.cacheRead + subCache,
      outputWithSubagents: rec.output + subOutput,
      thinkingWithSubagents: rec.thinking + subThinking,
      callsWithSubagents: rec.calls + subCalls,
      costWithSubagents: rec.costUsd + subCost,
      subagentCount,
      forkCount,
      btwCount,
      subagents: kids,
    };
    builtById.set(id, node);
    return node;
  };

  const roots = [];
  for (const id of recordMap.keys()) {
    const node = dfsBuild(id);
    if (node && !seenChildId.has(id) && node.callsWithSubagents > 0) {
      roots.push(node);
    }
  }
  roots.sort(
    (a, b) =>
      b.weightedWithSubagents - a.weightedWithSubagents ||
      b.totalWithSubagents - a.totalWithSubagents ||
      cmpCodeUnit(a.id, b.id)
  );
  return { roots, builtById };
}

export function computeAnalytics({
  scope = "all",
  days = 30,
  range = "",
  date = "",
  pool = "",
  model = "",
  project = "",
  force = false,
  edition = "zh",
  currentConversationId = "",
  customPricing = null,
  geminiRoot = "",
  homeDir = "",
  forkJobsPath = "",
  hostConfigPath = "",
} = {}) {
  const t0 = Date.now();
  if (!DatabaseSync) {
    return {
      ok: false,
      error: "Current Node.js runtime does not support built-in node:sqlite (requires Node >= 22.13).",
      nodeVersion: process.version,
    };
  }

  if (force) {
    dbCache.clear();
    summariesCache.clear();
    forkJobsCache.clear();
  }

  const resolvedGeminiRoot = geminiRoot
    ? path.resolve(geminiRoot)
    : homeDir
      ? path.join(path.resolve(homeDir), ".gemini")
      : path.join(os.homedir(), ".gemini");
  const resolvedForkJobsPath = forkJobsPath
    ? path.resolve(forkJobsPath)
    : path.join(resolvedGeminiRoot, "session-mesh", "state", "fork-jobs.json");

  const hostCfg = readHostPatchConfig(hostConfigPath, resolvedGeminiRoot);
  const customRules = customPricing ? parseCustomPricingRules(customPricing) : hostCfg.customRules;
  const effectiveLang = resolveEffectiveUiLang(hostCfg, edition);

  const containers = discoverContainers({ geminiRoot: resolvedGeminiRoot });
  const activeContainers =
    scope === "all"
      ? containers
      : containers.filter((c) => c.id === scope);
  const forkJobs = readForkJobs(resolvedForkJobsPath);

  const rangeSpec = normalizeRangeSpec(range, days);
  const nowDate = new Date();
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const todayStartSec = Math.floor(todayStart.getTime() / 1000);
  const todayStr = toLocalDateStr(todayStartSec);
  const nowSec = Math.floor(Date.now() / 1000);

  const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "").trim())
    ? String(date).trim()
    : "";
  const filterPool = String(pool || "").trim();
  const filterModel = String(model || "").trim();
  const filterProject = String(project || "").trim();

  let rangeStartSec = 0;
  let rangeStartDateStr = "";
  if (rangeSpec.range === "today") {
    rangeStartSec = todayStartSec;
    rangeStartDateStr = todayStr;
  } else if (rangeSpec.days > 0) {
    const startD = new Date(todayStart);
    startD.setDate(startD.getDate() - (rangeSpec.days - 1));
    rangeStartSec = Math.floor(startD.getTime() / 1000);
    rangeStartDateStr = toLocalDateStr(rangeStartSec);
  }
  const heatmapStartDate = new Date(todayStart);
  heatmapStartDate.setDate(heatmapStartDate.getDate() - 181 - heatmapStartDate.getDay());
  const heatmapCutoffSec = Math.floor(heatmapStartDate.getTime() / 1000);

  const pricingMemo = new Map();
  const getPricing = (modelName, poolName) => {
    const k = `${modelName}\t${poolName}`;
    let hit = pricingMemo.get(k);
    if (!hit) {
      hit = resolveModelPricing(modelName, poolName, customRules);
      pricingMemo.set(k, hit);
    }
    return hit;
  };

  const kpi = {
    totalTokens: 0,
    weightedTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    billableTokens: 0,
    costUsd: 0,
    calls: 0,
    conversations: 0,
    subagentConversations: 0,
    activeDays: 0,
    windowDays: rangeSpec.days > 0 ? rangeSpec.days : 1,
    streakDays: 0,
    peakDay: null,
    projectCount: 0,
    hasApproxPricing: false,
    customPricingActive: customRules.length > 0,
    customPricingCount: customRules.length,
  };

  const dailyMap = new Map();       // YYYY-MM-DD -> full day bucket + projectTotals
  const dailyAllMap = new Map();    // for streak / all-range span
  const modelMap = new Map();
  const poolMap = new Map();
  const scenarioMap = new Map();
  const projectMap = new Map();
  const convMap = new Map();
  const allConvUnfilteredMap = new Map(); // so currentConversation always resolves even under narrow filter

  let scannedDbs = 0;
  let cacheHits = 0;
  let earliestTsInAll = Infinity;

  const rawItems = [];

  for (const cont of activeContainers) {
    const convDir = path.join(cont.dir, "conversations");
    if (!fs.existsSync(convDir)) continue;
    const summaries = readSummaries(cont.dir);
    let files = [];
    try {
      files = fs.readdirSync(convDir).filter((f) => f.endsWith(".db"));
    } catch {
      continue;
    }

    for (const f of files) {
      const dbPath = path.join(convDir, f);
      const sigInfo = getFileSig(dbPath);
      if (!sigInfo) continue;

      let parsed;
      const hit = dbCache.get(dbPath);
      if (hit && hit.sig === sigInfo.sig) {
        parsed = hit.parsed;
        cacheHits++;
      } else {
        parsed = parseConversationDb(dbPath, sigInfo);
        if (parsed) dbCache.set(dbPath, { sig: sigInfo.sig, parsed });
      }
      scannedDbs++;
      if (!parsed) continue;

      const convId = parsed.dbId;
      const sum = summaries.get(convId) || {};
      const isSideQuestion = Number(parsed.trajMeta.trajectoryType || 0) === 22;
      const forkParentId = parsed.trajMeta.forkParentId || parsed.trajMeta.firstForeignCascadeId || "";
      const baseParentId = sum.parentId || parsed.trajMeta.parentId || parsed.trajMeta.workflowParentId || "";
      const hasAgentRole = Boolean(parsed.trajMeta.subagentType || sum.agentName);
      const hasForeignRoot = Boolean(parsed.trajMeta.rootId && parsed.trajMeta.rootId !== convId);
      const rawIsSubagent = !isSideQuestion && Boolean(baseParentId || hasAgentRole || hasForeignRoot);
      const rawProj = normalizeProject(sum.workspaceUris || parsed.trajMeta.workspaceUri, sum.projectId || parsed.trajMeta.projectId);
      const wtHit = detectWorktreeFromUris(sum.workspaceUris, parsed.trajMeta.workspaceUri);
      rawItems.push({
        convId,
        cont,
        parsed,
        sum,
        baseParentId,
        forkParentId,
        rawRoot: parsed.trajMeta.rootId || "",
        rawIsSubagent,
        isSubagent: rawIsSubagent,
        isSideQuestion,
        isFork: false,
        forkJobId: "",
        directParentId: "",
        rootId: convId,
        treeDepth: 0,
        rawProj,
        proj: rawProj,
        wtHit,
        refForkJob: null,
      });
    }
  }

  const rawById = new Map();
  for (const it of rawItems) {
    const prev = rawById.get(it.convId);
    const curNative = it.parsed.trajMeta.nativeCallCount ?? it.parsed.calls.length;
    const prevNative = prev ? (prev.parsed.trajMeta.nativeCallCount ?? prev.parsed.calls.length) : -1;
    if (!prev || curNative > prevNative || (curNative === prevNative && it.parsed.calls.length > prev.parsed.calls.length)) {
      rawById.set(it.convId, it);
    }
  }

  // Index canonical full-path projects so worktree / fork sessions reuse the exact project key without splitting rows
  const knownProjectsByName = new Map();
  for (const fj of forkJobs.byJobId.values()) {
    if (fj.explicitProj && fj.explicitProj.name) {
      const low = fj.explicitProj.name.toLowerCase();
      if (!knownProjectsByName.has(low)) knownProjectsByName.set(low, fj.explicitProj);
    }
  }
  for (const it of rawById.values()) {
    const p = it.rawProj;
    if (p && !p.isWorktree && p.key !== "__none__" && p.key !== "__tmp__" && p.name) {
      knownProjectsByName.set(p.name.toLowerCase(), p);
    }
  }

  // Single-priority directParentId resolution (SQLite parentId -> SideQuestion -> forkJob.parentConversationId -> worktree mf-<jobId>)
  for (const it of rawById.values()) {
    const { convId, sum, parsed, cont, wtHit } = it;
    const titleJobMatch = String(sum.title || "").match(/\[Fork\s+(mf-[a-z0-9_-]+)\]/i);
    const directForkJob = forkJobs.byForkConvId.get(convId) || null;
    const lookupJobId = wtHit?.jobId || (titleJobMatch ? titleJobMatch[1] : "");
    const wtForkJob =
      !directForkJob && lookupJobId
        ? forkJobs.byJobId.get(lookupJobId) || forkJobs.byJobId.get(wtHit?.shortJobId || "") || null
        : null;
    const refForkJob = directForkJob || wtForkJob;
    const forkJobId = refForkJob?.jobId || lookupJobId || "";

    const sqlParent = it.baseParentId && it.baseParentId !== convId ? it.baseParentId : "";
    const sqParent = it.isSideQuestion && it.forkParentId && it.forkParentId !== convId ? it.forkParentId : "";
    const fkParent =
      directForkJob?.parentConversationId && directForkJob.parentConversationId !== convId
        ? directForkJob.parentConversationId
        : "";
    let wtParent = "";
    if (wtForkJob) {
      if (wtForkJob.forkConversationId && wtForkJob.forkConversationId !== convId && rawById.has(wtForkJob.forkConversationId)) {
        wtParent = wtForkJob.forkConversationId;
      } else if (wtForkJob.parentConversationId && wtForkJob.parentConversationId !== convId) {
        wtParent = wtForkJob.parentConversationId;
      }
    }
    const isFork =
      !it.isSideQuestion &&
      !sqlParent &&
      !parsed.trajMeta.subagentType &&
      !sum.agentName &&
      !parsed.trajMeta.workflowParentId &&
      Boolean(
        directForkJob ||
          titleJobMatch ||
          (wtHit && (!wtForkJob?.forkConversationId || wtForkJob.forkConversationId === convId) && cont.id !== "cli")
      );
    const fallbackRootParent =
      !isFork && (it.rawIsSubagent || it.isSideQuestion) && it.rawRoot && it.rawRoot !== convId ? it.rawRoot : "";

    it.directParentId = sqlParent || sqParent || fkParent || wtParent || fallbackRootParent || "";
    it.refForkJob = refForkJob;
    it.forkJobId = forkJobId;

    const isCliWorktreeHelper = !isFork && !it.isSideQuestion && Boolean(wtHit && (cont.id === "cli" || wtParent));
    it.isFork = isFork;
    it.isSubagent = !it.isSideQuestion && !isFork && Boolean(it.rawIsSubagent || sqlParent || isCliWorktreeHelper);
  }

  const inferredForkByJobId = new Map();
  for (const it of rawById.values()) {
    if (it.isFork && it.forkJobId && !inferredForkByJobId.has(it.forkJobId)) {
      inferredForkByJobId.set(it.forkJobId, it.convId);
    }
    if (it.isFork && it.wtHit?.jobId && !inferredForkByJobId.has(it.wtHit.jobId)) {
      inferredForkByJobId.set(it.wtHit.jobId, it.convId);
    }
  }
  for (const it of rawById.values()) {
    if (!it.directParentId && !it.isFork && !it.isSideQuestion && it.wtHit?.jobId) {
      const peerForkId = inferredForkByJobId.get(it.wtHit.jobId);
      if (peerForkId && peerForkId !== it.convId) {
        it.directParentId = peerForkId;
      }
    }
  }

  // Enforce strict single-parent forest on rawById (cycle detection & breaking)
  const rawVisitState = new Map();
  for (const it of rawById.values()) {
    if (rawVisitState.get(it.convId) === 2) continue;
    const chain = [];
    const inChain = new Set();
    let cur = it;
    while (cur && !inChain.has(cur.convId) && rawVisitState.get(cur.convId) !== 2) {
      inChain.add(cur.convId);
      chain.push(cur);
      const nextId = cur.directParentId;
      cur = nextId && rawById.has(nextId) ? rawById.get(nextId) : null;
    }
    if (cur && inChain.has(cur.convId)) {
      const breaker = chain[chain.length - 1];
      breaker.directParentId = "";
    }
    for (const node of chain) rawVisitState.set(node.convId, 2);
  }

  // Compute rootId (for project inheritance & root session count ONLY — never overwrites directParentId) and treeDepth
  const resolveRootAndDepth = (id) => {
    const seen = new Set();
    let cur = id;
    let depth = 0;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const m = rawById.get(cur);
      if (!m) return { rootId: cur, depth };
      if (m.directParentId && m.directParentId !== cur) {
        cur = m.directParentId;
        depth += 1;
        continue;
      }
      if (m.rawRoot && m.rawRoot !== cur && !seen.has(m.rawRoot)) {
        cur = m.rawRoot;
        depth += 1;
        continue;
      }
      return { rootId: cur, depth };
    }
    return { rootId: id, depth };
  };

  for (const it of rawById.values()) {
    const { rootId, depth } = resolveRootAndDepth(it.convId);
    it.rootId = rootId;
    it.treeDepth = depth;
  }

  // Resolve real project (forkJob.projectRoot -> worktree <repo>-mf-<jobId> canonical reuse -> ancestor inheritance)
  for (const it of rawById.values()) {
    if (it.refForkJob?.explicitProj) {
      const ep = it.refForkJob.explicitProj;
      const existingCanon = knownProjectsByName.get(ep.name.toLowerCase());
      it.proj = existingCanon && existingCanon.key === ep.key ? existingCanon : ep;
      if (!knownProjectsByName.has(ep.name.toLowerCase())) {
        knownProjectsByName.set(ep.name.toLowerCase(), it.proj);
      }
      continue;
    }
    const repoCandidate = it.wtHit?.repoName || it.refForkJob?.repoName || (it.rawProj.isWorktree ? it.rawProj.worktreeRepo : "");
    if (repoCandidate) {
      const lowRepo = repoCandidate.toLowerCase();
      let matchedProj = knownProjectsByName.get(lowRepo) || null;
      if (!matchedProj) {
        let pid = it.directParentId;
        const seen = new Set([it.convId]);
        while (pid && !seen.has(pid)) {
          seen.add(pid);
          const anc = rawById.get(pid);
          if (anc && !anc.rawProj.isWorktree && anc.rawProj.key !== "__none__" && anc.rawProj.key !== "__tmp__") {
            matchedProj = anc.rawProj;
            break;
          }
          pid = anc?.directParentId || "";
        }
      }
      it.proj = matchedProj || { key: lowRepo, name: repoCandidate, path: "", isWorktree: false };
      continue;
    }
    it.proj = it.rawProj;
  }

  for (const it of rawById.values()) {
    if (it.proj.key === "__none__") {
      const seen = new Set([it.convId]);
      let pid = it.directParentId || (it.rootId !== it.convId ? it.rootId : "");
      while (pid && !seen.has(pid)) {
        seen.add(pid);
        const anc = rawById.get(pid);
        if (anc && anc.proj && anc.proj.key !== "__none__") {
          it.proj = anc.proj;
          break;
        }
        pid = anc ? anc.directParentId || (anc.rootId !== anc.convId ? anc.rootId : "") : "";
      }
    }
  }

  // Build downward BFS currentDescendantIds from currentConversationId over rawById parent-child edges
  const rawChildrenByParent = new Map();
  const seenRawChild = new Set();
  for (const it of rawById.values()) {
    if (!it.directParentId || seenRawChild.has(it.convId)) continue;
    seenRawChild.add(it.convId);
    let arr = rawChildrenByParent.get(it.directParentId);
    if (!arr) {
      arr = [];
      rawChildrenByParent.set(it.directParentId, arr);
    }
    arr.push(it.convId);
  }

  const currentDescendantIds = new Set();
  if (currentConversationId) {
    const bfsQueue = [currentConversationId];
    currentDescendantIds.add(currentConversationId);
    while (bfsQueue.length > 0) {
      const curId = bfsQueue.shift();
      const kidIds = rawChildrenByParent.get(curId) || [];
      for (const kidId of kidIds) {
        if (!currentDescendantIds.has(kidId)) {
          currentDescendantIds.add(kidId);
          bfsQueue.push(kidId);
        }
      }
    }
  }

  const orderedItems = [...rawById.values()];
  const itemPriority = (it) => (it.isSideQuestion ? 2 : it.isFork || it.isSubagent ? 1 : 0);
  orderedItems.sort(
    (a, b) =>
      a.treeDepth - b.treeDepth ||
      itemPriority(a) - itemPriority(b) ||
      cmpCodeUnit(a.convId, b.convId)
  );

  const nativeRequestIds = new Set();
  const nativeCascadeIds = new Set();
  for (const it of orderedItems) {
    let hasNative = false;
    for (const c of it.parsed.calls) {
      if (!c.isForeignCascade) {
        hasNative = true;
        if (c.reqId) nativeRequestIds.add(c.reqId);
      }
    }
    if (hasNative) nativeCascadeIds.add(it.convId);
  }

  const seenRequestIds = new Set();
  const kpiRootIds = new Set();
  const kpiProjectKeys = new Set();
  const projRootSets = new Map();
  const activeDaySet = new Set();

  for (const it of orderedItems) {
    const { convId, cont, parsed, sum, isSubagent, isSideQuestion, isFork, forkJobId, directParentId, rootId, proj, refForkJob } = it;
    const isCurrentTrack = currentDescendantIds.has(convId);
    if (parsed.calls.length === 0 && !isCurrentTrack) continue;

    let fallbackTitle = convId.slice(0, 8);
    if (isSideQuestion) {
      const sqText = parsed.trajMeta.sideQuestionTitle || (effectiveLang === "en" ? `Side Question (${convId.slice(0, 8)})` : `支线提问 (${convId.slice(0, 8)})`);
      fallbackTitle = !directParentId ? `[/btw] ${sqText}` : sqText;
    } else if (parsed.trajMeta.subagentType || sum.agentName) {
      const roleTag = parsed.trajMeta.subagentType || sum.agentName;
      const wfTitle = parsed.trajMeta.workflowRoleTitle || "";
      fallbackTitle = wfTitle ? `[Subagent: ${roleTag}] ${wfTitle}` : `[Subagent: ${roleTag}]`;
    } else if (parsed.trajMeta.workflowRoleTitle) {
      fallbackTitle = `[Subagent] ${parsed.trajMeta.workflowRoleTitle}`;
    } else if (forkJobId) {
      fallbackTitle = refForkJob?.title ? `[Fork ${forkJobId}] ${refForkJob.title}` : `[Fork ${forkJobId}]`;
    }
    const title = sum.title || fallbackTitle;

    const matchProject = !filterProject || proj.key === filterProject || proj.name === filterProject;

    let convInRange = false;
    const subagentLabel = isSideQuestion
      ? "/btw"
      : isFork
        ? "fork"
        : parsed.trajMeta.subagentType || sum.agentName || (isSubagent && cont.id === "cli" ? "cli-review" : "");
    const convRec = {
      id: convId,
      container: cont.id,
      title,
      project: proj.name,
      projectKey: proj.key,
      parentId: directParentId,
      directParentId,
      rootId,
      isSubagent,
      isSideQuestion,
      isFork,
      forkJobId,
      subagentType: subagentLabel,
      lastTs: 0,
      calls: 0,
      total: 0,
      weighted: 0,
      billable: 0,
      input: 0,
      cacheRead: 0,
      output: 0,
      thinking: 0,
      costUsd: 0,
      topModel: "",
      modelCounts: new Map(),
    };

    const currentTrackRec = isCurrentTrack
      ? {
          ...convRec,
          modelCounts: new Map(),
        }
      : null;

    for (const c of parsed.calls) {
      if (c.isForeignCascade) {
        if (c.reqId ? nativeRequestIds.has(c.reqId) : nativeCascadeIds.has(c.foreignCascadeId)) {
          continue;
        }
      }
      if (c.reqId) {
        if (seenRequestIds.has(c.reqId)) continue;
        seenRequestIds.add(c.reqId);
      }
      const ts = c.ts || parsed.mtimeSec;
      const dayKey = toLocalDateStr(ts);
      const rate = getPricing(c.model, c.pool);
      const callCost = estimateCallCost(c, rate);
      const callWeighted = c.weighted ?? Math.round(c.inTok + c.cacheRead * 0.1 + c.outTok * 6);

      if (currentTrackRec) {
        currentTrackRec.calls += 1;
        currentTrackRec.total += c.total;
        currentTrackRec.weighted += callWeighted;
        currentTrackRec.billable += c.billable;
        currentTrackRec.input += c.inTok;
        currentTrackRec.cacheRead += c.cacheRead;
        currentTrackRec.output += c.outTok;
        currentTrackRec.thinking += c.thinkTok;
        currentTrackRec.costUsd += callCost;
        if (ts > currentTrackRec.lastTs) currentTrackRec.lastTs = ts;
        currentTrackRec.modelCounts.set(c.model, (currentTrackRec.modelCounts.get(c.model) || 0) + c.total);
      }

      const matchPool = !filterPool || c.pool === filterPool;
      const matchModel = !filterModel || c.model === filterModel;
      const matchNonDate = matchPool && matchModel && matchProject;

      // 26-week heatmap accumulates regardless of short range/selectedDate, respecting pool/model/project filters
      if (matchNonDate && ts >= heatmapCutoffSec) {
        let d = dailyMap.get(dayKey);
        if (!d) {
          d = {
            date: dayKey,
            total: 0,
            weighted: 0,
            billable: 0,
            input: 0,
            cacheRead: 0,
            output: 0,
            thinking: 0,
            calls: 0,
            costUsd: 0,
            inRange: selectedDate
              ? dayKey === selectedDate
              : !rangeStartDateStr || dayKey >= rangeStartDateStr,
            _projTotals: new Map(),
          };
          dailyMap.set(dayKey, d);
        }
        d.total += c.total;
        d.weighted += callWeighted;
        d.billable += c.billable;
        d.input += c.inTok;
        d.cacheRead += c.cacheRead;
        d.output += c.outTok;
        d.thinking += c.thinkTok;
        d.calls += 1;
        d.costUsd += callCost;
        if (proj.key !== "__none__") {
          d._projTotals.set(proj.name, (d._projTotals.get(proj.name) || 0) + callWeighted);
        }
      }
      if (matchNonDate) {
        dailyAllMap.set(dayKey, true);
      }

      const inDateWindow = selectedDate
        ? dayKey === selectedDate
        : rangeStartSec <= 0 || ts >= rangeStartSec;
      if (!inDateWindow) continue;

      if (ts < earliestTsInAll && ts > 0) earliestTsInAll = ts;

      // Pools selector stays populated when only pool filter is active
      if (matchProject) {
        let pl = poolMap.get(c.pool);
        if (!pl) {
          pl = {
            pool: c.pool,
            total: 0,
            weighted: 0,
            billable: 0,
            input: 0,
            cacheRead: 0,
            output: 0,
            thinking: 0,
            costUsd: 0,
            calls: 0,
          };
          poolMap.set(c.pool, pl);
        }
        pl.total += c.total;
        pl.weighted += callWeighted;
        pl.billable += c.billable;
        pl.input += c.inTok;
        pl.cacheRead += c.cacheRead;
        pl.output += c.outTok;
        pl.thinking += c.thinkTok;
        pl.costUsd += callCost;
        pl.calls += 1;
      }

      // Models list stays populated across models within active pool/project
      if (matchPool && matchProject) {
        let m = modelMap.get(c.model);
        if (!m) {
          m = {
            model: c.model,
            pool: c.pool,
            total: 0,
            weighted: 0,
            billable: 0,
            input: 0,
            cacheRead: 0,
            output: 0,
            thinking: 0,
            calls: 0,
            costUsd: 0,
            pricing: rate,
          };
          modelMap.set(c.model, m);
        }
        m.total += c.total;
        m.weighted += callWeighted;
        m.billable += c.billable;
        m.input += c.inTok;
        m.cacheRead += c.cacheRead;
        m.output += c.outTok;
        m.thinking += c.thinkTok;
        m.calls += 1;
        m.costUsd += callCost;
      }

      // Projects list stays populated across projects within active pool/model
      if (matchPool && matchModel) {
        let pr = projectMap.get(proj.key);
        if (!pr) {
          pr = {
            key: proj.key,
            name: proj.name,
            path: proj.path,
            total: 0,
            weighted: 0,
            billable: 0,
            input: 0,
            cacheRead: 0,
            output: 0,
            thinking: 0,
            costUsd: 0,
            calls: 0,
            conversations: 0,
          };
          projectMap.set(proj.key, pr);
          projRootSets.set(proj.key, new Set());
        }
        pr.total += c.total;
        pr.weighted += callWeighted;
        pr.billable += c.billable;
        pr.input += c.inTok;
        pr.cacheRead += c.cacheRead;
        pr.output += c.outTok;
        pr.thinking += c.thinkTok;
        pr.costUsd += callCost;
        pr.calls += 1;
        projRootSets.get(proj.key).add(rootId);
      }

      if (!matchNonDate) continue;
      convInRange = true;
      activeDaySet.add(dayKey);
      if (rate.approx && !rate.custom) kpi.hasApproxPricing = true;

      kpi.totalTokens += c.total;
      kpi.weightedTokens += callWeighted;
      kpi.inputTokens += c.inTok;
      kpi.cacheReadTokens += c.cacheRead;
      kpi.outputTokens += c.outTok;
      kpi.thinkingTokens += c.thinkTok;
      kpi.billableTokens += c.billable;
      kpi.costUsd += callCost;
      kpi.calls += 1;

      const scenKey = isSubagent ? "subagent" : (c.baseScenario || "internal");
      let sc = scenarioMap.get(scenKey);
      if (!sc) {
        sc = {
          scenario: scenKey,
          total: 0,
          weighted: 0,
          billable: 0,
          input: 0,
          cacheRead: 0,
          output: 0,
          thinking: 0,
          costUsd: 0,
          calls: 0,
        };
        scenarioMap.set(scenKey, sc);
      }
      sc.total += c.total;
      sc.weighted += callWeighted;
      sc.billable += c.billable;
      sc.input += c.inTok;
      sc.cacheRead += c.cacheRead;
      sc.output += c.outTok;
      sc.thinking += c.thinkTok;
      sc.costUsd += callCost;
      sc.calls += 1;

      convRec.calls += 1;
      convRec.total += c.total;
      convRec.weighted += callWeighted;
      convRec.billable += c.billable;
      convRec.input += c.inTok;
      convRec.cacheRead += c.cacheRead;
      convRec.output += c.outTok;
      convRec.thinking += c.thinkTok;
      convRec.costUsd += callCost;
      if (ts > convRec.lastTs) convRec.lastTs = ts;
      convRec.modelCounts.set(c.model, (convRec.modelCounts.get(c.model) || 0) + c.total);
    }

    if (currentTrackRec && (currentTrackRec.calls > 0 || convId === currentConversationId || rawChildrenByParent.has(convId))) {
      let bestM = "";
      let bestV = -1;
      for (const [mk, mv] of currentTrackRec.modelCounts.entries()) {
        if (mv > bestV) { bestV = mv; bestM = mk; }
      }
      currentTrackRec.topModel = bestM;
      delete currentTrackRec.modelCounts;
      const prevCur = allConvUnfilteredMap.get(convId);
      if (!prevCur || currentTrackRec.total > prevCur.total) {
        allConvUnfilteredMap.set(convId, currentTrackRec);
      }
    }

    if (convInRange) {
      if (!isSubagent || rootId !== convId) {
        kpiRootIds.add(rootId);
      }
      if (proj.key !== "__none__") kpiProjectKeys.add(proj.key);
      if (isSubagent) kpi.subagentConversations += 1;

      let bestM = "";
      let bestV = -1;
      for (const [mk, mv] of convRec.modelCounts.entries()) {
        if (mv > bestV) { bestV = mv; bestM = mk; }
      }
      convRec.topModel = bestM;
      delete convRec.modelCounts;

      const existing = convMap.get(convId);
      if (!existing || convRec.total > existing.total) {
        convMap.set(convId, convRec);
      }
    }
  }

  for (const [pk, pr] of projectMap.entries()) {
    pr.conversations = projRootSets.get(pk)?.size || 0;
  }

  kpi.conversations = kpiRootIds.size;
  kpi.projectCount = kpiProjectKeys.size;
  kpi.activeDays = activeDaySet.size;
  if (selectedDate) {
    kpi.windowDays = 1;
  } else if (rangeSpec.days > 0) {
    kpi.windowDays = rangeSpec.days;
  } else if (Number.isFinite(earliestTsInAll)) {
    kpi.windowDays = Math.max(1, Math.ceil((nowSec - earliestTsInAll) / 86400));
  } else {
    kpi.windowDays = 1;
  }

  // Compute current active streak (consecutive days ending today or yesterday)
  let streak = 0;
  const cursorD = new Date(todayStart);
  const key0 = toLocalDateStr(Math.floor(cursorD.getTime() / 1000));
  if (!dailyAllMap.has(key0)) {
    cursorD.setDate(cursorD.getDate() - 1);
  }
  while (streak < 365) {
    const dk = toLocalDateStr(Math.floor(cursorD.getTime() / 1000));
    if (!dailyAllMap.has(dk)) break;
    streak += 1;
    cursorD.setDate(cursorD.getDate() - 1);
  }
  kpi.streakDays = streak;

  // Finalize heatmap records with topProject and determine peakDay within active window
  const heatmapOut = [];
  let peakDay = null;
  for (const d of dailyMap.values()) {
    let topProj = "";
    let topProjVal = -1;
    for (const [pn, pv] of d._projTotals.entries()) {
      if (pv > topProjVal) {
        topProjVal = pv;
        topProj = pn;
      }
    }
    const cleanDay = {
      date: d.date,
      total: d.total,
      weighted: d.weighted,
      billable: d.billable,
      input: d.input,
      cacheRead: d.cacheRead,
      output: d.output,
      thinking: d.thinking,
      calls: d.calls,
      costUsd: d.costUsd,
      topProject: topProj,
      inRange: d.inRange,
    };
    heatmapOut.push(cleanDay);
    if (cleanDay.inRange && (!peakDay || cleanDay.weighted > peakDay.weighted)) {
      peakDay = {
        date: cleanDay.date,
        total: cleanDay.total,
        weighted: cleanDay.weighted,
        billable: cleanDay.billable,
        calls: cleanDay.calls,
        costUsd: cleanDay.costUsd,
      };
    }
  }
  heatmapOut.sort((a, b) => cmpCodeUnit(a.date, b.date));
  kpi.peakDay = peakDay;

  const findNearestAncestorInMap = (rec, map) => {
    const seen = new Set([rec.id]);
    let pid = rec.parentId;
    while (pid && !seen.has(pid)) {
      seen.add(pid);
      if (map.has(pid)) return pid;
      pid = rawById.get(pid)?.directParentId || "";
    }
    return "";
  };

  // Multi-level post-order DFS conversation forest (strict single-parent, cycle-safe, zero truncation)
  const { roots: rootConversations, builtById: convBuiltById } = buildConversationForest(convMap, findNearestAncestorInMap);

  let currentConversationOut = null;
  if (currentConversationId) {
    const { builtById: unfilteredBuiltById } = buildConversationForest(allConvUnfilteredMap, findNearestAncestorInMap);
    const candidate = unfilteredBuiltById.get(currentConversationId) || convBuiltById.get(currentConversationId) || null;
    if (candidate && (candidate.callsWithSubagents > 0 || candidate.calls > 0)) {
      let topModel = candidate.topModel || "";
      if (!topModel && candidate.subagents?.length > 0) {
        const subWithModel = candidate.subagents.find((s) => s.topModel);
        if (subWithModel) topModel = subWithModel.topModel;
      }
      currentConversationOut = {
        ...candidate,
        topModel,
      };
    }
  }

  const cacheHitRate =
    kpi.inputTokens + kpi.cacheReadTokens > 0
      ? kpi.cacheReadTokens / (kpi.inputTokens + kpi.cacheReadTokens)
      : 0;

  return {
    ok: true,
    edition,
    uiLang: effectiveLang,
    scope,
    range: rangeSpec.range,
    days: rangeSpec.days,
    filters: {
      date: selectedDate || null,
      pool: filterPool || null,
      model: filterModel || null,
      project: filterProject || null,
    },
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    scannedDbs,
    cacheHits,
    containers,
    currentConversation: currentConversationOut,
    kpi: {
      ...kpi,
      cacheHitRate,
    },
    heatmap: heatmapOut,
    models: [...modelMap.values()].sort((a, b) => b.weighted - a.weighted || b.total - a.total).slice(0, 40),
    pools: [...poolMap.values()].sort((a, b) => b.weighted - a.weighted || b.total - a.total),
    scenarios: [...scenarioMap.values()].sort((a, b) => b.weighted - a.weighted || b.total - a.total),
    projects: [...projectMap.values()].sort((a, b) => b.weighted - a.weighted || b.total - a.total).slice(0, 50),
    topConversations: rootConversations.slice(0, 80),
  };
}

export function parseConversationDbCached(dbPath, sigInfo = null, { force = false } = {}) {
  const sig = sigInfo || getFileSig(dbPath);
  if (!sig) return null;
  if (!force) {
    const hit = dbCache.get(dbPath);
    if (hit && hit.sig === sig.sig) return hit.parsed;
  }
  const parsed = parseConversationDb(dbPath, sig);
  if (parsed) {
    if (dbCache.size >= 2000 && !dbCache.has(dbPath)) {
      const oldestKey = dbCache.keys().next().value;
      if (oldestKey !== undefined) dbCache.delete(oldestKey);
    }
    dbCache.set(dbPath, { sig: sig.sig, parsed });
  }
  return parsed;
}

export function hasSqliteSupport() {
  return Boolean(DatabaseSync);
}

export {
  SLUG_LABELS,
  classifyPool,
  estimateCallCost,
  getFileSig,
  normalizeModelLabel,
  parseConversationDb,
};
