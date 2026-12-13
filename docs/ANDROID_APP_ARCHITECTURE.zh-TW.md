# Android 原生遠端控制 App 架構設計（GSM Mobile）

[English](./ANDROID_APP_ARCHITECTURE.md) | **繁體中文**

本文件定義 **GSM Mobile**（規劃目錄：`apps/android/`）的原生 Android 架構與分階段實作藍圖，目標是提供一隻輕量、低功耗、安全的手機隨身控制台：出門在外或躺在床上也能隨時連回電腦端，一鍵**開服 / 關服 / 重啟 / 存檔**並開啟**即時後台主控台執行指令**。

---

## 1. 產品定位與功能邊界（v1 極簡聚焦）

### v1 核心功能（Core Scope）
1. **節點配對與多機切換（Nodes & Pairing）**：
   - 直接連線至任何已開啟 `GSM Desktop`（Master）或 `GSM Agent` 接收器的電腦節點（沿用 `gsm-agent-v1` 協定，預設 Port `3456`）。
   - 支援檢視連線狀態、節點指紋（TOFU Fingerprint 驗證）、新增／編輯／移除多個主機節點。
2. **伺服器電源與狀態控制（Server Controls）**：
   - 即時呈現四態狀態（`offline` / `starting` / `online` / `closing`）、線上人數、遊戲版本與延遲指標。
   - 一鍵執行 **開服（Start）**、**安全關服（Safe Stop，跳出二次確認防誤觸）**、**重啟（Restart）** 與 **立即存檔（Save World）**。
3. **即時後台主控台與指令列（Live Console & Command Bar）**：
   - 載入歷史日誌（`limit=200`）並透過 SSE 即時接收伺服器控制台輸出，支援日誌等級著色（INFO / WARN / ERROR / SYSTEM）、關鍵字過濾與自動捲動／暫停檢視。
   - 底部常駐指令輸入列，可隨時傳送任意伺服器指令（後端統一轉送 `stdin` 或 RCON），並支援近期指令歷史紀錄與設定檔內定義的快捷指令膠囊按鈕（Quick Command Chips）。

### v1 明確不納入範圍（Non-Goals）
為了維持原生效能、極簡操作與安全邊界，v1 **刻意不實作**：
- 模組（Mods）上傳／刪除與檔案總管
- `server.properties` 視覺化編輯器
- 大型世界存檔備份檔案下載與還原
- SteamCMD 安裝／更新精靈與 Discord 機器人外觀／排程管理

---

## 2. 系統拓樸（System Topology）

`GSM Mobile` 直接複用現有的 **`@gsm/agent-protocol` (`gsm-agent-v1`)**，PC 端不需新增第二套後端或手機專用服務。

```mermaid
flowchart LR
  Mobile["Android App (GSM Mobile)"] -->|"HTTP JSON + HMAC-SHA256 + SSE (Port 3456)"| Net["Network Layer (LAN Wi-Fi / Tailscale or WireGuard VPN / HTTPS Proxy)"]
  Net -->|"Authenticated Requests"| Node["PC Node (GSM Desktop Master or GSM Agent)"]
  Node -->|"stdin / RCON / Probes"| Games["Game Servers (Minecraft / Palworld / Steam / Generic)"]
```

---

## 3. 原生 Android 技術選型（Tech Stack）

| 層級 | 選型方案 | 設計考量 |
| :--- | :--- | :--- |
| 程式語言 | **Kotlin 2.x** + Coroutines + `StateFlow` | 原生併發與響應式狀態管理，避免跨平台橋接開銷 |
| UI 框架 | **Jetpack Compose + Material 3** | 宣告式深色琉璃視覺風格（對齊 GSM Desktop），原生支援 `values/` (EN) 與 `values-zh-rTW/` (繁中) |
| SDK 版本 | **Min SDK 26** (Android 8.0) / **Target SDK 35** (Android 15) | 涵蓋主流機型同時符合最新 Android 安全與前景生命週期規範 |
| 網路與序列化 | **OkHttp 4.x** + `okhttp-sse` + `kotlinx.serialization` | 穩定處理 HTTP 簽章攔截器與長時間 SSE 事件流 |
| 金鑰與安全儲存 | **Android Keystore**（MasterKey / Tink AEAD）+ **Jetpack DataStore** | 配對金鑰全程加密落盤，不以明文存入 `SharedPreferences` |
| 簽章引擎 | `javax.crypto.Mac` (`HmacSHA256`) | 原生高效計算 HMAC-SHA256，與 PC 端 `AgentServer.ts` 零誤差對齊 |
| 架構模式 | **Clean MVVM + 單向資料流（UDF）** | `Compose Screens` → `ViewModels` → `NodeRepository` → `GsmApiClient / GsmSseClient / NodeStorage` |

