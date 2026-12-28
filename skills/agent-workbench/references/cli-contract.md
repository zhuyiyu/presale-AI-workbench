# CLI Contract（`wb.mjs` V3 完整契约）

`scripts/wb.mjs` 是零依赖单文件 CLI（Node 22+ 内置模块）。本文件是外部 Agent 与开发者对接的完整参考。

## 1. 地址发现顺序（`WB_URL`）

按优先级从高到低：

1. `--url <url>` 命令行参数
2. 环境变量 `WB_URL`
3. 运行时发现文件：
   - 若设置了 `WB_RUNTIME_FILE`，只读该路径；
   - 否则读 `~/.workbench/runtime.json`（Windows 为 `%USERPROFILE%\.workbench\runtime.json`）；
   - 解析 JSON 并取 `baseUrl`，仅当它是合法的 `http(s)://` 地址时采用；文件缺失、损坏或字段非法则安全忽略。
4. 兜底默认值：`http://127.0.0.1:18097`

离线桌面版启动后会写入 `runtime.json`（只含非敏感元数据，不含令牌）：

```json
{
  "baseUrl": "http://127.0.0.1:18097",
  "port": 18097,
  "pid": 12345,
  "edition": "personal",
  "startedAt": "2026-12-25T00:00:00Z"
}
```

## 2. 认证与环境变量

| 名称 | 说明 |
| --- | --- |
| `WB_TOKEN` | 首选。Bearer 令牌（`wba_*`），由工作台「设置 → 外部助手接入」生成 |
| `--token-file <path>` | 从文件读取令牌并去除首尾空白；优先级高于 `WB_TOKEN` |
| `WB_ACTOR` / `--actor <label>` | 可选的操作者标识，默认 `wb-cli`，通过 `X-WB-Actor` 发送 |
| `WB_URL` / `--url <url>` | 工作台地址（见上节） |
| `WB_RUNTIME_FILE` | 可选，覆盖 `~/.workbench/runtime.json` 发现路径 |
| `--human` | 输出可读摘要而非 JSON（默认输出 JSON） |
| `--help` / `help` | 输出帮助 JSON（含命令清单与退出码） |

安全约束：

- 禁止通过命令行明文参数传递令牌，CLI 会直接以退出码 `2` 拒绝。
- 令牌不会出现在 stdout、stderr 或错误 JSON 中；请求使用 `Authorization: Bearer <token>` 头。
- 所有请求均 `redirect: 'error'`，避免重定向泄露令牌。

## 3. 退出码

| 退出码 | 常量 | 含义 | 典型场景 |
| --- | --- | --- | --- |
| `0` | `OK` | 成功 | HTTP 2xx 且业务 `ok !== false` |
| `2` | `USAGE` | 用法 / 输入校验错误 | 未知命令、缺参数、JSON 非法、明文令牌参数、HTTP 400/404/422 等 4xx |
| `3` | `AUTH` | 认证 / 权限错误 | HTTP 401/403，含 `direct_write_disabled`（应改走 `propose`） |
| `4` | `CONFLICT` | 版本或状态冲突 | HTTP 409，如 `version_conflict`、重复撤销 |
| `5` | `SERVER` | 网络或服务端错误 | 无法连接、超时、HTTP 5xx |

失败时 stdout 为空，stderr 输出统一错误信封：

```json
{
  "ok": false,
  "error": {
    "code": "auth_error | usage_error | conflict | server_error | <服务端 code>",
    "message": "错误说明",
    "httpStatus": 403
  }
}
```

其中 `code` 优先取服务端返回的 `code`（如 `direct_write_disabled`、`version_conflict`、`validation_error`）；`httpStatus` 仅在 HTTP 失败时出现。

## 4. 通用约定

- 默认输出格式化 JSON（`JSON.stringify(data, null, 2)`）；`--human` 输出中文摘要。
- 输入 JSON 可通过 `--file <path>` 或 `--stdin` 提供；`--file` 也接受 `--file=<path>` 写法。
- 布尔开关：`--dry-run`、`--human`、`--stdin`。
- 查询参数会自动进行 URL 编码。
- 所有 `POST` 请求带 `Content-Type: application/json`。

## 5. 子命令参考

### 5.1 `help` / `--help`

```bash
node scripts/wb.mjs help
```

返回帮助 JSON：

```json
{
  "ok": true,
  "usage": "wb <command> [options]",
  "env": ["..."],
  "baseUrlResolution": ["--url <url>", "WB_URL", "WB_RUNTIME_FILE / ~/.workbench/runtime.json (baseUrl)", "http://127.0.0.1:18097"],
  "commands": ["..."],
  "exitCodes": { "OK": 0, "USAGE": 2, "AUTH": 3, "CONFLICT": 4, "SERVER": 5 }
}
```

