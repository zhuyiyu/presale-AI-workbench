# 安全与权限设计说明（0.4.0）

本文对应 0.4.0 服务端 `apps/api` 与桌面壳的真实安全实现。旧版 `app/` 服务的口令文件与旧环境变量鉴权机制不再被 0.4.0 后端读取；仅下文明确列出的 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 作为启动期兼容种子变量保留（服务端启动种子不读取明文 `WB_INIT_ADMIN_PASSWORD`）。请以下文 0.4.0 机主与令牌机制为准配置。漏洞上报渠道见文末，或根目录 [../SECURITY.md](../SECURITY.md)。

## 1. 机主初始化、会话与登录保护

- **空库强制初始化**：数据库无用户时业务接口未登录一律返回 `401`（`GET /health` 公开用于健康检查），只有完成初始化建号后才能登录使用。任何账号创建后的第二次初始化请求都返回 HTTP 409 `already_initialized`。
- **Windows 单机桌面版离线建机主**：引导页支持「交给 AI 助手自动配置」（`agent-setup`，无需部署者验证码，初始密码在 201 响应 `initialpassword` 字段一次性交付，服务端仅存 `scrypt` 哈希）或「我自己手动填写 → 手动创建」（唯一绑定机主，绑定关系固定在 `__standalone_owner_binding`；密码可选，设置则至少 6 位，留空密码则生成本机内部随机凭据并默认本机回环免密）。默认不启用口令锁；勾选「重启时需要输入口令解锁」后启用口令锁（`standalone_lock`），重启必须输口令解锁。机主绑定缺失/被停用或出现多个冲突管理员时自动禁用免密登录。
- **单机防绕过握手**：桌面壳强制后端 `WB_HOST=127.0.0.1`，并生成互不相同的高随机 `WB_STANDALONE_SECRET` 与 `WB_STANDALONE_CONTROL_SECRET` 供请求头握手；后端启动校验后立即从 `process.env` 删除这些密钥以防子进程继承，且每次启动清空全部旧会话（`clearAllSessions`），使旧 Cookie 无法绕过新口令锁。关闭托盘退出时经 `/api/internal/shutdown` 优雅停机。
- **云端/容器部署者验证码门禁**：空库首次启动由 `BootstrapDeployerGate`（`apps/api/src/auth/bootstrap.ts`）接管：默认生成 `wbdep_` 随机码，以 `0600` 权限写入 `/data/bootstrap-deployer-code.txt`（日志只输出路径、不打印验证码或密码明文），默认 15 分钟有效（`WB_DEPLOYER_CODE` / `WB_DEPLOYER_CODE_FILE` / `WB_DEPLOYER_CODE_TTL_MS` 可改）。验证时绑定 `instance_id`、防时序攻击比对哈希，签发一次性票据（默认 10 分钟）。引导页支持两条入口：交给 AI 助手自动建号（`POST /api/auth/bootstrap/agent-setup`，请求须携带 `deployerCode` 或有效 `bootstrapTicket`，成功 201 响应在 `initialpassword` 字段一次性交付登录密码，服务端仅存 `scrypt` 哈希）或本人手动创建（须先验证部署者取得票据，密码**至少 8 位**）。两条入口都在 `BEGIN IMMEDIATE` 事务内复查无用户且无机主后创建唯一 `super_admin`，成功后立即消费验证码与票据并删除自动生成的验证码文件；空库重启会重生成码、覆盖文件并作废旧票据。兼容旧种子变量 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE`（显式设置任一项非空时直接建初始管理员，密码文件缺失时写 `0600` 的 `/data/init-admin.txt`；服务端启动种子不读取明文 `WB_INIT_ADMIN_PASSWORD`，建议优先走验证码引导）。
- **密码哈希**：所有口令使用 Node 内置 `scrypt`（`scryptSync` 加随机盐，格式 `scrypt$N$r$p$<salt>$<hash>`）存储，登录用 `timingSafeEqual` 恒定时间比对；服务端不存明文口令。
- **会话 Cookie**：Cookie 名 `wb_session`，默认有效期 14 天，带 `httpOnly: true`、`sameSite: 'Lax'`、`path: '/'`；当请求经 HTTPS（含反向代理 `X-Forwarded-Proto`）且 Host 非回环地址时带 `Secure`。服务端存储会话与 CSRF 令牌。
- **CSRF 与跨域**：Cookie 认证的非 `GET`/`HEAD`/`OPTIONS` 请求必须携带匹配会话的 `x-csrf-token` 请求头，或提供与请求源一致的 `Origin` 头。CORS 仅放行 Tauri 桌面壳白名单源（如 `tauri.localhost`），不向任意网页开放跨域读取。
- **安全响应头与 CSP**：统一返回严格 CSP（`default-src 'self'`、`script-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'` 等；单机版仅为桌面 IPC 增加 `ipc:` 连接源）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`。
- **公网暴露建议**：服务端未内置登录接口限速器。监听非回环或对外提供服务时，请放在 HTTPS 反向代理之后（`WB_PUBLIC_ORIGIN` 设为公开 HTTPS 源），并在反代层启用限速、日志与证书管理。仅把 Compose 端口映射绑定在 `127.0.0.1` 上默认不直接暴露公网。

