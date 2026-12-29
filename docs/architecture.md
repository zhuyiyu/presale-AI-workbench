# 架构导读（Architecture Guide · 0.4.0）

本文面向准备提交 PR、编写适配器或接入 Agent 的贡献者，说明 0.4.0 真实运行架构、模块边界与三种交付形态的打包发布链路。所有目录与脚本均以当前仓库实际内容为准。

## 设计原则与总体形态

0.4.0 是一个**通用独立程序**：一套后端服务 + 一个业务 SQLite 库 + 一个进程内统一后台调度器 + 一个右侧助手入口，不依赖私有网关、Python 运行时或外部宿主源码目录挂载。

- **一套后端与 SQLite**：后端在 `apps/api`（TypeScript，Hono + `@hono/node-server`，`zod` 校验），数据库用 Node 22 内置 `node:sqlite`（`DatabaseSync`，WAL 模式），建表与核心表定义在 `apps/api/src/db/schema.sql`（21 张核心业务表）。生产构建经 `esbuild` 打成单文件 `apps/api/dist/server.mjs`（`--external:node:*`）并复制 `schema.sql` 到同目录。
- **Web 与共享层**：前端 `apps/web` 使用 React 19 + Vite 6 + TypeScript，状态通过 React Context 管理（`apps/web/src/store/useWorkbenchStore.tsx`），API 封装在 `apps/web/src/lib/api.ts`。前后端共享类型、Zod Schema、RBAC 权限和阶段模板在 `packages/shared`（使用 `zod`、`chrono-node`、`rrule`）。
- **依赖口径**：核心工作区**不是零 npm 依赖**（后端依赖 Hono/zod，前端依赖 React/Vite）。仓库中零第三方 npm 依赖的是独立单文件工具：`cli/wb.mjs`（及其本体 `skills/agent-workbench/scripts/wb.mjs`）、`plugins/mcp-bridge/wb-mcp.mjs` 与 `channels/agent-worker/worker.mjs`（仅 Node 22 内置模块）。
- **统一后台调度**：`apps/api/src/jobs/scheduler.ts` 的 `createBackgroundScheduler` 在 API 进程内维护 4 个分组定时器（带单组在飞去重与统一停止清理）：
  - `minute`（60 秒）：规则巡检 `patrol`（可用 `WB_DISABLE_PATROL=1` 停用）、会议提醒与每日一知 tick。
  - `news`（30 秒）：新闻队列 tick（采集入库与 AI 概述分离，见下文模块门控）。
  - `sync`（5 分钟）：思源同步检查（默认关闭返回 `default_disabled`，不执行）；开源 0.4.0 外部日历定时同步已冻结（调度器固定返回 `executed: false`、`skippedReason: "frozen_in_oss"`，不读取 `WB_SYNC_FILE` 触发自动同步，也不提供设置开关）；手动 `.ics` 导入走设置页 `POST /api/workspace/sync-ical`，不经调度器。
  - `snapshot`（6 小时，配置 `WB_BACKUP_DIR` 或 `WB_SNAPSHOT_DIR` 时启动立即执行一次）：`VACUUM INTO` 一致性快照并保留最新 28 份。
- **单一助手入口**：网页右侧 `apps/web/src/components/AssistantPanel.tsx` 统一承接对话、引用芯片与建议确认，后端路由在 `apps/api/src/routes/ai.ts`、`workspace-ai.ts` 与 `relay.ts`。模型调用经 Relay 桥（`apps/api/src/ai/relay-bridge.ts`）到外部 worker（`channels/agent-worker/worker.mjs`，协议见 [../channels/agent-worker/README.md](../channels/agent-worker/README.md)）或经本机 Agent 桥接到本地 CLI / OpenAI 兼容端点；只读工具循环在 `apps/api/src/ai/tool-loop.ts`，屏幕上下文按隐私规则组装在 `apps/api/src/ai/context-builder.ts`。

## 目录与职责

