<div align="center">

<h1>Presale AI Workbench</h1>

<p>A local-first project workbench for ICT pre-sales engineers, solutions consultants, and multi-project teams.<br/>Built on Node.js 22 native HTTP + SQLite with zero npm runtime dependencies, powered by Skill + CLI.</p>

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
  <a href="#quick-start">Quick Start</a> ·
  <a href="#connect-your-personal-agent-skill--cli">Connect Agent</a> ·
  <a href="docs/migration.md">Migration</a>
</p>

<br/>

<img src="docs/today.png" alt="Presale AI Workbench Today View" width="960">

</div>

---

## Why This Workbench

Managing multiple pre-sales deals in parallel usually breaks down in three places: a proposal is due Friday while vendor pricing needs a follow-up on Wednesday, project context gets scattered across chats and spreadsheets, and updates fall behind when you get busy.

- **Separate delivery deadlines from follow-up dates** so waiting items surface on time in Today Focus.
- **No LLM API keys stored in the workbench** — pair it with your existing personal agent (WorkBuddy, OpenClaw, Hermes, Claude Code, Codex) via `Skill + CLI`.
- **Human-approved writes by default** — agent updates land in a suggestion inbox for review before touching your projects.

---

## Key Features

| Module | Description |
| --- | --- |
| **Today Focus** | TOP 3 priorities, due/overdue tasks, urgency-sorted waiting/follow-up list, and a daily schedule timeline. |
| **Rule-Based Alerts** | Local checks for overdue tasks, missed follow-ups, approaching deadlines without tasks, and stale projects (no LLM calls). |
| **Projects & Stage Kanban** | Table and Kanban views with built-in ICT pre-sales templates (bidding, proposals, POC, demos) plus a general project workflow. |
| **Versioned Markdown Docs** | Project and subtask Markdown editor with version history, optimistic locking, and CSP-safe table alignment. |
| **Context Awareness & Point-and-Do** | Send any task, note, review draft, or highlighted text (`Ctrl/⌘+I`) straight to AI; jump back from replies via `↗ Locate` with highlight pulse. |
| **Global Console & Safe Undo** | Global chat sees non-private active projects, modules, and open tasks; supports updating task modules/titles with field-level diff receipts and exact one-click undo. |
| **Silent Hot-Sync & Reviews** | Background version polling syncs external CLI changes without interrupting active modals/edits; one-click rollover to tomorrow or waiting list. |
| **Export & Migration** | Full JSON and readable Markdown folder export, CSV templates, and preview-before-merge import. |
| **Unified Actions & Skill + CLI** | Shared action registry (`wb actions` / `wb action`) and standard `SKILL.md` — no MCP server required. |
| **Custom Links & Optional Plugins** | Editable web app navigation; SiYuan sync and News Reader live in `plugins/` and are disabled by default. |

> Note: The web UI is currently in Chinese.

---

## Quick Start

### Windows Portable ZIP (Recommended — No Node.js or Docker Needed)

1. Download `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` from [Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest) and extract it.
2. Double-click `start.bat` to launch on `http://127.0.0.1:8080/` (passwordless on loopback) and open your browser.
3. On an empty database, pick **Start from scratch**, **Import history**, or **Load demo data**.

### Docker (AMD64 / ARM64)

```bash
docker run -d --name presale-wb -p 127.0.0.1:8080:8080 \
  -v presale-data:/data -v presale-backups:/snapshots \
  ghcr.io/zhuyiyu/presale-ai-workbench:v0.2.0

# Retrieve the first-run login password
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

### Linux / macOS Native (Node.js 22.14+)

```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

---

## Connect Your Personal Agent (Skill + CLI)

1. Generate an agent token in **Settings → 外部助手接入** and pass it via `WB_TOKEN` or `--token-file` (required even when local web access is passwordless).
2. **WorkBuddy**: Upload `presale-ai-workbench-skill-vX.Y.Z.zip` under **Skills → Add Skill → Upload**, and point the agent to `cli\wb.cmd` inside your extracted portable folder (see [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)).
3. **Claude Code / Codex / OpenCode / Hermes / OpenClaw**: Install `skills/presale-ai-workbench/`.

> CLI and Skill scripts are tested end-to-end; WorkBuddy desktop client UI import has not yet been verified on a live client. For optional right-panel chat, see [channels/PROTOCOL.md](channels/PROTOCOL.md).

| Command | Action |
| --- | --- |
| `wb status` | Check workbench health, counts, write mode, and alert summary |
| `wb actions` | List all registered unified write actions |
| `wb action <name> --file <json> [--dry-run]` | Execute a shared action (requires trusted direct-write toggle) |
| `wb today` | Fetch TOP 3, due tasks, waiting items, and today's schedule |
| `wb stale` | List overdue tasks, missed follow-ups, and stale projects |
| `wb propose --file <json> [--dry-run]` | Submit changes to the human-approval suggestion inbox |
| `wb export --format markdown --out <dir>` | Export all projects, tasks, and docs as Markdown (or JSON) |
| `wb import --file <path> --dry-run` | Preview JSON / CSV history import before merging |

---

## Security & License

- **Auth**: Passwordless only on `127.0.0.1`; non-loopback or production deployments enforce a 24+ char password ([docs/security.md](docs/security.md)).
- **Write Guard**: Agent writes default to suggestion inbox proposals; direct write requires explicit opt-in and a hashed `agent_token`.
- **License**: Licensed under [Apache-2.0](LICENSE).
