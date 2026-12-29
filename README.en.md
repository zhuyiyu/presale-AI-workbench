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

**Shared first-owner rules: automated setup, manual entry, and one-time credentials**

When the database has no users, business APIs require login and the app enters first-use onboarding. The current onboarding page offers two paths: **交给 AI 助手自动配置（含账号与密码）** (hand setup to your AI assistant, including account and password) and **我自己手动填写 → 手动创建** (fill in and create the owner yourself). Cloud deployments use the deployer-code gate first.

- **交给 AI 助手自动配置 (recommended, automated owner setup)**: Copy the onboarding prompt and send it to an AI assistant you trust. The assistant calls `POST <Origin>/api/auth/bootstrap/agent-setup` (`Content-Type: application/json`; no pre-existing login cookie is needed for first-use setup):
  - `username` is required (1–64 chars) and `displayName` is optional; `preferences` accepts `enableNews` / `enableLearning`, both `false` (off) by default. Standalone also accepts `enablePasscodeLock` or `preferences.enablePasscodeLock` for the restart passcode lock (default `false`).
  - Password: omit `password` or pass `generatePassword: true` and the server generates a high-entropy random password; you may instead provide a strong password of your choice (at least 8 characters on cloud, 6 on standalone, at most 200; if `confirmPassword` is supplied it must match).
  - Cloud requests must include `deployerCode` (one-time deployer code) or a verified `bootstrapTicket` (plus the matching `instanceId` when prompted by the page), otherwise HTTP 403; standalone needs no deployer code. Use the live prompt generated on the onboarding page as the source of truth for fields and JSON examples.
  - Success returns HTTP 201: `{ ok: true, createdBy: "agent", username, displayName, passwordGenerated, initialPassword, credentialsNote, ... }`. The response sets a session cookie on the HTTP client that made the setup request (the JSON body omits `sessionId`), but your browser does not hold that cookie, so you still sign in yourself as described below.
- **One-time credential delivery and sign-in**: For automated setup, the login password is delivered once in the `initialPassword` field of that 201 response (`passwordGenerated: true` for a server-generated password; the prompt states this is the only password return, the server keeps no plaintext and offers no later lookup). The server stores only the `scrypt` password hash; status, login, `/api/auth/me`, and other later responses do not echo the initial password, and cloud server logs for setup, login, and restart do not print plaintext passwords or deployer codes.
  - Per the prompt and `credentialsNote`, the assistant reports the **login URL, username, and password** back to you verbatim (no masking, truncation, or omission), reminds you to save them, and is instructed not to write the password to disk files or logs. Use this flow only with a trusted local/private assistant, receive the credentials in your own private chat, and store them immediately. Your assistant host may still retain conversation history, so you can rotate the password after login via `POST /api/auth/change-password` if needed.
  - After receiving credentials, return to onboarding and click **助手已完成，去登录**. The page re-requests `GET /api/auth/bootstrap-status`, confirms `needsBootstrap: false` / `state: "initialized"`, closes onboarding, and opens the login page. The personal-edition login page shows a single **访问密码** field by default (it resolves the unique owner automatically); enter the password and click **进入工作台**. You can also click **使用其他账号登录** to enter both username and password. If the API returns 409 `already_initialized`, the owner already exists—sign in with the existing credentials.
- **Manual entry (set your own password)**: On onboarding, click **手动创建** under **我自己手动填写**, fill in username, display name (optional), password, and confirmation, then click **创建机主账号**. This calls `POST /api/auth/bootstrap` (`via: "manual"`). Only you enter the password on this page; the 201 response contains only user details, `csrfToken`, preference/module summaries, etc., sets an `HttpOnly` session cookie, does not echo the password, and the browser enters the workbench directly.
  - Standalone password is optional: if set, use at least 6 characters and confirm it; optionally tick **重启时需要输入口令解锁**. Leaving it blank generates an internal random credential and keeps loopback passwordless entry by default.
  - Cloud password is required: at least 8 characters, confirmed twice, and the request must carry a `bootstrapTicket` issued after deployer verification (or use the assistant setup endpoint with `deployerCode` as above).