## 2. API 令牌 scope 与默认仅建议写护栏

API 令牌以 `wba_` 开头，通过 `Authorization: Bearer <token>` 使用；服务端只存令牌的 **SHA-256 哈希**，每次请求校验吊销状态、账号状态、scope 与令牌级 `allow_direct_write` 标志。权限由 `packages/shared/src/rbac/permissions.ts` 统一裁决：

| Scope | 允许范围（均另受资源归属/成员 ACL 约束） |
| --- | --- |
| `full` | 完整账号权限（仍受策略上限约束）；唯一能调用 `token.manage` 签发/吊销令牌的令牌 scope |
| `agent:read` | 纯只读：项目、任务、日程/日历、随手记、文档、建议收件箱与悬浮窗读取（8 项读权限），无任何写权限 |
| `agent:propose` | `agent:read` 全部权限 + `inbox.propose`（只能把变更写成待确认建议，不能直写业务表） |
| `agent:apply` | `agent:propose` 全部权限 + 业务直写动作权限（项目/任务/日程/笔记/闪念写入、`doc.save`、建议确认/撤销）；实际放行仍须通过下方直写总闸门 |
| `widget:rw` | 桌面悬浮窗最小权限集：读悬浮窗/日历、建任务/日程/闪念、勾选完成及修改白名单内任务字段（状态、完成时间、截止/跟进/排期/置顶日期） |

- **默认仅建议（fail-closed）**：「设置 → 外部助手接入 → 允许直接修改数据」默认关闭（显示「仅建议」）。对 CLI 与令牌请求，动作引擎要求 `hasDirectWriteCredential`（令牌 `allow_direct_write` × 账号/策略直写许可 × 管理端限制）且 `agent:apply` scope 同时通过才放行直写；关闭时 `wb apply`、`wb action`、`wb doc put` **连同 `--dry-run`** 都一律返回 `403 direct_write_disabled`（CLI 退出码 `3`），外部助手只能走 `wb propose` 进「待确认建议」由人确认。
- **设置页发令细节**：设置页「生成密钥 / 重新生成」签发的令牌默认 scopes 为 `['agent:read', 'agent:apply', 'widget:rw']`（或沿用旧 scopes 并补 `widget:rw`），令牌级 `allowDirectWrite` 取当前「允许直接修改数据」开关状态——所以日常最安全的状态是保持该开关关闭。重新生成会自动吊销旧令牌，明文只在页面展示一次。`agent:read` 等受限 scope 不含 `token.manage`，无法自助扩权发令牌。
- **并发与撤销保护**：直写与文档保存使用 `baseVersion` 乐观锁，版本不符返回 HTTP `409`；建议确认写入记录变更批次（change batch），撤销接口按批次反向回退并保护后续人工修改。令牌泄露时在「外部助手接入」点「停用」即可吊销。
- **令牌传递纪律**：`wb` CLI 与 MCP 薄桥拒绝命令行明文 `--token`，只从 `WB_TOKEN` 环境变量或 `--token-file`（优先）读取，不打印令牌到日志。令牌文件请设 `0600`（Windows 限制为本人账户可读），不要提交进 Git 或写进 Skill 压缩包。

## 3. 模型密钥、凭据保管与外呼边界

- **聊天主链路不在服务端建商业模型 Key 库**：服务端没有存放模型 API Key 的密钥表。接本机 CLI Agent（Claude Code / Codex / OpenCode）时，驱动通过子进程 **stdin** 传提示词（`plugins/local-agent/drivers.mjs`），模型鉴权完全复用用户本机 CLI 自身的登录凭据；接外部模型时用独立 Relay worker（`channels/agent-worker/worker.mjs`）。
- **worker 侧密钥隔离**：`WB_MODEL_KEY` 只存在于独立 worker 进程环境，仅作为 Bearer 发往配置的 OpenAI 兼容模型接口；`WB_AGENT_KEY`（或回退 `WB_RELAY_AGENT_TOKEN`）只作为 Relay Bearer 发给工作台。worker 出错响应与日志不回显密钥、提示词或令牌。若开启专用 Relay 端口 `WB_RELAY_PORT`，宿主映射只绑回环或可信私有网络地址，不要暴露公网。
- **本机网关与 STT 例外（如实告知）**：本机 OpenAI 兼容网关若配置了访问令牌，该令牌作为本机桥接配置保存在服务端设置中，读取接口只返回 `hasLocalToken` 不回显明文；语音输入自配 STT 接口的 `apiKey` 也保存在服务端（界面明确提示「密钥仅存服务端且不回显」）。云端多租户不可信环境请慎配高权限网关令牌。
- **桌面轻客户端凭据**：Windows cloud-thin 配对令牌通过系统 **Windows 凭据管理器**（`keyring`）保存，不落地明文配置文件；模型密钥由连接端本机 Agent 环境或云端外部 worker 各自保管，轻客户端不含本地模型密钥。
- **单机外呼隔离**：Windows 单机桌面版 sidecar 固定注入 `WB_STANDALONE_DESKTOP=1` 与 `WB_NEWS_DELIVERY=disabled`，使外部新闻拉取与每日一知模型生成（含手动触发）统一以 `external_disabled` 跳过，避免本机桌面无人值守自动外呼。

