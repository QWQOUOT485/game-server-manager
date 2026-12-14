# Game Server Manager

**English** | [繁體中文](./README.zh-TW.md)

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Android%208.0%2B-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Stack-Electron%20%C2%B7%20TypeScript%20%C2%B7%20Kotlin%20Compose-3178C6?style=flat-square)
![i18n](https://img.shields.io/badge/Language-EN%20%7C%20%E7%B9%81%E4%B8%AD-10b981?style=flat-square)

A **game-agnostic**, self-hosted universal game server management suite consisting of **3 companion apps**:

1. **`GSM Desktop` (Master Control Center)** — Full-featured Windows control center & Master Hub for local + remote servers and Discord integration.
2. **`GSM Agent` (Receiver Node)** — Lightweight Windows node app for secondary PCs hosting game servers.
3. **`GSM Mobile` (Native Android App)** — Kotlin + Jetpack Compose companion app for one-tap server power control and live console commands from anywhere.

```mermaid
flowchart LR
  Mobile["GSM Mobile (Android)"] -->|"HTTPS (Self-Signed TLS + TOFU Pinning) + HMAC-SHA256"| Master["GSM Desktop (Main PC Hub)"]
  Master -->|"LAN HTTP + HMAC-SHA256"| Agent["GSM Agent (Other PCs)"]
  Master -->|"Local Processes / RCON"| LocalGames["Main PC Game Servers"]
  Agent -->|"Local Processes / RCON"| RemoteGames["Remote PC Game Servers"]
```

> **Core Architecture**: Engine logic is completely decoupled from specific games via **Profiles (`profiles/*.json`) + 8 Game Adapters** (`minecraft`, `palworld`, `terraria`, `valheim`, `satisfactory`, `7dtd`, `factorio`, `generic`), managing Vanilla / Fabric / Forge / NeoForge / Paper / Modpacks and SteamCMD servers from one unified interface.

---

## The 3 Apps at a Glance

| App | Download Asset | Best For | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **GSM Desktop** (Master) | `GameServerManager-<ver>-win-x64.zip` | Your **Main PC** | Full local + remote server management, Master Hub proxy (`?scope=hub`), Console, Players, Mods, `server.properties`, Hot Backups, Telemetry, Schedules, Smart Ops, Discord Bot, Built-in HTTPS, Auto-Updater |
| **GSM Agent** (Receiver) | `GSM-Agent-<ver>-win-x64.zip` | **Secondary PCs** hosting servers | Minimalist UI, 16-char pairing key, Security Lock, local server path picker, Start/Save/Restart/Stop, optional HTTPS, Debug Logs, Auto-Updater |
| **GSM Mobile** (Android) | `GSM-Mobile-<ver>.apk` | **Your Phone** (Android 8.0+) | Pair **Master Hub** to control ALL PCs in one list, LAN + WAN auto-fallback, TOFU cert pinning, Keystore-encrypted keys, Start/Safe Stop/Restart/Save, Live SSE Console & Commands, In-App OTA Updater |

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

## 3. GSM Mobile (Native Android App)

### Key Features
- **Master Hub Support (One Node Controls All PCs)**: Pair just your **Main PC (Master)** to view and control servers on both your Main PC and every paired Agent PC, grouped cleanly by host.
- **Zero-VPN Direct WAN + LAN Dual-Address Fallback**: Configure both a LAN URL and a WAN HTTPS URL; the app automatically tries LAN Wi-Fi first and falls back to WAN when you are outside on 4G/5G.
- **Forgiving Input & Persistent Hints**: Format hints (`http://IP:3456`, `https://host:3456`, `XXXX-XXXX-XXXX-XXXX`) stay visible while typing, pairing keys are case-insensitive, and bare IPs/hostnames auto-complete with a live connection preview.
- **Zero-Trust Mobile Security**:
  - **HMAC-SHA256-only authentication** (never sends plaintext Bearer tokens).
  - **Strict TOFU TLS SHA-256 Pinning** for self-signed PC certs (plus node fingerprint verification).
  - **Android Keystore AES-256-GCM** encrypted storage for pairing keys.
  - **LAN-only HTTP guard**: Public WAN addresses strictly require HTTPS.
- **Power Controls & Foreground Live Console**: 4-state cards with **Start**, **Save World**, **Restart** (confirm dialog), **Safe Stop** (confirm dialog), plus a live SSE console (`limit=200` history + real-time stream, keyword search, command history, quick-command chips).
- **In-App Self-Updater**: Automatically checks GitHub Releases on launch (or manually via the update icon), verifies `SHA256SUMS.txt` before installing, and launches the Android package installer.

### Usage
- **Home LAN Wi-Fi**:
  1. Install `GSM-Mobile-<ver>.apk` on Android 8.0+.
  2. Open **Nodes** → **`+`** → enter your Main PC's LAN IP (e.g. `192.168.0.199` or `https://192.168.0.199:3456` if HTTPS is enabled) and Main PC's Pairing Key.
  3. Tap **Test & Pair**, confirm the fingerprint matches your PC, and tap **Trust & Save**.
- **Zero-VPN Direct WAN (4G/5G outside home)**:
  1. On **Main PC (Master)** → **Global Settings** → enable **Built-in HTTPS** and save (note the `TLS SHA-256` fingerprint). *Secondary Agent PCs do NOT need HTTPS or port forwarding.*
  2. On your **home router** → assign a static LAN IP to Main PC and forward **TCP Port `3456`** → Main PC `:3456` (optionally set up free DDNS if your public IP changes).
  3. Ensure **Windows Firewall** allows inbound **TCP `3456`**.
  4. In **GSM Mobile** → enter both **LAN URL** (`https://<Main-PC-LAN-IP>:3456`) and **WAN URL** (`https://<Public-IP-or-DDNS>:3456`) + Pairing Key, test WAN while on **4G/5G** (off home Wi-Fi), verify the `TLS SHA-256` fingerprint, and save.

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

```powershell
npm install
node .\node_modules\electron\install.js   # if npm allow-scripts skipped Electron
npm run build
npm test
```

Package Windows builds (`GameServerManager` + `GSM-Agent`) and Android APK:

```powershell
npm run package:win
cd apps\android
.\gradlew.bat testDebugUnitTest assembleDebug
```

---

## Repository Structure

```text
game-server-manager/
├── apps/
│   ├── desktop/                # Electron Master App (Hub Proxy, Console, Mods, Backups, Telemetry, Nodes Board)
│   ├── agent/                  # Electron Lightweight Receiver Node (Pairing, Basic Control, Security Lock)
│   ├── android/                # Native Kotlin + Jetpack Compose Android App (GSM Mobile)
│   └── headless/               # Headless CLI daemon (Core + Scheduler + AgentServer + Discord)
├── packages/
│   ├── core/                   # Core engine (ServerManager, ProcessRunner, BackupManager, AppUpdater, i18n)
│   ├── adapters/               # Game adapters (minecraft / palworld / steam / generic / lan discovery)
│   ├── agent-protocol/         # Master-Agent HMAC-SHA256 HTTP/HTTPS + SSE + Hub Proxy protocol
│   └── discord-bot/            # Bilingual Discord bot (Rate-limit rename queue + Slash commands)
├── profiles/                   # Example server profile templates (*.example.json)
├── scripts/                    # Windows + Android packaging & automated GitHub Release scripts
├── tests/                      # Vitest unit & integration test suites
└── docs/                       # Bilingual architecture & roadmap docs (EN / zh-TW)
```

## Documentation

- Architecture: [English](./docs/ARCHITECTURE.md) | [繁體中文](./docs/ARCHITECTURE.zh-TW.md)
- Master–Agent Protocol: [English](./docs/MASTER_AGENT_ARCHITECTURE.md) | [繁體中文](./docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md)
- Android Remote App Architecture: [English](./docs/ANDROID_APP_ARCHITECTURE.md) | [繁體中文](./docs/ANDROID_APP_ARCHITECTURE.zh-TW.md)
- Roadmap: [English](./docs/ROADMAP.md) | [繁體中文](./docs/ROADMAP.zh-TW.md)

---

## Privacy & Data Security

Game Server Manager is a **self-hosted tool**. The maintainer runs no cloud backend, account system, or relay server.

- **No telemetry or analytics**: None of the 3 apps collect usage data or send your server info, console logs, commands, players, or credentials to the maintainer.
- **Direct connections only**: Master ↔ Agent and GSM Mobile ↔ Master connect directly between **your own devices** over your LAN or your own router.
- **Secrets stay on your devices**: Pairing keys, node fingerprints, and self-signed TLS certificates are generated locally. On Windows, sensitive `.env` values are encrypted with DPAPI; on Android, pairing keys are encrypted with Android Keystore AES-256-GCM.
- **Only outbound connections**:
  - `api.github.com` / `github.com` — checking for and downloading updates from this repository's GitHub Releases (enforces `SHA256SUMS.txt` verification).
  - `discord.com` — only if you enable the Discord bot with your own token.
  - Your own configured game servers and SteamCMD.

---

## AI Collaboration Disclosure

This project is developed and maintained in collaboration with AI:
- **Workflow**: Requirements, architecture direction, real-world testing, bug reporting, and final review are directed by the human maintainer; AI assists with code generation, refactoring, security auditing, test coverage, and documentation.
- **Note**: Always review your local configuration (`profiles/*.json`) and secrets (`.env`) before production deployment and keep regular backups of your game worlds.
