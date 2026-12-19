import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PRISM_CONTRACT_VERSION } from "../packages/prism-core/index.mjs";
import { createTelemetryHttpServer } from "../plugins/prism-token-analytics/sidecars/token_analytics/main.mjs";
import {
  createLensController,
  createLensHttpServer,
} from "../plugins/orchestrator-lens/sidecars/orchestrator_lens/main.mjs";

function reqJson(port, method, route, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          if (text) {
            try { parsed = JSON.parse(text); } catch { parsed = text; }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: parsed,
          });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function listenEphemeral(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("Prism v1 inter-plugin HTTP contract: provider discovery, zero-crash fallback, settings & yield handover", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-ipc-test-"));
  const geminiRoot = path.join(root, ".gemini");
  const dataDir = path.join(root, "lens-data");
  const cid = "conv-ipc-001";

  const logDir = path.join(geminiRoot, "antigravity", "brain", cid, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const lines = [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-18T12:00:00Z", content: "<USER_REQUEST>Build plugin</USER_REQUEST>" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T12:00:03Z", model: "gemini-4-carbon-high", tool_calls: [{ name: "exit_plan_mode", args: { plan: "Plan body" } }], content: "", input_tokens: 500, cache_read_tokens: 1500, output_tokens: 200 },
    { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: "2026-12-18T12:00:04Z", content: "Plan mode is off: this turn runs on the execution model." },
    { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T12:00:08Z", model: "gemini-4-neon-xhigh", content: "Done.", input_tokens: 300, cache_read_tokens: 1700, output_tokens: 100 },
  ];
  fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  let yielded = false;
  const providerServer = createTelemetryHttpServer({
    envOpts: { geminiRoot },
    mode: "daemon",
    allowYield: true,
    onYield: () => {
      yielded = true;
      providerServer.close();
    },
  });
  const providerPort = await listenEphemeral(providerServer);

  const lensController = createLensController({
    mode: "sidecar",
    dataDir,
    providerPort,
    geminiRoot,
  });
  const lensServer = createLensHttpServer(lensController, { allowYield: false });
  const lensPort = await listenEphemeral(lensServer);

  try {
    // 1. Capabilities handshake
    const pCap = await reqJson(providerPort, "GET", "/api/v1/capabilities");
    assert.equal(pCap.status, 200);
    assert.equal(pCap.body.schemaVersion, PRISM_CONTRACT_VERSION);
    assert.equal(pCap.body.role, "telemetry-provider");

    const lCap = await reqJson(lensPort, "GET", "/api/v1/capabilities");
    assert.equal(lCap.status, 200);
    assert.equal(lCap.body.schemaVersion, PRISM_CONTRACT_VERSION);
    assert.equal(lCap.body.providerOnline, true);

    // 2. Attribution fetched through live `prism-token-analytics` provider
    const viaProvider = await reqJson(lensPort, "GET", `/api/v1/attribution?conversationId=${cid}`);
    assert.equal(viaProvider.status, 200);
    assert.equal(viaProvider.body.providerSource, "prism-token-analytics");
    assert.equal(viaProvider.body.attribution.turns[0].isDualMode, true);
    assert.equal(viaProvider.body.attribution.turns[0].footer.planner.tokens.total, 2200);
    assert.equal(viaProvider.body.attribution.turns[0].footer.executor.tokens.total, 2100);

    // 3. Settings persistence round-trip (including singleModeBadgesEnabled)
    const initialSet = await reqJson(lensPort, "GET", "/api/v1/settings");
    assert.equal(initialSet.body.settings.singleModeBadgesEnabled, true);
    const upd = await reqJson(lensPort, "POST", "/api/v1/settings", {
      processBadgesEnabled: false,
      singleModeBadgesEnabled: false,
      turnFooterEnabled: true,
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.settings.processBadgesEnabled, false);
    assert.equal(upd.body.settings.singleModeBadgesEnabled, false);
    assert.equal(upd.body.settings.turnFooterEnabled, true);
    const getSet = await reqJson(lensPort, "GET", "/api/v1/settings");
    assert.equal(getSet.body.settings.processBadgesEnabled, false);
    assert.equal(getSet.body.settings.singleModeBadgesEnabled, false);

    // 4. Sidecar owner refuses yield (409), daemon accepts yield (200)
    const denyYield = await reqJson(lensPort, "POST", "/api/yield");
    assert.equal(denyYield.status, 409);

    const okYield = await reqJson(providerPort, "POST", "/api/yield");
    assert.equal(okYield.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(yielded, true);

    // 5. Provider is now offline -> Orchestrator Lens seamlessly falls back to builtin-fallback with identical numbers
    const viaFallback = await reqJson(lensPort, "GET", `/api/v1/attribution?conversationId=${cid}`);
    assert.equal(viaFallback.status, 200);
    assert.equal(viaFallback.body.providerSource, "builtin-fallback");
    assert.equal(viaFallback.body.attribution.turns[0].footer.planner.tokens.total, 2200);
    assert.equal(viaFallback.body.attribution.turns[0].footer.executor.tokens.total, 2100);

    // 6. Path traversal & single-dot rejection
    const badReq = await reqJson(lensPort, "GET", "/api/v1/attribution?conversationId=..%2Fsecret");
    assert.equal(badReq.status, 400);
    const dotReq = await reqJson(lensPort, "GET", "/api/v1/attribution?conversationId=.");
    assert.equal(dotReq.status, 400);

    // 6b. Multi-view active window context tracking & focused fallback for /global sidecar panel
    const sideCid = "conv-side-btw-002";
    const sideLogDir = path.join(geminiRoot, "antigravity", "brain", sideCid, ".system_generated", "logs");
    fs.mkdirSync(sideLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(sideLogDir, "transcript.jsonl"),
      [
        { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-18T12:05:00Z", content: "<USER_REQUEST>Side question</USER_REQUEST>" },
        { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T12:05:02Z", model: "gemini-4-carbon-high", content: "Side reply.", input_tokens: 100, cache_read_tokens: 400, output_tokens: 50 },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
      "utf8"
    );

    const ctxReport = await reqJson(
      lensPort,
      "GET",
      `/api/v1/attribution?conversationId=${sideCid}&focused=1&activeCids=${encodeURIComponent(`${cid},${sideCid}`)}`
    );
    assert.equal(ctxReport.status, 200);
    assert.deepEqual(ctxReport.body.activeContext.activeCids, [cid, sideCid]);
    assert.equal(ctxReport.body.activeContext.focusedCid, sideCid);

    const noParamDefault = await reqJson(lensPort, "GET", "/api/v1/attribution");
    assert.equal(noParamDefault.status, 200);
    assert.equal(noParamDefault.body.attribution.conversationId, sideCid);
    assert.equal(noParamDefault.body.attribution.turns[0].footer.overall.total, 550);

    // 7. Strict Origin whitelist & CSRF/PNA protection (F-04)
    const trustedHost = await reqJson(lensPort, "GET", "/api/v1/capabilities", null, {
      Origin: "vscode-file://vscode-app",
    });
    assert.equal(trustedHost.status, 200);
    assert.equal(trustedHost.headers["access-control-allow-origin"], "vscode-file://vscode-app");
    assert.equal(trustedHost.headers["access-control-allow-private-network"], "true");
    assert.match(String(trustedHost.headers.vary || ""), /Origin/i);

    const trustedLocal = await reqJson(lensPort, "GET", "/api/v1/settings", null, {
      Origin: "http://127.0.0.1:18798",
    });
    assert.equal(trustedLocal.status, 200);
    assert.equal(trustedLocal.headers["access-control-allow-origin"], "http://127.0.0.1:18798");

    for (const evilOrigin of ["https://evil.example", "null"]) {
      const evilGet = await reqJson(lensPort, "GET", "/api/v1/settings", null, { Origin: evilOrigin });
      assert.equal(evilGet.status, 403);
      assert.equal(evilGet.headers["access-control-allow-origin"], undefined);
      assert.equal(evilGet.headers["access-control-allow-private-network"], undefined);

      const evilOpt = await reqJson(lensPort, "OPTIONS", "/api/v1/settings", null, { Origin: evilOrigin });
      assert.equal(evilOpt.status, 403);
      assert.equal(evilOpt.headers["access-control-allow-origin"], undefined);

      const evilPost = await reqJson(lensPort, "POST", "/api/v1/settings", { turnFooterEnabled: false }, { Origin: evilOrigin });
      assert.equal(evilPost.status, 403);
      assert.equal(evilPost.headers["access-control-allow-origin"], undefined);

      const evilYield = await reqJson(lensPort, "POST", "/api/yield", null, { Origin: evilOrigin });
      assert.equal(evilYield.status, 403);
    }
  } finally {
    try { providerServer.close(); } catch {}
    try { lensServer.close(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Prism telemetry provider (18796) enforces strict Origin whitelist & blocks cross-site requests (F-04)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-provider-cors-"));
  const geminiRoot = path.join(root, ".gemini");
  const providerServer = createTelemetryHttpServer({
    envOpts: { geminiRoot },
    mode: "daemon",
    allowYield: true,
  });
  const providerPort = await listenEphemeral(providerServer);
  try {
    const allowed = await reqJson(providerPort, "GET", "/api/v1/capabilities", null, {
      Origin: "vscode-file://vscode-app",
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers["access-control-allow-origin"], "vscode-file://vscode-app");

    const blockedGet = await reqJson(providerPort, "GET", "/api/v1/analytics", null, {
      Origin: "https://evil.example",
    });
    assert.equal(blockedGet.status, 403);
    assert.equal(blockedGet.headers["access-control-allow-origin"], undefined);
    assert.equal(blockedGet.headers["access-control-allow-private-network"], undefined);

    const blockedYield = await reqJson(providerPort, "POST", "/api/yield", null, {
      Origin: "https://evil.example",
    });
    assert.equal(blockedYield.status, 403);
  } finally {
    try { providerServer.close(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
