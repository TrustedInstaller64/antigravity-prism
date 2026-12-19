import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { handleAnalytics, handleHealth } from "../plugins/prism-token-analytics/sidecars/token_analytics/main.mjs";
import { computeAnalytics, discoverContainers, parseWorktreePath, readForkJobs } from "../packages/prism-core/sqlite_reader.mjs";

// --- Minimal Protobuf Wire Helpers for Deterministic Fixture Generation ---
function encVarint(val) {
  let v = BigInt(Math.max(0, Math.trunc(Number(val) || 0)));
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encVarintField(fieldNo, val) {
  return Buffer.concat([encVarint((fieldNo << 3) | 0), encVarint(val)]);
}

function encBytesField(fieldNo, bufOrStr) {
  const b = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), "utf8");
  return Buffer.concat([encVarint((fieldNo << 3) | 2), encVarint(b.length), b]);
}

function encPackedVarintsField(fieldNo, nums) {
  return encBytesField(fieldNo, Buffer.concat(nums.map(encVarint)));
}

function makeTempGeminiEnv(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag-ta-test-"));
  const geminiRoot = path.join(tmpRoot, ".gemini");
  fs.mkdirSync(geminiRoot, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });
  return { tmpRoot, geminiRoot };
}

function ensureContainerDirs(geminiRoot, containerFolder) {
  const baseDir = path.join(geminiRoot, containerFolder);
  const convDir = path.join(baseDir, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const sumPath = path.join(baseDir, "conversation_summaries.db");
  if (!fs.existsSync(sumPath)) {
    const db = new DatabaseSync(sumPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        project_id TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        agent_name TEXT,
        last_modified_time TEXT
      );
    `);
    db.close();
  }
  return { baseDir, convDir, sumPath };
}

function writeConversationFixture(geminiRoot, containerFolder, spec) {
  const { convDir, sumPath } = ensureContainerDirs(geminiRoot, containerFolder);
  const {
    id,
    title = "",
    workspaceUris = "",
    projectId = "",
    parentId = "",
    trajParentId = "",
    rootId = "",
    agentName = "",
    trajectoryType = 0,
    forkParentId = "",
    forkStepIdx = 0,
    workflowParentId = "",
    workflowStepIdx = 0,
    workflowRoleTitle = "",
    sideQuestionPrompt = "",
    calls = [],
  } = spec;

  if (spec.writeSummary !== false) {
    const sdb = new DatabaseSync(sumPath);
    sdb
      .prepare(
        `INSERT OR REPLACE INTO conversation_summaries
         (conversation_id, title, workspace_uris, project_id, source, parent_conversation_id, agent_name, last_modified_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        title,
        Array.isArray(workspaceUris) ? JSON.stringify(workspaceUris) : workspaceUris,
        projectId,
        "local",
        parentId,
        agentName,
        new Date().toISOString()
      );
    sdb.close();
  }

  const dbPath = path.join(convDir, `${id}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_type INTEGER);
    CREATE TABLE parent_references (idx INTEGER, data BLOB);
    CREATE TABLE trajectory_metadata_blob (data BLOB);
    CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
  `);

  db.prepare("INSERT INTO trajectory_meta (trajectory_type) VALUES (?)").run(trajectoryType);

  if (forkParentId) {
    const prBlob = Buffer.concat([encVarintField(2, forkStepIdx), encBytesField(6, forkParentId)]);
    db.prepare("INSERT INTO parent_references (idx, data) VALUES (?, ?)").run(0, prBlob);
  }

  const metaParts = [];
  if (trajParentId) metaParts.push(encBytesField(5, trajParentId));
  if (rootId) metaParts.push(encBytesField(6, rootId));
  if (typeof workspaceUris === "string" && workspaceUris && !workspaceUris.startsWith("[")) {
    metaParts.push(encBytesField(7, workspaceUris));
  }
  if (projectId) metaParts.push(encBytesField(18, projectId));
  const wfParts = [];
  if (workflowParentId) wfParts.push(encBytesField(1, workflowParentId));
  if (workflowStepIdx) wfParts.push(encVarintField(2, workflowStepIdx));
  if (workflowRoleTitle) wfParts.push(encBytesField(4, workflowRoleTitle));
  if (wfParts.length > 0) metaParts.push(encBytesField(12, encBytesField(1, Buffer.concat(wfParts))));
  if (metaParts.length > 0) {
    db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(Buffer.concat(metaParts));
  }

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  let stepIdx = 1;
  if (sideQuestionPrompt) {
    const meta = encBytesField(1, encVarintField(1, nowSec));
    const payload = encBytesField(19, encBytesField(2, sideQuestionPrompt));
    db.prepare("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)").run(
      forkStepIdx + 1,
      14,
      meta,
      payload
    );
    stepIdx = forkStepIdx + 2;
  }

  const insertStep = db.prepare("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)");
  const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");

  calls.forEach((c, idx) => {
    const sIdx = stepIdx++;
    const ts = c.ts || nowSec + idx;
    const stepType = c.stepType ?? 15;
    const metaChunks = [encBytesField(1, encVarintField(1, ts))];
    if (stepType === 132 && c.toolName) {
      metaChunks.push(
        encBytesField(
          4,
          Buffer.concat([encBytesField(2, c.toolName), encBytesField(3, c.toolArgs || "{}")])
        )
      );
    }
    insertStep.run(sIdx, stepType, Buffer.concat(metaChunks), null);

    const usage = Buffer.concat([
      encVarintField(2, c.inTok ?? 1000),
      encVarintField(3, c.outTok ?? 200),
      encVarintField(5, c.cacheRead ?? 4000),
      encVarintField(9, c.thinkTok ?? 50),
      encVarintField(10, c.respTok ?? 150),
    ]);

    const kvEntries = [
      ["cascade_id", c.cascadeId || id],
      ...(c.reqId === undefined ? [["request_id", `${id}-req-${idx}`]] : c.reqId ? [["request_id", c.reqId]] : []),
      ...(c.subagentType ? [["subagent_type", c.subagentType]] : []),
      ...(c.parentCascadeId ? [["parent_cascade_id", c.parentCascadeId]] : []),
      ...(c.rootCascadeId ? [["root_cascade_id", c.rootCascadeId]] : []),
    ].map(([k, v]) => encBytesField(20, Buffer.concat([encBytesField(1, k), encBytesField(2, v)])));

    const chat = Buffer.concat([
      encBytesField(4, usage),
      encBytesField(19, c.slug || "gemini-4-carbon-high"),
      encBytesField(21, c.label || "Gemini 4 Carbon (High)"),
      ...kvEntries,
    ]);
    const top = Buffer.concat([encBytesField(1, chat), encPackedVarintsField(2, [sIdx])]);
    insertGen.run(idx, top);
  });

  db.close();
}

test("TK-1: discoverContainers & main.mjs support stable/insiders/cli and CLI knowledge MEM_FILE_RE", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);

  writeConversationFixture(geminiRoot, "antigravity", {
    id: "conv-stable-1",
    title: "Stable Main",
    workspaceUris: "file:///workspace/proj-alpha",
    calls: [{ inTok: 1000, cacheRead: 2000, outTok: 100 }],
  });
  writeConversationFixture(geminiRoot, "antigravity-insiders", {
    id: "conv-insiders-1",
    title: "Insiders Main",
    workspaceUris: "file:///workspace/proj-alpha",
    calls: [{ inTok: 2000, cacheRead: 3000, outTok: 200 }],
  });
  writeConversationFixture(geminiRoot, "antigravity-cli", {
    id: "conv-cli-1",
    title: "CLI Review Session",
    workspaceUris: "file:///workspace/proj-alpha",
    calls: [
      {
        inTok: 4000,
        cacheRead: 8000,
        outTok: 500,
        stepType: 132,
        toolName: "read_file",
        toolArgs: JSON.stringify({ Path: "/Users/dev/.gemini/antigravity-cli/knowledge/arch/notes.md" }),
        slug: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
      },
    ],
  });

  const containers = discoverContainers({ geminiRoot });
  const byId = new Map(containers.map((c) => [c.id, c]));
  assert.equal(containers.length, 3);
  assert.equal(byId.get("stable")?.dbCount, 1);
  assert.equal(byId.get("insiders")?.dbCount, 1);
  assert.equal(byId.get("cli")?.dbCount, 1);

  const health = handleHealth({ geminiRoot });
  assert.equal(health.ok, true);
  assert.equal(health.containers.length, 3);

  const cliOnly = handleAnalytics({ scope: "cli", range: "all", force: "1" }, "", { geminiRoot });
  assert.equal(cliOnly.ok, true);
  assert.equal(cliOnly.scope, "cli");
  assert.equal(cliOnly.kpi.calls, 1);
  assert.equal(cliOnly.kpi.totalTokens, 4000 + 8000 + 500);
  assert.equal(cliOnly.scenarios.find((s) => s.scenario === "memory")?.calls, 1);

  const allScopes = handleAnalytics({ scope: "all", range: "all" }, "", { geminiRoot });
  assert.equal(allScopes.kpi.calls, 3);
  assert.equal(allScopes.kpi.totalTokens, 3100 + 5200 + 12500);
});

