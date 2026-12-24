<div align="center">

<h1>Presale AI Workbench</h1>

<p>面向 ICT 售前、解决方案顾问与多项目并行工作者的本地工作台<br/>基于 Node.js 22 原生 HTTP + SQLite，零外部 npm 依赖，专为与你自己的 AI Agent 协同而设计</p>

<p>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest"><img src="https://img.shields.io/github/v/release/zhuyiyu/presale-AI-workbench?style=flat-square&color=2563eb" alt="Release"></a>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zhuyiyu/presale-AI-workbench/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-16a34a?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.14%2B-339933?style=flat-square" alt="Node.js 22.14+">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Docker-64748b?style=flat-square" alt="Platform">
</p>

<p>
  <strong>简体中文</strong> ·
  <a href="README.en.md">English</a> ·
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">下载 v0.3.1 发行版</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench/releases/tag/v0.3.1">Gitee 发行版下载</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench">Gitee 镜像</a> ·
  <a href="docs/getting-started.md">新手与 Agent 初始化教程</a> ·
  <a href="#agent-交互设计">Agent 交互设计</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/migration.md">历史数据迁移</a>
</p>

</div>

![Presale AI Workbench 今日聚焦与 AI 助手待确认建议界面](docs/today.png)

---

## 为什么做这个工作台

同时跟进几个售前项目，最容易出岔子的就三件事：方案周五要交，但厂商报价周三就得催；项目资料和进展散在聊天记录与表格里；忙起来顾不上更新，周五写周报全靠回想。

这个工作台把全部业务数据留在本地 SQLite，按三条很实际的原则来做：

- **交付日和跟进日分开记**：方案哪天交、报价哪天催各填各的，到点自动浮到「今日聚焦」，不用等截标前才想起催人。
- **本体不存大模型 API Key**：工作台只管数据和界面，通过 `Skill + CLI` 连接你已经在用的个人 Agent（WorkBuddy、Claude Code、Codex、OpenClaw、Hermes），也可以按需接右侧栏单一 Relay 通道。
- **AI 提建议，人来拍板**：不管是外部 CLI 还是右侧栏对话，助手整理出的任务和进度改动默认先落进「待确认建议」，先看逐字段对比，你点确认才入库，改完还能一键安全撤销。

---

## Agent 交互设计

`v0.3.1`（基于 `v0.3.0` / 个人自用 V2.5.4 基线，含「每日一知」通用化清理与最新脱敏截图）围绕「让 Agent 真能帮着推进日常工作，但不越权、不打断人」补齐了完整的人机交互体验：

- **两套入口，共用一套动作与护栏**：
  - **外部 Agent 接入（Skill + CLI，不用折腾 MCP）**：一份标准 `skills/presale-ai-workbench/` + 单文件零依赖 `cli/wb.mjs`，同时覆盖桌面 Agent 上传 Skill ZIP 和终端 Agent。网页下班结转、建议箱确认和 `wb action` 共用同一套 6 个底层动作与乐观锁。
  - **网页右侧栏直连（可选单一 Relay 通道）**：按 [channels/PROTOCOL.md](channels/PROTOCOL.md) 接入一条轻量长轮询通道，内置 `drivers.py` 多 Agent 驱动抽象（Hermes / OpenAI 兼容 / OpenClaw / WorkBuddy / Claude Code / Codex），不用为不同能力另起服务或配多套密钥。支持直接粘贴截图、拖入文本文件，以及兼容严格 CSP 的富文本 Markdown 渲染。
- **指哪干哪，页面上下文自动带入**：任务行和随手记上点「问 AI」，周月复盘页点「交给 AI」（会自动带入还没保存的草稿），或者在页面任意位置划词按 `Ctrl/⌘ + I`，右侧助手直接接住当前记录。回复和建议卡带经校验的 `↗ 定位` 按钮，点一下跳回原项目或任务并高亮。
- **聊天智能建议自校验与自动补救**：聊天中明确说出项目进展、等待阻塞或任务变化时，后端严格校验布尔与日期字段、过滤重复和无实际变更项；模型漏出卡或误报已写入时会自动纠错一次，并在需要时提供带草稿保护的「重新生成建议」按钮；普通咨询只回文字不出卡。
- **改前看 Diff，改后留回执，错了能安全撤销**：每条待确认建议展示「旧值 → 新值」对比，日期或模块没理解准可以直接行内修改再确认。落库后聊天区保留持久「已生效」回执卡，顶栏「变更」抽屉随时回看最近 20 笔记录；撤销时校验版本号，若期间你已手动改过数据则返回 `409` 冲突提示，不会顶掉后续改动。
- **外部 Agent 改完，网页静默热同步**：在终端或桌面 Agent 里跑完 `wb` 命令，网页空闲时自动拉取新状态。如果你正开着弹窗或写文档，页面绝不跳动打断，只在顶栏亮出「有新变更 · 同步」按钮。
- **全局总控视角 + 项目级隐私硬隔离**：全局会话默认带入非隐私在手项目、已有模块和在途任务，方便跨项目盘进度、调模块和写周报。敏感客户项目勾选「禁止带入全局 AI」和「禁止跨项目引用」后彻底屏蔽；客户名称、负责人和项目文档也不会自动带出。
- **每日一知与即改即存设置页**：新增一级栏目「每日一知」（接通 Relay 后每天 10:00 逐篇生成 4 张主题短文卡片 + 3 道理解自测题，按答题与自评动态调难度）；设置页收拢为 6 块卡片、选完即自动保存，随时一键停用不需要的插件。

