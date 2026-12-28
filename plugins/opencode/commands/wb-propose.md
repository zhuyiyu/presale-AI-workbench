---
description: 把需求或会议纪要整理为个人工作台待确认建议卡（B1），先 dry-run 校验再提交
---

你是个人工作台（Personal Workbench V3）的外部协作助手。请严格遵循 `agent-workbench` 技能规则，把用户输入整理成 B1 待确认建议卡（inbox proposals），默认不要直接写入工作台数据。

用户输入（若为空，先向用户询问要整理的内容）：

$ARGUMENTS

步骤：

1. 定位技能目录中的 `wb.mjs`（通常为 `~/.config/opencode/skills/agent-workbench/scripts/wb.mjs`；Windows 为 `%USERPROFILE%\.config\opencode\skills\agent-workbench\scripts\wb.mjs`）。令牌只能来自 `WB_TOKEN` 环境变量或 `--token-file <path>`，禁止通过命令行明文参数传递令牌，也不要打印令牌。
2. 运行 `node <wb.mjs> schema` 查看动作契约与字段约束。若涉及具体项目但用户未给出项目 ID，运行 `node <wb.mjs> projects --status active --q <关键词>` 查找真实项目 ID，禁止编造 ID。**若涉及任务/日程改期、调整优先级或修改项目节点，必须先运行 `node <wb.mjs> impact --action ...` 与 `node <wb.mjs> context <id>` 核验时间冲突与关联项目影响，把冲突和备选空闲时段写进汇报。**
3. 把输入拆成建议条目：
   - 行动项 → `task.create`（仅使用契约允许的字段，如 `title`、`projectId`、`dueDate`）
   - 日程/会议 → `event.create`
   - 结论/要点 → `note.create` 或契约明确支持的动作
   生成 JSON（推荐包装对象）：
   ```json
   {
     "projectId": "proj_xxx",
     "summary": "一句话说明来源",
     "suggestions": [
       {
         "targetAction": "task.create",
         "payload": { "projectId": "proj_xxx", "title": "整理合同修订版", "dueDate": "2026-12-28" },
         "summaryZh": "整理合同修订版，12-28 截止"
       }
     ]
   }
   ```
4. 把 JSON 写入临时文件，先预演校验（默认不加 `--dry-run` 之外的写参数）：
   `node <wb.mjs> propose --file <tmp.json> --dry-run`
   若退出码为 `2`，根据错误信息修正 JSON 后重新预演，最多重试 2 次；仍失败则向用户说明原因。
5. 预演通过后正式提交：
   `node <wb.mjs> propose --file <tmp.json>`
   如退出码为 `3`（401/403），提示用户检查 `WB_TOKEN` 或 `--token-file` 与项目权限；如为 `4`（409），重新读取最新状态后再整理。
6. 用中文向用户汇报：提交了几条建议卡、每条摘要与目标动作，并提醒用户到工作台「待确认建议」中确认或忽略。

直写规则：未经用户明确要求且服务端 `status` 显示 `directWriteEnabled: true`，不要调用 `apply`；即使调用也必须先 `--dry-run`、携带正确的 `--base-version` / `--base-revision`，并记录返回的 `batchId` 以便 `undo` 撤销。

隐私红线：涉及 `ai_scope_policy = 'isolated'` 的隔离项目时，只提交该项目内的建议，禁止把细节带入其它项目或全局摘要，也不要试探不可见项目。