### 5.2 `status`

```bash
node scripts/wb.mjs status
```

- 请求：`GET /api/agent/status`
- 响应要点：

```json
{
  "ok": true,
  "version": "3.0.0-m1",
  "revision": 12,
  "directWriteEnabled": false,
  "channelOnline": false,
  "capabilityMode": "propose-only",
  "counts": { "projects": 4, "tasks": 18, "notes": 6, "events": 3, "pendingInbox": 2 },
  "sentinel": {
    "today": "2026-12-25",
    "staleDays": 7,
    "nearDueDays": 3,
    "total": 5,
    "counts": { "overdueTasks": 2, "overdueFollowUps": 1, "nearDueNoTasks": 1, "staleProjects": 1 }
  }
}
```

### 5.3 `schema` / `actions` / `action <name>`

```bash
node scripts/wb.mjs schema
node scripts/wb.mjs actions
node scripts/wb.mjs action task.create --file task.json --dry-run
```

- `schema`：`GET /api/agent/schema` → `{ ok: true, version, actions: [ActionContract] }`，写操作前应据此确认字段约束。
- `actions`：`GET /api/actions` → `{ ok: true, actions: [ActionContract] }`。
- `action <name>`：`POST /api/actions/<name>`，请求体为动作信封：

```json
{
  "via": "cli",
  "payload": { "title": "整理会议纪要", "projectId": "proj_123" },
  "baseVersion": 3,
  "idempotencyKey": "optional-key",
  "dryRun": false
}
```

参数：`--file <path>` 或 `--stdin`（必填）；`--base-version N` / `--base-revision N`；`--idempotency-key K`；`--dry-run`。
若输入文件是 `{ "payload": {...}, "baseVersion": N, "idempotencyKey": "K" }` 包装，CLI 会自动解包 `payload` / `input` 并读取版本与幂等键。

### 5.4 `today`

```bash
node scripts/wb.mjs today
node scripts/wb.mjs today --date 2026-12-25
```

- 请求：`GET /api/agent/today[?date=YYYY-MM-DD]`
- 响应：`{ ok: true, today, focus: [...], dueTasks: [...], waitingTasks: [...], events: [...], taskBlocks: [...], sentinel: {...} }`

### 5.5 `stale`

```bash
node scripts/wb.mjs stale
node scripts/wb.mjs stale --stale-days 7 --near-due-days 3
```

- 请求：`GET /api/agent/stale[?staleDays=7&nearDueDays=3]`
- 响应：

```json
{
  "ok": true,
  "today": "2026-12-25",
  "staleDays": 7,
  "nearDueDays": 3,
  "total": 4,
  "counts": { "overdueTasks": 1, "overdueFollowUps": 1, "nearDueNoTasks": 1, "staleProjects": 1 },
  "overdueTasks": [{ "id": "t1", "projectId": "p1", "title": "...", "dueDate": "2026-12-20", "overdueDays": 5 }],
  "overdueFollowUps": [{ "id": "t2", "projectId": "p2", "title": "...", "followUpDate": "2026-12-22", "overdueDays": 3 }],
  "nearDueNoTasks": [{ "id": "p3", "name": "...", "dateLabel": "截止日", "date": "2026-12-27" }],
  "staleProjects": [{ "id": "p4", "name": "...", "idleDays": 12 }]
}
```

### 5.6 `projects`

```bash
node scripts/wb.mjs projects
node scripts/wb.mjs projects --status all --q 客户名
```

- 请求：`GET /api/agent/projects[?status=active|all&q=keyword]`（默认 `status=active`）
- 响应：`{ ok: true, projects: [...] }`

### 5.7 `tasks`

```bash
node scripts/wb.mjs tasks
node scripts/wb.mjs tasks --status open --project proj_123 --group-by time
```

- 请求：`GET /api/agent/tasks[?status=open|done|waiting|all&projectId=id&groupBy=time|project]`
- `--project`（也接受 `--project-id`）映射为 `projectId`；默认 `status=open`。
- 响应：`{ ok: true, today, tasks: [...], groups?: [...] }`（仅 `--group-by` 时包含 `groups`）。

### 5.8 `events`

```bash
node scripts/wb.mjs events --from 2026-12-22 --to 2026-12-28
```

- 请求：`GET /api/agent/events[?from=YYYY-MM-DD&to=YYYY-MM-DD]`
- 响应：`{ ok: true, from, to, events: [...], taskBlocks: [...], items: [...] }`

