# Presale AI Workbench

English | [简体中文](README.md)

A local-first, zero-dependency AI workbench for **ICT pre-sales engineers, solutions consultants, and multi-project professionals**, built on **Node.js 22 native HTTP + SQLite**. Designed to pair with personal AI agents (**WorkBuddy, OpenClaw, Hermes, Claude Code, Codex**) via an open **`Skill + CLI`** workflow.

> **Design Principle**: The workbench stores **no LLM API keys**. Personal agents interact through a zero-dependency JSON CLI (`wb`) and standard `SKILL.md`, with all writes defaulting to a **human-approved suggestion inbox** (optional direct-write toggle in Settings).

[Releases](https://github.com/zhuyiyu/presale-AI-workbench/releases/latest)

![Today with demo data](docs/today.png)

## Highlights

- **Clean Industrial UI (V2.3)**: High-contrast Swiss-modern grid, semantic status accents, responsive desktop & mobile layouts.
- **Today Focus & Zero-Token Risk Sentinel**: TOP 3 priorities, timeline schedule, urgency-sorted waiting/follow-up list, and rule-based alerts for overdue tasks, stale projects, and approaching deadlines.
- **Multi-Project & Dual Templates**: Built-in ICT pre-sales templates (bidding, proposals, POC, demos) plus a general project workflow, versioned Markdown docs with optimistic locking, and per-project AI privacy boundaries.
- **End-of-Day Rollover & Data Portability**: One-click rollover of unfinished tasks to tomorrow or waiting list; full **Markdown + JSON export**, CSV template download, and preview-before-merge import.
- **Skill + CLI First (No MCP Overhead)**: Ships `cli/wb.mjs` and `skills/presale-ai-workbench/` following the open `agentskills.io` standard.
- **Modular Optional Plugins**: Customizable web app navigation; SiYuan two-way sync and News Reader live in `plugins/` and are disabled by default.

## Quick Start

### Windows Portable ZIP (No Node.js or Docker Required)
1. Download `presale-ai-workbench-vX.Y.Z-win-x64-portable.zip` from GitHub Releases and extract it.
2. Double-click `start.bat` — starts locally on `http://127.0.0.1:8080/` (passwordless on loopback) and opens your browser.
3. Choose **Start from scratch**, **Import history**, or **Load demo data** on the welcome card.

### Docker Compose
```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench/deploy
docker compose up -d
docker compose exec workbench cat /data/.wb-login
```

### Linux / macOS Native (Node.js 22.14+)
```bash
git clone https://github.com/zhuyiyu/presale-AI-workbench.git
cd presale-AI-workbench
./deploy/start.sh
```

## Connect Your Personal Agent

Generate an agent token in Settings → 外部助手接入. Use `WB_TOKEN` or `--token-file` even for local CLI access. The UI is Chinese. Windows without Node can run `cli\wb.cmd` from the extracted portable folder. Agent clients require permission to run local commands. WorkBuddy desktop integration has not been verified on a real client.

- **WorkBuddy**: Upload `presale-ai-workbench-skill-vX.Y.Z.zip` under **Skills → Add Skill → Upload** (see [docs/workbuddy-quickstart.md](docs/workbuddy-quickstart.md)).
- **Claude Code / Codex / OpenCode / Hermes / OpenClaw**: Install `skills/presale-ai-workbench/`.
- **Optional Right-Panel Chat Relay**: Implement the 3-endpoint [Relay Protocol v1](channels/PROTOCOL.md) or adapt `channels/agent-bridge-example/bridge.mjs`.

## Security

- **A1 Auth**: Passwordless only when bound to `127.0.0.1`; non-loopback / production mode requires a >=24-char password (`WB_PASSWORD_FILE` or `WB_PASSWORD`).
- **B1 Write Guard**: Agent writes default to suggestion inbox proposals; trusted direct-write requires explicit opt-in and a hashed `agent_token`.

## License

Licensed under the [Apache License 2.0](LICENSE).