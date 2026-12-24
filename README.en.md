<div align="center">

<h1>Presale AI Workbench</h1>

<p>A local-first workbench for ICT pre-sales engineers, solutions consultants, and people juggling parallel projects.<br/>Built on Node.js 22 native HTTP + SQLite with zero npm runtime dependencies, designed to work alongside your own AI agent.</p>

<p>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest"><img src="https://img.shields.io/github/v/release/zhuyiyu/presale-AI-workbench?style=flat-square&color=2563eb" alt="Release"></a>
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zhuyiyu/presale-AI-workbench/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-16a34a?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.14%2B-339933?style=flat-square" alt="Node.js 22.14+">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Docker-64748b?style=flat-square" alt="Platform">
</p>

<p>
  <a href="README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">Download v0.3.1</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench/releases/tag/v0.3.1">Gitee Releases</a> ·
  <a href="https://gitee.com/xian-yi/presale-AI-workbench">Gitee Mirror</a> ·
  <a href="docs/getting-started.md">Setup &amp; Agent Init Guide (ZH)</a> ·
  <a href="#how-agents-work-with-it">Agent Interaction</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="docs/migration.md">Migration</a>
</p>

</div>

![Presale AI Workbench Today View with AI suggestion cards](docs/today.png)

---

## Why This Exists

Running several pre-sales projects at the same time usually breaks in the same places. A proposal is due Friday, yet vendor pricing needs a follow-up on Wednesday. Notes sit scattered across chats and spreadsheets. When the week gets busy, status tracking slips and weekly reports turn into guesswork.

This workbench keeps every record in a local SQLite file and sticks to three simple rules:

- **Separate delivery dates from follow-up dates** so waiting items show up in Today Focus before it is too late to chase them.
- **Keep LLM API keys out of the workbench.** Connect the personal agent you already run (WorkBuddy, Claude Code, Codex, OpenClaw, Hermes) through `Skill + CLI`, or attach an optional single Relay channel for the built-in right-side chat panel.
- **Review before writes land.** Agent suggestions go to a confirmation inbox with field-level diffs and one-click undo.

---

## How Agents Work With It

`v0.3.1` (based on `v0.3.0` / personal baseline V2.5.4, with generalized Daily Learning defaults and updated anonymized screenshots) focuses on practical human-agent collaboration without giving up control of your data:

- **Two paths, one shared action layer**:
  - **External agents via `Skill + CLI` (no MCP daemon needed)**: One standard `skills/presale-ai-workbench/` package plus the zero-dependency `cli/wb.mjs` works across desktop and terminal agents. Web end-of-day rollover, suggestion confirmation, and `wb action` all execute the same 6 actions with identical permission checks and optimistic locking.
  - **Built-in right-side chat via a single Relay channel**: Connect any agent through [channels/PROTOCOL.md](channels/PROTOCOL.md). `channels/hermes/drivers.py` provides pluggable drivers (`hermes`, `openai-compat`, `openclaw`, `workbuddy`, `claude-code`, `codex`) over one bridge instead of spawning extra gateways. Supports pasting screenshots, attaching text files, and CSP-safe Markdown rendering.
- **Point-and-do page context (`Ctrl/⌘ + I`)**: Click **问 AI** on any task or note, send an unsaved review draft with **交给 AI**, or highlight text anywhere on the page and press `Ctrl/⌘ + I`. Replies and suggestion cards include a verified `↗ 定位` link that jumps straight back to the record and highlights it.
- **Smart chat suggestions with auto-repair**: Explicit progress updates, waiting blockers, or task edits trigger structured confirmation cards with strict boolean/date checks and deduplication. If the model misses a card or falsely claims a write, the server runs one automatic repair pass and exposes a draft-safe retry button. Normal Q&A stays text-only.
- **Field-level diffs, receipts, and safe undo**: Every pending card displays `old → new` values and allows inline edits before confirmation. Confirmed batches leave a persistent receipt in chat plus a top-bar **变更** drawer. One-click undo checks the current revision and returns `409` if you have made newer manual edits since then.
- **Silent hot-sync from external agents**: When an external agent updates data via `wb`, an idle browser tab refreshes quietly. If you have a modal or document editor open, it waits and lights up a top-bar **有新变更 · 同步** button so your typing is never interrupted.
- **Global console with project privacy fences**: Global chat sees non-private active projects, existing modules, and open tasks so you can review deals or reorganize modules across projects. Flagging a sensitive project keeps it out of global AI context and cross-project references; client names, owners, and project docs are never injected automatically.
- **Daily Learning cards & instant-save Settings**: Includes a toggleable **每日一知** card stream (4 daily topic cards with Markdown reader, 3 self-check questions, and adaptive difficulty when a Relay channel is connected). Settings auto-save on change with bottom-right toast feedback and plugin switches.

![Presale AI Workbench Daily Learning view with anonymized demo data](docs/learning.png)

---

## Core Features

