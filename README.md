<div align="center">

<h1>Presale AI Workbench</h1>

<p>面向 ICT 售前、解决方案顾问与多项目并行工作者的通用独立工作台<br/>0.4.0 · 一套后端 + 本地 SQLite + 单一助手入口 · Node.js 22 与 React 19</p>

<p>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest"><img src="https://img.shields.io/github/v/release/zhuyiyu/presale-AI-workbench?style=flat-square&color=2563eb" alt="Release"></a>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zhuyiyu/presale-AI-workbench/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-16a34a?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Docker-64748b?style=flat-square" alt="Platform">
</p>

<p>
  <strong>简体中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">下载 v0.4.0</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench">Gitee 镜像</a> ·
  <a href="docs/getting-started.md">新手与 Agent 教程</a> ·
  <a href="#三种交付形态与快速开始">快速开始</a> ·
  <a href="docs/migration.md">历史数据迁移</a>
</p>

</div>

![Presale AI Workbench 今日聚焦与助手建议界面（示例数据截图）](docs/today.png)

---

## 为什么做这个工作台

同时跟进几个售前项目，最容易出岔子的就三件事：方案周五交，厂商报价周三就得催；项目资料和进展散在聊天记录与表格里；忙起来顾不上更新，周五写周报全靠回想。

这个工作台只按三条原则做：

- **交付日和跟进日分开记**：哪天交方案、哪天催报价各记各的，到点浮到「今日聚焦」并触发本地规则提醒。
- **一套自包含服务，零外部私有依赖**：后端用 Node.js 22（Hono + 内置 `node:sqlite` WAL 模式），单进程自带后台调度器和单一助手入口，不绑私有网关或旧项目目录挂载。
- **AI 提建议，人来拍板**：外部助手默认只能提交「待确认建议」，你看清字段对比、确认后才落库，改错还能按批次撤销。

---

## 0.4.0 新特性

相比早期版本，0.4.0 把常用流程收拢得更轻、也更克制：

1. **通用独立架构与三种交付形态**：一套后端 + 本地 SQLite + 单一助手入口，覆盖 Windows 单机版、云端自托管（Docker / Linux）与 Windows 桌面轻客户端，零外部私有依赖。
2. **首次引导与三层助手状态**：首次建机主可把引导提示词交给 AI 助手（如 WorkBuddy、OpenCode）一次性完成初始化，也保留手动填写入口；首次引导页把状态拆成「机主账号 / 命令行（Skill / CLI） / 右栏对话通道」三层，并给出对应连接指引。
3. **下班总结一页清单与到点提醒**：把「今日完成、到期及逾期未完成、等待与到期跟进、今日随手记、明日安排」五组收在同一页；助手在线时自动预选处理方案，离线走规则兜底；支持行内微调、一键确认、整批撤销，并支持晚间自动弹出与桌面提醒。
4. **划词「问 AI」与日历/看板拖动**：选中正文即浮出「问 AI」（与 `Ctrl/⌘ + I` 共用规则），自动带入选文与来源上下文填入草稿，不自动发送；日历支持拖拽改期（含全天/跨天日程），项目阶段看板支持跨列拖动；桌面悬浮窗配对后显现，首次关窗可选择退出或最小化到托盘，开机自启仅作用于当前用户。
5. **可选资讯与学习模块**：新闻推送（含默认关闭的英文自动翻译开关、详情页按需翻译正文与富文本草稿预览）和每日一知均默认关闭，未开启时自动隐藏侧栏入口；设置页按六大功能语义分区整理。
6. **安全与隐私边界**：支持项目级隐私隔离；建议箱确认后才落库并支持整批撤销；外部助手默认受限只读与提议，服务端不托管聊天主链路模型 Key 库。

---

## Agent 协作设计

