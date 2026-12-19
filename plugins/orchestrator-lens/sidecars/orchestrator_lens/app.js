(function () {
  const providerPill = document.getElementById("provider-pill");
  const refreshBtn = document.getElementById("refresh-btn");
  const sessionSwitcher = document.getElementById("session-switcher");
  const summaryStrip = document.getElementById("summary-strip");
  const timelineRoot = document.getElementById("timeline-root");
  const contractMeta = document.getElementById("contract-meta");
  let pinnedCid = "";
  const sessionMetaCache = new Map(); // cid -> { isSideQuestion }

  const optProcessBadges = document.getElementById("opt-process-badges");
  const optSingleModeBadges = document.getElementById("opt-single-mode-badges");
  const optTurnFooter = document.getElementById("opt-turn-footer");
  const optHandoffExpand = document.getElementById("opt-handoff-expand");
  const optSubagentTokens = document.getElementById("opt-subagent-tokens");

  function fmtTok(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(Math.round(v));
  }

  function fmtCost(usd) {
    const v = Number(usd) || 0;
    if (v < 0.001) return "";
    return `$${v.toFixed(3)}`;
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function detectConversationId() {
    try {
      const sidecarCid = window.sidecar?.conversationId || "";
      if (sidecarCid) return String(sidecarCid).trim();
      const qs = new URLSearchParams(window.location.search);
      const fromQs = qs.get("conversationId") || qs.get("cid") || "";
      if (fromQs) return fromQs.trim();
      const cfgCid = window.__SIDECAR_CONFIG__?.conversationId || window.sidecarConfig?.conversationId || "";
      if (cfgCid) return String(cfgCid).trim();
    } catch {}
    return "";
  }

  function getApiFetch() {
    return window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  }

  async function apiGet(path) {
    const f = getApiFetch();
    const res = await f(path, { method: "GET", cache: "no-store" });
    if (!res.ok) {
      let errBody = null;
      try { errBody = await res.json(); } catch {}
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.body = errBody;
      throw err;
    }
    return res.json();
  }

  async function apiPost(path, body) {
    const f = getApiFetch();
    const res = await f(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function applySettingsToUi(s) {
    if (!s) return;
    optProcessBadges.checked = Boolean(s.processBadgesEnabled);
    if (optSingleModeBadges) {
      optSingleModeBadges.checked = s.singleModeBadgesEnabled !== false;
    }
    optTurnFooter.checked = Boolean(s.turnFooterEnabled);
    optHandoffExpand.checked = Boolean(s.handoffPlanExpandable);
    optSubagentTokens.checked = Boolean(s.showSubagentTokens);
  }

  async function saveCurrentSettings() {
    try {
      const res = await apiPost("/api/v1/settings", {
        processBadgesEnabled: optProcessBadges.checked,
        singleModeBadgesEnabled: optSingleModeBadges ? optSingleModeBadges.checked : true,
        turnFooterEnabled: optTurnFooter.checked,
        handoffPlanExpandable: optHandoffExpand.checked,
        showSubagentTokens: optSubagentTokens.checked,
      });
      if (res?.settings) applySettingsToUi(res.settings);
    } catch {}
  }

  function roleLabel(role) {
    if (role === "planner") return "编排模型";
    if (role === "planner_review") return "编排复审";
    if (role === "executor") return "执行模型";
    return "单模型";
  }

  function roleClass(role) {
    if (role === "planner" || role === "planner_review") return "plan";
    if (role === "executor") return "exec";
    return "neutral";
  }

  function renderSessionSwitcher(activeCtx, currentAttr) {
    if (!sessionSwitcher) return;
    if (currentAttr && currentAttr.conversationId) {
      sessionMetaCache.set(currentAttr.conversationId, {
        isSideQuestion: Boolean(currentAttr.isSideQuestion),
      });
    }
    const activeCids = Array.isArray(activeCtx?.activeCids) ? activeCtx.activeCids : [];
    const focusedCid = activeCtx?.focusedCid || "";
    const curCid = currentAttr?.conversationId || "";
    if (pinnedCid && activeCids.length > 0 && !activeCids.includes(pinnedCid)) {
      pinnedCid = "";
    }
    if (activeCids.length <= 1) {
      sessionSwitcher.classList.add("hidden");
      return;
    }

    const chips = [
      `<button type="button" class="lens-session-chip${!pinnedCid ? " active" : ""}" data-select-cid="">自动跟随</button>`,
      ...activeCids.map((cid, idx) => {
        const meta = sessionMetaCache.get(cid);
        const kindLabel = meta
          ? meta.isSideQuestion
            ? "支线 /btw"
            : "主会话"
          : idx === 0
            ? "会话 1"
            : `会话 ${idx + 1}`;
        const isSelected = pinnedCid === cid || (!pinnedCid && curCid === cid);
        const focusDot = focusedCid === cid ? " ●" : "";
        return `<button type="button" class="lens-session-chip${isSelected ? " active" : ""}" data-select-cid="${esc(cid)}" title="${esc(cid)}">${esc(kindLabel)} · <span class="mono">${esc(cid.slice(0, 8))}</span>${focusDot}</button>`;
      }),
    ];
    sessionSwitcher.innerHTML = chips.join("");
    sessionSwitcher.classList.remove("hidden");
    sessionSwitcher.querySelectorAll("[data-select-cid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        pinnedCid = btn.getAttribute("data-select-cid") || "";
        refreshAll(false);
      });
    });
  }

  function renderAttribution(payload) {
    const attr = payload?.attribution;
    const providerSrc = payload?.providerSource || "builtin-fallback";
    providerPill.className = `lens-pill ${providerSrc === "prism-token-analytics" ? "plan" : "neutral"}`;
    providerPill.textContent =
      providerSrc === "prism-token-analytics" ? "Prism Token 底座协同" : "内置独立引擎";
    const scopeTag = attr?.isSideQuestion ? "支线 /btw" : attr?.found ? "当前会话" : "ready";
    contractMeta.textContent = `${payload?.schemaVersion || "prism.v1"} · ${scopeTag} · ${attr?.dataSource || "ready"}`;
    renderSessionSwitcher(payload?.activeContext, attr);

    if (!attr || !attr.found || !Array.isArray(attr.turns) || attr.turns.length === 0) {
      summaryStrip.classList.add("hidden");
      timelineRoot.innerHTML = `<div class="lens-empty">打开任意包含对话记录的会话后，此处将实时展示“编排模型 ↔ 执行模型”分工时间轴与交接方案。</div>`;
      return;
    }

    const totals = attr.summary?.totals || {};
    const pills = [];
    if (totals.planner?.total > 0) {
      pills.push(`<span class="lens-pill plan">编排合计 ${fmtTok(totals.planner.total)}</span>`);
    }
    if (totals.executor?.total > 0) {
      pills.push(`<span class="lens-pill exec">执行合计 ${fmtTok(totals.executor.total)}</span>`);
    }
    if (totals.single?.total > 0) {
      pills.push(`<span class="lens-pill neutral">单模合计 ${fmtTok(totals.single.total)}</span>`);
    }
    if (totals.subagents?.total > 0) {
      pills.push(`<span class="lens-pill sub">子代理 / Fork ${fmtTok(totals.subagents.total)}</span>`);
    }
    summaryStrip.innerHTML = pills.join("");
    summaryStrip.classList.toggle("hidden", pills.length === 0);

    const turns = [...attr.turns].reverse().slice(0, 20);
    timelineRoot.innerHTML = turns
      .map((turn) => {
        const modeBadge =
          turn.mode === "dual"
            ? `<span class="lens-pill plan">双模协作</span>`
            : turn.mode === "switched"
              ? `<span class="lens-pill exec">模型切换</span>`
              : `<span class="lens-pill neutral">单模直跑</span>`;

        const phasesHtml = (turn.phases || [])
          .map((p) => {
            const cls = roleClass(p.role);
            const cost = fmtCost(p.tokens?.costUsd);
            return `
              <div class="lens-phase-row ${cls}">
                <span><strong>${esc(roleLabel(p.role))}</strong> · ${esc(p.primaryModelLabel)}（${p.stepCount} 步）</span>
                <span class="mono">${fmtTok(p.tokens?.total)}${cost ? ` · ${cost}` : ""}</span>
              </div>`;
          })
          .join("");

        const handoffsHtml = (turn.handoffs || [])
          .map((h) => {
            const dirText =
              h.direction === "plan_to_exec"
                ? `交接给执行模型${h.toModel ? ` · ${h.toModel}` : ""}`
                : `回退至编排模型复审${h.toModel ? ` · ${h.toModel}` : ""}`;
            return `
              <div class="lens-handoff-box">
                <button type="button" class="lens-handoff-btn" data-toggle-handoff="${esc(h.handoffId)}">
                  <span>⇄ ${esc(dirText)}：${esc(h.title)}</span>
                  <span class="mono">${h.charCount} 字 ▾</span>
                </button>
                <pre class="lens-handoff-body hidden" id="hb-${esc(h.handoffId)}">${esc(h.fullText || "(无正文)")}</pre>
              </div>`;
          })
          .join("");

        const ft = turn.footer || {};
        const footParts = [];
        if (ft.isDualMode) {
          if (ft.planner) footParts.push(`编排 ${esc(ft.planner.primaryModel)} ${fmtTok(ft.planner.tokens.total)}`);
          if (ft.executor) footParts.push(`执行 ${esc(ft.executor.primaryModel)} ${fmtTok(ft.executor.tokens.total)}`);
        } else if (ft.single) {
          footParts.push(`${esc(ft.single.primaryModel)} ${fmtTok(ft.single.tokens.total)}`);
        }
        if (ft.subagents && ft.subagents.tokens.total > 0) {
          footParts.push(`子代理(${ft.subagents.count}) ${fmtTok(ft.subagents.tokens.total)}`);
        }

        return `
          <article class="lens-turn-card">
            <div class="lens-turn-head">
              <div class="lens-turn-prompt" title="${esc(turn.userPromptPreview)}">#${turn.turnIndex + 1} ${esc(turn.userPromptPreview || "(本轮对话)")}</div>
              ${modeBadge}
            </div>
            <div class="lens-phase-track">${phasesHtml}${handoffsHtml}</div>
            <div class="lens-turn-foot mono">${footParts.join(" · ") || "暂无 Token 记录"}</div>
          </article>`;
      })
      .join("");

    timelineRoot.querySelectorAll("[data-toggle-handoff]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-toggle-handoff");
        const body = document.getElementById(`hb-${id}`);
        if (body) body.classList.toggle("hidden");
      });
    });
  }

  async function refreshAll(force = false) {
    try {
      const cap = await apiGet("/api/v1/capabilities");
      const setRes = await apiGet("/api/v1/settings");
      if (setRes?.settings) applySettingsToUi(setRes.settings);
      providerPill.className = `lens-pill ${cap?.providerOnline ? "plan" : "neutral"}`;
      providerPill.textContent = cap?.providerOnline ? "Prism Token 底座协同" : "内置独立引擎";

      const detectedCid = detectConversationId();
      const cid = pinnedCid || detectedCid;
      const fallbackSrc = cap?.providerOnline ? "prism-token-analytics" : "builtin-fallback";
      const qs = new URLSearchParams();
      if (cid) qs.set("conversationId", cid);
      if (force) qs.set("force", "1");
      const queryStr = qs.toString();
      try {
        const data = await apiGet(`/api/v1/attribution${queryStr ? `?${queryStr}` : ""}`);
        if (data && data.ok === false && data.error === "invalid_conversation_id") {
          renderAttribution({ schemaVersion: data.schemaVersion || cap?.schemaVersion || "prism.v1", providerSource: fallbackSrc, activeContext: data.activeContext || cap?.activeContext, attribution: null });
          return;
        }
        renderAttribution({ activeContext: cap?.activeContext, ...data });
      } catch (err) {
        if (err?.body?.error === "invalid_conversation_id") {
          renderAttribution({ schemaVersion: cap?.schemaVersion || "prism.v1", providerSource: fallbackSrc, activeContext: cap?.activeContext, attribution: null });
          return;
        }
        throw err;
      }
    } catch {
      timelineRoot.innerHTML = `<div class="lens-empty">等待 Orchestrator Lens 本地服务就绪…</div>`;
    }
  }

  [optProcessBadges, optSingleModeBadges, optTurnFooter, optHandoffExpand, optSubagentTokens]
    .filter(Boolean)
    .forEach((el) => {
      el.addEventListener("change", saveCurrentSettings);
    });
  refreshBtn.addEventListener("click", () => refreshAll(true));

  if (window.sidecar?.onContextChange) {
    try {
      window.sidecar.onContextChange(() => refreshAll(false));
    } catch {}
  }

  refreshAll(false);
  setInterval(() => refreshAll(false), 6000);
})();
