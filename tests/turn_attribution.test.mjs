import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  PRISM_CONTRACT_VERSION,
  computeConversationAttribution,
  formatShortModelLabel,
  isValidConversationId,
} from "../packages/prism-core/index.mjs";

// Minimal Protobuf wire helpers for deterministic SQLite trajectory fixtures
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
  return encBytesField(fieldNo, Buffer.concat(nums.map((n) => encVarint(n))));
}
function encKv(k, v) {
  return encBytesField(20, Buffer.concat([encBytesField(1, k), encBytesField(2, v)]));
}
function encStepMeta(unixSec) {
  return encBytesField(1, encVarintField(1, unixSec));
}
function encGenMetaRow({
  cascadeId,
  stepIndices,
  slug,
  label,
  inTok,
  cacheRead,
  outTok,
  thinkTok = 0,
  respTok = 0,
  parentCascadeId = "",
  subagentType = "",
}) {
  const usage = Buffer.concat([
    encVarintField(2, inTok),
    encVarintField(3, outTok),
    encVarintField(5, cacheRead),
    ...(thinkTok > 0 ? [encVarintField(9, thinkTok)] : []),
    ...(respTok > 0 ? [encVarintField(10, respTok)] : []),
  ]);
  const kvParts = [encKv("cascade_id", cascadeId)];
  if (parentCascadeId) kvParts.push(encKv("parent_cascade_id", parentCascadeId));
  if (subagentType) kvParts.push(encKv("subagent_type", subagentType));
  const chat = Buffer.concat([
    encBytesField(4, usage),
    encBytesField(19, slug),
    encBytesField(21, label),
    ...kvParts,
  ]);
  return Buffer.concat([
    encBytesField(1, chat),
    ...(stepIndices.length ? [encPackedVarintsField(2, stepIndices)] : []),
  ]);
}

function createTrajectoryDb(dbPath, { cid, trajectoryType = 0, parentId = "", forkParentId = "", forkStepIdx = -1, calls = [] }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_type INTEGER);
    CREATE TABLE parent_references (idx INTEGER, data BLOB);
    CREATE TABLE trajectory_metadata_blob (data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare("INSERT INTO trajectory_meta (trajectory_type) VALUES (?)").run(trajectoryType);
  if (parentId) {
    db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(encBytesField(5, parentId));
  }
  if (forkParentId) {
    const pf = Buffer.concat([encVarintField(2, Math.max(0, forkStepIdx)), encBytesField(6, forkParentId)]);
    db.prepare("INSERT INTO parent_references (idx, data) VALUES (?, ?)").run(1, pf);
  }
  const insStep = db.prepare("INSERT OR REPLACE INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, NULL)");
  const insGm = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  calls.forEach((c, i) => {
    const sIdx = c.stepIndex ?? i + 1;
    insStep.run(sIdx, c.stepType ?? 15, encStepMeta(c.tsSec ?? 1766000000 + i * 10));
    insGm.run(
      i + 1,
      encGenMetaRow({
        cascadeId: cid,
        stepIndices: [sIdx],
        slug: c.slug,
        label: c.label,
        inTok: c.inTok,
        cacheRead: c.cacheRead,
        outTok: c.outTok,
        thinkTok: c.thinkTok || 0,
        respTok: c.respTok || 0,
        parentCascadeId: parentId,
        subagentType: c.subagentType || "",
      })
    );
  });
  db.close();
}

test("isValidConversationId blocks path traversal and formatShortModelLabel normalizes slugs", () => {
  assert.equal(isValidConversationId("abc-123_def"), true);
  assert.equal(isValidConversationId("../etc/passwd"), false);
  assert.equal(isValidConversationId("foo/bar"), false);
  assert.equal(isValidConversationId("."), false);
  assert.equal(isValidConversationId(""), false);

  assert.equal(formatShortModelLabel("gemini-4-carbon-high"), "Carbon High");
  assert.equal(formatShortModelLabel("gemini-4-carbon-high", "Orchestrator (Carbon · High)"), "Carbon High");
  assert.equal(formatShortModelLabel("", "Gemini Carbon (High)"), "Carbon High");
  assert.equal(formatShortModelLabel("", "Gemini Neon (XHigh)"), "Neon XHigh");
  assert.equal(formatShortModelLabel("gemini-4-neon-xhigh"), "Neon XHigh");
  assert.equal(formatShortModelLabel("claude-sonnet-4-6"), "Claude Sonnet 4.6");
});

