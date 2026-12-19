#!/usr/bin/env node
/**
 * Open-Source Privacy, Manifest Whitelist & MIT License Compliance Gate.
 *
 * Verifies:
 *   1. No private host usernames, absolute local user home paths, real conversation
 *      UUIDs, or credentials leaked into any tracked/working-tree file.
 *   2. Every `plugins/<dir>/plugin.json` uses ONLY Antigravity official whitelisted
 *      top-level fields, never collides with upstream `chuanban-token-analytics`,
 *      and references an existing relative logo file.
 *   3. `LICENSE` and `NOTICE` preserve upstream MIT attribution for 忒修斯的船板 (Anarcadia).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "author",
  "homepage",
  "repository",
  "suggestedPrompts",
  "disabled",
]);

const SKIP_DIRS = new Set([".git", "node_modules", ".cache", "dist", "coverage"]);

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

const failures = [];

// 1. Check LICENSE & NOTICE dual copyright / upstream attribution
const licensePath = path.join(REPO_ROOT, "LICENSE");
const noticePath = path.join(REPO_ROOT, "NOTICE");
if (!fs.existsSync(licensePath)) {
  failures.push("Missing root LICENSE file");
} else {
  const lic = fs.readFileSync(licensePath, "utf8");
  if (!lic.includes("MIT License")) failures.push("LICENSE must specify MIT License");
  if (!lic.includes("Anarcadia")) failures.push("LICENSE must retain upstream copyright notice for Anarcadia");
  if (!lic.includes("Permission is hereby granted, free of charge")) {
    failures.push("LICENSE missing standard MIT permission text");
  }
}
if (!fs.existsSync(noticePath)) {
  failures.push("Missing root NOTICE file");
} else {
  const notice = fs.readFileSync(noticePath, "utf8");
  if (!notice.includes("Anarcadia/chuanban-antigravity-theme-patch")) {
    failures.push("NOTICE must credit upstream repository Anarcadia/chuanban-antigravity-theme-patch");
  }
}

// 2. Check plugin.json manifests strictly obey official Antigravity whitelist & unique names
const pluginsRoot = path.join(REPO_ROOT, "plugins");
const seenNames = new Set();
for (const ent of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
  if (!ent.isDirectory()) continue;
  const pdir = path.join(pluginsRoot, ent.name);
  const mf = path.join(pdir, "plugin.json");
  if (!fs.existsSync(mf)) {
    failures.push(`Missing plugin.json in plugins/${ent.name}`);
    continue;
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(mf, "utf8"));
  } catch (e) {
    failures.push(`Invalid JSON in plugins/${ent.name}/plugin.json: ${e.message}`);
    continue;
  }
  for (const k of Object.keys(data)) {
    if (!ALLOWED_PLUGIN_JSON_KEYS.has(k)) {
      failures.push(`Disallowed top-level field "${k}" in plugins/${ent.name}/plugin.json`);
    }
  }
  if (!data.name || typeof data.name !== "string") {
    failures.push(`Missing string "name" in plugins/${ent.name}/plugin.json`);
  } else {
    if (data.name === "chuanban-token-analytics") {
      failures.push(`Plugin name collision with upstream "chuanban-token-analytics" in plugins/${ent.name}`);
    }
    if (seenNames.has(data.name)) {
      failures.push(`Duplicate plugin name "${data.name}"`);
    }
    seenNames.add(data.name);
  }
  if (data.logo) {
    if (/^https?:\/\//i.test(data.logo) || path.isAbsolute(data.logo)) {
      failures.push(`plugin.json logo must be relative in plugins/${ent.name}`);
    } else if (!fs.existsSync(path.join(pdir, data.logo))) {
      failures.push(`Missing logo asset ${data.logo} in plugins/${ent.name}`);
    }
  }
}

// 3. Privacy scan across all text files in repo (including this audit script itself)
const PLACEHOLDER_USERNAMES = new Set([
  "you",
  "yourname",
  "your-user",
  "user",
  "username",
  "example",
  "alice",
  "bob",
  "dev",
  "developer",
  "admin",
  "runner",
  "root",
  "ubuntu",
  "test",
]);

const EXAMPLE_UUIDS = new Set([
  "00000000-0000-4000-8000-000000000000",
  "11111111-1111-4111-8111-111111111111",
  "12345678-1234-4123-8123-123456789abc",
]);

const UNIX_HOME_PATH_RE = /(?:^|[\s"'`(=:]|file:\/\/)\/(?:Users|home)\/([A-Za-z0-9._-]+)(?:\/|\b)/gim;
const WIN_HOME_PATH_RE = /[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)(?:\\|\b)/gim;
const UUID_V4_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const CREDENTIAL_PATTERNS = [
  { label: "potential API key", re: /\b(?:AIza[0-9A-Za-z_-]{30,}|sk-[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{30,})\b/ },
  { label: "private key header", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

for (const file of walkFiles(REPO_ROOT)) {
  const rel = path.relative(REPO_ROOT, file);
  const ext = path.extname(file).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".ico", ".db", ".sqlite"].includes(ext)) continue;
  const content = fs.readFileSync(file, "utf8");

  for (const m of content.matchAll(UNIX_HOME_PATH_RE)) {
    const uname = String(m[1] || "").toLowerCase();
    if (uname && !PLACEHOLDER_USERNAMES.has(uname)) {
      failures.push(`Privacy violation (non-placeholder Unix home path user "${m[1]}") detected in ${rel}`);
      break;
    }
  }
  for (const m of content.matchAll(WIN_HOME_PATH_RE)) {
    const uname = String(m[1] || "").toLowerCase();
    if (uname && !PLACEHOLDER_USERNAMES.has(uname)) {
      failures.push(`Privacy violation (non-placeholder Windows home path user "${m[1]}") detected in ${rel}`);
      break;
    }
  }
  for (const m of content.matchAll(UUID_V4_RE)) {
    const uid = String(m[0] || "").toLowerCase();
    if (!EXAMPLE_UUIDS.has(uid)) {
      failures.push(`Privacy violation (real UUIDv4 "${uid}") detected in ${rel}`);
      break;
    }
  }
  for (const rule of CREDENTIAL_PATTERNS) {
    if (rule.re.test(content)) {
      failures.push(`Privacy violation (${rule.label}) detected in ${rel}`);
    }
  }
}

if (failures.length > 0) {
  console.error("[privacy-audit] FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`[privacy-audit] PASSED (${seenNames.size} plugin manifests, MIT attribution & zero privacy leaks verified).`);
