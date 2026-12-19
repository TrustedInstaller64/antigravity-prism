#!/usr/bin/env node
/**
 * Idempotent installer/uninstaller for the Antigravity Prism chat-stream DOM hook.
 *
 * Safely appends or removes a strictly bounded block in
 * `~/.gemini/antigravity/theme-patch/user/custom.js` using sentinel markers:
 *   `/* === ANTIGRAVITY-PRISM-DOM-HOOK:START === *\/`
 *   `/* === ANTIGRAVITY-PRISM-DOM-HOOK:END === *\/`
 *
 * Never modifies or deletes any existing user customizations outside those markers.
 *
 * Usage:
 *   node scripts/install-dom-hook.mjs --install [--target <path>] [--no-backup]
 *   node scripts/install-dom-hook.mjs --uninstall [--target <path>]
 *   node scripts/install-dom-hook.mjs --status [--target <path>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SOURCE_DOM_JS = path.join(REPO_ROOT, "chat-injector", "orchestrator-lens-dom.js");

export const HOOK_START_MARKER = "/* === ANTIGRAVITY-PRISM-DOM-HOOK:START === */";
export const HOOK_END_MARKER = "/* === ANTIGRAVITY-PRISM-DOM-HOOK:END === */";

export function resolveDefaultCustomJsPath(homeDir = os.homedir()) {
  const candidates = [
    path.join(homeDir, ".gemini", "antigravity", "theme-patch", "user", "custom.js"),
    path.join(homeDir, ".gemini", "antigravity-insiders", "theme-patch", "user", "custom.js"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function buildHookBlock(domSource = "") {
  const body = (domSource || fs.readFileSync(SOURCE_DOM_JS, "utf8")).trim();
  return `${HOOK_START_MARKER}\n${body}\n${HOOK_END_MARKER}\n`;
}

export function hasHookBlock(content) {
  const s = String(content || "");
  const startIdx = s.indexOf(HOOK_START_MARKER);
  const endIdx = s.indexOf(HOOK_END_MARKER);
  return startIdx >= 0 && endIdx > startIdx;
}

export function applyHookToText(existingText, hookBlock) {
  const raw = String(existingText || "");
  const startIdx = raw.indexOf(HOOK_START_MARKER);
  const endIdx = raw.indexOf(HOOK_END_MARKER);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx).replace(/\n*$/, "");
    const after = raw.slice(endIdx + HOOK_END_MARKER.length).replace(/^\n*/, "");
    const prefix = before ? `${before}\n\n` : "";
    const suffix = after ? `\n${after}` : "";
    return `${prefix}${hookBlock}${suffix}`;
  }
  const trimmed = raw.replace(/\s*$/, "");
  if (!trimmed) return hookBlock;
  return `${trimmed}\n\n${hookBlock}`;
}

export function removeHookFromText(existingText) {
  const raw = String(existingText || "");
  const startIdx = raw.indexOf(HOOK_START_MARKER);
  const endIdx = raw.indexOf(HOOK_END_MARKER);
  if (startIdx < 0 || endIdx <= startIdx) {
    return { changed: false, text: raw };
  }
  const before = raw.slice(0, startIdx).replace(/\n+$/, "");
  const after = raw.slice(endIdx + HOOK_END_MARKER.length).replace(/^\n+/, "");
  let next = "";
  if (before && after) next = `${before}\n\n${after}`;
  else if (before) next = `${before}\n`;
  else if (after) next = after;
  return { changed: true, text: next };
}

export function installDomHook({ targetPath = "", backup = true, domSource = "" } = {}) {
  const target = targetPath ? path.resolve(targetPath) : resolveDefaultCustomJsPath();
  const hookBlock = buildHookBlock(domSource);
  const existed = fs.existsSync(target);
  const original = existed ? fs.readFileSync(target, "utf8") : "";
  const next = applyHookToText(original, hookBlock);

  if (existed && next === original) {
    return { ok: true, target, changed: false, status: "already-up-to-date" };
  }

  let backupPath = "";
  if (existed && backup) {
    backupPath = `${target}.prism-bak`;
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(target, backupPath);
    }
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.prism.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, "utf8");
  fs.renameSync(tmp, target);
  return {
    ok: true,
    target,
    changed: true,
    status: hasHookBlock(original) ? "updated" : "installed",
    backupPath: backupPath || null,
  };
}

export function uninstallDomHook({ targetPath = "" } = {}) {
  const target = targetPath ? path.resolve(targetPath) : resolveDefaultCustomJsPath();
  if (!fs.existsSync(target)) {
    return { ok: true, target, changed: false, status: "not-found" };
  }
  const original = fs.readFileSync(target, "utf8");
  const { changed, text } = removeHookFromText(original);
  if (!changed) {
    return { ok: true, target, changed: false, status: "not-installed" };
  }
  const tmp = `${target}.prism.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, target);
  return { ok: true, target, changed: true, status: "uninstalled" };
}

export function getDomHookStatus({ targetPath = "" } = {}) {
  const target = targetPath ? path.resolve(targetPath) : resolveDefaultCustomJsPath();
  if (!fs.existsSync(target)) {
    return { ok: true, target, exists: false, installed: false };
  }
  const original = fs.readFileSync(target, "utf8");
  return {
    ok: true,
    target,
    exists: true,
    installed: hasHookBlock(original),
  };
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
  const targetIdx = args.indexOf("--target");
  const targetPath = targetIdx >= 0 ? args[targetIdx + 1] || "" : "";
  const noBackup = args.includes("--no-backup");

  if (args.includes("--uninstall")) {
    const res = uninstallDomHook({ targetPath });
    console.log(JSON.stringify(res, null, 2));
  } else if (args.includes("--status")) {
    const res = getDomHookStatus({ targetPath });
    console.log(JSON.stringify(res, null, 2));
  } else {
    const res = installDomHook({ targetPath, backup: !noBackup });
    console.log(JSON.stringify(res, null, 2));
  }
}