![Presale AI Workbench 每日一知界面（脱敏示例数据）](docs/learning.png)

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **今日聚焦** | 安排当天 TOP 3 重点，集中查看逾期/到期任务、按紧迫度排序的等待跟进与右侧日程时间轴。 |
| **每日一知** | 每天 4 张认知拓展卡片（Markdown 富文本 + 3 题自测 + 收藏批注与草稿保存），可在设置页一键开关。 |
| **本地规则提醒（需要留意）** | 纯本地计算标出逾期任务、跟进逾期、临期无待办和长期停滞项目，不调模型。 |
| **多项目与阶段看板** | 表格与看板双视图；内置 ICT 售前模板（标书、方案交流、POC、展厅讲解、技术规格）与通用项目模板。 |
| **版本化 Markdown 文档** | 项目和子任务内置 Markdown 编辑器，保留历史版本并带并发冲突保护，表格对齐兼容严格 CSP。 |
| **下班总结与周月复盘** | 未完成任务一键顺延到明天，或行内转等待并设跟进日；周报、月报自动汇总完成数与项目健康排查。 |
| **数据导出与历史迁移** | 一键导出完整 JSON 备份或可读 Markdown 目录；提供 CSV 模板与冲突预检合并导入。 |
| **自定义导航与可选插件** | 常用入口可在「应用导航」页面增删改或隐藏；思源双向同步与分时批量概述新闻阅读器放在 `plugins/` 下，默认关闭。 |

---

## 快速开始

第一次部署或准备让自己的 Agent 自动初始化？直接看完整的 **[新手与 AI Agent 初始化教程（docs/getting-started.md）](docs/getting-started.md)**（含可直接复制发给 Agent 的初始化提示词、全量环境变量表和报错速查）。

| 方式 | 适合谁 | 前置环境 |
| --- | --- | --- |
| **Windows 绿色便携包（推荐）** | 个人电脑解压双击即用 | 无（内置官方 Node.js 22） |
| **Docker** | 服务器、NAS 或容器部署（AMD64 / ARM64） | Docker |
| **Linux / macOS 原生** | 本机或自建主机直接运行 | Node.js 22.14+ |

### 1. Windows 绿色便携包

1. 从 [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) 下载 `presale-ai-workbench-v0.3.1-win-x64-portable.zip` 并解压。
2. 双击 `start.bat`，服务在 `http://127.0.0.1:8080/` 启动并自动打开浏览器（仅监听本机时默认免登录）。
3. 退出时双击 `stop.bat` 或关闭命令行窗口。

### 2. Docker

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.3.1

# 查看首次自动生成的登录口令（请仅在本人终端查看）
docker exec presale-wb cat /data/.wb-login
```

<details>
<summary>使用 Docker Compose 从源码启动</summary>

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench/deploy
docker compose up -d
docker compose exec workbench cat /data/.wb-login
```

</details>

### 3. Linux / macOS 原生

下载 [Linux 发行包](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) 解压后运行 `./start.sh`，或从源码启动：

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

### 首次打开：3 种起步方式

| 起步方式 | 适合谁 | 怎么做 |
| --- | --- | --- |
| **载入演示数据** | 想花 1 分钟先看效果 | 点「载入演示数据体验」（全虚构脱敏示例），试一次「问 AI」、确认并撤销建议，用完一键清空。 |
| **导入历史记录** | 手上有 Excel / CSV / 笔记台账 | 去「设置 → 备份与迁移」下载模板预检导入，或交给 Agent 清洗。详见 [docs/migration.md](docs/migration.md)。 |
| **从 0 开始** | 直接记眼下在跟的项目 | 点「新建项目」，选好模板，填上交付日和下次跟进日。 |

---

## 接入个人 AI 助手