---

## 4. 規劃模組目錄結構（`apps/android/`）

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
        │   │   ├── values/strings.xml          # 英文語系
        │   │   └── values-zh-rTW/strings.xml   # 繁體中文語系
        │   └── java/com/gsm/mobile/
        │       ├── core/
        │       │   ├── crypto/
        │       │   │   ├── HmacSigner.kt       # HMAC-SHA256 規範化簽章實作
        │       │   │   └── KeystoreVault.kt    # Android Keystore 加密與 TOFU 指紋存取
        │       │   └── network/
        │       │       ├── GsmApiClient.kt     # REST API 客戶端與認證攔截器
        │       │       ├── GsmSseClient.kt     # SSE 串流訂閱與指數退避重連
        │       │       └── GsmModels.kt        # kotlinx.serialization DTO 模型
        │       ├── data/
        │       │   ├── NodeRepository.kt       # 單一資料來源 (Single Source of Truth)
        │       │   └── NodePreferences.kt      # DataStore 節點與指令歷史持久化
        │       └── ui/
        │           ├── nodes/                  # 節點清單、配對新增與 TOFU 指紋確認
        │           ├── servers/                # 伺服器卡片、四態指標、開/關/重啟/存檔控制
        │           ├── console/                # 即時 SSE 日誌主控台、過濾搜尋與指令輸入列
        │           └── theme/                  # Material 3 深色琉璃主題與配色
        └── test/java/com/gsm/mobile/           # JUnit + MockWebServer 單元與簽章一致性測試
```

---

## 5. 零後端改動複用 `gsm-agent-v1` 協定

`GSM Mobile` 完全遵循 PC 端 [`AgentServer.ts`](../packages/agent-protocol/src/AgentServer.ts) 的驗證與 REST / SSE 規格，不需更動 Windows 端後端即可上線使用。

### 5.1 請求認證與 HMAC-SHA256 簽章規範
所有受保護請求必須帶上以下 4 個標頭：
- `Authorization: Bearer <pairingKey>`
- `X-GSM-Auth-Ts: <epochMs>`（允許時鐘誤差 `±120,000 ms`）
- `X-GSM-Auth-Nonce: <randomHexOrUuid>`（每個請求唯一，防止重放攻擊；PC 端保留週期 `260,000 ms`）
- `X-GSM-Auth-Sig: <lowercaseHexHmacSha256>`

簽章原文（Canonical String）格式（使用 `\n` 換行拼接）：
```text
<UPPERCASE_HTTP_METHOD>\n<PATH_WITH_QUERY>\n<TIMESTAMP_MS>\n<NONCE>
```
以 UTF-8 編碼的 `pairingKey` 作為密鑰對上述字串進行 HMAC-SHA256 運算並轉小寫 Hex（單元測試須與 `signAgentRequest()` 驗證完全一致）。

### 5.2 v1 複用端點清單

| 用途 | HTTP 端點 | 備註 |
| :--- | :--- | :--- |
| 探測連通與指紋 | `GET /api/v1/agent/ping` | 確認 `ok === true`、`protocol === "gsm-agent-v1"` 與 `fingerprint` |
| 取得主機與清單 | `GET /api/v1/agent/info` | 回傳主機資訊、`profiles`、`snapshots` 與 TOFU 指紋驗證 |
| 即時狀態與日誌流 | `GET /api/v1/events` | 訂閱 SSE：`init`、`snapshot`、`state`、`console`、`crash`、`profiles`、`heartbeat` |
| 開啟伺服器 | `POST /api/v1/servers/:id/start` | 觸發伺服器啟動流程 |
| 安全倒數關服 | `POST /api/v1/servers/:id/stop` | Payload：`{ countdownSec?, message? }` |
| 安全倒數重啟 | `POST /api/v1/servers/:id/restart` | Payload：`{ countdownSec?, message? }` |
| 立即世界存檔 | `POST /api/v1/servers/:id/save` | 觸發存檔指令 |
| 讀取歷史日誌 | `GET /api/v1/servers/:id/console?limit=200` | 進入後台頁面時預載近期日誌 |
| 執行後台指令 | `POST /api/v1/servers/:id/command` | Payload：`{ command }`，轉送給伺服器 `stdin` 或 RCON |

> **相容安全鎖定（Agent Security Lock）**：當 PC 端開啟「安全鎖定」時，僅封鎖新增設定檔、修改路徑／執行檔或遠端刪檔等高風險操作；`GSM Mobile` v1 所需的狀態檢視、開／關／重啟／存檔與後台指令執行皆**完整相容且正常運作**。

---

## 6. 外網／4G／5G 跨網路連線策略與資安原則

1. **首推方案 — Mesh VPN（Tailscale / ZeroTier / WireGuard）**：
   - 在手機與託管電腦安裝同一 VPN 虛擬區網，直接透過 VPN 分配的內網 IP（如 Tailscale `100.x.y.z:3456`）連線。
   - **優點**：點對點加密隧道、免路由器開 Port、可穿透 CGNAT 雙層 NAT。
2. **備選方案 — HTTPS 反向代理（Caddy / Nginx / Cloudflare Tunnel）**：
   - 若自架網域對外，應透過具備有效 TLS 憑證的 HTTPS 代理轉發至本機 `127.0.0.1:3456`。
3. **禁止直接裸露 HTTP Port 3456 至公網**：
   - **切勿**在路由器設定 Port Forwarding 將明文 HTTP `3456` 直接暴露於公網，以免遭受中間人攻擊、流量側錄或暴力嘗試。
4. **Android 網路安全設定（`network_security_config.xml`）**：
   - 明文 HTTP（`cleartextTrafficPermitted="true"`）**僅限縮於**區域網路與私有／CGNAT VPN 網段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`、`localhost`）。
   - 所有公開網域預設強制要求 HTTPS。

