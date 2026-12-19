/**
 * Dual-stack backend for Prism Token Analytics UI Plugin (Sidecar + Telemetry Provider v1).
 *
 * - Official Antigravity Sidecar mode (`sidecar_sdk`): serves dashboard UI & APIs,
 *   AND binds local loopback telemetry provider (`127.0.0.1:18796`) implementing
 *   `Prism Telemetry & Attribution Contract v1` (`prism.v1`).
 * - Daemon / standalone mode (`--daemon` / `--standalone`): serves the same APIs
 *   and yields cleanly via `POST /api/yield` when the host Sidecar comes online.
 *
 * Based on Chuanban Token Analytics v6.2.2 by 忒修斯的船板 (Anarcadia) (MIT License).
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TELEMETRY_PROVIDER_PORT,
  PRISM_CONTRACT_VERSION,
  computeAnalytics,
  computeConversationAttribution,
  discoverContainers,
  isValidConversationId,
  readHostPatchConfig,
  resolveEffectiveUiLang,
} from "./vendor/prism-core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = "1.0.0";

const STATIC_FILES = {
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
};

function readAsset(name) {
  return fs.readFileSync(path.join(__dirname, name), "utf8");
}

function detectEdition() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "sidecar.json"), "utf8"));
    const name = String(raw?.display_name || raw?.ui_config?.display_name || "");
    return /[\u4e00-\u9fff]/.test(name) ? "zh" : "en";
  } catch {
    return "zh";
  }
}

const DEFAULT_EDITION = detectEdition();

function isTrustedLocalOrigin(origin) {
  if (!origin || typeof origin !== "string") return false;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
  if (/^(vscode-file|vscode-webview|app|antigravity):\/\//i.test(origin)) return true;
  if (/^file:\/\/$/i.test(origin)) return true;
  return false;
}

function applyCorsHeaders(req, res) {
  res.setHeader("Vary", "Origin");
  const origin = req?.headers?.origin;
  if (!origin) return true;
  if (!isTrustedLocalOrigin(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  return true;
}

function sendJson(req, res, statusCode, obj) {
  applyCorsHeaders(req, res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(obj));
}

export function handleCapabilities(mode = "standalone") {
  return {
    ok: true,
    schemaVersion: PRISM_CONTRACT_VERSION,
    pluginId: "prism-token-analytics",
    version: PLUGIN_VERSION,
    role: "telemetry-provider",
    mode,
    pid: process.pid,
    endpoints: [
      "/api/health",
      "/api/analytics",
      "/api/v1/capabilities",
      "/api/v1/analytics",
      "/api/v1/conversations/:cid/turns",
      "/api/v1/pricing",
    ],
    features: [
      "global-analytics",
      "per-turn-dual-model-attribution",
      "subagent-forest",
      "btw-deduplication",
      "worktree-fork-attribution",
      "host-custom-pricing-sync",
    ],
  };
}

export function handleAnalytics(query, defaultConvId = "", envOpts = {}) {
  const q = query || {};
  const scopeRaw = String(q.scope || "all").toLowerCase();
  const scope = scopeRaw === "insiders" || scopeRaw === "stable" || scopeRaw === "cli" ? scopeRaw : "all";
  const range = String(q.range || "").trim().toLowerCase();
  const daysRaw = q.days !== undefined && q.days !== "" ? Number(q.days) : 30;
  const days = Number.isFinite(daysRaw) && daysRaw >= 0 ? daysRaw : 30;
  const date = String(q.date || "").trim();
  const pool = String(q.pool || "").trim();
  const model = String(q.model || "").trim();
  const project = String(q.project || "").trim();
  const force = q.force === true || q.force === "1" || q.force === "true";
  const currentConversationId = String(q.conversationId || defaultConvId || "").trim();
  const geminiRoot = envOpts.geminiRoot || process.env.AG_TA_GEMINI_ROOT || "";
  const homeDir = envOpts.homeDir || "";
  const forkJobsPath = envOpts.forkJobsPath || process.env.AG_TA_FORK_JOBS_PATH || "";
  const hostConfigPath = envOpts.hostConfigPath || process.env.AG_TA_HOST_CONFIG_PATH || "";
  const payload = computeAnalytics({
    scope,
    days,
    range,
    date,
    pool,
    model,
    project,
    force,
    edition: DEFAULT_EDITION,
    currentConversationId,
    geminiRoot,
    homeDir,
    forkJobsPath,
    hostConfigPath,
  });
  return {
    schemaVersion: PRISM_CONTRACT_VERSION,
    ...payload,
  };
}

export function handleHealth(envOpts = {}) {
  const geminiRoot = envOpts.geminiRoot || process.env.AG_TA_GEMINI_ROOT || "";
  const homeDir = envOpts.homeDir || "";
  const hostConfigPath = envOpts.hostConfigPath || process.env.AG_TA_HOST_CONFIG_PATH || "";
  const resolvedGemini = geminiRoot || (homeDir ? path.join(homeDir, ".gemini") : "");
  const hostCfg = readHostPatchConfig(hostConfigPath, resolvedGemini);
  return {
    ok: true,
    schemaVersion: PRISM_CONTRACT_VERSION,
    pluginId: "prism-token-analytics",
    version: PLUGIN_VERSION,
    edition: DEFAULT_EDITION,
    uiLang: resolveEffectiveUiLang(hostCfg, DEFAULT_EDITION),
    nodeVersion: process.version,
    containers: discoverContainers({ geminiRoot, homeDir }),
  };
}

export function handlePricing(envOpts = {}) {
  const geminiRoot = envOpts.geminiRoot || process.env.AG_TA_GEMINI_ROOT || "";
  const homeDir = envOpts.homeDir || "";
  const hostConfigPath = envOpts.hostConfigPath || process.env.AG_TA_HOST_CONFIG_PATH || "";
  const resolvedGemini = geminiRoot || (homeDir ? path.join(homeDir, ".gemini") : "");
  const hostCfg = readHostPatchConfig(hostConfigPath, resolvedGemini);
  return {
    ok: true,
    schemaVersion: PRISM_CONTRACT_VERSION,
    source: hostCfg.customRules.length > 0 ? "custom-host-config" : "builtin-default",
    hostConfigFound: hostCfg.found,
    uiLang: resolveEffectiveUiLang(hostCfg, DEFAULT_EDITION),
    customRules: hostCfg.customRules,
  };
}

export async function handleConversationTurns(conversationId, query = {}, envOpts = {}) {
  const cid = String(conversationId || query?.conversationId || "").trim();
  if (!isValidConversationId(cid)) {
    return {
      statusCode: 400,
      body: { ok: false, schemaVersion: PRISM_CONTRACT_VERSION, error: "invalid_conversation_id" },
    };
  }
  const force = query?.force === true || query?.force === "1" || query?.force === "true";
  const attribution = await computeConversationAttribution(cid, {
    geminiRoot: envOpts.geminiRoot || process.env.AG_TA_GEMINI_ROOT || "",
    homeDir: envOpts.homeDir || "",
    forkJobsPath: envOpts.forkJobsPath || process.env.AG_TA_FORK_JOBS_PATH || "",
    hostConfigPath: envOpts.hostConfigPath || process.env.AG_TA_HOST_CONFIG_PATH || "",
    force,
  });
  return {
    statusCode: 200,
    body: {
      ok: true,
      schemaVersion: PRISM_CONTRACT_VERSION,
      provider: "prism-token-analytics",
      attribution,
    },
  };
}

export function createTelemetryHttpServer({
  envOpts = {},
  mode = "standalone",
  allowYield = false,
  onYield = null,
} = {}) {
  return http.createServer(async (req, res) => {
    try {
      if (!applyCorsHeaders(req, res)) {
        res.writeHead(403, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ ok: false, error: "forbidden_origin" }));
        return;
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const q = Object.fromEntries(url.searchParams.entries());

      if (
        req.method === "GET" &&
        (pathname === "/" || pathname === "/pane" || pathname === "/global" || pathname === "/index.html")
      ) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(readAsset("index.html"));
        return;
      }
      if (req.method === "GET" && pathname === "/preload.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end("/* standalone noop preload */");
        return;
      }
      if (req.method === "GET" && STATIC_FILES[pathname]) {
        const m = STATIC_FILES[pathname];
        res.writeHead(200, { "Content-Type": m.type });
        res.end(readAsset(m.file));
        return;
      }
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(req, res, 200, handleHealth(envOpts));
        return;
      }
      if (req.method === "GET" && pathname === "/api/v1/capabilities") {
        sendJson(req, res, 200, handleCapabilities(mode));
        return;
      }
      if (req.method === "GET" && (pathname === "/api/analytics" || pathname === "/api/v1/analytics")) {
        sendJson(req, res, 200, handleAnalytics(q, "", envOpts));
        return;
      }
      if (req.method === "GET" && pathname === "/api/v1/pricing") {
        sendJson(req, res, 200, handlePricing(envOpts));
        return;
      }
      const turnsMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/turns$/);
      if (req.method === "GET" && (turnsMatch || pathname === "/api/v1/turns")) {
        const rawCid = turnsMatch ? decodeURIComponent(turnsMatch[1]) : q.conversationId || "";
        const out = await handleConversationTurns(rawCid, q, envOpts);
        sendJson(req, res, out.statusCode, out.body);
        return;
      }
      if (req.method === "POST" && pathname === "/api/yield") {
        if (allowYield) {
          sendJson(req, res, 200, { ok: true, yielding: true });
          setTimeout(() => {
            if (onYield) onYield();
          }, 40);
        } else {
          sendJson(req, res, 409, { ok: false, yielding: false, reason: "sidecar-owner" });
        }
        return;
      }

      sendJson(req, res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(req, res, 500, { ok: false, error: err?.message || String(err) });
      }
    }
  });
}

