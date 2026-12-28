# Agent 接入配置指南（OpenCode CLI / WorkBuddy）

本指南覆盖两种客户端、两种部署形态：

- **Standalone 离线桌面版**：默认通过 `~/.workbench/runtime.json` 自动发现本地端口（通常为 `http://127.0.0.1:18097`），**无需填写 `WB_URL`**。
- **Cloud 云版本**：设置 `WB_URL="https://your-workbench.example.com"`（替换为你的实际域名），并确保本机可访问。

两种形态都需要一个 `wba_*` 令牌：在工作台「设置 → 外部助手接入」中生成并复制。令牌只放在环境变量 `WB_TOKEN` 或令牌文件里（`--token-file <path>`），不要写入代码仓库或对话记录。

> 若系统没有 Node 22+：离线桌面端安装目录自带可用的 Node 运行时，可直接用它的可执行文件运行 `wb.mjs` / `wb-mcp.mjs`；或者安装 Node.js 22 LTS 后使用系统 `node` 命令。

---

## 一、OpenCode CLI

OpenCode 支持两种互补的协作方式：

- **外部 Agent 读取工作台（推荐主路径）**：安装本技能 + 两个斜杠命令（`/wb-today`、`/wb-propose`），OpenCode 通过 `scripts/wb.mjs` 操作工作台。
- **工作台反向调用 OpenCode（可选）**：在工作台设置中启用本地 Agent 模式 `cli_opencode`，由工作台把对话/任务交给本机 OpenCode CLI 处理。

两者互不冲突，可以同时开启。

### 1.1 安装 Skill 与斜杠命令

#### Windows（PowerShell，无需管理员权限）

在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\opencode\install-opencode-plugin.ps1
```

默认安装位置：

- 技能：`%USERPROFILE%\.config\opencode\skills\agent-workbench\`
- 斜杠命令：`%USERPROFILE%\.config\opencode\commands\`

也可自定义目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\opencode\install-opencode-plugin.ps1 `
  -TargetDir "D:\tools\opencode\skills\agent-workbench" `
  -CommandsDir "D:\tools\opencode\commands"
```

#### macOS / Linux（Bash）

```bash
./plugins/opencode/install-opencode-plugin.sh
```

默认安装位置：

- 技能：`${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/agent-workbench/`
- 斜杠命令：`${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands/`

自定义目录：

```bash
./plugins/opencode/install-opencode-plugin.sh \
  --target-dir ~/.config/opencode/skills/agent-workbench \
  --commands-dir ~/.config/opencode/commands
```

安装完成后，确认 `~/.config/opencode/skills/agent-workbench/scripts/wb.mjs` 与 `~/.config/opencode/commands/wb-today.md`、`wb-propose.md` 存在，然后重启或重新加载 OpenCode。

### 1.2 配置令牌与工作台地址

Bash：

```bash
export WB_TOKEN="..."
# 离线桌面版无需设置 WB_URL；云版本才需要：
# export WB_URL="https://your-workbench.example.com"
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs status --human
```

PowerShell：

```powershell
$env:WB_TOKEN = "..."
# 离线桌面版无需设置 WB_URL；云版本才需要：
# $env:WB_URL = "https://your-workbench.example.com"
node "$env:USERPROFILE\.config\opencode\skills\agent-workbench\scripts\wb.mjs" status --human
```

需要长期生效时，把 `WB_TOKEN` / `WB_URL` 写进 shell profile（如 `~/.bashrc`、`~/.zshrc` 或 PowerShell `$PROFILE`），或改用 `--token-file <受保护文件路径>`。Windows 也可以仅对当前用户设置环境变量（系统设置 → 环境变量，或 `setx WB_TOKEN "..."`，注意 `setx` 会进入用户环境，按需使用）。

验证：

```bash
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs help
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs schema
```

### 1.3 使用斜杠命令

安装的命令位于 `~/.config/opencode/commands/`：

| 命令 | 用途 |
| --- | --- |
| `/wb-today` | 运行 `today` + `stale` 并做晨间盘点，用平实中文汇总 |
| `/wb-propose <内容>` | 把会议纪要/需求整理成 B1 待确认建议卡，先 `--dry-run` 校验再提交 |

示例：

```text
/wb-today
/wb-propose 把下面的会议纪要整理成待确认任务和日程：……
```

