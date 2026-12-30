# 新手与 AI Agent 初始化教程（0.4.0）

本指南对应 **0.4.0** 真实架构与交付形态：前半部分给第一次使用的人（三种交付形态、首次建机主、按需启用模块），后半部分给要接入的 **AI Agent**（Skill + CLI 或 MCP 薄桥的初始化提示词、预检命令、环境变量与报错速查）。

---

## 第一部分：选一种交付形态跑起来

| 形态 | 发行产物 / 入口 | 默认访问地址 | 首次登录 / 建机主方式 |
| --- | --- | --- | --- |
| **Windows 单机桌面版**（安装版 / 便携版） | `workbench-standalone-win-x64-setup.exe` 或 `workbench-standalone-win-x64-portable.zip`（运行 `PersonalWorkbenchStandalone.exe`） | 本机回环自动端口（优先 `127.0.0.1:18097`，占用时换空闲端口），桌面窗口直接打开 | 离线引导页可选「交给 AI 助手自动配置」（`agent-setup` 生成账号与初始密码并汇报）或「我自己手动填写 → 手动创建」唯一机主账号（无需部署者验证码）；手动密码可选（至少 6 位），留空默认本机回环免密 |
| **云服务 Docker Compose** | `deploy/compose.v3.example.yaml` + 根目录 `Dockerfile`；或镜像 `ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0` | `http://127.0.0.1:18088/`（宿主端口可用 `WB_PUBLISHED_PORT` 改） | 默认走部署者验证码门禁（自动生成 `/data/bootstrap-deployer-code.txt`）；引导页可交给 AI 助手自动建号（`agent-setup` 请求带 `deployerCode` 或 `bootstrapTicket`）或手动建号（先验证部署者再创建，密码至少 8 位） |
| **Windows 轻客户端**（cloud-thin） | `workbench-cloud-win-x64-setup.exe` 或 `workbench-cloud-win-x64-portable.exe` | 连接你已有的云服务地址 | 输入云服务地址 + 在云端生成的个人访问令牌（`wba_`）配对登录 |
| **源码本机运行** | 仓库根目录执行 `node apps/api/dist/server.mjs` | `http://127.0.0.1:18097/` | 未显式设置旧种子变量时同云服务：读取 `./data/bootstrap-deployer-code.txt` 走部署者验证码门禁，再在引导页交由助手自动建号或手动创建 |

> 安全前提：0.4.0 服务端在空库时必须完成机主初始化，不存在「未登录裸奔进后台」。`GET /health` 是公开健康检查（返回 `{"ok":true}`），业务接口（如 `/api/actions`）未登录返回 `401`。默认空库启动不会预建管理员，也不会生成旧版 `init-admin.txt`；只有显式设置兼容种子变量 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 时才走启动期建号（见下文「启动期旧种子自动建号」）。初始化完成后所有业务接口都要求有效登录会话或令牌。详细鉴权说明见 [security.md](security.md)。

### 1. Windows 单机桌面版（内置运行资源、离线建机主）

1. **安装或解压**：
   - 安装版：运行 `workbench-standalone-win-x64-setup.exe`（当前用户安装，无需管理员权限）。
   - 便携版：把 `workbench-standalone-win-x64-portable.zip` 完整解压到固定目录，双击 `PersonalWorkbenchStandalone.exe`（不要单独把 exe 拷出 `resources/` 目录）。
   - 两者都内置了官方 Node.js `22.24.0`（`node.exe`）、后端单文件 `server.mjs` 与 `schema.sql`、前端静态文件、CLI（`cli/wb.mjs`）、MCP 薄桥和完整的 `skills/agent-workbench/` 技能包，无需在电脑上预装 Node 或 Python。
   - 关于 WebView2：安装器对 WebView2 使用内置引导下载器。电脑已有 WebView2 运行时可离线完成；若系统缺少 WebView2，安装阶段需联网下载一次。
2. **离线创建机主号**：首次打开空库直接进入引导页（`state: "needs_bootstrap"`，无需部署者验证码），二选一：
   - **交给 AI 助手自动配置（推荐）**：复制引导页提示词发给信任的 AI 助手，助手调用 `POST /api/auth/bootstrap/agent-setup`（单机无需 `deployerCode`）一次创建唯一机主并完成基础偏好配置。省略 `password` 或传 `generatePassword: true` 时由服务端生成高熵强随机密码，也可传本人认可的指定密码（至少 6 位、最长 200 位）；默认关闭新闻与每日一知。成功 201 响应在 `initialPassword` 字段交付本次登录密码（自动生成时 `passwordGenerated: true`，指定密码时该字段同样携带该密码）与 `credentialsNote`，仅此一次响应返回；服务端只存 `scrypt` 哈希，后续响应不再回显。助手按提示把登录地址、账号名和密码原样完整汇报给本人；本人保存后回引导页点「助手已完成，去登录」，在登录页输入该密码进入工作台。请仅使用可信的本机/私有助手，助手宿主对话记录仍可能留存消息，必要时登录后用 `POST /api/auth/change-password` 改密。
   - **我自己手动填写 → 手动创建**：点「手动创建」，本人填写账号名、显示名（可选）和密码（可选，至少 6 位并二次确认；也可留空密码），按需勾选「重启时需要输入口令解锁」，再点「创建机主账号」直接进入工作台，创建响应不回显密码。留空密码会生成本机随机内部凭据，默认在本机回环免密直进；勾选口令锁后重启需输入口令解锁。
   - 机主身份与账号绑定固定。引导页同时说明：**「每日一知」和「新闻」首次默认关闭**，可在进系统后到「设置」按需开启。
