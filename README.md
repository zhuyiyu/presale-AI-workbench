<div align="center">

<h1>Presale AI Workbench</h1>

<p>面向 ICT 售前、解决方案顾问与多项目并行工作者的本地工作台<br/>基于 Node.js 22 原生 HTTP + SQLite，无外部 npm 依赖，通过 Skill + CLI 接入你自己的 AI 助手</p>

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
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">下载发行版</a> ·
  <a href="#ai-与-agent-协作亮点">AI 协作亮点</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入个人-ai-助手">接入助手</a> ·
  <a href="docs/migration.md">历史数据迁移</a>
</p>

<br/>

<img src="docs/today.png" alt="Presale AI Workbench 今日聚焦界面" width="960">

</div>

---

## 为什么做这个工作台

同时跟进几个售前项目，最容易出岔子的就三件事：方案周五要交，但厂商报价周三就得催；资料和进度散在聊天记录和表格里；忙起来顾不上更新，周五写周报全靠回想。

这个工作台把数据留在本地 SQLite，按三条很实际的原则来做：

- **交付日和跟进日分开记**：方案哪天交、报价哪天催分开填，到点自动浮到「今日聚焦」，不用等截标前才想起催人。
- **本体不存大模型 API Key**：工作台只管数据和界面，通过 `Skill + CLI` 连接你已经在用的个人助手（WorkBuddy、OpenClaw、Hermes、Claude Code、Codex），也可以按需接右侧栏消息通道。
- **AI 提建议，人来拍板**：助手整理出的任务和进度改动默认进「待确认建议」，先看逐字段对比，你点确认才落库，改完还能一键撤销。

---

## AI 与 Agent 协作亮点

当前基于个人自用 **V2.5.4** 基线同步，重点打磨了人机协作、单一通道收敛与日常学习体验，目标是让 AI 直接帮着推进工作，同时不越权、不打断你做事：

