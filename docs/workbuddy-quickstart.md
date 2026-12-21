# Windows + WorkBuddy 3 步快速接入指南

全程**无需安装 Node.js、无需安装 Python、无需手写 MCP JSON**。

## 第 1 步：启动工作台
1. 从 GitHub Releases 下载 `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` 并解压到任意目录（例如 `D:\presale-ai-workbench`）。
2. 双击 `start.bat`，浏览器会自动打开 `http://127.0.0.1:8080/`。
3. 首次打开为空库时，可以点 **「载入演示数据体验」** 或 **「导入历史记录」**（支持 JSON / CSV / 交给 Agent 清洗迁移）。

## 第 2 步：在 WorkBuddy 导入 Skill
1. 打开 WorkBuddy 客户端，进入 **「专家 · 技能 · 连接器 → 技能 → 添加技能 → 上传技能」**。
2. 选择压缩包目录内自带的 `presale-ai-workbench-skill-vX.Y.Z.zip`（若你用 Docker 部署在服务器上，也可以在 Releases 单独下载该 Skill ZIP）。
3. 确认技能 `presale-ai-workbench` 已启用。

## 授权工作台访问

![演示环境设置页](settings.png)

在「设置 → 外部助手接入」生成专用令牌，保存到仅自己可读的独立文件。不要放入技能压缩包、聊天或截图。本机网页免密，CLI 仍需要授权。

以 Windows PowerShell 为例，将工作台放在 `D:\presale-ai-workbench`，令牌文件放在用户目录的 `.wb-agent`。允许 WorkBuddy 执行本地命令，告诉它使用下面的入口和文件路径。Skill 单独安装后不会自动找到便携包的 Node。

```powershell
& 'D:\presale-ai-workbench\cli\wb.cmd' status --token-file "$HOME\.wb-agent"
```

也可以给 Agent 进程设置 `WB_TOKEN`。远程实例另设 `WB_URL`，使用 HTTPS。先查 `status` 再查 `today`。退出码 3 时检查令牌和授权，5 时检查地址及服务状态。工作台右侧聊天另需 Relay。客户端菜单因版本而异，当前验收覆盖 CLI 和 Skill 脚本，未实测 WorkBuddy 桌面客户端。

## 第 3 步：一句话验收
在 WorkBuddy 对话框直接输入：
> 「帮我查一下工作台今天的 TOP3、等待事项和风险提醒。」

进阶试一下建议收件箱闭环：
> 「把下面这段客户会议纪要整理成 2 条待办建议，提交到工作台收件箱等我确认：……」

回到工作台网页，即可在待确认建议区一键核对并采纳入库。

## 历史记录迁移（Excel / Notion / 思源 / Obsidian / 飞书清单）
直接把你的历史表格或 Markdown 文件夹交给 WorkBuddy，说：
> 「请按 `presale-ai-workbench` 技能里的迁移指南，把这些历史项目整理后用 `--dry-run` 预演，确认无误再提交到工作台。」