- **单一助手入口，按需选模型通道**：网页右侧助手栏统一承接对话、上下文引用与建议确认。模型侧可接本机 CLI Agent（Claude Code / Codex / OpenCode CLI，经 stdin 传提示词并复用本机登录态）、本机/内网 OpenAI 兼容网关，或独立 Relay worker（[channels/agent-worker/README.md](channels/agent-worker/README.md)）。
- **标准 Skill + 零依赖 CLI，可选 MCP 薄桥**：一份 `skills/agent-workbench/` 技能目录加零第三方依赖的 `cli/wb.mjs`（同源入口 `skills/agent-workbench/scripts/wb.mjs`），桌面 Agent 可直接上传 `agent-workbench-skill-v3.zip`；只支持 MCP 的客户端可挂 `plugins/mcp-bridge/wb-mcp.mjs`（17 个工具）。建议确认、任务写入与 `wb` 共用同一套动作注册表、权限校验与乐观锁。
- **隔离项目硬拦截**：项目设为隐私隔离（`ai_scope_policy = 'isolated'`）后，不进入全局 AI 上下文和标准 Agent 读取接口；跨对象或混入隔离项目的划词选文只生成受保护引用，发送前本地短路、零外发给模型，服务端派发前再次核验归属、权限、版本与原文。来源缺失或失效统一返回中性提示，不透露项目是否存在。
- **改前可预检，改后能撤销**：`propose --dry-run` 只做校验不落库；确认落库后保留变更批次，撤销时检查后续版本，避免覆盖你之后的手动修改。
- **复盘未保存草稿直连助手**：周/月复盘页点「交给 AI」，会截取当前编辑区实时稿或未保存草稿（上限 2500 字），先探测助手在线与对话权限，可用才填入右侧草稿等你手动发送；离线时原样保留草稿。

![Presale AI Workbench 每日一知界面（示例数据截图）](docs/learning.png)

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **今日聚焦与本地提醒** | 安排当天 TOP 3 重点，集中查看逾期/到期任务、等待跟进与日程时间轴；规则提醒纯本地计算，不调模型。 |
| **多项目与阶段看板** | 表格与看板双视图，支持阶段跨列拖动；内置 ICT 售前与通用工作流模板、成员共享与细粒度角色权限。 |
| **日历与日程拖拽** | 集中展示项目节点与日常日程，支持拖拽改期（含全天/跨天日程），并支持手动导入 Outlook / 飞书 / 系统日历导出的 `.ics`。 |
| **Markdown 文档与版本合并** | 项目与子任务各自独立保存 Markdown 文档，每次保存保留历史版本；发生版本冲突时双栏对照「服务器版本 / 本地修改」并三选一处理。 |
| **下班总结与周/月复盘** | 一页汇总五组内容，在线预选/离线兜底、行内微调、一键确认、整批撤销；支持晚间定时弹出与桌面提醒。 |
| **新闻推送（可选）** | 首次建机主默认关闭。开启后内置跨平台 RSS / Atom / JSON 采集（也兼容只读外部快照导入）；英文自动翻译默认关闭，详情支持按需翻译正文、富文本草稿预览、划线摘录与知识库 Markdown 草稿确认落盘。 |
| **每日一知（可选）** | 首次建机主默认关闭。每天目标 4 张学习卡，配 3 道自测题与来源校验，支持多篇分卡独立进度、追问对话与笔记草稿。 |
| **桌面悬浮待办** | Tauri v2 桌面端按本周周一至周日展示待办与进度，附「今日日程」视图；支持配对后显现、图钉置顶、悬浮球、全局快捷键、首次关窗确认（退出/托盘）、仅当前用户开机自启与断网离线队列回放。 |
| **备份与历史迁移** | 设置页按六大功能语义分区；一键导出 JSON 与 Markdown 汇总，提供 CSV 模板与预检合并导入；配置快照目录后自动做 SQLite `VACUUM INTO` 一致性快照。详见 [docs/migration.md](docs/migration.md)。 |
| **外部笔记与日历同步（0.4.0 冻结）** | 思源笔记双向同步（`plugins/siyuan-sync/` 仅存档）与外部日历定时同步已冻结下线；如需导入外部日历请走 `.ics` 手动导入，或由自己的 Agent 调标准只读 API / Skill 拉取。 |

---

## 三种交付形态与快速开始

首次部署或准备让 Agent 自动初始化，推荐先看 **[新手与 AI Agent 初始化教程](docs/getting-started.md)**；桌面端细节见 [apps/desktop/README.md](apps/desktop/README.md)。

