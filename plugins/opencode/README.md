# OpenCode CLI Adapter（个人工作台助手）

把 Personal Workbench V3 接入 OpenCode CLI：安装通用 Skill（`agent-workbench`）与三个斜杠命令（`/wb-today`、`/wb-propose`、`/wb-impact`），并可选配置零依赖 stdio MCP 薄桥。

## 文件说明

```text
plugins/opencode/
├── README.md
├── install-opencode-plugin.ps1    # Windows PowerShell 安装脚本（无需管理员权限）
├── install-opencode-plugin.sh     # macOS / Linux Bash 安装脚本（可执行）
└── commands/
    ├── wb-today.md                # /wb-today：晨间盘点（today + stale）
    ├── wb-propose.md              # /wb-propose：需求/会议纪要转 B1 建议卡
    └── wb-impact.md               # /wb-impact：写前影响预检（context + impact）
```

## 安装

### Windows PowerShell

在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\opencode\install-opencode-plugin.ps1
```

默认安装到：

- Skill：`%USERPROFILE%\.config\opencode\skills\agent-workbench\`
- 命令：`%USERPROFILE%\.config\opencode\commands\`

自定义目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\opencode\install-opencode-plugin.ps1 `
  -TargetDir "D:\opencode\skills\agent-workbench" `
  -CommandsDir "D:\opencode\commands"
```

### macOS / Linux

```bash
./plugins/opencode/install-opencode-plugin.sh
```

默认安装到：

- Skill：`${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/agent-workbench/`
- 命令：`${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands/`

自定义目录：

```bash
./plugins/opencode/install-opencode-plugin.sh \
  --target-dir ~/.config/opencode/skills/agent-workbench \
  --commands-dir ~/.config/opencode/commands
```

安装脚本会把 `skills/agent-workbench/` 的 `SKILL.md`、`README.md`、`icon.png`、`scripts/wb.mjs`、`references/*` 复制到技能目录，把 `commands/*.md` 复制到命令目录，并附带 `plugins/wb-mcp.mjs` 薄桥（可选使用）。全程只写入用户目录，无需管理员权限。

## 配置令牌与地址

令牌只在工作台「设置 → 外部助手接入」生成，使用环境变量 `WB_TOKEN` 或 `--token-file <path>` 提供；不要通过命令行明文参数传入，也不要写进配置文件或对话。

Bash：

```bash
export WB_TOKEN="..."
# 离线桌面版：无需 WB_URL，自动读取 ~/.workbench/runtime.json（默认 http://127.0.0.1:18097）
# 云版本：
# export WB_URL="https://your-workbench.example.com"
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs status --human
```

PowerShell：

```powershell
$env:WB_TOKEN = "..."
# 离线桌面版：无需 WB_URL
# 云版本：
# $env:WB_URL = "https://your-workbench.example.com"
node "$env:USERPROFILE\.config\opencode\skills\agent-workbench\scripts\wb.mjs" status --human
```

## 使用斜杠命令

重启/重新加载 OpenCode 后：

- `/wb-today`：执行 `wb.mjs today` 与 `wb.mjs stale`，用平实中文汇总今日 TOP3、到期/逾期任务、等待跟进、今日日程与风险哨兵（只读）。
- `/wb-propose <内容>`：把会议纪要或需求整理成 B1 待确认建议卡，先 `propose --dry-run` 校验，再正式 `propose` 提交。
- `/wb-impact <改期/排期变更描述>`：先运行 `wb.mjs context` 核验目标实体与关联上下文，再运行 `wb.mjs impact` 做写前影响预检（时间冲突、工时/午休过载、TOP3/高优挤压、项目截止日风险与备选空闲时段）。

示例：

```text
/wb-today
/wb-propose 把周四项目周会纪要整理成任务和日程建议：……
/wb-impact 把「评审核心迁移清单」改到周四 11:30-13:00
```

## 可选：MCP 薄桥配置

在 `opencode.json` 中添加本地 MCP 服务（当前版本为 `mcp.servers` 结构；旧版若采用扁平 `mcp` 结构则去掉 `servers` 包装）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "personal-workbench": {
        "type": "local",
        "command": [
          "node",
          "C:/Users/<you>/.config/opencode/skills/agent-workbench/plugins/wb-mcp.mjs"
        ],
        "environment": {
          "WB_TOKEN": "{env:WB_TOKEN}",
          "WB_URL": "{env:WB_URL}"
        }
      }
    }
  }
}
```

离线桌面版可省略 `WB_URL`。MCP 工具清单与错误格式见 `plugins/mcp-bridge/README.md`。

## 可选：工作台 `cli_opencode` 反向桥

工作台也可以反向调用本机 OpenCode CLI：在 Workbench「设置 → 本地 Agent / 外部助手接入」选择 `cli_opencode`（OpenCode CLI），默认命令为 `opencode`（内部执行 `opencode run --standalone --format default --model <模型>`，提示词经 stdin 传入）。按需填写 `opencode` 可执行文件路径与模型名即可。该反向桥与 Skill/CLI 方向互补，可同时启用。

## 安全与排障

- 所有写入默认走 B1 待确认建议（`propose`）；`apply` 直写需服务端开启受信任直写，否则返回 `403 direct_write_disabled`（退出码 `3`）。
- 项目 `ai_scope_policy = 'isolated'` 的内容不得带入跨项目/全局摘要。
- 退出码：`0` 成功、`2` 用法/校验、`3` 认证/权限、`4` 版本冲突、`5` 网络/服务端。
- 离线版连不上：确认桌面端已启动并生成 `~/.workbench/runtime.json`，或使用 `--url http://127.0.0.1:18097`。
- 完整安装与双形态配置见 `skills/agent-workbench/references/agent-setup.md`。