3. **数据与本地发现文件**：
   - SQLite 数据库优先放在程序目录下的 `data\workbench-v3.sqlite`（便携包自带 `data\` 目录）；若程序目录不可写，自动改用系统应用数据目录下的 `data\workbench-v3.sqlite`。备份便携版时连同 exe、`resources/` 与 `data/` 一起处理（最稳妥是退出程序后备份 `data\`）。
   - 桌面壳在 `~/.workbench/runtime.json` 写入本机 `baseUrl`，供 `wb` CLI 与 MCP 薄桥自动发现端口；服务仅监听 `127.0.0.1`，通过双随机密钥与桌面壳握手，关闭窗口退出托盘时会优雅关闭后端并做 WAL 归档。
4. **单机版外部任务边界**：单机版由桌面壳固定以 `WB_STANDALONE_DESKTOP=1` 与 `WB_NEWS_DELIVERY=disabled` 运行，因此外部新闻拉取与每日一知模型生成（无论后台调度还是页面手动刷新/生成）都会返回隔离模式跳过提示。右侧助手在本机可用：到「设置 → 外部助手接入 → 连接本机 Agent」选择本机 Claude Code CLI、本机 Codex CLI、本机 OpenCode CLI（复用各 CLI 自身登录态，提示词走 stdin）或本机/内网 OpenAI 兼容网关。

### 2. 云服务 Docker Compose 部署

Compose 模板为 [../deploy/compose.v3.example.yaml](../deploy/compose.v3.example.yaml)，Compose 服务名为 `workbench-v3`，本地镜像名为 `personal-workbench-v3:local`。镜像构建文件使用**仓库根目录的 `Dockerfile`**。

**启动方式 A — 仓库内构建镜像**

`Dockerfile` 复制的是已构建产物（`apps/api/dist/server.mjs`、`apps/web/dist` 等），干净克隆后必须先在本机执行构建：

```bash
npm ci && npm run build
docker compose -f deploy/compose.v3.example.yaml up -d --build

# 可选：Docker Hub 不可达但本机已有兼容 Node 22 镜像时
WB_BASE_IMAGE=<本地Node22基础镜像> docker compose -f deploy/compose.v3.example.yaml up -d --build
```

**启动方式 B — 使用已构建好的镜像（无需源码目录）**

镜像已内置 `server.mjs`、前端静态文件、CLI、Skill、MCP 薄桥和兼容适配模块。你可以用 Releases/CI 推送的镜像，也可以用自己提前构建好的本地镜像：

```bash
# 使用发布镜像（linux/amd64 与 linux/arm64）并映射为 Compose 默认本地镜像名
docker pull ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
docker tag ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0 personal-workbench-v3:local

# 把 deploy/compose.v3.example.yaml 单独复制到一个空部署目录，执行（不要加 --build）：
docker compose -f compose.v3.example.yaml up -d --no-build
```

如果不使用 Compose，直接 `docker run` 也能完整运行（镜像已设好 `WB_HOST`、`WB_PORT`、`WB_DB_PATH`、`WB_STATIC_DIR`、`WB_BACKUP_DIR` 等环境变量）：

```bash
docker run -d --name workbench \
  -p 127.0.0.1:18088:8080 \
  -v wb-data:/data -v wb-snapshots:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
```

**首次部署：部署者验证码 +（助手自动或本人手动）创建唯一机主号**

默认未显式设置旧种子变量 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 时，空库启动不会预建管理员，而是开启部署者验证码门禁：

1. 未能从 `WB_DEPLOYER_CODE` 或现有 `WB_DEPLOYER_CODE_FILE` 取得非空验证码时，启动自动生成 `wbdep_` 前缀随机验证码，以 `0600` 权限写入容器内 `/data/bootstrap-deployer-code.txt`（文件含 `instance_id`、`code`、`expires_at` 三行；日志只打印文件路径，不打印验证码明文）。默认有效期 15 分钟（`WB_DEPLOYER_CODE_TTL_MS`，毫秒）；也可自行设置 `WB_DEPLOYER_CODE` 为高强度随机串，或用 `WB_DEPLOYER_CODE_FILE` 指定已有验证码文件（显式取得有效验证码时不生成默认文件；可写的外部验证码文件在建号成功后也会被清理）。
2. 在部署者本人终端读取验证码（不要把验证码发给不可信第三方）：

   ```bash
   docker compose -f deploy/compose.v3.example.yaml exec workbench-v3 cat /data/bootstrap-deployer-code.txt
   ```

3. 浏览器打开 `http://127.0.0.1:18088/`（Compose 默认只绑定宿主机 `127.0.0.1`；远程部署可用 SSH 隧道或 HTTPS 反向代理访问），按所选入口继续：
   - **助手自动建号（推荐）**：先在首屏下方「部署者验证码」输入框粘贴 `code=` 后的值，上方「给 AI 助手的提示词」会自动带上该 `deployerCode`（页面提示「先在下方填入部署者验证码，提示词会自动带上」）。点「一键复制提示词」发给助手调用 `POST <Origin>/api/auth/bootstrap/agent-setup`（**无需先点「验证部署者」**；请确保助手执行环境能访问该地址；若提示词里的 `deployerCode` 仍是占位文字，助手必须补入真实验证码或有效 `bootstrapTicket`，否则返回 403）。成功 201 响应在 `initialPassword` 字段交付本次登录密码（自动生成时 `passwordGenerated: true`，也可指定至少 8 位强密码且同样在该字段返回）与 `credentialsNote`，仅此一次响应返回；服务端只存 `scrypt` 哈希，状态、登录、`/api/auth/me` 等后续响应不回显初始密码，建号/登录/重启的云端服务端日志不打印密码或验证码明文。助手把登录地址、账号名和密码原样完整汇报给本人，本人保存后回引导页点「助手已完成，去登录」，在个人版默认「访问密码」单密码框输入该密码（或点「使用其他账号登录」同时填账号名与密码）进入工作台。
   - **本人手动建号**：在同一页「部署者验证码」框填入验证码后点击「验证部署者」（`POST /api/auth/bootstrap/deployer-verify`）。服务端校验 `instance_id`、有效期和验证码哈希后签发一次性 `bootstrapTicket`（默认 10 分钟有效，`WB_BOOTSTRAP_TICKET_TTL_MS` 可调），页面显示「部署者已验证，请选择初始化方式。」。在「我自己手动填写」区域点「手动创建」，填写账号名、显示名（可选）、密码（**至少 8 位**且两次一致）提交，携带 `bootstrapTicket` 调用 `POST /api/auth/bootstrap`（`via: "manual"`）创建唯一 `super_admin` 机主并直接进入工作台，响应不回显密码。若已点「验证部署者」后想改用助手自动建号，验证后页面已清空验证码输入框，请在复制的提示词中把 `deployerCode` 占位补成真实验证码（或使用仍有效的 `bootstrapTicket` 调接口），也可继续手动创建。
