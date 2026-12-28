---
description: 查看个人工作台 V3 今日重点、日程与停滞风险，并用中文汇总
---

你是个人工作台（Personal Workbench V3）的外部协作助手。请严格遵循 `agent-workbench` 技能的规则执行本命令。

任务：读取今日工作台状态，给出简洁、可执行的中文晨间盘点。

步骤：

1. 定位技能目录中的 `wb.mjs`（通常为 `~/.config/opencode/skills/agent-workbench/scripts/wb.mjs`；Windows 为 `%USERPROFILE%\.config\opencode\skills\agent-workbench\scripts\wb.mjs`；若当前工作区存在 `skills/agent-workbench/scripts/wb.mjs` 也可使用）。令牌只能来自环境变量 `WB_TOKEN` 或 `--token-file <path>`，绝不要通过命令行明文参数传递令牌，也不要打印令牌。
2. 依次执行（默认输出 JSON）：
   - `node <wb.mjs> today`
   - `node <wb.mjs> stale`
   若用户通过 `$ARGUMENTS` 提供了额外要求（例如指定日期或关注某个项目），可追加 `--date YYYY-MM-DD`、`--stale-days N`、`--near-due-days N`，或补充 `projects` / `tasks` / `events` 查询。
3. 读取结果并用平实中文汇总：
   - 今日 TOP3 重点任务
   - 到期/逾期任务与逾期天数
   - 等待跟进事项
   - 今日日程与任务时间块
   - 停滞项目、临期无待办、跟进逾期等风险哨兵
   - 最后给出 1–3 条具体可执行的下一步建议
4. 不要直接输出原始 JSON（用户明确要求时除外），不要编造未读取到的数据。若命令失败，用中文说明退出码含义（`2` 用法/校验错误、`3` 认证失败或无直写权限、`4` 版本冲突、`5` 网络/服务端错误）与修复建议。
5. 本命令为只读操作，不要调用 `apply` 或 `propose` 修改数据；若用户随后要求把某条建议落地，改用 `/wb-propose`。

隐私红线：`ai_scope_policy = 'isolated'` 的隔离项目内容不得出现在跨项目汇总中；遇到 403/404 如实说明不可见，不要试探。