- **指哪干哪，页面上下文自动带入**：不用把项目背景复制来复制去。任务行和随手记上点「问 AI」，周月复盘页点「交给 AI」（会自动带入还没保存的草稿），或者在页面任意位置划词按 `Ctrl/⌘ + I`，右侧助手直接接住当前这条记录。助手回复和建议卡里带 `↗ 定位` 按钮，点一下直接跳回对应项目或任务并高亮标出。
- **聊天智能建议自校验与自动补救**：聊天中明确说出项目进展、等待阻塞或新增/调整任务时，后端会自动校验布尔/日期字段、过滤重复与无变更项；若模型漏出卡或错报状态，会自动纠错一次并在需要时提供带草稿保护的「重新生成建议」按钮；普通咨询只回文字不出卡。
- **全局总控视角，敏感项目硬隔离**：在全局会话里，助手能直接看到所有在手项目、已有模块和在途任务，方便你跨项目盘进度、写周报，或者直接让它给任务归类模块、修改标题。涉及敏感客户的项目，勾选「禁止带入全局 AI」和「禁止跨项目引用」后会被彻底屏蔽；客户名称、负责人和项目文档也不会自动带出。
- **改前看对比，改后留回执，错了能安全撤销**：每条待确认建议都会列出「旧值 → 新值」对比，日期或模块没理解准，在卡片里改完再点确认。写入后聊天区会留一张「已生效」回执卡，顶栏「变更」里也能随时回看最近记录。想反悔时点一下「撤销本次写入」就能恢复；如果这期间你又手动改过数据，系统会返回冲突提示，不会把你后改的内容顶掉。
- **每日一知（认知拓展卡片流）**：独立一级栏目，接入 Relay 通道后每天 10:00 逐篇生成 4 张不同主题短文卡片（Markdown 富文本阅读 + 3 道理解自测题 + 收藏/批注/草稿保存），按答题记录和难度反馈动态调整讲解方式；不需要时可在「设置」一键停用并隐藏侧栏入口。
- **外部助手改完，网页静默热同步**：在 WorkBuddy 或终端里跑完 `wb` 命令，网页空闲时会自动拉取最新状态，不用手动刷新。如果你正开着弹窗或写文档，页面不会突然跳动打断你，只在顶栏亮出一个「有新变更 · 同步」按钮，等你忙完再点。
- **统一动作 + 单一通道 + 即改即存设置页**：网页下班结转、AI 建议确认和 `wb` 命令行共用同一套底层动作，无需常驻 MCP 服务；右侧栏 [Relay 通道](channels/PROTOCOL.md) 收拢为单一通道并内置多 Agent Driver 抽象（Hermes / OpenAI 兼容 / OpenClaw / WorkBuddy / Claude Code / Codex）；「设置」页采用即改即存与插件化开关，新闻阅读器支持分时批量概述以控制模型开销。

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **今日聚焦** | 安排当天 TOP 3 重点，集中查看过期/到期任务、按紧迫度排序的等待跟进，以及右侧日程时间轴。 |
| **每日一知** | 每天 4 张认知拓展卡片（Markdown 富文本 + 3 题自测 + 动态难度 + 收藏批注），可在设置页一键开关。 |
| **本地规则提醒（需要留意）** | 自动标出逾期任务、跟进逾期、临期却没建待办的项目和长期停滞项目，纯本地计算，不调模型。 |
| **多项目与阶段看板** | 表格与看板双视图；内置 ICT 售前模板（标书、方案交流、POC、展厅讲解、技术规格）和通用项目模板。 |
| **项目与子任务文档** | 内置 Markdown 编辑器，自动保留历史版本并带并发冲突保护，表格对齐兼容严格 CSP。 |
| **下班总结与周月复盘** | 没做完的任务一键顺延到明天，或行内转为等待并定好跟进日；周报、月报自动汇总完成数和项目健康情况。 |
| **数据导出与历史迁移** | 一键导出完整 JSON 备份或可读的 Markdown 文件夹；支持下载 CSV 模板，预检冲突后再合并导入。 |
| **自定义导航与可选插件** | 常用投标平台、资料库和内部系统可在「应用导航」里直接增删改或隐藏；思源笔记同步和新闻阅读器放在 `plugins/` 下，默认关闭。 |

---

## 快速开始

| 方式 | 适合谁 | 前置环境 |
| --- | --- | --- |
| **Windows 绿色便携包（推荐）** | 个人电脑直接用，解压双击即开 | 无（已内置官方 Node.js 22） |
| **Docker** | 服务器、NAS 或容器部署（AMD64 / ARM64） | Docker |
| **Linux / macOS 原生** | 本机或自建主机直接运行 | Node.js 22.14+ |

### 1. Windows 绿色便携包

1. 从 [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) 下载 `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` 并解压。
2. 双击 `start.bat`，服务会在 `http://127.0.0.1:8080/` 启动并自动打开浏览器（仅监听本机时默认免登录）。
3. 退出时双击 `stop.bat` 或关闭命令行窗口。

### 2. Docker

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.2.0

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

空库打开首页会弹出引导卡，按自己的情况选就行：

| 起步方式 | 适合谁 | 怎么做 |
| --- | --- | --- |
| **载入演示数据** | 想花 1 分钟先看效果 | 点「载入演示数据体验」，试着改一次跟进日、点一次「问 AI」、确认并撤销一条建议，用完一键清空。 |
| **导入历史记录** | 手上已有 Excel / CSV / 笔记台账 | 去「设置 → 备份与迁移」下模板预检导入，或者交给个人助手按迁移指南清洗。详见 [docs/migration.md](docs/migration.md)。 |
| **从 0 开始** | 直接记眼下在跟的项目 | 点「新建项目」，选好模板，填上当前阶段和下次跟进日。 |

---

## 接入个人 AI 助手

工作台通过零依赖单文件 `cli/wb.mjs` 和标准 [skills/presale-ai-workbench/](skills/presale-ai-workbench/) 与个人助手协作。只要你的助手支持执行本地命令，3 步就能接上（完整图文步骤见 [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)）：

