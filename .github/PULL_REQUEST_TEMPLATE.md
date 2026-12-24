## 变更摘要（Summary）

- 关联 Issue / Discussion：`#`（如有）
- 简述本次修改解决的问题与核心变动：

## 变更类型（Type of Change）

- [ ] Bug 修复（`fix`）
- [ ] 新功能 / 可选插件 / Agent 驱动（`feat`）
- [ ] 场景模板 / 样例源（`catalog.js` / `learning-sources.example.json`）
- [ ] 文档 / 翻译 / 真机实测报告（`docs`）
- [ ] 测试 / CI / 维护（`test` / `chore`）

## 影响范围（Scope）

- [ ] 是否涉及安全核心（`app/server.mjs`、`app/actions.mjs`、`app/relay.mjs`）或发版流程（`.github/workflows/`、`deploy/`）？
  - 如勾选，请补充设计说明与回滚/兼容影响。
- [ ] 如在 `app/` 新增了核心 `.mjs` 模块，是否已同步加入 `deploy/build-release-packs.mjs` 的 `appFiles` 白名单？

## 自检清单（Checklist）

- [ ] `app/` 与 `cli/` 未新增外部 npm 依赖（或在 Discussion 中已获同意）
- [ ] 如修改了 `cli/wb.mjs`，已同步覆盖 `skills/presale-ai-workbench/scripts/wb.mjs`
- [ ] 已本地运行相关测试并贴出结果（`app` / `cli` / `plugins` / `channels/hermes/relay.test.mjs`）
- [ ] 如修改了 `channels/hermes/worker.py` 或 `workdashboard/`，已附隔离 `HERMES_HOME` 下 `test_adapter.py` 的本地运行结果
- [ ] **隐私脱敏自查**：不包含真实客户名、项目代号、私有域名、账号口令、API Key、`.env` 或数据库文件
- [ ] 同意按 [Apache-2.0](../LICENSE) 协议授权本项目使用本次贡献，并已阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)

## 验证证据（Test Output / Screenshots）

<!-- 粘贴测试通过输出或 UI 脱敏截图 -->
