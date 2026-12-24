# 新手与 AI Agent 初始化教程

这份指南分两部分：前半部分给**第一次用工作台的人**，5 分钟就能跑起来并接上自己的 AI 助手；后半部分给 **AI Agent**（WorkBuddy、Claude Code、Codex、OpenClaw、Hermes 等），直接把里面的提示词或命令交给它，就能自动完成连通性探测和初始化。

---

## 第一部分：新手 5 分钟上手

### 1. 选一种方式启动

| 方式 | 怎么启动 | 首次登录 |
| --- | --- | --- |
| **Windows 绿色便携包** | 下载 `*-win-x64-portable.zip` 解压，双击 `start.bat` | 自动打开 `http://127.0.0.1:8080/`，本机默认免登录 |
| **Docker** | `docker run -d --name presale-wb -p 127.0.0.1:8080:8080 -v presale-data:/data -v presale-backups:/snapshots ghcr.io/zhuyiyu/presale-ai-workbench:v0.3.0` | 执行 `docker exec presale-wb cat /data/.wb-login` 查看自动生成的口令 |
| **Linux / macOS 原生** | 需要 Node.js 22.14+，解压 `*-linux.tar.gz` 后运行 `./start.sh` | 访问 `http://127.0.0.1:8080/`，本机默认免登录 |

> 安全提示：只有监听 `127.0.0.1` 或 `localhost` 时才免登录。如果你把 `HOST` 改成 `0.0.0.0` 或准备放内网/公网访问，系统会要求至少 24 位的随机口令（`WB_PASSWORD_FILE` 或 `WB_PASSWORD`），不会裸奔启动。详细说明见 [security.md](security.md)。

### 2. 首次打开怎么开局

空库打开首页时，顶部会出现引导卡，按自己手头的情况选一项就行：

- **想先看看效果**：点「载入演示数据体验」。系统会放进 2 个虚构示例项目、3 条任务和 1 条示例 AI 建议卡。你可以试着点任务行上的「问 AI」、确认建议卡再点「撤销本次写入」。体验完点顶部「清空演示数据」即可还原。
- **手上已有表格或笔记**：去「设置 → 备份与迁移」下载 CSV 模板，或者直接把文件交给你的 Agent，按 [migration.md](migration.md) 清洗后预检导入。
- **直接记正在跟的项目**：点右上角「新建项目」，选「技术标书撰写」「客户方案交流」或「通用项目」模板，填上交付日和下次跟进日。

### 3. 三步接上你自己的 AI Agent（Skill + CLI，不用折腾 MCP）

工作台本体不存任何大模型 API Key。最省心的接法是让已在用的个人 Agent 通过 `wb` 命令行和工作台对话：

1. **生成访问密钥**：打开左侧底部「设置 → 外部助手接入」，点「生成密钥」。把屏幕只显示一次的令牌存进仅自己可读的文件（例如 `~/.wb-agent` 或 Windows `%USERPROFILE%\.wb-agent`），不要粘进聊天截图或仓库。
2. **安装 Skill**：
   - **WorkBuddy**：进「专家 · 技能 · 连接器 → 技能 → 添加技能 → 上传技能」，上传发行包自带的 `presale-ai-workbench-skill-vX.Y.Z.zip`（详细步骤见 [workbuddy-quickstart.md](workbuddy-quickstart.md)）。
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**：导入仓库或发行包里的 `skills/presale-ai-workbench/` 目录。
3. **发第一句话验收**：把下面第二部分的初始化提示词发给你的 Agent，或直接问它：
   > 帮我查一下工作台今天的 TOP 3、等待跟进和停滞预警，只读不改库。

默认状态下，外部 Agent **只能提交「待确认建议」**，不能直接改库。想让它在你授权时直接落库，再去「设置 → 外部助手接入」把「允许直接修改数据」打开。

### 4. 按需开关「每日一知」与其他可选功能

「设置」页采用**即改即存**（选完自动保存，主区右下角弹出轻提示，不用到处找保存按钮）：

- **助手协作能力与功能插件**：可随时开关「参考记忆与过往工作记录」「项目文档协作与草稿续写」「每日一知」「应用导航」（若启动时设了 `WB_ENABLE_NEWS=true`，还会显示「新闻」开关）。
- **右侧栏直接聊天 & 每日一知自动生成**：这两项需要接一条 Relay 通道（见下面第三部分）。不接通道完全不影响本地记项目、看板、文档和外部 `Skill + CLI` 协作。

