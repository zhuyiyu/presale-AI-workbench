# Security Policy / 安全策略

感谢你协助保护 **Presale AI Workbench** 的用户数据安全。

## 支持的版本（Supported Versions）

| 版本 | 支持状态 |
| --- | --- |
| 最新 `v0.3.x`（`main`） | ✅ 接收安全修复 |
| `< v0.3.0` | ❌ 不再维护，请升级到最新版 |

## 上报漏洞（Reporting a Vulnerability）

**请勿在公开 Issue、Discussion 或 PR 中披露未修复的安全漏洞。**

请通过 GitHub **Private Vulnerability Reporting** 私密提交：

- 👉 [新建私密安全公告（Private Security Advisory）](https://github.com/zhuyiyu/presale-AI-workbench/security/advisories/new)

提交时请尽量包含：
1. 受影响的模块与版本（如 `app/server.mjs`、`app/relay.mjs`、`cli/wb.mjs`、`v0.3.1`）
2. 最小复现步骤或 PoC（请使用虚构脱敏数据）
3. 影响范围（鉴权绕过、越权写入、CSP/XSS、Relay 注入、密钥泄露等）

维护者将在尽力基础上于 **3 个工作日内** 确认收到，并同步修复计划与披露时间表。

## 已知安全边界（非漏洞说明）

在评估问题前，请先阅读 [docs/security.md](docs/security.md)：

- **回环免密是预期行为**：仅当监听 `127.0.0.1` / `localhost` 且未设置 `WB_REQUIRE_AUTH=true` 时默认免登录；反向代理或共享电脑场景请显式开启 `WB_REQUIRE_AUTH=true`。
- **外部 Agent 令牌拥有读取/导出权限**：项目级的「禁止跨项目引用」「禁止带入全局 AI 上下文」约束的是内置 AI 上下文组装，不构成针对已授权 `agent_token` 的接口级访问控制。
- **Gitee 仅作只读镜像**：安全修复统一发布在 GitHub `main` 与 Releases，随后自动单向同步至 Gitee。
