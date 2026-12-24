# Contributing Guide

Thank you for your interest in **Presale AI Workbench**! This project is licensed under [Apache-2.0](LICENSE). Bug fixes, optional plugins, agent drivers, workflow templates, and documentation improvements are all welcome.

> 中文版：[CONTRIBUTING.md](CONTRIBUTING.md)

## Where to Contribute

- **GitHub is the single source of truth**: Open Issues, Discussions, and Pull Requests at [`zhuyiyu/presale-AI-workbench`](https://github.com/zhuyiyu/presale-AI-workbench).
- **Gitee is a read-only mirror**: `sync-gitee.yml` force-pushes `main` and tags one-way. Do not open PRs on Gitee (they will be overwritten).
- For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public Issue.

## Best Areas for External PRs

| Area | Path | Examples |
| --- | --- | --- |
| Optional plugins | `plugins/` | New sync integrations (e.g., notes, calendar) that stay **disabled by default** |
| Agent drivers & bridges | `channels/hermes/drivers.py`, `channels/agent-bridge-example/` | Thin subclasses of `BaseAgentDriver` registered in `DRIVERS` |
| Templates & sample sources | `app/public/catalog.js`, `channels/hermes/learning-sources.example.json` | Industry workflow templates and public Daily Learning source examples |
| Docs, translations & testing | `docs/`, `skills/`, `README*.md` | Bilingual docs, agent setup guides, manual desktop verification reports |
| Non-core UI & tests | `app/public/`, `app/*.test.mjs` | Accessibility, UI fixes, and unit test coverage |

Changes to auth, actions, Relay protocol (`app/server.mjs`, `app/actions.mjs`, `app/relay.mjs`), CLI/Skill contract (`cli/wb.mjs`, `skills/presale-ai-workbench/`), or CI/release workflows (`.github/workflows/`, `deploy/`) require prior alignment in an Issue/Discussion and maintainer review.

## Core Rules

1. **Zero external npm dependencies** in `app/` and `cli/` (Node.js 22 built-ins including `node:sqlite` only).
2. **Keep `cli/wb.mjs` in sync** with `skills/presale-ai-workbench/scripts/wb.mjs` (CI verifies matching SHA-256 hashes).
3. **Strict sanitization**: Never commit real client names, private domains, tokens, `.env`, or `.sqlite`/`.db` files.
4. **Preserve security defaults**: Keep A1 loopback/auth guards, B1 `propose-only` default, and project-level AI privacy flags intact.
5. **Opt-in plugins**: New integrations must stay disabled by default and never block core startup.

## Local Checks

Requires Node.js `22.14+`:

```bash
./deploy/start.sh
(cd app && node --test ./*.test.mjs)
(cd cli && node --test ./wb.test.mjs)
node --test plugins/siyuan-sync/*.test.mjs
node --test plugins/news-reader/*.test.mjs
node --test channels/hermes/relay.test.mjs
```

Note: `channels/hermes/test_adapter.py` requires an isolated `HERMES_HOME` with the Hermes 1.0.6 runtime and is not run on public CI runners. If you touch `channels/hermes/worker.py` or `workdashboard/`, please paste local test output in your PR.

## Pull Request Workflow

1. Fork the repo and branch from `main` (e.g., `feat/plugin-obsidian`, `fix/kanban-drag`).
2. Keep each PR focused and use concise Conventional Commit titles.
3. Fill out the PR template (scope, test evidence, sanitization check).
4. First-time contributor CI runs require maintainer approval before starting. Accepted PRs are merged via **Squash and merge**.

By participating, you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md) and license your contributions under [Apache-2.0](LICENSE).
