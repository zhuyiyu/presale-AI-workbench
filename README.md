<div align="center">

<h1>Presale AI Workbench</h1>

<p>面向 ICT 售前、解决方案顾问与多项目并行工作者的本地优先工作台<br/>基于 Node.js 22 原生 HTTP + SQLite，无外部 npm 依赖，通过 Skill + CLI 接入个人 AI 助手</p>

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
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入个人-ai-助手skill--cli">接入 Agent</a> ·
  <a href="docs/migration.md">历史数据迁移</a>
</p>

<br/>

<img src="docs/today.png" alt="Presale AI Workbench 今日聚焦界面" width="960">

</div>

---

## 为什么做这个工作台

同时跟进多个售前项目时，常见的问题很具体：方案周五交，但厂商报价周三就得催；项目资料散落在聊天记录和表格里；忙起来忘了更新进度，回头写周报全靠回忆。

这个工作台围绕三个做法来解决：

- **交付日和跟进日分开管**：区分「什么时候交」和「什么时候该催」，到点自动浮到今日聚焦。
- **不替你存模型 Key**：工作台本身只管数据和界面，通过 `Skill + CLI` 接入你已有的个人 Agent（如 WorkBuddy、OpenClaw、Hermes、Claude Code、Codex）。
- **AI 提建议，人来拍板**：助手整理出的任务和进度变更默认进入「待确认建议」，核对后一键入库，防止误改。

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **今日聚焦** | TOP 3 重点、到期与逾期任务、按紧迫度排序的等待跟进，以及右侧日程时间轴。 |
| **规则提醒（需要留意）** | 本地规则自动标出逾期任务、跟进逾期、临期无待办和停滞项目，不消耗模型额度。 |
| **多项目与阶段看板** | 支持表格与看板双视图；内置 ICT 售前模板（标书、方案、POC、展厅讲解、技术规格）与通用项目模板。 |
| **项目与子任务文档** | 内置 Markdown 编辑器，保留历史版本，带并发冲突保护；支持表格列对齐且兼容严格 CSP。 |
| **屏幕上下文感知与指哪干哪** | 任务/随手记点「问 AI」、复盘点「交给 AI」、页面划词 `Ctrl/⌘+I` 直接带入当前对象；AI 回复支持 `↗ 定位` 跳转高亮。 |
| **全局总控会话与一键撤销** | 全局会话自动感知非隐私在手项目、模块与在途任务；支持改任务模块与标题，确认前逐字段 Diff、确认后留回执并可安全一键撤销。 |
| **无感热同步与下班结转** | 前台静默感知外部 CLI/助手改动，编辑中不打断；下班总结一键顺延到明天或转为等待跟进，周月复盘自动汇总进展。 |
| **数据导出与历史迁移** | 支持一键导出完整 JSON 或可读 Markdown 文件夹；提供 CSV 模板与导入预检合并。 |
| **统一动作与 Skill + CLI** | 网页、AI 建议与 `wb` CLI 共用统一动作注册表（`wb actions` / `wb action`）与标准 `SKILL.md`，无需部署 MCP 服务。 |
| **自定义导航与可选插件** | 「应用导航」支持网页增删改常用链接并可隐藏；思源笔记同步与新闻阅读器归入 `plugins/`，默认关闭。 |

---

## 快速开始

| 方式 | 适用场景 | 前置环境 |
| --- | --- | --- |
| **Windows 便携包（推荐）** | 个人电脑直接用，解压双击即开 | 无（已内置官方 Node.js 22） |
| **Docker** | 服务器、NAS 或统一容器部署（AMD64 / ARM64） | Docker |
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

空库打开首页会出现引导卡，按自己情况选即可：

| 起步方式 | 适合谁 | 操作 |
| --- | --- | --- |
| **载入演示数据** | 想先花 1 分钟看懂功能 | 点「载入演示数据体验」，可试着改跟进日、确认一条 AI 建议，用完一键清空。 |
| **导入历史记录** | 手上已有 Excel / CSV / 笔记台账 | 进入「设置 → 备份与迁移」下载模板预检导入，或交给 Agent 按迁移指南清洗。详见 [docs/migration.md](docs/migration.md)。 |
| **从 0 开始** | 直接录入当前在跟的项目 | 点「新建项目」，选好模板，记下当前阶段和下次跟进日。 |

---

## 接入个人 AI 助手（Skill + CLI）

工作台通过 `cli/wb.mjs` 和标准 [skills/presale-ai-workbench/](skills/presale-ai-workbench/) 与个人 Agent 协作。只要你的助手支持执行本地命令，就可以按下面 3 步接入（完整说明见 [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)）：

1. **生成令牌**：打开「设置 → 外部助手接入」，生成专用 `agent_token` 并保存到本机文件（即使本机网页免登录，CLI 仍需要令牌授权）。
2. **导入 Skill**：
   - **WorkBuddy**：在「专家·技能·连接器 → 技能 → 添加技能 → 上传技能」上传 Releases 或便携包里自带的 `presale-ai-workbench-skill-vX.Y.Z.zip`，并告知助手便携目录下的 `cli\wb.cmd` 路径。
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**：直接导入仓库中的 `skills/presale-ai-workbench/`。
3. **试跑验收**：先让助手查今天要跟进的事项，再把一段会议纪要发给它整理成待办建议，回到工作台右侧「待确认建议」核对入库。

> 说明：Skill 脚本与 CLI 读写流程已通过自动化与真机验收；WorkBuddy 桌面客户端的实际导入界面暂未在真机实测。如需在工作台网页右侧栏直接对话，可参考 [channels/PROTOCOL.md](channels/PROTOCOL.md) 接入 Relay 通道。

### 常用 CLI 命令

默认输出结构化 JSON（人看可加 `--human`），令牌通过 `WB_TOKEN` 或 `--token-file` 传入，禁止命令行明文 `--token`。

| 命令 | 作用 |
| --- | --- |
| `wb status` | 查看工作台状态、数据计数、权限模式与提醒统计 |
| `wb actions` | 查看所有统一写动作（创建/修改/顺延/转等待/随手记/项目进展） |
| `wb action <name> --file <json> [--dry-run]` | 调用单个统一写动作（需开启受信任直写开关） |
| `wb today` | 获取今日 TOP 3、到期任务、等待跟进与日程 |
| `wb stale` | 拉取逾期任务、跟进逾期、临期无待办和停滞项目 |
| `wb propose --file <json> [--dry-run]` | 提交建议卡到「待确认建议」（默认安全写入） |
| `wb export --format markdown --out <dir>` | 导出全量可读 Markdown 文件夹（也支持 `--format json`） |
| `wb import --file <path> --dry-run` | 预检导入 JSON / CSV 历史记录 |

---

## 安全边界与可选插件

详细配置见 [docs/security.md](docs/security.md) 与 [plugins/README.md](plugins/README.md)：

- **分级鉴权**：仅绑定 `127.0.0.1` 默认免密；监听局域网、公网或容器生产模式时强制启用口令登录。
- **默认防误写**：外部助手默认只能提交建议卡；只有你在设置页手动打开「受信任直写」开关后，才允许直接修改数据。
- **项目级隐私控制**：可对敏感客户项目勾选「禁止跨项目引用」和「禁止带入全局 AI 上下文」。
- **附加插件默认关闭**：思源笔记双向同步（`plugins/siyuan-sync/`）和新闻阅读器（`plugins/news-reader/`）按需启用，不影响主工作台运行。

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
└── docs/                           # 接入指南、历史迁移与安全说明
```

</details>

## License

本项目基于 [Apache-2.0](LICENSE) 协议开源。
