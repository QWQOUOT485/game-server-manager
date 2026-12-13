# Native Android Remote Control App Architecture (GSM Mobile)

**English** | [繁體中文](./ANDROID_APP_ARCHITECTURE.zh-TW.md)

This document defines the architecture and phased implementation blueprint for **GSM Mobile** (planned workspace path: `apps/android/`), a lightweight, battery-efficient, native Android companion app focused on starting, stopping, and restarting game servers remotely while providing a live interactive console for running server commands.

---

## 1. Product Positioning & Scope (Minimalist v1 Focus)

### v1 Core Capabilities
1. **Node Pairing & Multi-Host Switching**:
   - Connect directly to any Windows PC running `GSM Desktop` (Master) or `GSM Agent` over the existing `gsm-agent-v1` protocol (default Port `3456`).
   - View connection health, verify TOFU node fingerprints, and switch between multiple paired hosts.
2. **Server Power & Status Controls**:
   - Real-time 4-state badges (`offline` / `starting` / `online` / `closing`), player counts, game version, and latency indicators.
   - One-tap **Start**, **Safe Stop** (with accidental-tap confirmation dialog), **Restart**, and **Save World** actions.
3. **Live Console & Command Bar**:
   - Preload recent console history (`limit=200`) and stream live logs via SSE with log-level coloring (INFO / WARN / ERROR / SYSTEM), keyword filtering, and auto-scroll / pause control.
   - Persistent bottom command input bar to dispatch arbitrary server commands (`stdin` / RCON handled by the PC backend), paired with command history and optional quick-command chips.

### Explicit v1 Non-Goals
To keep the mobile app fast, focused, and easy to maintain, v1 intentionally excludes:
- Mod uploads, deletions, or file browser functionality
- Visual `server.properties` editing
- Large archive backup downloads or restores
- SteamCMD update management and Discord bot appearance/schedule editing

---

## 2. System Topology

`GSM Mobile` directly reuses **`@gsm/agent-protocol` (`gsm-agent-v1`)** so no separate mobile backend service or gateway is needed on the host PC.

```mermaid
flowchart LR
  Mobile["Android App (GSM Mobile)"] -->|"HTTP JSON + HMAC-SHA256 + SSE (Port 3456)"| Net["Network Layer (LAN Wi-Fi / Tailscale or WireGuard VPN / HTTPS Proxy)"]
  Net -->|"Authenticated Requests"| Node["PC Node (GSM Desktop Master or GSM Agent)"]
  Node -->|"stdin / RCON / Probes"| Games["Game Servers (Minecraft / Palworld / Steam / Generic)"]
```

---

## 3. Native Android Tech Stack

| Layer | Selection | Rationale |
| :--- | :--- | :--- |
| Language | **Kotlin 2.x** + Coroutines + `StateFlow` | Native concurrency and reactive state with zero cross-platform bridge overhead |
| UI Toolkit | **Jetpack Compose + Material 3** | Dark glass-inspired palette matching GSM Desktop, with native `values/` (EN) & `values-zh-rTW/` (zh-TW) resources |
| Android SDK | **Min SDK 26** (Android 8.0) / **Target SDK 35** (Android 15) | Broad device compatibility with modern security and lifecycle APIs |
| Networking & JSON | **OkHttp 4.x** + `okhttp-sse` + `kotlinx.serialization` | Clean HMAC interceptor integration and resilient SSE stream handling |
| Secrets & Storage | **Android Keystore** (MasterKey / Tink AEAD) + **Jetpack DataStore** | Pairing keys stored encrypted at rest; never stored in plaintext preferences |
| Request Signing | `javax.crypto.Mac` (`HmacSHA256`) | Native HMAC-SHA256 matching `AgentServer.ts` byte-for-byte |
| App Architecture | **Clean MVVM + Unidirectional Data Flow (UDF)** | `Compose Screens` -> `ViewModels` -> `NodeRepository` -> `GsmApiClient / GsmSseClient / NodeStorage` |

---

## 4. Planned Directory Structure (`apps/android/`)

```text
apps/android/
├── build.gradle.kts
├── settings.gradle.kts
└── app/
    └── src/
        ├── main/
        │   ├── AndroidManifest.xml
        │   ├── res/
        │   │   ├── xml/network_security_config.xml
        │   │   ├── values/strings.xml          # English strings
        │   │   └── values-zh-rTW/strings.xml   # Traditional Chinese strings
        │   └── java/com/gsm/mobile/
        │       ├── core/
        │       │   ├── crypto/
        │       │   │   ├── HmacSigner.kt       # Canonical HMAC-SHA256 request signer
        │       │   │   └── KeystoreVault.kt    # Android Keystore encryption & TOFU fingerprint store
        │       │   └── network/
        │       │       ├── GsmApiClient.kt     # REST client + auth signing interceptor
        │       │       ├── GsmSseClient.kt     # SSE subscriber + exponential backoff reconnect
        │       │       └── GsmModels.kt        # kotlinx.serialization DTOs
        │       ├── data/
        │       │   ├── NodeRepository.kt       # Single source of truth for node/server state
        │       │   └── NodePreferences.kt      # DataStore persistence for nodes & command history
        │       └── ui/
        │           ├── nodes/                  # Node list, add/pair form & TOFU fingerprint prompt
        │           ├── servers/                # Server status cards & Start/Stop/Restart/Save actions
        │           ├── console/                # Live SSE console log, search & command input bar
        │           └── theme/                  # Material 3 dark theme
        └── test/java/com/gsm/mobile/           # JUnit + MockWebServer tests & HMAC vector parity
```

