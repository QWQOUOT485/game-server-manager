# Universal Remote Mod Upload & Visual Player Mod Sync Architecture

**English** | [繁體中文](./MOD_SYNC_ARCHITECTURE.zh-TW.md)

This document defines the architecture blueprint for **Phase 11**. Without loosening existing security boundaries, it adds:
1. **Master → Agent remote mod upload and cross-game mod directory management**
2. **Built-in read-only GSM Mod Sync endpoints with dual-track hybrid downloads (Modrinth CDN first + GSM Host fallback)**
3. **A standalone visual Player Mod Sync desktop window (`apps/mod-sync`)**

> [!NOTE]
> This is an architecture and planning document only — no source code has been modified yet. API shapes, metadata schemas, and UI details can be refined before implementation starts.

---

## 1. Design Goals & Core Principles

- **Close the Master → Agent upload gap**: Remove the current restriction in `apps/desktop/src/ipc.ts` that blocks uploading mods from the Master PC to remote Agent nodes.
- **Game-agnostic foundation**: Replace the hardcoded Minecraft-only `mods/*.jar` assumption in `ServerFilesManager` with per-adapter defaults plus user-customizable relative directories and file extensions.
- **Protect host upload bandwidth**: Use a dual-track hybrid download flow so public mods come directly from the **Modrinth CDN**, while custom/private/non-Minecraft files fall back to the GSM host (or Master Hub streaming from Agent).
- **Strict privilege isolation**: Players only receive a per-server read-only **`syncToken`**, completely separate from the admin `AGENT_PAIRING_KEY`. Self-signed HTTPS reuses TOFU certificate pinning.
- **Non-destructive client syncing**: The client only removes files that were previously installed by GSM Sync and later removed/disabled by the host — player-installed minimaps, shaders, and utility mods are never deleted.

---

## 2. System Topology

```mermaid
flowchart LR
  subgraph Master["Master PC (GSM Desktop / Hub)"]
    UI["Mod Manager UI<br/>(Upload / 3-State Tags / Invite Code)"]
    SyncAPI["Read-Only Sync Endpoints<br/>/sync/v1/:profileId/*"]
    HashCache["Modrinth SHA-512<br/>Lookup Cache"]
  end

  subgraph Agent["Remote Host PC (GSM Agent Node)"]
    UploadAPI["Admin Upload Endpoint<br/>POST /api/v1/servers/:id/mods/upload"]
    AgentMods["Local Server Mod Dir<br/>+ Metadata Parser"]
  end

  subgraph CDN["Public Upstream"]
    Modrinth["Modrinth API / CDN<br/>(Batch SHA-512 Lookup)"]
  end

  subgraph Player["Player PC (GSM ModSync GUI)"]
    SyncUI["Visual Diff Preview<br/>New / Update / Remove / Optional / Keep"]
    State["Local .gsm-sync-state.json<br/>+ Game / Mod Folder"]
  end

  UI -- "HMAC-SHA256 Signed Upload / Manage" --> UploadAPI
  UploadAPI --> AgentMods
  AgentMods -- "Manifest & Stream Proxy" --> SyncAPI
  UI --> SyncAPI
  HashCache <--> Modrinth
  SyncAPI --> HashCache
  SyncUI -- "Read-Only Sync Token + TOFU TLS Pin" --> SyncAPI
  SyncUI -- "Primary: CDN Direct + SHA-256 Verify" --> Modrinth
  SyncUI -- "Fallback: Host / Hub Stream" --> SyncAPI
  SyncUI <--> State
```

---

## 3. Core Mechanisms

### 3.1 Cross-Game Mod Management & Master → Agent Upload

#### Default Mod Directory & Extension Matrix

| Adapter | Default Relative Dir | Default Extensions | Metadata Parsing |
| :--- | :--- | :--- | :--- |
| `minecraft` | `mods` | `.jar` | `fabric.mod.json`, `META-INF/mods.toml`, `META-INF/neoforge.mods.toml` |
| `palworld` | `Pal/Content/Paks` | `.pak` | Filename / size / mtime |
| `valheim` | `BepInEx/plugins` | `.dll` | Filename / size / mtime |
| `factorio` | `mods` | `.zip` | `info.json` (`name` / `version`) |
| `7dtd` | `Mods` | `*` (folder or archive) | Filename / size / mtime |
| `terraria` / `satisfactory` / `generic` | User-defined relative path | User-defined extensions | Filename / size / mtime |

