# `wb` CLI 契约速查

- **默认输出**：标准 JSON（`stdout` 成功，`stderr` 错误）；加 `--human` 输出人类可读文本。
- **环境变量**：`WB_URL`（工作台地址）、`WB_TOKEN`（Bearer Token，绝不走 `--token` 明文参数）、`WB_ACTOR`（审计来源标识）。

## 固定退出码

| 退出码 | 含义 | 处理建议 |
| --- | --- | --- |
| `0` | 成功 | 正常解析 stdout JSON |
| `2` | 参数/校验错误（400/404） | 先跑 `wb schema` 核对字段与阶段枚举 |
| `3` | 鉴权失败或直写未开启（401/403） | 检查 `WB_TOKEN`；若为 `direct_write_disabled`，改用 `wb propose` |
| `4` | 乐观锁冲突（409） | 重新读取最新 `revision` / `version` 后重试 |
| `5` | 网络或服务端异常（5xx） | 检查服务是否在线，勿盲目重复写入 |

## 子命令一览

- `wb status`：返回版本、revision、各集合计数、直写开关与风险哨兵汇总。
- `wb schema`：返回所有合法项目类型、阶段模板、建议类型、统一动作与接口列表。
- `wb actions`：列出所有已注册的统一写动作（`task.create`、`task.update`、`task.postpone`、`task.to_waiting`、`note.create`、`project.update_progress`）及参数说明。
- `wb action <name> (--file path | --stdin) [--base-revision N] [--dry-run]`：调用单个统一写动作（需开启服务端 B1 直写开关，支持 `--dry-run` 预演与乐观锁）。
- `wb today`：返回今日 TOP3、到期/逾期任务、等待跟进、今日日程与风险哨兵。
- `wb stale [--stale-days N] [--near-due-days N]`：零 Token 风险哨兵详情（逾期任务、跟进逾期、临期无待办、停滞项目）。
- `wb projects [--status active|all] [--q keyword]`：查询项目列表。
- `wb tasks [--status open|done|waiting|all] [--project id]`：查询任务列表。
- `wb inbox`：查看当前待确认建议卡。
- `wb propose (--file path | --stdin) [--project id] [--summary text] [--dry-run]`：向建议收件箱提交 1–20 条建议（含 `update_task` 修改模块与标题）。
- `wb apply (--file path | --stdin) [--base-revision N] [--dry-run]`：受信任直写（需服务端开启 B1 开关），支持 `create_project|update_project|create_task|update_task|postpone_task|task_to_waiting|create_note|create_event`。
- `wb doc get --project id [--task id]`：读取项目/任务最新 Markdown 文档与版本号。
- `wb doc put --project id [--task id] --base-version N (--file path | --stdin) [--dry-run]`：乐观锁写入文档（需开启 B1 开关）。
- `wb export [--format json|markdown] [--out path-or-dir]`：导出全量备份或可读 Markdown 目录。
- `wb import --file path [--format json|csv] [--kind projects|tasks] [--mode propose|direct] [--strategy skip|overwrite] [--dry-run]`：导入历史数据。
