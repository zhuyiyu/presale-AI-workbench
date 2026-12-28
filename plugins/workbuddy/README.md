# WorkBuddy Adapter（个人工作台助手）

把 Personal Workbench V3 接入 WorkBuddy：通过技能 ZIP 导入或一行 PowerShell 安装脚本，把通用 Skill 安装到 `~\.workbuddy\skills\agent-workbench`，并附带可选的零依赖 stdio MCP 薄桥 `wb-mcp.mjs`。

## 文件说明

```text
plugins/workbuddy/
├── README.md
└── install-workbuddy-skill.ps1    # Windows PowerShell 安装脚本（无需管理员权限）
```

技能内容来自 `skills/agent-workbench/`；MCP 薄桥来自 `plugins/mcp-bridge/wb-mcp.mjs`（安装后位于目标目录 `plugins\wb-mcp.mjs`）。

## 安装方式 A：导入技能 ZIP（推荐）

1. 在仓库根目录生成技能包（维护者/发布时执行一次即可）：

   ```powershell
   npm run build:skill-zip
   ```

   产物：`release-artifacts/agent-workbench-skill-v3.zip`（内含 `agent-workbench/SKILL.md`、`scripts/wb.mjs`、`references/*`、`plugins/wb-mcp.mjs` 等）。

2. 打开 WorkBuddy「技能 / Skills」界面，选择导入技能，选中 `agent-workbench-skill-v3.zip`。
3. 导入完成后确认技能名为 `agent-workbench`（显示名「个人工作台助手」）。
4. 在 WorkBuddy 中设置环境变量 `WB_TOKEN`（云版本再加 `WB_URL`），或使用令牌文件。

## 安装方式 B：PowerShell 脚本安装

在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\workbuddy\install-workbuddy-skill.ps1
```

默认安装到：`%USERPROFILE%\.workbuddy\skills\agent-workbench\`

自定义目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\workbuddy\install-workbuddy-skill.ps1 `
  -TargetDir "D:\WorkBuddy\skills\agent-workbench"
```

安装后的目录结构：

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

脚本只写入当前用户目录，不需要管理员权限；重复运行会覆盖更新这些文件。

## 配置令牌与地址

在工作台「设置 → 外部助手接入」生成 `wba_*` 令牌。令牌只放环境变量 `WB_TOKEN` 或 `--token-file <path>`，不要通过命令行明文参数传入，也不要写入仓库或对话。

PowerShell：

```powershell
$env:WB_TOKEN = "..."
# 离线桌面版：无需 WB_URL，自动读取 ~/.workbench/runtime.json（默认 http://127.0.0.1:18097）
# 云版本：
# $env:WB_URL = "https://your-workbench.example.com"
node "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" status --human
```

验证：

```powershell
node "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" help
node "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" today --human
node "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs" stale --human
```

## 常用示例

```powershell
$WB = "$env:USERPROFILE\.workbuddy\skills\agent-workbench\scripts\wb.mjs"

# 只读盘点
node $WB status
node $WB today
node $WB stale
node $WB inbox

# 提交待确认建议卡（B1 默认写入方式，先预演再提交）
node $WB propose --file .\suggestions.json --dry-run
node $WB propose --file .\suggestions.json

# 直写（仅当用户明确要求且服务端已开启直写）与撤销
node $WB apply --action task.update --file .\update.json --base-version 3 --dry-run
node $WB apply --action task.update --file .\update.json --base-version 3
node $WB undo --batch-id <batchId>
```

## 可选：WorkBuddy MCP stdio 配置

若 WorkBuddy 使用 MCP 配置文件（常见为 `mcpServers` 结构），添加：

```json
{
  "mcpServers": {
    "personal-workbench": {
      "command": "node",
      "args": [
        "C:/Users/<you>/.workbuddy/skills/agent-workbench/plugins/wb-mcp.mjs"
      ],
      "env": {
        "WB_TOKEN": "<use-env-var-or-token-file>"
      }
    }
  }
}
```

- 离线桌面版：不要设置 `WB_URL`，自动发现本地端口。
- 云版本：在 `env` 中增加 `"WB_URL": "https://your-workbench.example.com"`。
- 建议把令牌放在系统环境变量 `WB_TOKEN` 中（如果客户端支持引用），或在 `args` 后追加 `"--token-file", "C:/Users/<you>/.workbench/token"`，避免在配置文件中保存明文令牌。
- 若你的 WorkBuddy 版本使用其他键名（如 `mcp.servers`），保留 `command` / `args` / `env` 字段并按实际结构映射。

`wb-mcp.mjs` 提供 10 个工具：`wb_status`、`wb_today`、`wb_projects`、`wb_tasks`、`wb_events`、`wb_inbox`、`wb_propose`、`wb_apply`、`wb_undo`、`wb_schema`，与 CLI 共用同一套 B1 写入闸门、隐私隔离与地址发现逻辑。

## 安全与排障

- 默认只读或提交建议卡；`apply` 直写若未开启会返回 `403 direct_write_disabled`（CLI 退出码 `3`），请改用 `propose`。
- 退出码：`0` 成功、`2` 用法/校验错误、`3` 认证/权限错误、`4` 版本冲突、`5` 网络/服务端错误。
- 隔离项目（`ai_scope_policy = 'isolated'`）不可跨项目引用，遇到 403/404 如实说明不可见即可。
- 离线版连不上：确认桌面端已启动且 `~/.workbench/runtime.json` 存在（`baseUrl` 默认 `http://127.0.0.1:18097`）。
- 完整安装与双形态配置见 `skills/agent-workbench/references/agent-setup.md`。
