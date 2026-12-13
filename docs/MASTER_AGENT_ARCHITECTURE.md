# Master–Agent Native Cross-PC Architecture

**English** | [繁體中文](./MASTER_AGENT_ARCHITECTURE.zh-TW.md)

## Overview

Game Server Manager replaces browser-based remote management with a **native Master–Agent protocol** (`@gsm/agent-protocol`):
- **Master (`apps/desktop`)**: Full control center with the **Nodes Board**, native console, player management, backups, mods, properties, telemetry charts, and Discord bot sync for both local and remote (`node::<nodeId>::<profileId>`) servers.
- **Agent (`apps/agent` / `GSM Agent`)**: Lightweight background receiver node with pairing key display, fingerprint display, **Security Lock** toggle, basic local server path management, tray icon, and auto-update.

## Security Model (`v0.5.4+`)

- **HMAC-SHA256 Signing**: Every Master → Agent HTTP and SSE request is signed with `X-GSM-Auth-Ts`, `X-GSM-Auth-Nonce`, and `X-GSM-Auth-Sig` over `${METHOD}\n${PATH_WITH_QUERY}\n${TS}\n${NONCE}`. Pairing keys are never sent in cleartext by v0.5.4+ Masters.
- **Replay & Brute-Force Protection**: 120s timestamp skew window, per-IP nonce deduplication, constant-time signature comparison, and 5-failure / 60s lockout.
- **16-Character Pairing Keys**: Cryptographically random 80-bit entropy keys (`XXXX-XXXX-XXXX-XXXX`).
- **TOFU Host Fingerprint**: Each node generates a persistent SHA-256 fingerprint (`XXXX-XXXX-XXXX`). Masters pin the fingerprint on pairing and reject connections if it changes.
- **Agent Security Lock**: When enabled, remote `DELETE ?deleteFiles=true` and remote profile creation / `workingDir` / `executable` edits are blocked with HTTP `403`.
- **Origin & Rate Protection**: Rejects browser `Origin` headers (DNS rebinding defense), caps SSE connections at 16, caps auth-failure tracking at 1024 entries, and rate-limits `/api/v1/agent/ping`.
