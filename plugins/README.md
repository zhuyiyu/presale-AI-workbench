# 可选插件与适配器说明（0.4.0）

0.4.0 核心后端（`apps/api`）与 Web 前端（`apps/web`）已内置全部核心业务与新闻采集能力，运行核心服务**不需要 Python**。本目录（`plugins/`）存放可选接入适配、本地桥接组件、兼容采集工具与存档扩展；它们默认不自动启动、不阻塞核心服务运行。各子目录状态如下，请注意区分「0.4.0 正式功能」与「冻结存档」。

## 1. 思源笔记双向同步（`plugins/siyuan-sync/`）— 0.4.0 已冻结 / 暂未启用

- **状态声明**：思源笔记双向同步插件在 **0.4.0 版本中已冻结并暂时下线**，列为后续待开发路线项。在 0.4.0 中请把它视为**已下线存档**，不要作为在线同步功能使用。
- **三层均不启用**：
  - **界面不启用**：0.4.0 最终界面已移除设置页的思源同步开关与侧栏思源健康状态入口，用户无法在界面开启同步。
  - **默认调度不启用**：后端统一调度器（`apps/api/src/jobs/scheduler.ts`）默认跳过思源同步任务（`default_disabled`），正常部署无需也不应配置任何思源同步开关变量。
  - **云部署模板不启用**：`deploy/compose.v3.example.yaml` 不包含任何思源同步环境变量；`scripts/runtime-manifest.mjs --check` 会拒绝带思源环境变量透传的 Compose 配置，即使你在宿主 shell 里设置了同名变量也不会进入容器服务。
- **目录保留不删除**：仓库保留 `plugins/siyuan-sync/` 目录（`siyuan-timer.mjs`、`siyuan-fields.mjs`、`siyuan-av.mjs` 及对应测试）仅作历史存档与后续路线参考。请勿在生产实例上手动跑这些存档脚本来替代正式同步；容器内保留的 `/run/wb-sync/sync.json`（`WB_SYNC_FILE`）挂载也不代表思源同步在运行，开源 0.4.0 同样冻结了外部日历定时同步（见下节）。
- **需要同步外部笔记的推荐做法（你自己的 Agent + 标准只读接口 / Skill）**：如果你的目标是定期把项目、任务、日程或文档汇总进思源或其他外部笔记库，请用你自己的 Agent 定时拉取并在用户侧写笔记，而不是开启双向同步守护：
  - **标准只读 HTTP API**（挂载在 `/api/agent`，用 `Authorization: Bearer <令牌>` 调用）：`GET /api/agent/projects`、`GET /api/agent/tasks`、`GET /api/agent/events`、`GET /api/agent/inbox`、`GET /api/agent/doc?projectId=<项目ID>`、`GET /api/agent/export?format=json`。
  - **Skill / CLI 只读命令**：使用技能 `agent-workbench`（`skills/agent-workbench/`）或 `wb` CLI 的 `status`、`today`、`stale`、`projects`、`tasks`、`events`、`inbox`、`doc get`、`export --format json --out <文件>`。
  - **最小权限与隐私**：建议用仅含 `agent:read` scope 的只读令牌（`--direct-write` 保持 `false`）；标准 `/api/agent/*` 读取接口会自动排除 `ai_scope_policy = 'isolated'` 的隐私隔离项目。由你的 Agent 调度器（cron / 计划任务等）定时拉取后按你需要的 Markdown 格式写入你自己的笔记目录，工作台不做后台静默外发，密钥与节奏完全由你本地掌控。

## 2. 外部日历自动同步（0.4.0 已冻结）与手动 `.ics` 导入

- **自动同步冻结**：开源 0.4.0 调度器不再执行外部日历定时同步（`tickSyncGroup` 固定返回 `executed: false`、`skippedReason: "frozen_in_oss"`），设置页也不提供「服务端日历文件同步 / 外部日历定时同步」开关；Compose 保留的 `/run/wb-sync` 只读挂载与 `WB_SYNC_FILE` 仅作兼容槽位，不能借此启用自动导入。
- **手动导入**：在「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」粘贴从 Outlook / 飞书 / 系统日历导出的 `.ics` 文本并点「导入日历」，前端调用 `POST /api/workspace/sync-ical` 导入只读外部日程并自动去重（返回 `imported` / `deduped`）。需当前账号具备 `event.create` 权限且直写凭据有效（「允许直接修改数据」开启，否则 `403 direct_write_disabled`）；这是手动一次性导入，不提供订阅链接或后台定时同步。

## 3. 新闻阅读与 `plugins/news-reader/` 的关系（内置采集为主，Python 脚本仅可选快照源）

