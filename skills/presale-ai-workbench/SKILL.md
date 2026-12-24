---
name: presale-ai-workbench
description: Use when reading or updating projects, tasks, docs, or stale alerts in Presale AI Workbench via wb CLI. Defaults to inbox proposals.
---

# Presale AI Workbench (`wb` CLI)

通过零依赖单文件 CLI `scripts/wb.mjs` 读取工作台状态、检查零 Token 风险哨兵、提交建议卡、导出归档或导入历史记录。

## 安全红线（必须遵守）

1. **默认走建议收件箱（B1 原则）**：任何写入工作台数据的需求，优先使用 `propose`（提交到「待确认建议」由用户确认）。仅在用户**明确要求直写**且服务端已开启「受信任 Agent 直写开关」时才允许调用 `apply` 或 `doc put`。
2. **令牌保护**：绝不通过命令行参数传递 Token，统一从环境变量 `WB_TOKEN` 或 `--token-file <path>` 读取，绝不在回复或日志中打印 Token 原文。
3. **写前预览与乐观锁**：批量导入或直写前先跑 `--dry-run` 核对变更；直写项目/任务携带 `--base-revision`，写文档携带 `--base-version`，遇 `exit 4`（版本冲突）先重读最新状态再合并。
4. **尊重项目隐私边界**：读取到 `aiScopePolicy.forbidCrossProject` 或 `excludeFromGlobalAi` 为 `true` 的项目时，禁止把该项目细节带入跨项目或全局对话。

## 回复风格

向用户汇报工作台状态、巡检结果或操作进展时：
- 先给结论或行动项，再补必要细节；省略“好的/当然/希望这对你有帮助”等寒暄与客套结语。
- 用平实大白话表达，把内部字段名、revision/version 或技术状态翻译成人话，不要直接甩原始 JSON。
- 避开“值得注意的是/至关重要/综上所述/赋能/格局”等 AI 套话，克制粗体前缀与硬凑三段式；内容较多时用简洁清单或轻量 Markdown 表格呈现。

## 首次接入初始化（Preflight）

第一次连接工作台时按顺序核验，不要盲猜字段或直接写库：
1. 确认目标地址（`WB_URL`，默认 `http://127.0.0.1:8080`）与令牌文件（`--token-file` 或 `WB_TOKEN`），缺路径只问路径，不索要令牌原文。
2. 跑 `status` 确认连通性、版本、权限模式（默认 `propose-only`）与已启用插件。
3. 跑 `schema` 和 `actions` 获取字段约束与统一动作清单，再跑 `today` 与 `stale` 完成首次盘点。
4. 首次写建议前先用 `propose --dry-run` 校验 JSON 结构；完整用户与 Agent 初始化教程见仓库 `docs/getting-started.md`。

## 快速命令

每次调用均需 `WB_TOKEN` 或 `--token-file`。Windows 无系统 Node 时使用用户指定的便携目录下 `cli\wb.cmd` 代替 `node scripts/wb.mjs`。先运行 status，缺少路径时只询问路径，不索要令牌原文。

```bash
export WB_URL="${WB_URL:-http://127.0.0.1:8080}"
# export WB_TOKEN="..."

node scripts/wb.mjs status
node scripts/wb.mjs actions
node scripts/wb.mjs today
node scripts/wb.mjs stale
node scripts/wb.mjs projects --status active
node scripts/wb.mjs tasks --status open
node scripts/wb.mjs propose --file suggestions.json --dry-run
node scripts/wb.mjs export --format markdown --out ./wb-export
```

## 按需查阅参考文档

- 完整子命令、JSON 结构与退出码：`references/cli-contract.md`
- 晨间整理、停滞预警、等待催办、复盘工作流：`references/workflows.md`
- 历史记录清洗与多来源迁移（Excel/CSV/Obsidian/思源/Notion）：`references/migration-guide.md`
