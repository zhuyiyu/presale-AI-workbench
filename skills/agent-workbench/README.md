# Agent Workbench Skill（个人工作台助手）

面向外部 Agent 的跨平台技能包：让 **WorkBuddy**、**OpenCode CLI** 以及任何支持 skills / MCP 的 Agent 安全地读写 Personal Workbench V3 的项目、任务、日程、随手记、文档与待确认建议。

- **零依赖**：`scripts/wb.mjs` 只用 Node 22+ 内置模块，无需 `npm install`。
- **默认 B1 安全闸门**：写入默认走「待确认建议卡」（`propose`），由用户在工作台确认；直写需用户明确要求且服务端已开启。
- **零配置发现离线桌面版**：自动读取 `~/.workbench/runtime.json` 的 `baseUrl`，免手填端口。
- **隐私隔离**：严格遵守 `ai_scope_policy = 'isolated'` 项目边界，不把隔离内容带入全局对话。
- **令牌不入参**：只从 `WB_TOKEN` 环境变量或 `--token-file <path>` 读取令牌，不记录、不回显令牌原文。

## 目录结构

```text
agent-workbench/
├── SKILL.md                  # 技能说明（WorkBuddy / OpenCode 通用 frontmatter）
├── README.md                 # 本文件
├── icon.png                  # 技能图标
├── scripts/
│   └── wb.mjs                # 零依赖 CLI 唯一原件（仓库 cli/wb.mjs 为薄兼容入口）
├── references/
│   ├── cli-contract.md       # 子命令、参数、JSON 结构、退出码、端口发现
│   ├── workflows.md          # 晨间盘点 / 停滞巡检 / 会议转建议 / 撤销工作流
│   └── agent-setup.md        # OpenCode CLI 与 WorkBuddy 安装配置
└── plugins/
    └── wb-mcp.mjs            # 可选：零依赖 stdio MCP 薄桥
```

> `plugins/wb-mcp.mjs` 在发布 ZIP 与 WorkBuddy 安装目录中出现；源码位于仓库 `plugins/mcp-bridge/wb-mcp.mjs`。

## 快速开始

1. 准备令牌（在工作台「设置 → 外部助手接入」生成 `wba_*` 令牌），只通过环境变量或令牌文件提供：

   Bash：

   ```bash
   export WB_TOKEN="..."
   node scripts/wb.mjs status
   ```

   Windows PowerShell：

   ```powershell
   $env:WB_TOKEN = "..."
   node scripts\wb.mjs status
   ```

2. 首次接入先查看状态与契约：

   ```bash
   node scripts/wb.mjs status
   node scripts/wb.mjs schema
   node scripts/wb.mjs today
   node scripts/wb.mjs stale
   ```

3. 提交建议（默认 B1，先用 `--dry-run` 校验）：

   ```bash
   node scripts/wb.mjs propose --file suggestions.json --dry-run
   node scripts/wb.mjs propose --file suggestions.json
   ```

## 连接目标

| 场景 | 配置 |
| --- | --- |
| 离线桌面版 | 无需配置：自动读取 `~/.workbench/runtime.json` 的 `baseUrl`（默认 `http://127.0.0.1:18097`） |
| 云版本 | 设置 `WB_URL="https://your-workbench.example.com"`，或传 `--url` |
| 自定义发现文件 | 设置 `WB_RUNTIME_FILE=/path/to/runtime.json`（便于测试/多实例） |

完整地址解析顺序：`--url` > `WB_URL` > `WB_RUNTIME_FILE` / `~/.workbench/runtime.json` 的 `baseUrl` > `http://127.0.0.1:18097`。

## 客户端接入

- **WorkBuddy**：在工作台导入技能 ZIP（`agent-workbench-skill-v3.zip`），或运行 `plugins/workbuddy/install-workbuddy-skill.ps1` 安装到 `~\.workbuddy\skills\agent-workbench`。详见 `plugins/workbuddy/README.md` 与 `references/agent-setup.md`。
- **OpenCode CLI**：运行 `plugins/opencode/install-opencode-plugin.sh`（macOS/Linux）或 `install-opencode-plugin.ps1`（Windows），安装技能与 `/wb-today`、`/wb-propose` 斜杠命令。详见 `plugins/opencode/README.md` 与 `references/agent-setup.md`。
- **MCP 客户端**：配置 `node .../plugins/wb-mcp.mjs` 作为本地 stdio MCP 服务，复用同一套 B1 闸门与令牌策略。详见 `plugins/mcp-bridge/README.md`。

## 退出码

| 退出码 | 含义 | 建议处理 |
| --- | --- | --- |
| `0` | 成功 | 读取 JSON 或摘要 |
| `2` | 用法 / 校验错误 | 修正参数或输入 JSON |
| `3` | 认证 / 无权限（含 `direct_write_disabled`） | 检查 `WB_TOKEN`、权限或改走 `propose` |
| `4` | 版本冲突（409） | 重新读取最新版本后合并重试 |
| `5` | 网络或服务端错误 | 检查工作台是否运行、地址是否正确 |

## 运行与文档

- 产品版本以仓库根 `package.json` 为唯一事实源（可通过 `wb --help` 或 `wb status` 查看）
- 运行环境：Node.js 22+（无第三方依赖）
- 详细文档：`references/cli-contract.md`、`references/workflows.md`、`references/agent-setup.md`