| 交付形态 | 适合场景 | 发行产物 / 入口 | 前置环境 |
| --- | --- | --- | --- |
| **Windows 单机桌面版** | 个人电脑离线使用，数据留在本机 | `workbench-standalone-win-x64-setup.exe` 或 `workbench-standalone-win-x64-portable.zip` | Windows；内置 Node `22.24.0` 等运行资源，无需另装 Node |
| **云服务 Docker Compose** | 服务器、NAS 或长期在线服务（AMD64 / ARM64） | `deploy/compose.v3.example.yaml` + `ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0` | Docker Compose v2 |
| **Windows 轻客户端** | 在 Windows 连接已有云服务并常驻悬浮窗 | `workbench-cloud-win-x64-setup.exe` 或 `workbench-cloud-win-x64-portable.exe` | 运行中的 0.4.0 云服务地址与 `wba_` 访问令牌 |

以上 5 个发行文件与 `SHA256SUMS.txt` 由 `.github/workflows/release.yml` 在 `v*` 标签发布时统一产出，可下载校验和核对完整性。

### 1. Windows 单机桌面版

1. 从 [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) 下载安装版 `workbench-standalone-win-x64-setup.exe` 或便携版 `workbench-standalone-win-x64-portable.zip`（便携版解压后双击 `PersonalWorkbenchStandalone.exe`，保持 `resources/` 与 exe 同级）。
2. 首次打开直接进入离线引导（无需部署者验证码），任选其一：
   - **交给 AI 助手自动配置**：复制提示词发给信任的 AI 助手，助手调用 `POST /api/auth/bootstrap/agent-setup` 完成建号并把账号与一次性密码汇报给你；回引导页点「助手已完成，去登录」。
   - **手动创建**：本人填账号名、显示名（可选）和密码（至少 6 位，或留空默认本机回环免密），按需勾选「重启时需要输入口令解锁」后直接进入工作台。
3. 数据默认保存在 exe 同级 `data\` 目录（不可写时回退到系统应用数据目录），并自动写入 `~/.workbench/runtime.json` 供 CLI / MCP 发现本机端口。

> 说明：若系统尚未安装 WebView2 运行时，首次安装需联网补齐。单机版默认处于外部任务隔离模式（`WB_STANDALONE_DESKTOP=1`、`WB_NEWS_DELIVERY=disabled`），不在后台触发外部新闻抓取与每日一知模型生成；右侧助手可在「设置 → 外部助手接入 → 连接本机 Agent」配置。

### 2. 云服务 Docker Compose 部署

服务默认监听容器内 `8080`，仅发布到宿主 `127.0.0.1:18088`（可用 `WB_PUBLISHED_PORT` 调整）。

**方式 A：从源码构建**（干净克隆须先构建）：

```bash
npm ci && npm run build
docker compose -f deploy/compose.v3.example.yaml up -d --build
# 若本机已有兼容 Node 22 基础镜像、不想访问 Docker Hub：
# WB_BASE_IMAGE=<本地基础镜像名> docker compose -f deploy/compose.v3.example.yaml up -d --build
```

**方式 B：拉取官方多架构镜像**：

```bash
docker pull ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
docker tag ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0 personal-workbench-v3:local

# 将 deploy/compose.v3.example.yaml 放到部署目录后执行：
docker compose -f compose.v3.example.yaml up -d --no-build
```

或直接用 `docker run` 启动：

```bash
docker run -d --name workbench \
  -p 127.0.0.1:18088:8080 \
  -v wb-data:/data -v wb-snapshots:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
