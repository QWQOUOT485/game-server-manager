# Architecture

**English** | [繁體中文](./ARCHITECTURE.zh-TW.md)

## 1. Design Principles

1. **Decoupled Core & Games (Adapter Pattern)**: `@gsm/core` contains no game-specific commands or protocols. All game behaviors live behind `GameAdapter` implementations in `@gsm/adapters`.
2. **Config vs. Secrets**: Game paths, ports, schedules, and backup rules are stored in `profiles/*.json`; tokens and keys live in `.env` and are encrypted at rest via Windows DPAPI (`safeStorage`) inside Electron apps.
3. **Single Source of Truth**: `ServerManager` owns the 4-state lifecycle (`offline` / `starting` / `online` / `closing`) and pushes typed events through `EventBus` to Electron IPC, the Discord bot, and the Master–Agent protocol.
4. **Safety First**: Graceful countdown shutdowns (`broadcast` → `saveWorld` → `stop`), pre-shutdown backups, allowlisted `openFolder` IPC, sanitized child process environments (`buildSafeChildEnv`), and sandboxed Electron windows (`sandbox: true`, strict CSP).
5. **Bilingual by Design**: Zero-dependency `zh-TW` / `en` i18n across core error codes, Discord bot, Electron main/tray, and both renderer UIs.

## 2. Layered Overview

```text
┌────────────────────────────────────────────────────────────────────────┐
│                       Presentation / Host Layer                        │
│ apps/desktop (Master UI) │ apps/agent (Node UI) │ apps/headless (CLI)  │
└────────────┬─────────────┴───────────┬──────────┴──────────┬───────────┘
             │ Typed IPC               │ Direct Call         │ Direct Call
             ▼                         ▼                     ▼
┌────────────────────────────────────────────────────────────────────────┐
│                       Integration Layer (Modular)                      │
│  @gsm/discord-bot (Sync/Slash/Alerts) │ @gsm/agent-protocol (HMAC+SSE) │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ Subscribe / Invoke
                                ▼
┌────────────────────────────────────────────────────────────────────────┐
│                          @gsm/core (Core Engine)                       │
│ ServerManager • StateMachine • BackupManager • Scheduler • AppUpdater  │
│ ProcessRunner • MetricsProbe • CrashGuard • TelemetryStore • i18n      │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ GameAdapter Interface
                                ▼
┌────────────────────────────────────────────────────────────────────────┐
│                      @gsm/adapters (Game Plugins)                      │
│ Minecraft • Palworld • Terraria • Valheim • Satisfactory • 7DTD        │
│ Factorio • Generic • LanDiscoveryService (UDP Beacon / Subnet Scan)    │
└────────────────────────────────────────────────────────────────────────┘
```
