<div align="center">

<h1>Presale AI Workbench</h1>

<p>A local-first workbench for ICT pre-sales engineers, solutions consultants, and anyone juggling multiple projects.<br/>Built on Node.js 22 native HTTP + SQLite with zero npm runtime dependencies, paired with your personal AI agent via Skill + CLI.</p>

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
  <a href="https://github.com/zhuyiyu/presale-AI-workbench/releases/latest">Releases</a> ·
  <a href="#ai-and-agent-highlights">AI Highlights</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#connect-your-personal-agent">Connect Agent</a> ·
  <a href="docs/migration.md">Migration</a>
</p>

<br/>

<img src="docs/today.png" alt="Presale AI Workbench Today View" width="960">

</div>

---

## Why This Workbench

Running several pre-sales deals at once usually breaks in the same three places: a proposal is due Friday, yet vendor pricing needs a follow-up on Wednesday; updates sit scattered across chat logs and spreadsheets; when things get busy, tracking falls behind and weekly reports become guesswork.

This workbench keeps all data in a local SQLite database and sticks to three practical rules:

- **Separate delivery dates from follow-up dates** so waiting items surface in Today Focus before it is too late to chase them.
- **Keep LLM API keys out of the workbench** — connect the personal agent you already use (WorkBuddy, OpenClaw, Hermes, Claude Code, Codex) through `Skill + CLI`, with an optional Relay channel for the built-in right-side chat panel.
- **Review before writes land** — agent suggestions go to a confirmation inbox with field-level diffs and one-click undo.

---

## AI and Agent Highlights

Synced from personal baseline **V2.5.4**, built around working alongside an AI agent without giving up control:

- **Point-and-do context (`Ctrl/⌘ + I`)**: Click **问 AI** on any task or note, send an unsaved weekly review draft with **交给 AI**, or highlight text anywhere on the page and press `Ctrl/⌘ + I`. Replies and suggestion cards include a verified `↗ 定位` link that jumps straight back to the item and highlights it.
- **Smart chat suggestions with auto-repair**: Explicit progress updates, waiting blockers, or task changes trigger structured confirmation cards with strict boolean/date validation, deduplication, one-shot auto-repair if cards are missed, and a draft-safe retry button — while general Q&A stays text-only.
- **Global console with project privacy fences**: Global chat sees active projects, existing modules, and open tasks so you can review progress across deals or reorganize task modules and titles. Mark a sensitive client project as private to keep it completely out of global AI context and cross-project references; client names, owners, and project docs are never injected automatically.
- **Field-level diff, receipts, and safe undo**: Every suggestion shows `old → new` values before you confirm, and you can edit fields inline. Confirmed batches leave a persistent receipt in chat plus a top-bar **变更** drawer with one-click undo. If you have made newer edits since then, undo returns a `409` conflict instead of overwriting your work.
- **Daily Learning cards (每日一知)**: A dedicated card-stream learning tab generating 4 daily topic cards via the Relay channel (Markdown reader, 3 self-check questions, adaptive difficulty, bookmarks, highlights, and draft export), toggleable in Settings.
- **Silent hot-sync from external agents**: When WorkBuddy or `wb` CLI updates data in the background, the page syncs automatically while idle. If a modal or editor is open, it waits and shows a top-bar **有新变更 · 同步** button so your typing is never interrupted.
- **Shared actions, single Relay channel & instant-save Settings**: End-of-day rollover, AI suggestion confirmation, and `wb action` share the same 6 persisted actions — no MCP server needed. The optional [Relay channel](channels/PROTOCOL.md) converges all capabilities through one bridge with pluggable agent drivers (`drivers.py`), Settings auto-saves on change with plugin toggles, and the optional News Reader uses time-windowed batch overviews to control LLM usage.

---

## Core Features

| Module | What it does |
| --- | --- |
| **Today Focus** | TOP 3 priorities, due/overdue tasks, waiting items sorted by urgency, and a daily schedule timeline. |
| **Daily Learning** | 4 daily topic cards with Markdown reader, 3 self-check questions, adaptive difficulty, and bookmarks/notes; toggleable in Settings. |
| **Local Rule Alerts** | Flags overdue tasks, missed follow-ups, approaching deadlines without tasks, and stale projects locally with zero LLM calls. |
| **Projects & Stage Kanban** | Table and Kanban views with built-in ICT pre-sales templates (bidding, proposals, POC, demos, specs) plus a general project workflow. |
| **Versioned Markdown Docs** | Project and subtask Markdown editor with version history, optimistic locking, and CSP-safe table alignment. |
| **End-of-Day & Reviews** | Roll unfinished tasks to tomorrow or convert them into waiting items inline; weekly and monthly reviews summarize completed work and project health. |
| **Export & History Migration** | Export full JSON backups or readable Markdown folders; import existing spreadsheets via CSV templates with conflict preview. |
| **Custom Links & Optional Plugins** | Manage frequently used URLs directly in the UI; SiYuan sync and News Reader live under `plugins/` and stay off by default. |