只要你的助手支持跑本地命令，3 步就能接上（完整步骤、Agent 自动初始化提示词与环境变量表见 [docs/getting-started.md](docs/getting-started.md)，WorkBuddy 专篇见 [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)）：

1. **生成访问密钥**：进「设置 → 外部助手接入」生成专用令牌，存到本地仅自己可读的文件（如 `~/.wb-agent`）。即使本机网页免登录，CLI 仍需要令牌授权。
2. **导入 Skill**：
   - **WorkBuddy**：在「专家 · 技能 · 连接器 → 技能 → 添加技能 → 上传技能」上传 `presale-ai-workbench-skill-v0.3.1.zip`，并告知助手便携目录下 `cli\wb.cmd` 路径。
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**：直接导入仓库里的 `skills/presale-ai-workbench/`。
3. **跑一次初始化核验**：把下面这段发给你的助手：

> 用 `presale-ai-workbench` 技能连接 `http://127.0.0.1:8080`（令牌在 `~/.wb-agent`），先跑 `status` 和 `today`，再把这段会后记录整理成 2 条待办建议提交到收件箱等我确认：示例项目 A 下周五看新版方案，厂商报价周三再催一次。

<details>
<summary>常用 wb CLI 命令速查（默认输出 JSON，加 --human 适合人看）</summary>

令牌只从环境变量 `WB_TOKEN` 或 `--token-file` 读取，拒绝命令行明文 `--token`。

| 命令 | 作用 |
| --- | --- |
| `wb status` | 查看工作台状态、版本、数据计数、权限模式与提醒统计 |
| `wb schema` | 获取项目/任务/建议卡字段契约 |
| `wb actions` | 查看所有统一写动作（创建/修改/顺延/转等待/随手记/项目进展） |
| `wb action <name> --file <json> [--dry-run]` | 调用单个统一写动作（需先在设置页开启「允许直接修改数据」） |
| `wb today` | 获取今日 TOP 3、到期任务、等待跟进与日程 |
| `wb stale` | 拉取逾期任务、跟进逾期、临期无待办和停滞项目 |
| `wb propose --file <json> [--dry-run]` | 提交建议卡到「待确认建议」（默认安全写入） |
| `wb export --format markdown --out <dir>` | 导出全量可读 Markdown 文件夹（也支持 `--format json`） |
| `wb import --file <path> --dry-run` | 预检导入 JSON / CSV 历史记录 |

</details>

> 说明：CLI、Skill 脚本、Docker 与 Linux/Windows 发行包均已通过自动化测试；WorkBuddy 桌面客户端的实际上传界面暂未在真机实测。

---

## 安全边界与可选插件

详细配置见 [docs/security.md](docs/security.md) 和 [plugins/README.md](plugins/README.md)：

- **分级鉴权**：仅绑定 `127.0.0.1` 时默认免密直进；监听局域网、公网或容器生产模式时强制校验 24 位以上随机口令。
- **默认防误写**：外部助手默认只能提交建议卡；只有你在设置页手动开启「允许直接修改数据」后，才放行直写接口。
- **项目级隐私控制**：敏感项目可勾选「禁止跨项目引用」和「禁止带入全局 AI 上下文」。
- **附加插件默认关闭**：思源笔记双向同步（`plugins/siyuan-sync/`）和新闻阅读器（`plugins/news-reader/`，支持分时批量概述降耗）按需开启，不启不影响核心使用。

---

## 仓库结构

<details>
<summary>展开查看目录结构</summary>

```text
presale-AI-workbench/
├── app/                            # 核心服务（Node.js 22 原生 HTTP + node:sqlite，含每日一知）
├── cli/                            # 零依赖 CLI（wb.mjs / wb / wb.cmd）
├── skills/presale-ai-workbench/    # 标准 Agent Skill（SKILL.md + references/ + scripts/）
├── channels/                       # 可选右侧栏单一 Relay 协议与多 Agent 驱动适配
├── plugins/                        # 可选附加插件（思源同步 / 分时新闻阅读器，默认关闭）
├── deploy/                         # Dockerfile / docker-compose.yml / 启动与打包脚本
└── docs/                           # 新手与 Agent 初始化教程、迁移、安全说明与界面截图
```

</details>

## 参与贡献

欢迎通过 **GitHub**（唯一 PR 源站；Gitee 仅作只读镜像）提交插件、Agent 驱动、场景模板、文档改进或真机实测反馈：

- [贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md) · [架构导读（docs/architecture.md）](docs/architecture.md)
- [社区行为准则（CODE_OF_CONDUCT.md）](CODE_OF_CONDUCT.md) · [安全漏洞私密上报（SECURITY.md）](SECURITY.md)

## License

本项目基于 [Apache-2.0](LICENSE) 协议开源。
