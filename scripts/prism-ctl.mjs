#!/usr/bin/env node
/**
 * Antigravity Prism Cross-Platform CLI (`prism-ctl.mjs`)
 *
 * Commands:
 *   node scripts/prism-ctl.mjs install [--no-dom-hook] [--start-daemons] [--keep-legacy-token-analytics] [--plugins-dir <dir>] [--custom-js <path>] [--theme-config <path>]
 *   node scripts/prism-ctl.mjs uninstall [--plugins-dir <dir>] [--custom-js <path>]
 *   node scripts/prism-ctl.mjs status [--plugins-dir <dir>] [--custom-js <path>] [--theme-config <path>]
 *   node scripts/prism-ctl.mjs start-daemons [--plugins-dir <dir>]
 *   node scripts/prism-ctl.mjs stop-daemons
 *   node scripts/prism-ctl.mjs doctor [--plugins-dir <dir>] [--custom-js <path>] [--theme-config <path>]
 *
 * Never edits `~/.gemini/config/config.json`; plugins are enabled/disabled via
 * Antigravity Customizations UI (`customization://prism-token-analytics`, `customization://orchestrator-lens`).
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getDomHookStatus,
  installDomHook,
  resolveDefaultCustomJsPath,
  uninstallDomHook,
} from "./install-dom-hook.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAMES = ["prism-token-analytics", "orchestrator-lens"];
const LEGACY_TOKEN_PLUGIN = "chuanban-token-analytics";
const DEFAULT_PROVIDER_PORT = Number(process.env.AGY_PRISM_TELEMETRY_PORT || 18796);
const DEFAULT_LENS_PORT = Number(process.env.AGY_ORCHESTRATOR_LENS_PORT || 18798);

function resolvePluginsDir(explicit = "") {
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), ".gemini", "config", "plugins");
}

export function resolveThemeConfigPath(explicit = "", customJsPath = "", homeDir = os.homedir()) {
  if (explicit) return path.resolve(explicit);
  if (customJsPath) return path.join(path.dirname(path.resolve(customJsPath)), "config.json");
  const candidates = [
    path.join(homeDir, ".gemini", "antigravity", "theme-patch", "user", "config.json"),
    path.join(homeDir, ".gemini", "antigravity-insiders", "theme-patch", "user", "config.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(path.dirname(resolveDefaultCustomJsPath(homeDir)), "config.json");
}

export function cleanupLegacyTokenAnalytics({ pluginsDir, themeConfigPath, keepLegacy = false } = {}) {
  if (keepLegacy) {
    return {
      skipped: true,
      reason: "keep-legacy-flag",
      removedPluginDir: false,
      themePatchTokenAnalyticsDisabled: false,
    };
  }

  const result = {
    skipped: false,
    removedPluginDir: false,
    legacyDir: path.join(pluginsDir, LEGACY_TOKEN_PLUGIN),
    pluginStatus: "not-present",
    themeConfigPath: themeConfigPath || "",
    themePatchTokenAnalyticsDisabled: false,
    themeConfigStatus: "not-found",
    backupPath: "",
    warnings: [],
  };

  let legacyLstat = null;
  try {
    legacyLstat = fs.lstatSync(result.legacyDir);
  } catch {}

  if (legacyLstat) {
    const isSymlink = legacyLstat.isSymbolicLink();
    const manifestPath = path.join(result.legacyDir, "plugin.json");
    let safeToRemove = true;
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        const name = String(parsed?.name || "").trim();
        if (name && name !== LEGACY_TOKEN_PLUGIN) {
          safeToRemove = false;
          result.pluginStatus = "skipped-name-mismatch";
          result.warnings.push(`Refused to remove ${result.legacyDir}: plugin.json name is "${name}"`);
        }
      } catch {
        // Malformed manifest inside legacy dir is still safe to clean up
      }
    }
    if (safeToRemove) {
      if (isSymlink) {
        // Never traverse into symlink targets to delete external files; only unlink the symlink itself
        try {
          fs.unlinkSync(result.legacyDir);
          result.removedPluginDir = true;
          result.pluginStatus = "removed-symlink";
        } catch (err) {
          result.warnings.push(`Legacy plugin symlink cleanup warning: ${err?.message || String(err)}`);
          result.pluginStatus = "cleanup-error";
        }
      } else {
        // Remove plugin.json first so Antigravity immediately stops the legacy Sidecar before deleting the dir
        try {
          if (fs.existsSync(manifestPath)) fs.rmSync(manifestPath, { force: true });
        } catch {}
        try {
          fs.rmSync(result.legacyDir, { recursive: true, force: true });
          result.removedPluginDir = !fs.existsSync(result.legacyDir);
          result.pluginStatus = result.removedPluginDir ? "removed" : "deactivated-dir-locked";
        } catch (err) {
          result.warnings.push(`Legacy plugin cleanup warning: ${err?.message || String(err)}`);
          result.pluginStatus = "cleanup-error";
        }
      }
    }
  }

  if (themeConfigPath && fs.existsSync(themeConfigPath)) {
    try {
      const raw = fs.readFileSync(themeConfigPath, "utf8");
      const cfg = JSON.parse(raw);
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        result.themeConfigStatus = "invalid-root";
      } else if (cfg.modules && typeof cfg.modules === "object" && cfg.modules.tokenAnalytics === false) {
        result.themeConfigStatus = "already-disabled";
      } else {
        const backupPath = `${themeConfigPath}.prism-bak`;
        if (!fs.existsSync(backupPath)) {
          fs.copyFileSync(themeConfigPath, backupPath);
        }
        result.backupPath = backupPath;
        const prevModules =
          cfg.modules && typeof cfg.modules === "object" && !Array.isArray(cfg.modules) ? cfg.modules : {};
        cfg.modules = { ...prevModules, tokenAnalytics: false };
        const tmpPath = `${themeConfigPath}.tmp.${process.pid}.${Date.now()}`;
        try {
          fs.writeFileSync(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
          fs.renameSync(tmpPath, themeConfigPath);
        } finally {
          try {
            if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
          } catch {}
        }
        result.themePatchTokenAnalyticsDisabled = true;
        result.themeConfigStatus = "disabled";
      }
    } catch (err) {
      result.themeConfigStatus = "parse-or-write-error";
      result.warnings.push(`Theme config update warning: ${err?.message || String(err)}`);
    }
  }

  return result;
}

function inspectLegacyConflict(pluginsDir, themeConfigPath) {
  const chuanbanInstalled = fs.existsSync(path.join(pluginsDir, LEGACY_TOKEN_PLUGIN));
  let themePatchTokenAnalyticsEnabled = null;
  if (themeConfigPath && fs.existsSync(themeConfigPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(themeConfigPath, "utf8"));
      if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
        themePatchTokenAnalyticsEnabled = cfg.modules?.tokenAnalytics !== false;
      }
    } catch {}
  }
  return { chuanbanInstalled, themePatchTokenAnalyticsEnabled };
}

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === ".DS_Store" || ent.name === ".git" || ent.name === "node_modules") continue;
    const sp = path.join(src, ent.name);
    const dp = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirClean(sp, dp);
    else if (ent.isFile()) fs.copyFileSync(sp, dp);
  }
}

function httpJson(method, port, route, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: route, method, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch {
            resolve({ status: res.statusCode, body: null });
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

async function waitForPort(port, maxMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const res = await httpJson("GET", port, "/api/v1/capabilities", 300);
    if (res && res.status === 200 && res.body?.ok) return res.body;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

async function startDaemons(pluginsDir) {
  const results = {};
  const specs = [
    {
      id: "prism-token-analytics",
      port: DEFAULT_PROVIDER_PORT,
      entry: path.join(pluginsDir, "prism-token-analytics", "sidecars", "token_analytics", "main.mjs"),
    },
    {
      id: "orchestrator-lens",
      port: DEFAULT_LENS_PORT,
      entry: path.join(pluginsDir, "orchestrator-lens", "sidecars", "orchestrator_lens", "main.mjs"),
    },
  ];

  for (const sp of specs) {
    const existing = await httpJson("GET", sp.port, "/api/v1/capabilities", 350);
    if (existing && existing.status === 200 && existing.body?.ok) {
      results[sp.id] = { status: "already-running", mode: existing.body.mode, port: sp.port };
      continue;
    }
    if (!fs.existsSync(sp.entry)) {
      results[sp.id] = { status: "missing-entrypoint", entry: sp.entry };
      continue;
    }
    const child = spawn(process.execPath, [sp.entry, "--daemon", "--port", String(sp.port)], {
      detached: true,
      stdio: "ignore",
      cwd: path.dirname(sp.entry),
    });
    child.unref();
    const ready = await waitForPort(sp.port, 3000);
    results[sp.id] = ready
      ? { status: "started", mode: ready.mode, port: sp.port, pid: ready.pid }
      : { status: "start-timeout", port: sp.port };
  }
  return results;
}

async function stopDaemons() {
  const results = {};
  for (const [id, port] of [
    ["prism-token-analytics", DEFAULT_PROVIDER_PORT],
    ["orchestrator-lens", DEFAULT_LENS_PORT],
  ]) {
    const res = await httpJson("POST", port, "/api/yield", 600);
    results[id] = res ? { status: res.status, body: res.body } : { status: "not-running" };
  }
  return results;
}

async function cmdInstall({ pluginsDir, customJsPath, themeConfigPath, installDom, runDaemons, keepLegacy }) {
  const syncRun = spawnSync(process.execPath, [path.join(__dirname, "sync-core.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (syncRun.status !== 0) {
    throw new Error(`Failed to sync prism-core into plugins: ${syncRun.stderr || syncRun.stdout || ""}`);
  }

  fs.mkdirSync(pluginsDir, { recursive: true });
  const installedPlugins = [];
  for (const name of PLUGIN_NAMES) {
    const src = path.join(REPO_ROOT, "plugins", name);
    const dst = path.join(pluginsDir, name);
    copyDirClean(src, dst);
    installedPlugins.push({ name, path: dst, manageLink: `customization://${name}` });
  }

  let domHook = { skipped: true };
  if (installDom) {
    const resolvedCustomJs = customJsPath || resolveDefaultCustomJsPath();
    if (fs.existsSync(path.dirname(resolvedCustomJs)) || customJsPath) {
      domHook = installDomHook({ targetPath: resolvedCustomJs, backup: true });
    } else {
      domHook = {
        ok: true,
        skipped: true,
        reason: "theme-patch user directory not found; Sidecar panel remains available standalone",
        expectedPath: resolvedCustomJs,
      };
    }
  }

  const resolvedThemeConfig = resolveThemeConfigPath(themeConfigPath, customJsPath);
  const legacyCleanup = cleanupLegacyTokenAnalytics({
    pluginsDir,
    themeConfigPath: resolvedThemeConfig,
    keepLegacy,
  });

  const daemons = runDaemons ? await startDaemons(pluginsDir) : { skipped: true };
  console.log(JSON.stringify({ ok: true, installedPlugins, domHook, legacyCleanup, daemons }, null, 2));
}

async function cmdUninstall({ pluginsDir, customJsPath }) {
  const daemons = await stopDaemons();
  const domHook = uninstallDomHook({ targetPath: customJsPath });
  const removed = [];
  for (const name of PLUGIN_NAMES) {
    const dst = path.join(pluginsDir, name);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
      removed.push(dst);
    }
  }
  console.log(JSON.stringify({ ok: true, removed, domHook, daemons }, null, 2));
}

async function cmdStatus({ pluginsDir, customJsPath, themeConfigPath }) {
  const plugins = PLUGIN_NAMES.map((name) => {
    const p = path.join(pluginsDir, name);
    return { name, installed: fs.existsSync(path.join(p, "plugin.json")), path: p };
  });
  const domHook = getDomHookStatus({ targetPath: customJsPath });
  const legacyConflict = inspectLegacyConflict(pluginsDir, resolveThemeConfigPath(themeConfigPath, customJsPath));
  const provider = await httpJson("GET", DEFAULT_PROVIDER_PORT, "/api/v1/capabilities", 400);
  const lens = await httpJson("GET", DEFAULT_LENS_PORT, "/api/v1/capabilities", 400);
  console.log(
    JSON.stringify(
      {
        ok: true,
        nodeVersion: process.version,
        plugins,
        domHook,
        legacyConflict,
        services: {
          prismTokenAnalytics: provider?.body || { online: false, port: DEFAULT_PROVIDER_PORT },
          orchestratorLens: lens?.body || { online: false, port: DEFAULT_LENS_PORT },
        },
      },
      null,
      2
    )
  );
}

const isMainModule = (() => {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
  }
})();

if (isMainModule) {
  const args = process.argv.slice(2);
  const cmd = args[0] || "status";
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] || "" : "";
  };

  const pluginsDir = resolvePluginsDir(getArg("--plugins-dir"));
  const customJsPath = getArg("--custom-js");
  const themeConfigPath = getArg("--theme-config");

  if (cmd === "install") {
    await cmdInstall({
      pluginsDir,
      customJsPath,
      themeConfigPath,
      installDom: !args.includes("--no-dom-hook"),
      runDaemons: args.includes("--start-daemons"),
      keepLegacy: args.includes("--keep-legacy-token-analytics"),
    });
  } else if (cmd === "uninstall") {
    await cmdUninstall({ pluginsDir, customJsPath });
  } else if (cmd === "start-daemons") {
    console.log(JSON.stringify({ ok: true, daemons: await startDaemons(pluginsDir) }, null, 2));
  } else if (cmd === "stop-daemons") {
    console.log(JSON.stringify({ ok: true, daemons: await stopDaemons() }, null, 2));
  } else if (cmd === "status" || cmd === "doctor") {
    await cmdStatus({ pluginsDir, customJsPath, themeConfigPath });
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
  }
}
