# 架构导读（Architecture Guide）

本文面向准备提交 PR 或编写插件/Agent 驱动的贡献者，帮助快速定位核心模块与扩展边界。

## 设计原则

- **核心零外部 npm 依赖**：`app/` 和 `cli/` 仅依赖 Node.js 22.14+ 内置模块（HTTP、Crypto、`node:sqlite`）。
- **本地数据主权**：业务数据、版本历史与设置全部留在本地 SQLite 文件中；本体不存大模型 API Key。
- **人机协同安全默认**：外部 Agent 默认只能提交建议卡（`propose-only`），受信任直写需用户显式开启；所有写入共用同一套动作与乐观锁校验。

## 目录与职责

```text
presale-AI-workbench/
├── app/                     # 核心 HTTP 服务、SQLite 持久化、前端静态资源
│   ├── server.mjs           # 入口 createApp()、A1 分级鉴权、HTTP 路由、CSP 响应头
│   ├── actions.mjs          # 6 个统一写动作注册表与乐观锁执行器
│   ├── relay.mjs            # 右侧栏 Relay Protocol v1 服务端（/take、/reply、/catalog）
│   ├── stages.mjs           # 项目类型/阶段校验（消费 app/public/catalog.js）
│   ├── learning.mjs         # 「每日一知」卡片生成调度与答题状态
│   ├── ai-settings.mjs      # 模型偏好、能力模式与设置持久化
│   ├── documents.mjs        # 项目/子任务 Markdown 版本化文档
│   ├── operations.mjs       # 变更日志回执与版本校验撤销
│   ├── backup.mjs           # 备份导出逻辑
│   ├── migrate.mjs          # JSON / CSV 历史数据预检与导入
│   ├── v22-services.mjs     # 规则提醒、下班结转、周月复盘等业务服务
│   ├── extra.mjs            # 综合 API 路由与扩展业务（当前 5300+ 行，见文末说明）
│   ├── connectors.mjs       # 外部连接器与上下文组装（当前 2000+ 行）
│   ├── http-adapters.mjs    # 外部 HTTP 适配层
│   ├── sync-service.mjs     # 同步状态服务
│   └── public/              # 零构建原生 HTML/CSS/JS 前端（catalog.js 在前后端复用）
├── cli/                     # 零依赖 CLI（wb.mjs / wb / wb.cmd）
├── skills/presale-ai-workbench/
│   ├── SKILL.md             # Agent Skill 入口
│   ├── references/          # 契约与工作流参考
│   └── scripts/wb.mjs       # 与 cli/wb.mjs 保持同 SHA-256 的副本
├── channels/
│   ├── PROTOCOL.md          # Relay Protocol v1 契约
│   ├── agent-bridge-example/# 纯 Node 22 通用桥接示例
│   └── hermes/              # 单一通道参考实现 + drivers.py 多 Agent 驱动抽象
├── plugins/                 # 默认关闭的可选插件（siyuan-sync、news-reader）
├── deploy/                  # Compose 示例、Gitee 镜像同步（Dockerfile 位于仓库根目录）
└── docs/                    # 教程、迁移、安全说明与本文
```

## 主要扩展点（最适合外部 PR）

1. **新增工作流模板**：编辑 `app/public/catalog.js`（同时服务前端看板和后端 `stages.mjs` 校验）。注意不要破坏已有模板名或阶段枚举的兼容性。
2. **新增 Agent 驱动**：在 `channels/hermes/drivers.py` 中继承 `BaseAgentDriver` 实现 `run_turn()`，并在 `DRIVERS` 字典注册；或者参考 `channels/agent-bridge-example/bridge.mjs` 对接 [channels/PROTOCOL.md](../channels/PROTOCOL.md)。
3. **新增可选插件**：在 `plugins/<your-plugin>/` 下独立组织代码与 `*.test.mjs`，默认关闭，通过环境变量或设置开关启用，不阻塞无配置启动核心服务。
4. **补充每日一知样例源**：更新 `channels/hermes/learning-sources.example.json`（仅公开、可验证、无版权风险的官方链接）。

## 统一写动作（`app/actions.mjs`）

网页结转、建议卡确认和 `wb action` 共用同一套 6 个动作：

- `task.create` — 创建任务
- `task.update` — 更新任务字段
- `task.postpone` — 顺延任务日期
- `task.to_waiting` — 转为等待跟进并设跟进日
- `note.create` — 新增随手记
- `project.update_progress` — 更新项目进展/阶段

改动这些动作的入参/出参结构时，需同步检查 `cli/wb.mjs`、`skills/presale-ai-workbench/references/cli-contract.md` 与对应单测。

## 打包与发布链路

0.4.0 统一由 `scripts/runtime-manifest.mjs --check` 校验三种交付形态的运行文件清单：

- **单机版（安装版 / 便携版）**：`apps/desktop/src-tauri/tauri.standalone.conf.json` 与 `.github/workflows/build-desktop-exe.yml`（`deploy/github-workflows/build-desktop-exe.yml` 同步副本）声明 `apps/api/dist/server.mjs`、`schema.sql`、`apps/web/dist`、嵌入 `node.exe`、技能包与 `cli/wb.mjs`，由可调用/手动触发的桌面工作流产出 NSIS 安装包和便携 ZIP。
- **云端轻客户端（cloud-thin）**：`Cargo.toml` 的 `cloud-thin` feature 与 `scripts/desktop-output.mjs` 产物选择一致，不捆绑本地 API/SQLite sidecar。
- **云服务（Docker / Compose）**：根目录 `Dockerfile` 自带 `apps/api/dist`、`apps/web/dist`、技能包、`/app/legacy` 与可选 `channels/agent-worker`，内置新闻采集随 `server.mjs` 打包、无 Python 强制依赖；`deploy/compose.v3.example.yaml` 默认仅需 `/data`、`/snapshots` 持久卷，`/news:ro` 与 `/run/wb-sync:ro` 仅作只读可选输入，不挂载宿主源码覆盖镜像。
- **发布入口**：`v*` 标签触发 `.github/workflows/release.yml`，校验标签与 `package.json`（0.4.0）及 `scripts/check-release-inputs.mjs --strict-release`、`scripts/runtime-manifest.mjs --check` 一致，调用桌面构建工作流与根目录 `Dockerfile` 多架构镜像构建并发布校验过的产物；`.github/workflows/ci.yml` 运行真实 typecheck/test/build、清单与 Compose 校验。

## 已知演进 debt

- `app/extra.mjs`（~5,380 行）和 `app/connectors.mjs`（~2,070 行）体量较大，历史原因集中在单文件内。为避免大改引入回归，PR 应做**最小范围修改**，除非维护者在 Issue/Discussion 中明确同意模块化拆分。
