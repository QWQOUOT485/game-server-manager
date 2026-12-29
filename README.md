# Game Server Manager

**English** | [繁體中文](./README.zh-TW.md)

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Mobile%20PWA-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Stack-Rust%20%C2%B7%20Tauri%20v2%20%C2%B7%20WebView2-dea584?style=flat-square)
![i18n](https://img.shields.io/badge/Language-EN%20%7C%20%E7%B9%81%E4%B8%AD-10b981?style=flat-square)

A **game-agnostic**, self-hosted universal game server management suite consisting of **3 companion apps**:

1. **`GSM Desktop` (Master Control Center)** — Full-featured Windows control center & Master Hub for local + remote servers and Discord integration.
2. **`GSM Agent` (Receiver Node)** — Lightweight Windows node app for secondary PCs hosting game servers.
3. **`GSM Mobile Web UI` (Built-in HTML/PWA)** — Zero-install responsive mobile web interface served directly by `GSM Master` / `GSM Agent` on port `3456` (replaces the standalone Android APK).

```mermaid
flowchart LR
  Mobile["Mobile Browser / PWA (iOS & Android)"] -->|"HTTP(S) + HMAC-SHA256"| Master["GSM Master (Rust + Tauri v2, ~13.2 MB)"]
  Master -->|"LAN HTTP(S) + HMAC-SHA256"| Agent["GSM Agent (Rust + Tauri v2, ~12.5 MB)"]
  Master -->|"Local Processes / RCON"| LocalGames["Main PC Game Servers"]
  Agent -->|"Local Processes / RCON"| RemoteGames["Remote PC Game Servers"]
```

> **Core Architecture**: Engine logic is completely decoupled from specific games via **Profiles (`profiles/*.json`) + 8 Game Adapters** (`minecraft`, `palworld`, `terraria`, `valheim`, `satisfactory`, `7dtd`, `factorio`, `generic`), managing Vanilla / Fabric / Forge / NeoForge / Paper / Modpacks and SteamCMD servers from one unified interface.

---

## The 3 Apps at a Glance

| App | Download Asset | Best For | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **GSM Desktop** (Master) | `GameServerManager-<ver>-win-x64.zip` (~13.2 MB exe) | Your **Main PC** | Full local + remote server management, Master Hub proxy (`?scope=hub`), Console, Players, Mods, `server.properties`, Hot Backups, Telemetry, Schedules, Smart Ops, Discord Bot, Built-in HTTPS, Embedded Mobile PWA |
| **GSM Agent** (Receiver) | `GSM-Agent-<ver>-win-x64.zip` (~12.5 MB exe) | **Secondary PCs** hosting servers | Minimalist UI, 16-char pairing key, Security Lock, local server path picker, Start/Save/Restart/Stop, optional HTTPS, Debug Logs, Embedded Mobile PWA |
| **GSM Headless** (CLI) | `GSM-Headless-<ver>-win-x64.zip` (~9.6 MB exe) | **Servers / CLI** | Lightweight headless daemon with zero GUI overhead, DPAPI, Scheduler, Smart Ops, Agent/Mobile API |
| **GSM Mobile Web UI** (PWA) | Built into Master & Agent (`http(s)://<IP>:3456/`) | **Any Phone / Browser** | Zero-install iOS & Android PWA, works over HTTP LAN & HTTPS WAN with pure-JS HMAC-SHA256, Start/Save/Restart/Stop, Live SSE Console, Quick Commands |

---

## 1. GSM Desktop (Master Control Center)

### Key Features
- **Full Server Lifecycle & Console**: Unified 4-state machine (`offline` / `starting` / `online` / `closing`), live console with keyword filtering, and customizable quick-command macros.
- **Master–Agent Nodes Board & Hub Proxy**: Pair any number of `GSM Agent` PCs on your LAN and control them natively without a browser. Acts as a **Master Hub** for `GSM Mobile` so your phone only needs to connect to your Main PC.
- **Players, Mods & Config Center**: Live Minecraft player lists (Online / Whitelist / OP / Ban), `server.properties` visual editor, `.jar` mod toggle/delete, and cross-PC server log pull (last 3 server logs) + rotating app debug logs (keeps last 5 sessions with one-click cleanup).
- **Safe Hot Backups, Schedules & Smart Ops**: Minecraft hot backups (`save-off` → `save-all flush` → `.zip` → `save-on`), cron auto-backups/restarts/broadcasts, crash auto-restart with cooldown, idle auto-shutdown, and SteamCMD updates.
- **Bilingual Discord Bot**: Slash commands (`/status`, `/players`, `/stats`, `/start`, admin `/save` & `/shutdown`), 4-state channel name sync with rate-limit queue, and crash/alert cards.
- **Built-in HTTPS & Auto-Updater**: Opt-in self-signed ECDSA P-256 HTTPS (`AGENT_TLS_ENABLED`) with `TLS SHA-256` fingerprint display/copy, and fail-closed `SHA256SUMS.txt` auto-updater with rollback protection.

### Usage
1. Download and extract `GameServerManager-<ver>-win-x64.zip` from [GitHub Releases](https://github.com/QWQOUOT485/game-server-manager/releases/latest) and run `Game Server Manager.exe`.
2. Click **`+ New`** to configure a local server (or copy a template from `profiles/`).
3. *(Optional)* Open **Nodes Board** to pair secondary PCs running `GSM Agent`.
4. *(Optional)* Open **Global Settings** to configure your Discord Bot Token or enable **Built-in HTTPS** for mobile WAN access.
5. Click **Check Updates** in the bottom-left corner whenever a new release is available.

---

## 2. GSM Agent (Lightweight Receiver Node)

### Key Features
- **Low-Footprint Node**: Designed for secondary/dedicated Windows PCs that only need to host game servers and accept commands from Master.
- **16-Char Pairing Key & Security Lock**: Generates a case-insensitive 16-character pairing key (`XXXX-XXXX-XXXX-XXXX`) and node fingerprint (`TOFU`). Enabling **Security Lock** prevents remote Masters from creating profiles, modifying launch paths/executables, or deleting server files.
- **Basic Controls & Independent Updater**: Add/edit local server paths, Start/Save/Restart/Stop servers, manage debug logs, run minimized in the Windows System Tray, and self-update independently (uses its own Mutex and `gsm-last-update-agent.log` so Master and Agent can update simultaneously on the same machine).

### Usage
1. Extract `GSM-Agent-<ver>-win-x64.zip` on your secondary PC and launch `GSM Agent.exe`.
2. Click **`+ Add Server Path`** to point to your game server folder, executable, and launch arguments.
3. Copy the **Pairing Key** and **LAN IP** shown at the top of GSM Agent, and enter them in your Main PC's **Nodes Board**.
4. *(Recommended)* Enable **Security Lock** after your server paths are set.

---

## 3. GSM Mobile Web UI (Built-in HTML/PWA)

No APK or app store install required! Open `http://<PC-IP>:3456/` (or `https://<PC-IP-or-DDNS>:3456/` when TLS is enabled) on any phone or tablet browser:

- **Master Hub Support**: Opening the Master PC's URL shows and controls both local and every paired Agent PC's servers.
- **Full HMAC-SHA256 Auth in Browser**: Pure-JS SHA-256 & HMAC-SHA256 signing works on both plain HTTP LAN and HTTPS WAN (never sends plaintext Bearer tokens).
- **Installable PWA**: Use **Add to Home Screen** on iOS Safari or Android Chrome for an app-like experience.
- **Controls & Console**: Start / Save / Restart / Stop (with confirm modal), live SSE console with keyword filter, and Quick Commands with `{placeholder}` auto-fill.

---

## Important Reminders & Pitfalls

- **Never expose plaintext HTTP Port `3456` to the internet**: Always turn on **Built-in HTTPS** on Master before forwarding Port `3456` on your router.
- **Enabling HTTPS affects both LAN and WAN on Port `3456`**: Once HTTPS is enabled on Master, remember to use `https://` for your mobile **LAN URL** too (e.g. `https://192.168.0.199:3456`).
- **Testing WAN URL on Home Wi-Fi (NAT Loopback)**: Many home routers block connections to your own public IP from inside the same Wi-Fi. Switch your phone to **4G/5G** when testing your WAN URL, and fill both LAN + WAN URLs so switching networks is automatic.
- **CGNAT / No Public IPv4**: If your ISP uses CGNAT (router WAN IP differs from your public IP), router port forwarding will not work — use **Cloudflare Tunnel** or **Tailscale / WireGuard VPN** instead.
- **Keep Secondary Agent PCs Private**: With Master Hub mode, only your **Main PC** needs to be reachable from your phone. Keep Agent PCs LAN-only behind Master with **Security Lock** turned on.
- **Never Commit Secrets**: `.env`, `gsm-data/`, `/data/`, and private `profiles/*.json` contain keys and tokens and are excluded by `.gitignore`.

---

## Build from Source

### Rust + Tauri v2 (Recommended — ~13 MB binaries, zero Electron)
```powershell
cd rust
cargo test --workspace
cargo build --release --workspace
cd ..
node scripts/package-rust.mjs --skip-build   # outputs to release-rust/
```

### Frontend / Legacy TypeScript Checks
```powershell
npm install
npm test
```

---

## Repository Structure

```text
game-server-manager/
├── rust/
│   ├── crates/
│   │   ├── gsm-core/           # Core engine (ServerManager, ProcessRunner, BackupManager, Scheduler, SmartOps, DPAPI, AppUpdater)
│   │   ├── gsm-adapters/       # Game adapters (minecraft / palworld / steam / generic / LAN discovery)
│   │   ├── gsm-protocol/       # Master-Agent HMAC-SHA256 HTTP/HTTPS + SSE + Hub Proxy + embedded Mobile HTML PWA (src/web/)
│   │   └── gsm-discord/        # Bilingual Discord bot (serenity rustls, rate-limit queue, Slash commands, standby)
│   └── apps/
│       ├── gsm-master/         # Tauri v2 Master Control Center (~13 MB exe)
│       ├── gsm-agent/          # Tauri v2 Lightweight Receiver Node (~12.5 MB exe)
│       └── gsm-headless/       # Standalone Headless CLI daemon (~9.6 MB exe)
├── apps/
│   ├── desktop/src/renderer/   # Shared Master HTML/CSS/JS UI + tauri-bridge.js
│   └── agent/src/renderer/     # Shared Agent HTML/CSS/JS UI + tauri-bridge.js
├── profiles/                   # Example server profile templates (*.example.json)
├── scripts/                    # Rust packaging (package-rust.mjs) & release automation (release.mjs)
├── tests/                      # Zero-dependency frontend i18n & zero-CJK guard (node:test)
└── docs/                       # Bilingual architecture & roadmap docs (EN / zh-TW)
```

## Documentation

- Architecture: [English](./docs/ARCHITECTURE.md) | [繁體中文](./docs/ARCHITECTURE.zh-TW.md)
- Master–Agent Protocol: [English](./docs/MASTER_AGENT_ARCHITECTURE.md) | [繁體中文](./docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md)
- Roadmap: [English](./docs/ROADMAP.md) | [繁體中文](./docs/ROADMAP.zh-TW.md)

---

## Privacy & Data Security

Game Server Manager is a **self-hosted tool**. The maintainer runs no cloud backend, account system, or relay server.

- **No telemetry or analytics**: None of the apps collect usage data or send your server info, console logs, commands, players, or credentials to the maintainer.
- **Direct connections only**: Master ↔ Agent and Mobile Browser/PWA ↔ Master connect directly between **your own devices** over your LAN or your own router.
- **Secrets stay on your devices**: Pairing keys, node fingerprints, and self-signed TLS certificates are generated locally. On Windows, sensitive `.env` values are encrypted with native Windows DPAPI (`enc:win-dpapi:`). On the Mobile PWA, credentials are stored only in your browser's `localStorage` / `sessionStorage` and requests are signed with HMAC-SHA256.
- **Only outbound connections**:
  - `api.github.com` / `github.com` — checking for and downloading updates from this repository's GitHub Releases (enforces `SHA256SUMS.txt` verification).
  - `discord.com` — only if you enable the Discord bot with your own token.
  - Your own configured game servers and SteamCMD.

---

## AI Collaboration Disclosure

This project is developed and maintained in collaboration with AI:
- **Workflow**: Requirements, architecture direction, real-world testing, bug reporting, and final review are directed by the human maintainer; AI assists with code generation, refactoring, security auditing, test coverage, and documentation.
- **Note**: Always review your local configuration (`profiles/*.json`) and secrets (`.env`) before production deployment and keep regular backups of your game worlds.
