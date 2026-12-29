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
| 可选插件与宿主适配 | `plugins/<adapter>/`、`plugins/mcp-bridge/`、`plugins/opencode/`、`plugins/workbuddy/` | 新适配器、MCP 工具与安装脚本，保持默认关闭且不干扰核心启动（`plugins/siyuan-sync/` 仅为冻结存档，勿重新启用） |
| Agent 驱动与 Relay worker | `plugins/local-agent/drivers.mjs`、`channels/agent-worker/` | 本机 CLI 驱动定义（提示词必须走 stdin）与出站 Relay worker |
| 共享模型与场景模板 | `packages/shared/src/` | 类型/Zod Schema、RBAC 权限、阶段模板与 Markdown 工具 |
| 核心后端、UI 与测试 | `apps/api/src/`、`apps/web/src/`、`apps/api/test/`、`apps/web/test/`、`packages/shared/test/` | 业务路由、动作引擎、日历/新闻/学习模块、前端交互与自动化测试 |
| 文档、翻译与实测 | `docs/`、`skills/agent-workbench/`、`README*.md` | 双语文档补全、Agent 接入教程、桌面端真机验证报告 |

以下核心区域涉及安全边界、协议与发版流水线，**改动前建议先开 Discussion 或 Issue 对齐设计**，并由维护者严审：

- 鉴权、统一动作引擎、Relay 协议与隐私隔离：`apps/api/src/auth/`、`apps/api/src/actions/`、`apps/api/src/routes/relay.ts`、`apps/api/src/ai/`、`packages/shared/src/rbac/permissions.ts`
- CLI 与 Skill 契约：`cli/wb.mjs` 与 `skills/agent-workbench/`（单源实现在 `skills/agent-workbench/scripts/wb.mjs`）
- CI/CD、发布校验与桌面打包：`.github/workflows/`、`deploy/`、`scripts/`、`Dockerfile`、`apps/desktop/`

## 必须遵守的硬约束

1. **依赖口径**：核心工作区使用 npm workspaces 与第三方依赖（后端 Hono/zod，前端 React/Vite）；仓库中零第三方 npm 依赖的独立工具是 `cli/wb.mjs` / `skills/agent-workbench/scripts/wb.mjs`、`plugins/mcp-bridge/wb-mcp.mjs` 与 `channels/agent-worker/worker.mjs`（仅 Node.js 22 内置模块）。新增依赖请先在 Discussion 说明理由。
2. **CLI 单源实现**：`cli/wb.mjs` 是兼容薄入口，直接 re-export 并转发到 `skills/agent-workbench/scripts/wb.mjs`；修改 CLI 行为请改技能目录的单源文件，不要在 `cli/` 复制第二份实现。
3. **隐私脱敏**：严禁提交真实客户名称、项目代号、私有域名、账号口令、API Key、`.env` 或数据库文件（`.sqlite`/`.db`）；迁移样例与测试夹具必须脱敏。
4. **保持安全默认值**：业务接口默认强制鉴权（仅 Windows 单机桌面版严格回环握手且未启口令锁时自动登录）；保持云端部署者验证码/一次性票据、默认仅建议（`propose-only`，直写关闭返回 `403 direct_write_disabled`）、令牌 scope 与项目级 AI 隐私隔离护栏。启动期旧种子仅识别 `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE`，不读取 `WB_INIT_ADMIN_PASSWORD`。
5. **可选功能与冻结边界**：新闻/每日一知首次建号默认关闭，新插件默认关闭或按需手动启动；0.4.0 已冻结思源同步与外部日历定时同步，不要通过默认调度、UI 或 Compose 重新启用，保留「设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）」的手动导入路径（`POST /api/workspace/sync-ical`）。

## 本地开发与验证

前置环境：Node.js `>=22.13.0`；运行核心服务不需要 Python。可选 Python 3.10+ 仅用于新闻采集脚本测试（需 `lxml`、`Pillow`、`requests`、`pyyaml`）。

```bash
# 安装依赖并执行工作区检查
npm ci
npm run typecheck
npm run test
npm run test:scripts

# 发布契约、运行清单与打包测试
node --test --test-concurrency=1 scripts/wb040-release-packaging.test.mjs
node scripts/check-release-inputs.mjs --strict-release
node scripts/runtime-manifest.mjs --check

# 构建并本地运行（默认 http://127.0.0.1:18097；空库进入部署者验证码门禁）
npm run build
node apps/api/dist/server.mjs
# 或显式加载本地 .env：node --env-file=.env apps/api/dist/server.mjs
```

可选 Python 测试（仅在本地具备依赖时运行）：

```bash
(cd plugins/news-reader && python3 -B -m unittest collect_test.py)
```

本地桌面构建与打包资源核对见 [apps/desktop/README.md](apps/desktop/README.md)；运行架构与模块边界见 [docs/architecture.md](docs/architecture.md)。

## Pull Request 流程

1. Fork 本仓库并从 `main` 创建语义化分支（如 `feat/plugin-obsidian`、`fix/kanban-drag`、`docs/workbuddy-test`）。
2. 提交前完成上述本地检查，并按 [Conventional Commits](https://www.conventionalcommits.org/) 简洁描述改动。
3. 在 GitHub 发起 PR，按模板填写变更范围、测试结果与脱敏自查。
4. 首次贡献者的 GitHub Actions 工作流需维护者手动点选批准后运行；CI 全部变绿且维护者审核通过后，将以 **Squash and merge** 合入 `main`。

## 社区准则与授权

- 参与讨论与协作请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 提交 PR 即表示你同意按 [Apache-2.0](LICENSE) 第 2/3 条授权本项目使用你的贡献。