### 5.9 `inbox`

```bash
node scripts/wb.mjs inbox
```

- 请求：`GET /api/agent/inbox`
- 响应：`{ ok: true, items: [InboxSuggestion] }`（仅 `status = 'pending'` 的建议）

### 5.10 `propose`（默认 B1 写入）

```bash
node scripts/wb.mjs propose --file suggestions.json --dry-run
node scripts/wb.mjs propose --file suggestions.json --project-id proj_123 --summary "会议纪要整理"
node scripts/wb.mjs propose --stdin --project-id proj_123 --summary "整理待办" <<'JSON'
{ "targetAction": "task.create", "payload": { "title": "跟进合同" }, "summaryZh": "新增跟进任务" }
JSON
node scripts/wb.mjs propose --action task.create --file payload.json --project-id proj_123 --summary "整理会议待办" --dry-run
```

- 请求：`POST /api/agent/propose`
- 参数：
  - `--file <path>` 或 `--stdin`：JSON 输入（可选，若用 `--action` 可只提供 payload）
  - `--action <name>`：动作名（如 `task.create`、`event.create`、`note.create`）
  - `--project-id <id>`（别名 `--project <id>`）
  - `--summary <text>`：建议摘要（中文）
  - `--dry-run`：仅校验与预演，不落库
- 输入 JSON 支持三种形态：
  1. 建议数组：`[{ "targetAction": "task.create", "payload": { ... }, "summaryZh": "..." }]`
  2. 包装对象：`{ "projectId": "...", "summary": "...", "suggestions": [ ... ] }`
  3. 单条建议对象：`{ "targetAction" | "action" | "type": "...", "payload": { ... }, "summaryZh": "..." }`
- 请求体：

```json
{
  "projectId": "proj_123",
  "summary": "会议纪要整理",
  "actor": "wb-cli",
  "dryRun": false,
  "suggestions": [
    {
      "targetAction": "task.create",
      "payload": { "title": "跟进合同", "dueDate": "2026-12-28" },
      "summaryZh": "为项目新增跟进任务",
      "projectId": "proj_123"
    }
  ]
}
```

- 响应：

```json
{
  "ok": true,
  "dryRun": false,
  "count": 1,
  "items": [{ "id": "inb_...", "status": "pending", "action_name": "task.create", "summary_zh": "..." }]
}
```

> `propose` 不消耗直写权限；即使 `directWriteEnabled = false` 也可正常提交建议卡。

### 5.11 `apply`（直写）

```bash
# 通过 /api/actions/<action> 执行（推荐显式指定 --action）
node scripts/wb.mjs apply --action task.update --file payload.json --base-version 3 --idempotency-key K1 --dry-run
node scripts/wb.mjs apply --action task.update --file payload.json --base-version 3 --idempotency-key K1

# 或通过 /api/agent/apply 提交完整信封
node scripts/wb.mjs apply --file envelope.json --dry-run
```

- 参数：
  - `--action <name>`：动作名；提供时请求 `POST /api/actions/<name>`，否则请求 `POST /api/agent/apply`
  - `--file <path>` 或 `--stdin`：动作 payload 或完整信封
  - `--dry-run`：仅预演，不写入
  - `--idempotency-key <key>`：幂等键（重放返回首次结果）
  - `--base-version N` / `--base-revision N`：乐观锁版本
- 当使用 `--action` 时，请求体为动作信封：

```json
{
  "via": "cli",
  "payload": { "id": "task_1", "title": "新标题" },
  "baseVersion": 3,
  "idempotencyKey": "K1",
  "dryRun": false
}
```

- 响应（真实执行）：

```json
{
  "ok": true,
  "actionName": "task.update",
  "batchId": "bat_...",
  "data": { "task": { "id": "task_1", "version": 4 } }
}
```

- 预演响应：`{ "ok": true, "actionName": "task.update", "dryRun": true, "data": {...} }`（无 `batchId`）。
- 服务端未开启直写时返回 HTTP 403 `direct_write_disabled` → CLI 退出码 `3`；此时应改用 `propose`。

### 5.12 `undo`（撤销变更批次）

```bash
node scripts/wb.mjs undo bat_abc123
node scripts/wb.mjs undo --batch-id bat_abc123
```

- 请求：`POST /api/actions/inbox.undo`，请求体严格为：

```json
{ "payload": { "batchId": "bat_abc123" } }
```

- 响应：

```json
{
  "ok": true,
  "actionName": "inbox.undo",
  "data": { "undoneBatchId": "bat_abc123", "restoredCount": 2 }
}
```