test("computeConversationAttribution: dual-model + plan review + truncated full Plan + subagent vs /btw exclusion", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-test-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const agDir = path.join(geminiRoot, "antigravity");
    const mainCid = "conv-main-dual-001";
    const subCid = "conv-sub-agent-001";
    const btwCid = "conv-btw-side-001";

    const logDir = path.join(agDir, "brain", mainCid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    const baseSec = 1766000000;
    const iso = (offsetSec) => new Date((baseSec + offsetSec) * 1000).toISOString();

    const fullPlanText = "# Detailed Execution Plan\nStep 1: Implement prism-core.\nStep 2: Run full verification suite.";
    const fullReviewReason = "Code reviewer flagged missing references/ copy in cmd_learn; requesting planner decision.";

    const compactLines = [
      // Turn 0: Single-model turn
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Explain SQLite WAL mode</USER_REQUEST>" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(5), model: "gemini-4-carbon-high", content: "WAL mode allows concurrent readers.", input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 300 },
      // Turn 1: Orchestrator dual-model turn with enter_plan_mode review round-trip
      { step_index: 10, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(100), content: "<USER_REQUEST>Refactor the telemetry module and run tests</USER_REQUEST>" },
      { step_index: 11, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(105), model: "gemini-4-carbon-high", tool_calls: [{ name: "read_file", args: {} }], content: "", input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 400 },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(115),
        model: "gemini-4-carbon-high",
        tool_calls: [{ name: "exit_plan_mode", args: { plan: "# Detailed... [truncated]" } }],
        truncated_fields: ["tool_calls[0].args.plan"],
        content: "",
        input_tokens: 1500,
        cache_read_tokens: 10000,
        output_tokens: 1200,
      },
      { step_index: 13, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(116), content: "Plan mode is off: this turn runs on the execution model." },
      { step_index: 14, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(125), model: "gemini-4-neon-xhigh", tool_calls: [{ name: "edit_file", args: {} }], content: "", input_tokens: 3000, cache_read_tokens: 12000, output_tokens: 600 },
      { step_index: 15, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(135), model: "gemini-4-neon-xhigh", content: "Initial implementation applied, dispatching reviewer.", input_tokens: 500, cache_read_tokens: 15000, output_tokens: 200 },
      {
        step_index: 16,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(150),
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "enter_plan_mode", args: { reason: "Code reviewer... [truncated]" } }],
        truncated_fields: ["tool_calls[0].args.reason"],
        content: "",
        input_tokens: 600,
        cache_read_tokens: 15500,
        output_tokens: 350,
      },
      { step_index: 17, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(151), content: "[plan review] Plan mode is on: this turn runs on the planning model." },
      { step_index: 18, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(160), model: "gemini-4-carbon-high", tool_calls: [{ name: "exit_plan_mode", args: { plan: "Revised plan: fix PAYLOAD_COPY_SKIP_DIRS." } }], content: "", input_tokens: 1800, cache_read_tokens: 16000, output_tokens: 900 },
      { step_index: 19, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(161), content: "Plan mode is off: this turn runs on the execution model." },
      { step_index: 20, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(175), model: "gemini-4-neon-xhigh", content: "All fixes verified and tests passed.", input_tokens: 400, cache_read_tokens: 18000, output_tokens: 500 },
    ];
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      compactLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8"
    );

    const fullLines = compactLines.map((l) => {
      if (l.step_index === 12) {
        return { ...l, truncated_fields: undefined, tool_calls: [{ name: "exit_plan_mode", args: { plan: fullPlanText } }] };
      }
      if (l.step_index === 16) {
        return { ...l, truncated_fields: undefined, tool_calls: [{ name: "enter_plan_mode", args: { reason: fullReviewReason } }] };
      }
      return l;
    });
    fs.writeFileSync(
      path.join(logDir, "transcript_full.jsonl"),
      fullLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8"
    );

    // Main SQLite DB with exact thinking token breakdown
    createTrajectoryDb(path.join(agDir, "conversations", `${mainCid}.db`), {
      cid: mainCid,
      calls: [
        { stepIndex: 2, tsSec: baseSec + 5, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 1000, cacheRead: 4000, outTok: 300, thinkTok: 100, respTok: 200 },
        { stepIndex: 11, tsSec: baseSec + 105, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 2000, cacheRead: 8000, outTok: 400, thinkTok: 250, respTok: 150 },
        { stepIndex: 12, tsSec: baseSec + 115, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 1500, cacheRead: 10000, outTok: 1200, thinkTok: 400, respTok: 800 },
        { stepIndex: 14, tsSec: baseSec + 125, slug: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", inTok: 3000, cacheRead: 12000, outTok: 600, thinkTok: 300, respTok: 300 },
        { stepIndex: 15, tsSec: baseSec + 135, slug: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", inTok: 500, cacheRead: 15000, outTok: 200, thinkTok: 50, respTok: 150 },
        { stepIndex: 16, tsSec: baseSec + 150, slug: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", inTok: 600, cacheRead: 15500, outTok: 350, thinkTok: 100, respTok: 250 },
        { stepIndex: 18, tsSec: baseSec + 160, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 1800, cacheRead: 16000, outTok: 900, thinkTok: 350, respTok: 550 },
        { stepIndex: 20, tsSec: baseSec + 175, slug: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", inTok: 400, cacheRead: 18000, outTok: 500, thinkTok: 150, respTok: 350 },
      ],
    });

    // Subagent DB during Turn 1 (should be counted in Turn 1 footer.subagents)
    createTrajectoryDb(path.join(agDir, "conversations", `${subCid}.db`), {
      cid: subCid,
      parentId: mainCid,
      calls: [
        { stepIndex: 1, tsSec: baseSec + 140, slug: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", inTok: 1200, cacheRead: 3800, outTok: 500, subagentType: "code-reviewer" },
      ],
    });

    // /btw side question DB branched from mainCid (trajectoryType=22, MUST be excluded from main's subagents)
    createTrajectoryDb(path.join(agDir, "conversations", `${btwCid}.db`), {
      cid: btwCid,
      trajectoryType: 22,
      forkParentId: mainCid,
      forkStepIdx: 12,
      calls: [
        { stepIndex: 13, tsSec: baseSec + 142, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 9000, cacheRead: 9000, outTok: 900 },
      ],
    });

    const attr = await computeConversationAttribution(mainCid, { geminiRoot, force: true });
    assert.equal(attr.schemaVersion, PRISM_CONTRACT_VERSION);
    assert.equal(attr.found, true);
    assert.equal(attr.dataSource, "sqlite+transcript");
    assert.equal(attr.turns.length, 2);

    // Turn 0: Single-model assertions
    const t0 = attr.turns[0];
    assert.equal(t0.mode, "single");
    assert.equal(t0.isDualMode, false);
    assert.equal(t0.footer.isDualMode, false);
    assert.equal(t0.footer.planner, null);
    assert.equal(t0.footer.executor, null);
    assert.equal(t0.footer.single.primaryModel, "Carbon High");
    assert.equal(t0.footer.single.tokens.total, 5300);
    assert.equal(t0.footer.single.tokens.thinkTok, 100);
    assert.equal(t0.footer.subagents, null);

    // Turn 1: Dual-model assertions
    const t1 = attr.turns[1];
    assert.equal(t1.mode, "dual");
    assert.equal(t1.isDualMode, true);
    assert.equal(t1.handoffs.length, 3);
    // Truncated full Plan and Review Reason extracted cleanly from transcript_full.jsonl
    assert.equal(t1.handoffs[0].direction, "plan_to_exec");
    assert.equal(t1.handoffs[0].fullText, fullPlanText);
    assert.equal(t1.handoffs[0].fromModel, "Carbon High");
    assert.equal(t1.handoffs[0].toModel, "Neon XHigh");
    assert.equal(t1.handoffs[0].nextPhaseStartStep, 14);

    assert.equal(t1.handoffs[1].direction, "exec_to_plan_review");
    assert.equal(t1.handoffs[1].fullText, fullReviewReason);
    assert.equal(t1.handoffs[1].fromModel, "Neon XHigh");
    assert.equal(t1.handoffs[1].toModel, "Carbon High");
    assert.equal(t1.handoffs[1].nextPhaseStartStep, 18);

    assert.equal(t1.handoffs[2].direction, "plan_to_exec");
    assert.match(t1.handoffs[2].fullText, /PAYLOAD_COPY_SKIP_DIRS/);
    assert.equal(t1.handoffs[2].nextPhaseStartStep, 20);

    // Deterministic stepSpans cover trailing tool-result steps between model steps
    assert.equal(t1.stepSpans.length, 4);
    assert.deepEqual(
      t1.stepSpans.map((sp) => [sp.role, sp.startStep, sp.endStep, sp.modelLabel]),
      [
        ["planner", 11, 13, "Carbon High"],
        ["executor", 14, 17, "Neon XHigh"],
        ["planner_review", 18, 19, "Carbon High"],
        ["executor", 20, 84, "Neon XHigh"],
      ]
    );
    assert.equal(t1.stepMeta.length, 7);
    assert.equal(t1.stepMeta[1].stepIndex, 12);
    assert.equal(t1.stepMeta[1].endStep, 13);
    assert.equal(t1.stepMeta[1].tokens.total, 12700);

    // 1:1 DOM alignment: 2 workBlocks (steps 11,12,14 and steps 16,18) & 2 visibleResponses (steps 15, 20)
    assert.equal(t1.workBlocks.length, 2);
    assert.equal(t1.workBlocks[0].isDualInBlock, true);
    assert.equal(t1.workBlocks[0].segments.length, 2);
    assert.equal(t1.workBlocks[0].segments[0].role, "planner");
    assert.equal(t1.workBlocks[0].segments[0].stepCount, 2);
    assert.equal(t1.workBlocks[0].segments[1].role, "executor");
    assert.equal(t1.workBlocks[0].segments[1].stepCount, 1);

    assert.equal(t1.workBlocks[1].segments.length, 2);
    assert.equal(t1.workBlocks[1].segments[0].role, "executor");
    assert.equal(t1.workBlocks[1].segments[1].role, "planner_review");

    assert.equal(t1.visibleResponses.length, 2);
    assert.equal(t1.visibleResponses[0].role, "executor");
    assert.equal(t1.visibleResponses[1].role, "executor");

    // Token split: Planner = step 11 (10400) + step 12 (12700) + step 18 (18700) = 41800
    assert.equal(t1.footer.planner.tokens.total, 41800);
    assert.equal(t1.footer.planner.tokens.thinkTok, 1000);
    // Executor = step 14 (15600) + step 15 (15700) + step 16 (16450) + step 20 (18900) = 66650
    assert.equal(t1.footer.executor.tokens.total, 66650);
    // Subagents = subCid (5500) ONLY; /btw btwCid (18900) strictly excluded!
    assert.equal(t1.footer.subagents.count, 1);
    assert.equal(t1.footer.subagents.tokens.total, 5500);
    assert.equal(t1.footer.overall.total, 41800 + 66650 + 5500);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: transcript-only fallback (no SQLite DB) and model-switched turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-fallback-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const cid = "conv-transcript-only-001";
    const logDir = path.join(geminiRoot, "antigravity", "brain", cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-18T10:00:00Z", content: "<USER_REQUEST>Switch model mid-turn</USER_REQUEST>" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:00:05Z", model: "gemini-4-carbon-high", tool_calls: [{ name: "read_file", args: {} }], content: "", input_tokens: 100, cache_read_tokens: 200, output_tokens: 50 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:00:10Z", model: "claude-sonnet-4-6", content: "Switched response.", input_tokens: 150, cache_read_tokens: 250, output_tokens: 100 },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const attr = await computeConversationAttribution(cid, { geminiRoot, force: true });
    assert.equal(attr.found, true);
    assert.equal(attr.dataSource, "transcript-only");
    assert.equal(attr.turns.length, 1);
    assert.equal(attr.turns[0].mode, "switched");
    assert.equal(attr.turns[0].footer.overall.total, 850);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: /btw direct attribution strips inherited steps up to forkStepIdx (F-03)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-btw-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const agDir = path.join(geminiRoot, "antigravity");
    const parentCid = "conv-parent-001";
    const btwCid = "conv-btw-direct-001";
    const baseSec = 1766010000;
    const iso = (s) => new Date((baseSec + s) * 1000).toISOString();

    const logDir = path.join(agDir, "brain", btwCid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      // Inherited parent steps (step_index <= 12): MUST all be stripped without synthesizing phantom turns
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Inherited parent prompt</USER_REQUEST>" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(5), model: "gemini-4-carbon-high", content: "Inherited parent answer.", input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 800 },
      { step_index: 12, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(15), model: "gemini-4-neon-xhigh", content: "Inherited step at fork boundary.", input_tokens: 4000, cache_read_tokens: 9000, output_tokens: 600 },
      // Actual /btw side-question turn (step_index > 12)
      { step_index: 13, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(50), content: "<USER_REQUEST>Side question only</USER_REQUEST>" },
      { step_index: 14, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(55), model: "gemini-4-carbon-high", content: "Side question answer.", input_tokens: 300, cache_read_tokens: 700, output_tokens: 100 },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    createTrajectoryDb(path.join(agDir, "conversations", `${btwCid}.db`), {
      cid: btwCid,
      trajectoryType: 22,
      forkParentId: parentCid,
      forkStepIdx: 12,
      calls: [
        { stepIndex: 14, tsSec: baseSec + 55, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 300, cacheRead: 700, outTok: 100, thinkTok: 40, respTok: 60 },
      ],
    });

    const attr = await computeConversationAttribution(btwCid, { geminiRoot, force: true });
    assert.equal(attr.found, true);
    assert.equal(attr.isSideQuestion, true);
    assert.equal(attr.forkParentId, parentCid);
    assert.equal(attr.turns.length, 1);
    assert.equal(attr.turns[0].userStepIndex, 13);
    assert.equal(attr.turns[0].userPromptPreview, "Side question only");
    assert.equal(attr.turns[0].footer.overall.total, 1100);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: Fork descendantConversationIds (F-06), visible-text handoff (F-08), and non-finite/negative clamping", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-hardening-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const agDir = path.join(geminiRoot, "antigravity");
    const mainCid = "conv-main-fork-001";
    const forkCid = "conv-fork-child-001";
    const descCid = "conv-fork-desc-001";
    const baseSec = 1766020000;
    const iso = (s) => new Date((baseSec + s) * 1000).toISOString();

    const logDir = path.join(agDir, "brain", mainCid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Run forked work with handoff</USER_REQUEST>" },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(5),
        model: "gemini-4-carbon-high",
        tool_calls: [{ name: "exit_plan_mode", args: { plan: "# Inline Plan\nExecute carefully." } }],
        content: "Here is the plan before handing off.",
        input_tokens: "Infinity",
        cache_read_tokens: 1000,
        output_tokens: -50,
      },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(6), content: "Plan mode is off: this turn runs on the execution model." },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(20), model: "gemini-4-neon-xhigh", content: "Executed cleanly.", input_tokens: 200, cache_read_tokens: 800, output_tokens: 100 },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    // Fork + descendant DBs registered via fork-jobs.json
    const fjPath = path.join(geminiRoot, "session-mesh", "state", "fork-jobs.json");
    fs.mkdirSync(path.dirname(fjPath), { recursive: true });
    fs.writeFileSync(
      fjPath,
      JSON.stringify({
        jobs: [
          {
            jobId: "mf-desc-01",
            parentConversationId: mainCid,
            forkConversationId: forkCid,
            descendantConversationIds: [descCid],
            title: "Forked Verification Job",
            createdAt: iso(10),
          },
        ],
      }),
      "utf8"
    );

    createTrajectoryDb(path.join(agDir, "conversations", `${forkCid}.db`), {
      cid: forkCid,
      calls: [
        { stepIndex: 1, tsSec: baseSec + 12, slug: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", inTok: 400, cacheRead: 600, outTok: 100 },
      ],
    });
    createTrajectoryDb(path.join(agDir, "conversations", `${descCid}.db`), {
      cid: descCid,
      calls: [
        { stepIndex: 1, tsSec: baseSec + 15, slug: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", inTok: 300, cacheRead: 500, outTok: 100 },
      ],
    });

    const attr = await computeConversationAttribution(mainCid, { geminiRoot, forkJobsPath: fjPath, force: true });
    assert.equal(attr.found, true);
    assert.equal(attr.turns.length, 1);
    const t0 = attr.turns[0];

    // F-08: visible response carrying exit_plan_mode retains its handoff object
    assert.equal(t0.visibleResponses.length, 2);
    assert.ok(t0.visibleResponses[0].handoff, "visible response with exit_plan_mode must expose handoff");
    assert.equal(t0.visibleResponses[0].handoff.direction, "plan_to_exec");
    assert.match(t0.visibleResponses[0].handoff.fullText, /Inline Plan/);

    // Non-finite ("Infinity") & negative (-50) token values safely clamped to 0 (no null/NaN/negative in JSON)
    assert.equal(t0.visibleResponses[0].tokens.inTok, 0);
    assert.equal(t0.visibleResponses[0].tokens.outTok, 0);
    assert.equal(t0.visibleResponses[0].tokens.cacheRead, 1000);
    assert.equal(t0.visibleResponses[0].tokens.total, 1000);
    const serialized = JSON.stringify(attr);
    assert.equal(serialized.includes("NaN"), false);

    // F-06: Both forkCid (1100) and descendant descCid (900) counted in turn subagents
    assert.ok(t0.footer.subagents);
    assert.equal(t0.footer.subagents.count, 2);
    assert.equal(t0.footer.subagents.tokens.total, 2000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: edit-and-resend (Revert) overwrites stale prompt and filters empty cancelled turns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-revert-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const agDir = path.join(geminiRoot, "antigravity");
    const cid = "conv-revert-cancel-001";
    const baseSec = 1766030000;
    const iso = (s) => new Date((baseSec + s) * 1000).toISOString();

    const logDir = path.join(agDir, "brain", cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      // Turn 0: initial attempt at step 100, then user reverted & edited prompt at same step 100
      { step_index: 100, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Old reverted prompt text</USER_REQUEST>" },
      { step_index: 101, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(1), content: "stale system note" },
      { step_index: 100, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(20), content: "<USER_REQUEST>Revised active prompt text</USER_REQUEST>" },
      { step_index: 102, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(25), model: "gemini-4-carbon-high", content: "Answered revised prompt.", input_tokens: 400, cache_read_tokens: 600, output_tokens: 150 },
      // Trailing cancelled empty USER_INPUT with zero model responses (never renders agent-response in DOM)
      { step_index: 105, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(60), content: "<USER_REQUEST>Cancelled before model ran</USER_REQUEST>" },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const attr = await computeConversationAttribution(cid, { geminiRoot, force: true });
    assert.equal(attr.found, true);
    assert.equal(attr.turns.length, 1);
    assert.equal(attr.turns[0].turnIndex, 0);
    assert.equal(attr.turns[0].userStepIndex, 100);
    assert.equal(attr.turns[0].userPromptPreview, "Revised active prompt text");
    assert.equal(attr.turns[0].footer.overall.total, 1150);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: focusSpans tracks update_focus across handoffs and splits on visible text", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-focus-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const cid = "conv-focus-spans-001";
    const logDir = path.join(geminiRoot, "antigravity", "brain", cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const baseSec = 1766040000;
    const iso = (s) => new Date((baseSec + s) * 1000).toISOString();
    const lines = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Run live AX verification</USER_REQUEST>" },
      { step_index: 2, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(1), content: "Plan mode is off: this turn runs on the execution model." },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(5),
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "update_focus", args: { focus: "探测窗口无障碍树结构" } }, { name: "run_command", args: {} }],
        content: "",
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 50,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(15),
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "enter_plan_mode", args: { reason: "Need planner review" } }],
        content: "",
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 50,
      },
      { step_index: 7, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(16), content: "[plan review] Plan mode is on: this turn runs on the planning model." },
      {
        step_index: 8,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(25),
        model: "gemini-4-carbon-high",
        tool_calls: [{ name: "exit_plan_mode", args: { plan: "Apply AX fix" } }],
        content: "",
        input_tokens: 150,
        cache_read_tokens: 300,
        output_tokens: 80,
      },
      { step_index: 10, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: iso(26), content: "Plan mode is off: this turn runs on the execution model." },
      { step_index: 11, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(35), model: "gemini-4-neon-xhigh", content: "AX verification passed.", input_tokens: 80, cache_read_tokens: 400, output_tokens: 40 },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(40),
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "update_focus", args: { focus: "汇总最终报告" } }, { name: "read_file", args: {} }],
        content: "",
        input_tokens: 60,
        cache_read_tokens: 300,
        output_tokens: 30,
      },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const attr = await computeConversationAttribution(cid, { geminiRoot, force: true });
    assert.equal(attr.turns.length, 1);
    const t0 = attr.turns[0];
    assert.equal(t0.focusSpans.length, 2);
    assert.equal(t0.focusSpans[0].focusTitle, "探测窗口无障碍树结构");
    assert.equal(t0.focusSpans[0].startStep, 3);
    assert.equal(t0.focusSpans[0].endStep, 10, "focusSpan before visible response must NOT cross visible step 11");
    assert.equal(t0.focusSpans[1].focusTitle, "汇总最终报告");
    assert.equal(t0.focusSpans[1].startStep, 12);
    assert.deepEqual(
      t0.focusSpans[0].roles.map((r) => [r.role, r.modelLabel]),
      [
        ["executor", "Neon XHigh"],
        ["planner_review", "Carbon High"],
      ]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeConversationAttribution: tool steps with companion progress text populate workBlocks/focusSpans and identical-prompt retry rolls back stale attempt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-attr-companion-retry-"));
  try {
    const geminiRoot = path.join(root, ".gemini");
    const cid = "conv-companion-retry-001";
    const logDir = path.join(geminiRoot, "antigravity", "brain", cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const baseSec = 1766050000;
    const iso = (s) => new Date((baseSec + s) * 1000).toISOString();
    const lines = [
      // First attempt at step 50 (later retried without editing prompt text -> must be rolled back)
      { step_index: 50, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(0), content: "<USER_REQUEST>Complete full task</USER_REQUEST>" },
      { step_index: 51, source: "MODEL", type: "PLANNER_RESPONSE", created_at: iso(4), model: "gemini-4-carbon-high", content: "Blocked by read-only mode.", input_tokens: 9000, cache_read_tokens: 9000, output_tokens: 500 },
      // User retries identical prompt at step 50 after granting full permissions
      { step_index: 50, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: iso(20), content: "<USER_REQUEST>Complete full task</USER_REQUEST>" },
      {
        step_index: 51,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(25),
        model: "gemini-4-carbon-high",
        tool_calls: [
          { name: "update_steps", args: {} },
          { name: "update_focus", args: { focus: "核查目录与写入文档" } },
          { name: "run_command", args: {} },
        ],
        content: "已确认写入权限，现开始核查目录状态。",
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 200,
      },
      {
        step_index: 55,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(35),
        model: "gemini-4-carbon-high",
        tool_calls: [
          { name: "update_steps", args: {} },
          { name: "run_command", args: {} },
        ],
        content: "本地 CI 校验已通过，现推送远端分支。",
        input_tokens: 1200,
        cache_read_tokens: 2400,
        output_tokens: 250,
      },
      {
        step_index: 58,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(45),
        model: "gemini-4-carbon-high",
        content: "全部文档写入与线上 Actions CI 验证均已完成。",
        input_tokens: 800,
        cache_read_tokens: 3000,
        output_tokens: 400,
      },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");

    const attr = await computeConversationAttribution(cid, { geminiRoot, force: true });
    assert.equal(attr.turns.length, 1);
    const t0 = attr.turns[0];
    assert.equal(t0.mode, "single");
    // Stale first attempt (18500 tokens) rolled back; only active retry steps (3200 + 3850 + 4200 = 11250) counted
    assert.equal(t0.footer.overall.total, 11250);
    assert.equal(t0.stepMeta.length, 3);
    // Tool steps carrying companion progress text still form a non-empty workBlock (steps 51 & 55)
    assert.equal(t0.workBlocks.length, 1);
    assert.equal(t0.workBlocks[0].stepCount, 2);
    assert.equal(t0.workBlocks[0].segments[0].role, "single");
    assert.equal(t0.workBlocks[0].segments[0].modelLabel, "Carbon High");
    // focusSpan recorded from step 51 even though step 51 also carried companion text, and bounded before pure-text step 58
    assert.equal(t0.focusSpans.length, 1);
    assert.equal(t0.focusSpans[0].focusTitle, "核查目录与写入文档");
    assert.equal(t0.focusSpans[0].startStep, 51);
    assert.equal(t0.focusSpans[0].endStep, 57);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