test("TK-2, TK-3, TK-4: 3-generation /btw subtree + SessionMesh Fork + CLI reviewer with strict zero double-counting", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  const forkJobsPath = path.join(geminiRoot, "session-mesh", "state", "fork-jobs.json");
  fs.mkdirSync(path.dirname(forkJobsPath), { recursive: true });

  const canonicalRepoUri = "file:///workspace/plugins/chuanban-token-analytics";
  const worktreeUri = "file:///Users/dev/.gemini/session-mesh/worktrees/chuanban-token-analytics-mf-e0b7a45b";

  fs.writeFileSync(
    forkJobsPath,
    JSON.stringify({
      version: 2,
      jobs: {
        "mf-e0b7a45b": {
          jobId: "mf-e0b7a45b",
          parentConversationId: "main-root-001",
          forkConversationId: "gui-fork-001",
          projectRoot: "/workspace/plugins/chuanban-token-analytics",
          workspacePath: "/Users/dev/.gemini/session-mesh/worktrees/chuanban-token-analytics-mf-e0b7a45b",
          title: "修复 Token 统计四处漏计",
        },
      },
    }),
    "utf8"
  );

  // 1. Root conversation (Stable): total = 1000 + 5000 + 400 = 6400
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "main-root-001",
    title: "主会话：全仓代码审查调度",
    workspaceUris: canonicalRepoUri,
    calls: [{ reqId: "shared-root-req-1", inTok: 1000, cacheRead: 5000, outTok: 400, thinkTok: 100 }],
  });

  // 2. Direct subagent under Root (Stable): total = 500 + 1500 + 200 = 2200
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "main-sub-a1",
    parentId: "main-root-001",
    rootId: "main-root-001",
    agentName: "claude-explore",
    calls: [{ reqId: "sub-a1-req-1", inTok: 500, cacheRead: 1500, outTok: 200, thinkTok: 20, subagentType: "claude-explore" }],
  });

  // 3. /btw SideQuestion under Root (Stable): includes 1 copied root reqId (must deduplicate!) + 1 own call (total = 800 + 2000 + 300 = 3100)
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-branch-001",
    trajectoryType: 22,
    forkParentId: "main-root-001",
    forkStepIdx: 0,
    sideQuestionPrompt: "顺便帮我并行跑两个探针核查 SQLite 索引",
    workspaceUris: canonicalRepoUri,
    calls: [
      { reqId: "shared-root-req-1", inTok: 1000, cacheRead: 5000, outTok: 400, thinkTok: 100 },
      { reqId: "btw-own-req-1", inTok: 800, cacheRead: 2000, outTok: 300, thinkTok: 60 },
    ],
  });

  // 4 & 5. Two grandchildren subagents spawned BY /btw (parentId = btw-branch-001, rawRoot = main-root-001)
  // B_S1 total = 600 + 1000 + 150 = 1750; B_S2 total = 400 + 800 + 100 = 1300
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-grandsub-1",
    parentId: "btw-branch-001",
    rootId: "main-root-001",
    agentName: "research",
    calls: [{ reqId: "btw-gs1-req", inTok: 600, cacheRead: 1000, outTok: 150, thinkTok: 30, subagentType: "research" }],
  });
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-grandsub-2",
    parentId: "btw-branch-001",
    rootId: "main-root-001",
    agentName: "claude-verifier",
    calls: [{ reqId: "btw-gs2-req", inTok: 400, cacheRead: 800, outTok: 100, thinkTok: 25, subagentType: "claude-verifier" }],
  });

  // 6. SessionMesh GUI Fork (Insiders): NO SQLite parentId, NO title, worktree URI -> total = 2000 + 10000 + 1000 = 13000
  writeConversationFixture(geminiRoot, "antigravity-insiders", {
    id: "gui-fork-001",
    title: "",
    workspaceUris: worktreeUri,
    calls: [{ reqId: "fork-main-req", inTok: 2000, cacheRead: 10000, outTok: 1000, thinkTok: 300 }],
  });

  // 7. Subagent inside GUI Fork (Insiders): parentId = gui-fork-001 -> total = 700 + 2100 + 200 = 3000
  writeConversationFixture(geminiRoot, "antigravity-insiders", {
    id: "fork-worker-1",
    parentId: "gui-fork-001",
    workspaceUris: worktreeUri,
    agentName: "claude-worker",
    calls: [{ reqId: "fork-w1-req", inTok: 700, cacheRead: 2100, outTok: 200, thinkTok: 40, subagentType: "claude-worker" }],
  });

  // 8. CLI code-reviewer on the same worktree (CLI container, NO parent_conversation_id): total = 1200 + 6000 + 300 = 7500
  writeConversationFixture(geminiRoot, "antigravity-cli", {
    id: "cli-reviewer-001",
    title: "",
    workspaceUris: worktreeUri,
    agentName: "code-reviewer",
    calls: [
      {
        reqId: "cli-rev-req",
        inTok: 1200,
        cacheRead: 6000,
        outTok: 300,
        thinkTok: 80,
        slug: "claude-opus-4-6",
        label: "Claude Opus 4.6",
      },
    ],
  });

  const expectedGrandTotal = 6400 + 2200 + 3100 + 1750 + 1300 + 13000 + 3000 + 7500; // 38,250
  const expectedInputTotal = 1000 + 500 + 800 + 600 + 400 + 2000 + 700 + 1200; // 7,200
  const expectedCacheTotal = 5000 + 1500 + 2000 + 1000 + 800 + 10000 + 2100 + 6000; // 28,400
  const expectedOutputTotal = 400 + 200 + 300 + 150 + 100 + 1000 + 200 + 300; // 2,650

  // --- View A: Spotlight on /btw branch (must retain its own grandchildren & NOT flatten to 0!) ---
  const resBtw = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "btw-branch-001",
    geminiRoot,
    forkJobsPath,
    force: true,
  });
  assert.equal(resBtw.ok, true);
  const curBtw = resBtw.currentConversation;
  assert.ok(curBtw, "btw currentConversation should exist");
  assert.equal(curBtw.parentId, "main-root-001");
  assert.equal(curBtw.subagents.length, 2, "/btw must keep direct children without flattening to root");
  assert.equal(curBtw.subagents[0].parentId, "btw-branch-001");
  assert.equal(curBtw.subagentCount, 2);
  assert.equal(curBtw.forkCount, 0);
  assert.equal(curBtw.total, 3100);
  assert.equal(curBtw.totalWithSubagents, 3100 + 1750 + 1300);

  // --- View B: Spotlight on Root conversation (must aggregate full multi-gen tree + Fork + CLI review) ---
  const resRoot = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "main-root-001",
    geminiRoot,
    forkJobsPath,
  });
  const curRoot = resRoot.currentConversation;
  assert.ok(curRoot);
  assert.equal(curRoot.total, 6400);
  assert.equal(curRoot.totalWithSubagents, expectedGrandTotal);
  assert.equal(curRoot.inputWithSubagents, expectedInputTotal);
  assert.equal(curRoot.cacheReadWithSubagents, expectedCacheTotal);
  assert.equal(curRoot.outputWithSubagents, expectedOutputTotal);
  assert.equal(curRoot.billableWithSubagents, expectedInputTotal + expectedOutputTotal);
  assert.equal(curRoot.callsWithSubagents, 8);
  assert.equal(curRoot.forkCount, 1);
  assert.equal(curRoot.btwCount, 1);
  assert.equal(curRoot.subagentCount, 5); // main-sub-a1 + btw-grandsub-1/2 + fork-worker-1 + cli-reviewer-001
  assert.ok(curRoot.costWithSubagents > curRoot.costUsd);

  // Verify GUI Fork node metadata & nested CLI reviewer under Fork
  const forkNode = curRoot.subagents.find((s) => s.id === "gui-fork-001");
  assert.ok(forkNode, "GUI Fork must be attached under main-root-001");
  assert.equal(forkNode.isFork, true);
  assert.equal(forkNode.forkJobId, "mf-e0b7a45b");
  assert.equal(forkNode.title, "[Fork mf-e0b7a45b] 修复 Token 统计四处漏计");
  assert.equal(forkNode.totalWithSubagents, 13000 + 3000 + 7500);
  assert.ok(forkNode.subagents.some((s) => s.id === "cli-reviewer-001"), "CLI code-reviewer should attach to its Fork");

  // --- Strict Anti-Double-Counting Invariant across ALL Global Rollups ---
  assert.equal(resRoot.kpi.calls, 8);
  assert.equal(resRoot.kpi.totalTokens, expectedGrandTotal);
  assert.equal(resRoot.kpi.inputTokens, expectedInputTotal);
  assert.equal(resRoot.kpi.cacheReadTokens, expectedCacheTotal);
  assert.equal(resRoot.kpi.outputTokens, expectedOutputTotal);
  assert.equal(resRoot.kpi.conversations, 1, "All 8 sessions belong to 1 root tree");

  const sumTotals = (arr) => arr.reduce((acc, x) => acc + x.total, 0);
  assert.equal(sumTotals(resRoot.models), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.pools), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.scenarios), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.projects), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.heatmap), expectedGrandTotal);

  // --- Zero Project Fragmentation (worktree merged into canonical project key) ---
  assert.equal(resRoot.projects.length, 1);
  assert.equal(resRoot.projects[0].name, "chuanban-token-analytics");
  assert.equal(resRoot.projects[0].key, "/workspace/plugins/chuanban-token-analytics");
});