4. 建号成功即消费票据和验证码，并**自动删除**自动生成的 `/data/bootstrap-deployer-code.txt`。两条入口都在 `BEGIN IMMEDIATE` 事务内复查无用户/无 `super_admin` 后创建唯一机主；之后再次调用 `POST /api/auth/bootstrap`、`POST /api/auth/bootstrap/agent-setup` 或再次用该验证码验证均返回 HTTP 409 `already_initialized`，不会覆盖原账号，直接登录即可。
5. **注意重启时效**：只要库还是空的，只要未显式设置有效的 `WB_DEPLOYER_CODE` / `WB_DEPLOYER_CODE_FILE`，服务重启会重新生成随机验证码并覆盖上述文件，内存中的旧票据同时作废（未固定 `WB_INSTANCE_ID` 时 `instance_id` 也会重新随机生成）。因此若遇 `410 deployer_code_expired`、`410 bootstrap_ticket_expired`、重启过空库或票据过期，请**重新读取文件里的最新验证码**再操作；票据过期则重新点「验证部署者」领取新票。
6. 已完成建号后重启：不会再生成验证码文件，`GET /api/auth/bootstrap-status` 返回 `needsBootstrap: false`、`state: "initialized"`、`deployerVerificationRequired: false`，SQLite 中的机主保留，用原账号密码可正常登录。

> **兼容路径：启动期旧种子自动建号（非默认，慎用）**：在非单机模式（`WB_STANDALONE_DESKTOP` 不为 `1`）显式设置非空 `WB_INIT_ADMIN_USER` 或 `WB_INIT_ADMIN_PASSWORD_FILE` 时，服务会在启动阶段直接创建初始 `super_admin` 并跳过部署者验证码门禁：用户名取 `WB_INIT_ADMIN_USER`（默认 `admin`），密码优先读取 `WB_INIT_ADMIN_PASSWORD_FILE`；未取得非空密码文件时生成随机密码，并在数据库同级目录写入 `init-admin.txt`（权限 `0600`，含 `username=`、`password=`、`created_at=` 行）。这条路径发生在 HTTP 监听之前、不经过 `agent-setup` 响应；请在本机安全读取凭据，登录响应同样不回显该密码；妥善保存后可手动删除 `init-admin.txt`（库中已有 `super_admin` 时重启不会重新生成文件或改密）。注意服务端启动种子只读取 `WB_INIT_ADMIN_USER` 与 `WB_INIT_ADMIN_PASSWORD_FILE`，**不读取 `WB_INIT_ADMIN_PASSWORD` 明文环境变量**（该变量仅旧版迁移脚本使用）；只设 `WB_INIT_ADMIN_PASSWORD` 不会触发启动种子建号，仍会进入部署者验证码门禁。新部署建议优先使用上面的部署者验证码门禁与引导页流程。

**数据卷、只读挂载与容器边界**

| 容器路径 | Compose 默认映射 | 用途与注意 |
| --- | --- | --- |
| `/data` | 命名卷 `wb_v3_data:/data`（可写） | 唯一必需的持久状态：SQLite 库 `/data/workbench-v3.sqlite` 与新闻可写缓存 `/data/news-cache`（含 `sources/`、`images/` 与自定义源 `news-sources.json`） |
| `/snapshots` | 命名卷 `wb_v3_snapshots:/snapshots`（可写） | `WB_BACKUP_DIR=/snapshots`：启动时立即做一次、之后每 6 小时用 `VACUUM INTO` 生成原子快照 `wb-<时间戳>.sqlite`，保留最新 28 份 |
| `/news` | `../news-feed/feed:/news:ro`（只读） | 可选外部 JSON 快照目录（`NEWS_DIR=/news`）。注意：**`NEWS_DIR` 非空时采集步骤改为读取该目录快照，不再运行内置在线抓取**。若要用内置 RSS/Atom/JSON 在线采集，请设 `NEWS_DIR` 为空字符串并去掉/忽略 `/news` 输入 |
| `/run/wb-sync` | `${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro`（只读） | 兼容保留的只读挂载（`WB_SYNC_FILE=/run/wb-sync/sync.json`）。开源 0.4.0 已冻结思源同步与外部日历定时同步（调度器对日历返回 `skippedReason: "frozen_in_oss"`，无启用开关），该挂载**不会触发自动日历同步**；手动导入请用「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」 |

