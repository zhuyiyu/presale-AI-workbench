<div align="center">

<h1>Presale AI Workbench</h1>

<p>A self-contained workbench for ICT pre-sales engineers, solutions consultants, and people running parallel projects.<br/>0.4.0: one backend, one SQLite database, one built-in scheduler, and a single assistant entry point — built on Node.js 22 and React 19 to work alongside your own AI agent.</p>

<p>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest"><img src="https://img.shields.io/github/v/release/zhuyiyu/presale-AI-workbench?style=flat-square&color=2563eb" alt="Release"></a>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zhuyiyu/presale-AI-workbench/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-16a34a?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Docker-64748b?style=flat-square" alt="Platform">
</p>

<p>
  <a href="README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">Download v0.4.0</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench">Gitee Mirror</a> ·
  <a href="docs/getting-started.md">Setup &amp; Agent Guide (ZH)</a> ·
  <a href="#how-agents-work-with-it">Agent Interaction</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="docs/migration.md">Migration</a>
</p>

</div>

![Presale AI Workbench Today view with AI suggestions (sample data screenshot)](docs/today.png)

---

## Why This Exists

Running several pre-sales projects at once breaks in familiar places: a proposal is due Friday while vendor pricing needs a nudge on Wednesday; notes live across chats and spreadsheets; when the week gets busy, weekly reports turn into guesswork.

0.4.0 keeps core business data in a single SQLite file and sticks to three rules:

- **Separate delivery dates from follow-up dates** so waiting items surface in Today Focus and local rule alerts before it is too late to chase them.
- **One self-contained service, no private gateway lock-in.** The backend uses Node.js 22 HTTP + Hono and native `node:sqlite` (WAL mode), with one in-process scheduler and one assistant entry point. Chat models connect through local CLI agents, OpenAI-compatible gateways, or an optional standalone Relay worker — no private gateway or legacy source mount required.
- **AI proposes, you approve.** External agents connect through `Skill + CLI` (or an optional MCP bridge) and default to a confirmation inbox. Review field-level changes before they land, and undo applied batches safely.

> Note: The web UI and the detailed onboarding docs ([docs/getting-started.md](docs/getting-started.md)) are currently in Chinese; UI button labels in this guide are given in Chinese so you can match them on screen.

---

## How Agents Work With It

`0.4.0` is built around agents doing real work without overstepping permissions, interrupting you, or leaking isolated projects:

- **One assistant panel, your choice of model channel**: The right-side assistant panel handles chat, page context, and suggestion review. Connect local agents on your machine (Claude Code / Codex / OpenCode CLI with prompts piped over stdin using your existing CLI login, or a local OpenAI-compatible endpoint), or attach a standalone Relay worker ([channels/agent-worker/README.md](channels/agent-worker/README.md)). The API server does not maintain a commercial LLM API-key store for the main chat path.
- **Standard Skill + zero-dependency CLI, plus optional MCP bridge**: `skills/agent-workbench/` and `cli/wb.mjs` (same implementation as `skills/agent-workbench/scripts/wb.mjs`) work across desktop and terminal agents. Upload `agent-workbench-skill-v3.zip` to skill-capable desktop apps, or attach the zero-dependency stdio bridge `plugins/mcp-bridge/wb-mcp.mjs` (10 tools) to MCP-only hosts. Inbox confirmation, task writes, and `wb` share the same action registry, permission checks, and optimistic locking.
- **Mouse-selection floating “问 AI” and `Ctrl/⌘ + I` share one rule set**: Highlight registered body text to pop up the **问 AI** floating toolbar, or press `Ctrl/⌘ + I`. Both run identical selection arbitration: they place only source-verified text into the right-side assistant draft and open the panel — keeping your typed prompt intact and **never auto-sending**. Scrolling, switching views/accounts, or a change in the source record's version invalidates pending quotes.
- **Hard pre-send block on isolated selections — zero model egress**: Mark a project `ai_scope_policy = 'isolated'` (“隐私隔离”). Mixed or isolated selections produce a protected chip that holds no quotable text and short-circuits locally on send (no HTTP request, nothing sent to the model). A server-side quote-source guard re-verifies ownership, visibility, version, and exact field substring match before request handling and again before model dispatch. Missing or stale sources get a neutral message that neither claims isolation nor reveals project existence.
- **Preview writes, receipts, and undo**: External agents default to `propose`; `--dry-run` runs real validation inside a rolled-back transaction. Applied batches keep change records, and undo checks versions so your newer manual edits are not overwritten.
- **Send unsaved review drafts to AI**: In weekly/monthly reviews, click **交给 AI** to take the live editor text or cached unsaved draft (up to 2,500 excerpt characters), probe assistant availability and chat permission first, and prefill the assistant input box for your review and manual send. If the assistant is offline or chat is disallowed, nothing is sent and your draft stays intact.

