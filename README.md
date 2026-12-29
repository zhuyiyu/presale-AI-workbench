<div align="center">

<h1>Presale AI Workbench</h1>

<p>面向 ICT 售前、解决方案顾问与多项目并行工作者的通用独立工作台<br/>0.4.0：一套后端 + 业务 SQLite + 统一后台调度 + 单一助手入口，Node.js 22 与 React 19，专为与你自己的 AI Agent 协同而设计</p>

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
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">下载 v0.4.0 发行版</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench">Gitee 镜像</a> ·
  <a href="docs/getting-started.md">新手与 Agent 初始化教程</a> ·
  <a href="#agent-协作设计">Agent 协作设计</a> ·
  <a href="#三种交付形态与快速开始">快速开始</a> ·
  <a href="docs/migration.md">历史数据迁移</a>
</p>

</div>

![Presale AI Workbench 今日聚焦与助手建议界面（示例数据截图）](docs/today.png)

---

## 为什么做这个工作台

同时跟进几个售前项目，最容易出岔子的就三件事：方案周五要交，但厂商报价周三就得催；项目资料和进展散在聊天记录与表格里；忙起来顾不上更新，周五写周报全靠回想。

0.4.0 把全部核心业务数据放进一个 SQLite 数据库，按三条原则来做：

- **交付日和跟进日分开记**：方案哪天交、报价哪天催各记各的，到点自动浮到「今日聚焦」与本地规则提醒，不用等截标前才想起催人。
- **一套自包含服务，不绑私有网关**：后端基于 Node.js 22 原生 HTTP + Hono 与内置 `node:sqlite`（WAL 模式），单进程内建统一后台调度器与单一助手入口。聊天模型可走本机 CLI Agent、OpenAI 兼容网关或独立 Relay worker，不依赖外部私有网关或旧项目目录挂载。
- **AI 提建议，人来拍板**：外部助手通过 `Skill + CLI`（或可选 MCP 薄桥）接入，默认只能提交「待确认建议」。你先看字段对比、确认后才入库；改完还能按批次安全撤销。

---

## Agent 协作设计

`0.4.0` 围绕「让 Agent 真能帮着推进日常工作，但不越权、不打断人、不泄露隔离项目」设计：

- **单一助手入口，按需选模型通道**：网页右侧助手面板统一承接对话、页面上下文引用与建议确认。模型侧可接本机 Agent（本机 Claude Code / Codex / OpenCode CLI 或本机 OpenAI 兼容网关，提示词经 stdin 传给 CLI，复用你本机 CLI 的登录凭据），也可接独立 Relay worker（[channels/agent-worker/README.md](channels/agent-worker/README.md)）。工作台服务端不为聊天主链路建商业模型 Key 库。
- **标准 Skill + 零依赖 CLI，可选 MCP 薄桥**：一份标准技能目录 `skills/agent-workbench/` 加零第三方依赖的 `cli/wb.mjs`（内部同源入口为 `skills/agent-workbench/scripts/wb.mjs`），桌面 Agent 可直接上传 `agent-workbench-skill-v3.zip`；只能用 MCP 的客户端可挂零依赖 stdio 薄桥 `plugins/mcp-bridge/wb-mcp.mjs`（10 个工具）。建议确认、任务写入与 `wb` 共用同一套动作注册表、权限检查与乐观锁。
- **鼠标划词浮出「问 AI」与 `Ctrl/⌘ + I` 共用规则**：在已登记正文上划词会浮出「问 AI」按钮，或按 `Ctrl/⌘ + I`，两者走完全相同的选文仲裁与引用逻辑：只把核实来源后的选文放进右侧助手草稿并打开助手，保留你正在写的输入，绝不自动发送。滚动、切视图、换账号或源记录版本变化会让旧引用失效。
- **隔离项目选文发送前硬拦截、零外发给模型**：项目可设为「隐私隔离」（`ai_scope_policy = 'isolated'`）。跨对象或混入隔离项目的选文只生成不携带正文的受保护引用，点击发送时在本地直接短路，不发请求、不进入模型；服务端来源守卫在接收请求与模型派发前再次核验真实归属、权限、版本与原文包含关系。来源缺失或失效一律返回中性提示，不冒称隔离也不透露项目是否存在。
- **改前看对比，改后留回执，错了能撤销**：外部助手默认走建议箱（`propose`），写入前支持 `--dry-run` 真实校验不落库。确认落库后保留变更批次记录；撤销会检查后续版本，避免覆盖你之后的手动修改。
- **复盘未保存草稿可直接交给 AI**：周/月复盘页点「交给 AI」会自动取编辑区实时稿或当前周期未保存草稿（截取上限 2500 字），先实时探测助手在线与对话权限，可用才填入右侧助手草稿供你补充后手动发送；助手离线时草稿原样保留、绝不硬发。

