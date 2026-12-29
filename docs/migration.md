# 历史数据迁移与备份（0.4.0）

本文说明 0.4.0 的起步方式、导出与备份边界、网页预检导入流程，以及从旧版本或外部笔记工具迁移的可行路径。所有按钮与接口均对应 0.4.0 代码。

## 首次进入与演示数据

首次使用需按 [getting-started.md](getting-started.md) 建立并登录唯一机主账号：默认空库走引导页（「交给 AI 助手自动配置」`agent-setup` 或手动创建），云端另有部署者验证码门禁；只有显式设置 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` 才走启动期旧种子兼容路径。

登录后，空库「今日」页会出现「欢迎来到个人工作台 · 选择你的起步方式」三选一卡片：

- **1. 从零开始**：点「新建首个项目」直接录入第一个项目。
- **2. 导入历史数据**：点「前往备份与迁移」跳到「设置 → 备份与迁移」按本文下方步骤导入。
- **3. 载入脱敏演示数据**：点「载入演示数据」（`POST /api/onboarding/seed-demo`，需 `project.create` 权限）写入若干虚构示例项目、任务与日程。演示记录就是普通业务记录，**0.4.0 没有一键「清空演示」按钮**；不需要时请先在设置页导出需要保留的内容，再手动删除/归档示例项目（删除项目会提示处理关联数据）。

## 导出与完整备份的边界

「设置 → 备份与迁移」提供两个导出按钮，作用范围不同，按需选用：

| 方式 | 接口与产物 | 包含内容与限制 |
| --- | --- | --- |
| 「导出 JSON」 | `GET /api/agent/export?format=json` -> `workbench-backup-YYYY-MM-DD.json` | 导出项目、任务、日程三类数据（含 `counts` 统计）；通过标准 Agent 导出接口，**不包含隔离项目**，也不含历史文档正文与设置 |
| 「导出 Markdown」 | `GET /api/workspace/export-markdown` -> `workbench-archive-YYYY-MM-DD.md` | 按当前账号可见范围汇总项目、任务、日程与随手记为单个 Markdown 文件（供人阅读存档，非回导入格式；文件含隐私内容请妥善保管） |

- **CLI JSON 导出**：`wb export --format json --out ./export.json --token-file ~/.wb-agent`（加 `--url` 或设 `WB_URL` 指定远端）写入与「导出 JSON」相同的 JSON 数据。
- **不要依赖的 CLI 导入/导出项**：当前 `wb import` 请求的 `/api/agent/import` 未在服务端注册（会报 404 / 退出码 2），`wb export --format markdown` 期望的 `files` 字段也不由导出接口返回。批量导入请统一用下面的网页预检导入，Markdown 导出请用网页「导出 Markdown」按钮。
- **全量数据库备份（推荐定期做）**：JSON 导出不是全库备份。文档正文与版本历史、随手记、收件箱、设置、权限、学习/新闻状态等都存在 SQLite 数据库里（21 张核心业务表）。全量保护请用：
  - 配置 `WB_BACKUP_DIR`（Docker Compose 默认 `/snapshots`）后自动生成的 `wb-<时间戳>.sqlite` 快照：服务启动即执行一次、之后每 6 小时用 `VACUUM INTO` 原子写出，文件权限 `0600`，自动保留最新 28 份。
  - 或先正常停止服务/容器，再复制数据文件（单机版在 `data\workbench-v3.sqlite`，Compose 在 `/data/workbench-v3.sqlite` 卷中）。运行中直接复制裸 `.sqlite` 而不带 `-wal` 可能丢最新事务，因此优先用 `VACUUM INTO` 快照或停服复制。
- **恢复整个工作区**：停止服务 -> 用备份的 `.sqlite` 文件替换 `WB_DB_PATH` 指向的文件 -> 确认属主正确（Docker 非 root 用户为 `1000:1000`）-> 启动服务。恢复前请把当前库也另存一份以防回退错版本。

## 用网页预检导入 JSON 或 CSV

入口在「设置 → 备份与迁移 → 从文件导入」，页面提示「导入默认合并，不清空已有项目」（要求当前登录账号具备 `project.create` 权限）。导入走正式动作引擎逐条创建/更新。

1. **选格式与文件**：格式下拉选「JSON 备份」或「CSV 表格」。选 CSV 时旁边的类型下拉选「项目表」（`projects`）或「任务表」（`tasks`）；点「选择文件」选中本地 `.json` 或 `.csv` 文件（也可直接把文本粘贴进页面状态对应的导入内容，通过文件选择最稳妥）。
2. **CSV 列规范**：先点「CSV 模板：项目表」或「任务表」下载带 UTF-8 BOM 的模板（Excel 可直接打开）：
   - 项目表（`projects-template.csv`）：`name,client,owner,type,stage,priority,risk,due,bidDue,progress,nextStep`，其中 `name`（项目名称）、`priority`（`高`/`中`/`低`）等按模板示例填写。
   - 任务表（`tasks-template.csv`）：`title,projectName,module,priority,status,due,waiting,waitingFor,followUp`。`projectName` 填已存在的项目名称（服务端按去空格小写名称匹配 `projectName`/`project` 列关联项目），`status` 用 `todo`/`doing`/`waiting`/`done`/`cancelled`。
   - 在 Excel 编辑后**另存为「CSV UTF-8（逗号分隔）」并保留原列名**；不要改成中文列名以外的自造表头（代码也兼容部分中文别名如 `项目`/`项目名称`/`标题`，但用官方模板列名最稳）。接口还支持 `notes` 类型 CSV（正文列 `content`），网页下拉未列出时可让 Agent 把笔记整理进 JSON 导入。
3. **先导项目再导任务**：任务通过 `projectName` 关联到当前账号已有项目。如果先导任务而项目尚不存在，关联会失败或落空，因此**务必先完成项目表导入并抽查，再导任务表**。
4. **预检**：点「预览」（`POST /api/workspace/import-preview`）查看「预检结果」：按类别列出新增数（`+N`）与「跳过/冲突 N」；若提示解析错误，先检查 JSON 语法或 CSV 列名。
5. **选重复策略并确认**：「遇重复记录」默认「跳过保留现有（推荐）」（`skip`），也可选「覆盖更新」（`overwrite`，用导入字段更新已有记录）：
   - 项目判重顺序：先按记录 `id`，再按**项目名称**（去空格转小写）匹配本人已有项目。
   - 任务判重顺序：先按记录 `id`，再按**任务标题**（去空格转小写）在本人范围内匹配——**不同项目下同名任务会被判为重复**，导入前请在标题中加以区分。
   - 日程按 `id` 或标题判重，笔记按 `id` 或内容判重。确认策略后点「确认导入」（`POST /api/workspace/import-apply`）。
6. **抽查核对**：导入后抽查项目数量、任务与项目的归属关联、关键日期与状态；重复导入同一文件前先确认当前策略是 `skip` 以免重复建行。

### JSON 文件格式

JSON 顶层是对象，包含 `projects`、`tasks`、`events`、`notes` 中的若干数组（也可包在外层 `state` 对象里）：

```json
{
  "projects": [
    { "name": "示例信创存储扩容", "client": "示例客户", "type": "技术标书撰写", "priority": "高" }
  ],
  "tasks": [
    { "title": "完成招标参数偏离表初稿", "projectName": "示例信创存储扩容", "priority": "高", "dueDate": "2026-12-31" }
  ]
}
```

字段别名由服务端规范化处理（如任务 `due`/`dueDate`、`project`/`projectName`），日期建议统一用 `YYYY-MM-DD`。上面「导出 JSON」得到的文件本身就是 `{ projects, tasks, events }` 结构，可直接再走预检导入合并到另一个实例。

## 从旧版本迁移到 0.4.0

- **早期 JSON 状态库 / 0.3.x 非 V2 格式数据库**：不要用旧 `app/` 启动器强行打开 0.4 数据库。把旧版导出的 JSON 按上面格式整理（补齐 `name`/`title`、`projects`/`tasks` 结构）后走网页预检导入；需要人工把关时也可交给已接入的 Agent 按小批用 `wb propose` 生成建议卡到收件箱确认。
- **V2.5 SQLite 数据库（含旧 `users`/`projects`/`tasks`/`document_versions` 等表）**：仓库内置离线迁移脚本 `apps/api/src/db/migrate-v2-to-v3.ts`（对应源码 `migrateV2ToV3`）。它用 `readOnly: true` **只读打开源库**，幂等写入新的目标库，自动归一化旧项目类型别名、旧隐私字段（`excludeFromGlobalAi`/`forbidCrossProject` -> `ai_scope_policy = 'isolated'`）和建议动作名，并输出逐表行数对比 `sourceCounts`/`targetCounts`、`mismatches` 与抽样核对 `sampleChecks`。
  1. 先停止旧服务并备份源 `.sqlite` 文件（含 `-wal`/`-shm` 一并保留）。
  2. 在仓库根目录、已执行 `npm ci` 的环境（`tsx` 是 `@workbench/api` 的开发依赖）运行下面命令，**显式设置强随机密码**并输出到**全新的目标文件**（脚本在未设 `WB_INIT_ADMIN_PASSWORD` 时会给管理员写入一个内置占位口令，所以生产迁移必须显式设置）：

     ```bash
     WB_INIT_ADMIN_USER='admin' WB_INIT_ADMIN_PASSWORD='<换成你的高强度随机密码，至少8位>' \
       npm exec --workspace=@workbench/api -- tsx src/db/migrate-v2-to-v3.ts \
       /path/to/source-v2.sqlite /path/to/new-target.sqlite
     ```

  3. 检查输出 JSON 报告：`ok` 为 `true`、`mismatches` 为空、各表计数与抽样 `sampleChecks` 符合预期后，把新实例的 `WB_DB_PATH` 指向 `new-target.sqlite`（Docker 则先拷入数据卷再改指路径）启动。目标库中已建好管理员，因此正常启动**不会进入空库部署者验证码门禁**，也不会重新生成 `init-admin.txt`；启动后直接用上面迁移时设置的管理员账号与密码登录。注意 `WB_INIT_ADMIN_PASSWORD` 只在运行 `migrate-v2-to-v3.ts` 时用于写入迁移管理员密码，**0.4.0 `startServer` 不读取这个明文变量**（启动期旧种子仅识别 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE`）；迁移完成后无需把该变量带进运行环境。确认运行稳定前保留原库备份。