![Presale AI Workbench Daily Learning view (sample data screenshot)](docs/learning.png)

---

## Core Features

| Module | What it does |
| --- | --- |
| **Today Focus & Local Alerts** | TOP 3 priorities, due/overdue tasks, urgency-sorted waiting follow-ups, and schedule timeline. Local rule alerts run with zero model calls. |
| **Projects & Stage Kanban** | Table and Kanban views with ICT pre-sales and general workflow templates; project member sharing with role-based access. |
| **Versioned Markdown Docs & Merge** | Separate Markdown docs for projects and subtasks. Every save writes a new version and keeps full history (inspect old content or load it into the editor as an unsaved draft). Version conflicts show a two-column server-vs-local view with three choices. |
| **End-of-Day & Reviews** | Roll unfinished tasks forward or convert to waiting inline. Reviews support **刷新复盘** (regenerate), **编辑** (edit), **交给 AI** (hand off unsaved draft to assistant), and **保存复盘** (save). |
| **News (opt-in module)** | Off by default at first-run owner setup. Built-in cross-platform RSS / Atom / JSON collection with a writable cache (no Python or external directory required), plus optional read-only snapshot import. Text highlights, annotations, and confirmed Markdown draft archiving into a local draft directory. |
| **Daily Learning (opt-in module)** | Off by default at owner setup. Target of 4 cards per day, strictly 3 self-check questions per card, source field and binding checks, independent per-card progress across multi-card days, follow-up Q&A, and note drafts. |
| **Desktop Floating Widget** | “本周待办” groups this week's open todos by real Monday–Sunday date buckets with week progress, alongside a “今日日程” tab. Pin on top, collapse to orb, global hotkeys, tray, autostart, and offline queue replay. |
| **Backup & Migration** | Export JSON and Markdown summaries from Settings, import via CSV templates or JSON/CSV with preview and skip/overwrite strategy, and schedule SQLite `VACUUM INTO` snapshots. See [docs/migration.md](docs/migration.md). |
| **SiYuan Sync (frozen in 0.4.0)** | Two-way SiYuan Note sync is frozen and offline in 0.4.0 and listed on the future roadmap: not enabled in UI, default scheduler, or Compose. To sync with external notes, your own agent can poll standard read-only APIs or the Skill on a schedule. |

---

## Quick Start

Full walkthrough, environment variables, and troubleshooting: **[Setup & Agent Initialization Guide (Chinese)](docs/getting-started.md)**. Desktop shell details: [apps/desktop/README.md](apps/desktop/README.md).

| Form | Best for | Release assets / entry | Prerequisites |
| --- | --- | --- | --- |
| **Windows Standalone Desktop** (installer / portable) | Personal offline use; data stays on the PC | `workbench-standalone-win-x64-setup.exe` or `workbench-standalone-win-x64-portable.zip` | Windows; bundles Node `22.24.0` and all runtime resources |
| **Cloud Docker Compose** | Servers, NAS, always-on containers (AMD64 / ARM64) | `deploy/compose.v3.example.yaml` + root `Dockerfile`; GHCR `ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0` | Docker Compose v2 |
| **Windows Cloud-Thin Client** | Windows desktop client + widget connected to your cloud service | `workbench-cloud-win-x64-setup.exe` or `workbench-cloud-win-x64-portable.exe` | A running 0.4.0 cloud URL and a personal access token |

`.github/workflows/release.yml` publishes those five files plus `SHA256SUMS.txt` on `v*` tags.