> Profiles can optionally store `modSettings: { relativeDir?: string; allowedExtensions?: string[]; syncConfigDirs?: string[] }`. When omitted, adapter defaults apply automatically.

#### Master → Agent Upload Endpoint

- Add admin endpoint: `POST /api/v1/servers/:id/mods/upload`
  - Authentication: existing **HMAC-SHA256 signature + timestamp/nonce replay protection**.
  - Security controls:
    - Blocked (`403`) when the Agent has **`securityLock`** enabled.
    - Strict filename sanitization (reject path traversal, `..`, separators, hidden system files) confined inside the profile's mod directory.
    - Extension allowlist and max file size cap (e.g., `256 MB` default) streamed to disk to avoid memory spikes.
    - Verify `X-GSM-SHA256` against a temporary `.tmp` file before atomic rename, preventing partial/corrupt files on interrupted transfers.
- Desktop UI: Enable drag-and-drop and file-picker uploads for remote Agent servers directly inside the **Config & Mods** tab with transfer progress feedback.

---

### 3.2 Version Identification & Diff Detection (Metadata + SHA-256)

Sync detection combines universal byte-exact verification with human-friendly metadata:

1. **Exact update detection (all games) → `SHA-256` content hash**
   - Even if the filename stays identical, any 1-byte difference changes the hash and flags an update.
   - Matching hashes are skipped completely for fast incremental syncs.
2. **Human-readable name & version parsing (where supported)**
   - **Minecraft (`.jar`)**: Reads `fabric.mod.json` (Fabric/Quilt), `META-INF/mods.toml` (Forge), or `META-INF/neoforge.mods.toml` (NeoForge) to extract `modId`, `displayName`, and `version`.
   - **Factorio (`.zip`)**: Reads `name` and `version` from `info.json`.
   - **Other games**: Displays filename, size, and modified timestamp.
   - When both sides share the same `modId` with a different hash/filename, the visual preview merges them into a single **Update (`oldVer → newVer`)** row and replaces the old file cleanly.

---

### 3.3 Server-Only Detection & 3-State Distribution Tags

A two-layer approach prevents shipping server-only management/optimization mods to players:

1. **Automatic detection hints**
   - **Fabric / Quilt**: `"environment": "server"` in `fabric.mod.json`.
   - **Forge / NeoForge**: `side="SERVER"` hints inside `mods.toml` / `neoforge.mods.toml`.
   - **Modrinth Hash Lookup (optional, no login required)**: `client_side === "unsupported"`.
   - Automatic hints only *suggest* the tag so hosts always retain final control.
2. **Host-controlled 3-state tags (all games)**
   - Stored in lightweight metadata (e.g., `gsm-mod-meta.json` or profile metadata) and toggled directly in GSM:
     - 🌐 **`required` (default)**: Synced to all players automatically.
     - 🖥️ **`server-only`**: **Excluded** from `manifest.json` completely; never exposed or downloaded by players.
     - ⭐ **`optional`**: Listed in the player GUI with a checkbox so players choose whether to install (e.g., minimaps, HUD, audio, shaders).

---

### 3.4 Dual-Track Hybrid Downloads & Security Isolation

#### Hybrid Download Priority

1. **Primary: Modrinth Official CDN**
   - GSM computes `SHA-512` hashes and batch-queries `POST https://api.modrinth.com/v2/version_files` (no API key needed), caching results locally in `data/mod-hash-cache.json`.
   - Matched files include their official CDN `url`, `projectId`, and `versionNumber` inside `manifest.json`.
   - Players download straight from Modrinth CDN and still verify the final file against the manifest's **`SHA-256`** hash — offloading nearly all bandwidth from the host.
2. **Fallback: GSM Host Stream (all games)**
   - Unmatched files (CurseForge-exclusive mods, custom builds, Palworld `.pak`, Valheim `.dll`, or synced `config/` files) download from `GET /sync/v1/:profileId/files/:sha256`.
   - For servers running on an **Agent PC**, the Master Hub transparently proxies and streams the file over the same single external port (e.g., HTTPS `3456`).

#### Read-Only Sync Endpoints & Security Boundaries

- **Dedicated `syncToken`**: Each server can toggle Mod Sync on/off and generate/revoke an independent random **read-only `syncToken`**.
  - The token **only** grants access to:
    - `GET /sync/v1/:profileId/manifest.json` (allowed files, hashes, versions, `required`/`optional` tags, CDN URLs)
    - `GET /sync/v1/:profileId/files/:sha256` (restricted strictly to hashes currently present in the non-`server-only` manifest, streamed with rate limiting)
  - It is **strictly rejected** on every `/api/v1/*` admin endpoint (start/stop, console, upload, delete, logs, `.env`).
