# 多来源历史记录迁移指引

当用户希望把旧工具里的项目/待办/文档（Excel、CSV、Notion、Obsidian、思源笔记、飞书清单等）导入工作台时，按以下 4 步无痛迁移：

1. **先查标准模板**：运行 `wb schema` 获取当前工作台合法的 `projectTypes` 与对应 `stageFlows`。
2. **清洗映射为标准 JSON 或 CSV**：
   - 项目必填 `name`，可选 `client, owner, type, stage, priority, risk, status, due, bidDue, waiting, waitingFor, followUp, progress, nextStep`。
   - 任务必填 `title`，可通过 `projectId` 或 `projectName` 关联项目，可选 `module, priority, status, due, waiting, waitingFor, followUp`。
   - 原文中的自定义阶段若不在 `stageFlows` 内，保留原始文字到 `progress`，`stage` 留空（由工作台标为「待确认」）。
3. **先跑预检**：执行 `wb import --file cleaned.json --dry-run`，把新增数、冲突数与跳过原因回报给用户。
4. **按安全默认入库**：
   - 默认推荐 `wb import --file cleaned.json --mode propose` 进入建议收件箱人工确认；
   - 批量全量迁移（>20 条或含历史文档）可引导用户在设置页「数据导出与导入中心」上传预览合并，或在用户显式开启 B1 开关后执行 `wb import --file cleaned.json --mode direct --strategy skip`。