OpenCode 会按命令模板读取技能 `SKILL.md` 的约束：默认只读或提交建议卡（`propose`），不直接 `apply`；直写必须由用户明确要求且服务端开启。

### 1.4 可选：OpenCode MCP 配置（使用 `wb-mcp.mjs` 薄桥）

如果希望 OpenCode 以 MCP 工具形式调用工作台，在 `opencode.json`（或 `opencode.jsonc`）中添加本地 MCP 服务。当前版本支持 `mcp.servers` 结构（旧版若使用扁平 `mcp` 结构，去掉 `servers` 包装即可，以本机 `opencode` 配置文档为准）：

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

- 离线桌面版可省略 `WB_URL` 环境项，`wb-mcp.mjs` 会自动读取 `~/.workbench/runtime.json`。
- 云版本在启动 OpenCode 前设置 `WB_URL`（或在 `environment` 中直接填云地址）。
- 不要把令牌明文写进 `opencode.json`；使用 `{env:WB_TOKEN}` 引用环境变量，或传 `--token-file` 参数（在 `command` 数组里追加 `"--token-file", "/path/to/token"`）。
- 如使用 macOS/Linux，把 `command` 里的路径换成 `~/.config/opencode/skills/agent-workbench/plugins/wb-mcp.mjs` 的绝对路径。

### 1.5 可选：工作台侧 `cli_opencode` 反向桥

工作台还内置了「本地 Agent」模式 `cli_opencode`：由工作台界面把请求交给本机 OpenCode CLI（默认可执行文件 `opencode`，内部执行 `opencode run --standalone --format default --model <模型>`，提示词经 stdin 传入）。

配置步骤：

1. 确认本机已安装 OpenCode CLI，且 `opencode --version` 可用（或在设置中填写 `opencode` 可执行文件的绝对路径）。
2. 打开工作台「设置 → AI 模型 / 外部助手接入」，将本地 Agent 模式选为 `cli_opencode`（界面显示为 OpenCode CLI），按需填写模型名（如 `opencode-cli` 或你的自定义模型）。
3. 保存后使用「测试连接」确认工作台可以拉起 `opencode`。

说明：`cli_opencode` 是工作台 → OpenCode 方向；本节 1.1–1.3 的 Skill/CLI 是 OpenCode → 工作台方向。两者角色不同，按需分别启用。

---

## 二、WorkBuddy

WorkBuddy 通过导入技能包（Skill）读取工作台；默认使用内置的 `scripts/wb.mjs`。如果 WorkBuddy 版本只能接 MCP，可额外使用随包附带的 `plugins/wb-mcp.mjs`。

### 2.1 安装方式 A：导入技能 ZIP（推荐）

1. 在仓库根目录生成（或从发布产物获取）技能包：

   ```bash
   npm run build:skill-zip
   ```

   产物位于 `release-artifacts/agent-workbench-skill-v3.zip`。

2. 打开 WorkBuddy 的「技能 / Skills」管理界面，选择「导入技能」，选中 `agent-workbench-skill-v3.zip`。
3. 导入完成后确认技能名为 `agent-workbench`（显示名「个人工作台助手」），并检查技能目录中包含 `SKILL.md`、`scripts/wb.mjs`、`references/`、`plugins/wb-mcp.mjs`。
4. 在 WorkBuddy 中设置环境变量（或令牌文件）：
   - `WB_TOKEN`：工作台生成的 `wba_*` 令牌
   - `WB_URL`：仅云版本需要，例如 `https://your-workbench.example.com`；离线桌面版留空即可自动发现

ZIP 内的目录结构：

```text
agent-workbench/
├── SKILL.md
├── README.md
├── icon.png
├── scripts/wb.mjs
├── references/
│   ├── cli-contract.md
│   ├── workflows.md
│   └── agent-setup.md
└── plugins/wb-mcp.mjs
```

### 2.2 安装方式 B：PowerShell 脚本安装（无需管理员权限）

在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\workbuddy\install-workbuddy-skill.ps1
```

默认目标目录：`%USERPROFILE%\.workbuddy\skills\agent-workbench\`

自定义目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\workbuddy\install-workbuddy-skill.ps1 `
  -TargetDir "D:\WorkBuddy\skills\agent-workbench"
