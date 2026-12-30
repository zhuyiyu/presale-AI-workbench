# Windows + WorkBuddy 3 步快速接入指南

全程**无需另装 Node.js、无需安装 Python、无需手写 MCP JSON**：纯单机离线版已自带 Node 22 运行时与本地服务，下文按实际安装形态使用包内 `node.exe` 运行 WorkBuddy 技能脚本（MCP 薄桥仅是可选能力，不是必需）。

## 第 1 步：启动工作台

1. 从 GitHub Releases 下载 `workbench-standalone-win-x64-setup.exe` 或便携版 `workbench-standalone-win-x64-portable.zip`：
   - **安装版**：运行 `workbench-standalone-win-x64-setup.exe` 完成当前用户安装，默认安装到 `%LOCALAPPDATA%\Personal Workbench Standalone\`。安装后是**扁平布局**：`node.exe`、`cli\wb.mjs`、`skills\agent-workbench\`、`plugins\wb-mcp.mjs` 等直接位于安装目录下，**没有 `resources\` 子目录**；通过桌面快捷方式或开始菜单启动「Personal Workbench Standalone」。
   - **便携版**：把 `workbench-standalone-win-x64-portable.zip` 解压到任意目录（例如 `D:\PersonalWorkbenchStandalone`），保持与 `PersonalWorkbenchStandalone.exe` 同级的 `resources\`（内含 `node.exe`、`cli\wb.mjs`、`skills\` 等）与 `data\` 目录，双击 `PersonalWorkbenchStandalone.exe` 启动。
2. 桌面窗口会直接打开并加载本机服务：默认优先监听 `http://127.0.0.1:18097`，端口被占用时自动换用空闲端口，并把实际地址写入数据目录与 `~/.workbench/runtime.json`。
3. 首次打开空库时先完成唯一机主建号：可选「交给 AI 助手自动配置」（`agent-setup`）或「我自己手动填写 → 手动创建」，单机无需部署者验证码；手动密码可选（设置则至少 6 位，留空默认本机回环免密），按需勾选「重启时需要输入口令解锁」。登录后在「今日」页可新建首个项目、前往「设置 → 备份与迁移」导入历史数据（JSON / CSV 预检导入），或载入脱敏演示数据。

## 第 2 步：在 WorkBuddy 导入 Skill

1. 从同一个 GitHub Release 下载 `agent-workbench-skill-v3.zip`（也可在仓库根目录执行 `npm run build:skill-zip` 生成本地技能包）。
2. 打开 WorkBuddy 的「技能 / Skills」界面选择导入技能，上传 `agent-workbench-skill-v3.zip`（客户端菜单文案随版本而异）。
3. 导入完成后确认技能名为 `agent-workbench`（显示名「个人工作台助手」）。若你使用 Docker Compose 或云端服务，技能包相同，只需在下方改设 `WB_URL`。

## 授权工作台访问

![演示环境设置页](settings.png)

在「设置 → 外部助手接入」生成专用个人访问令牌（`wba_` 前缀，页面只显示一次），保存到仅自己可读的独立文件（如下文 `%USERPROFILE%\.wb-agent`）。不要放入技能压缩包、聊天或截图；「允许直接修改数据」默认关闭，助手默认只能提交待确认建议卡（`propose`），确需直写时再开启并核对令牌 scope。

纯单机桌面版未启用口令锁时，桌面窗口在本机回环自动登录；**CLI 与外部 Agent 仍必须携带 Bearer 令牌**。以 Windows PowerShell 为例，令牌文件为 `%USERPROFILE%\.wb-agent`，允许 WorkBuddy 执行本地命令并在提示中告诉它使用包内 Node 运行脚本；请按实际安装形态选择命令（两者指向同一份 `wb.mjs`，并自动读取同一个 `~/.workbench/runtime.json`）。

安装版（扁平布局，默认安装目录）：

```powershell
& "$env:LOCALAPPDATA\Personal Workbench Standalone\node.exe" "$env:LOCALAPPDATA\Personal Workbench Standalone\cli\wb.mjs" status --token-file "$HOME\.wb-agent"
```

便携版（假设解压到 `D:\PersonalWorkbenchStandalone`，`resources\` 子目录布局）：

```powershell
& 'D:\PersonalWorkbenchStandalone\resources\node.exe' 'D:\PersonalWorkbenchStandalone\resources\cli\wb.mjs' status --token-file "$HOME\.wb-agent"
```

如果 WorkBuddy 已把技能安装到 `%USERPROFILE%\.workbuddy\skills\agent-workbench`，也可用安装版或便携包内的 `node.exe` 运行技能脚本（系统已装 Node 时可直接用 `node`）：

```powershell
# 安装版
& "$env:LOCALAPPDATA\Personal Workbench Standalone\node.exe" "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" status --token-file "$HOME\.wb-agent"
# 便携版
& 'D:\PersonalWorkbenchStandalone\resources\node.exe' "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" status --token-file "$HOME\.wb-agent"
```

也可以给 Agent 进程设置 `WB_TOKEN`，不要把令牌写进命令行明文参数。离线桌面版无需设置 `WB_URL`，CLI 会从 `~/.workbench/runtime.json` 自动发现实际端口（兜底 `http://127.0.0.1:18097`）；远程实例另设 `WB_URL` 并指向 HTTPS 地址。先查 `status` 再查 `today`：退出码 `3` 表示令牌/权限错误或 `direct_write_disabled`（应改走 `propose`），`5` 表示地址、服务端或网络错误。工作台右侧助手可在「设置 → 外部助手接入 → 连接本机 Agent」选择本机 CLI（Claude Code / Codex / OpenCode）或本机 OpenAI 兼容网关，也可另配外部 Relay worker，与 WorkBuddy 的 Skill/CLI 接入相互独立。客户端菜单与导入对话框随客户端版本演进，当前仓库自动化覆盖 CLI、Skill 脚本与技能 ZIP 结构，未实测 WorkBuddy 桌面客户端。

## 第 3 步：一句话验收

在 WorkBuddy 对话框直接输入：

> 「帮我查一下工作台今天的 TOP3、等待事项和风险提醒。」

进阶试一下建议收件箱闭环：

> 「把下面这段客户会议纪要整理成 2 条待办建议，提交到工作台收件箱等我确认：……」

回到工作台网页或桌面窗口，在「待确认建议」区即可逐条核对并采纳入库。

## 历史记录迁移（Excel / Notion / 思源 / Obsidian / 飞书清单）

直接把你的历史表格或 Markdown 文件夹交给 WorkBuddy，说：

> 「请按 `agent-workbench` 技能里的迁移指南，把这些历史项目整理成脱敏 JSON / CSV；先在工作台「设置 → 备份与迁移 → 从文件导入」预览给我核对，或先用 `wb propose --dry-run` 预演待确认建议，确认无误后再导入工作台。」

> 说明：0.4.0 的 `wb import` 请求的服务端接口未注册，批量导入请走网页预检导入；思源双向同步与外部日历定时同步已在 0.4.0 冻结，迁移存量内容请按上述 JSON / CSV 路径处理。