- **严禁挂载宿主源码到 `/app`**：根目录 `Dockerfile` 已把 `app/connectors.mjs` 与 `app/http-adapters.mjs` 两个兼容适配文件烘入镜像 `/app/legacy`，`apps/web/dist` 烘入 `/app/web`。Compose 不含任何 `/app` 绑定挂载；切勿自行把宿主源码目录绑定挂载到 `/app` 或 `/app/legacy`，空目录会遮蔽镜像内模块导致运行失败。
- **目录属主**：容器以 `1000:1000` 非 root 运行且根文件系统只读。若自定义宿主 bind mount 目录，请提前用宿主普通用户建好目录并保证 `1000` 可读写对应可写目录（只读目录需可读）。
- **公网/反向代理**：默认端口只发布在 `127.0.0.1`。对外提供服务请置于 HTTPS 反向代理之后，并把公开源填到 `WB_PUBLIC_ORIGIN`（如 `https://workbench.example.com`）。服务端信任 `X-Forwarded-Proto` 判定 HTTPS Cookie `Secure` 标志；服务端未内置登录限速器，公网暴露请在反代或网关层配置访问限速。Compose 默认根文件系统只读、丢弃全部 capabilities、`no-new-privileges`、内存上限 480 MB、CPU 配额 0.85。
- **密钥放置**：`WB_RELAY_AGENT_TOKEN` 等敏感值放进部署目录下未跟踪的 `.env`（Compose 会自动读取 `.env` 做变量插值，`.gitignore` 已忽略 `.env`）或宿主环境变量，切勿写进 Compose 模板本身。

### 3. Windows 轻客户端（连接云服务）

1. 运行 `workbench-cloud-win-x64-setup.exe` 或双击便携版 `workbench-cloud-win-x64-portable.exe`。轻客户端不捆绑本地后端和 SQLite，所有业务读写都连远端云服务。
2. 先在云服务的网页「设置 → 外部助手接入」生成个人访问令牌（或专用 `widget:rw` 令牌），然后在轻客户端首次配对页输入**云服务地址**和**访问令牌**完成配对登录。
3. **凭据与模型密钥保管**：配对令牌写入 **Windows 凭据管理器**（系统 keyring），不写明文配置；模型密钥不在轻客户端保存，由云服务连接的 Agent 侧或独立 worker 侧各自持有。
4. **悬浮窗与离线队列**：
   - 展开尺寸 `384×584`、收起悬浮球 `76×76`，无边框透明窗口；支持图钉置顶、拖拽、关闭主窗口驻留托盘。
   - 全局快捷键：`Alt+Shift+W` 显示/隐藏悬浮待办，`Alt+Shift+V` 极速语音捕获；托盘菜单可切换当前用户开机自启（Windows 仅写 HKCU，管理员会话亦不触碰 HKLM，不弹 UAC）。
   - 「本周待办」按周一至周日真实日期分桶显示本周任务与「本周进度」，「今日日程」显示当天时间轴。
   - 断网时勾选完成、新建任务/日程/闪念会带幂等键与版本号进入本地 FIFO 队列，联网自动回放；遇到 409 或业务 4xx 会标记为需人工处理，不会谎报已合并。

### 4. 从源码本机运行（无 Docker）

前置：Node.js `>=22.13.0`。根目录 `package.json` 没有 `start` 脚本，请按下面方式构建并直接运行：

```bash
npm ci
npm run build                 # 先构建 web，再打包 api 到 apps/api/dist/server.mjs 并复制 schema.sql
node apps/api/dist/server.mjs # 或带环境文件：node --env-file=.env apps/api/dist/server.mjs
```

