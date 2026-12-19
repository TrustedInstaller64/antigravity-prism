# Antigravity Prism（双模协作透视与遥测套件）

[![Node](https://img.shields.io/badge/node-%3E%3D22.13%20(零第三方依赖)-339933.svg)](https://nodejs.org/)
[![Contract](https://img.shields.io/badge/接口协议-prism.v1-0b5ea8.svg)](docs/PLUGIN_INTERFACE_SPEC.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **语言**: **[English (README.md)](README.md)** · **简体中文**

**Antigravity Prism** 是一套面向 Google Antigravity 的开源、严格只读、零第三方依赖的可观测性双插件套件：像棱镜一样将 Orchestrator 双模协作光束清晰折射为**编排模型（天青靛蓝）**与**执行模型（琥珀暖金）**，在主聊天流原地呈现全层次分工徽章、交接方案卡片与每轮底部单模/双模 Token 尾注——**0 Prompt Token 消耗、不破坏 Prompt Cache、历史旧对话同样自动回溯标出**。

---

## 核心组件与同仓双插件架构

本套件基于统一版本化插件间接口协议 **[Prism Telemetry & Attribution Contract v1](docs/PLUGIN_INTERFACE_SPEC.md)** 构建，包含两个低耦合原生 Sidecar 插件与一套纯净 DOM 注入器：

1. **`prism-token-analytics`（遥测数据底座 · `127.0.0.1:18796`）**
   - 演进并增强自 `Chuanban Token Analytics v6.2.2`（独立命名防与上游同名静默冲突与覆盖），提供 26 周热力图、模型/配额池/场景/项目分布、多层子 Agent 森林、Session-Mesh Git Worktree / Fork 归集与 `/btw` 支线精准去重。
   - 在本地回环暴露标准 `/api/v1/*` 遥测与逐轮分账接口，供 `orchestrator-lens` 及未来所有扩展插件统一消费。
2. **`orchestrator-lens`（双模协作透视镜 · `127.0.0.1:18798`）**
   - 优先通过 `Prism v1` 协议发现并连接 `prism-token-analytics`（共享同一自定义费率与统计口径）；若用户未安装或关闭了 `prism-token-analytics`，自动无缝回退至自身内置的只读 `vendor/prism-core` 引擎，**绝不报错崩溃**。
   - 提供原生侧栏/分屏面板（实时分工时间轴、Plan 阅读器、独立开关控制）与独立纯净的前端聊天流渲染模块（`chat-injector/orchestrator-lens-dom.js`）：
     - **折叠态「已工作 Xm」按钮旁**：渲染双色接力胶囊（如 `编排 · Carbon High (21步) → 执行 · Neon XHigh (1步)`）与一键展开的 `⇄ 移交方案 / ↩ 回退报告` 抽屉。
     - **展开态内部**：在 `exit_plan_mode` / `enter_plan_mode` 切换点插入纤细通透的交接分界条与柔和左侧角色导引色线。
     - **可见回复正文顶部**：在双模或同轮模型切换时于每段正文顶部标注执笔身份（普通单模轮次顶部保持原生净空）。
     - **每轮最下方 Token 尾注**：单模与双模轮次均在底部清晰列示消耗（双模分开写 `编排 <模型> Xk · 执行 <模型> Yk`，本轮派生了子代理/Fork 时独立分列 `· 子代理 Zk`），悬停展开新增输入、缓存命中率、输出/思考 Token 与参考估价。
     - **面向未来的前端扩展总线**：暴露 `window.__AGY_PRISM_BUS__`（`prism.dom.v1`）与预留 `[data-prism-footer-slot="extra"]` 插槽，后续新增成本告警、Plan 导出或性能分析插件无需重写 DOM 监听即可直接挂载。

---

## 快速安装与卸载

### 环境要求
- **Node.js `>= 22.13`**（使用原生 `node:sqlite` 与 `node:test`，无需 `npm install`）。
- **Google Antigravity**（macOS / Linux / Windows）。
- *可选（用于主聊天流原地渲染徽章）*：已安装 [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) 的 `user/custom.js` 扩展入口；若未安装，两个插件的原生侧栏/分屏面板仍可 100% 独立使用。

### 一键安装
```bash
git clone https://github.com/TrustedInstaller64/antigravity-prism.git
cd antigravity-prism
node scripts/prism-ctl.mjs install --start-daemons
```
- 自动同步核心引擎并将 `prism-token-analytics` 与 `orchestrator-lens` 安装至 `~/.gemini/config/plugins/`。
- 通过起止锚点（`/* === ANTIGRAVITY-PRISM-DOM-HOOK:START/END === */`）幂等挂载纯净前端模块至 `~/.gemini/antigravity/theme-patch/user/custom.js`，**绝不破坏你原有的私有定制代码**（首次修改前自动留存 `.prism-bak` 备份）。
- 自动退役重复的旧版 `chuanban-token-analytics` 并幂等将 `~/.gemini/antigravity/theme-patch/user/config.json` 中的 `modules.tokenAnalytics` 置为 `false`（首次修改前自动备份为 `.prism-bak`），防止主题补丁更新时自动回装旧版捆绑插件；如确需双套共存，可追加 `--keep-legacy-token-analytics`。
- 在 Antigravity 的 **Customizations -> Plugins** 中启用 `prism-token-analytics` 与 `orchestrator-lens`（关闭 `orchestrator-lens` 后聊天流注入徽章会自动清理卸载）。

### 状态诊断与干净卸载
```bash
node scripts/prism-ctl.mjs status
node scripts/prism-ctl.mjs uninstall
```

---

## 插件间标准接口规范（`prism.v1`）

完整接口定义、数据结构与未来新插件接入示例请参阅 **[docs/PLUGIN_INTERFACE_SPEC.md](docs/PLUGIN_INTERFACE_SPEC.md)**：
- **Layer 1 · ESM 共享内核接口**：`packages/prism-core/index.mjs`
- **Layer 2 · 本地 Loopback HTTP REST 契约**：`:18796/api/v1/*`（Provider）与 `:18798/api/v1/*`（Consumer）
- **Layer 3 · 前端聊天流 DOM 总线**：`window.__AGY_PRISM_BUS__`

---

## 开源致谢与来源核对（MIT License）

本项目遵循 **MIT License** 开源（详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）。

`prism-token-analytics` 及 `packages/prism-core/sqlite_reader.mjs` 基于 **忒修斯的船板 (Anarcadia)** 开源项目 [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) 中的 **Chuanban Token Analytics v6.2.2**（MIT License）演进开发：

| 能力维度 | 上游原版 `v6.2.2`（Anarcadia） | Antigravity Prism 增强与原创部分 |
| :--- | :--- | :--- |
| SQLite / Protobuf 解析 | 只读 `node:sqlite`、零拷贝 varint 解码、`SLUG_LABELS`、离线参考费率 | 多层会话森林 `buildConversationForest`、Session-Mesh Worktree/Fork 归集（`readForkJobs`、`parseWorktreePath`）、`/btw` 支线 `forkStepIdx` 去重 |
| Orchestrator 双模归因 | 全局级 `planning` 场景分类 | 逐轮状态机 `turn_attribution.mjs`、折叠块与可见回复 1:1 对齐、流式按需读取 `transcript_full.jsonl` 完整 Plan/回退报告 |
| 插件间接口架构 | 独立统计面板 Sidecar | 版本化 `prism.v1` 三层契约（ESM / HTTP / DOM Bus）、Provider 自动发现与零崩溃回退、独立插件命名防同名冲突 |
| 主聊天流原地渲染 | — | 纯净 `orchestrator-lens-dom.js` 三层双模徽章、交接 Plan 抽屉、每轮单模/双模+子代理尾注、幂等 `install-dom-hook.mjs` |

---

## 开发自检与合规校验
```bash
node scripts/sync-core.mjs --check
node --test tests/*.test.mjs
node scripts/privacy-audit.mjs
```