## 4. 项目隐私隔离与划词来源守卫

- **项目级隔离（`ai_scope_policy = 'isolated'`，界面标「隐私隔离」）**：
  - SQL 与 RBAC 双重过滤：全局 AI 上下文、自动匹配、规则巡检、日/周/月复盘、下班总结与精力台账统计均排除隔离项目；`isGlobalAiContext && projectAiScopePolicy === 'isolated'` 在权限层直接拒绝。
  - 标准外部 Agent 接口 `/api/agent/*`（列表、今日、预警、`/doc`、`/export`）以 `forGlobalAi: true` 查询自动剔除隔离项目，`/inbox` 也显式过滤隔离项目建议；`wb` CLI、Skill 和 MCP 薄桥默认走这组接口。项目页面对隔离项目禁用「30 秒同步卡」等对外 AI 操作。
  - **边界声明**：隔离策略是 AI 上下文与标准助手接口的隐私边界，**不是数据库级加密，也不等于对持有有效令牌者访问所有内部接口的网络隔离**（通用会话路由仍按 RBAC 成员可见性判断）。令牌代表用户身份，请只授权给你完全信任的客户端/Agent 环境，按最小 scope 发令牌并及时吊销。
- **划词引用双层硬拦截（隔离选文零外发给模型）**：
  - **客户端发送前本地短路**：鼠标划词浮条「问 AI」与 `Ctrl/⌘+I` 共用同一仲裁：只把整段属于同一已登记正文对象/字段/版本的选文标为可引用；输入框、文本域、可编辑区与敏感标记区直接抑制不弹浮条；跨对象、未登记或混入隔离项目的选文只生成**不携带正文文本**的受保护芯片。点击发送时 `decideQuoteSend` 在附件处理、配额、助手通道与 HTTP 请求**之前**直接返回，受保护或上下文/代次/来源版本已失效的芯片绝不外发，只清除芯片、本地显示提示并保留输入框里的纯问题草稿。
  - **服务端来源守卫**：服务端在请求入口和异步任务派发模型前重复核验来源描述符（白名单实体与字段：`task: title|note`、`event: title|note|location`、`note: content`、`project: name|client|progress_summary|next_step`）、记录存在、当前 `version` 一致、声明 `projectId` 与库内真实归属一致、本人所有或成员可见、字段原文确实包含所选片段且长度不超限。隔离项目来源只返回固定提示「这是隔离项目，暂不支持对选中的内容提问。」并短路结束（零模型派发）；来源缺失、过期、错配或无权返回 HTTP 422 `quote_source_unverified`（「无法确认选文来源，请重新选择。」，中性提示不透露项目是否存在、不落用户消息）。上下文组装只注入经守卫放行的已核实选文。

## 5. 容器加固、备份安全与漏洞上报

- **Compose 最小权限与只读约束**：容器以非 root `1000:1000` 运行，根文件系统 `read_only: true`，`cap_drop: [ALL]`、`no-new-privileges:true`，内存上限 `480m`、CPU `0.85`、`pids_limit: 96`，`/tmp` 为 32 MB `noexec,nosuid` tmpfs。持久化仅挂 `/data` 与 `/snapshots` 命名卷；`/news` 与 `/run/wb-sync` 为只读输入；`/app` 与 `/app/legacy` 不挂宿主源码，防止宿主空目录遮蔽或篡改镜像内代码。`deploy/compose.v3.example.yaml` 不传递任何思源同步凭据环境变量（思源同步 0.4.0 冻结下线）；开源 0.4.0 外部日历定时同步也已冻结（调度器固定返回 `executed: false`、`skippedReason: "frozen_in_oss"`），`/run/wb-sync` 与 `WB_SYNC_FILE` 仅作兼容保留位，不会触发自动导入。手动 `.ics` 导入走 `POST /api/workspace/sync-ical`，要求有效登录会话或令牌、`event.create` 权限及直写许可（「允许直接修改数据」关闭时返回 `403 direct_write_disabled`），导入事件为只读外部日程并自动去重。
- **备份与敏感文件**：`VACUUM INTO` 快照目录权限 `0700`、快照文件 `0600`，备份介质含全部客户与项目明文数据，请同等密级保管，勿上传公开网盘或公开仓库。`.env`、`init-admin.txt`、`bootstrap-deployer-code.txt`、`*.sqlite` 与令牌文件均已在 `.gitignore` 忽略范围或属本地私密文件，切勿提交。
- **漏洞私密上报**：请勿在公开 Issue、Discussion 或 PR 中披露未修复的安全漏洞。请通过 GitHub **Private Vulnerability Reporting**（[新建私密安全公告](https://github.com/zhuyiyu/presale-AI-workbench/security/advisories/new)）提交，并按 [../SECURITY.md](../SECURITY.md) 附受影响模块、最小复现步骤与影响范围（PoC 用虚构脱敏数据）。