test("TK-3: >30 subagents are preserved without 25-item hard truncation", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "swarm-parent",
    title: "Swarm Coordinator",
    workspaceUris: "file:///workspace/swarm-app",
    calls: [{ inTok: 1000, cacheRead: 1000, outTok: 100 }],
  });

  const SUBAGENT_TOTAL = 35;
  for (let i = 1; i <= SUBAGENT_TOTAL; i++) {
    writeConversationFixture(geminiRoot, "antigravity", {
      id: `swarm-worker-${String(i).padStart(2, "0")}`,
      parentId: "swarm-parent",
      rootId: "swarm-parent",
      agentName: "claude-worker",
      calls: [{ inTok: 100 * i, cacheRead: 200, outTok: 50, subagentType: "claude-worker" }],
    });
  }

  const res = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "swarm-parent",
    geminiRoot,
    force: true,
  });

  assert.equal(res.topConversations.length, 1);
  assert.equal(res.topConversations[0].subagents.length, SUBAGENT_TOTAL);
  assert.equal(res.currentConversation.subagents.length, SUBAGENT_TOTAL);
  assert.equal(res.currentConversation.subagentCount, SUBAGENT_TOTAL);
});

test("TK-4: missing or corrupted fork-jobs.json degrades gracefully and restores worktree project names", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  const forkJobsPath = path.join(geminiRoot, "session-mesh", "state", "fork-jobs.json");

  // Missing fork-jobs.json
  const missingIdx = readForkJobs(forkJobsPath);
  assert.equal(missingIdx.byForkConvId.size, 0);
  assert.equal(missingIdx.byJobId.size, 0);

  const parsedWt = parseWorktreePath("/Users/dev/.gemini/session-mesh/worktrees/my-awesome-repo-mf-99aa88bb/src");
  assert.deepEqual(parsedWt, {
    repoName: "my-awesome-repo",
    shortJobId: "99aa88bb",
    jobId: "mf-99aa88bb",
    worktreePath: "/Users/dev/.gemini/session-mesh/worktrees/my-awesome-repo-mf-99aa88bb/src",
  });

  writeConversationFixture(geminiRoot, "antigravity", {
    id: "canon-session",
    title: "Main Repo Work",
    workspaceUris: "file:///workspace/org/my-awesome-repo",
    calls: [{ inTok: 500, cacheRead: 500, outTok: 100 }],
  });
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "orphan-fork",
    title: "",
    workspaceUris: "file:///Users/dev/.gemini/session-mesh/worktrees/my-awesome-repo-mf-99aa88bb",
    calls: [{ inTok: 800, cacheRead: 1200, outTok: 200 }],
  });
  writeConversationFixture(geminiRoot, "antigravity-cli", {
    id: "orphan-cli-rev",
    title: "",
    workspaceUris: "file:///Users/dev/.gemini/session-mesh/worktrees/my-awesome-repo-mf-99aa88bb",
    calls: [{ inTok: 600, cacheRead: 900, outTok: 150 }],
  });

  const resMissing = computeAnalytics({ scope: "all", range: "all", geminiRoot, forkJobsPath, force: true });
  assert.equal(resMissing.ok, true);
  assert.equal(resMissing.projects.length, 1, "Worktree sessions must reuse canonical project key");
  assert.equal(resMissing.projects[0].name, "my-awesome-repo");
  assert.equal(resMissing.projects[0].key, "/workspace/org/my-awesome-repo");

  const orphanForkRow = resMissing.topConversations.find((c) => c.id === "orphan-fork");
  assert.ok(orphanForkRow);
  assert.equal(orphanForkRow.isFork, true);
  assert.equal(orphanForkRow.forkJobId, "mf-99aa88bb");
  assert.equal(orphanForkRow.title, "[Fork mf-99aa88bb]");
  assert.equal(orphanForkRow.totalWithSubagents, 2200 + 1650);

  // Corrupted fork-jobs.json
  fs.mkdirSync(path.dirname(forkJobsPath), { recursive: true });
  fs.writeFileSync(forkJobsPath, "{not-valid-json-at-all", "utf8");
  const brokenIdx = readForkJobs(forkJobsPath);
  assert.equal(brokenIdx.byForkConvId.size, 0);

  const resCorrupt = computeAnalytics({ scope: "all", range: "all", geminiRoot, forkJobsPath, force: true });
  assert.equal(resCorrupt.ok, true);
  assert.equal(resCorrupt.projects.length, 1);
  assert.equal(resCorrupt.kpi.totalTokens, 1100 + 2200 + 1650);
});