1. **生成令牌**：打开「设置 → 外部助手接入」，生成专用 `agent_token` 并存到本地文件（即使本机网页免登录，CLI 仍需要令牌授权）。
2. **导入 Skill**：
   - **WorkBuddy**：在「专家·技能·连接器 → 技能 → 添加技能 → 上传技能」上传 Releases 或便携包自带的 `presale-ai-workbench-skill-vX.Y.Z.zip`，并告知助手便携目录下 `cli\wb.cmd` 的路径。
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**：直接导入仓库里的 `skills/presale-ai-workbench/`。
3. **试跑一次**：先问助手「今天有哪些要跟进的事项？」，确认能读到数据后，可以把一段会议纪要发给它：

> 园区网络升级项目，客户确认周五看新版方案。厂商报价还没回，周三我再催一次。帮我把这两件事分开记，放进待确认建议里。

回到工作台打开右侧「待确认建议」，核对日期和项目后一键写入即可。

> 说明：Skill 脚本和 CLI 读写流程已通过自动化与真机测试；WorkBuddy 桌面客户端的实际导入界面暂未在真机实测。如需在工作台网页右侧栏直接聊天，可按 [channels/PROTOCOL.md](channels/PROTOCOL.md) 接入 Relay 通道。

### 常用 CLI 命令

默认输出结构化 JSON（人看可加 `--human`），令牌只从环境变量 `WB_TOKEN` 或 `--token-file` 读取，拒绝命令行明文 `--token`。

| 命令 | 作用 |
| --- | --- |
| `wb status` | 查看工作台状态、数据计数、权限模式与提醒统计 |
| `wb actions` | 查看所有统一写动作（创建/修改/顺延/转等待/随手记/项目进展） |
| `wb action <name> --file <json> [--dry-run]` | 调用单个统一写动作（需先开启受信任直写开关） |
| `wb today` | 获取今日 TOP 3、到期任务、等待跟进与日程 |
| `wb stale` | 拉取逾期任务、跟进逾期、临期无待办和停滞项目 |
| `wb propose --file <json> [--dry-run]` | 提交建议卡到「待确认建议」（默认安全写入） |
| `wb export --format markdown --out <dir>` | 导出全量可读 Markdown 文件夹（也支持 `--format json`） |
| `wb import --file <path> --dry-run` | 预检导入 JSON / CSV 历史记录 |

---

## 安全边界与可选插件

详细配置见 [docs/security.md](docs/security.md) 和 [plugins/README.md](plugins/README.md)：

- **分级鉴权**：仅绑定 `127.0.0.1` 时默认免密直进；监听局域网、公网或容器生产模式时强制启用 24 位以上口令登录。
- **默认防误写**：外部助手默认只能提交建议卡；只有你在设置页手动开启「受信任直写」后，才允许直接改库。
- **项目级隐私控制**：敏感客户项目可勾选「禁止跨项目引用」与「禁止带入全局 AI 上下文」。
- **附加插件默认关闭**：思源笔记双向同步（`plugins/siyuan-sync/`）和新闻阅读器（`plugins/news-reader/`）按需开启，不启不影响核心使用。

---

## 仓库结构

<details>
<summary>展开查看目录结构</summary>

```text
presale-AI-workbench/
├── app/                            # 核心服务（Node.js 22 原生 HTTP + node:sqlite）
├── cli/                            # 零依赖 CLI（wb.mjs / wb / wb.cmd）
├── skills/presale-ai-workbench/    # 标准 Agent Skill（SKILL.md + references/ + scripts/）
├── channels/                       # 可选右侧栏 Agent 通道协议与适配示例
├── plugins/                        # 可选附加插件（思源同步 / 新闻阅读器，默认关闭）
├── deploy/                         # Dockerfile / docker-compose.yml / 启动与打包脚本
└── docs/                           # 接入指南、历史迁移、安全说明与界面截图
```

</details>

## License

本项目基于 [Apache-2.0](LICENSE) 协议开源。
