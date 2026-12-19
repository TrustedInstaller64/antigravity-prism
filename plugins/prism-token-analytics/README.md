# Prism Token Analytics

Enhanced read-only SQLite Token Analytics UI Plugin and `Prism Telemetry & Attribution Contract v1` (`prism.v1`) provider for Google Antigravity.

> **Attribution**: Based on **Chuanban Token Analytics v6.2.2** from [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) by 忒修斯的船板 (Anarcadia) under the MIT License. See root `LICENSE` and `NOTICE`.

## What's Enhanced
- Independent plugin ID (`prism-token-analytics`) to coexist safely without colliding with upstream `chuanban-token-analytics`.
- Multi-level subagent forest (`buildConversationForest`), Session-Mesh Git Worktree / Fork attribution (`readForkJobs`, `parseWorktreePath`), and `/btw` side-question deduplication (`forkStepIdx`).
- Exposes local loopback `Prism v1` REST API on `127.0.0.1:18796` (`/api/v1/capabilities`, `/api/v1/analytics`, `/api/v1/conversations/:cid/turns`, `/api/v1/pricing`) for `orchestrator-lens` and future Antigravity plugins.