```text
presale-AI-workbench/
├── apps/
│   ├── api/                       # 后端服务 @workbench/api（构建为 dist/server.mjs + dist/schema.sql）
│   │   └── src/
│   │       ├── index.ts           # 进程入口：环境解析、空库引导门禁、调度器与 Relay 监听挂载、优雅退出
│   │       ├── app.ts             # Hono 应用组装：CSP/安全响应头、CSRF/Origin、认证中间件与路由挂载
│   │       ├── auth/              # 密码哈希、会话与 API 令牌、首次机主/部署者验证码引导（bootstrap.ts）
│   │       ├── actions/           # 动作引擎与写动作实现（engine.ts 注册表、乐观锁、dry-run 回滚、inbox 建议）
│   │       ├── db/                # SQLite 打开与 WAL、仓储查询、V2.5 -> 0.4 SQLite 迁移 migrate-v2-to-v3.ts
│   │       ├── ai/                # Relay 客户端桥、本机 Agent 桥、上下文组装、只读工具循环
│   │       ├── jobs/              # 统一调度器 scheduler.ts、新闻采集/缓存/草稿、每日一知解析、巡检
│   │       └── routes/            # workspace、agent（外部标准 API）、ai、relay、news、learning、widget、portability 等
│   ├── web/                       # 前端 @workbench/web（React 19 + Vite；views/ 与 components/）
│   └── desktop/                   # Tauri v2 桌面壳（src-tauri/src/main.rs、sidecar.rs；tauri.conf.json 与 tauri.standalone.conf.json）
├── packages/shared/               # 共享包 @workbench/shared（schema/、rbac/permissions.ts、catalog.ts、markdown.ts、ai-channel.ts）
├── cli/wb.mjs                     # CLI 兼容薄入口，直接 re-export 技能目录里的单源实现
├── skills/agent-workbench/        # 标准技能 agent-workbench（SKILL.md、scripts/wb.mjs、references/、plugins 由打包脚本注入）
├── plugins/                       # 可选扩展与适配（见下文插件边界及 plugins/README.md）
├── channels/agent-worker/         # 独立出站 Relay worker（worker.mjs + README.md；本目录无其它历史子目录）
├── app/                           # 历史遗留文件目录；0.4.0 运行服务不是它，镜像仅取 connectors.mjs 与 http-adapters.mjs
├── deploy/                        # compose.v3.example.yaml、github-workflows/build-desktop-exe.yml 同步模板、sync-gitee-release.py
├── scripts/                       # 校验与打包脚本（含 lib/skill-bundle.mjs 与 *.test.mjs）
├── Dockerfile                     # 根目录生产镜像定义（CI 与 Compose 统一使用此文件）
└── docs/                          # 初始化教程、架构、迁移与安全文档
```

## 关键运行边界

### 写动作、权限与写入护栏

- 所有写操作经统一动作引擎 `apps/api/src/actions/engine.ts` 执行：动作处理器内做 Zod 入参校验与 ACL 检查，写入在事务中执行；`dryRun: true` 在完整执行校验后通过内部中止异常回滚事务，因此预演结果与真实校验一致（但直写许可检查在 dry-run 下同样生效）。
- 建议箱（`inbox.propose`）额外经过 `apps/api/src/actions/suggestion-guard.ts` 与 `suggestion-normalizer.ts` 做字段规范化、枚举校验（如优先级 `高/中/低`）与重复过滤。
- 直写闸门在 `packages/shared/src/rbac/permissions.ts`：非会话直写要求动作 scope 允许 × 令牌 `allow_direct_write`（或账号直写偏好）× 管理端直写限制同时满足，否则抛 `403 direct_write_disabled`。非 `full` scope 令牌不能调用 `token.manage`（不能自助签发/吊销令牌）。
- 文档写入在 `apps/api/src/actions/documents.ts`（动作 `doc.save`），按 `(owner_id, project_id, task_id)` 维度在 `document_versions` 表递增版本；`baseVersion` 不匹配返回 `409 version_conflict` 并附带当前服务端文档供冲突对照。

### 按需模块与隐私门控

