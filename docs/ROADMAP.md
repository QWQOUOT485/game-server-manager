# Roadmap

**English** | [繁體中文](./ROADMAP.zh-TW.md)

This project is delivered incrementally so every phase remains independently runnable and tested.

---

## Phase 1: Core Engine & Game Adapters ✅
- [x] `@gsm/core`: `ConfigLoader`, `EventBus`, 4-state `StateMachine`, `ProcessRunner`, `MetricsProbe`, `CrashGuard`
- [x] `@gsm/adapters`: `MinecraftAdapter`, `PalworldAdapter`, `GenericAdapter`

## Phase 2: Desktop Control Center (Electron) ✅
- [x] `@gsm/desktop`: Multi-profile dashboard, live console, quick commands, CPU/RAM cards, system tray, login autostart
- [x] `@gsm/headless`: CLI daemon sharing the same core engine

## Phase 3: Discord Bot & Public Status ✅
- [x] `@gsm/discord-bot`: Channel rename rate-limit queue, Slash commands (`/status`, `/players`, `/save`, `/shutdown`), event announcements
- [x] Initial status web layer (replaced in Phase 8 by native Master–Agent protocol)

## Phase 4: Backups, Schedules & Packaging ✅
- [x] `BackupManager`: Hot zip backups, pre-shutdown backups, max-keep rotation, cron scheduling
- [x] `Scheduler`: Auto-save, scheduled restarts, timed broadcasts
- [x] Minecraft whitelist / OP / ban management UI and Windows standalone packaging

## Phase 5: Config/Mods/Logs Center & Telemetry ✅
- [x] Built-in Discord bot appearance manager (avatar, banner, bio, embed theme colors)
- [x] Visual `server.properties` editor, `mods/` manager, and log/crash viewer with error filtering
- [x] 1h / 24h CPU, RAM, latency, and player count SVG charts + `/stats` playtime leaderboard

## Phase 6: Steam Ecosystem & SteamCMD Auto-Update ✅
- [x] `SteamCmdManager` detection, pre-update backup, and automated updates
- [x] Added adapters for Terraria, Valheim, Satisfactory, 7 Days to Die, and Factorio

## Phase 7: Smart Ops Guard, Auto-Updater & Release Automation ✅
- [x] Crash auto-restart with cooldown, idle shutdown, Discord `/start` wake, resource threshold alerts
- [x] GitHub Releases auto-updater, GPU eco mode, glass themes, and `npm run release` automation

## Phase 8: Master–Agent Native Cross-PC Control (`v0.5.x`) ✅
- [x] Removed browser-based status web; introduced `@gsm/agent-protocol` (HTTP JSON + SSE)
- [x] Added lightweight `apps/agent` receiver node (`GSM Agent`) with pairing key and tray
- [x] Added Master **Nodes Board**, remote proxy for all tabs, remote Discord channel sync, and auto-created default backup dirs
- [x] **Security Hardening (`v0.5.4`)**: child env sanitization, HMAC-SHA256 + nonce replay protection, 16-char pairing keys, TOFU host fingerprint check, Agent Security Lock, Windows DPAPI secret encryption, Electron `sandbox: true` + CSP, allowlisted `openFolder` IPC, fail-closed `SHA256SUMS.txt`, and Zip Slip protection

## Phase 9: Full-Stack Bilingual Internationalization (`v0.6.0`) ✅
- [x] **Stage 9.1**: `@gsm/core` i18n engine (`Locale`, `resolveLocale`, `AppError`, `translateBackendError`, `APP_LOCALE` / `DISCORD_LOCALE`)
- [x] **Stage 9.2**: Bilingual Discord Bot (native Slash command localizations, embeds, replies) and Electron Main/Tray sync
- [x] **Stage 9.3**: Live `EN / 繁中` switch in both Master Desktop and GSM Agent frontends
- [x] **Stage 9.4**: Bilingual `README` + `docs/`, i18n key-parity unit tests, GitHub Topics, and `v0.6.0` release

## Phase 10: Native Android Remote Control App (`GSM Mobile`) — Superseded
> Superseded in **Phase 12 (`v0.8.0`)** by the built-in responsive **Mobile HTML PWA** served directly from `AgentServer`, eliminating the need to maintain or sideload a separate Android APK.

## Phase 11: Cross-Game Remote Mod Upload & Management ✅
**Goal**: Enable direct Master → Agent cross-game mod uploads with archive metadata inspection and security-locked atomic writes (client-side mod synchronization tool removed to keep GSM focused and minimal).

- [x] **Stage 11.1**: Cross-game `ServerFilesManager` defaults (Minecraft, Palworld, Valheim, Factorio, 7DTD, Terraria, Satisfactory, Generic), pure-Node archive metadata parser (`fabric.mod.json` / `quilt.mod.json` / `mods.toml` / `info.json`), `POST /api/v1/servers/:id/mods/upload` (HMAC, 256 MB cap, SHA-256 verification, atomic rename, `securityLock` 403), and Desktop remote upload UI

## Phase 12: Rust + Tauri v2 Full Backend Rewrite & Built-in Mobile HTML PWA (`v0.8.0`) ✅
**Goal**: Replace Electron/Node/Android with a lean, zero-OpenSSL Rust + Tauri v2 workspace while reusing 100% of the existing Vanilla HTML/CSS/JS desktop & agent UIs.

- [x] Ported `core`, `adapters`, `protocol`, and `discord-bot` into `rust/crates/` (`gsm-core`, `gsm-adapters`, `gsm-protocol`, `gsm-discord`) using `rustls` (`ring`) and native Windows DPAPI (`enc:win-dpapi:`).
- [x] Built `gsm-master`, `gsm-agent` (Tauri v2), and `gsm-headless` (CLI) — cutting release sizes by **~95%** (`277 MB -> 13.2 MB / 12.5 MB / 9.6 MB`).
- [x] Added embedded responsive **Mobile HTML Web UI (PWA)** served directly from `AgentServer` at `/` & `/mobile` with pure-JS HMAC-SHA256 signing and SSE live console.
- [x] Removed obsolete Electron/TypeScript backend packages, `apps/android`, and legacy scripts; kept zero-dependency `node:test` frontend i18n guard.