| Module | What it does |
| --- | --- |
| **Today Focus** | TOP 3 priorities, due/overdue tasks, waiting items sorted by urgency, and a daily schedule timeline. |
| **Daily Learning** | 4 daily topic cards with Markdown reader, 3 self-check questions, adaptive difficulty, and bookmarks/notes; toggleable in Settings. |
| **Local Rule Alerts** | Flags overdue tasks, missed follow-ups, approaching deadlines without tasks, and stale projects locally with zero LLM calls. |
| **Projects & Stage Kanban** | Table and Kanban views with built-in ICT pre-sales templates (bidding, proposals, POC, demos, specs) plus a general workflow. |
| **Versioned Markdown Docs** | Project and subtask Markdown editor with version history, optimistic locking, and CSP-safe table alignment. |
| **End-of-Day & Reviews** | Roll unfinished tasks to tomorrow or convert them into waiting items inline; weekly and monthly reviews summarize progress and project health. |
| **Export & History Migration** | Export full JSON backups or readable Markdown folders; import spreadsheets via CSV templates with conflict preview. |
| **Custom Links & Optional Plugins** | Manage frequently used URLs directly in the UI; SiYuan two-way sync and time-windowed News Reader live under `plugins/` and stay off by default. |

> Note: The web UI and detailed onboarding guide ([docs/getting-started.md](docs/getting-started.md)) are currently in Chinese.

---

## Quick Start

| Option | Best for | Requirements |
| --- | --- | --- |
| **Windows Portable ZIP (Recommended)** | Extract and double-click on a personal PC | None (bundles official Node.js 22) |
| **Docker** | Servers, NAS, or container deployments (AMD64 / ARM64) | Docker |
| **Linux / macOS Native** | Running directly on your machine | Node.js 22.14+ |

### 1. Windows Portable ZIP

1. Download `presale-ai-workbench-v0.3.1-win-x64-portable.zip` from [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) and extract it.
2. Double-click `start.bat`. It starts at `http://127.0.0.1:8080/` (passwordless on loopback) and opens your browser.
3. On an empty database, pick **Start from scratch**, **Import history**, or **Load demo data** (fictional sanitized records). Double-click `stop.bat` to stop.

### 2. Docker (AMD64 / ARM64)

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.3.1

# View the auto-generated first-run login password
docker exec presale-wb cat /data/.wb-login
```

<details>
<summary>Docker Compose from source</summary>

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench/deploy
docker compose up -d
docker compose exec workbench cat /data/.wb-login
```

</details>

### 3. Linux / macOS Native

Download the [Linux archive](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) and run `./start.sh`, or launch from source:

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

---

## Connect & Bootstrap Your Personal Agent

1. **Generate an access token** in **设置 → 外部助手接入** and save it to a private file (for example `~/.wb-agent`). Even when loopback web access is passwordless, CLI calls still require a token.
2. **Import the Skill**:
   - **WorkBuddy**: Upload `presale-ai-workbench-skill-v0.3.1.zip` under **Experts / Skills / Connectors → Skills → Add Skill → Upload Skill**, and point it to `cli\wb.cmd`.
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**: Load `skills/presale-ai-workbench/`.
3. **Run the agent preflight sequence** (or paste the ready-to-use prompt from [docs/getting-started.md](docs/getting-started.md)):

```bash
export WB_URL="http://127.0.0.1:8080"
WB="node skills/presale-ai-workbench/scripts/wb.mjs"

$WB status  --token-file "$HOME/.wb-agent"   # verify connection, version & write mode
$WB schema  --token-file "$HOME/.wb-agent"   # inspect data contract
$WB actions --token-file "$HOME/.wb-agent"   # list shared write actions
$WB today   --token-file "$HOME/.wb-agent"   # read TOP 3, due & waiting items
$WB stale   --token-file "$HOME/.wb-agent"   # check local rule alerts
```

Tokens are only read from `WB_TOKEN` or `--token-file` (plaintext `--token` flags are rejected). By default, agents can only submit proposals via `wb propose`; direct writes require turning on the opt-in toggle in Settings.

> Note: CLI, Skill scripts, Docker, and release archives are covered by automated tests; the WorkBuddy desktop UI import dialog has not been manually tested on Windows.

---

## Security & Optional Plugins

See [docs/security.md](docs/security.md), [docs/getting-started.md](docs/getting-started.md), and [plugins/README.md](plugins/README.md):

- **A1 Auth**: Loopback (`127.0.0.1` / `localhost`) is passwordless by default; non-loopback binds or production containers require a 24+ character password.
- **B1 Write Guard**: External agents default to `propose-only`; direct writes are fail-closed unless explicitly enabled in Settings.
- **Project Privacy**: Mark sensitive projects to keep them out of global AI context and cross-project references.
- **Optional Plugins**: SiYuan two-way sync (`plugins/siyuan-sync/`) and time-windowed News Reader (`plugins/news-reader/`) are disabled by default.

## Contributing

Pull requests, optional plugins, agent drivers, workflow templates, docs, and manual client test reports are welcome on **GitHub** (the single source of truth; Gitee is a read-only mirror):

- [Contributing Guide (CONTRIBUTING.en.md)](CONTRIBUTING.en.md) · [中文贡献指南](CONTRIBUTING.md) · [Architecture Guide](docs/architecture.md)
- [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md)

## License

Licensed under [Apache-2.0](LICENSE).