```

**关键挂载与安全默认值**：
- 必需持久卷：`/data`（SQLite 数据库 `workbench-v3.sqlite` 与可写新闻缓存 `news-cache/`）和 `/snapshots`（`VACUUM INTO` 快照，保留最近 28 份）。
- `NEWS_DIR` 非空时会从 `/news` 读取外部快照，而不跑内置在线采集；希望用内置 RSS/Atom/JSON 采集，请将覆盖配置里的 `NEWS_DIR` 设为空字符串 `""`。
- 不要把宿主源码挂载覆盖到 `/app` 或 `/app/legacy`（镜像已烘入兼容适配模块）。
- 容器默认以非 root `1000:1000` 运行、只读根文件系统、丢弃全部 capabilities 并启用 `no-new-privileges`。启用可选 `agent-worker`（`--profile agent-worker`）时，模型密钥 `WB_MODEL_KEY` 只传给独立 worker 进程。公网访问请放在 HTTPS 反向代理后。

<details>
<summary>展开查看首次引导细节：部署者验证码、自动建号契约与旧种子说明</summary>

- **空库门禁**：未显式设置旧种子变量时，首次启动自动生成 `wbdep_` 随机验证码并以 `0600` 写入 `/data/bootstrap-deployer-code.txt`（含 `instance_id`、`code`、`expires_at` 三行，默认 15 分钟有效，`WB_DEPLOYER_CODE_TTL_MS` 可调）；日志仅打印路径，不打印明文。也可通过 `WB_DEPLOYER_CODE` 或 `WB_DEPLOYER_CODE_FILE` 显式提供。
- **交给 AI 助手自动配置（`POST <Origin>/api/auth/bootstrap/agent-setup`）**：
  - `username` 必填（1–64 字符），`displayName` 可选；`preferences` 可设 `enableNews` / `enableLearning`（默认均 `false`）；单机可选 `enablePasscodeLock`（默认 `false`）。
  - 省略 `password` 或传 `generatePassword: true` 时由服务端生成强随机密码；也可指定密码（云端 ≥8 位，单机 ≥6 位，最长 200 位）。
  - 云端必须携带 `deployerCode` 或已验证的 `bootstrapTicket`（及对应 `instanceId`），否则返回 403；单机无需验证码。
  - 返回 HTTP 201 时一次性交付 `initialPassword`（服务端只存 `scrypt` 哈希，后续接口与日志均不再回显），助手按提示词原样汇报登录地址、账号名与密码，请仅在受信任的私密对话中使用并在登录后按需调用 `POST /api/auth/change-password` 轮换。
  - 回到引导页点「助手已完成，去登录」，确认 `GET /api/auth/bootstrap-status` 返回 `needsBootstrap: false` / `state: "initialized"` 后输入密码进入工作台。
- **手动创建**：在引导页填入验证码并点「验证部署者」（`POST /api/auth/bootstrap/deployer-verify`）获取 10 分钟有效的 `bootstrapTicket`（`WB_BOOTSTRAP_TICKET_TTL_MS` 可调），随后在「我自己手动填写 → 手动创建」填写账号与至少 8 位密码，调用 `POST /api/auth/bootstrap`（`via: "manual"`）直接进入工作台，响应不回显密码。
- **完成与重启**：两类入口均在 `BEGIN IMMEDIATE` 事务内确保唯一 `super_admin` 机主。建号成功立即消费验证码与票据并删除自动生成的验证码文件，重复初始化返回 409 `already_initialized`。空库重启会重新生成验证码并作废旧票据；遇到 `410 deployer_code_expired` 或 `410 bootstrap_ticket_expired` 请重读最新文件或重新验证。
- **兼容路径（非默认，慎用）**：仅在非单机模式且显式设置非空 `WB_INIT_ADMIN_USER` 或 `WB_INIT_ADMIN_PASSWORD_FILE` 时，启动阶段才直接建号并跳过验证码门禁；未提供非空密码文件时随机生成密码并写入数据库同级 `init-admin.txt`（`0600`）。注意服务端**不读取明文 `WB_INIT_ADMIN_PASSWORD`**（只读 `WB_INIT_ADMIN_USER` 与 `WB_INIT_ADMIN_PASSWORD_FILE`）。

</details>

### 3. Windows 轻客户端（连接云服务）

1. 下载并运行 `workbench-cloud-win-x64-setup.exe` 或 `workbench-cloud-win-x64-portable.exe`。
2. 首次打开进入配对页，填入云服务地址（如 `https://workbench.example.com`）与云端「设置 → 外部助手接入」生成的个人访问令牌（`wba_` 前缀）；配对完成后悬浮窗自动显现。
3. 令牌通过 **Windows 凭据管理器**加密保存，轻客户端本身不含本地数据库与 API sidecar。断网操作先进入离线队列，联网后按 FIFO 自动回放。

### 4. 从源码本机运行（Linux / macOS / Windows）

