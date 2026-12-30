# Personal Workbench 桌面客户端（0.4.0 · Tauri v2）

本目录是 0.4.0 Windows 桌面壳（Tauri v2 + Rust），复用仓库 `apps/web` 构建出的前端，通过两个互斥 Cargo feature 产出两款定位完全不同的客户端。两者的 `productName`、`identifier` 与端口/数据模型均不同，由 `scripts/runtime-manifest.mjs --check` 强制校验互不串包。

## 两种版本与发行产物对照

| 对比项 | 云同步轻量版（cloud-thin，默认） | 纯单机离线版（standalone-sidecar） |
| --- | --- | --- |
| Cargo feature | `cloud-thin`（默认 feature，空依赖集合） | `standalone-sidecar`（构建须加 `-- --no-default-features`） |
| Tauri 配置 | `src-tauri/tauri.conf.json`（`productName: Personal Workbench`，`identifier: com.workbench.personal.cloud`） | `src-tauri/tauri.standalone.conf.json`（`productName: Personal Workbench Standalone`，`identifier: com.workbench.personal.standalone`） |
| 本地后端 / SQLite | **无**（`src-tauri/src/sidecar.rs` 由 `#[cfg(feature = "standalone-sidecar")]` 编译门控，配置不含本地后端资源） | **有**（`sidecar.rs` 自动拉起内置 Node 与 `server.mjs`，本地 `node:sqlite` 持久化） |
| 连接与首登 | 配对输入云服务 URL + 个人访问令牌（`wba_`），令牌存 Windows 凭据管理器 | 完全本机回环运行，首次打开离线引导创建唯一机主号 |
| NSIS 安装版产物 | `workbench-cloud-win-x64-setup.exe`（原始包名 `Personal Workbench_0.4.0_x64-setup.exe`） | `workbench-standalone-win-x64-setup.exe`（原始包名 `Personal Workbench Standalone_0.4.0_x64-setup.exe`） |
| 便携版产物 | `workbench-cloud-win-x64-portable.exe`（单文件主程序副本，直接运行） | `workbench-standalone-win-x64-portable.zip`（内含 `PersonalWorkbenchStandalone.exe`、同级 `resources/` 与预建 `data/` 目录） |

以上 4 个文件加技能包 `agent-workbench-skill-v3.zip` 与 `SHA256SUMS.txt` 由 `.github/workflows/build-desktop-exe.yml` 产出并发布。两个 NSIS 安装器都是 `currentUser`（当前用户安装，无管理员 UAC）、语言简体中文/英文；`webviewInstallMode` 为 `embedBootstrapper`——若目标机器没有 WebView2 运行时，安装引导器需要联网下载 WebView2，已装 WebView2 的机器可离线使用。便携版不运行安装器。

## 各版本核心行为

### 1. 云同步轻量版（`cloud-thin`）