---

## 7. App 生命週期、省電與斷線重連策略

- **前景限時連線（Lifecycle-Aware SSE）**：
  - 僅在頁面處於前景（`repeatOnLifecycle(Lifecycle.State.STARTED)`）時開啟並維持 SSE 長連線，徹底避免背景常駐服務（Foreground Service）過度耗電。
  - App 退入背景時優雅關閉 SSE；切回前景時自動先拉取一次 `GET /api/v1/agent/info` 與近期 `console` 歷史補齊狀態，再重新接上 SSE。
- **重連與失敗鎖定（Backoff & Auth Guard）**：
  - 網路短暫中斷時採指數退避重連：`1s → 2s → 4s → ... → 上限 30s`。
  - 若遇到 `401` / `403` 或節點 **TOFU 指紋不符**，立即停止自動重試並標記為 `auth_failed`，於畫面提示使用者重新確認金鑰或指紋。

---

## 8. 分階段實作路線圖（Phase 10）

- **Stage 10.1：Android 專案骨架與協定通訊層（Core & Network）**
  - 建立 `apps/android/` Gradle 工程、Kotlin DTO、`HmacSigner`、`KeystoreVault`、`GsmApiClient`、`GsmSseClient`，並完成與 PC 端 `signAgentRequest` 完全一致的 JUnit + MockWebServer 單元測試。
- **Stage 10.2：節點配對與伺服器控制面板（Nodes & Controls UI）**
  - 完成新增／切換節點頁面（手動 IP / Port / 配對金鑰、TOFU 指紋首次確認對話框）與伺服器控制主頁（四態燈號、人數／延遲、開服／安全關服確認／重啟／存檔）。
- **Stage 10.3：即時後台主控台與指令互動（Live Console UI）**
  - 完成歷史日誌載入、SSE 即時日誌串流著色、自動捲動／暫停開關、關鍵字篩選，以及指令輸入列、近期指令紀錄與快捷指令按鈕。
- **Stage 10.4：雙語完善、配對體驗優化與打包（Polish & Release APK）**
  - 完成繁中／英文雙語切換，評估於桌面端／Agent 加入「配對 QR Code」讓手機一掃即連、可選區網自動探測，並建立簽章 Release APK 發布流程。