- **模块开关**：`news`、`learning`、`calendar`、`apps` 为模块标志；运行时 `resolveModuleEnabled` 在未开启/未加载完时默认拒绝（`packages/shared/src/rbac/permissions.ts`）。首次建机主 `normalizeModuleSwitches`（`apps/api/src/auth/bootstrap.ts`）把 `news` 和 `learning` 默认置为 `false`（非访客底层默认标志仍为 `true`，因此只有经首次引导建号才默认关）。
- **关闭时零模型调用**：前端 `apps/web/src/App.tsx` 隐藏入口并把越权视图重定向回 `today`；`/api/news`、`/api/learning` 返回 403。调度器新闻 tick 即使先做了快照/源采集入库，也会在 AI 概述前检查 `resolveModuleEnabled(actor, 'news')`，模块关闭直接以 `module_disabled` 返回、`summarized: 0`；学习 tick 同样在模型生成前检查模块开关。
- **新闻输入二选一**：`ingestNewsSources`（`apps/api/src/jobs/scheduler.ts`）先看 `NEWS_DIR`——非空则从该目录读取 JSON 快照入库；为空时才走 `collectBuiltinNews`（`apps/api/src/jobs/news-sources.ts` 与 `news-source-formats.ts` 内置解析 RSS/Atom/JSON/HTML 等）并把快照与图片写入可写缓存目录 `WB_NEWS_CACHE_DIR`（默认 `<DB 目录>/news-cache`）。AI 概述只在模块开启、北京时间 `10:00–16:59` 窗口、助手在线且未超每日配额（默认 100 篇）时执行。
- **单机外部任务隔离**：`WB_NEWS_DELIVERY=disabled` 或 `WB_STANDALONE_DESKTOP=1` 会触发 `isExternalJobsDisabled`，使新闻、每日一知、外部同步 tick 直接以 `external_disabled` 跳过。桌面单机版 `apps/desktop/src-tauri/src/sidecar.rs` 固定注入这两个隔离变量，因此外部拉取/学习生成只在云端/源码服务模式运行；本机对话走本机 Agent 桥（`apps/api/src/ai/local-agent-bridge.ts`，驱动定义在 `plugins/local-agent/drivers.mjs`）。
- **项目隐私隔离**：`projects.ai_scope_policy` 取 `'normal' | 'isolated'`。全局 AI 上下文、自动匹配、复盘、巡检与台账统计均过滤隔离项目（`repositories.ts` 的 `listVisibleProjects`/`listVisibleTasks` 在 `forGlobalAi: true` 时 SQL 层排除 `isolated`）；标准外部 Agent 路由 `/api/agent/*`（含 `/inbox`、`/doc`、`/export`）均排除隔离项目。导入旧数据时 `excludeFromGlobalAi` 等旧字段由 `apps/api/src/db/migrate-v2-to-v3.ts` 与 `workspace-portability.ts` 归一化为 `'isolated'`。

### 思源笔记同步（0.4.0 冻结下线）

思源双向同步在 0.4.0 作为功能冻结并暂时下线：0.4.0 最终界面不渲染思源开关或侧栏状态项，默认调度器对思源同步返回 `default_disabled` 跳过，`deploy/compose.v3.example.yaml` 不注入任何思源同步环境变量且 `scripts/runtime-manifest.mjs --check` 会拒绝带这类变量的 Compose 配置。`plugins/siyuan-sync/` 目录仅作存档保留（后续路线参考），外部笔记同步推荐由用户侧 Agent 调用标准只读接口定时拉取。

### 外部日历同步与手动导入（0.4.0 自动同步冻结）

开源 0.4.0 在 `tickSyncGroup` 中冻结外部日历定时同步：`runExternalCalendarSyncTick` 底层实现仅为后续版本恢复预留，本版调度器不调用它，固定返回 `{ executed: false, skippedReason: 'frozen_in_oss' }`；`deploy/compose.v3.example.yaml` 保留的 `/run/wb-sync` 只读挂载与 `WB_SYNC_FILE=/run/wb-sync/sync.json` 仅作兼容槽位，不会触发自动导入。用户手动导入 Outlook / 飞书 / 系统日历 `.ics` 时，在前端「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」调用 `POST /api/workspace/sync-ical`（`apps/api/src/routes/workspace.ts`，经 `createOwnerStateProjection(...).syncCalendarWithLegacy({ source: 'ical', icalText })`），将事件写为只读外部日程并自动去重；该路由要求账号具备 `event.create` 权限并通过直写凭据闸门（「允许直接修改数据」关闭时返回 `403 direct_write_disabled`）。

## 主要扩展点（适合外部 PR）

1. **工作流模板与阶段定义**：修改 `packages/shared/src/catalog.ts`（前后端共享）。不要破坏既有模板名与阶段枚举兼容性，并补充 `packages/shared/test/` 单测。
2. **本机 CLI Agent 驱动**：在 `plugins/local-agent/drivers.mjs` 的 `CLI_DRIVER_REGISTRY` 中维护驱动（提示词必须经 stdin 传递，绝不拼到命令行参数），并在 `apps/api/src/ai/local-agent-bridge.ts` 与安全策略联调。
3. **外部模型 Relay worker / 桥接**：按 `channels/agent-worker/README.md` 运行独立出站 worker（支持 OpenAI 兼容模型），不需要在核心进程内嵌模型 SDK。
4. **MCP 工具与宿主适配**：MCP 薄桥在 `plugins/mcp-bridge/wb-mcp.mjs`（工具集变更需同步版本与契约测试）；OpenCode / WorkBuddy 适配在 `plugins/opencode/`、`plugins/workbuddy/`。新插件保持默认关闭，不阻塞无配置启动。
5. **核心高风险区**：鉴权（`apps/api/src/auth/`）、动作引擎（`apps/api/src/actions/engine.ts`）、隐私隔离（`packages/shared/src/rbac/permissions.ts`）与发布流水线改动前请先开 Issue/Discussion 对齐设计并补测试。