- **Unique owner and completed state**: Both onboarding paths re-check inside a `BEGIN IMMEDIATE` transaction that there are no users and no `super_admin` before creating the single `super_admin` owner. On success the deployer code and ticket are consumed immediately and the generated code file is deleted. Any later `POST /api/auth/bootstrap`, `POST /api/auth/bootstrap/agent-setup`, or repeated deployer-code verification returns HTTP 409 `already_initialized` and never replaces the owner. After setup, restarting keeps the SQLite owner, keeps state `initialized`, and still accepts the original credentials.

### 1. Windows Standalone Desktop (bundled local runtime)

1. Download `workbench-standalone-win-x64-setup.exe` or `workbench-standalone-win-x64-portable.zip` from [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest). For the ZIP, extract it and run `PersonalWorkbenchStandalone.exe` (keep `resources/` next to the exe).
2. On first launch the standalone offline owner onboarding opens directly (`state: "needs_bootstrap"`; no deployer code needed). Choose one of two paths (see the shared first-owner rules above):
   - **交给 AI 助手自动配置**: click **一键复制提示词** and send the prompt to a trusted AI assistant. It creates the owner and password through `POST /api/auth/bootstrap/agent-setup` and reports the username and password to you. Save them, return to this page, click **助手已完成，去登录**, and enter the reported password on the login page.
   - **我自己手动填写 → 手动创建**: click **手动创建**, enter username, display name (optional), and a password (at least 6 characters and confirmed, or leave it blank for passwordless entry), optionally tick **重启时需要输入口令解锁**, then click **创建机主账号** to enter the workbench directly. This happens entirely on the local loopback interface.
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

**First boot: deployer code + (assistant or manual) creation of the unique owner**

When the legacy seed variables `WB_INIT_ADMIN_USER` / `WB_INIT_ADMIN_PASSWORD_FILE` are not explicitly set (default), an empty database does not auto-create an admin; startup enables the deployer-code gate:

- If no non-empty code can be resolved from `WB_DEPLOYER_CODE` or an existing `WB_DEPLOYER_CODE_FILE`, startup generates a random `wbdep_`-prefixed code with `0600` permissions at `/data/bootstrap-deployer-code.txt` (three lines: `instance_id`, `code`, `expires_at`). Logs print only the file path, never the code. Default TTL is 15 minutes (`WB_DEPLOYER_CODE_TTL_MS`, milliseconds); alternatively set `WB_DEPLOYER_CODE` to your own strong random code or point `WB_DEPLOYER_CODE_FILE` at a code file (a resolved explicit code suppresses the default file; a writable external code file is also cleaned up after successful setup).

Read the code in the deployer's own terminal (do not share it with untrusted third parties):

```bash
# Compose (service name is workbench-v3):
docker compose -f deploy/compose.v3.example.yaml exec workbench-v3 cat /data/bootstrap-deployer-code.txt
# For the docker run example above:
# docker exec workbench cat /data/bootstrap-deployer-code.txt
```

Open `http://127.0.0.1:18088/` (Compose binds host `127.0.0.1` only by default; for remote deployments use an SSH tunnel or an HTTPS reverse proxy), then continue via one of these paths:

1. **Assistant setup (recommended)**:
   - Paste the `code=` value from the file (or your `WB_DEPLOYER_CODE`) into the **部署者验证码** field on the first screen. The page tip **先在下方填入部署者验证码，提示词会自动带上** means the prompt's `deployerCode` updates as you type.
   - Confirm the prompt carries the code, click **一键复制提示词**, and send it to your assistant (or have it call `POST <Origin>/api/auth/bootstrap/agent-setup` directly). **Do not click 验证部署者 first** for assistant setup; make sure the assistant's environment can reach the service URL. If the prompt still shows the placeholder `在此填入部署者验证码`, the assistant must substitute the real deployer code or a valid `bootstrapTicket`, otherwise the API returns 403.
   - A successful setup returns the one-time `initialPassword`; the assistant reports the login URL, username, and password to you. Save them, return to onboarding, click **助手已完成，去登录**, and enter the password on the login page (see the shared first-owner rules above).
