# 贡献指南（Contributing Guide）

感谢你关注 **Presale AI Workbench**！本项目采用 [Apache-2.0](LICENSE) 协议开源，欢迎任何改进建议、插件扩展、Agent 驱动与文档完善。

> English version: [CONTRIBUTING.en.md](CONTRIBUTING.en.md)

## 在哪提交 Issue 与 PR

- **GitHub 是唯一协作与 PR 源站**：请在 [`zhuyiyu/presale-AI-workbench`](https://github.com/zhuyiyu/presale-AI-workbench) 提交 Issue、Discussion 与 Pull Request。
- **Gitee 仅作只读镜像与国内下载源**：`sync-gitee.yml` 会单向强制同步 `main` 与 Tags，请勿在 Gitee 侧提交 PR（会被覆盖）。
- 安全漏洞请勿公开提 Issue，请走 [SECURITY.md](SECURITY.md) 的私密上报通道。

## 推荐贡献区域（优先合入）

| 区域 | 路径 | 适合的贡献 |
| --- | --- | --- |
| 可选插件 | `plugins/` | 新的笔记/日历/工具同步插件或阅读器增强，保持**默认关闭**、不干扰核心启动 |
| Agent 驱动与桥接 | `channels/hermes/drivers.py`、`channels/agent-bridge-example/` | 基于 `BaseAgentDriver` + `DRIVERS` 接入更多 Agent |
| 场景模板与公共样例 | `app/public/catalog.js`、`channels/hermes/learning-sources.example.json` | 通用/行业工作流阶段模板、每日一知公开知识源样例 |
| 文档、翻译与实测 | `docs/`、`skills/`、`README*.md` | 双语文档补全、Agent 接入教程、客户端真机实测报告（如 WorkBuddy 桌面端上传界面） |
| 非核心 UI 与测试 | `app/public/`、`app/*.test.mjs` | 交互修复、可访问性优化、补充自动化单测 |

以下核心区域涉及安全边界、协议与发版流水线，**改动前建议先开 Discussion 或 Issue 对齐设计**，并由维护者严审：

- 鉴权、统一写动作、Relay 协议核心：`app/server.mjs`、`app/actions.mjs`、`app/relay.mjs`
- CLI 与 Skill 契约：`cli/wb.mjs`、`skills/presale-ai-workbench/`
- CI/CD 与镜像发版：`.github/workflows/`、`deploy/`

## 必须遵守的硬约束

1. **核心零外部 npm 依赖**：`app/` 和 `cli/` 只使用 Node.js 22 内置模块（含 `node:sqlite`）。如需引入外部依赖，请先在 Discussion 说明理由。
2. **CLI 与 Skill 副本同哈希**：修改 `cli/wb.mjs` 时必须同步覆盖 `skills/presale-ai-workbench/scripts/wb.mjs`，CI 会校验 SHA-256 一致。
3. **隐私脱敏**：严禁提交真实客户名称、项目代号、私有域名、账号口令、API Key、`.env` 或数据库文件（`.sqlite`/`.db`）。
4. **保持兼容与小步提交**：一次 PR 只解决一个明确问题；不破坏 A1 分级鉴权、B1 默认仅建议（`propose-only`）护栏和项目级 AI 隐私开关。
5. **插件默认关闭**：新增插件应通过显式环境变量或设置开关启用，不影响无配置直接启动。

## 本地开发与验证

前置环境：Node.js `22.14+`（可选 Python `3.10+` 用于新闻采集与 Relay 驱动测试）。

```bash
# 1. 启动本地开发实例（默认监听 127.0.0.1:8080，免密直进）
./deploy/start.sh

# 2. 核心服务单测
(cd app && node --test ./*.test.mjs)

# 3. CLI 与 A1/B1 集成测试
(cd cli && node --test ./wb.test.mjs)

# 4. 可选插件与 Relay Node 单测
node --test plugins/siyuan-sync/*.test.mjs
node --test plugins/news-reader/*.test.mjs
node --test channels/hermes/relay.test.mjs

# 5. 校验 CLI 与 Skill 副本哈希一致
node -e "
  const fs = require('node:fs'), crypto = require('node:crypto');
  const h = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  if (h('cli/wb.mjs') !== h('skills/presale-ai-workbench/scripts/wb.mjs')) process.exit(1);
  console.log('OK');
"
```

可选校验（仅在本地安装了对应 Python 依赖时运行）：

```bash
# 新闻采集脚本单测（需 lxml pillow requests pyyaml）
(cd plugins/news-reader && python3 -B -m unittest collect_test.py)
```

> 说明：`channels/hermes/test_adapter.py` 依赖 Hermes 1.0.6 运行时和隔离的 `HERMES_HOME`，不在 GitHub Actions 公共 Runner 中执行；如你修改了 `channels/hermes/worker.py` 或 `workdashboard/`，请在 PR 中贴出本地隔离环境的测试输出。

## Pull Request 流程

1. Fork 本仓库并从 `main` 创建语义化分支（如 `feat/plugin-obsidian`、`fix/kanban-drag`、`docs/workbuddy-test`）。
2. 提交前完成上述本地测试，并按 [Conventional Commits](https://www.conventionalcommits.org/) 简洁描述改动。
3. 在 GitHub 发起 PR，按模板填写变更范围、测试结果与脱敏自查。
4. 首次贡献者的 GitHub Actions 工作流需维护者手动点选批准后运行；CI 全部变绿且维护者审核通过后，将以 **Squash and merge** 合入 `main`。

## 社区准则与授权

- 参与讨论与协作请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 提交 PR 即表示你同意按 [Apache-2.0](LICENSE) 第 2/3 条授权本项目使用你的贡献。