- **Player Invite Code**:
  - One-click copyable Base64URL JSON string (prefixed e.g. `GSM-SYNC:`):
    ```json
    {
      "v": 1,
      "name": "Cobblemon SMP",
      "url": "https://example.ddns.net:3456",
      "profileId": "cobblemon-602",
      "token": "<read-only-sync-token>",
      "tlsFingerprint": "<optional-sha256-cert-pin>"
    }
    ```
  - Self-signed HTTPS connections enforce strict **TOFU certificate fingerprint pinning**, matching `GSM Mobile`.
- **Non-destructive client state (`.gsm-sync-state.json`)**:
  - Stored inside the player's chosen target directory, tracking only files previously installed by GSM Sync and their last synced hashes.
  - Files not recorded in `.gsm-sync-state.json` are always left untouched.

---

## 4. Visual Player Mod Sync Window (`apps/mod-sync`) UX

A lightweight, portable, zero-admin-privilege desktop utility (`GSM-ModSync-<ver>-win-x64.zip`) designed for casual friends who prefer a GUI over scripts:

1. **Minimal Bilingual UI (`en` / `zh-TW`)**:
   - Remembers multiple server invite codes for quick switching.
   - Folder picker / drag-and-drop for selecting the local game or mod directory.
2. **Visual Diff Preview**:
   - 🟢 **Add**: Present on server, missing locally
   - 🟡 **Update**: Matching `modId` or changed `SHA-256` (`1.6.0 → 1.6.1`)
   - 🔴 **Remove**: Previously synced by GSM, now removed/disabled by host
   - ⭐ **Optional**: Toggle checkboxes controlled by the player
   - ⚪ **Local (Keep)**: Unmanaged player-installed files explicitly marked safe
3. **Resilient Download Flow**:
   - Concurrent download progress bars showing per-file source badge (`[CDN]` or `[Host]`).
   - Post-download `SHA-256` verification with automatic fallback from CDN to Host on failure.
   - Friendly warning if Windows file locks (e.g., game still running) prevent replacing a `.jar` / `.dll`.
4. **Optional CLI Mode (`--headless`)**:
   - Reserves `--headless --profile <name>` on the same binary for power users integrating with Prism Launcher / MultiMC pre-launch commands.

---

## 5. Phased Implementation Plan (Phase 11 Roadmap)

- **Stage 11.1: Cross-Game Mod Manager & Master → Agent Upload**
  - Extend `ServerFilesManager` with adapter defaults, customizable `modSettings`, `SHA-256` hashing, and archive metadata parsing (Minecraft `fabric.mod.json` / `mods.toml`, Factorio `info.json`).
  - Add `POST /api/v1/servers/:id/mods/upload` to `@gsm/agent-protocol` (HMAC, size limit, atomic temp-file write, `securityLock` enforcement).
  - Unlock remote Agent mod uploads with progress feedback in Desktop **Config & Mods**.

- **Stage 11.2: Read-Only Sync Endpoints, 3-State Tags & Modrinth Cache**
  - Add per-server `syncToken` generation/revocation and `required` / `server-only` / `optional` tags (with auto-detection hints).
  - Implement `GET /sync/v1/:profileId/manifest.json` and `GET /sync/v1/:profileId/files/:sha256` with strict auth isolation and rate limiting.
  - Add cached Modrinth batch `SHA-512` lookup and Master Hub transparent stream proxying for Agent-hosted servers.
  - Add Desktop **Player Mod Sync** settings card and one-click `GSM-SYNC:` invite code export.

- **Stage 11.3: Visual Player Mod Sync Window (`apps/mod-sync`)**
  - Build standalone bilingual GUI (`en` / `zh-TW`), multi-server profile memory, and TOFU certificate pinning.
  - Implement diff engine, visual preview list (add/update/remove/optional/keep), and `.gsm-sync-state.json` non-destructive tracking.
  - Implement dual-track downloader (CDN primary, Host fallback, `SHA-256` verification, file-lock detection) and `--headless` CLI hook.

- **Stage 11.4: Discord Update Notices, Tests & Packaging**
  - Optional one-click Discord announcement Embed summarizing mod additions/updates/removals.
  - Add Vitest coverage for remote upload safety, token isolation, Modrinth cache, non-destructive sync, and i18n parity.
  - Integrate `GSM-ModSync-<ver>-win-x64.zip` into `scripts/package-desktop.mjs` and `scripts/release.mjs`.