async function requestExistingDaemonYield(port) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/api/yield", method: "POST", timeout: 800 },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function listenWithTakeover(server, port, allowTakeover) {
  const tryListen = () =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener("error", onError);
        resolve(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListen);
      server.listen(port, "127.0.0.1");
    });

  try {
    return await tryListen();
  } catch (err) {
    if (err?.code === "EADDRINUSE" && allowTakeover && port > 0) {
      const yielded = await requestExistingDaemonYield(port);
      if (yielded) {
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 120));
          try {
            return await tryListen();
          } catch (retryErr) {
            if (retryErr?.code !== "EADDRINUSE") throw retryErr;
          }
        }
      }
    }
    throw err;
  }
}

const isMainModule = (() => {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
  }
})();

const isDaemonFlag = process.argv.includes("--daemon");
const isStandaloneFlag = process.argv.includes("--standalone");
const isSidecarRuntime = !isDaemonFlag && !isStandaloneFlag && Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);

if (isMainModule) {
  const portArgIdx = process.argv.indexOf("--port");
  const bridgePort =
    portArgIdx >= 0
      ? Number(process.argv[portArgIdx + 1])
      : Number(process.env.AGY_PRISM_TELEMETRY_PORT || DEFAULT_TELEMETRY_PROVIDER_PORT);
  const rootArgIdx = process.argv.indexOf("--gemini-root");
  const cliGeminiRoot = rootArgIdx >= 0 ? String(process.argv[rootArgIdx + 1] || "") : "";
  const envOpts = cliGeminiRoot ? { geminiRoot: cliGeminiRoot } : {};

  // Auto-retire on in-place file update so Antigravity respawns fresh code
  const watchedFiles = [
    path.join(__dirname, "main.mjs"),
    path.join(__dirname, "vendor", "prism-core", "sqlite_reader.mjs"),
    path.join(__dirname, "vendor", "prism-core", "turn_attribution.mjs"),
  ];
  const readCodeSig = () =>
    watchedFiles
      .map((p) => {
        try {
          const st = fs.statSync(p);
          return `${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return "missing";
        }
      })
      .join("|");
  const bootCodeSig = readCodeSig();
  const watchTimer = setInterval(() => {
    const curSig = readCodeSig();
    if (curSig !== bootCodeSig && !curSig.includes("missing")) {
      const settled = watchedFiles.every((p) => {
        try {
          return Date.now() - fs.statSync(p).mtimeMs >= 250;
        } catch {
          return false;
        }
      });
      if (settled) process.exit(0);
    }
  }, 3000);
  if (typeof watchTimer.unref === "function") watchTimer.unref();

  let bridgeServer = null;
  const shutdown = () => {
    try { bridgeServer?.close(); } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  if (isSidecarRuntime) {
    bridgeServer = createTelemetryHttpServer({ envOpts, mode: "sidecar", allowYield: false });
    listenWithTakeover(bridgeServer, bridgePort, true).catch((err) => {
      console.error(`[prism-token-analytics] provider bridge warning on 127.0.0.1:${bridgePort}: ${err.message}`);
    });

    const { SidecarApp, Response } = await import("sidecar_sdk");
    const app = new SidecarApp();

    app.page("/", () => readAsset("index.html"));
    app.page("/pane", () => readAsset("index.html"));
    app.page("/global", () => readAsset("index.html"));

    for (const [route, meta] of Object.entries(STATIC_FILES)) {
      app.api(route, () => new Response(readAsset(meta.file), { contentType: meta.type }), "GET");
    }

    app.api("/api/health", () => handleHealth(envOpts), "GET");
    app.api("/api/v1/capabilities", () => handleCapabilities("sidecar"), "GET");
    app.api("/api/v1/pricing", () => handlePricing(envOpts), "GET");
    app.api(
      "/api/analytics",
      (data) => handleAnalytics(data || {}, app.config?.conversationId || "", envOpts),
      "GET"
    );
    app.api(
      "/api/v1/analytics",
      (data) => handleAnalytics(data || {}, app.config?.conversationId || "", envOpts),
      "GET"
    );
    app.api(
      "/api/v1/turns",
      async (data) => {
        const out = await handleConversationTurns(data?.conversationId || app.config?.conversationId || "", data || {}, envOpts);
        return out.body;
      },
      "GET"
    );

    await app.run();
  } else {
    const mode = isDaemonFlag ? "daemon" : "standalone";
    bridgeServer = createTelemetryHttpServer({
      envOpts,
      mode,
      allowYield: isDaemonFlag,
      onYield: shutdown,
    });
    const addr = await listenWithTakeover(bridgeServer, bridgePort, false);
    console.log(`[prism-token-analytics ${mode}] listening on http://127.0.0.1:${addr.port}`);
  }
}