- 不打包也不启动本地 API/SQLite sidecar，直接连接已部署的 0.4.0 云服务（Docker Compose 或源码服务）。
- **凭据与模型密钥**：配对令牌通过 Rust `keyring`（`windows-native`）写入 **Windows 凭据管理器**（服务名 `com.personalworkbench.desktop.pairing`，账户 `cloud-thin-pairing`），读写清理由 `save_pairing_token` / `load_pairing_token` / `clear_pairing_token` 提供且仅限桌面窗口来源调用。模型密钥不在轻客户端保管，由连接端本地 Agent 环境或云端外部 worker 侧各自持有。
- **配对来源权限与同步**：主窗导航到配对云端 origin 前，Rust 依据 `desktop-prefs.json` 的 `pairedServerUrl` 与凭据库 v1 绑定令牌校验精确 `scheme://host[:port]` origin，只为 `main` 窗口动态注册 `allow-cloud-thin-remote`（仅 `send_desktop_notification` / `send_shutdown_reminder` / `set_widget_visible` / `set_close_behavior` / `confirm_desktop_close` 与事件监听/取消监听，remote 模式不含通配符），不向 `widget` 或未绑定来源放权；命令执行前还会校验调用窗口来源。更换地址或解除配对时对旧 origin 追加同范围 `deny-cloud-thin-remote` 拒绝能力（Tauri 2.13 无移除能力 API，拒绝项优先于允许项），保存/清除失败会回滚凭据与偏好；重新配对曾被撤销的同一 origin 时 `save_pairing_token` 只持久化凭据与 `pairedServerUrl` 并返回 `restartRequired`，不立即重启、不授予新能力、不改当前受信任来源与导航（被撤销 origin 在当前进程保持拒绝），由前端先持久化 localStorage 地址和配对版本，再调用仅限本地壳权限的 `restart_for_pairing` 校验落盘一致后安全重启重建 ACL；若 `restart_for_pairing` 失败（含 spawn 失败时恢复单实例锁）则前端回滚 localStorage 与凭据/偏好到原配对并返回明确错误，回滚也失败时标记配对不可用。普通换址或解除配对后若本地地址/配对版本写入失败，仅在旧 localStorage 状态与凭据/偏好均已恢复、且恢复旧来源返回 `restartRequired`（该旧来源在当前进程已被拒绝）时，前端调用 `restart_for_pairing(recovery: true)` 执行安全恢复：Rust 校验持久化配对一致后精确撤销当前运行来源及其全部已授权来源并逐个确认拒绝能力已生效、清除运行信任、主窗返回本地壳并隐藏悬浮窗，再启动新进程由启动恢复重建唯一旧来源权限；当前进程绝不重新授予已拒旧来源。若无法确认撤权或清除运行信任则直接以非零码退出；若本地恢复失败、安全恢复回壳失败或新进程启动失败则保持当前来源已撤权且无运行信任的不可用状态并提示重新配对；安全恢复成功时前端返回本地写入失败且“已恢复原配对并重启”的失败结果，不把本次失败尝试误报为新配对成功。启动时按持久化配对恢复权限并导航主窗；凭据读取、校验、授权或导航失败时重置为一致未配对状态（撤销该 origin、清受信任来源、删除凭据库条目、清空 `pairedServerUrl`、主窗回壳并通知悬浮窗重新进入配对引导），若一致性清理失败则阻止应用启动而非半配对运行；配对变更通过 `wb://pairing-changed` 通知悬浮窗重新读取凭据库并刷新连接状态。
- **断网离线缓存与 FIFO 队列**：前端 `apps/web/src/lib/offline/sync-queue.ts` 支持离线缓存与 `task.toggle_done`、`task.create`、`event.create`、`capture.create` 队列回放（携带 `idempotencyKey`、`baseVersion`、`expectedActorUserId`）；联网后按 FIFO 回放，遇 401 暂停待重新认证，遇 409/业务 4xx 标为 `needs_attention` 由人工核对，绝不把冲突谎报为已合并。

### 2. 纯单机离线版（`standalone-sidecar`）

- **内置资源**：`tauri.standalone.conf.json` 的 `bundle.resources` 将 `resources/` 下文件映射为应用资源：`node.exe`（官方 Node `22.24.0`，CI 下载时核对官方 `SHASUMS256.txt` SHA-256）、`server.mjs`（`apps/api/dist/server.mjs`）、`schema.sql`、`web/` 静态前端、`cli/wb.mjs`、MCP 薄桥脚本与 `skills/agent-workbench/` 完整技能目录。不含思源插件，不挂载或读取宿主旧源码目录。
- **Sidecar 生命周期**：在 `127.0.0.1` 启动后端（默认端口 `18097`，遇 `EADDRINUSE` 回退一次端口 `0` 由系统分配空闲端口）；以 `CREATE_NO_WINDOW`（`0x08000000`）运行无黑框窗口，并绑定 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）确保异常退出不遗留孤儿进程。若 Job Object 不可用会禁用本机 CLI 子进程以保证可清理性。
- **握手与隔离**：sidecar 注入随机 `WB_STANDALONE_SECRET`、`WB_STANDALONE_CONTROL_SECRET` 与 `WB_STANDALONE_DESKTOP=1`、`WB_NEWS_DELIVERY=disabled`，后端强制只监听回环并在启动后从环境清除密钥。因外部隔离模式，单机版后台/手动外部新闻拉取与每日一知模型生成均跳过；右侧助手对话在本机运行，可在「设置 → 外部助手接入 → 连接本机 Agent」选本机 CLI（Claude Code / Codex / OpenCode）或本机 OpenAI 兼容网关。
- **首次离线建机主与数据位置**：空库引导页可选「交给 AI 助手自动配置」（调用 `agent-setup`，无需部署者验证码，初始密码在 201 响应 `initialpassword` 字段一次性交付，服务端仅存 `scrypt` 哈希）或「我自己手动填写 → 手动创建」（可填密码 ≥6 位，也可留空走本机回环免密；按需勾选「重启时需要输入口令解锁」），新闻与每日一知默认关闭。SQLite 库优先放 `<exe所在目录>\data\workbench-v3.sqlite`（便携 ZIP 即此布局），目录不可写时回退到系统应用数据目录下 `data\workbench-v3.sqlite`；`runtime.json` 写入数据目录和 `~/.workbench/runtime.json` 供 CLI/MCP 自动发现端口。
- **安全退出**：退出托盘时 `sidecar.rs` 调用后端 `/api/internal/shutdown`（带控制密钥头）优雅停机并最多等待 5 秒，后端关闭前执行 `PRAGMA wal_checkpoint(PASSIVE)` 合并 WAL 再关闭数据库；桌面壳退出时才销毁 Job Object。

