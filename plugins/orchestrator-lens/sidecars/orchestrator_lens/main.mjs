/**
 * Dual-stack backend for Orchestrator Lens UI Plugin (Sidecar + DOM Bridge).
 *
 * Implements `Prism Telemetry & Attribution Contract v1` (`prism.v1`) as an
 * attribution consumer:
 *   1. Prefers querying the local `prism-token-analytics` telemetry provider
 *      (`http://127.0.0.1:18796/api/v1/conversations/:cid/turns`) so all Prism
 *      plugins share one authoritative metering & custom-pricing source.
 *   2. Automatically falls back (with zero errors) to the bundled read-only
 *      `vendor/prism-core` engine if the provider plugin is disabled or absent.
 *   3. Exposes `127.0.0.1:18798` for the main chat-stream DOM renderer, with
 *      clean `POST /api/yield` daemon-to-Sidecar handover.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LENS_BRIDGE_PORT,
  DEFAULT_TELEMETRY_PROVIDER_PORT,
  PRISM_CONTRACT_VERSION,
  computeConversationAttribution,
  isValidConversationId,
} from "./vendor/prism-core/index.mjs";
import { LensSettingsStore } from "./settings_store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = "1.0.0";
const MAX_BODY_BYTES = 64 * 1024;
const PROVIDER_PROBE_TIMEOUT_MS = 800;
const PROVIDER_QUERY_TIMEOUT_MS = 5000;
const PROVIDER_FORCE_QUERY_TIMEOUT_MS = 8000;

const STATIC_FILES = {
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
};

function readAsset(name) {
  return fs.readFileSync(path.join(__dirname, name), "utf8");
}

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function httpGetJson(urlStr, timeoutMs = PROVIDER_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(null);
      return;
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

export function createLensController(options = {}) {
  const store = options.store || new LensSettingsStore(options.dataDir || "");
  const mode = options.mode || "standalone";
  const providerPort =
    options.providerPort !== undefined
      ? Number(options.providerPort)
      : Number(process.env.AGY_PRISM_TELEMETRY_PORT || DEFAULT_TELEMETRY_PROVIDER_PORT);
  const providerBaseUrl =
    options.providerUrl !== undefined
      ? String(options.providerUrl || "").replace(/\/+$/, "")
      : providerPort > 0
        ? `http://127.0.0.1:${providerPort}`
        : "";
  const envOpts = {
    geminiRoot: options.geminiRoot || process.env.AG_TA_GEMINI_ROOT || "",
    homeDir: options.homeDir || "",
    forkJobsPath: options.forkJobsPath || process.env.AG_TA_FORK_JOBS_PATH || "",
    hostConfigPath: options.hostConfigPath || process.env.AG_TA_HOST_CONFIG_PATH || "",
  };

  let lastProviderOnline = false;
  let lastProviderProbeAt = 0;
  let activeWindowContext = {
    focusedCid: "",
    activeCids: [],
    updatedAt: 0,
  };

  function getActiveContext() {
    return {
      focusedCid: activeWindowContext.focusedCid,
      activeCids: [...activeWindowContext.activeCids],
      updatedAt: activeWindowContext.updatedAt,
    };
  }

  function recordWindowContext({ focusedCid = "", activeCids = null } = {}) {
    let changed = false;
    if (Array.isArray(activeCids)) {
      const cleaned = [];
      const seen = new Set();
      for (const raw of activeCids) {
        const s = String(raw || "").trim();
        if (s && isValidConversationId(s) && !seen.has(s)) {
          seen.add(s);
          cleaned.push(s);
          if (cleaned.length >= 8) break;
        }
      }
      if (cleaned.length > 0) {
        activeWindowContext.activeCids = cleaned;
        changed = true;
        if (!cleaned.includes(activeWindowContext.focusedCid)) {
          activeWindowContext.focusedCid = cleaned[0];
        }
      }
    }
    const f = String(focusedCid || "").trim();
    if (f && isValidConversationId(f)) {
      activeWindowContext.focusedCid = f;
      if (!activeWindowContext.activeCids.includes(f)) {
        activeWindowContext.activeCids = [f, ...activeWindowContext.activeCids].slice(0, 8);
      }
      changed = true;
    }
    if (changed) {
      activeWindowContext.updatedAt = Date.now();
    }
  }

  async function probeProvider() {
    if (!providerBaseUrl) {
      lastProviderOnline = false;
      return false;
    }
    const now = Date.now();
    if (now - lastProviderProbeAt < 3000) return lastProviderOnline;
    lastProviderProbeAt = now;
    const cap = await httpGetJson(`${providerBaseUrl}/api/v1/capabilities`, PROVIDER_PROBE_TIMEOUT_MS);
    lastProviderOnline = Boolean(cap && cap.ok && cap.schemaVersion === PRISM_CONTRACT_VERSION);
    return lastProviderOnline;
  }

  return {
    store,
    mode,
    providerBaseUrl,
    recordWindowContext,
    getActiveContext,

    async getCapabilities() {
      const providerOnline = await probeProvider();
      return {
        ok: true,
        schemaVersion: PRISM_CONTRACT_VERSION,
        pluginId: "orchestrator-lens",
        version: PLUGIN_VERSION,
        role: "attribution-consumer",
        mode,
        pid: process.pid,
        providerUrl: providerBaseUrl || null,
        providerOnline,
        activeContext: getActiveContext(),
        endpoints: [
          "/api/health",
          "/api/v1/capabilities",
          "/api/v1/attribution",
          "/api/v1/settings",
        ],
        features: [
          "dual-model-process-badges",
          "handoff-plan-viewer",
          "per-turn-token-footer",
          "multi-view-session-isolation",
          "prism-provider-discovery",
          "zero-crash-builtin-fallback",
        ],
      };
    },

    async getHealth() {
      const providerOnline = await probeProvider();
      return {
        ok: true,
        schemaVersion: PRISM_CONTRACT_VERSION,
        pluginId: "orchestrator-lens",
        version: PLUGIN_VERSION,
        mode,
        pid: process.pid,
        providerOnline,
        activeContext: getActiveContext(),
        settings: store.load(),
      };
    },

    getSettings() {
      return {
        ok: true,
        schemaVersion: PRISM_CONTRACT_VERSION,
        settings: store.load(),
      };
    },

    updateSettings(patch) {
      const updated = store.save(patch);
      return {
        ok: true,
        schemaVersion: PRISM_CONTRACT_VERSION,
        settings: updated,
      };
    },

    async getAttribution(conversationId, { force = false, fallbackToFocused = false } = {}) {
      let cid = String(conversationId || "").trim();
      const settings = store.load();
      const activeCtx = getActiveContext();
      if (!cid && fallbackToFocused) {
        cid = activeCtx.focusedCid || activeCtx.activeCids[0] || "";
        if (!cid) {
          return {
            statusCode: 200,
            body: {
              ok: true,
              schemaVersion: PRISM_CONTRACT_VERSION,
              providerSource: lastProviderOnline ? "prism-token-analytics" : "builtin-fallback",
              settings,
              activeContext: activeCtx,
              attribution: null,
            },
          };
        }
      }
      if (!isValidConversationId(cid)) {
        return {
          statusCode: 400,
          body: {
            ok: false,
            schemaVersion: PRISM_CONTRACT_VERSION,
            error: "invalid_conversation_id",
            settings,
            activeContext: activeCtx,
          },
        };
      }

      // 1. Prefer authoritative Prism Telemetry Provider (`prism-token-analytics`)
      if (providerBaseUrl) {
        const qs = force ? "?force=1" : "";
        const queryTimeoutMs = force ? PROVIDER_FORCE_QUERY_TIMEOUT_MS : PROVIDER_QUERY_TIMEOUT_MS;
        const remote = await httpGetJson(
          `${providerBaseUrl}/api/v1/conversations/${encodeURIComponent(cid)}/turns${qs}`,
          queryTimeoutMs
        );
        if (remote && remote.ok && remote.attribution && remote.attribution.schemaVersion === PRISM_CONTRACT_VERSION) {
          lastProviderOnline = true;
          lastProviderProbeAt = Date.now();
          return {
            statusCode: 200,
            body: {
              ok: true,
              schemaVersion: PRISM_CONTRACT_VERSION,
              providerSource: "prism-token-analytics",
              settings,
              activeContext: activeCtx,
              attribution: remote.attribution,
            },
          };
        }
        lastProviderOnline = false;
        lastProviderProbeAt = Date.now();
      }

      // 2. Zero-crash self-contained local fallback via vendored `prism-core`
      const attribution = await computeConversationAttribution(cid, {
        ...envOpts,
        force,
      });
      return {
        statusCode: 200,
        body: {
          ok: true,
          schemaVersion: PRISM_CONTRACT_VERSION,
          providerSource: "builtin-fallback",
          settings,
          activeContext: activeCtx,
          attribution,
        },
      };
    },
  };
}

export function createLensHttpServer(controller, { allowYield = false, onYield = null } = {}) {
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
        sendJson(req, res, 200, await controller.getHealth());
        return;
      }
      if (req.method === "GET" && pathname === "/api/v1/capabilities") {
        sendJson(req, res, 200, await controller.getCapabilities());
        return;
      }
      if (req.method === "GET" && pathname === "/api/v1/settings") {
        sendJson(req, res, 200, controller.getSettings());
        return;
      }
      if (req.method === "POST" && pathname === "/api/v1/settings") {
        const body = await readJsonBody(req);
        sendJson(req, res, 200, controller.updateSettings(body));
        return;
      }
      if (req.method === "GET" && pathname === "/api/v1/attribution") {
        const force = q.force === "1" || q.force === "true";
        const hasExplicitCid = url.searchParams.has("conversationId");
        if (q.activeCids || q.focused === "1") {
          const activeList = q.activeCids ? String(q.activeCids).split(",") : null;
          controller.recordWindowContext({
            focusedCid: q.focused === "1" ? q.conversationId || "" : "",
            activeCids: activeList,
          });
        }
        const out = await controller.getAttribution(q.conversationId || "", {
          force,
          fallbackToFocused: !hasExplicitCid,
        });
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
        const code = /Invalid JSON|too large/i.test(err?.message || "") ? 400 : 500;
        sendJson(req, res, code, { ok: false, error: err?.message || String(err) });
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
      : Number(process.env.AGY_ORCHESTRATOR_LENS_PORT || DEFAULT_LENS_BRIDGE_PORT);
  const rootArgIdx = process.argv.indexOf("--gemini-root");
  const cliGeminiRoot = rootArgIdx >= 0 ? String(process.argv[rootArgIdx + 1] || "") : "";

  const controller = createLensController({
    mode: isSidecarRuntime ? "sidecar" : isDaemonFlag ? "daemon" : "standalone",
    geminiRoot: cliGeminiRoot,
  });

  const watchedFiles = [
    path.join(__dirname, "main.mjs"),
    path.join(__dirname, "settings_store.mjs"),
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
    bridgeServer = createLensHttpServer(controller, { allowYield: false });
    listenWithTakeover(bridgeServer, bridgePort, true).catch((err) => {
      console.error(`[orchestrator-lens] bridge warning on 127.0.0.1:${bridgePort}: ${err.message}`);
    });

    const { SidecarApp, Response } = await import("sidecar_sdk");
    const app = new SidecarApp();

    app.page("/", () => readAsset("index.html"));
    app.page("/pane", () => readAsset("index.html"));
    app.page("/global", () => readAsset("index.html"));

    for (const [route, meta] of Object.entries(STATIC_FILES)) {
      app.api(route, () => new Response(readAsset(meta.file), { contentType: meta.type }), "GET");
    }

    app.api("/api/health", () => controller.getHealth(), "GET");
    app.api("/api/v1/capabilities", () => controller.getCapabilities(), "GET");
    app.api("/api/v1/settings", () => controller.getSettings(), "GET");
    app.api("/api/v1/settings", (data) => controller.updateSettings(data || {}), "POST");
    app.api(
      "/api/v1/attribution",
      async (data) => {
        const explicitCid = data?.conversationId || app.config?.conversationId || "";
        const force = data?.force === "1" || data?.force === "true";
        const out = await controller.getAttribution(explicitCid, {
          force,
          fallbackToFocused: !explicitCid,
        });
        return out.body;
      },
      "GET"
    );

    await app.run();
  } else {
    bridgeServer = createLensHttpServer(controller, {
      allowYield: isDaemonFlag,
      onYield: shutdown,
    });
    const addr = await listenWithTakeover(bridgeServer, bridgePort, false);
    console.log(`[orchestrator-lens ${controller.mode}] listening on http://127.0.0.1:${addr.port}`);
  }
}
