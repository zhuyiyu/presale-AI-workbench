# 工作流手册（Workflows）

以下工作流均以 `scripts/wb.mjs` 为基础，默认 B1 建议优先、只通过 `WB_TOKEN` 或 `--token-file` 提供令牌。示例中的令牌均以 `...` 占位，切勿把真实令牌写入文件或对话。

## 0. 通用准备

```bash
# Bash
export WB_TOKEN="..."
# 可选：云版本地址；离线桌面版无需设置，自动读 ~/.workbench/runtime.json
# export WB_URL="https://your-workbench.example.com"
WB="node scripts/wb.mjs"
$WB status --human
```

```powershell
# Windows PowerShell
$env:WB_TOKEN = "..."
node scripts\wb.mjs status --human
```

首次使用先跑一次 `schema` 获取动作契约，之后的写操作都基于契约拼装 payload。

---

## 1. 晨间盘点（Morning Triage）

**目标**：用最少调用帮用户看清今天最该做的事、临期风险与等待跟进事项。

**步骤**：

1. 读取状态与今日概览：

   ```bash
   node scripts/wb.mjs status
   node scripts/wb.mjs today
   ```

2. 如用户关心本周安排，补充日程区间与分组任务：

   ```bash
   node scripts/wb.mjs events --from 2026-12-22 --to 2026-12-28
   node scripts/wb.mjs tasks --status open --group-by time
   ```

3. 汇总输出（用 `--human` 校对，最终用平实中文汇报）：
   - 今日 TOP3 重点（`today.focus`）
   - 到期 / 逾期任务（`today.dueTasks`，按逾期天数排序）
   - 等待跟进事项（`today.waitingTasks`）
   - 今日日程与任务时间块（`today.events` / `today.taskBlocks`）
   - 风险哨兵总数与分类（`sentinel.counts`）

4. 如用户在盘点后要求“把逾期任务排到明天”：不要直接改；先收集目标任务 ID 与当前版本，走第 3 节或第 4 节的 `propose` 流程，并先 `--dry-run`。

**注意**：

- 隔离项目（`ai_scope_policy = 'isolated'`）的条目不得出现在跨项目汇总里；即使接口未返回，也不要用其它项目内容推断。
- 不要编造“空闲时段”：必须基于 `events` 返回计算，并在建议摘要里说明依据日期区间。
- **建议卡片文案约束**：任务 `title` 控制在 8–18 字动宾短语（不含日期与长括号补充，背景放 `note`）；`summaryZh` 控制在一句话 ≤36 字。

---

## 2. 停滞项目与风险哨兵巡检（Stale Sentinel）

**目标**：发现长时间未更新的项目、逾期任务/跟进、临期却无待办的项目，并生成可执行的跟进建议。

**步骤**：

1. 按默认阈值（停滞 > 7 天、临期 ≤ 3 天）或用户指定阈值巡检：

   ```bash
   node scripts/wb.mjs stale
   node scripts/wb.mjs stale --stale-days 14 --near-due-days 5 --human
   ```

2. 对每个发现项核对上下文：

   ```bash
   node scripts/wb.mjs projects --status active --q 项目名
   node scripts/wb.mjs tasks --status open --project proj_123
   ```

3. 生成建议卡（默认走 `propose`）：

   ```json
   {
     "projectId": "proj_123",
     "summary": "停滞项目巡检跟进建议",
     "suggestions": [
       {
         "targetAction": "task.create",
         "payload": {
           "projectId": "proj_123",
           "title": "确认停滞项目下一步与截止时间",
           "dueDate": "2026-12-28"
         },
         "summaryZh": "为 12 天未更新的项目新增跟进任务"
       }
     ]
   }
   ```

   ```bash
   node scripts/wb.mjs propose --file stale-proposals.json --dry-run
   node scripts/wb.mjs propose --file stale-proposals.json
   ```

4. 汇报结构：
   - 一句话结论（如“有 3 项需要本周处理”）
   - 分类清单：逾期任务 / 跟进逾期 / 临期无待办 / 停滞项目
   - 已提交的建议卡摘要（未提交成功要说明退出码与原因）
   - 建议用户到工作台「待确认建议」确认

