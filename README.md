# Game Server Manager

**English** | [繁體中文](./README.zh-TW.md)

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Electron-TypeScript-3178C6?style=flat-square)
![i18n](https://img.shields.io/badge/Language-EN%20%7C%20%E7%B9%81%E4%B8%AD-10b981?style=flat-square)

A **game-agnostic** universal server management platform featuring an **Electron Master Control App**, a lightweight **GSM Agent** receiver node, safe start/stop/save/hot-backup workflows, cron automation, player management, native cross-PC remote control, and a bilingual **Discord status bot**.

> **Core Architecture**: The engine is completely decoupled from game-specific logic through **Profiles (`profiles/*.json`) + Game Adapters**. Manage **Minecraft (Vanilla / Fabric / Forge / NeoForge / Paper & Modpacks)**, **Palworld**, **Terraria**, **Valheim**, **Satisfactory**, **7 Days to Die**, **Factorio**, and custom executables from one unified interface.

---

## Key Features

- **Universal Multi-Game Architecture (8 Adapters)**
  - Built-in `minecraft`, `palworld`, `terraria`, `valheim`, `satisfactory`, `7dtd`, `factorio`, and `generic` adapters.
  - Switch games or modpacks simply by adding a JSON profile — no code changes required.
- **Full-Stack Bilingual Support (`English / 繁體中文`)**
  - Instant one-click `EN / 繁中` toggle in both **Master Desktop** and **GSM Agent** (syncs System Tray menus and dialogs without restarting).
  - Native Discord Slash command localizations (`en-US` / `zh-TW`) and configurable `DISCORD_LOCALE=auto | zh-TW | en`.
  - Structured backend error translation (`AppError` + `translateBackendError`).
- **Master–Agent Native Cross-PC Control (No Browser Needed)**
  - Pair and control multiple remote Windows hosts directly from the Master Desktop **Nodes Board** with native live console, player management, mods, properties, backups, and telemetry charts.
  - Secured with **HMAC-SHA256 request signing + nonce replay protection**, **16-character pairing keys (80-bit entropy)**, **TOFU host fingerprint verification**, **Security Lock** (blocks remote path edits & file deletions), origin rejection, and rate limits.
- **Security & Data Protection**
  - **Child process env sanitization**: Strips `DISCORD_*`, `AGENT_*`, `SECRET_*`, and `GITHUB_UPDATE_TOKEN` before spawning game servers or SteamCMD.
  - **Windows DPAPI encryption**: Sensitive `.env` fields and `nodes.json` pairing keys are encrypted at rest via Electron `safeStorage`.
  - **Electron sandboxing**: `sandbox: true`, `webSecurity: true`, navigation/popup blocking, allowlisted `openFolder` IPC, and strict CSP on both apps.
  - **Fail-closed Auto-Updater**: Enforces `SHA256SUMS.txt` verification, prevents Zip Slip during extraction, and stages updates in `userData/updates`.
- **Hot Backups, Schedules & Smart Ops**
  - Zero-corruption shutdown countdowns (`say` → `save-all flush` → `stop`), Minecraft hot backups (`save-off` → archive → `save-on`), automatic default backup folders (`gsm-data/backups/<profileId>`), crash auto-restart with cooldown, idle auto-shutdown, and Discord/desktop threshold alerts.

---

## Quick Start

1. **Download Ready-to-Use Builds** from [GitHub Releases](https://github.com/QWQOUOT485/game-server-manager/releases/latest):
   - `GameServerManager-<version>-win-x64.zip` — Master Desktop App
   - `GSM-Agent-<version>-win-x64.zip` — Lightweight Receiver Node
   - `SHA256SUMS.txt` — SHA-256 verification checksums
2. **Or Build from Source**:
   ```powershell
   npm install
   npm run build
   npm test
   ```
   Copy [`.env.example`](./.env.example) to `.env`, configure a profile in `profiles/`, and run `啟動桌面管理中心.bat` (or `npm run dev:headless` for headless daemon mode).
3. **Package Both Windows Apps**:
   ```powershell
   npm run package:win
   ```

---

## Repository Structure (Monorepo)

```text
game-server-manager/
├── apps/
│   ├── desktop/                # Electron Master App (Console, Mods, Backups, Telemetry, Nodes Board)
│   ├── agent/                  # Electron Lightweight Receiver Node (Pairing, Basic Control, Security Lock)
│   └── headless/               # Headless CLI daemon (Core + Scheduler + AgentServer + Discord)
├── packages/
│   ├── core/                   # Core engine (ServerManager, ProcessRunner, BackupManager, AppUpdater, i18n)
│   ├── adapters/               # Game adapters (minecraft / palworld / steam / generic / lan discovery)
│   ├── agent-protocol/         # Master-Agent HMAC-SHA256 HTTP + SSE protocol
│   └── discord-bot/            # Bilingual Discord bot (Rate-limit rename queue + Slash commands)
├── profiles/                   # Example server profile templates (*.example.json)
├── scripts/                    # Packaging & automated GitHub Release scripts
├── tests/                      # Vitest unit & integration test suites
└── docs/                       # Bilingual architecture & roadmap docs (EN / zh-TW)
```

---

## Documentation

- Architecture: [English](./docs/ARCHITECTURE.md) | [繁體中文](./docs/ARCHITECTURE.zh-TW.md)
- Master–Agent Protocol: [English](./docs/MASTER_AGENT_ARCHITECTURE.md) | [繁體中文](./docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md)
- Android Remote App Architecture (Planned): [English](./docs/ANDROID_APP_ARCHITECTURE.md) | [繁體中文](./docs/ANDROID_APP_ARCHITECTURE.zh-TW.md)
- Roadmap: [English](./docs/ROADMAP.md) | [繁體中文](./docs/ROADMAP.zh-TW.md)

---

## Privacy & Data Security

Game Server Manager is a **self-hosted tool**. The maintainer runs no cloud backend, account system, or relay server.

- **No telemetry or analytics**: The apps do not collect usage data and never send your server info, console logs, commands, players, or credentials to the maintainer.
- **Direct connections only**: Master ↔ Agent (and the planned Android app) connect directly between **your own devices** over your LAN or your own router. No traffic passes through any third-party server operated by this project.
- **Secrets stay on your machine**: Pairing keys, node fingerprints, and (planned) TLS certificates are generated locally. On Windows, sensitive `.env` values (`DISCORD_TOKEN`, `AGENT_PAIRING_KEY`, RCON/REST passwords) are encrypted with DPAPI.
- **The only outbound connections** are:
  - `api.github.com` / `github.com` — checking for and downloading app updates from this repository's GitHub Releases (verified against `SHA256SUMS.txt`; can be disabled with `AUTO_CHECK_UPDATES=false`).
  - `discord.com` — only if **you** enable the Discord bot with your own bot token.
  - Your own game servers (status probes, RCON, Palworld REST API) and SteamCMD, when you configure them.
- **Fully auditable**: The entire source code is public in this repository. You can review it or build it yourself instead of using the prebuilt releases.

> **Your responsibility**: Keep your pairing key private, and never expose plaintext HTTP port `3456` directly to the internet.

---

## AI Collaboration Disclosure

This project is developed and maintained in collaboration with AI:
- **Workflow**: Requirements, architecture direction, real-world testing, bug reporting, and final review are directed by the human maintainer; AI assists with code generation, refactoring, security auditing, test coverage, and documentation.
- **Note**: Always review your local configuration (`profiles/*.json`) and secrets (`.env`) before production deployment and keep regular backups of your game worlds.
