/**
 * Persistent settings store for Orchestrator Lens.
 * Stored strictly inside `~/.gemini/antigravity/plugin_data/orchestrator-lens/settings.json`
 * (never touches `~/.gemini/config/config.json`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LENS_SETTINGS = Object.freeze({
  processBadgesEnabled: true,
  singleModeBadgesEnabled: true,
  turnFooterEnabled: true,
  handoffPlanExpandable: true,
  showSubagentTokens: true,
});

export function resolveLensDataDir(customDir = "") {
  if (customDir) return path.resolve(customDir);
  if (process.env.AGY_ORCHESTRATOR_LENS_DATA_DIR) {
    return path.resolve(process.env.AGY_ORCHESTRATOR_LENS_DATA_DIR);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "orchestrator-lens");
}

export class LensSettingsStore {
  constructor(dataDir = "") {
    this.dataDir = resolveLensDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "settings.json");
  }

  sanitize(raw) {
    const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return {
      processBadgesEnabled:
        typeof src.processBadgesEnabled === "boolean"
          ? src.processBadgesEnabled
          : DEFAULT_LENS_SETTINGS.processBadgesEnabled,
      singleModeBadgesEnabled:
        typeof src.singleModeBadgesEnabled === "boolean"
          ? src.singleModeBadgesEnabled
          : DEFAULT_LENS_SETTINGS.singleModeBadgesEnabled,
      turnFooterEnabled:
        typeof src.turnFooterEnabled === "boolean"
          ? src.turnFooterEnabled
          : DEFAULT_LENS_SETTINGS.turnFooterEnabled,
      handoffPlanExpandable:
        typeof src.handoffPlanExpandable === "boolean"
          ? src.handoffPlanExpandable
          : DEFAULT_LENS_SETTINGS.handoffPlanExpandable,
      showSubagentTokens:
        typeof src.showSubagentTokens === "boolean"
          ? src.showSubagentTokens
          : DEFAULT_LENS_SETTINGS.showSubagentTokens,
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return { ...DEFAULT_LENS_SETTINGS };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return this.sanitize(parsed);
    } catch {
      return { ...DEFAULT_LENS_SETTINGS };
    }
  }

  save(patch) {
    const current = this.load();
    const next = this.sanitize({ ...current, ...(patch && typeof patch === "object" ? patch : {}) });
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = path.join(this.dataDir, `.settings.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    return next;
  }
}
