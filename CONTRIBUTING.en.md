# Contributing Guide

Thank you for your interest in **Presale AI Workbench**! This project is licensed under [Apache-2.0](LICENSE). Bug fixes, optional adapters, agent drivers, workflow templates, and documentation improvements are all welcome.

> 中文版：[CONTRIBUTING.md](CONTRIBUTING.md)

## Where to Contribute

- **GitHub is the single source of truth**: Open Issues, Discussions, and Pull Requests at [`zhuyiyu/presale-AI-workbench`](https://github.com/zhuyiyu/presale-AI-workbench).
- **Gitee is a read-only mirror**: `sync-gitee.yml` force-pushes `main` and tags one-way. Do not open PRs on Gitee (they will be overwritten).
- For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public Issue.

## Best Areas for External PRs

| Area | Path | Examples |
| --- | --- | --- |
| Optional plugins & host adapters | `plugins/<adapter>/`, `plugins/mcp-bridge/`, `plugins/opencode/`, `plugins/workbuddy/` | New adapters, MCP tools, and install scripts that stay disabled by default (`plugins/siyuan-sync/` is a frozen archive; do not re-enable it) |
| Agent drivers & Relay worker | `plugins/local-agent/drivers.mjs`, `channels/agent-worker/` | Local CLI driver definitions (prompts must travel over stdin) and outbound Relay worker |
| Shared models & templates | `packages/shared/src/` | Types/Zod schemas, RBAC permissions, stage templates, and Markdown helpers |
| Core backend, UI & tests | `apps/api/src/`, `apps/web/src/`, `apps/api/test/`, `apps/web/test/`, `packages/shared/test/` | Routes, action engine, calendar/news/learning modules, UI behavior, and automated tests |
| Docs, translations & testing | `docs/`, `skills/agent-workbench/`, `README*.md` | Bilingual docs, agent setup guides, manual desktop verification reports |

Changes to auth, the action engine, Relay protocol, or privacy isolation (`apps/api/src/auth/`, `apps/api/src/actions/`, `apps/api/src/routes/relay.ts`, `apps/api/src/ai/`, `packages/shared/src/rbac/permissions.ts`), the CLI/Skill contract (`cli/wb.mjs` and `skills/agent-workbench/`, with the single source in `skills/agent-workbench/scripts/wb.mjs`), or CI/release/packaging (`.github/workflows/`, `deploy/`, `scripts/`, `Dockerfile`, `apps/desktop/`) require prior alignment in an Issue/Discussion and maintainer review.

## Core Rules

1. **Dependency policy**: The core workspace uses npm workspaces and third-party dependencies (Hono/zod on the backend, React/Vite on the frontend). The zero-dependency standalone tools are `cli/wb.mjs` / `skills/agent-workbench/scripts/wb.mjs`, `plugins/mcp-bridge/wb-mcp.mjs`, and `channels/agent-worker/worker.mjs` (Node.js 22 built-ins only). Discuss any new dependency in an Issue/Discussion first.
2. **Single-source CLI**: `cli/wb.mjs` is a thin compatibility entry that re-exports and forwards to `skills/agent-workbench/scripts/wb.mjs`. Change CLI behavior in the skill's single source; do not duplicate the implementation under `cli/`.
3. **Strict sanitization**: Never commit real client names, project codenames, private domains, passwords, API keys, `.env`, or database files (`.sqlite`/`.db`). Migration samples and test fixtures must be sanitized.
4. **Preserve security defaults**: Business APIs require authentication by default (only the Windows standalone desktop app auto-authenticates via a strict loopback handshake when passcode lock is off). Keep the cloud deployer-code/one-time-ticket gate, the `propose-only` default (direct writes fail closed with `403 direct_write_disabled`), token scopes, and project-level AI privacy isolation intact. The legacy startup seed reads only `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE`, never `WB_INIT_ADMIN_PASSWORD`.
5. **Opt-in features & frozen boundaries**: News/Daily Learning are disabled by default for newly created owners, and new plugins must stay disabled by default or start manually. SiYuan sync and external scheduled calendar sync are frozen in 0.4.0; do not re-enable them via default scheduling, UI, or Compose. Keep manual calendar import via **设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）** (`POST /api/workspace/sync-ical`) working.

## Local Checks

Requires Node.js `>=22.13.0`. Running the core service does not require Python; Python 3.10+ is optional only for news collector script tests (`lxml`, `Pillow`, `requests`, `pyyaml`).

```bash
# Install dependencies and run workspace checks
npm ci
npm run typecheck
npm run test
npm run test:scripts

# Release contracts, runtime manifest, and packaging tests
node --test --test-concurrency=1 scripts/wb040-release-packaging.test.mjs
node scripts/check-release-inputs.mjs --strict-release
node scripts/runtime-manifest.mjs --check

# Build and run locally (default http://127.0.0.1:18097; empty DB enters the deployer-code gate)
npm run build
node apps/api/dist/server.mjs
# Or load a local .env explicitly: node --env-file=.env apps/api/dist/server.mjs
```

Optional Python test (only when local dependencies are installed):

```bash
(cd plugins/news-reader && python3 -B -m unittest collect_test.py)
```

Desktop build and packaged-resource checks are documented in [apps/desktop/README.md](apps/desktop/README.md); runtime architecture and module boundaries are in [docs/architecture.md](docs/architecture.md).

## Pull Request Workflow

1. Fork the repo and branch from `main` (e.g., `feat/plugin-obsidian`, `fix/kanban-drag`, `docs/workbuddy-test`).
2. Complete the local checks above and use concise Conventional Commit titles.
3. Fill out the PR template (scope, test evidence, sanitization check).
4. First-time contributor CI runs require maintainer approval before starting. Accepted PRs are merged via **Squash and merge**.

By participating, you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md) and license your contributions under [Apache-2.0](LICENSE).
