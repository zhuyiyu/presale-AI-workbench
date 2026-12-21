# 典型 Agent 协同工作流

## 1. 晨间整理与零 Token 风险巡检
1. 执行 `wb today` 与 `wb stale`。
2. 按「逾期任务 → 跟进逾期 → 临期无待办 → 停滞项目」顺序向用户汇报，不编造缺失字段。
3. 如用户确认需要补充待办或推进计划，构造 `create_task` / `project_progress` 建议 JSON，先跑 `wb propose --dry-run`，再正式 `wb propose` 进入建议收件箱。

## 2. 聊天记录 / 会议纪要一键整理
1. 从用户发来的文本或文档提取明确待办、项目进展、等待对象与日程。
2. 调用 `wb projects --status active` 核对已有项目 ID 与标准阶段（必要时查 `wb schema`）。
3. 调用 `wb propose` 批量入箱，告知用户去右侧「待确认建议」一键确认。

## 3. 项目文档协作
1. `wb doc get --project <id>` 读取原文与 `version`。
2. 基于原文做最小化修订，不丢弃既有记录。
3. 若用户已开启 B1 直写并授权，执行 `wb doc put --project <id> --base-version <v> --dry-run` 校验无冲突后再落盘。