2. **Manual owner creation**:
   - Paste the deployer code into **部署者验证码** and click **验证部署者** (`POST /api/auth/bootstrap/deployer-verify`). The server verifies the code hash, expiry, and `instance_id`, then issues a one-time `bootstrapTicket` (10-minute default TTL, `WB_BOOTSTRAP_TICKET_TTL_MS`); the page shows **部署者已验证，请选择初始化方式。**.
   - Under **我自己手动填写**, click **手动创建**, enter username, display name (optional), password (**at least 8 characters**), and confirmation, then click **创建机主账号**. The page submits `POST /api/auth/bootstrap` with `bootstrapTicket` to create the unique owner and enter the workbench; the response does not echo the password.
   - If you already clicked **验证部署者** and want to switch to assistant setup, the page has cleared the code input; replace the `deployerCode` placeholder in the copied prompt with the real code (or call the endpoint with the still-valid `bootstrapTicket`), or stay with manual creation.
3. **Completion and restart rules**:
   - Successful setup consumes the deployer code and ticket and automatically deletes the generated `/data/bootstrap-deployer-code.txt`; a writable external `WB_DEPLOYER_CODE_FILE` is also cleaned up on success (read-only deletion failures are ignored). Further initialization or reuse of the code returns HTTP 409 `already_initialized`.
   - Restarting while the database is still empty regenerates and overwrites the random code file (unless a valid `WB_DEPLOYER_CODE` / `WB_DEPLOYER_CODE_FILE` is explicitly provided), invalidates in-memory tickets, and regenerates a random `instance_id` unless `WB_INSTANCE_ID` is fixed. On `410 deployer_code_expired`, `410 bootstrap_ticket_expired`, or after restarting an empty instance, re-read the latest `code` from the file; if only the ticket expired, click **验证部署者** again.
   - After successful setup, restarting does not recreate the code file; `GET /api/auth/bootstrap-status` returns `needsBootstrap: false`, `state: "initialized"`, `deployerVerificationRequired: false`, and the original credentials still work.

> **Compatibility path: legacy startup seed (non-default, use with care)**: In non-standalone mode (`WB_STANDALONE_DESKTOP` not `1`), explicitly setting non-empty `WB_INIT_ADMIN_USER` or `WB_INIT_ADMIN_PASSWORD_FILE` makes the server create an initial `super_admin` during startup and skip the deployer-code file gate. The username comes from `WB_INIT_ADMIN_USER` (default `admin`); the password is read from `WB_INIT_ADMIN_PASSWORD_FILE` when it exists and yields a non-empty value. If no usable password file is provided, the server generates a random password and writes `init-admin.txt` next to the database (`0600` permissions; `username=`, `password=`, `created_at=` lines). This happens before the HTTP listener starts and bypasses `agent-setup`: read the credential locally, note that login responses also never echo it, and delete `init-admin.txt` after saving the credential (once a `super_admin` exists, restarts neither recreate the file nor change the password). The 0.4.0 startup seed reads only `WB_INIT_ADMIN_USER` and `WB_INIT_ADMIN_PASSWORD_FILE` and does **not** read plaintext `WB_INIT_ADMIN_PASSWORD` (that variable is only used by the legacy v2→v3 migration script); setting only `WB_INIT_ADMIN_PASSWORD` does not trigger startup seeding and still hits the deployer-code gate. Prefer the deployer-code gate and onboarding flow for new deployments.

