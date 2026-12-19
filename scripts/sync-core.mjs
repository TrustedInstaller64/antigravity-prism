#!/usr/bin/env node
/**
 * Sync `packages/prism-core/*` into each plugin's self-contained
 * `vendor/prism-core/` directory so either plugin can be copied standalone into
 * `~/.gemini/config/plugins/` with zero external runtime dependencies.
 *
 * Usage:
 *   node scripts/sync-core.mjs           # sync files
 *   node scripts/sync-core.mjs --check   # verify identical (CI gate)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CORE_SRC = path.join(REPO_ROOT, "packages", "prism-core");
const CORE_FILES = ["index.mjs", "sqlite_reader.mjs", "turn_attribution.mjs"];

const TARGET_DIRS = [
  path.join(REPO_ROOT, "plugins", "prism-token-analytics", "sidecars", "token_analytics", "vendor", "prism-core"),
  path.join(REPO_ROOT, "plugins", "orchestrator-lens", "sidecars", "orchestrator_lens", "vendor", "prism-core"),
];

function sha256File(p) {
  if (!fs.existsSync(p)) return "";
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

const checkOnly = process.argv.includes("--check");
let drift = 0;

for (const file of CORE_FILES) {
  const srcPath = path.join(CORE_SRC, file);
  if (!fs.existsSync(srcPath)) {
    console.error(`[sync-core] Missing source file: ${srcPath}`);
    process.exit(1);
  }
  const srcHash = sha256File(srcPath);
  for (const dir of TARGET_DIRS) {
    const dstPath = path.join(dir, file);
    const dstHash = sha256File(dstPath);
    if (checkOnly) {
      if (dstHash !== srcHash) {
        console.error(`[sync-core] DRIFT: ${path.relative(REPO_ROOT, dstPath)} differs from packages/prism-core/${file}`);
        drift += 1;
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (checkOnly) {
  if (drift > 0) {
    console.error(`[sync-core] ${drift} vendored core file(s) out of sync. Run: node scripts/sync-core.mjs`);
    process.exit(1);
  }
  console.log(`[sync-core] OK (${CORE_FILES.length} core modules verified across ${TARGET_DIRS.length} plugins)`);
} else {
  console.log(`[sync-core] Synced ${CORE_FILES.length} core modules into ${TARGET_DIRS.length} plugins.`);
}