---

## 5. Zero-Backend-Change Protocol Reuse (`gsm-agent-v1`)

`GSM Mobile` implements the exact authentication and REST/SSE contract already served by [`AgentServer.ts`](../packages/agent-protocol/src/AgentServer.ts).

### 5.1 Request Authentication & HMAC-SHA256 Signing
Every protected request carries these 4 headers:
- `Authorization: Bearer <pairingKey>`
- `X-GSM-Auth-Ts: <epochMs>` (clock skew window: `±120,000 ms`)
- `X-GSM-Auth-Nonce: <randomHexOrUuid>` (per-request unique nonce; replay cache TTL: `260,000 ms`)
- `X-GSM-Auth-Sig: <lowercaseHexHmacSha256>`

Canonical string to sign:
```text
<UPPERCASE_HTTP_METHOD>\n<PATH_WITH_QUERY>\n<TIMESTAMP_MS>\n<NONCE>
```
Compute HMAC-SHA256 using UTF-8 `pairingKey` as the key and encode the digest as lowercase hex (verified against `signAgentRequest()` in unit tests).

### 5.2 Reused Endpoints for v1

| Purpose | Endpoint | Notes |
| :--- | :--- | :--- |
| Reachability & fingerprint | `GET /api/v1/agent/ping` | Validates `ok === true`, `protocol === "gsm-agent-v1"`, and `fingerprint` |
| Host info & server list | `GET /api/v1/agent/info` | Fetches host metadata, `profiles`, `snapshots`, and performs TOFU verification |
| Live state & log stream | `GET /api/v1/events` | Subscribes to SSE: `init`, `snapshot`, `state`, `console`, `crash`, `profiles`, `heartbeat` |
| Start server | `POST /api/v1/servers/:id/start` | Starts the target server process |
| Safe stop server | `POST /api/v1/servers/:id/stop` | Body: `{ countdownSec?, message? }` |
| Safe restart server | `POST /api/v1/servers/:id/restart` | Body: `{ countdownSec?, message? }` |
| Save world | `POST /api/v1/servers/:id/save` | Triggers world save command |
| Fetch console history | `GET /api/v1/servers/:id/console?limit=200` | Loads recent log lines when opening console screen |
| Execute server command | `POST /api/v1/servers/:id/command` | Body: `{ command }` — forwarded to server `stdin` or RCON |

> **Agent Security Lock Compatibility**: When **Agent Security Lock** is enabled on the PC node, destructive operations (creating profiles, changing launch paths/executables, deleting server files) are blocked, while all read, power-control, and console command endpoints used by `GSM Mobile` v1 continue working normally.

---

## 6. Off-Network / Mobile 4G/5G Connectivity Strategy

1. **Recommended — Mesh VPN (Tailscale / ZeroTier / WireGuard)**:
   - Join both your phone and game-hosting PC to the same encrypted mesh VPN and connect via the virtual VPN IP (e.g., Tailscale `100.x.y.z:3456`).
   - **Benefits**: End-to-end encrypted tunnel, zero router port forwarding, works reliably behind carrier-grade NAT (CGNAT).
2. **Alternative — HTTPS Reverse Proxy (Caddy / Nginx / Cloudflare Tunnel)**:
   - Expose access through a TLS-terminated reverse proxy forwarding internally to `127.0.0.1:3456`.
3. **Never Expose Plaintext HTTP Port `3456` Directly to the Public Internet**:
   - Do not create raw router port-forwarding rules pointing public traffic straight to unencrypted Port `3456`.
4. **Android `network_security_config.xml`**:
   - Permit cleartext HTTP **only** for private LAN and VPN/CGNAT subnets (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `localhost`).
   - Enforce HTTPS for all public domains.

---

## 7. Lifecycle, Battery Efficiency & Reconnect Behavior

- **Foreground-Scoped SSE (`repeatOnLifecycle(Lifecycle.State.STARTED)`)**:
  - Maintain the SSE connection only while the app is visible in the foreground, avoiding unnecessary background wake locks or persistent foreground services.
  - When returning from background, fetch `GET /api/v1/agent/info` + recent `console` history before re-attaching SSE so state and missed logs stay synchronized.
- **Backoff & Auth Failure Halting**:
  - Transient disconnects retry with exponential backoff (`1s -> 2s -> 4s -> ... -> 30s` cap).
  - HTTP `401` / `403` or TOFU fingerprint mismatch immediately halts reconnects and surfaces an explicit `auth_failed` state to the user.

---

## 8. Phased Implementation Milestones (Phase 10)

- **Stage 10.1: Android Project Skeleton & Protocol Layer**
  - Scaffold `apps/android/` Gradle project, Kotlin DTOs, `HmacSigner`, `KeystoreVault`, `GsmApiClient`, and `GsmSseClient`, backed by JUnit + MockWebServer tests matching PC `signAgentRequest()`.
- **Stage 10.2: Node Pairing & Server Control UI**
  - Build Node List / Add Node screen (manual host/port/pairing key + TOFU fingerprint confirmation) and Server Control cards (Start, Safe Stop with confirmation, Restart, Save World).
- **Stage 10.3: Live Console & Command Input UI**
  - Build history preload, live SSE monospace log viewer with level coloring, auto-scroll/pause toggle, keyword filter, command bar, command history, and quick-command chips.
- **Stage 10.4: Bilingual Polish, Optional QR Pairing & APK Release**
  - Complete `zh-TW` / `en` UI parity, evaluate adding pairing QR code display on Master/Agent desktop UI and optional LAN discovery on Android, and set up signed Release APK builds.