- 退出码映射：HTTP 200 → `0`；HTTP 401/403 → `3`；HTTP 409（批次已撤销或数据已被修改）→ `4`；HTTP 404/400 → `2`。

### 5.13 `doc get` / `doc put`

```bash
node scripts/wb.mjs doc get --project proj_123
node scripts/wb.mjs doc get --project proj_123 --task task_1
node scripts/wb.mjs doc put --project proj_123 --base-version 2 --file doc.md --dry-run
node scripts/wb.mjs doc put --project proj_123 --task task_1 --base-version 0 --stdin < doc.md
```

- `doc get`：`GET /api/agent/doc?projectId=<id>[&taskId=<id>]`
  - 响应：`{ ok: true, projectId, taskId, version, markdown }`
- `doc put`：`POST /api/agent/doc`
  - 参数：`--project`（别名 `--project-id`）、`--task`（别名 `--task-id`）、`--base-version <非负整数>`（必填）、`--file` / `--stdin`、`--dry-run`
  - 请求体：`{ projectId, taskId, baseVersion, markdown, dryRun }`
  - 实际调用 `doc.save` 动作；响应为动作执行结果（含 `batchId`，可撤销）。

### 5.14 `export`

```bash
node scripts/wb.mjs export
node scripts/wb.mjs export --format json --out ./wb-export.json
node scripts/wb.mjs export --format markdown --out ./wb-export
```

- 请求：`GET /api/agent/export?format=json|markdown`（默认 `json`）
- 无 `--out` 时直接输出导出 JSON：`{ ok, format, exportedAt, counts: { projects, tasks, events }, projects, tasks, events }`
- 带 `--out` 时写文件/目录，并输出：
  - JSON：`{ ok: true, format: "json", outFile, counts }`
  - Markdown：`{ ok: true, format: "markdown", outDir, fileCount }`（按响应中 `files[]` 写入）

### 5.15 `import`

```bash
node scripts/wb.mjs import --file projects.csv --kind projects --mode propose --strategy skip --dry-run
node scripts/wb.mjs import --file data.json --mode propose --dry-run
```

- 请求：`POST /api/agent/import`
- 参数：`--file <path>` 或 `--stdin`（必填）；`--format json|csv`（缺省按 `.csv` 后缀推断）；`--kind projects|tasks`（CSV，默认 `projects`）；`--mode propose|direct`（默认 `propose`）；`--strategy skip|overwrite`（默认 `skip`）；`--dry-run`。
- 请求体：
  - CSV：`{ format: "csv", kind, text, mode, strategy, dryRun }`
  - JSON：`{ format: "json", payload, mode, strategy, dryRun }`
- 默认 `mode=propose`，与 B1 建议优先原则一致。

### 5.16 V3.1 新增 L1 资源级写子命令与 L2 智能预检命令

- **L1 资源级子命令**（均支持 `--dry-run`、`--human`、`--base-version`、`--idempotency-key`，直写门禁同 `apply`）：
  - `project create|update|progress|archive|delete|detail`
  - `task add|update|done|postpone|wait|schedule|top3|delete`
  - `event create|update|move|delete`
  - `note add|update|pin|delete`
  - `capture add|list|triage|status|archive|delete`
  - `followup list|draft|snooze`
  - `shutdown preview|commit`
  - `inbox [list|update|confirm|ignore]`
  - `settings get|set|policy|token-create|token-revoke`
  - `undo [<batchId> | --batch-id <id>]`（省略批次 ID 时自动撤销最近一笔活跃变更）
- **L2 智能只读/预检命令**（严格排除 `ai_scope_policy = 'isolated'` 隐私项目）：
  - `context [<id> | --q <keyword>] [--limit N]` → `GET /api/agent/context`
  - `impact --action <name> (--file path | --stdin | --id ... --due ... --start ... --end ...)` → `POST /api/agent/impact`
  - `brief <projectId> [--days 7] [--format json|text|markdown]` → `GET /api/agent/brief/:projectId`（0 内部 ID）
  - `triage [--limit 20]` → `GET /api/agent/triage`
  - `digest [--mode morning|evening] [--date YYYY-MM-DD]` → `GET /api/agent/digest`

---

## 6. 快速验证清单

```bash
node scripts/wb.mjs help
node scripts/wb.mjs status --human
node scripts/wb.mjs schema
node scripts/wb.mjs today --date 2026-12-25
node scripts/wb.mjs stale
node scripts/wb.mjs inbox
```

退出码与错误码可通过故意错误输入验证（如未知命令 → `2`，缺失令牌或 `direct_write_disabled` → `3`，已撤销批次重复 undo → `4`）。
