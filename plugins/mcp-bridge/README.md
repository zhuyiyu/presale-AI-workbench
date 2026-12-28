# Personal Workbench MCP Bridge（`wb-mcp.mjs`）

零依赖、单文件的 MCP（Model Context Protocol）stdio 薄桥：把 Personal Workbench V3 的 Agent HTTP API 暴露为 10 个 MCP 工具，供只能通过 MCP 接入的客户端（如部分 WorkBuddy / OpenCode / 桌面 MCP 宿主）使用。

- **零第三方依赖**：只使用 Node 22+ 内置模块（`node:fs`、`node:os`、`node:path`、`node:url`、全局 `fetch`）。
- **两种 stdio 帧格式**：同时兼容换行分隔 JSON（NDJSON，MCP 2024-11-05+ 标准）与 `Content-Length: N\r\n\r\n` 帧格式，并**以与请求相同的格式响应**。
- **不绕过安全闸门**：所有写入仍由服务端强制 B1 待确认建议闸门、`direct_write_enabled` 权限与 `ai_scope_policy = 'isolated'` 隐私隔离。
- **令牌不落日志**：只从 `WB_TOKEN` 环境变量或 `--token-file` 读取，不向 stdout/stderr 输出令牌；明文令牌命令行参数会被直接拒绝。
- **零配置发现离线桌面版**：自动读取 `~/.workbench/runtime.json` 的 `baseUrl`。

## 启动方式

```bash
# 离线桌面版：无需 WB_URL，自动发现 runtime.json
WB_TOKEN="..." node plugins/mcp-bridge/wb-mcp.mjs

# 云版本
WB_URL="https://your-workbench.example.com" WB_TOKEN="..." node plugins/mcp-bridge/wb-mcp.mjs

# 使用令牌文件 / 自定义运行时发现文件
node plugins/mcp-bridge/wb-mcp.mjs --token-file ~/.workbench/token
WB_RUNTIME_FILE=/path/to/runtime.json node plugins/mcp-bridge/wb-mcp.mjs
```

命令行参数仅支持：

| 参数 | 说明 |
| --- | --- |
| `--url <url>` | 覆盖工作台地址（最高优先级） |
| `--token-file <path>` | 从文件读取令牌（优先级高于 `WB_TOKEN`） |
| `--help` | 打印帮助 JSON 并退出（非 MCP 模式） |

## 地址与认证解析顺序

1. 工作台地址：`--url` > `WB_URL` > `WB_RUNTIME_FILE`（否则 `~/.workbench/runtime.json`）中的 `baseUrl`（须为合法 `http(s)://`）> `http://127.0.0.1:18097`
2. 令牌：`--token-file` > `WB_TOKEN` > 空（仅允许只读公开/本地无鉴权场景；正常实例请配置令牌）

请求头：`Authorization: Bearer <token>`（配置令牌时）、`Accept: application/json`、`X-WB-Actor: wb-mcp`。

## 协议支持

| 方法 | 说明 |
| --- | --- |
| `initialize` | 返回 `{ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "personal-workbench-mcp", version: "3.0.0" } }` |
| `notifications/initialized` | 通知，无响应 |
| `ping` | 返回 `{}` |
| `tools/list` | 返回 10 个工具及 JSON Schema |
| `tools/call` | 调用工具并转发到工作台 REST API |
| `resources/list` / `prompts/list` / `logging/setLevel` | 返回空结果（兼容部分客户端） |

- 输入为 NDJSON 时输出 NDJSON；输入为 `Content-Length` 帧时输出 `Content-Length` 帧。
- 带 `id` 的消息返回响应；不带 `id` 的通知（JSON-RPC notification）不返回任何内容。
- JSON 解析失败返回 `-32700`，非法请求返回 `-32600`，未知方法返回 `-32601`，内部异常返回 `-32603`。

## 工具清单（10 个）