## 三种交付形态与打包发布链路

`0.4.0` 的版本与运行文件由 `scripts/runtime-manifest.mjs` 统一管理，三种形态严格互不串包：

- **单机桌面版（`standalone`，安装版 + 便携 ZIP）**：Cargo feature `standalone-sidecar`（加 `--no-default-features`），配置 `apps/desktop/src-tauri/tauri.standalone.conf.json`，产物选择由 `scripts/desktop-output.mjs` 完成。打包进 `resources/` 的内容包括官方 `node.exe`（`v22.24.0`，工作流核对官方 SHA-256 后下载）、`server.mjs`、`schema.sql`、`web/`、`cli/wb.mjs`、`plugins/mcp-bridge/wb-mcp.mjs` 与 `skills/agent-workbench/`；不打包思源插件或宿主 `app/` 目录。便携 ZIP 入口为 `PersonalWorkbenchStandalone.exe` 配同级 `resources/` 与 `data/`；发版文件名 `workbench-standalone-win-x64-setup.exe` 与 `workbench-standalone-win-x64-portable.zip`。
- **Windows 轻客户端（`cloud-thin`）**：默认 Cargo feature `cloud-thin`，配置 `apps/desktop/src-tauri/tauri.conf.json`（与单机版不同的 `productName` 与 identifier）。`sidecar.rs` 被 `#[cfg(feature = "standalone-sidecar")]` 门控，故轻客户端不编译 sidecar、不携带任何本地后端/SQLite 资源。发版文件名 `workbench-cloud-win-x64-setup.exe`（NSIS）与 `workbench-cloud-win-x64-portable.exe`。
- **云服务（`cloud-service`）**：根目录 `Dockerfile` 基于 `node:22-slim`（可由 `WB_BASE_IMAGE` 覆盖），复制 `npm run build` 产出的 `apps/api/dist/server.mjs`、`apps/api/dist/schema.sql`、`apps/web/dist`，以及 `cli/wb.mjs`、`skills/agent-workbench`、`plugins/mcp-bridge/wb-mcp.mjs`、`channels/agent-worker/` 和烘入 `/app/legacy/` 的两个兼容适配文件；镜像内无 Python，内置新闻采集随 `server.mjs` 打包。`deploy/compose.v3.example.yaml` 不挂载 `/app`，只挂可写 `/data`、`/snapshots` 与可选只读 `/news`、`/run/wb-sync`（后者与 `WB_SYNC_FILE` 在开源 0.4.0 仅为兼容保留位，不触发外部日历自动同步，思源同步也已冻结）。
- **技能包**：`scripts/build-skill-zip.mjs` 调用 `scripts/lib/skill-bundle.mjs` 按固定 8 项白名单打包（顶层目录 `agent-workbench/`，附带 MCP 薄桥脚本与参考文档），固定 DOS 时间戳可复现构建；本地输出 `build/agent-workbench-skill-v3.zip`，CI 输出 `release-artifacts/agent-workbench-skill-v3.zip`。注意打包器拒绝覆盖已存在文件或写入已生成 `SHA256SUMS.txt` 的冻结目录。
- **CI 与发布入口**：`.github/workflows/ci.yml` 运行各工作区 typecheck/test/build、脚本测试、版本与清单检查、Compose 配置校验与镜像构建健康检查（并做密钥/私有路径静态检查）。推送 `v*` 标签触发 `.github/workflows/release.yml`：校验标签等于 `package.json` 版本（`0.4.0`）、跑 `node scripts/check-release-inputs.mjs --strict-release` 与 `node scripts/runtime-manifest.mjs --check`；调用可复用桌面工作流 `.github/workflows/build-desktop-exe.yml`（必须与模板 `deploy/github-workflows/build-desktop-exe.yml` 内容完全一致，由 `runtime-manifest.mjs` 强校验）产出上述 4 个桌面文件加 `agent-workbench-skill-v3.zip` 和 `SHA256SUMS.txt`；另用根 `Dockerfile` 构建 `linux/amd64,linux/arm64` 多架构镜像推送 `ghcr.io/<小写仓库名>:<tag>` 与 `:latest`，最后发布 GitHub Release 并经 `deploy/sync-gitee-release.py` 镜像资产到 Gitee。

本地提 PR 前建议至少运行：`npm run typecheck && npm run test && npm run test:scripts`、`node scripts/check-release-inputs.mjs --strict-release`、`node scripts/runtime-manifest.mjs --check` 与 `node --test --test-concurrency=1 scripts/wb040-release-packaging.test.mjs`。桌面端具体编译与调试命令见 [../apps/desktop/README.md](../apps/desktop/README.md)。