> Note: The web UI is currently in Chinese.

---

## Quick Start

| Option | Best for | Requirements |
| --- | --- | --- |
| **Windows Portable ZIP (Recommended)** | Extract and double-click on a personal PC | None (bundles official Node.js 22) |
| **Docker** | Servers, NAS, or containerized setups (AMD64 / ARM64) | Docker |
| **Linux / macOS Native** | Running directly on your machine | Node.js 22.14+ |

### 1. Windows Portable ZIP

1. Download `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` from [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) and extract it.
2. Double-click `start.bat` — starts at `http://127.0.0.1:8080/` (passwordless on loopback) and opens your browser.
3. On an empty database, choose **Start from scratch**, **Import history**, or **Load demo data**. Double-click `stop.bat` to stop.

### 2. Docker (AMD64 / ARM64)

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.2.0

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

## Connect Your Personal Agent

Any agent that can run local commands can connect via `cli/wb.mjs` and [skills/presale-ai-workbench/](skills/presale-ai-workbench/) (full guide in [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)):

1. **Generate a token**: Open **Settings → 外部助手接入**, create an `agent_token`, and store it in a local file (`WB_TOKEN` or `--token-file`; required even when loopback web access is passwordless).
2. **Install the Skill**:
   - **WorkBuddy**: Upload `presale-ai-workbench-skill-vX.Y.Z.zip` under **Skills → Add Skill → Upload**, and point the agent to `cli\wb.cmd` inside your extracted portable directory.
   - **Claude Code / Codex / OpenCode / Hermes / OpenClaw**: Install `skills/presale-ai-workbench/`.
3. **Verify**: Ask your agent for today's follow-ups, then send it meeting notes to draft proposals into the suggestion inbox.

> CLI and Skill scripts are verified end-to-end; WorkBuddy desktop client UI import has not yet been tested on a live desktop client. For optional right-panel chat, see [channels/PROTOCOL.md](channels/PROTOCOL.md).

### Common `wb` CLI Commands

Outputs structured JSON by default (pass `--human` for readable text). Passing `--token` as a raw CLI flag is rejected.

| Command | Action |
| --- | --- |
| `wb status` | Check workbench health, counts, write mode, and alert summary |
| `wb actions` | List all registered shared write actions |
| `wb action <name> --file <json> [--dry-run]` | Run a shared action (requires trusted direct-write toggle) |
| `wb today` | Fetch TOP 3, due tasks, waiting items, and today's schedule |
| `wb stale` | List overdue tasks, missed follow-ups, and stale projects |
| `wb propose --file <json> [--dry-run]` | Submit changes to the human-approval suggestion inbox |
| `wb export --format markdown --out <dir>` | Export all projects, tasks, and docs as Markdown (or JSON) |
| `wb import --file <path> --dry-run` | Preview JSON / CSV history import before merging |

---

## Security & Optional Plugins

See [docs/security.md](docs/security.md) and [plugins/README.md](plugins/README.md) for details:

- **Tiered auth**: Passwordless only on `127.0.0.1`; non-loopback or production mode enforces a 24+ character password.
- **Safe writes by default**: External agents can only submit suggestion cards unless you explicitly turn on trusted direct-write in Settings.
- **Optional plugins stay off**: SiYuan two-way sync (`plugins/siyuan-sync/`) and News Reader (`plugins/news-reader/`) are disabled until configured.

## Repository Layout

<details>
<summary>Expand directory tree</summary>

```text
presale-AI-workbench/
├── app/                            # Core server (Node.js 22 native HTTP + node:sqlite)
├── cli/                            # Zero-dependency CLI (wb.mjs / wb / wb.cmd)
├── skills/presale-ai-workbench/    # Standard Agent Skill (SKILL.md + references/ + scripts/)
├── channels/                       # Optional right-panel Relay protocol & bridge example
├── plugins/                        # Optional plugins (SiYuan sync / News Reader, off by default)
├── deploy/                         # Dockerfile / docker-compose.yml / launchers & packager
└── docs/                           # Quickstart, migration guide, security notes & screenshots
```

</details>

## License

Licensed under [Apache-2.0](LICENSE).