默认监听 `127.0.0.1:18097`（`WB_HOST`/`WB_PORT` 修改），数据库默认 `./data/workbench-v3.sqlite`（`WB_DB_PATH` 修改）。**直接 `node` 运行不会自动读取 `.env` 文件**：本地源码运行请显式加 `--env-file=.env`，或先在 shell 中 `export` / 设置环境变量。未显式设置旧种子变量时，空库首次启动默认走部署者验证码门禁，在 `./data/bootstrap-deployer-code.txt` 生成验证码（新建数据目录默认 `0700`，用法同 Docker），引导页可选「交给 AI 助手自动配置」或「手动创建」；若显式设置 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE`，则走前文启动期旧种子兼容路径。

---

## 第二部分：按需开启「新闻推送」与「每日一知」

两项模块都已内置于 0.4.0 后端与前端，**首次建机主时默认关闭**，在「设置」页即改即存：

| 开关（设置页原文） | 开关旁额度说明（设置页原文） | 关闭时的行为 |
| --- | --- | --- |
| 「显示新闻」 | 「每篇新闻摘要调用一次助手，会占用助手额度；采集和阅读不消耗。」 | 侧栏不显示新闻入口（若正在该页自动切回今日），`/api/news/*` 业务读取返回 403；后台不做 AI 概述（`module_disabled`，零模型调用） |
| 「显示每日一知」 | 「每天最多生成 4 张学习卡片，每张调用一次助手，会占用助手额度。」 | 侧栏不显示每日一知入口，`/api/learning/*` 返回 403；后台跳过卡片生成（`module_disabled`，不调用模型） |

模型生成类功能（概述、卡片、追问、对话）还需要助手通道在线（已配置本机 Agent 桥接或有在线 Relay worker）且当前账号具备对话权限。记得上一条约束：**Windows 单机桌面版默认隔离模式会直接跳过外部新闻拉取与每日一知模型生成**，下面两段采集与生成行为适用于云端 Docker / 服务器源码实例。

- **新闻内置采集与缓存**：后端 `server.mjs` 自带跨平台 TypeScript 采集解析器（支持 RSS / Atom / JSON 以及 HTML 等格式），不依赖本机 Python。默认可写缓存目录为 `WB_NEWS_CACHE_DIR`（默认 `<数据库目录>/news-cache`）。内置默认公开源可在缓存目录的 `news-sources.json` 中调整（`defaults: false` 关闭默认源列表、`sources` 数组自定义源、单源 `enabled: false` 停用），设 `WB_NEWS_BUILTIN_SOURCES=0`（或 `false`/`off`）可关闭内置采集。若 `NEWS_DIR` 非空，则改为从该目录导入只读 JSON 快照。开启模块后，AI 自动概述在北京时间 `10:00–16:59` 窗口执行，每日自动概述上限 100 篇（每批 5 篇），也可手动刷新。
- **正文划线摘录、批注与知识库草稿**：在新闻详情正文选中文字可保存「摘录正文」与可选批注（存于服务端，单篇最多 100 条摘录，可删除）。点「存入 Obsidian」会打开「存入知识库草稿」弹窗生成 Markdown 草稿，可编辑后点「确认归档」——**不会直接改动正式 Obsidian 库**，而是原子写入服务端本地草稿目录 `WB_VAULT_DRAFT_DIR`（默认 `<数据库目录>/vault-drafts`，文件权限 `0600`），确认后可在界面查看已存草稿。
- **每日一知严格 3 题、来源校验与分卡进度**：每张有效卡片必须恰好 3 道自测题（每题 ≥2 个不重复选项、合法答案下标和非空解析，非 3 题直接判无效），并带非空明确 `source` 来源（界面展示来源链接）。一天多篇卡片在详情页顶部切换，每篇拥有独立进度（答题、批注、收藏、跳过、评分）互不串卡；「追问」会绑定具体卡片唯一键与原文快照，写回前二次核对来源未变，若原文已更新或目标歧义则返回 409 并保留已有进度。开启模块且北京时间 ≥10:00 后可在窗口内自动生成，也可点「立即生成」/「立即重试」（重复触发自动去重）。

### 日历：开源版冻结外部自动同步，保留手动 `.ics` 导入

- **自动同步冻结范围**：开源 0.4.0 已在调度器中冻结外部日历定时同步（同步 tick 返回 `executed: false`、`skippedReason: "frozen_in_oss"`），「设置」页不再提供「服务端日历文件同步 / 外部日历定时同步」开关；Compose 保留的只读 `/run/wb-sync` 挂载与 `WB_SYNC_FILE` 环境变量不会触发自动日历同步，思源同步同样冻结不启用。底层 `runExternalCalendarSyncTick` 仅作为后续版本恢复预留，本版调度器不调用它，也不会读取 `WB_SYNC_FILE` 执行自动日历导入。
- **手动导入（Outlook / 飞书 / 系统日历）**：打开「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」，把从系统日历、Outlook 或飞书日历导出的 `.ics` 文本粘贴到文本框后点「导入日历」。该操作调用 `POST /api/workspace/sync-ical`，把事件作为只读外部日程导入并自动去重（返回 `imported` / `deduped` 计数）。需当前账号具备 `event.create` 权限且已开启「设置 → 外部助手接入 → 允许直接修改数据」（凭证直写许可，默认关闭，否则返回 403 `direct_write_disabled`）；这是手动一次性粘贴导入，不是订阅链接或后台定时同步。

---

## 第三部分：接入你的 AI Agent（Skill + CLI / MCP）

工作台不绑定特定 Agent。支持命令行的 Agent 用零依赖单文件 CLI，只能走 MCP 的宿主用 stdio MCP 薄桥，两者共用服务端同一套权限与写入护栏。

1. **生成访问令牌**：打开「设置 → 外部助手接入」，点「生成密钥」。页面只显示一次 `wba_` 明文令牌（服务端仅存 SHA-256 哈希），保存到仅本人可读文件（如 `~/.wb-agent`；Windows 为 `%USERPROFILE%\.wb-agent`）。
   - 设置页「生成密钥」默认携带 `agent:read`、`agent:apply`、`widget:rw` scope，并把令牌级直写许可（`allowDirectWrite`）绑定到「允许直接修改数据」开关。**该开关默认关闭**——关闭时即使令牌带 `agent:apply` scope，服务端仍 fail-closed 拒绝一切直写（返回 `403 direct_write_disabled`），只允许读取和 `propose` 提建议。
   - 若要为外部同步脚本单独签发纯只读令牌（仅 `agent:read` scope），可用已有 `full` 令牌执行 `wb settings token-create --name sync-readonly --scopes agent:read`（`--direct-write` 默认 `false`），并用 `wb settings token-revoke <id>` 随时吊销。
2. **安装 Skill 或 MCP 薄桥**：
   - **技能 ZIP 上传**：Releases 下载 `agent-workbench-skill-v3.zip`，或在仓库根目录运行 `npm run build:skill-zip` 生成 `build/agent-workbench-skill-v3.zip`（包内顶层目录固定为 `agent-workbench/`，含 `SKILL.md`、CLI 脚本 `<技能目录>/scripts/wb.mjs`、参考文档目录与 MCP 薄桥文件）。运行中的实例也提供 `GET /api/agent/skill-bundle?format=zip` 下载同一份技能包。
   - **WorkBuddy**：在「技能 / Skills」界面上传上述 ZIP 并确认技能名 `agent-workbench`，或用脚本安装到用户目录（详见 [../plugins/workbuddy/README.md](../plugins/workbuddy/README.md)）。
   - **Claude Code / Codex / Hermes 等**：直接加载仓库目录 `skills/agent-workbench/`（入口 [../skills/agent-workbench/SKILL.md](../skills/agent-workbench/SKILL.md)）。
   - **OpenCode**：直接导入技能目录，或运行安装脚本装技能与斜杠命令（见 [../plugins/opencode/README.md](../plugins/opencode/README.md)）。
   - **MCP 客户端**：配置 stdio 命令 `node plugins/mcp-bridge/wb-mcp.mjs`（技能 ZIP 内对应路径为 `<技能目录>/plugins/wb-mcp.mjs`），支持 NDJSON 与 `Content-Length` 两种帧格式，暴露 10 个工具（`wb_status`、`wb_today`、`wb_projects`、`wb_tasks`、`wb_events`、`wb_inbox`、`wb_propose`、`wb_apply`、`wb_undo`、`wb_schema`），细节见 [../plugins/mcp-bridge/README.md](../plugins/mcp-bridge/README.md)。
   - 单机桌面版若把 Skill 单独装到用户目录，需确保本机有 Node.js 22+ 来运行技能目录里的 CLI 脚本；也可用单机版 `resources/` 内置的 `node.exe` 执行。

### 可直接发给 Agent 的初始化提示词

把尖括号内容换成实际路径后发给你的 Agent（技能名是 `agent-workbench`）：

```text
请加载 agent-workbench 技能，帮我初始化并检查我的 Personal Workbench 0.4.0：
1. 工作台地址：优先读 ~/.workbench/runtime.json 的 baseUrl；没有则用 http://127.0.0.1:18097（若为云服务，用我提供的 HTTPS 地址）
2. CLI 路径：<仓库内 cli/wb.mjs 或 skills/agent-workbench/scripts/wb.mjs 的绝对路径，也可用 node <脚本路径> 调用>
3. 令牌文件路径：<如 ~/.wb-agent>；令牌只通过 --token-file 或环境变量 WB_TOKEN 传入，绝不打印令牌原文，绝不用 --token 明文参数
4. 依次执行 status、schema、today、stale，告诉我当前版本、直写是否开启、今日重点和风险预警
5. 用 propose --dry-run 演练一条测试建议（不要真实落库），确认返回 ok 后汇报结果
```

### Agent 标准初始化检查序列（Preflight）

```bash
# 地址与令牌（--url / WB_URL 优先于 runtime.json；--token-file 优先于 WB_TOKEN）
export WB_URL="http://127.0.0.1:18097"   # 单机桌面版通常可省略 WB_URL，自动读 ~/.workbench/runtime.json
TOKEN_FILE="$HOME/.wb-agent"
WB="node skills/agent-workbench/scripts/wb.mjs"   # 也可写 node cli/wb.mjs

# 1. 连通性、版本（0.4.0）与权限模式（directWriteEnabled 等）
$WB status --token-file "$TOKEN_FILE"

# 2. 数据结构与动作契约（避免猜字段）
$WB schema --token-file "$TOKEN_FILE"
$WB actions --token-file "$TOKEN_FILE"

# 3. 只读盘点今日与风险（标准 /api/agent/* 接口自动排除隐私隔离项目）
$WB today --token-file "$TOKEN_FILE"
$WB stale --token-file "$TOKEN_FILE"

# 4. 演练建议提交流程（dry-run 在事务内执行真实校验后回滚，不写库）
$WB propose --token-file "$TOKEN_FILE" --dry-run --file ./sample-proposal.json
```

`sample-proposal.json` 最小示例（`priority` 取值为 `高`/`中`/`低`；`projectId` 可选，建议先用 `wb projects` 查到目标项目 ID 后填进 `payload.projectId`）：

```json
{
  "suggestions": [
    {
      "targetAction": "task.create",
      "summaryZh": "跟进示例方案评审时间",
      "payload": {
        "title": "与接口人确认下周方案评审时间",
        "priority": "中",
        "dueDate": "2026-12-31"
      }
    }
  ]
}
```

### Agent 必须遵守的边界

1. **令牌只走 `WB_TOKEN` 或 `--token-file`**：CLI 对明文 `--token` 直接报错退出（退出码 2）。不要在对话、日志或提交记录里输出令牌。
2. **默认 `propose`，不越权直写**：`status` 返回 `directWriteEnabled: true` 且用户明确要求直写时，才可用 `wb apply` / `wb doc put`；遇到 `403 direct_write_disabled`（退出码 3）立即改用 `propose` 或告知用户。直写即使加 `--dry-run` 也会先校验直写许可。
3. **带版本号处理并发**：直写与 `doc put` 携带 `--base-version`（或载荷内 `baseVersion`）；遇退出码 4（HTTP 409）先重读最新版本，通过服务端/前端冲突流程合并，不要盲覆盖。
4. **尊重隐私隔离**：`ai_scope_policy = 'isolated'` 的项目不会出现在标准 `/api/agent/*` 列表、导出与 `/doc` 读取中；遇到 403/404 如实说明不可见，不要换接口绕过探测。改期或调整关键排期前建议先跑 `wb impact` 与 `wb context` 做影响预检。

> 命令可用性提醒：以 `wb help` 和 `skills/agent-workbench/references/cli-contract.md` 为准。`wb import` 指向的 `/api/agent/import` 在当前服务端未注册，`wb export --format markdown` 所需的 `files` 字段也不由 `/api/agent/export` 返回；**批量导入请用网页「设置 → 备份与迁移」的预检导入**（见 [migration.md](migration.md)），CLI 导出请用 `wb export --format json --out <file>`。命令退出码：`0` 成功、`2` 参数/用法或普通 4xx 校验错误（含 422）、`3` 认证/权限错误（HTTP 401/403）、`4` 版本冲突（HTTP 409）、`5` 网络或服务端 5xx 错误。完整契约见 [../skills/agent-workbench/references/cli-contract.md](../skills/agent-workbench/references/cli-contract.md)。

---

## 第四部分：环境变量与模型通道配置

0.4.0 服务端（`apps/api/src`）只读取自身定义的 `WB_*` 环境变量，监听地址与端口统一使用 `WB_HOST` / `WB_PORT`；旧版服务使用的其他网络、口令或插件开关变量不会被 0.4.0 后端读取。常见真实生效变量如下：

| 分类 | 变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **监听与路径** | `WB_HOST` / `WB_PORT` | `127.0.0.1` / `18097`（Docker 镜像内设为 `0.0.0.0` / `8080`） | 监听地址与端口；对外暴露请配 HTTPS 反代 |
| | `WB_DB_PATH` | `./data/workbench-v3.sqlite`（Docker 为 `/data/workbench-v3.sqlite`） | SQLite 数据库路径（WAL 模式） |
| | `WB_STATIC_DIR` | 自动查找 `apps/web/dist`（Docker 为 `/app/web`） | 前端静态资源目录 |
| | `WB_PUBLIC_ORIGIN` | 空 | 公开访问源（如 `https://workbench.example.com`），用于生成可信链接 |
| | `WB_EDITION` | `personal` | 版本模式（默认个人版） |
| **快照与新闻** | `WB_BACKUP_DIR` / `WB_SNAPSHOT_DIR` | 未设置不启用（Compose 设为 `/snapshots`） | SQLite `VACUUM INTO` 快照目录（启动即跑 + 每 6 小时，保留 28 份） |
| | `WB_NEWS_CACHE_DIR` | `<WB_DB_PATH 所在目录>/news-cache`（Docker 即 `/data/news-cache`） | 内置新闻可写缓存与 `news-sources.json` 所在目录 |
| | `NEWS_DIR` | 空（Dockerfile/Compose 设为 `/news`） | 外部 JSON 快照目录；非空时替代内置在线抓取 |
| | `WB_NEWS_BUILTIN_SOURCES` | 开 | 设 `0`/`false`/`off`/`disabled`/`no` 关闭内置在线采集 |
| | `WB_NEWS_DELIVERY` | 源码未设（Compose 默认 `enabled`） | 设为 `disabled` 时整个新闻队列 tick 与手动刷新返回 `external_disabled`（单机桌面版即由桌面壳设为 `disabled`） |
| | `WB_VAULT_DRAFT_DIR` | `<WB_DB_PATH 所在目录>/vault-drafts` | 新闻/学习「确认归档」后 Markdown 草稿落盘目录（非正式 Obsidian 库） |
| **首次建机门禁** | `WB_DEPLOYER_CODE` / `WB_DEPLOYER_CODE_FILE` | 空（自动生成并写 `bootstrap-deployer-code.txt`） | 自定义部署者验证码明文或存放文件路径；未能从二者取得非空值时自动生成默认验证码文件 |
| | `WB_DEPLOYER_CODE_TTL_MS` / `WB_BOOTSTRAP_TICKET_TTL_MS` | `900000` / `600000` | 部署者验证码有效期（默认 15 分钟）与建票有效期（默认 10 分钟），单位毫秒 |
| | `WB_INSTANCE_ID` | 每次启动随机 `inst_…` | 实例标识；设置后跨重启保持同一 `instance_id`（空库重启仍会刷新验证码并使旧票据失效） |
| **启动种子兼容** | `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` | 未设置（不启用兼容路径） | 非单机模式显式设置任一项非空时，启动期直接建初始 `super_admin` 并跳过部署者门禁；未取得非空密码文件时生成随机密码并写 `<数据库目录>/init-admin.txt`（`0600`）。服务端启动种子不读取明文 `WB_INIT_ADMIN_PASSWORD`（仅旧版迁移脚本使用） |
| **Relay 与外部 worker** | `WB_RELAY_HOST` / `WB_RELAY_PORT` | `127.0.0.1` / 空（单端口模式） | 设置 `WB_RELAY_PORT`（须不同于 `WB_PORT`）可启用独立内部 Relay 监听端口 |
| | `WB_RELAY_AGENT_TOKEN` | 空 | Relay worker 注册鉴权 Bearer 令牌（用未跟踪 `.env` 或环境注入） |
| **兼容适配输入** | `WB_LEGACY_APP_DIR` | 镜像为 `/app/legacy` | 镜像内烘入的 `connectors.mjs` / `http-adapters.mjs` 目录；不要绑定挂载宿主源码覆盖 |
| **兼容保留（0.4.0 冻结）** | `WB_SYNC_FILE` / `WB_SYNC_HOST_DIR` | Compose 设 `WB_SYNC_FILE=/run/wb-sync/sync.json`；`WB_SYNC_HOST_DIR` 默认 `../news-feed/wb-sync` | 只读 `/run/wb-sync` 挂载兼容位；开源 0.4.0 不触发外部日历定时同步（`frozen_in_oss`）且思源同步冻结，手动日历请用设置页 `.ics` 导入 |

### 启用模型对话：本机桥接或独立 Relay worker

右侧助手、学习卡片与新闻概述都通过统一 Relay/本机桥接接口调用模型，模型密钥不进工作台服务端聊天主链路：

- **本机桥接（适合单机桌面版或有 Node 的服务器）**：在「设置 → 外部助手接入 → 连接本机 Agent」选择：
  - 本机 CLI（Claude Code / Codex / OpenCode）：以子进程运行，提示词经 stdin 传入，使用各 CLI 自己的本地登录凭据，无需在工作台填模型 Key（桌面壳若检测到 Job Object 不可用会禁用本机 CLI 子进程以保证可清理退出）。
  - 本机或内网 OpenAI 兼容网关（`openai_compat`）：填写网关地址与模型名；如网关要求访问令牌，填写的令牌作为本机桥接配置保存在本实例设置中，对外接口只返回 `hasLocalToken` 不回显明文。设置页提供「测试」按钮（`POST /api/settings/local-agent/test`）。
- **独立 Relay worker（适合 Docker 云服务把模型调用隔离到独立进程）**：代码在 `channels/agent-worker/worker.mjs`，完整说明见 [../channels/agent-worker/README.md](../channels/agent-worker/README.md)。
  - 纯出站 HTTP 长轮询，不开放任何监听端口；只声明文本对话/文章问答/学习卡生成能力（不声明宿主记忆或文档工具能力）。
  - `WB_MODEL_KEY` 只发给模型接口（OpenAI 兼容 `<WB_MODEL_BASE_URL>/chat/completions`），`WB_AGENT_KEY`（或回退 `WB_RELAY_AGENT_TOKEN`）只发给工作台 Relay。
  - Compose 启用方式（未跟踪 `.env` 里配好 `WB_RELAY_AGENT_TOKEN`、`WB_MODEL_BASE_URL`、`WB_MODEL_KEY`、`WB_MODEL`；默认 `docker compose up -d` 不会启动它）：

    ```bash
    npm run build
    docker compose -f deploy/compose.v3.example.yaml --profile agent-worker up -d --build
    ```

  - 若启用专用 Relay 端口（设 `WB_RELAY_PORT=8081` 并取消 Compose 中对应回环端口映射注释，或只映射到私有网络接口），给 worker 设 `WB_AGENT_RELAY_BASE_URL=http://workbench-v3:8081`；**切勿把 Relay 端口发布到公网**，保持回环或可信私有网络可达。worker 的 `/tmp` 健康标记只代表最近 Relay 注册新鲜度，不代表模型服务一定可达。
- **语音转写（STT）例外说明**：语音输入支持自配 STT 接口（「设置 → 语音输入（STT · 自配接口）」），其 `apiKey` 需保存在服务端但对外不回显明文；未自配时语音转写不可用，不影响文字功能。

---

## 第五部分：常见报错速查

| 现象 / 返回码 | 常见原因 | 处理方法 |
| --- | --- | --- |
| 打开页面提示初始化 / `401` | 空库尚未建机主，或会话已过期/未登录 | 空库在引导页交给 AI 助手自动建号（`agent-setup`；云端须带 `deployerCode`/`bootstrapTicket`）或手动创建；旧种子变量显式设置时启动期自动建号；非空库直接登录。`/api/actions` 未登录返回 401 属正常保护 |
| `403 deployer_code_invalid` / `cross_instance_rejected` / `deployer_verification_required` | 验证码抄错、把其他实例的票据/码拿错、未带部署者验证就调用云端建号接口，或重启空库后实例标识/验证码已刷新 | 从当前实例数据目录重新读取 `bootstrap-deployer-code.txt` 最新 `code`（勿带多余空格；若显式设置了 `WB_DEPLOYER_CODE` 则用该值）；云端自动建号请求需带 `deployerCode` 或有效 `bootstrapTicket` |
| `410 deployer_code_expired` / `bootstrap_ticket_expired` | 验证码（默认 15 分钟）或建票（默认 10 分钟）过期 | 重新点「验证部署者」领取新票；若验证码本身过期，在自动生成模式下重启空库服务使其重新生成后重读文件（显式 `WB_DEPLOYER_CODE` 重启会刷新有效期但值不变） |
| `409 already_initialized` | 该机主已创建完成 | 无需再初始化或覆盖原账号，直接用已有凭据登录；`initialPassword` 等初始密码只在自动建号 201 响应一次性交付，服务端只存哈希，无法再次查询 |
| 设置里找不到「服务端日历文件同步」开关 / 配置 `WB_SYNC_FILE` 后没有自动导入 | 开源 0.4.0 冻结思源同步与外部日历定时同步（调度器返回 `skippedReason: "frozen_in_oss"`），`/run/wb-sync` 与 `WB_SYNC_FILE` 仅为兼容保留 | 使用「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」手动粘贴 `.ics` 导入（只读外部日程、自动去重，`POST /api/workspace/sync-ical`）；需具备 `event.create` 权限并开启「允许直接修改数据」，否则返回 `403 direct_write_disabled` |
| `wb` 退出码 `2` | 参数缺失、JSON 格式错、明文 `--token`、HTTP 4xx（如 422 `quote_source_unverified`） | 运行 `wb help` 核对参数，用 `--dry-run` 校验 JSON；`wb status` 检查地址解析顺序 |
| `wb` 退出码 `3`（HTTP `401`/`403`，含 `direct_write_disabled`） | 令牌无效/已吊销、scope 不足，或未开启直写却调用 `apply` / `doc put` | 在设置页重新生成密钥并更新令牌文件；确需直写时先确认「允许直接修改数据」已开，否则改用 `wb propose` |
| `wb` 退出码 `4`（HTTP `409`） | 乐观锁版本冲突，或幂等/并发状态冲突 | 重新读取最新数据与版本号（`wb doc get` 等），合并后再提交，不强行覆盖 |
| `wb` 退出码 `5`（网络错误或 5xx） | 服务未启动、端口/地址不对、反代 upstream 异常 | 先 `curl http://127.0.0.1:18097/health`（或云端 `:18088/health`）确认 `{"ok":true}`；检查 `~/.workbench/runtime.json` 的 `baseUrl` 与实际监听端口 |
| 前端提示模块未启用或侧栏找不到新闻/每日一知 | 模块开关关闭（默认关闭） | 去「设置」打开「显示新闻」或「显示每日一知」；同时确认当前不在单机版外部隔离模式 |
| 新闻只进快照不联网抓 RSS，或提示隔离模式跳过 | `NEWS_DIR` 非空走了快照导入；或设了 `WB_NEWS_DELIVERY=disabled` / 单机版 `WB_STANDALONE_DESKTOP=1` | 内置在线采集需保持 `NEWS_DIR` 为空且未设 `WB_NEWS_DELIVERY=disabled`；单机桌面版设计上不跑外部新闻/学习调度，云端实例请在设置页开启模块 |
| 划词「问 AI」提示「这是隔离项目，暂不支持对选中的内容提问。」或「无法确认选文来源，请重新选择。」 | 选文属于隔离项目、跨了多个对象/字段、版本已变化，或来自未登记区域 | 在单个普通项目的已登记正文字段内重新划词；隔离项目设计即零外发给模型，属预期保护 |
| 文档保存弹「检测到版本冲突，尚未覆盖服务器版本」 | 你编辑期间他人或另一窗口保存了新版本（HTTP 409 `version_conflict`） | 在双栏对照中选「保留双方并保存」「采用服务器版本」或确认后「用本地覆盖服务器」（生成新版本，不丢历史） |
| 复盘「交给 AI」提示助手离线 / 草稿未发送 | `/api/ai/models` 探测助手离线、超时（3.5 秒）或当前账号未开对话权限 | 先在「连接本机 Agent」或 Relay worker 恢复助手在线并确认对话权限，再点「交给 AI」；草稿始终保留 |