test("TK-3: cyclic parent_conversation_id edges are broken safely without infinite loop or double counting", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "cycle-node-a",
    title: "Cycle A",
    parentId: "cycle-node-b",
    workspaceUris: "file:///workspace/cycle-repo",
    calls: [{ inTok: 1000, cacheRead: 0, outTok: 100 }],
  });
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "cycle-node-b",
    title: "Cycle B",
    parentId: "cycle-node-a",
    workspaceUris: "file:///workspace/cycle-repo",
    calls: [{ inTok: 2000, cacheRead: 0, outTok: 200 }],
  });

  const res = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "cycle-node-a",
    geminiRoot,
    force: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.kpi.totalTokens, 1100 + 2200);
  assert.equal(res.topConversations.length, 1);
  assert.equal(res.topConversations[0].totalWithSubagents, 3300);
});

test("Edge case: 0-call empty subtrees are pruned while 0-call intermediate bridges preserve active grandchildren", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "bridge-root",
    title: "Root With Bridge",
    workspaceUris: "file:///workspace/bridge-repo",
    calls: [{ inTok: 1000, cacheRead: 0, outTok: 100 }],
  });
  // 0-call intermediate /btw branch WITH an active child subagent
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "zero-call-bridge",
    trajectoryType: 22,
    forkParentId: "bridge-root",
    calls: [],
  });
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "active-grandchild",
    parentId: "zero-call-bridge",
    agentName: "research",
    calls: [{ inTok: 500, cacheRead: 500, outTok: 50, subagentType: "research" }],
  });
  // Completely empty 0-call subtree (must NOT inflate counts)
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "dead-btw",
    trajectoryType: 22,
    forkParentId: "bridge-root",
    calls: [],
  });
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "dead-grandchild",
    parentId: "dead-btw",
    calls: [],
  });

  const res = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "bridge-root",
    geminiRoot,
    force: true,
  });

  assert.equal(res.currentConversation.totalWithSubagents, 1100 + 1050);
  assert.equal(res.currentConversation.btwCount, 1, "Only active bridge /btw should count, dead-btw pruned");
  assert.equal(res.currentConversation.subagentCount, 1);
  assert.equal(res.topConversations[0].totalWithSubagents, 1100 + 1050);
});