![Presale AI Workbench 每日一知界面（示例数据截图）](docs/learning.png)

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **今日聚焦与本地提醒** | 安排当天 TOP 3 重点，集中查看逾期/到期任务、按紧迫度排序的等待跟进与日程时间轴；本地规则提醒纯本地计算，不调用模型。 |
| **多项目与阶段看板** | 表格与看板视图，内置 ICT 售前与通用工作流模板；支持项目成员共享与细粒度角色权限。 |
| **Markdown 文档版本历史与冲突合并** | 项目与子任务各自独立保存 Markdown 文档，每次保存生成新版本并保留全部历史（可查看正文或载入编辑区为未保存草稿）。版本冲突时双栏对照「服务器版本 / 本地修改」并提供三选一处理。 |
| **下班总结与周/月复盘** | 未完成任务一键顺延或转等待跟进；复盘支持「刷新复盘」「编辑」「交给 AI」（未保存草稿直接引用给助手）与「保存复盘」。 |
| **新闻推送（按需启用）** | 首次建机主默认关闭。开启后提供内置跨平台 RSS / Atom / JSON 采集与可写缓存（不强依赖 Python 或外部目录），也支持可选只读外部快照导入；支持正文划线摘录、批注与知识库 Markdown 草稿确认后落盘到本地草稿目录。 |
| **每日一知（按需启用）** | 首次建机主默认关闭。每天目标 4 张学习卡，严格 3 道自测题与来源字段/绑定校验，多篇分卡独立进度、追问对话与笔记草稿；可在设置页一键开关。 |
| **桌面悬浮待办** | Tauri 桌面端悬浮窗按本周周一至周日真实日期分桶展示本周待办与本周完成进度，附「今日日程」视图；支持图钉置顶、收起悬浮球、全局快捷键、托盘驻留、开机自启与断网离线队列回放。 |
| **备份与历史迁移** | 设置页一键导出 JSON 与 Markdown 汇总，提供项目表/任务表 CSV 模板与预检合并导入；配置快照目录后自动做 SQLite `VACUUM INTO` 一致性快照。详见 [docs/migration.md](docs/migration.md)。 |
| **思源笔记同步（0.4.0 冻结下线）** | 思源笔记双向同步在 0.4.0 已冻结并暂时下线，列入后续待开发路线：界面、默认后台调度与云部署模板均不启用。需要同步外部笔记时，可由你自己的 Agent 通过标准只读 API 或 Skill 定时拉取。 |

---

## 三种交付形态与快速开始

第一次部署或准备让 Agent 自动初始化？先看 **[新手与 AI Agent 初始化教程](docs/getting-started.md)**（含三种形态完整步骤、环境变量表与报错速查），桌面端细节见 [apps/desktop/README.md](apps/desktop/README.md)。

| 交付形态 | 适合谁 | 发行产物 / 入口 | 前置环境 |
| --- | --- | --- | --- |
| **Windows 单机桌面版**（安装版 / 便携版） | 个人电脑纯本地离线使用，数据留在本机 | `workbench-standalone-win-x64-setup.exe` 或 `workbench-standalone-win-x64-portable.zip` | Windows；内置 Node `22.24.0` 等运行资源，无需另装 Node |
| **云服务 Docker Compose** | 服务器、NAS 或长期在线容器服务（AMD64 / ARM64） | `deploy/compose.v3.example.yaml` + 根目录 `Dockerfile`；GHCR 镜像 `ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0` | Docker Compose v2 |
| **Windows 轻客户端** | 在 Windows 上连接已有云服务并常驻桌面悬浮窗 | `workbench-cloud-win-x64-setup.exe` 或 `workbench-cloud-win-x64-portable.exe` | 一个运行中的 0.4.0 云服务地址与个人访问令牌 |

以上 5 个桌面/技能文件与 `SHA256SUMS.txt` 由 `.github/workflows/release.yml` 在 `v*` 标签发布时统一产出，可下载校验和核对完整性。

**首次建号共用说明：自动建号、手动入口与一次性凭据交付**