| 工具 | HTTP 转发 | 参数 | 说明 |
| --- | --- | --- | --- |
| `wb_status` | `GET /api/agent/status` | 无 | 状态、数量统计、直写开关、风险哨兵汇总 |
| `wb_today` | `GET /api/agent/today` | `date?`（YYYY-MM-DD） | 今日 TOP3、到期/逾期、等待跟进、日程、哨兵 |
| `wb_projects` | `GET /api/agent/projects` | `status?`（`active`/`all`）、`q?` | 项目列表 |
| `wb_tasks` | `GET /api/agent/tasks` | `status?`（`open`/`done`/`waiting`/`all`）、`projectId?`、`groupBy?`（`time`/`project`） | 任务列表与分组 |
| `wb_events` | `GET /api/agent/events` | `from?`、`to?`（YYYY-MM-DD） | 日程与任务时间块 |
| `wb_inbox` | `GET /api/agent/inbox` | 无 | 待确认建议列表 |
| `wb_propose` | `POST /api/agent/propose` | `suggestions[]` 或 `action` + `payload`；`projectId?`、`summary?`、`dryRun?` | 提交 B1 建议卡（默认安全写入） |
| `wb_apply` | `POST /api/actions/<action>` | `action`（必填）、`payload?`、`baseVersion?` / `baseRevision?`、`idempotencyKey?`、`dryRun?` | 直写动作（服务端未开启直写时返回 403） |
| `wb_undo` | `POST /api/actions/inbox.undo` | `batchId`（必填） | 撤销指定变更批次 |
| `wb_schema` | `GET /api/agent/schema` | 无 | 动作契约（字段约束） |

### `wb_propose` 参数示例

```json
{
  "name": "wb_propose",
  "arguments": {
    "projectId": "proj_123",
    "summary": "会议纪要整理",
    "dryRun": true,
    "suggestions": [
      {
        "targetAction": "task.create",
        "payload": { "projectId": "proj_123", "title": "跟进合同修订", "dueDate": "2026-12-28" },
        "summaryZh": "新增合同修订跟进任务"
      }
    ]
  }
}
```

### `wb_apply` / `wb_undo` 示例

```json
{
  "name": "wb_apply",
  "arguments": {
    "action": "task.update",
    "payload": { "id": "task_1", "title": "新标题" },
    "baseVersion": 3,
    "idempotencyKey": "meeting-2026-12-25-1",
    "dryRun": true
  }
}
```

```json
{
  "name": "wb_undo",
  "arguments": { "batchId": "bat_abc123" }
}
```

## 返回与错误格式

成功：

```json
{
  "content": [{ "type": "text", "text": "{\"ok\":true,...}" }],
  "isError": false
}
```

HTTP 错误（例如直写被关闭、未认证、版本冲突）：

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"ok\":false,\"status\":403,\"code\":\"direct_write_disabled\",\"error\":\"...\"}"
    }
  ],
  "isError": true
}
```

网络错误（工作台未启动等）：

```json
{
  "content": [
    { "type": "text", "text": "{\"ok\":false,\"code\":\"network_error\",\"error\":\"...\"}" }
  ],
  "isError": true
}
```

未知工具或缺少必填参数（如 `wb_undo` 无 `batchId`、`wb_apply` 无 `action`）同样返回 `isError: true` 与 `{ ok: false, code: "unknown_tool" | "validation_error", error }`，不会导致服务崩溃。

## 客户端配置示例

### OpenCode（`opencode.json`）

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "personal-workbench": {
        "type": "local",
        "command": ["node", "/path/to/plugins/mcp-bridge/wb-mcp.mjs"],
        "environment": {
          "WB_TOKEN": "{env:WB_TOKEN}"
        }
      }
    }
  }
}
```

> 旧版 OpenCode 若使用扁平 `mcp.<name>` 结构，去掉 `servers` 包装即可；离线桌面版无需 `WB_URL`，云版本增加 `"WB_URL": "https://your-workbench.example.com"`。

### WorkBuddy / 通用 MCP 客户端（`mcpServers`）

```json
{
  "mcpServers": {
    "personal-workbench": {
      "command": "node",
      "args": ["C:/Users/<you>/.workbuddy/skills/agent-workbench/plugins/wb-mcp.mjs"],
      "env": {
        "WB_URL": "https://your-workbench.example.com"
      }
    }
  }
}
```

令牌优先放在系统环境变量 `WB_TOKEN`（客户端继承进程环境时无需写入配置），或通过 `args` 追加 `"--token-file", "C:/Users/<you>/.workbench/token"`。

## 手动验证（无客户端）

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | WB_TOKEN="..." node plugins/mcp-bridge/wb-mcp.mjs
```

Content-Length 帧同理：读取响应头 `Content-Length: N` 后读取 N 字节 JSON 即可。stdout 只输出协议帧，不会打印启动日志或令牌；诊断信息只写 stderr。