test("TK-5: run_workflow / team cluster without sqlParent attaches, inherits project, and standalone CLI reviewer does not inflate root count", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  const repoUri = "file:///workspace/team-cluster-repo";

  // Root conversation: 5,200
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "wf-root-001",
    title: "UltraCode 团队主控会话",
    workspaceUris: repoUri,
    calls: [{ inTok: 1000, cacheRead: 4000, outTok: 200 }],
  });

  // /btw branch under root: 1,600
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "wf-btw-001",
    trajectoryType: 22,
    forkParentId: "wf-root-001",
    sideQuestionPrompt: "在支线启动 workflow 集群",
    workspaceUris: repoUri,
    calls: [{ inTok: 500, cacheRead: 1000, outTok: 100 }],
  });

  // Workflow worker spawned by /btw: NO sqlParent, NO trajParentId, NO workspaceUris -> 1,750
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "wf-worker-001",
    rootId: "wf-root-001",
    workflowParentId: "wf-btw-001",
    workflowStepIdx: 12,
    workflowRoleTitle: "Implement w2-session-mesh",
    agentName: "claude-worker",
    calls: [{ inTok: 400, cacheRead: 1200, outTok: 150 }],
  });

  // Anonymous workflow step under root: NO sqlParent, NO agentName, NO workspaceUris -> 1,300
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "wf-anon-002",
    rootId: "wf-root-001",
    workflowParentId: "wf-root-001",
    workflowStepIdx: 8,
    workflowRoleTitle: "Parallel audit step",
    calls: [{ inTok: 300, cacheRead: 900, outTok: 100 }],
  });

  // Subagent with NO sqlParent and NO workflowParentId, only foreign rootId -> 1,050
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "wf-rootonly-003",
    rootId: "wf-root-001",
    calls: [{ inTok: 200, cacheRead: 800, outTok: 50 }],
  });

  // Standalone CLI code-reviewer with no parent chat session -> 2,800
  writeConversationFixture(geminiRoot, "antigravity-cli", {
    id: "cli-standalone-rev-001",
    agentName: "code-reviewer",
    workspaceUris: repoUri,
    calls: [{ inTok: 600, cacheRead: 2000, outTok: 200 }],
  });

  const expectedTreeTotal = 5200 + 1600 + 1750 + 1300 + 1050; // 10,900
  const expectedGrandTotal = expectedTreeTotal + 2800; // 13,700

  const resBtw = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "wf-btw-001",
    geminiRoot,
    force: true,
  });
  assert.equal(resBtw.ok, true);
  assert.equal(resBtw.currentConversation.subagentCount, 1);
  assert.equal(resBtw.currentConversation.totalWithSubagents, 1600 + 1750);
  const workerNode = resBtw.currentConversation.subagents.find((s) => s.id === "wf-worker-001");
  assert.ok(workerNode, "workflow worker should attach directly under /btw parent");
  assert.equal(workerNode.title, "[Subagent: claude-worker] Implement w2-session-mesh");

  const resRoot = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "wf-root-001",
    geminiRoot,
  });
  assert.equal(resRoot.ok, true);
  assert.equal(resRoot.currentConversation.btwCount, 1);
  assert.equal(resRoot.currentConversation.subagentCount, 3);
  assert.equal(resRoot.currentConversation.totalWithSubagents, expectedTreeTotal);

  const anonNode = resRoot.currentConversation.subagents.find((s) => s.id === "wf-anon-002");
  assert.ok(anonNode, "anonymous workflow node should attach under root");
  assert.equal(anonNode.title, "[Subagent] Parallel audit step");

  const rootOnlyNode = resRoot.currentConversation.subagents.find((s) => s.id === "wf-rootonly-003");
  assert.ok(rootOnlyNode, "foreign-rootId-only subagent should fall back to root");

  // Unbound subagents inherit parent project (zero __none__ fragmentation)
  assert.equal(resRoot.projects.length, 1);
  assert.equal(resRoot.projects[0].key, "/workspace/team-cluster-repo");
  assert.equal(resRoot.projects[0].total, expectedGrandTotal);

  // Standalone CLI reviewer counts as subagentConversations and does NOT inflate root conversations
  assert.equal(resRoot.kpi.subagentConversations, 4);
  assert.equal(resRoot.kpi.conversations, 1);

  const subScenario = resRoot.scenarios.find((s) => s.scenario === "subagent");
  assert.ok(subScenario, "subagent scenario must be present");
  assert.equal(subScenario.total, 1750 + 1300 + 1050 + 2800);

  // Zero double-counting across all global rollups
  const sumTotals = (arr) => arr.reduce((acc, x) => acc + x.total, 0);
  assert.equal(resRoot.kpi.totalTokens, expectedGrandTotal);
  assert.equal(sumTotals(resRoot.models), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.pools), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.scenarios), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.projects), expectedGrandTotal);
  assert.equal(sumTotals(resRoot.heatmap), expectedGrandTotal);
});