空库（没有任何用户）时业务接口要求登录，页面先进入首次初始化引导；引导页当前提供「交给 AI 助手自动配置（含账号与密码）」和「我自己手动填写 → 手动创建」两类入口（云端先共用部署者验证码环节）：

- **交给 AI 助手自动配置（推荐，自动建号）**：复制引导页提示词发给你自己信任的 AI 助手。助手按提示调用 `POST <Origin>/api/auth/bootstrap/agent-setup`（请求头 `Content-Type: application/json`，首次建号无需预先登录 Cookie）：
  - `username` 必填（1–64 字符），`displayName` 可选；`preferences` 可设 `enableNews` / `enableLearning`，默认均为 `false`（关闭）；单机还可用 `enablePasscodeLock` 或 `preferences.enablePasscodeLock` 选择是否开启重启口令锁（默认 `false`）。
  - 密码：省略 `password` 或传 `generatePassword: true` 时由服务端生成高熵强随机密码；也可传你认可的指定密码（云端至少 8 位、单机至少 6 位、最长 200 位，传了 `confirmPassword` 则须一致）。
  - 云端请求体必须携带 `deployerCode`（一次性部署者验证码）或已验证的 `bootstrapTicket`（以及对应 `instanceId`，若按页面提示填写），否则返回 403；单机模式无需部署者验证码。字段与 JSON 示例以页面实时生成的「给 AI 助手的提示词」为准。
  - 成功返回 HTTP 201：`{ ok: true, createdBy: "agent", username, displayName, passwordGenerated, initialPassword, credentialsNote, ... }`。响应会给发起建号请求的客户端写 `Set-Cookie` 会话 Cookie（JSON 不返回 `sessionId`），但你的浏览器并未持有该 Cookie，仍需按下面步骤本人登录。
- **一次性凭据交付与本人登录**：自动建号时，登录密码在本次 201 响应的 `initialPassword` 字段交付（自动生成密码时 `passwordGenerated: true`；提示词约定这是唯一一次密码返回，服务端不保留明文、后续不再提供查询）。服务端只存 `scrypt` 密码哈希；状态查询、登录、`/api/auth/me` 等后续响应都不回显初始密码，上述建号、登录与重启流程的云端服务端日志也不打印密码或验证码明文。
  - 助手按提示词与 `credentialsNote` 把**登录地址、账号名、密码**原样完整汇报给你（不打码、不截断、不省略）并提醒你保存，且被要求不要把密码写入磁盘文件或日志。请只在你信任的本机/私有助手中走这条路径，在私密的本人对话里接收并立即妥善保存；助手宿主自身的对话记录仍可能留存消息，必要时可登录后通过 `POST /api/auth/change-password` 轮换密码。
  - 拿到凭据后回到引导页点「助手已完成，去登录」：页面重新请求 `GET /api/auth/bootstrap-status`，确认 `needsBootstrap: false` / `state: "initialized"` 后关闭引导进入登录页。个人版登录页默认显示「访问密码」单密码框（自动匹配唯一机主），直接输入密码点「进入工作台」即可；也可点「使用其他账号登录」同时输入账号名和密码。若接口返回 409 `already_initialized`，说明机主已存在，直接用已有凭据登录即可。
- **手动入口（本人设密码）**：在引导页「我自己手动填写」区域点「手动创建」，填写账号名、显示名（可选）、密码与确认密码后点「创建机主账号」，调用 `POST /api/auth/bootstrap`（`via: "manual"`）。密码只由本人在本页输入；创建成功响应只含用户信息、`csrfToken`、偏好开关摘要等并写 `HttpOnly` 会话 Cookie，不回显密码，浏览器直接进入工作台。
  - 单机密码可选：填写则至少 6 位并两次一致，可勾选「重启时需要输入口令解锁」；留空密码则生成本机内部随机凭据，默认本机回环免密进入。
  - 云端密码必填：至少 8 位且两次一致，并须携带部署者验证后签发的 `bootstrapTicket`（或走下面的助手自动建号接口用 `deployerCode` 验证）。
- **唯一机主与完成态**：两条引导入口都在 `BEGIN IMMEDIATE` 事务内复查无用户/无 `super_admin` 后创建唯一 `super_admin` 机主。建号成功后部署者验证码和票据立即消费作废，自动生成的验证码文件被删除；此后再次调用 `POST /api/auth/bootstrap`、`POST /api/auth/bootstrap/agent-setup` 或再次验证已完成的部署者码均返回 HTTP 409 `already_initialized`，不会覆盖原账号。已完成初始化后重启服务，SQLite 中的账号保留、状态保持 `initialized`，用原账号密码仍可登录。