需要 Node.js `>=22.13.0`：

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
npm ci && npm run build
node apps/api/dist/server.mjs
```

默认监听 `http://127.0.0.1:18097`（`WB_HOST` / `WB_PORT` 可改），默认数据库 `./data/workbench-v3.sqlite`（`WB_DB_PATH` 可改），空库同样走部署者验证码门禁（默认写入 `./data/bootstrap-deployer-code.txt`，权限 `0600`）。`node` 不会自动读 `.env`，需用 `node --env-file=.env apps/api/dist/server.mjs` 或先导出环境变量。

---

## 首次打开怎么开局

| 起步方式 | 怎么做 |
| --- | --- |
| **直接记正在跟的项目** | 点「新建项目」，选类型与阶段模板，填上交付日和下次跟进日。 |
| **导入历史记录** | 去「设置 → 备份与迁移」下载 CSV 模板或选 JSON/CSV 文件，先「预览」再「确认导入」。详见 [docs/migration.md](docs/migration.md)。 |
| **先接上自己的 AI 助手** | 在「设置 → 外部助手接入」生成专用令牌，导入 Skill 或配置 CLI，先跑只读盘点，再试提交一条建议卡。 |

---

## 接入个人 AI 助手（Skill + CLI / MCP）

1. **生成访问令牌**：在「设置 → 外部助手接入」点「生成密钥」。明文 `wba_` 令牌仅显示一次（服务端只存 SHA-256 哈希），立即保存到仅本人可读的文件（如 `~/.wb-agent`），不要发进聊天或截图。
2. **安装 Skill（或配置 MCP）**：
   - 支持上传技能 ZIP 的桌面 Agent：上传 Releases 的 `agent-workbench-skill-v3.zip`（或运行 `npm run build:skill-zip` 生成 `build/agent-workbench-skill-v3.zip`），技能名为 `agent-workbench`。WorkBuddy 适配见 [plugins/workbuddy/README.md](plugins/workbuddy/README.md)。
   - Claude Code / Codex / OpenCode / Hermes 等终端 Agent：导入 `skills/agent-workbench/` 目录（说明见 [skills/agent-workbench/SKILL.md](skills/agent-workbench/SKILL.md)），或参考 [plugins/opencode/README.md](plugins/opencode/README.md)。
   - 仅支持 MCP 的宿主：使用 `plugins/mcp-bridge/wb-mcp.mjs`（配置见 [plugins/mcp-bridge/README.md](plugins/mcp-bridge/README.md)）。
3. **跑一次只读核验**，发给你的助手：

> 用 `agent-workbench` 技能连接工作台（令牌在 `~/.wb-agent`，地址先读 `~/.workbench/runtime.json` 或 `http://127.0.0.1:18097`），先跑 `status`、`today` 和 `stale`，再把这段会后记录整理成 2 条待办建议用 `propose --dry-run` 预检后提交到待确认建议箱，不要直接改库。

<details>
<summary>常用 wb CLI 命令与参数规则（默认输出 JSON，加 --human 可读）</summary>

- 地址解析顺序：`--url <url>` > `WB_URL` > `WB_RUNTIME_FILE` / `~/.workbench/runtime.json` 的 `baseUrl` > `http://127.0.0.1:18097`。
- 令牌解析顺序：`--token-file <path>` > `WB_TOKEN`。CLI 明确拒绝明文 `--token` 参数。

| 命令 | 作用 |
| --- | --- |
| `wb status` / `wb schema` / `wb actions` | 查看状态、版本、写权限模式与动作字段契约 |
| `wb today` / `wb stale` | 今日 TOP 3、到期与等待跟进、本地规则风险预警 |
| `wb projects` / `wb tasks` / `wb events` / `wb inbox` | 只读查询项目、任务、日程与待确认建议（自动排除隔离项目） |
| `wb doc get --project <id> [--task <id>]` | 读取项目或子任务最新 Markdown 文档 |
| `wb propose --file <json> [--dry-run]` | 提交建议卡到「待确认建议」（`--dry-run` 只校验不落库） |
| `wb apply --action <name> --file <json> --base-version N` | 直写动作（须令牌与设置同时允许直写，否则返回 403 / 退出码 3） |
| `wb undo --batch-id <batchId>` | 撤销指定变更批次 |
| `wb export --format json --out <backup.json>` | 导出项目、任务与日程 JSON |