---

## 第二部分：给 AI Agent 的自动初始化手册

如果你是用户，可以直接复制下面这段提示词发给你的 Agent，把路径替换成你本机的实际位置：

```text
请加载 presale-ai-workbench 技能，帮我初始化并检查我的本地 Presale AI Workbench：
1. 工作台地址：http://127.0.0.1:8080（如果我部署在远端，以我提供的 HTTPS 地址为准）
2. CLI 路径：<填 cli/wb.mjs 或 Windows 下的 D:\presale-ai-workbench\cli\wb.cmd>
3. 令牌文件路径：<填 ~/.wb-agent 或 $HOME\.wb-agent>（不要在回复里打印令牌原文）
4. 按顺序执行 status、actions、today、stale，告诉我当前版本、写权限模式、今日重点和待跟进项。
5. 用 propose --dry-run 演练一条测试建议（不要真实写入），确认提交流程正常。
```

### Agent 标准初始化检查序列（Preflight）

Agent 首次连接一个工作台实例时，按这 5 步走，不要盲猜字段或直接写库：

```bash
# 1. 设置目标地址与令牌（二选一：环境变量 WB_TOKEN，或每条命令传 --token-file）
export WB_URL="http://127.0.0.1:8080"
TOKEN_FILE="$HOME/.wb-agent"
WB="node skills/presale-ai-workbench/scripts/wb.mjs"
# Windows 便携包没有全局 Node 时，改用：<便携目录>\cli\wb.cmd

# 2. 检查连通性、版本、权限模式（propose-only / direct-write）与数据计数
$WB status --token-file "$TOKEN_FILE"

# 3. 读取数据结构与统一写动作清单（避免拼错字段名或枚举值）
$WB schema --token-file "$TOKEN_FILE"
$WB actions --token-file "$TOKEN_FILE"

# 4. 首次盘点今日重点与风险预警
$WB today --token-file "$TOKEN_FILE"
$WB stale --token-file "$TOKEN_FILE"

# 5. 演练建议提交流程（--dry-run 只校验不落库）
$WB propose --token-file "$TOKEN_FILE" --dry-run --file ./sample-proposal.json
```

`sample-proposal.json` 最小示例（提交后会出现在右侧「待确认建议」，等用户点确认才生效）：

```json
{
  "suggestions": [
    {
      "type": "create_task",
      "title": "确认示例方案交付日期",
      "payload": {
        "title": "与技术接口人确认下周评审时间",
        "priority": 2
      }
    }
  ]
}
```

### Agent 必须遵守的 4 条边界

1. **绝不用命令行 `--token` 传明文密钥**：`wb` 会直接拒绝该参数，只认 `WB_TOKEN` 环境变量或 `--token-file`。
2. **默认走 `propose`，不越权直写**：除非用户明确要求直写且 `status` 返回 `directWriteEnabled: true`，否则统一用 `propose` 进收件箱。
3. **带乐观锁处理并发冲突**：执行直写动作或 `doc put` 时带上 `--base-revision` / `--base-version`；遇到退出码 `4`（版本冲突）先重读最新状态再合并，不要硬覆盖。
4. **尊重项目级隐私开关**：读到 `aiScopePolicy.excludeFromGlobalAi` 或 `aiScopePolicy.forbidCrossProject` 为 `true` 的项目时，不要把它的细节带进跨项目汇报或全局总结。

---

## 第三部分：可选配置与 Relay 通道初始化

工作台不需要配置文件就能直接启动。需要改端口、外网部署、接右侧栏聊天或开附加插件时，复制根目录的 `.env.example` 为 `.env`（切勿提交 `.env`）按需修改。

### 常用环境变量速查