```

脚本会复制 `SKILL.md`、`README.md`、`icon.png`、`scripts\wb.mjs`、`references\*`，并把 MCP 薄桥放到 `plugins\wb-mcp.mjs`。安装结束后脚本会打印可直接运行的验证命令：

```powershell
$env:WB_TOKEN = "..."
node "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" status --human
```

### 2.3 离线桌面版与云版本

| 场景 | 配置 |
| --- | --- |
| Standalone 离线桌面版 | 启动桌面端即可。`wb.mjs` / `wb-mcp.mjs` 自动读取 `~/.workbench/runtime.json` 的 `baseUrl`（默认 `http://127.0.0.1:18097`），不需要 `WB_URL` |
| Cloud 云版本 | 设置 `WB_URL="https://your-workbench.example.com"`（PowerShell：`$env:WB_URL = "https://your-workbench.example.com"`），或给 CLI 传 `--url` |

桌面端启动后可在 `~/.workbench/runtime.json` 确认发现文件，例如：

```json
{ "baseUrl": "http://127.0.0.1:18097", "port": 18097, "edition": "personal" }
```

该文件不含令牌；不要手工把令牌写进 `runtime.json`。

### 2.4 可选：WorkBuddy MCP stdio 配置

如果 WorkBuddy 使用 MCP 客户端配置（常见为 `mcpServers` 结构）：

```json
{
  "mcpServers": {
    "personal-workbench": {
      "command": "node",
      "args": [
        "C:/Users/<you>/.workbuddy/skills/agent-workbench/plugins/wb-mcp.mjs"
      ],
      "env": {
        "WB_TOKEN": "<your-token-or-env-ref>",
        "WB_URL": "https://your-workbench.example.com"
      }
    }
  }
}
```

- 离线桌面版：删掉 `WB_URL` 项，自动发现本地端口。
- 若你的 WorkBuddy 版本支持环境变量引用，优先引用系统环境变量 `WB_TOKEN`，避免在配置文件中保存明文令牌。
- 也可以把令牌写入仅当前用户可读的文件，并在 `args` 中追加 `"--token-file", "C:/Users/<you>/.workbench/token"`。
- 如客户端使用其他配置键名（例如 `mcp.servers`），保留 `command` / `args` / `env` 内容并映射到对应键即可。

`wb-mcp.mjs` 暴露 10 个工具：`wb_status`、`wb_today`、`wb_projects`、`wb_tasks`、`wb_events`、`wb_inbox`、`wb_propose`、`wb_apply`、`wb_undo`、`wb_schema`；与 CLI 共用 B1 写入闸门和隐私隔离，不会绕过服务端权限。

---

## 三、通用验收步骤

安装任意客户端后按以下顺序核验：

1. 帮助与连通性：

   ```bash
   node <技能目录>/scripts/wb.mjs help
   node <技能目录>/scripts/wb.mjs status --human
   ```

2. 只读盘点：

   ```bash
   node <技能目录>/scripts/wb.mjs today
   node <技能目录>/scripts/wb.mjs stale
   node <技能目录>/scripts/wb.mjs inbox
   ```

3. 建议卡预演（不落库）：

   ```bash
   node <技能目录>/scripts/wb.mjs propose --action task.create --file task.json --summary "连接测试" --dry-run
   ```

4. 错误路径检查：
   - 不带 `WB_TOKEN`/`--token-file` 或直写关闭时调用 `apply` → 退出码 `3`；
   - 不存在的命令 → 退出码 `2`；
   - 工作台未启动 → 退出码 `5`（离线版请确认桌面端已启动并生成 `runtime.json`）。

## 四、常见问题

- **离线版连不上**：确认 Workbench 桌面端已启动；查看 `~/.workbench/runtime.json` 是否存在且 `baseUrl` 正确；或手动 `--url http://127.0.0.1:18097`。
- **云版本 401/403**：检查 `WB_URL` 是否指向正确实例、令牌是否有效且未过期、令牌所属账号是否有对应项目权限。
- **`direct_write_disabled`**：这是正常的 B1 保护。请使用 `propose` 提交待确认建议卡，或由用户在 Workbench 中显式开启受信任 Agent 直写后再试。
- **隔离项目看不到**：当项目设置 `ai_scope_policy = 'isolated'` 时，外部 Agent 读取会被拒绝或过滤，这是预期的隐私隔离，不要尝试绕过。
- **Windows 找不到 `node`**：安装 Node.js 22 LTS，或改用桌面端自带的 Node 可执行文件运行同一份 `wb.mjs` / `wb-mcp.mjs`。