完整契约与退出码见 [docs/getting-started.md](docs/getting-started.md) 和 [skills/agent-workbench/references/cli-contract.md](skills/agent-workbench/references/cli-contract.md)。

</details>

---

## 安全边界与插件说明

详细设计见 [docs/security.md](docs/security.md) 与 [plugins/README.md](plugins/README.md)：

- **机主与登录鉴权**：所有业务接口均须有效登录会话或令牌（仅 Windows 单机版在严格回环握手且未启口令锁时自动登录）。服务端仅存 `scrypt` 密码哈希，会话 Cookie 为 `HttpOnly`、`SameSite=Lax`，非 GET 写请求校验 CSRF 令牌或同源 `Origin`。
- **默认仅建议护栏**：外部助手默认只能提交建议卡（`propose`）；「允许直接修改数据」关闭时服务端 fail-closed 拦截一切直写（含 `--dry-run` 直写预检），返回 `403 direct_write_disabled`。令牌按 `agent:read`、`agent:propose`、`agent:apply`、`widget:rw`、`full` 等 scope 独立限权。
- **项目级隐私隔离与划词守卫**：隔离项目不进入全局 AI 上下文和标准 Agent 读取接口；划词引用在客户端发送前和服务端派发前双重校验来源与权限。
- **外部同步冻结边界**：思源双向同步已冻结下线（`plugins/siyuan-sync/` 仅作存档，界面与 Compose 模板不启用，默认调度返回 `skippedReason: "default_disabled"`），外部日历定时同步在 0.4.0 亦已冻结（调度器固定返回 `skippedReason: "frozen_in_oss"`，`/run/wb-sync` 与 `WB_SYNC_FILE` 仅保留兼容）。手动导入请走「设置 → 工作节奏与日历 → 导入 Outlook / 飞书日历（.ics）」（`POST /api/workspace/sync-ical`，粘贴 `.ics` 文本后点「导入日历」）。

---

## 仓库结构

<details>
<summary>展开查看目录结构</summary>

```text
presale-AI-workbench/
├── apps/
│   ├── api/                  # 后端（TypeScript + Hono + node:sqlite，打包为单文件 server.mjs）
│   ├── web/                  # 前端（React 19 + Vite + TypeScript）
│   └── desktop/              # Tauri v2 Windows 桌面壳（cloud-thin 轻客户端 / standalone-sidecar 单机版）
├── packages/shared/          # 前后端共享类型、Schema、RBAC 权限、目录模板与 Markdown 工具
├── cli/wb.mjs                # CLI 兼容入口（转发到 skills/agent-workbench/scripts/wb.mjs）
├── skills/agent-workbench/   # 标准 Agent Skill（SKILL.md + scripts/wb.mjs + references/）
├── plugins/                  # 可选适配：MCP 薄桥、本机 CLI 驱动、OpenCode / WorkBuddy 适配、存档插件
├── channels/agent-worker/    # 可选独立 Relay Agent Worker（纯 Node 内置模块、出站连接）
├── deploy/                   # Compose 示例（compose.v3.example.yaml）、桌面工作流模板与镜像同步脚本
├── scripts/                  # 版本校验、Skill ZIP 打包、桌面产物选择与验收脚本
├── app/                      # 历史遗留代码；0.4.0 镜像仅烘入 connectors.mjs 与 http-adapters.mjs
└── docs/                     # 初始化教程、架构导读、迁移、安全说明与截图
```

</details>

## 参与贡献

欢迎通过 **GitHub**（唯一协作与 PR 源站；Gitee 仅作只读镜像）提交 Issue、Discussion、插件扩展、Agent 适配与文档改进：

- [贡献指南](CONTRIBUTING.md) · [英文贡献指南](CONTRIBUTING.en.md) · [架构导读](docs/architecture.md)
- [社区行为准则](CODE_OF_CONDUCT.md) · [安全漏洞私密上报政策](SECURITY.md) · [安全设计说明](docs/security.md)

## License

本项目基于 [Apache-2.0](LICENSE) 协议开源。
