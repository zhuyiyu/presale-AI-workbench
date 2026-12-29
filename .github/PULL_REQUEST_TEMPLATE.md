## 变更摘要（Summary）

- 关联 Issue / Discussion：`#`（如有）
- 简述本次修改解决的问题与核心变动：

## 变更类型（Type of Change）

- [ ] Bug 修复（`fix`）
- [ ] 新功能 / 可选插件 / Agent 驱动（`feat`）
- [ ] 场景模板 / 知识源示例（`packages/shared/src/catalog.ts` 等）
- [ ] 文档 / 翻译 / 真机实测报告（`docs`）
- [ ] 测试 / CI / 维护（`test` / `chore`）

## 影响范围（Scope）

- [ ] 是否涉及安全核心（`apps/api/src/auth/`、`apps/api/src/actions/`、`apps/api/src/routes/relay.ts`、`apps/api/src/ai/`、`packages/shared/src/rbac/permissions.ts`）或发版流程（`.github/workflows/`、`deploy/`、`scripts/`、`Dockerfile`、`apps/desktop/`）？
  - 如勾选，请补充设计说明与回滚/兼容影响。
- [ ] 如改动运行清单或发行包内容，是否已同步通过 `node scripts/runtime-manifest.mjs --check` 与相关打包测试？

## 自检清单（Checklist）

- [ ] 遵循 [CONTRIBUTING.md](../CONTRIBUTING.md) 的依赖口径；独立工具 `cli/wb.mjs`、`plugins/mcp-bridge/wb-mcp.mjs`、`channels/agent-worker/worker.mjs` 未新增第三方 npm 依赖
- [ ] 如修改了 `cli/wb.mjs`，已同步修改单源 `skills/agent-workbench/scripts/wb.mjs`（`cli/wb.mjs` 仅作兼容薄入口）
- [ ] 已本地运行相关检查并贴出结果（`npm run typecheck`、`npm run test`、`npm run test:scripts`、`node scripts/check-release-inputs.mjs --strict-release`、`node scripts/runtime-manifest.mjs --check` 及相关打包/桌面/插件测试）
- [ ] 如涉及外部 Relay worker、MCP 薄桥、桌面端或 Python 采集脚本，已附对应测试或离线构建结果
- [ ] **隐私脱敏自查**：不包含真实客户名、项目代号、私有域名、账号口令、API Key、`.env` 或数据库文件
- [ ] 同意按 [Apache-2.0](../LICENSE) 协议授权本项目使用本次贡献，并已阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)

## 验证证据（Test Output / Screenshots）

<!-- 粘贴测试通过输出或 UI 脱敏截图 -->
