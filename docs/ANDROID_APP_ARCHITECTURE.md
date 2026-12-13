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

`GSM Mobile` directly reuses **`@gsm/agent-protocol` (`gsm-agent-v1`)** enhanced with **backward-compatible opt-in self-signed HTTPS and HMAC-only authentication**, enabling direct WAN access without any VPN app, custom domain, or cloud relay.

```mermaid
flowchart LR
  Mobile["Android App (GSM Mobile)"] -->|"HTTPS (Self-Signed TLS + TOFU Cert Pinning) + HMAC-SHA256 + SSE"| Net["Direct Connection (Home LAN Wi-Fi or WAN Public IP / DDNS via Router Port Forwarding)"]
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
        │       │   │   ├── KeystoreVault.kt    # Android Keystore encryption & cert/node fingerprint store
        │       │   │   └── TlsPinning.kt       # Custom X509TrustManager + strict TOFU leaf cert pinning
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

## 5. Backward-Compatible `gsm-agent-v1` Enhancement (Opt-In Self-Signed TLS + HMAC-Only)

To support zero-VPN direct WAN access without exposing credentials or logs in plaintext, [`AgentServer.ts`](../packages/agent-protocol/src/AgentServer.ts) gains two backward-compatible enhancements.

### 5.1 PC Backend Enhancements
- **Opt-In Built-In HTTPS (`AGENT_TLS_ENABLED=true`, default `false`)**: Keeps existing LAN Master-Agent HTTP setups 100% compatible. When enabled, the node auto-generates and persists a self-signed certificate (`data/agent-tls.crt` + `data/agent-tls.key`, ECDSA P-256 or RSA 2048 with valid SANs) and exposes its SHA-256 fingerprint (`tlsFingerprint`).
- **HMAC-Only Authentication**: Accepts requests signed solely via HMAC-SHA256 headers without `Authorization: Bearer <pairingKey>`, so the pairing key never travels over the network.
- **Existing Protections Preserved**: Agent Security Lock and IP brute-force lockout (`5 failures / 60s`) remain intact.

### 5.2 Request Authentication & HMAC-SHA256 Signing
Every protected Android request carries these signing headers (no plaintext Bearer):
- `X-GSM-Auth-Ts: <epochMs>` (clock skew window: `±120,000 ms`)
- `X-GSM-Auth-Nonce: <randomHexOrUuid>` (per-request unique nonce; replay cache TTL: `260,000 ms`)
- `X-GSM-Auth-Sig: <lowercaseHexHmacSha256>`

Canonical string to sign:
```text
<UPPERCASE_HTTP_METHOD>\n<PATH_WITH_QUERY>\n<TIMESTAMP_MS>\n<NONCE>
```
Compute HMAC-SHA256 using UTF-8 `pairingKey` as the key and encode the digest as lowercase hex (verified against `signAgentRequest()` in unit tests).

### 5.3 Android Certificate Pinning & Dual-Address Switching
- **Strict TOFU Certificate Pinning (`TlsPinning.kt`)**: Custom OkHttp `X509TrustManager` + `HostnameVerifier` that **strictly compares the leaf certificate's SHA-256 fingerprint with the pinned `tlsFingerprint`** — never blindly trusting arbitrary self-signed certs.
- **Encrypted Storage**: `KeystoreVault` stores `pairingKey`, `tlsFingerprint`, and `nodeFingerprint` encrypted via Android Keystore.
- **Dual-Address per Node**: Each node stores an optional LAN address (`192.168.x.x:3456`) and a WAN address (`https://<public-ip-or-ddns>:<port>`), probing and failing over automatically between home Wi-Fi and mobile data.

### 5.4 Reused Endpoints for v1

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

## 6. Zero-VPN Direct WAN Connectivity & Security Principles

The primary recommended model is **Home LAN Wi-Fi + Direct WAN HTTPS (`https://<public-ip-or-ddns>:<port>`)** — no VPN app on the phone, no cloud relay, no paid domain:

1. **3-Step Direct WAN Setup**:
   - **Step 1**: Enable built-in HTTPS (`AGENT_TLS_ENABLED=true`) in GSM Desktop or GSM Agent; the certificate `tlsFingerprint` is generated and displayed.
   - **Step 2**: Forward one TCP port on your home router to the PC's port `3456` (optionally add a free DDNS hostname for dynamic public IPv4).
   - **Step 3**: On Android, enter `https://<IP-or-DDNS>:<port>` (plus optional LAN address) and the 16-character pairing key, then confirm the TOFU certificate fingerprint matches the PC.
2. **Never expose plaintext HTTP port `3456`** to the public internet without HTTPS enabled.
3. **Android `network_security_config.xml`**:
   - Cleartext HTTP allowed **only** for private LAN ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `localhost`).
   - All WAN connections require TLS (pinned self-signed or standard reverse-proxy TLS).
4. **CGNAT fallback (no public IPv4)**: Use Cloudflare Tunnel or Tailscale/WireGuard VPN if router port forwarding is impossible.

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

- **Stage 10.0: PC `AgentServer` Self-Signed TLS & HMAC-Only Support**
  - Opt-in HTTPS (`AGENT_TLS_ENABLED`), auto-generated persisted self-signed certs + `tlsFingerprint`, HMAC-only authentication, Desktop/Agent UI toggle + fingerprint display, and Vitest tests.
- **Stage 10.1: Android Project Skeleton & Protocol Layer**
  - Scaffold `apps/android/` Gradle project, Kotlin DTOs, `HmacSigner`, `TlsPinning`, `KeystoreVault`, `GsmApiClient`, and `GsmSseClient`, backed by JUnit + MockWebServer tests matching PC `signAgentRequest()`.
- **Stage 10.2: Node Pairing, Dual-Address Fallback & Server Control UI**
  - Node List / Add Node screen (LAN + WAN dual-address fallback, pairing key, TOFU cert/node fingerprint confirmation) and Server Control cards (Start, Safe Stop with confirmation, Restart, Save World).
- **Stage 10.3: Live Console & Command Input UI**
  - Build history preload, live SSE monospace log viewer with level coloring, auto-scroll/pause toggle, keyword filter, command bar, command history, and quick-command chips.
- **Stage 10.4: Bilingual Polish, Optional QR Pairing & APK Release**
  - Complete `zh-TW` / `en` UI parity, evaluate adding pairing QR code display on Master/Agent desktop UI and optional LAN discovery on Android, and set up signed Release APK builds.