### 1. Windows Standalone Desktop (bundled local runtime)

1. Download `workbench-standalone-win-x64-setup.exe` or `workbench-standalone-win-x64-portable.zip` from [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest). For the ZIP, extract it and run `PersonalWorkbenchStandalone.exe` (keep `resources/` next to the exe).
2. On first launch, the offline owner onboarding appears: choose **亲自创建机主账号** (create owner yourself) or **让助手协助填写（口令仍由本人输入）** (assistant helps fill non-secret fields only). Password is optional (minimum 6 characters); tick **重启时需要输入口令解锁** to require an unlock passcode after restarts, or leave it blank for loopback passwordless entry. No deployer code is needed on standalone.
3. The SQLite database lives in `data\` next to the executable when writable (falling back to `data\` under the OS app-data directory otherwise), and `~/.workbench/runtime.json` lets CLI/MCP discover the local port automatically.

> Notes:
> - NSIS uses `embedBootstrapper` for WebView2: if WebView2 Runtime is missing on the target PC, the installer needs internet access to fetch it. Machines that already have WebView2 run offline.
> - Standalone desktop runs in isolated external-job mode (`WB_STANDALONE_DESKTOP=1`, `WB_NEWS_DELIVERY=disabled`): scheduled or manual external news pulls and Daily Learning model generation are skipped. Chat runs locally through your chosen local CLI agent or local/LAN OpenAI-compatible gateway under **设置 → 外部助手接入 → 连接本机 Agent**.

### 2. Cloud Service with Docker Compose

The service publishes to `127.0.0.1:18088` on the host by default (`WB_PUBLISHED_PORT` overrides) and listens on `8080` in the container.

**Option A — build from source** (`Dockerfile` is at the repository root and copies prebuilt artifacts, so build first after a clean clone):

```bash
npm ci && npm run build
docker compose -f deploy/compose.v3.example.yaml up -d --build
# Offline base image already cached locally:
# WB_BASE_IMAGE=<local-node22-image> docker compose -f deploy/compose.v3.example.yaml up -d --build
```

**Option B — run a prebuilt image** (all runtime files are baked into the image; no source mount or `--build` needed):

The Compose file's default local image name is `personal-workbench-v3:local`. Tag the published multi-arch image with that local name, copy only `deploy/compose.v3.example.yaml` into a deploy directory, and start with `--no-build`:

```bash
docker pull ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
docker tag ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0 personal-workbench-v3:local

# Run inside your deploy directory where compose.v3.example.yaml was copied:
docker compose -f compose.v3.example.yaml up -d --no-build
```

Or use plain `docker run` (the image bakes `WB_HOST=0.0.0.0`, `WB_PORT=8080`, DB/backup paths, and a `/health` healthcheck):

```bash
docker run -d --name workbench \
  -p 127.0.0.1:18088:8080 \
  -v wb-data:/data -v wb-snapshots:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.4.0
```

**First boot: create the unique owner with a deployer code**

An empty database does not auto-create an admin. Instead, startup writes a single-use deployer code to `/data/bootstrap-deployer-code.txt` inside the data volume (`0600` permissions, 15-minute TTL by default; override with `WB_DEPLOYER_CODE` or `WB_DEPLOYER_CODE_FILE`):

```bash
# Compose (service name is workbench-v3):
docker compose -f deploy/compose.v3.example.yaml exec workbench-v3 cat /data/bootstrap-deployer-code.txt
# For the docker run example above:
# docker exec workbench cat /data/bootstrap-deployer-code.txt
```

Open `http://127.0.0.1:18088/`, paste the code into **部署者验证码** and click **验证部署者** to get a one-time bootstrap ticket, then set username, display name, and an owner password (minimum 8 characters, confirmed). After owner creation the code file is deleted and further bootstrap attempts return HTTP 409 `already_initialized`.

**Volumes, read-only mounts, and hardening** (more in [deploy/compose.v3.example.yaml](deploy/compose.v3.example.yaml)):