## 桌面壳通用桌面能力

- **悬浮待办窗**：无边框透明窗口，收起悬浮球尺寸 `76×76`、展开 `384×584`（边距 12px，常量见 `src-tauri/src/main.rs`）；支持拖动（`start_widget_drag`）、图钉置顶（`set_widget_pinned`）、收起/展开（`set_widget_collapsed`）。标签页为「本周待办」（按周一至周日真实日期分桶展示本周未完成任务与「本周进度」）与「今日日程」（当天日程时间轴与空闲时段）。
- **快捷键与托盘**：全局热键 `Alt+Shift+W` 切换悬浮窗显示/隐藏，`Alt+Shift+V` 极速语音捕获。托盘菜单含「打开完整工作台」「极速语音捕获 (Alt+Shift+V)」「显示 / 隐藏悬浮待办 (Alt+Shift+W)」「切换开机自启（无需管理员）」「退出个人工作台」。单击/双击托盘图标显示并聚焦主工作台窗口。Windows 开机自启仅读写当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（值名与安装器卸载器一致，内容为带引号的 exe 路径 + `--minimized`），管理员会话也不触碰 `HKLM`、不提权；macOS/Linux 保留 `tauri-plugin-autostart` 既有行为。Windows 下单实例互斥锁防止重复启动同一版本。
- **悬浮窗显隐门禁与偏好持久化**：偏好保存在应用数据目录 `desktop-prefs.json`（`widgetVisible` 默认 `true`、`closeBehavior` 默认 `ask`、`pairedServerUrl`）。云同步轻量版未完成配对连接前启动不弹出悬浮窗，直接显示主工作台大窗口完成配对；完成 `save_pairing_token` 或前端 `set_widget_visible` 后按偏好即时显示/隐藏。提供 IPC：`set_widget_visible` / `get_widget_visible` / `set_close_behavior` / `get_close_behavior` / `get_desktop_prefs`（与 `apps/web/src/lib/desktop-ipc.ts` 对齐）。
- **主窗口关闭行为**：`CloseRequested` 按 `closeBehavior` 分流：`ask` 阻止默认关闭并向前端发送 `desktop-close-requested`（`forceAsk: true`）事件，由前端弹窗确认后调用 `confirm_desktop_close`（`action: "exit" | "minimize_to_tray"`, `remember`）执行退出或最小化到托盘（`remember=true` 时同步持久化偏好）；`tray` 直接隐藏主窗口到托盘；`exit` 退出桌面进程（含 sidecar 优雅停机）。
- **下班到点桌面提醒**：`send_desktop_notification`（`title`, `body`）继续作为通用系统原生通知；`send_shutdown_reminder`（可选 `title`、`body`、`focusMain`）弹出下班提醒系统通知并向主窗发送 `desktop-shutdown-reminder` 事件，`focusMain: true` 时同时显示、还原并聚焦主工作台窗口。前端 `App.tsx` 到点且下班总结未打开时调用 `send_shutdown_reminder`（`focusMain: false`，不抢焦点），并监听 `desktop-shutdown-reminder` 打开总结；通用命令保留为旧壳兜底，`patrol.eod_ready` 只更新站内提示，避免重复桌面提醒。

## 本地开发与构建（Windows）