test("TK-6: /btw foreign cascadeId calls dedup against live parents, recover orphan calls once, and avoid tainting subagentType", (t) => {
  const { geminiRoot } = makeTempGeminiEnv(t);
  const repoUri = "file:///workspace/orphan-dedup-repo";

  // Live parent with 1 keyed reqId (2,200) and 1 reqId-less call (1,100)
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "live-parent-001",
    title: "存活父会话",
    workspaceUris: repoUri,
    calls: [
      { reqId: "live-parent-req-1", inTok: 1000, cacheRead: 1000, outTok: 200 },
      { reqId: "", inTok: 500, cacheRead: 500, outTok: 100 },
    ],
  });

  // /btw A: contains live-parent clones (with taint subagentType) + orphan call (1,000) + own call (550)
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-a-live-orphan",
    trajectoryType: 22,
    forkParentId: "live-parent-001",
    sideQuestionPrompt: "支线 A：含父库克隆与孤儿调用",
    workspaceUris: repoUri,
    calls: [
      {
        cascadeId: "live-parent-001",
        reqId: "live-parent-req-1",
        subagentType: "parent-taint-role",
        inTok: 1000,
        cacheRead: 1000,
        outTok: 200,
      },
      {
        cascadeId: "live-parent-001",
        reqId: "",
        subagentType: "parent-taint-noreq",
        inTok: 500,
        cacheRead: 500,
        outTok: 100,
      },
      {
        cascadeId: "deleted-parent-999",
        reqId: "orphan-req-1",
        subagentType: "orphan-taint-role",
        inTok: 400,
        cacheRead: 500,
        outTok: 100,
      },
      {
        reqId: "btw-a-self-req-1",
        inTok: 300,
        cacheRead: 200,
        outTok: 50,
      },
    ],
  });

  // /btw B: sibling carrying the SAME orphan reqId (must only be counted ONCE globally)
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-b-sibling-orphan",
    trajectoryType: 22,
    forkParentId: "live-parent-001",
    sideQuestionPrompt: "支线 B：重复携带同一孤儿调用",
    workspaceUris: repoUri,
    calls: [
      {
        cascadeId: "deleted-parent-999",
        reqId: "orphan-req-1",
        subagentType: "orphan-taint-role",
        inTok: 400,
        cacheRead: 500,
        outTok: 100,
      },
    ],
  });

  // /btw C: pure clone of live parent calls only -> 0 effective calls, must be pruned
  writeConversationFixture(geminiRoot, "antigravity", {
    id: "btw-c-pure-clone",
    trajectoryType: 22,
    forkParentId: "live-parent-001",
    sideQuestionPrompt: "支线 C：纯克隆空支线",
    workspaceUris: repoUri,
    calls: [
      {
        cascadeId: "live-parent-001",
        reqId: "live-parent-req-1",
        subagentType: "parent-taint-role",
        inTok: 1000,
        cacheRead: 1000,
        outTok: 200,
      },
    ],
  });

  const expectedGrandTotal = 2200 + 1100 + 1000 + 550; // 4,850
  const res = computeAnalytics({
    scope: "all",
    range: "all",
    currentConversationId: "live-parent-001",
    geminiRoot,
    force: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.kpi.calls, 4, "2 live parent + 1 recovered orphan + 1 own /btw call");
  assert.equal(res.kpi.totalTokens, expectedGrandTotal);
  assert.equal(res.kpi.conversations, 1);
  assert.equal(res.kpi.subagentConversations, 0, "foreign subagentType must NOT turn /btw into subagent");
  assert.equal(res.currentConversation.total, 3300);
  assert.equal(res.currentConversation.totalWithSubagents, expectedGrandTotal);

  // Pure clone branch must be pruned
  const pureClone = res.currentConversation.subagents.find((s) => s.id === "btw-c-pure-clone");
  assert.equal(pureClone, undefined, "pure live-parent clone /btw must be pruned");

  // Orphan call recovered exactly once across sibling /btw branches, and neither branch is tainted
  const btwA = res.currentConversation.subagents.find((s) => s.id === "btw-a-live-orphan");
  const btwB = res.currentConversation.subagents.find((s) => s.id === "btw-b-sibling-orphan");
  assert.ok(btwA, "btw-a with own call must remain present");
  assert.equal((btwA.total || 0) + (btwB?.total || 0), 1000 + 550);
  assert.equal((btwA.calls || 0) + (btwB?.calls || 0), 2);
  for (const node of [btwA, btwB].filter(Boolean)) {
    assert.equal(Boolean(node.isSubagent), false);
    assert.equal(node.subagentType, "/btw", "foreign cascade call must not taint /btw subagentType");
  }
  assert.equal(
    res.scenarios.find((s) => s.scenario === "subagent"),
    undefined,
    "foreign cascade subagentType must not reclassify calls into subagent scenario"
  );
});