**Volumes, read-only mounts, and hardening** (more in [deploy/compose.v3.example.yaml](deploy/compose.v3.example.yaml)):

- **Persistent volumes**: `/data` (SQLite `workbench-v3.sqlite` and writable news cache `news-cache/`) and `/snapshots` (`VACUUM INTO` backups, retaining the latest 28).
- **Optional read-only mounts**: `../news-feed/feed:/news:ro` (`NEWS_DIR=/news` JSON snapshots) and `${WB_SYNC_HOST_DIR:-../news-feed/wb-sync}:/run/wb-sync:ro` (`WB_SYNC_FILE=/run/wb-sync/sync.json`). Missing files do not block startup. In open-source 0.4.0, SiYuan sync and external scheduled calendar sync are **frozen/disabled** (the scheduler reports `skippedReason: "frozen_in_oss"` for calendar and offers no UI switch), so `/run/wb-sync` and `WB_SYNC_FILE` are retained only as read-only compatibility slots and do not trigger automatic calendar sync. Use manual `.ics` import under **设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）** (`POST /api/workspace/sync-ical`, read-only events with automatic dedupe; requires direct-write enabled and `event.create` permission) for Outlook/Feishu/system calendar data. **When `NEWS_DIR` is non-empty, news ingestion imports from that directory instead of running built-in online collection.** Source runs default `NEWS_DIR` to empty (built-in RSS/Atom/JSON collection); the Compose template sets `/news`, so override `NEWS_DIR` to `""` if you prefer built-in online fetching.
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

Defaults to `http://127.0.0.1:18097` (`WB_HOST` / `WB_PORT` override), database `./data/workbench-v3.sqlite` (`WB_DB_PATH` overrides), and serves `apps/web/dist`. Unless the legacy seed variables are explicitly set, an empty database uses the same deployer-code gate (new data directory mode `0700`; code file default `./data/bootstrap-deployer-code.txt`); the onboarding page offers **交给 AI 助手自动配置** and **手动创建**. Plain `node` does not load `.env` automatically—use `node --env-file=.env apps/api/dist/server.mjs` or export the environment variables first.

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

- **Owner login**: The unique owner is created via onboarding—either automated **交给 AI 助手自动配置** (`agent-setup`; cloud requires `deployerCode`/`bootstrapTicket`, with a caller-supplied password at least 8 chars on cloud / 6 on standalone or a generated strong password) or manual **手动创建** (cloud password required ≥ 8 chars with a verified `bootstrapTicket`; standalone optional ≥ 6). Cloud setup requires deployer verification (one-time deployer code or an issued `bootstrapTicket`); all business APIs require authentication after owner setup. Sessions use `HttpOnly`, `SameSite=Lax` cookies; non-GET cookie requests require a CSRF token or matching `Origin`.
- **Propose-only by default**: With **允许直接修改数据** off, the server fails closed on direct writes (`403 direct_write_disabled`, even for `--dry-run`) while `propose` still lands in the review inbox. Tokens carry independent scopes (`agent:read`, `agent:propose`, `agent:apply`, `widget:rw`, `full`).
- **Project privacy & quote guard**: `isolated` projects are excluded from global AI context and standard Agent read routes. Selection quotes are short-circuited locally before send and re-verified on the server before model dispatch. Tokens act with your identity — grant them only to trusted environments.
- **Opt-in modules & frozen sync features**: News and Daily Learning ship in the core backend and are toggled in Settings. SiYuan two-way sync and external scheduled calendar sync are frozen and offline in 0.4.0 (the calendar scheduler reports `frozen_in_oss`, no UI switch is provided, and `/run/wb-sync` / `WB_SYNC_FILE` are compatibility-only slots that do not trigger sync); `plugins/siyuan-sync/` remains in the repo as archived reference only. Manual `.ics` calendar import stays available under **设置 → 日历与登录密码 → 导入 Outlook / 飞书日历（.ics）** (`POST /api/workspace/sync-ical`).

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
