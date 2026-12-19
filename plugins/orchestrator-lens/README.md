# Orchestrator Lens

Real-time dual-model attribution UI plugin for Google Antigravity Orchestrator (`Planner` vs `Executor`), implementing `Prism Telemetry & Attribution Contract v1`.

## Highlights
- **Zero-Token Native UI Attribution**: Reads local trajectory SQLite + `transcript.jsonl` / targeted `transcript_full.jsonl` without consuming prompt tokens or breaking prompt cache.
- **3-Layer Chat-Stream Visualization** (via idempotent DOM hook `chat-injector/orchestrator-lens-dom.js`):
  1. Relay summary pills on collapsed `Worked for ...` blocks (`Planner -> Executor` step breakdown + expandable Plan drawer).
  2. Handoff divider banners (`exit_plan_mode` / `enter_plan_mode`) with full Plan / review report viewer and soft role border accents when expanded.
  3. Author role tags above visible assistant responses (`planner-response-text`) + per-turn single/dual-model token footers with separate subagent accounting.
- **Zero-Crash Self-Contained Fallback**: Queries `prism-token-analytics` (`127.0.0.1:18796`) first and falls back transparently to its bundled `vendor/prism-core` engine if the provider plugin is disabled or absent.