前置：Node.js `>=22.13.0`（打包单机版建议本机已备官方 Node `22.24.0` 的 `node.exe`）、Rust stable 工具链、Tauri v2 CLI（如 `npm install -g @tauri-apps/cli@^2` 或 CI 方式）。所有构建都须先在仓库根目录生成前端与后端产物：

```bash
npm ci
npm run build
npm run build:skill-zip   # 本地输出 build/agent-workbench-skill-v3.zip（CI 环境输出到 release-artifacts/）
```

在 `apps/desktop` 目录下编译（Tauri 要求已先 `npm run build` 提供 `apps/web/dist`，`tauri.conf.json` 的 `frontendDist` 指向 `../../web/dist`）：

```powershell
# 轻客户端（默认 feature 即 cloud-thin，显式写出更清晰）
# 输出：<target>/release/personal-workbench-desktop.exe 与 <target>/release/bundle/nsis/Personal Workbench_0.4.0_x64-setup.exe
tauri build --features cloud-thin
```

单机版编译前必须先把运行资源放入 `apps/desktop/src-tauri/resources/`（否则 Tauri 资源打包会因缺 `node.exe` / `server.mjs` 失败），再执行与 CI 相同的构建命令：

```powershell
# 在 apps/desktop 目录执行（PowerShell）；$NodeExe 指向官方 Node 22.24.0 的 node.exe
$NodeExe = "C:\path\to\node-v22.24.0-win-x64\node.exe"
$Res = "src-tauri\resources"
New-Item -ItemType Directory -Force -Path "$Res\web", "$Res\cli", "$Res\plugins", "$Res\skills\agent-workbench" | Out-Null
Copy-Item $NodeExe "$Res\node.exe" -Force
Copy-Item "..\api\dist\server.mjs" "$Res\server.mjs" -Force
Copy-Item "..\api\dist\schema.sql" "$Res\schema.sql" -Force
Copy-Item "..\web\dist\*" "$Res\web\" -Recurse -Force
Copy-Item "..\..\cli\wb.mjs" "$Res\cli\wb.mjs" -Force
Copy-Item "..\..\plugins\mcp-bridge\wb-mcp.mjs" "$Res\plugins\wb-mcp.mjs" -Force
Copy-Item "..\..\skills\agent-workbench\*" "$Res\skills\agent-workbench\" -Recurse -Force

# 在 apps/desktop 目录执行单机版构建（CI 同样使用这组精确参数）
tauri build --features standalone-sidecar --config src-tauri/tauri.standalone.conf.json '--' --no-default-features
```

本地手工组装便携 ZIP 目录时，必须包含 `PersonalWorkbenchStandalone.exe`（由 `release\personal-workbench-desktop.exe` 重命名）以及完整 `resources/`（上述全部映射文件）和 `data/` 目录，并用仓库脚本核验：

```powershell
# 在仓库根目录执行：<portableDir> 为你组装好的便携目录路径
node scripts/runtime-manifest.mjs --check-portable-dir <portableDir>
```

CI 与离线 runner 中的隔离 target 目录准备、唯一 NSIS 包选取（`desktop-output.mjs prepare/select` 依赖 `RUNNER_TEMP` 与 `CARGO_TARGET_DIR` 环境变量）和 `SHA256SUMS.txt` 生成逻辑见仓库脚本 [scripts/desktop-output.mjs](../../scripts/desktop-output.mjs)、[scripts/runtime-manifest.mjs](../../scripts/runtime-manifest.mjs) 以及工作流 [build-desktop-exe.yml](../../.github/workflows/build-desktop-exe.yml)（其同步模板为 [deploy/github-workflows/build-desktop-exe.yml](../../deploy/github-workflows/build-desktop-exe.yml)，两者内容须保持一致）。面向使用者的安装与排障说明见 [docs/getting-started.md](../../docs/getting-started.md) 和 [docs/architecture.md](../../docs/architecture.md)。

> 提示：本地开发 `tauri dev` 时，`cloud-thin` 直接加载 `devUrl`（`tauri.conf.json` 中为 `http://127.0.0.1:5173`）；单机版在开发模式下的资源路径探测以 `src-tauri/src/sidecar.rs` 逻辑为准，正式分发请始终通过上面的 `tauri build` 验证打包产物。