- **0.4.0 新闻在核心后端内置，由模块开关启用、不强依赖 Python**：新闻模块在「设置 → 显示新闻」开关控制（首次建机主默认关闭，未开启时隐藏侧栏、接口 403、后台不调模型）。内置跨平台采集器打包在 `server.mjs`（源码在 `apps/api/src/jobs/news-sources.ts` 与 `news-source-formats.ts`），支持 RSS / Atom / JSON 等格式，结果与图片写入可写缓存 `WB_NEWS_CACHE_DIR`。旧版新闻插件开关变量在 0.4.0 后端不再生效。正文划线摘录、批注与知识库 Markdown 草稿确认落盘见 [../docs/getting-started.md](../docs/getting-started.md)。
- **`plugins/news-reader/` 目录现状**：其中保留历史 Python 采集与测试脚本（`collect.py`、`collect_local.py` 等，需 Python 3 及 `lxml`、`Pillow`、`requests` 等第三方包；目录里的 `news.mjs` / `news-worker.mjs` 属旧辅助入口）。0.4.0 正常用户**不需要**安装 Python 或用它们，只有在「希望由宿主预先采集好公开订阅 JSON 快照，再通过只读 `/news` 挂载喂给服务」时才可选用 `collect_local.py`。
- **可选使用 `collect_local.py` 时的隐私与只读规则**（与 `deploy/compose.v3.example.yaml`、`.env.example` 注释一致）：
  - 先用宿主普通用户建好私有状态目录（权限 `0700`），设置 `WB_NEWS_STATE_DIR=./news-feed` 在**启动 Compose 前**手动刷新：`WB_NEWS_STATE_DIR=./news-feed python3 plugins/news-reader/collect_local.py --refresh`。默认是私有状态（`news-feed/` `0700`、`current.json`/`sources.json` `0600`），**不会**自动产出公开共享快照。
  - 只有明确要提供给只读公共挂载时，才显式开启公开快照导出（环境变量 `WB_NEWS_PUBLIC_FEED=1` 或命令行加 `--public-feed`）。它只把公开字段子集写入专用 `feed/` 子目录（目录 `0755`、`current.json` `0644`），并且若同时设置了私有搜索源 `WB_SEARCH_URL` 会**拒绝导出公开快照**（代码硬拦截防私有搜索源外泄）。
  - Compose 只把 `../news-feed/feed:/news:ro` 作为公开快照子目录；**绝不**把整个 `news-feed` 根目录、`sources.json`、pending/锁文件暴露给新闻采集。模板另保留 `${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro` 只读兼容挂载（`WB_SYNC_FILE=/run/wb-sync/sync.json`），开源 0.4.0 已冻结外部日历自动同步，该挂载不会触发导入。另记住：后端一旦检测到 `NEWS_DIR`（Compose 为 `/news`）非空，采集步骤就从该目录导入快照而不跑内置在线抓取。

## 4. 当前维护的可选适配器一览

| 目录 | 0.4.0 状态 | 作用与使用方式 |
| --- | --- | --- |
| `plugins/mcp-bridge/` | 维护中 · 按需接入 | 零第三方依赖单文件 stdio MCP 薄桥 `wb-mcp.mjs`，兼容 NDJSON 与 `Content-Length` 帧格式，暴露 10 个工具（`wb_status`、`wb_today`、`wb_projects`、`wb_tasks`、`wb_events`、`wb_inbox`、`wb_propose`、`wb_apply`、`wb_undo`、`wb_schema`）。随单机桌面版资源、Docker 镜像（`/app/plugins/wb-mcp.mjs`）和技能 ZIP（`agent-workbench/plugins/wb-mcp.mjs`）分发。所有写入仍受服务端建议箱/直写开关和令牌 scope 约束；令牌走 `WB_TOKEN` 或 `--token-file`。配置示例见 [mcp-bridge/README.md](mcp-bridge/README.md)。 |
| `plugins/local-agent/` | 维护中 · 后端内置加载 | `drivers.mjs`（与 `drivers.d.mts`）是本机 CLI 驱动定义的唯一来源，定义 `cli_claude`（`claude -p`）、`cli_codex`（`codex exec -`）、`cli_opencode`（`opencode run ...`）的参数构造，提示词**一律通过 stdin 传入**，绝不出现在进程命令行参数里。由后端本机 Agent 桥接模块直接引用，对应界面「设置 → 外部助手接入 → 连接本机 Agent」。它不是独立后台服务，无需单独运行；模型登录凭据完全来自用户本机已登录的各 CLI。 |
| `plugins/opencode/` | 维护中 · 按需安装 | OpenCode CLI 适配脚本（`install-opencode-plugin.sh` 与 `install-opencode-plugin.ps1`）及斜杠命令定义（`/wb-today`、`/wb-propose`、`/wb-impact`）。脚本把 `agent-workbench` 技能、命令文件与可选 `wb-mcp.mjs` 复制到当前用户的 OpenCode 配置目录，无需管理员权限、不写入系统目录。用法见 [opencode/README.md](opencode/README.md)。 |
| `plugins/workbuddy/` | 维护中 · 按需安装 | WorkBuddy 技能导入适配：推荐在客户端上传 `agent-workbench-skill-v3.zip`，或运行 `install-workbuddy-skill.ps1` 安装到 `%USERPROFILE%\.workbuddy\skills\agent-workbench\`（含技能文件与 `plugins\wb-mcp.mjs`），同样无需管理员权限。说明见 [workbuddy/README.md](workbuddy/README.md)。 |

> 验收口径说明：CLI、技能脚本、技能 ZIP 打包结构、MCP 薄桥和本机 CLI 驱动均纳入仓库自动化测试与版本一致性校验（如 `scripts/check-release-inputs.mjs`、`scripts/build-skill-zip.test.mjs`）。第三方桌面客户端（如 WorkBuddy）的上传对话框随客户端版本演进，具体菜单文案以你所用客户端当前版本为准。

## 新增插件约定（贡献者参考）

若计划贡献新的适配扩展，请在 `plugins/<your-adapter>/` 下独立组织代码、README 与测试，遵守以下边界：默认关闭或按需手动启动，不依赖宿主私有路径；令牌与密钥只从环境变量/令牌文件读取，不写日志与命令行参数；写入优先走 `propose` 建议箱并尊重服务端直写闸门与项目隔离策略。涉及更新运行清单或发行包内容的改动，需同步通过 `node scripts/runtime-manifest.mjs --check` 与相关打包测试。安全边界详见 [../docs/security.md](../docs/security.md)。