## 外部笔记、思源与日历同步说明

- 从 Notion、飞书、Obsidian、思源等迁入存量内容：导出 Markdown/CSV 后交给自己的 Agent，按上面的 JSON 或官方 CSV 模板清洗，先用 `--dry-run`/网页「预览」核对再确认导入；仅向 Agent 提供你获准处理的文件，切勿把真实账号口令、API Key 或整个生产数据库贴进公开 Issue。
- **外部日历定时同步在 0.4.0 已冻结**：调度器同步 tick 固定返回 `executed: false`、`skippedReason: "frozen_in_oss"`，设置页不提供「服务端日历文件同步 / 外部日历定时同步」开关；Compose 保留的 `/run/wb-sync` 只读挂载与 `WB_SYNC_FILE` 仅作兼容槽位，不会触发自动导入。需要导入 Outlook / 飞书 / 系统日历数据时，在「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」粘贴 `.ics` 文本手动导入（`POST /api/workspace/sync-ical`，写为只读外部日程并自动去重）；需当前账号具备 `event.create` 权限且开启「允许直接修改数据」，否则返回 `403 direct_write_disabled`。
- **思源双向同步在 0.4.0 已冻结并暂时下线**：不通过界面、默认调度或 Compose 模板启用（详见 [../plugins/README.md](../plugins/README.md)）。后续需要持续同步外部笔记时，建议由你自己的 Agent 定时调用标准只读 API（`GET /api/agent/projects`、`/tasks`、`/events`、`/export`、`/doc`）或 Skill/CLI 只读命令（`wb projects`、`wb tasks`、`wb events`、`wb doc get`）拉取数据，再由 Agent 写入你的外部笔记库。标准 `/api/agent/*` 接口会自动排除隐私隔离项目；拉取脚本建议使用仅 `agent:read` scope 的只读令牌（签发方式见 [getting-started.md](getting-started.md) 第三部分）。
