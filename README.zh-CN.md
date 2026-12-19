# Antigravity Prism（双模协作归因与遥测套件）

[![Node](https://img.shields.io/badge/node-%3E%3D22.13%20(%E9%9B%B6%E7%AC%AC%E4%B8%89%E6%96%B9%E4%BE%9D%E8%B5%96)-339933.svg)](https://nodejs.org/)
[![Contract](https://img.shields.io/badge/%E6%8E%A5%E5%8F%A3%E5%8D%8F%E8%AE%AE-prism.v1-0b5ea8.svg)](docs/PLUGIN_INTERFACE_SPEC.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **语言**: **[English (README.md)](README.md)** · **简体中文**

**Antigravity Prism** 是一套面向 Google Antigravity 的开源、只读且零第三方依赖的可观测性套件。该套件在本地离线解析对话 SQLite 数据库与转录日志，区分 Orchestrator 双模协作流程中的**编排模型（Planner）**与**执行模型（Executor）**职责，并在原生 Sidecar 面板与主聊天流中同步展示阶段分工与 Token 计量明细。通常，所有统计与归因计算均在本地文件读取层内完成，因此该套件不消耗任何 Prompt Token，也不会触发 Prompt Cache 失效。

---

## 核心组件与架构设计

本套件基于版本化的 **[Prism 遥测与归因接口规范 v1](docs/PLUGIN_INTERFACE_SPEC.md)**（`prism.v1` 与 `prism.dom.v1`）构建。整个系统包含两个解耦的原生 Sidecar 插件，以及一个独立的前端 DOM 渲染模块：

1. **`prism-token-analytics`（遥测数据提供方 · `127.0.0.1:18796`）**
   - 该插件基于 `Chuanban Token Analytics v6.2.2` 演进，并采用独立的插件标识符 `prism-token-analytics`，以避免与上游旧版安装目录产生同名冲突。
   - 后端引擎以只读方式扫描本地会话库，生成 26 周活跃热力图、模型/配额池/场景/项目多维统计表、多层子代理会话森林（`buildConversationForest`）、Session-Mesh Git Worktree/Fork 归属映射（`readForkJobs`、`parseWorktreePath`）以及 `/btw` 支线提问去重结果（`forkStepIdx`）。
   - 服务端在本地回环端口暴露 `/api/v1/*` 接口，为 `orchestrator-lens` 及下游扩展插件提供全局统计数据、宿主自定义费率同步与逐轮双模归因记录。

2. **`orchestrator-lens`（双模归因消费方 · `127.0.0.1:18798`）**
   - 该插件在运行期间优先查询本地 `prism-token-analytics` 服务，从而在多插件之间共享同一套费率规则与计量结果；如果 `prism-token-analytics` 被禁用或未安装，后端会自动回退至内置的只读 `vendor/prism-core` 引擎并继续提供归因数据。
   - 该插件提供原生 Sidecar 侧栏与分屏面板，在界面中展示多视图活跃会话切换栏、编排/执行/子代理汇总指标、逐轮交接时间轴以及显示控制开关；相关开关状态被持久化保存在 `~/.gemini/antigravity/plugin_data/orchestrator-lens/settings.json` 中。

3. **主聊天流 DOM 渲染器**（`chat-injector/orchestrator-lens-dom.js`）
   - **多视图容器级会话隔离**：渲染器依据 `[data-cascade-id]` 属性分别识别并隔离 `[data-testid="conversation-view"]`、`[data-testid="side-question-tab-conversation"]` 与 `[data-testid="subagent-tab-conversation"]` 三类会话视图；如果单个 `[data-testid="conversation-view"]` 未携带 `data-cascade-id` 且当前页面不存在支线容器，渲染器会从 `/c/<cid>` 路径解析单会话 ID，并自动忽略包含 `+` 的多窗格复合路径。
   - **原地差量对账机制**：所有被注入的界面节点均携带确定性的 `data-ag-prism-key` 与 `data-ag-prism-sig` 属性；渲染器在刷新时仅对签名发生变化的节点执行原地更新，并按视图边界回收失效节点，以保持滚动与折叠交互期间的渲染稳定性。
   - **折叠态工作块摘要**：渲染器在 `[data-testid="worked-for-collapsible"]` 按钮旁挂载双色接力胶囊（按序展示“编排 · 模型 (步数) → 执行 · 模型 (步数)”）或紧凑单模胶囊（展示“模型 (步数)”），兼容包含 `[data-testid="step-plan-chip"]` 的横向标题栏布局，并提供可展开的 `exit_plan_mode` 移交方案抽屉与 `enter_plan_mode` 回退报告抽屉。
   - **展开态逐行标记与交接分界**：当工作块展开时，渲染器依据原生 `data-step-index` 属性为内部非系统操作行添加左侧角色或单模导引色轨（`ag-prism-step-guide-plan`、`ag-prism-step-guide-exec`、`ag-prism-step-guide-relay`、`ag-prism-step-guide-neutral`）与行首微章；对于二级 `[data-testid="tool-group-collapsible"]` 折叠组，渲染器在展开态下读取内部步骤、在收起态下结合 `focusSpans` 与相邻步骤区间生成阶段胶囊（`ag-prism-subgrp-pill`）；同时，块内的每一个交接边界都会被插入交接分界条（`ag-prism-handoff-divider`）及对应的内联报告抽屉。
   - **外部可见正文标签与逐轮 Token 尾注**：在双模协作、同轮模型切换以及单模执行轮次中，渲染器依据 `data-step-index` 与文本指纹在外部 `[data-testid="planner-response-text"]` 及 `[data-markdown-root]` 正文上方挂载对应的角色或模型胶囊（单模轮次的过程标签可通过 `singleModeBadgesEnabled` 开关单独控制）；在每一轮回复底部，渲染器追加 `ag-prism-turn-footer` 尾注，列出单模或双模（编排与执行分列）Token 总量以及独立的子代理与 Fork 消耗，并在指针悬停时展示新增输入、缓存命中率、输出与思考 Token 以及离线参考估价。
   - **前端扩展总线**：渲染器在全局对象上注册 `window.__AGY_PRISM_BUS__`（`prism.dom.v1`）并预留 `[data-prism-footer-slot="extra"]` 挂载槽位，使外部插件无需重复注册 DOM 观察器即可接入轮次渲染事件。

---

## 安装与生命周期管理

### 运行环境要求

- **Node.js `>= 22.13`**：运行环境直接调用 Node.js 内置的 `node:sqlite` 与 `node:test` 模块，无需执行 `npm install` 安装第三方依赖包。
- **Google Antigravity**：套件支持 macOS、Linux 与 Windows 平台下的 Stable、Insiders 及 CLI 数据容器。
- **可选主聊天流扩展入口**：如果用户需要在主聊天流中启用原地角色徽章与轮次尾注，宿主环境需提供 `theme-patch/user/custom.js` 加载入口（例如 [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)）；如果宿主未安装该入口，两个插件的原生 Sidecar 面板仍可独立运行。

### 安装步骤

```bash
git clone https://github.com/TrustedInstaller64/antigravity-prism.git
cd antigravity-prism
node scripts/prism-ctl.mjs install --start-daemons
```

当用户运行 `install` 命令时，`scripts/prism-ctl.mjs` 会按顺序执行以下操作：
- 安装脚本将 `packages/prism-core/*` 同步至两个插件各自的 `vendor/prism-core/` 目录，并将自包含的插件目录复制到 `~/.gemini/config/plugins/` 下。
- 安装脚本使用起止定界注释（`/* === ANTIGRAVITY-PRISM-DOM-HOOK:START === */` 与 `/* === ANTIGRAVITY-PRISM-DOM-HOOK:END === */`）以幂等方式将前端渲染代码写入 `theme-patch/user/custom.js`；首次写入前，原文件会被备份为 `.prism-bak`，定界注释以外的用户自定义逻辑不会被修改。
- 安装脚本默认移除插件目录中重复的旧版 `chuanban-token-analytics`（如果该路径是符号链接，脚本仅解除符号链接本身，不会删除链接指向的目标文件），并在将 `theme-patch/user/config.json` 备份为 `.prism-bak` 后把 `modules.tokenAnalytics` 设为 `false`，以防止主题补丁在更新时重新部署旧版捆绑插件；如果用户需要保留双套插件共存，可在安装命令中传入 `--keep-legacy-token-analytics`。
- 安装脚本不会读取或修改 `~/.gemini/config/config.json`；安装完成后，用户可在 Antigravity 的 **Customizations -> Plugins** 页面中启用 `prism-token-analytics` 与 `orchestrator-lens`。

### 命令行参考（`scripts/prism-ctl.mjs`）

| 子命令 | 行为说明 |
| :--- | :--- |
| `install` | 该子命令同步 `prism-core` 模块并安装两个插件，默认写入 DOM 钩子并清理旧版 `chuanban-token-analytics`，同时支持按参数启动后台守护进程。 |
| `uninstall` | 该子命令通过 `POST /api/yield` 停止运行中的后台守护进程，从 `custom.js` 移除 Prism 定界代码块，并从 `--plugins-dir` 删除两个插件目录。 |
| `status` / `doctor` | 该子命令输出当前 Node.js 版本、插件安装状态、DOM 钩子状态、旧版插件冲突检测结果以及 `:18796` 与 `:18798` 端口的实时服务能力。 |
| `start-daemons` | 如果目标回环端口尚未就绪，该子命令会以后台分离的 `--daemon` 模式启动已安装的插件服务。 |
| `stop-daemons` | 该子命令向 `:18796` 与 `:18798` 发送 `POST /api/yield` 请求，以停止后台守护进程。 |

命令行支持以下可选参数：
- `--no-dom-hook`：该参数指示 `install` 跳过对 `custom.js` 的写入操作。
- `--start-daemons`：该参数指示 `install` 在完成文件部署后立即启动后台守护进程。
- `--keep-legacy-token-analytics`：该参数指示 `install` 保留已有的 `chuanban-token-analytics` 目录，并保持 `theme-patch/user/config.json` 中的 `modules.tokenAnalytics` 配置不变。
- `--plugins-dir <dir>`：该参数用于覆盖默认的插件安装目标目录（默认值为 `~/.gemini/config/plugins`）。
- `--custom-js <path>`：该参数用于显式指定 DOM 钩子写入的 `custom.js` 文件路径。
- `--theme-config <path>`：该参数用于显式指定 `theme-patch/user/config.json` 配置文件路径。

---

## 插件间接口规范（`prism.v1`）

完整的数据模式定义、HTTP 路由契约、本地来源白名单校验规则与前端总线签名均记录在 **[docs/PLUGIN_INTERFACE_SPEC.md](docs/PLUGIN_INTERFACE_SPEC.md)** 中：
- **Layer 1 · ESM 共享内核**：`packages/prism-core/index.mjs` 导出 4 个常量以及 21 个函数与字典。
- **Layer 2 · 本地回环 HTTP 契约**：`127.0.0.1:18796`（提供方）与 `127.0.0.1:18798`（消费桥接方）提供 REST 接口，并通过 `isTrustedLocalOrigin` 校验请求来源。
- **Layer 3 · 前端 DOM 扩展总线**：`window.__AGY_PRISM_BUS__` 提供 `prism.dom.v1` 订阅与尾注组件注册能力。

---

## 上游致谢与开源许可（MIT License）

本项目采用 **MIT License** 授权发布（详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）。

`prism-token-analytics` 与 `packages/prism-core/sqlite_reader.mjs` 基于 **忒修斯的船板 (Anarcadia)** 在 [`Anarcadia/chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) 仓库中发布的 **Chuanban Token Analytics v6.2.2**（MIT License）衍生开发。

| 组件范围 | 上游基准版本 `v6.2.2`（Anarcadia） | Antigravity Prism 扩展与新增实现 |
| :--- | :--- | :--- |
| SQLite 与 Protobuf 读取器 | 只读 `node:sqlite` 连接、零拷贝 varint 解码器、`SLUG_LABELS` 字典、离线参考费率表 | 多层会话森林 `buildConversationForest`、Session-Mesh Worktree/Fork 归属解析（`readForkJobs`、`parseWorktreePath`）、`/btw` 支线 `forkStepIdx` 去重 |
| Orchestrator 双模归因 | 会话级 `planning` 场景分类 | 逐轮状态机 `turn_attribution.mjs`、DOM 结构对齐字段（`workBlocks`、`visibleResponses`、`stepSpans`、`stepMeta`、`focusSpans`）以及 `transcript_full.jsonl` 按需流式提取 |
| 插件间接口契约 | 独立运行的 Sidecar 统计面板 | 版本化 `prism.v1` 三层架构（ESM / HTTP / DOM Bus）、提供方自动发现与内置引擎回退、独立 `prism-token-analytics` 插件命名空间 |
| 主聊天流 DOM 视图 | — | 多视图容器级隔离渲染器 `orchestrator-lens-dom.js`、三层步骤/子组/交接渲染、逐轮分列 Token 尾注以及幂等钩子安装脚本 `install-dom-hook.mjs` |

---

## 本地校验与测试命令

```bash
node scripts/sync-core.mjs --check
node --test tests/*.test.mjs
node scripts/privacy-audit.mjs
```
