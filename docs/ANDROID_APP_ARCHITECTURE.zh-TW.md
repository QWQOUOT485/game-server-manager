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

`GSM Mobile` 直接複用現有的 **`@gsm/agent-protocol` (`gsm-agent-v1`)**，並於 PC 端透過**向後相容的可選內建自簽 HTTPS 與純 HMAC 簽章驗證**安全對外直連，手機端免裝 VPN App、免購買網域與第三方中繼服務。

```mermaid
flowchart LR
  Mobile["Android App (GSM Mobile)"] -->|"HTTPS (Self-Signed TLS + TOFU Cert Pinning) + HMAC-SHA256 + SSE"| Net["Direct Connection (Home LAN Wi-Fi or WAN Public IP / DDNS via Router Port Forwarding)"]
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
        │       │   │   ├── KeystoreVault.kt    # Android Keystore 加密與憑證／節點指紋存取
        │       │   │   └── TlsPinning.kt       # 客製 X509TrustManager + TOFU 憑證指紋嚴格比對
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

## 5. 向後相容強化 `gsm-agent-v1` 協定（可選自簽 HTTPS + 純 HMAC）

為了讓外網直連在免 VPN 的前提下仍具備完整傳輸加密與防竊聽能力，我們在完全相容現有 [`AgentServer.ts`](../packages/agent-protocol/src/AgentServer.ts) 的前提下進行輕量強化。

### 5.1 PC 端（`AgentServer.ts`）強化設計
- **可選內建 HTTPS 模式（`AGENT_TLS_ENABLED=true`，預設 `false`）**：與現有區網 Desktop ↔ Agent 100% 向後相容；開啟後自動生成並持久化自簽憑證（`data/agent-tls.crt` + `data/agent-tls.key`，ECDSA P-256 或 RSA 2048 含有效 SAN），並於 `/api/v1/agent/ping` 與介面顯示憑證 SHA-256 指紋（`tlsFingerprint`）。
- **純 HMAC 驗證（不傳明文 Bearer）**：僅攜帶 HMAC 簽章標頭即可通過驗證，無須傳送 `Authorization: Bearer <pairingKey>`，配對金鑰永不在網路上傳輸。
- **保留原有防護**：完整相容「安全鎖定（Agent Security Lock）」與暴力試誤鎖定（連續失敗 5 次鎖 60 秒）。

### 5.2 請求認證與 HMAC-SHA256 簽章規範
Android 端受保護請求攜帶以下簽章標頭（免帶明文 Bearer）：
- `X-GSM-Auth-Ts: <epochMs>`（允許時鐘誤差 `±120,000 ms`）
- `X-GSM-Auth-Nonce: <randomHexOrUuid>`（每個請求唯一，防止重放攻擊；PC 端保留週期 `260,000 ms`）
- `X-GSM-Auth-Sig: <lowercaseHexHmacSha256>`

簽章原文（Canonical String）格式（使用 `\n` 換行拼接）：
```text
<UPPERCASE_HTTP_METHOD>\n<PATH_WITH_QUERY>\n<TIMESTAMP_MS>\n<NONCE>
```
以 UTF-8 編碼的 `pairingKey` 作為密鑰對上述字串進行 HMAC-SHA256 運算並轉小寫 Hex（單元測試須與 `signAgentRequest()` 驗證完全一致）。

### 5.3 Android 端憑證鎖定與雙位址切換
- **嚴格 TOFU 憑證指紋驗證（`TlsPinning.kt`）**：客製 OkHttp `X509TrustManager` + `HostnameVerifier`，**嚴格比對伺服器葉憑證 SHA-256 指紋與首次配對鎖定的 `tlsFingerprint`**，絕非盲目信任所有自簽憑證。
- **加密儲存**：`KeystoreVault` 透過 Android Keystore 加密保存 `pairingKey`、`tlsFingerprint` 與 `nodeFingerprint`。
- **雙位址自動切換**：單一節點可同時設定區網位址（如 `192.168.x.x:3456`）與外網位址（如 `https://公網IP或DDNS:3456`），切換 Wi-Fi 與 4G/5G 時自動探測並無縫切換。

### 5.4 v1 複用端點清單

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

## 6. 免 VPN 外網直連策略與資安原則（Direct WAN HTTPS）

預設推薦 **「家裡 Wi-Fi 區網直連 + 出門 4G/5G 公網 IP / DDNS HTTPS 直連」**，手機完全不需安裝 VPN 或依賴第三方中轉服務：

1. **三步驟完成外網直連**：
   - **步驟一**：於 PC 端 `GSM Desktop` 或 `GSM Agent` 開啟內建 HTTPS 模式（`AGENT_TLS_ENABLED=true`），系統自動產生自簽憑證並顯示 `tlsFingerprint`。
   - **步驟二**：在家中路由器設定一組 TCP Port Forwarding 轉發至託管電腦的 `3456`（若為浮動公網 IPv4，可選配免費 DDNS）。
   - **步驟三**：手機輸入 `https://<公網IP或DDNS>:<Port>`（可一併填入區網備用位址）與 16 碼配對金鑰，首次連線確認畫面顯示的憑證指紋與電腦端一致（TOFU 鎖定）。
2. **禁止裸露明文 HTTP Port 3456 至公網**：未啟用 HTTPS 時**切勿**透過 Port Forwarding 直接對外開放 `3456`。
3. **Android 網路安全設定（`network_security_config.xml`）**：
   - 明文 HTTP **僅限**區網私有網段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`localhost`）。
   - 所有外網連線一律強制 HTTPS（自簽憑證指紋鎖定或反向代理標準 TLS）。
4. **無真實公網 IP（CGNAT）時的備案**：若寬頻業者為雙層 NAT 無法 Port Forwarding，仍可改用 Cloudflare Tunnel 或 Tailscale / WireGuard VPN。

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

- **Stage 10.0：PC 端 `AgentServer` 自簽 HTTPS 與純 HMAC 強化（前置準備）**
  - 實作可選 HTTPS 模式（`AGENT_TLS_ENABLED`）、自動生成與持久化自簽憑證（暴露 `tlsFingerprint`）、免傳明文 Bearer 的純 HMAC 驗證、Desktop / Agent 介面開關與指紋顯示，並補齊 Vitest 測試。
- **Stage 10.1：Android 專案骨架與協定通訊層（Core & Network）**
  - 建立 `apps/android/` Gradle 工程、Kotlin DTO、`HmacSigner`、`TlsPinning`（TOFU 憑證指紋嚴格驗證）、`KeystoreVault`、`GsmApiClient`、`GsmSseClient`，並完成與 PC 端 `signAgentRequest` 完全一致的 JUnit + MockWebServer 單元測試。
- **Stage 10.2：節點配對、雙位址切換與伺服器控制面板（Nodes & Controls UI）**
  - 完成新增／切換節點頁面（LAN + WAN 公網 IP/DDNS 雙位址自動切換、配對金鑰、TOFU 憑證／節點指紋確認）與伺服器控制主頁（四態燈號、人數／延遲、開服／安全關服確認／重啟／存檔）。
- **Stage 10.3：即時後台主控台與指令互動（Live Console UI）**
  - 完成歷史日誌載入、SSE 即時日誌串流著色、自動捲動／暫停開關、關鍵字篩選，以及指令輸入列、近期指令紀錄與快捷指令按鈕。
- **Stage 10.4：雙語完善、配對體驗優化與打包（Polish & Release APK）**
  - 完成繁中／英文雙語切換，評估於桌面端／Agent 加入「配對 QR Code」讓手機一掃即連、可選區網自動探測，並建立簽章 Release APK 發布流程。
