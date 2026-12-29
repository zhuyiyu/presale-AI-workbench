# Security Policy / 安全策略

感谢你协助保护 **Presale AI Workbench** 的用户数据安全。

## 支持的版本（Supported Versions）

| 版本 | 支持状态 |
| --- | --- |
| 最新 `v0.4.x`（`main`） | ✅ 接收安全修复 |
| `< v0.4.0` | ❌ 不再维护，请升级到最新版 |

## 上报漏洞（Reporting a Vulnerability）

**请勿在公开 Issue、Discussion 或 PR 中披露未修复的安全漏洞。**

请通过 GitHub **Private Vulnerability Reporting** 私密提交：

- 👉 [新建私密安全公告（Private Security Advisory）](https://github.com/zhuyiyu/presale-AI-workbench/security/advisories/new)

提交时请尽量包含：
1. 受影响的模块与版本（如 `apps/api/src/auth/`、`apps/api/src/actions/`、`apps/api/src/routes/relay.ts`、`apps/web`、`apps/desktop/src-tauri/`、`cli/wb.mjs` / `skills/agent-workbench/scripts/wb.mjs`、`channels/agent-worker/worker.mjs`、`v0.4.0`）
2. 最小复现步骤或 PoC（请使用虚构脱敏数据）
3. 影响范围（鉴权绕过、越权写入、CSP/XSS、Relay 注入、密钥泄露等）

维护者将在尽力基础上于 **3 个工作日内** 确认收到，并同步修复计划与披露时间表。

## 已知安全边界（非漏洞说明）

在评估问题前，请先阅读 [docs/security.md](docs/security.md)：

- **业务接口默认强制鉴权**：0.4.0 服务端不存在「回环未登录免密直进业务接口」的默认配置，也不读取旧版 `WB_REQUIRE_AUTH` 等环境变量；空库必须先完成唯一机主初始化，之后业务接口要求有效登录会话或 Bearer 令牌。仅 Windows 单机桌面版（`WB_STANDALONE_DESKTOP=1` + 严格 `127.0.0.1` 回环 + 桌面壳握手头）在未启用口令锁时允许本机自动登录；机主绑定缺失、被停用或存在多个冲突管理员时会自动禁用免密登录。
- **首次建号与部署者门禁**：云端/容器空库默认生成一次性部署者验证码（`0600` 文件、默认 15 分钟有效）并要求验证后换取一次性 `bootstrapTicket`；`agent-setup` 在 201 响应 `initialpassword` 字段一次性交付登录密码，服务端只存 `scrypt` 哈希。兼容启动种子只在非单机模式下显式设置 `WB_INIT_ADMIN_USER` 或 `WB_INIT_ADMIN_PASSWORD_FILE` 时启用，服务端启动种子不读取明文 `WB_INIT_ADMIN_PASSWORD`（该变量仅旧版迁移脚本使用）。
- **默认仅建议与最小权限令牌**：外部助手默认只能 `propose`；「允许直接修改数据」关闭时直写动作（含 `--dry-run`）一律 fail-closed 返回 `403 direct_write_disabled`。API 令牌按 `agent:read`、`agent:propose`、`agent:apply`、`widget:rw`、`full` 等 scope 限权，令牌代表用户身份，请只交给可信环境并妥善保管。
- **项目隔离边界**：项目级「隐私隔离」只约束全局 AI 上下文与标准 `/api/agent/*` 读取/导出接口；它不是数据库级加密，也不等于对持有有效令牌访问其他会话路由的网络隔离。
- **冻结同步与手动 `.ics` 导入**：开源 0.4.0 已冻结思源双向同步与外部日历定时同步（调度器对日历返回 `frozen_in_oss`，设置页无启用开关），Compose 保留的 `/run/wb-sync` 与 `WB_SYNC_FILE` 仅作只读兼容槽位，不会触发自动同步。手动 `.ics` 导入走 `POST /api/workspace/sync-ical`，要求登录会话或令牌、`event.create` 权限及直写许可，否则返回 `403 direct_write_disabled`。
- **Gitee 仅作只读镜像**：安全修复统一发布在 GitHub `main` 与 Releases，随后自动单向同步至 Gitee。