| 分类 | 变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **网络与鉴权** | `HOST` / `PORT` | `127.0.0.1` / `8080` | 监听地址与端口；改为非回环地址时自动强制口令登录 |
| | `WB_ALLOWED_HOSTS` | `localhost,127.0.0.1` | 逗号分隔的允许 Host 白名单；挂域名反代时务必把域名加上 |
| | `WB_HTTPS_ONLY_HOSTS` / `WB_SECURE_HOSTS` | 空 | 公网 HTTPS 域名填到这里，强制 HTTPS Origin 与 `Secure` Cookie |
| | `WB_REQUIRE_AUTH` | `false` | 设 `true` 后即使监听本机也要求口令登录（反代或共用电脑建议开启） |
| | `WB_PASSWORD_FILE` | 空 | 24 位以上随机口令文件路径（Docker 默认自动生成在 `/data/.wb-login`） |
| **数据与快照** | `DATA_DIR` | `./data`（Docker 为 `/data`） | SQLite 数据库与试用草稿库存放目录 |
| | `WB_BACKUP_DIR` | `./backups`（Docker 为 `/snapshots`） | 定时 WAL 一致性快照目录 |
| **右侧栏 Relay 通道** | `WB_RELAY_BASE_URL` | `http://127.0.0.1:8081` | 通道监听地址（详见 [channels/PROTOCOL.md](../channels/PROTOCOL.md)） |
| | `WB_MODEL_BASE_URL` / `WB_MODEL` / `WB_MODEL_KEY` | 空 | 供主机侧 `channels/hermes/` 适配器使用，工作台容器本体不接触密钥 |
| | `WB_AGENT_DRIVER` | `hermes` | 单一通道驱动，支持 `hermes`、`openai-compat`、`openclaw`、`workbuddy`、`claude-code`、`codex` |
| | `WB_LEARNING_SOURCES` | `channels/hermes/learning-sources.example.json` | 「每日一知」公开原文来源清单 JSON（可自行扩充公开 HTTPS 资料） |
| **可选插件** | `WB_ENABLE_NEWS` / `NEWS_DIR` | `false` / 空 | 设为 `true` 并指定目录后开启新闻阅读器（详见 [plugins/README.md](../plugins/README.md)） |
| | `SIYUAN_*` | 空 | 思源笔记双向同步参数，由主机侧 `plugins/siyuan-sync/siyuan-timer.mjs` 使用 |

### 开启右侧栏实时对话（单一通道）

如果想直接在网页右侧栏粘贴截图、划词 `Ctrl/⌘ + I` 提问或每天 10:00 自动生成 4 张「每日一知」卡片，按下面两步接入单一 Relay 通道：

1. **方案 A（对接任意 HTTP Agent）**：运行 `channels/agent-bridge-example/bridge.mjs`，配置 `WB_AGENT_KEY`、`WB_RELAY_BASE_URL` 和 `AGENT_ENDPOINT`（接收 `{session, messages}` 并返回文本的接口）。
2. **方案 B（对接 Hermes / OpenAI 兼容网关 / CLI Agent）**：按 [channels/PROTOCOL.md](../channels/PROTOCOL.md) 配置 `WB_MODEL_BASE_URL`、`WB_MODEL`、`WB_MODEL_KEY` 及 `WB_AGENT_DRIVER`，运行 `python3 channels/hermes/start.py`。默认所有对话与附件分析走 `restricted`（零工具、零记忆）模式，只有在设置页手动开启协作开关后才按白名单能力分流。

---

## 第四部分：常见报错速查

| 现象 / 退出码 | 常见原因 | 怎么解决 |
| --- | --- | --- |
| `wb` 退出码 `2` | 参数缺漏或 JSON 格式不合法 | 用 `--dry-run` 检查输入 JSON，对照 `wb schema` 修正字段名 |
| `wb` 退出码 `3` 或 HTTP `401`/`403` | 未传令牌、令牌失效，或未开启「允许直接修改数据」 | 在设置页重新生成密钥并更新 `--token-file`；直写前先开启对应开关，或改用 `wb propose` |
| `wb` 退出码 `4` 或 HTTP `409` | 数据已被网页或另一个 Agent 更新，乐观锁拦截 | 重新读取最新状态/版本，合并后再提交；撤销 AI 批次时遇到 `409` 说明之后已有人工修改，系统故意保护不被覆盖 |
| `wb` 退出码 `5` | 工作台未启动或 `WB_URL` 地址填错 | 先 `curl http://127.0.0.1:8080/health` 确认服务在线，再检查端口与 Host 白名单 |
| 反代后提示 400 / 跨站拒绝 | 域名未加入 `WB_ALLOWED_HOSTS` | 把反代域名加入 `WB_ALLOWED_HOSTS`，HTTPS 域名同步加入 `WB_HTTPS_ONLY_HOSTS` 与 `WB_SECURE_HOSTS` |
| 「每日一知」提示等待更新或生成失败 | 未接入右侧栏 Relay 通道，或未配置来源/模型 | 不需要时去「设置」关闭「每日一知」即可隐藏；需要时按第三部分接通 Relay 通道后再点「立即生成」 |