- **Persistent volumes**: `/data` (SQLite `workbench-v3.sqlite` and writable news cache `news-cache/`) and `/snapshots` (`VACUUM INTO` backups, retaining the latest 28).
- **Optional read-only mounts**: `../news-feed/feed:/news:ro` (`NEWS_DIR=/news` JSON snapshots) and `${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro` (`WB_SYNC_FILE=/run/wb-sync/sync.json` external calendar JSON config). Missing files do not block startup. **When `NEWS_DIR` is non-empty, news ingestion imports from that directory instead of running built-in online collection.** Source runs default `NEWS_DIR` to empty (built-in RSS/Atom/JSON collection); the Compose template sets `/news`, so override `NEWS_DIR` to `""` if you prefer built-in online fetching.
- **Never bind-mount host source over `/app`**: legacy compatibility adapters `connectors.mjs` and `http-adapters.mjs` are baked into `/app/legacy` in the image. Do not add any host source bind mount over `/app` or `/app/legacy` — an empty host directory would shadow image modules.
- **Container hardening**: runs as non-root `1000:1000` on a read-only root filesystem with all capabilities dropped, `no-new-privileges`, memory/CPU caps, and no secrets in the file. For the optional `agent-worker` profile (`--profile agent-worker`), `WB_MODEL_KEY` stays only in the worker container environment. Put public access behind an HTTPS reverse proxy (rate limiting at the proxy is recommended).

### 3. Windows Cloud-Thin Client (connects to cloud service)

1. Run `workbench-cloud-win-x64-setup.exe` (installer) or `workbench-cloud-win-x64-portable.exe` (single-file portable).
2. On first open, enter your cloud server URL (for example `https://workbench.example.com`) and a `wba_` personal access token generated in the cloud instance under **设置 → 外部助手接入**.
3. On Windows the pairing token is stored in **Windows Credential Manager** via the OS keyring — not in a plaintext config file. Model keys and model credentials stay with the connecting agent's local environment or the external worker. There is no local SQLite or API sidecar. Offline actions queue locally and replay FIFO on reconnect; conflicts are surfaced for manual handling rather than silently merged.

### 4. Run from Source (Linux / macOS / Windows)

Requires Node.js `>=22.13.0`. There is no root `start` script; run the bundled server entry after building:

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
npm ci && npm run build
node apps/api/dist/server.mjs
```

Defaults to `http://127.0.0.1:18097` (`WB_HOST` / `WB_PORT` override), database `./data/workbench-v3.sqlite` (`WB_DB_PATH` overrides), and serves `apps/web/dist`. An empty database triggers the same deployer-code onboarding (code file in `./data/bootstrap-deployer-code.txt`).

---

## Connect Your Personal Agent (Skill + CLI / MCP)

1. **Generate a token**: **设置 → 外部助手接入 → 生成密钥**. Plaintext `wba_` tokens are shown once (only SHA-256 hashes are stored). Save to a private file such as `~/.wb-agent` — never in chats or commits.
2. **Install the Skill (or MCP bridge)**:
   - Skill ZIP upload: upload `agent-workbench-skill-v3.zip` from Releases, or run `npm run build:skill-zip` locally to produce `build/agent-workbench-skill-v3.zip`. Inside the ZIP the skill folder is `agent-workbench/`. For WorkBuddy see [plugins/workbuddy/README.md](plugins/workbuddy/README.md).
   - Terminal agents (Claude Code, Codex, OpenCode, etc.): load `skills/agent-workbench/` ([SKILL.md](skills/agent-workbench/SKILL.md)). OpenCode users can also use [plugins/opencode/README.md](plugins/opencode/README.md).
   - MCP-only hosts: attach `plugins/mcp-bridge/wb-mcp.mjs` (see [plugins/mcp-bridge/README.md](plugins/mcp-bridge/README.md)).
3. **Run a read-only preflight**: ask your agent to connect with `~/.wb-agent`, verify `status`, `today`, and `stale`, and submit meeting notes with `propose --dry-run` before `propose` — no direct writes.

<details>
<summary>Handy wb CLI commands (JSON by default, add --human for readable text)</summary>

- Base URL resolution: `--url` > `WB_URL` > `WB_RUNTIME_FILE` or `~/.workbench/runtime.json` (`baseUrl`) > `http://127.0.0.1:18097`.
- Token resolution: `--token-file` > `WB_TOKEN`. Plaintext `--token` on the command line is rejected.

