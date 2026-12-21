# Presale AI Workbench

[English](README.en.md) | 简体中文

面向 **ICT 售前、解决方案顾问与多项目并行工作者** 的本地优先 AI 工作台，基于 **Node.js 22 原生 HTTP + SQLite**（**无外部 npm 运行时依赖**），通过 Skill 和 CLI 接入能执行本地命令的个人 Agent。

> **核心理念**：工作台本体**不存大模型 API Key**，通过标准 **`Skill + 零依赖 CLI`** 与你的个人 Agent 协作；Agent 写入默认进入**「待确认建议收件箱」由人工一键确认落库**（可在设置页按需开启受信任直写）。

---

[下载发行包](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) · [第一次使用与历史迁移](docs/migration.md)

![演示数据下的今日聚焦](docs/today.png)

## 核心特性

- **瑞士现代工业风界面（V2.3）**：暖灰网格画布 + 五色功能信号 + 全站无衬线与等宽数字，桌面端与移动端自适应。
- **今日聚焦 & 规则风险哨兵（零 Token）**：TOP 3 优先级、高亮时间轴日程、等待跟进紧迫度排序；纯规则自动标出逾期任务、跟进逾期、临期无待办与停滞项目。
- **多项目并行 & 双模板看板**：内置 **ICT 售前全套模板**（标书/方案/POC/展厅讲解/技术规格）与 **通用项目模板**，支持表格、阶段看板、版本化 Markdown 文档（乐观锁冲突保护）与项目级 AI 隐私边界。
- **下班总结一键结转**：未完到期任务单条/批量顺延至明天，或行内转入等待事项并设定跟进日。
- **周月复盘 & 数据自由迁移**：指标卡 + SVG 双柱图 + Markdown 富文本复盘；支持**一键导出全量 JSON / 可读 Markdown 归档**、CSV 模板下载与预检合并导入，告别 SQLite 黑盒锁死。
- **Skill + CLI 生态优先（去 MCP 化）**：内置零依赖 `cli/wb.mjs` 与标准 `skills/presale-ai-workbench/`，无需运行 MCP 服务。
- **可选附加插件（默认关闭）**：应用导航支持网页可视化自定义与开关；思源笔记双向同步与新闻阅读器归入 `plugins/`，不启用不影响核心运行。

---

## 3 分钟快速上手

### 方式一：Windows 绿色便携包（推荐 · 免装 Node 与 Docker）
1. 前往 GitHub Releases 下载 `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` 并解压。
2. 双击 `start.bat`（内置官方 Node 22），浏览器自动打开 `http://127.0.0.1:8080/`（仅监听本机默认免密直进）。
3. 首次打开空库可一键选择：**从 0 开始** / **导入历史记录** / **载入演示数据体验**。

### 方式二：Docker Compose（Linux / macOS / Windows 通用）
```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench/deploy
docker compose up -d
# 查看首次自动生成的随机登录口令（非本机监听默认强制口令）
docker compose exec workbench cat /data/.wb-login
```

### 方式三：Linux / macOS 原生运行（需 Node.js 22.14+）
```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

---

## 连接你的个人 Agent（WorkBuddy / 通用 Agent）

详见完整图文步骤：[docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)

先在「设置 → 外部助手接入」生成专用令牌，按指南配置 `WB_TOKEN` 或 `--token-file`。网页本机免密仅适用于浏览器。

1. **WorkBuddy 用户**：在「`专家·技能·连接器 → 技能 → 添加技能 → 上传技能`」直接上传 Releases 中的 `presale-ai-workbench-skill-vX.Y.Z.zip`（Windows 便携包内也已附带）。
2. **Claude Code / Codex / OpenCode / Hermes / OpenClaw 用户**：直接导入本仓库 `skills/presale-ai-workbench/`。
3. **测试验收**：在 Agent 中说——“**帮我查一下工作台今天的 TOP3 和等待事项，把刚才的会议纪要整理成待办建议推到工作台收件箱**”。

> 如需在工作台右侧聊天栏直接对话，也支持通过 [channels/PROTOCOL.md](channels/PROTOCOL.md) 接入 Hermes 或兼容协议的个人 Agent HTTP 桥接。

---

## 目录结构

```text
presale-AI-workbench/
├── app/                            # 核心服务（Node 22 原生 HTTP + node:sqlite，零外部依赖）
├── cli/                            # Agent-Friendly 官方 CLI（wb.mjs / wb / wb.cmd）
├── skills/presale-ai-workbench/    # 标准 Agent Skill（SKILL.md + references/ + scripts/wb.mjs）
├── channels/                       # 可选右侧栏 Agent 通道协议与适配器（Hermes / 桥接模板）
├── plugins/                        # 可选附加插件，默认关闭（思源同步 / 新闻阅读器）
├── deploy/                         # Dockerfile / docker-compose.yml / start.bat / start.sh / 打包脚本
└── docs/                           # WorkBuddy 接入指南与安全架构说明
```

## 安全与权限模型

详见 [docs/security.md](docs/security.md)：
- **A1 分级鉴权**：仅绑定 `127.0.0.1` 默认免密直进；监听 `0.0.0.0` / 非本机地址或生产模式强制口令登录。
- **B1 写权限护栏**：Agent 默认仅能提交建议卡到收件箱由人工确认；可在设置页生成 `agent_token`（服务端仅存哈希）并按需开关受信任直写。
- **项目级隐私边界**：可对敏感客户项目勾选「禁止跨项目引用」与「禁止带入全局 AI 上下文」。

## License

本项目采用 [Apache-2.0](LICENSE) 协议开源。