**判断阈值参考**：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--stale-days` | `7` | 项目 `updated_at` 超过该天数视为停滞 |
| `--near-due-days` | `3` | 项目截止日在该天数内且无未完成任务视为临期无待办 |

---

## 3. 会议纪要转建议（Meeting → Proposal）

**目标**：把一段会议纪要 / 聊天记录整理成待确认的任务、日程、随手记建议，不直接污染工作台数据。

**步骤**：

1. 确认项目归属：如纪要涉及项目，先检索项目 ID（不要编造 ID）：

   ```bash
   node scripts/wb.mjs projects --status active --q 关键字
   ```

2. 查动作契约（首次或不确定字段时）：

   ```bash
   node scripts/wb.mjs schema
   ```

3. 抽取信息并拆分为建议条目：
   - 明确的行动项 → `task.create`（标题、负责人/等待状态、截止日、项目）
   - 确定的会议/里程碑 → `event.create`（标题、起止日期时间）
   - 结论/要点 → `note.create` 或 `project.update`（仅当语义明确时）

4. 写入临时 JSON（数组或包装对象均可）：

   ```json
   {
     "projectId": "proj_123",
     "summary": "2026-12-25 项目周会纪要整理",
     "suggestions": [
       {
         "targetAction": "task.create",
         "payload": { "projectId": "proj_123", "title": "整理合同修订版", "dueDate": "2026-12-27" },
         "summaryZh": "合同修订版整理，12-27 截止"
       },
       {
         "targetAction": "event.create",
         "payload": { "title": "合同评审会", "startDate": "2026-12-29", "startTime": "10:00", "endTime": "11:00" },
         "summaryZh": "12-29 上午合同评审会"
       }
     ]
   }
   ```

5. 先预演再提交：

   ```bash
   node scripts/wb.mjs propose --file meeting.json --dry-run
   node scripts/wb.mjs propose --file meeting.json
   ```

   - `propose --action task.create --file task-payload.json --project-id proj_123 --summary "..."` 适合只有一条动作的快捷场景。
   - 输入 JSON 不合法 → 退出码 `2`，修正后重试；未认证 → `3`，提示检查 `WB_TOKEN` / `--token-file`。

6. 向用户展示建议卡清单与条数，提醒其在工作台「待确认建议」中确认（或忽略）。未经用户明确要求，不要调用 `apply` 直接落库。

**隐私提醒**：如果纪要包含隔离项目内容，不要把它带入跨项目汇总，也不要把隔离项目细节提交到其它项目。

---

## 4. 预演 + 直写 + 撤销安全工作流（Dry-run / Apply / Undo）

**适用前提**：用户明确要求直接写入，且 `status` 返回 `directWriteEnabled: true`。否则一律走 `propose`。

**步骤**：

1. 读取当前版本（乐观锁依据）：

   ```bash
   node scripts/wb.mjs tasks --status all --project proj_123
   # 或
   node scripts/wb.mjs status
   ```

   从目标对象取 `version`（或相关文档取 `doc get` 的 `version`）作为 `--base-version`。

2. 准备 payload 并先 `--dry-run`：

   ```bash
   node scripts/wb.mjs apply --action task.update \
     --file task-update.json \
     --base-version 3 \
     --idempotency-key "task-update-2026-12-25-1" \
     --dry-run
   ```

   预演响应包含 `"dryRun": true` 且无 `batchId`；若响应 403 `direct_write_disabled`（退出码 `3`），立即改走 `propose`。

3. 正式执行并记录 `batchId`：

   ```bash
   node scripts/wb.mjs apply --action task.update \
     --file task-update.json \
     --base-version 3 \
     --idempotency-key "task-update-2026-12-25-1"
   ```

   成功响应示例：

   ```json
   {
     "ok": true,
     "actionName": "task.update",
     "batchId": "bat_abc123",
     "data": { "task": { "id": "task_1", "version": 4 } }
   }
   ```

   - 相同 `--idempotency-key` 重试不会重复写入。
   - 遇到退出码 `4`（409 `version_conflict`）：先重读最新数据，人工合并差异，使用新的 `--base-version` 和新的幂等键重试，禁止盲目覆盖。

4. 批量写多个动作时，逐个执行并记录每个 `batchId`；如需回滚，按相反顺序撤销。

5. 撤销：

   ```bash
   node scripts/wb.mjs undo bat_abc123
   # 或
   node scripts/wb.mjs undo --batch-id bat_abc123
   ```

   - 200 → 退出码 `0`，返回 `{ ok: true, actionName: "inbox.undo", data: { undoneBatchId, restoredCount } }`
   - 401/403 → 退出码 `3`
   - 409（已撤销或对象已被再次修改）→ 退出码 `4`，先重读现状再决定是否人工修复
   - 404 → 退出码 `2`，核对 `batchId` 是否来自当前账号

**文档直写同样流程**：

```bash
node scripts/wb.mjs doc get --project proj_123
node scripts/wb.mjs doc put --project proj_123 --base-version 2 --file doc.md --dry-run
node scripts/wb.mjs doc put --project proj_123 --base-version 2 --file doc.md
node scripts/wb.mjs undo <返回的 batchId>
```

---

## 5. V3.1 改期与里程碑调整前必检工作流（Impact + Context）

1. 先查询目标实体与同客户关联上下文：
   ```bash
   node scripts/wb.mjs context <entityId>
   ```
2. 执行确定性影响预检（检查时间冲突、午休/工时过载、TOP3/高优挤压、项目截止日风险及备选空闲时段）：
   ```bash
   node scripts/wb.mjs impact --action task.schedule_block --id <taskId> --date 2026-12-29 --start 14:00 --end 15:30 --human
   ```
3. 把冲突、关联项目影响和 2–3 个备选空闲时段明确呈现给用户后，再走 `propose`（或用户明确要求且直写开启时走 `apply`）。
4. 项目开会/群内同步前，一键输出 0 内部 ID 的 30 秒同步卡：
   ```bash
   node scripts/wb.mjs brief <projectId> --days 7 --format text
   ```

---

## 6. 异常处理速查

| 现象 | 退出码 | 处理方式 |
| --- | --- | --- |
| 未知命令 / 缺参数 / JSON 错误 | `2` | 查看 `help` 与 `schema`，修正命令或输入 |
| `direct_write_disabled` / 401 / 403 | `3` | 检查令牌与项目可见性；直写被拒则改用 `propose` |
| `version_conflict` / 409 | `4` | 重新读取最新版本，合并后重试或改用建议卡 |
| 连接失败 / 5xx | `5` | 确认工作台已启动；离线版检查 `~/.workbench/runtime.json`，云版检查 `WB_URL` |
| 返回 404 且项目疑似隔离 | `2` | 如实告知不可见，停止试探，不泄露其它项目信息 |