| Command | Purpose |
| --- | --- |
| `wb status` / `wb schema` / `wb actions` | Version, write-mode flags, and action contracts |
| `wb today` / `wb stale` | TOP 3, due and waiting items, local rule alerts |
| `wb projects` / `wb tasks` / `wb events` / `wb inbox` | Read-only queries via standard Agent routes (isolated projects excluded) |
| `wb doc get --project <id> [--task <id>]` | Fetch latest project or subtask Markdown doc |
| `wb propose --file <json> [--dry-run]` | Submit suggestion cards to the inbox (`--dry-run` validates without persisting) |
| `wb apply --action <name> --file <json> --base-version N` | Direct write (requires token and server direct-write opt-in; otherwise HTTP 403 / exit 3) |
| `wb undo --batch-id <batchId>` | Undo an applied change batch |
| `wb export --format json --out <backup.json>` | Export projects, tasks, and events as JSON (use snapshots for full DB backups) |

See [docs/getting-started.md](docs/getting-started.md) and [skills/agent-workbench/references/cli-contract.md](skills/agent-workbench/references/cli-contract.md) for full contracts and exit codes.

</details>

---

## Security & Plugin Status

See [docs/security.md](docs/security.md) and [plugins/README.md](plugins/README.md):

- **Owner login**: Unique owner created via offline standalone onboarding or cloud deployer-code verification (owner password ≥ 8 chars on cloud; all business APIs require authentication after owner setup). Sessions use `HttpOnly`, `SameSite=Lax` cookies; non-GET cookie requests require a CSRF token or matching `Origin`.
- **Propose-only by default**: With **允许直接修改数据** off, the server fails closed on direct writes (`403 direct_write_disabled`, even for `--dry-run`) while `propose` still lands in the review inbox. Tokens carry independent scopes (`agent:read`, `agent:propose`, `agent:apply`, `widget:rw`, `full`).
- **Project privacy & quote guard**: `isolated` projects are excluded from global AI context and standard Agent read routes. Selection quotes are short-circuited locally before send and re-verified on the server before model dispatch. Tokens act with your identity — grant them only to trusted environments.
- **Opt-in modules & frozen SiYuan**: News and Daily Learning ship in the core backend and are toggled in Settings. SiYuan two-way sync is frozen and offline in 0.4.0; `plugins/siyuan-sync/` remains in the repo as archived reference only.

---

## Repository Layout

```text
presale-AI-workbench/
├── apps/
│   ├── api/                  # Backend (TypeScript + Hono + node:sqlite -> single-file server.mjs)
│   ├── web/                  # Frontend (React 19 + Vite + TypeScript)
│   └── desktop/              # Tauri v2 Windows shell (cloud-thin / standalone-sidecar)
├── packages/shared/          # Shared types, Zod schemas, RBAC permissions, catalog templates, Markdown helpers
├── cli/wb.mjs                # CLI compatibility entry (delegates to skills/agent-workbench/scripts/wb.mjs)
├── skills/agent-workbench/   # Standard Agent Skill (SKILL.md + scripts/wb.mjs + references/)
├── plugins/                  # Optional adapters: MCP bridge, local CLI drivers, OpenCode/WorkBuddy, archived plugins
├── channels/agent-worker/    # Optional standalone Relay worker (Node built-ins, outbound-only)
├── deploy/                   # compose.v3.example.yaml, desktop workflow template, Gitee release mirror script
├── scripts/                  # Release-input & runtime-manifest checks, Skill ZIP packager, desktop selectors
├── app/                      # Legacy files on disk; 0.4.0 image bakes only connectors.mjs & http-adapters.mjs
└── docs/                     # Guides, architecture, migration, security notes, and screenshots
```

## Contributing

Pull requests, optional adapters, agent integrations, and docs improvements are welcome on **GitHub** (single source of truth; Gitee is a read-only mirror):

- [Contributing Guide](CONTRIBUTING.en.md) · [中文贡献指南](CONTRIBUTING.md) · [Architecture Guide](docs/architecture.md)
- [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md) · [Security Design Notes](docs/security.md)

## License

Licensed under [Apache-2.0](LICENSE).