### 1. Windows 单机桌面版（内置本地运行资源）

1. 从 [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) 下载安装版 `workbench-standalone-win-x64-setup.exe` 或便携版 `workbench-standalone-win-x64-portable.zip`。便携版解压后双击 `PersonalWorkbenchStandalone.exe`（保持 `resources/` 目录与 exe 同级）。
2. 首次打开直接进入单机离线机主引导（`state: "needs_bootstrap"`，无需部署者验证码），在两种方式中任选其一（规则见上方[首次建号共用说明](#三种交付形态与快速开始)）：
   - **「交给 AI 助手自动配置」**：点「一键复制提示词」发给你信任的 AI 助手执行；助手通过 `POST /api/auth/bootstrap/agent-setup` 自动建好机主和密码并把账号、密码汇报给你。收到后妥善保存，回本页点「助手已完成，去登录」，在登录页输入该密码进入工作台。
   - **「我自己手动填写 → 手动创建」**：点「手动创建」，本人填账号名、显示名（可选）和密码（至少 6 位并确认；也可留空免密），按需勾选「重启时需要输入口令解锁」，再点「创建机主账号」即可直接进入工作台。此过程完全在本机回环完成。
3. 数据默认保存在可执行文件旁的 `data\` 目录（不可写时回退到系统应用数据目录下的 `data\`），并自动写入 `~/.workbench/runtime.json` 供 CLI / MCP 自动发现本机端口。

> 说明：
> - 安装版与便携版的 NSIS 安装器对 WebView2 使用内置引导器：若目标电脑尚未安装 WebView2 运行时，首次安装需联网补齐；已具备 WebView2 的 Windows 可直接离线使用。
> - 单机桌面版默认处于外部任务隔离模式（内置环境 `WB_STANDALONE_DESKTOP=1`、`WB_NEWS_DELIVERY=disabled`），不在后台或手动触发外部新闻拉取与每日一知模型生成，避免本机无值守外呼；右侧助手对话在本机运行，可在「设置 → 外部助手接入 → 连接本机 Agent」选择本机 CLI 或本机/内网 OpenAI 兼容网关。

### 2. 云服务 Docker Compose 部署

服务默认仅发布到 `127.0.0.1:18088`（可用 `WB_PUBLISHED_PORT` 调整宿主端口），容器内监听 `8080`。

**方式 A：从源码构建**（`Dockerfile` 位于仓库根目录，直接复制预构建产物，因此干净克隆须先构建）：

```bash
npm ci && npm run build
docker compose -f deploy/compose.v3.example.yaml up -d --build
# 若本机已有兼容 Node 22 基础镜像、不想访问 Docker Hub：
# WB_BASE_IMAGE=<本地基础镜像名> docker compose -f deploy/compose.v3.example.yaml up -d --build
```

**方式 B：使用已构建的镜像**（镜像内已烘入全部运行文件，无需源码目录和 `--build`）：

- Compose 模板默认本地镜像名为 `personal-workbench-v3:local`。拉取官方多架构镜像并打本地标签后，可只把 `deploy/compose.v3.example.yaml` 复制到任意部署目录运行：

```bash
docker pull ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
docker tag ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0 personal-workbench-v3:local

# 将 deploy/compose.v3.example.yaml 放到你的部署目录后执行（--no-build 使用上面本地镜像）：
docker compose -f compose.v3.example.yaml up -d --no-build
```

也可以直接用 `docker run` 启动已构建镜像（镜像已内置 `WB_HOST=0.0.0.0`、`WB_PORT=8080`、数据库与快照路径等环境变量和 `/health` 健康检查）：

```bash
docker run -d --name workbench \
  -p 127.0.0.1:18088:8080 \
  -v wb-data:/data -v wb-snapshots:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
```

**首次部署：部署者验证码 +（助手自动或本人手动）创建唯一机主号**

默认未显式设置旧种子变量 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 时，空库首次启动不会直接落库管理员，而是开启部署者验证码门禁：

- 未能从 `WB_DEPLOYER_CODE` 或现有 `WB_DEPLOYER_CODE_FILE` 取得非空验证码时，启动自动生成 `wbdep_` 前缀随机验证码，以 `0600` 权限写入容器内 `/data/bootstrap-deployer-code.txt`（文件含 `instance_id`、`code`、`expires_at` 三行）。日志只打印该文件路径，不打印验证码明文。验证码默认 15 分钟有效（`WB_DEPLOYER_CODE_TTL_MS`，毫秒）；也可自行设置 `WB_DEPLOYER_CODE` 为高强度随机串，或用 `WB_DEPLOYER_CODE_FILE` 指定验证码文件（显式提供有效验证码时不生成上述默认文件）。

在部署者本人终端读取验证码（不要把验证码发给不可信第三方）：

```bash
# Compose 方式查看部署者验证码（Compose 服务名为 workbench-v3）
docker compose -f deploy/compose.v3.example.yaml exec workbench-v3 cat /data/bootstrap-deployer-code.txt
# 若用上面的 docker run 容器名：
# docker exec workbench cat /data/bootstrap-deployer-code.txt
```

浏览器打开 `http://127.0.0.1:18088/`（Compose 默认只绑定宿主机 `127.0.0.1`；远程部署可用 SSH 隧道或放在 HTTPS 反向代理之后访问），按所选入口继续：

1. **助手自动建号（推荐）**：
   - 在首屏下方「部署者验证码」输入框粘贴上面文件里的 `code=` 值（或你自定义的 `WB_DEPLOYER_CODE`）。页面提示「先在下方填入部署者验证码，提示词会自动带上」：上方「给 AI 助手的提示词」里的 `deployerCode` 会随输入自动更新。
   - 确认提示词已带上验证码后，点「一键复制提示词」发给助手执行（也可以直接照提示词里的 `POST <Origin>/api/auth/bootstrap/agent-setup` 调接口）。**助手自动建号无需先点「验证部署者」**；请确保执行请求的本机/环境能访问该服务地址。如果提示词里的 `deployerCode` 仍是占位文字「在此填入部署者验证码」，助手必须补入真实验证码或有效的 `bootstrapTicket`，否则会返回 403。
   - 助手成功后接口返回一次性 `initialPassword`，助手把登录地址、账号名、密码汇报给你。你立即保存凭据，回到引导页点「助手已完成，去登录」，在登录页输入该密码进入工作台（详见上方「首次建号共用说明」）。
2. **本人手动建号**：
   - 在同一页「部署者验证码」框填入验证码后点击「验证部署者」（`POST /api/auth/bootstrap/deployer-verify`）。服务端校验验证码哈希、有效期与 `instance_id` 后签发一次性 `bootstrapTicket`（默认 10 分钟有效，`WB_BOOTSTRAP_TICKET_TTL_MS` 可调），页面显示「部署者已验证，请选择初始化方式。」。
   - 在「我自己手动填写」区域点「手动创建」，填写账号名、显示名（可选）、密码（**至少 8 位**）与确认密码，点「创建机主账号」。页面携带 `bootstrapTicket` 调用 `POST /api/auth/bootstrap` 创建唯一机主并直接进入工作台，响应不回显密码。
   - 若已点「验证部署者」又想改用助手自动建号：验证后页面已清空验证码输入框，请在复制的提示词中把 `deployerCode` 占位补成真实验证码（或使用仍有效的 `bootstrapTicket` 调接口），也可继续走「手动创建」。
3. **完成与重启规则**：
   - 建号成功即消费验证码与票据，并自动删除自动生成的 `/data/bootstrap-deployer-code.txt`；若 `WB_DEPLOYER_CODE_FILE` 指向可写的外部文件，成功后也会被一并清理（只读文件删除失败会被忽略）。再次初始化或再次用该验证码验证返回 HTTP 409 `already_initialized`。
   - 仍未建号（空库）时重启服务：只要未显式设置有效的 `WB_DEPLOYER_CODE` / `WB_DEPLOYER_CODE_FILE`，就会重新生成随机验证码并覆盖文件，内存中的旧票据同时作废（未固定 `WB_INSTANCE_ID` 时 `instance_id` 也会重新随机生成）。遇到 `410 deployer_code_expired`、`410 bootstrap_ticket_expired` 或刚重启过空库，请重新读取文件里的最新 `code` 再操作；票据过期则在页面重新点「验证部署者」。
   - 已完成建号后重启：不会再生成验证码文件，`GET /api/auth/bootstrap-status` 返回 `needsBootstrap: false`、`state: "initialized"`、`deployerVerificationRequired: false`，原账号密码可正常登录。

> **兼容路径：启动期旧种子自动建号（非默认，慎用）**：在非单机模式（`WB_STANDALONE_DESKTOP` 不为 `1`）显式设置非空 `WB_INIT_ADMIN_USER` 或 `WB_INIT_ADMIN_PASSWORD_FILE` 时，服务会在启动阶段直接建初始 `super_admin` 并跳过部署者验证码文件门禁：用户名取 `WB_INIT_ADMIN_USER`（默认 `admin`），密码优先读取 `WB_INIT_ADMIN_PASSWORD_FILE`；未取得非空密码文件时生成随机密码，并在数据库同级目录写入 `init-admin.txt`（权限 `0600`，含 `username=`、`password=`、`created_at=` 行）。这条路径发生在 HTTP 监听之前、不经过 `agent-setup` 响应：请在本机安全读取凭据，登录响应同样不回显该密码；妥善保存后可手动删除 `init-admin.txt`（库中已有 `super_admin` 时重启不会重新生成文件或改密）。注意服务端启动种子只读取 `WB_INIT_ADMIN_USER` 与 `WB_INIT_ADMIN_PASSWORD_FILE`，**不读取 `WB_INIT_ADMIN_PASSWORD` 明文环境变量**（该变量仅旧版迁移脚本使用，`.env.example` 注释已按现行 `startServer` 口径同步）；只设 `WB_INIT_ADMIN_PASSWORD` 不会触发种子建号，仍会进入部署者验证码门禁。新部署建议优先使用上面的部署者验证码门禁与引导页流程。

**持久卷与挂载边界**（详见 [docs/getting-started.md](docs/getting-started.md) 与 [deploy/compose.v3.example.yaml](deploy/compose.v3.example.yaml)）：

- **必需持久卷**：`/data`（SQLite 数据库 `workbench-v3.sqlite` 与可写新闻缓存 `news-cache/`）和 `/snapshots`（`VACUUM INTO` 快照目录，保留最近 28 份）。
- **可选只读挂载**：`../news-feed/feed:/news:ro`（`NEWS_DIR=/news` 外部 JSON 快照输入）与 `${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro`（`WB_SYNC_FILE=/run/wb-sync/sync.json`）。两者都是只读输入，文件不存在不阻塞启动。开源 0.4.0 已冻结思源同步与外部日历定时同步（调度器对日历返回 `skippedReason: "frozen_in_oss"`，设置页无启用开关），因此 `/run/wb-sync` 与 `WB_SYNC_FILE` 仅作为兼容保留位，**不会触发自动日历同步**；需要导入 Outlook / 飞书 / 系统日历请用「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」（`POST /api/workspace/sync-ical`，导入为只读外部日程并自动去重；需开启「允许直接修改数据」且具备 `event.create` 权限）。注意：**`NEWS_DIR` 非空时新闻采集步骤从该目录导入快照，而不运行内置在线抓取**（源码默认 `NEWS_DIR` 为空即走内置 RSS/Atom/JSON 采集；Compose 模板默认设了 `/news`，若希望使用内置在线采集，请在覆盖配置中把 `NEWS_DIR` 设为空字符串 `""`）。
- **不要挂载宿主源码覆盖 `/app`**：兼容适配模块 `connectors.mjs`、`http-adapters.mjs` 已在镜像构建时烘入 `/app/legacy`（根目录 `app/` 的这两个文件），Compose 模板不挂载任何 `/app` 路径；切勿自行添加任何把宿主源码目录映射到 `/app` 或 `/app/legacy` 的卷挂载，空宿主目录会遮蔽镜像内模块。
- **安全默认值**：容器以非 root `1000:1000` 运行、只读根文件系统、丢弃全部 capabilities、`no-new-privileges`、内存与 CPU 限额。配置文件里零密钥；如启用可选 `agent-worker`（`--profile agent-worker`），模型密钥 `WB_MODEL_KEY` 只传给独立 worker 进程，不进入主服务环境。公网访问请放在 HTTPS 反向代理之后（建议代理层配置登录限速）。

### 3. Windows 轻客户端（连接云服务）

1. 下载 `workbench-cloud-win-x64-setup.exe`（安装版）或 `workbench-cloud-win-x64-portable.exe`（单文件便携版）并运行。
2. 首次打开进入配对页，填入你的云服务地址（如 `https://workbench.example.com`）和在该云端「设置 → 外部助手接入」生成的个人访问令牌（`wba_` 前缀）。
3. 配对令牌通过 **Windows 凭据管理器**加密保管（不落明文配置）；模型密钥与模型调用凭据由连接端本机环境或云端外部 worker 侧各自保管，轻客户端本身不含本地数据库和 API sidecar。断网时的本地操作进入离线队列，联网后按 FIFO 自动回放，冲突项留待人工核对。

### 4. 从源码本机运行（Linux / macOS / Windows）

需要 Node.js `>=22.13.0`。根目录无 `start` 脚本，构建后直接运行打包好的服务端入口：

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
npm ci && npm run build
node apps/api/dist/server.mjs
```

默认监听 `http://127.0.0.1:18097`（`WB_HOST` / `WB_PORT` 可改），默认数据库 `./data/workbench-v3.sqlite`（`WB_DB_PATH` 可改），自动查找 `apps/web/dist`。未显式设置旧种子变量时，源码空库启动默认同样走部署者验证码门禁（验证码文件默认在 `./data/bootstrap-deployer-code.txt`，新建数据目录默认权限 `0700`），打开页面后同样可选「交给 AI 助手自动配置」或「手动创建」；直接 `node` 不会自动读 `.env`，需用 `node --env-file=.env apps/api/dist/server.mjs` 或先导出环境变量。

---

## 首次打开怎么开局

完成机主创建并登录后：

| 起步方式 | 怎么做 |
| --- | --- |
| **直接记正在跟的项目** | 点「新建项目」，选项目类型与阶段模板，填上交付日和下次跟进日。 |
| **导入历史记录** | 去「设置 → 备份与迁移」下载 CSV 模板或选 JSON/CSV 文件，先「预览」预检新增与重复项，再「确认导入」。详见 [docs/migration.md](docs/migration.md)。 |
| **先接上自己的 AI 助手** | 生成专用令牌，导入 `agent-workbench` 技能或配置 CLI，先跑只读盘点，再试提交一条建议卡。 |

---

## 接入个人 AI 助手（Skill + CLI / MCP）

1. **生成访问令牌**：进入「设置 → 外部助手接入」，点「生成密钥」。页面只显示一次明文 `wba_` 令牌（服务端只存 SHA-256 哈希），立即复制到仅本人可读的文件（如 `~/.wb-agent`），不要发进聊天或截图。
2. **安装 Skill（或配置 MCP）**：
   - 支持上传技能 ZIP 的桌面 Agent：上传 Releases 的 `agent-workbench-skill-v3.zip`（或在仓库根目录执行 `npm run build:skill-zip` 生成 `build/agent-workbench-skill-v3.zip`），压缩包内技能名为 `agent-workbench`。WorkBuddy 也可参考 [plugins/workbuddy/README.md](plugins/workbuddy/README.md)。
   - Claude Code / Codex / OpenCode / Hermes 等终端 Agent：直接导入仓库的 `skills/agent-workbench/` 目录（说明见 [skills/agent-workbench/SKILL.md](skills/agent-workbench/SKILL.md)），或运行 OpenCode 适配脚本（[plugins/opencode/README.md](plugins/opencode/README.md)）。
   - 仅支持 MCP 的宿主：使用 `plugins/mcp-bridge/wb-mcp.mjs`（配置示例见 [plugins/mcp-bridge/README.md](plugins/mcp-bridge/README.md)）。
3. **跑一次只读初始化核验**：把下面这段发给你的助手：

> 用 `agent-workbench` 技能连接工作台（令牌在 `~/.wb-agent`，本机地址先用 `~/.workbench/runtime.json` 或 `http://127.0.0.1:18097`），先跑 `status`、`today` 和 `stale`，再把这段会后记录整理成 2 条待办建议用 `propose --dry-run` 预检后提交到待确认建议箱，不要直接改库。

<details>
<summary>常用 wb CLI 命令与参数规则（默认输出 JSON，加 --human 可读）</summary>

- 地址解析顺序：`--url <url>` > 环境变量 `WB_URL` > `WB_RUNTIME_FILE` 或 `~/.workbench/runtime.json` 的 `baseUrl` > `http://127.0.0.1:18097`。
- 令牌解析顺序：`--token-file <path>` > 环境变量 `WB_TOKEN`。CLI 明确拒绝命令行明文 `--token` 参数。

| 命令 | 作用 |
| --- | --- |
| `wb status` / `wb schema` / `wb actions` | 查看状态、版本、写权限模式与动作字段契约 |
| `wb today` / `wb stale` | 今日 TOP 3、到期与等待跟进、本地规则风险预警 |
| `wb projects` / `wb tasks` / `wb events` / `wb inbox` | 只读查询项目、任务、日程与待确认建议（标准 Agent 接口自动排除隔离项目） |
| `wb doc get --project <id> [--task <id>]` | 读取项目或子任务最新 Markdown 文档 |
| `wb propose --file <json> [--dry-run]` | 提交建议卡到「待确认建议」（加 `--dry-run` 只校验不落库） |
| `wb apply --action <name> --file <json> --base-version N` | 直写动作（须令牌与设置同时允许直写，否则返回 403 / 退出码 3） |
| `wb undo --batch-id <batchId>` | 撤销指定变更批次 |
| `wb export --format json --out <backup.json>` | 导出项目、任务与日程 JSON（完整数据库备份请用快照或设置页导出） |

标准预检提示词、完整命令契约与退出码见 [docs/getting-started.md](docs/getting-started.md) 和 [skills/agent-workbench/references/cli-contract.md](skills/agent-workbench/references/cli-contract.md)。

</details>

---

## 安全边界与插件说明

详细设计见 [docs/security.md](docs/security.md) 与 [plugins/README.md](plugins/README.md)：

- **机主与登录鉴权**：首次使用必须建立唯一机主：单机离线引导可交给 AI 助手自动配置（`agent-setup`，201 响应 `initialpassword` 字段一次性交付登录密码，服务端仅存 `scrypt` 哈希）或本人手动创建；服务端/容器默认走部署者验证码/一次性票据门禁，手动创建密码至少 8 位，`agent-setup` 须携带 `deployerCode` 或有效 `bootstrapTicket`。非单机模式下旧种子仅在显式设置 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 时生效，服务端不读取明文 `WB_INIT_ADMIN_PASSWORD`。所有业务接口都要求有效登录会话或令牌，仅 Windows 单机桌面壳在严格回环握手且未启用口令锁时自动登录；会话 Cookie 为 `HttpOnly`、`SameSite=Lax`，非 GET 写请求校验 CSRF 令牌或同源 `Origin`。
- **默认仅建议护栏**：外部助手默认只能提交建议卡（`propose`）；「允许直接修改数据」关闭时，服务端 fail-closed 拦截一切直写（含 `--dry-run` 直写预检）并返回 `403 direct_write_disabled`。令牌还按 `agent:read`、`agent:propose`、`agent:apply`、`widget:rw`、`full` 等 scope 独立限权。
- **项目级隐私隔离与划词守卫**：隔离项目不进入全局 AI 上下文和标准 Agent 读取接口；划词引用在客户端发送前与服务端派发前双重拦截未核实或隔离来源。令牌代表用户身份，请只授权给受信任的本机/个人 Agent 环境并妥善保管。
- **内置模块按需开，思源与外部日历自动同步冻结**：新闻与每日一知内置于后端、通过设置页模块开关按需启用；思源双向同步在 0.4.0 已冻结下线，`plugins/siyuan-sync/` 仅作存档保留；外部日历定时同步同样冻结（调度器返回 `skippedReason: "frozen_in_oss"`，设置页无开关，`/run/wb-sync` 与 `WB_SYNC_FILE` 仅兼容保留且不触发自动同步）。手动导入 Outlook / 飞书 / 系统日历请走「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」（`POST /api/workspace/sync-ical`，需 `event.create` 与直写许可，否则 `403 direct_write_disabled`）。详见 [plugins/README.md](plugins/README.md)。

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
├── scripts/                  # 版本与运行清单校验、Skill ZIP 打包、桌面产物选择与验收测试脚本
├── app/                      # 历史遗留代码；0.4.0 镜像仅烘入 connectors.mjs 与 http-adapters.mjs 两个兼容适配文件
└── docs/                     # 初始化教程、架构导读、迁移、安全说明与截图
```

</details>

## 参与贡献

欢迎通过 **GitHub**（唯一协作与 PR 源站；Gitee 仅作只读镜像）提交 Issue、Discussion、插件扩展、Agent 适配与文档改进：

- [贡献指南](CONTRIBUTING.md) · [英文贡献指南](CONTRIBUTING.en.md) · [架构导读](docs/architecture.md)
- [社区行为准则](CODE_OF_CONDUCT.md) · [安全漏洞私密上报政策](SECURITY.md) · [安全设计说明](docs/security.md)

## License

本项目基于 [Apache-2.0](LICENSE) 协议开源。
