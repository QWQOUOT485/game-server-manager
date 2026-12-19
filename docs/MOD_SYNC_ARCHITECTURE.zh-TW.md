# Universal Remote Mod Upload & Visual Player Mod Sync Architecture

[English](./MOD_SYNC_ARCHITECTURE.md) | **繁體中文**

本文件定義 **Phase 11** 的完整架構藍圖，目標是在不更動現有核心資安邊界的前提下，補齊：
1. **主控端（Master）跨遊戲遠端上傳與管理 Agent 電腦的模組**
2. **GSM 內建通用唯讀模組同步通道（雙軌混合下載：Modrinth CDN 優先 + GSM 主機兜底）**
3. **視覺化玩家同步小視窗（`apps/mod-sync` GUI）**

> [!NOTE]
> 本階段目前為架構規劃文件，尚未實作程式碼；所有 API、資料結構與 UI 細節可在開工前依需求微調。

---

## 1. 設計目標與核心原則

- **補齊 Master → Agent 遠端模組上傳**：解除目前 `apps/desktop/src/ipc.ts` 禁止對遠端機台上傳模組的限制，讓服主在主電腦就能直接拖曳或選檔安裝至 Agent 電腦的伺服器。
- **跨遊戲通用**：打破目前 `ServerFilesManager` 寫死僅掃描 Minecraft `mods/*.jar` 的限制，支援多遊戲預設路徑與副檔名，並允許自訂相對目錄。
- **不吃爆服主上傳頻寬**：採用「雙軌混合下載」，公開模組優先讓玩家直接從 **Modrinth 官方 CDN** 下載；找不到的模組或設定檔才由 GSM 主機（或 Hub 透明代理 Agent）串流兜底。
- **資安權限徹底隔離**：玩家端使用各伺服器獨立的唯讀 **`syncToken`**，絕不共用管理員的 `AGENT_PAIRING_KEY`；自簽 HTTPS 沿用既有的 TOFU 憑證指紋驗證。
- **非破壞性同步**：玩家端只移除「先前由 GSM 同步下來、但服主已移除／停用」的檔案，絕不誤刪玩家自己安裝的小地圖、光影或客戶端優化模組。

---

## 2. 系統拓樸圖

```mermaid
flowchart LR
  subgraph Master["主控電腦（GSM Master Desktop / Hub）"]
    UI["模組管理 UI<br/>(上傳 / 三態標籤 / 邀請碼)"]
    SyncAPI["唯讀同步端點<br/>/sync/v1/:profileId/*"]
    HashCache["Modrinth SHA-512<br/>反查快取"]
  end

  subgraph Agent["遠端開服電腦（GSM Agent Node）"]
    UploadAPI["管理上傳端點<br/>POST /api/v1/servers/:id/mods/upload"]
    AgentMods["本機伺服器模組目錄<br/>+ Metadata 解析"]
  end

  subgraph CDN["外部公開資源"]
    Modrinth["Modrinth API / CDN<br/>(SHA-512 批次反查)"]
  end

  subgraph Player["玩家電腦（GSM ModSync 小視窗 GUI）"]
    SyncUI["視覺化差異預覽<br/>🟢新增 🟡更新 🔴移除 ⭐選裝 ⚪保留"]
    State["本機 .gsm-sync-state.json<br/>+ 遊戲／模組資料夾"]
  end

  UI -- "HMAC-SHA256 簽章上傳 / 管理" --> UploadAPI
  UploadAPI --> AgentMods
  AgentMods -- "清單與檔案串流代理" --> SyncAPI
  UI --> SyncAPI
  HashCache <--> Modrinth
  SyncAPI --> HashCache
  SyncUI -- "唯讀 Sync Token + TOFU TLS 指紋" --> SyncAPI
  SyncUI -- "優先：官方 CDN 直抓 + SHA-256 校驗" --> Modrinth
  SyncUI -- "兜底：主機／Hub 串流下載" --> SyncAPI
  SyncUI <--> State
```

---

## 3. 四大核心機制詳解

### 3.1 跨遊戲通用模組管理與 Master → Agent 遠端上傳

#### 各遊戲預設模組路徑與副檔名對照表

| 遊戲適配器 | 預設相對路徑 | 預設副檔名 | 元資料解析支援 |
| :--- | :--- | :--- | :--- |
| `minecraft` | `mods` | `.jar` | `fabric.mod.json`、`META-INF/mods.toml`、`META-INF/neoforge.mods.toml` |
| `palworld` | `Pal/Content/Paks` | `.pak` | 檔名／大小／修改時間 |
| `valheim` | `BepInEx/plugins` | `.dll` | 檔名／大小／修改時間 |
| `factorio` | `mods` | `.zip` | `info.json`（`name` / `version`） |
| `7dtd` | `Mods` | `*`（資料夾或壓縮檔） | 檔名／大小／修改時間 |
| `terraria` / `satisfactory` / `generic` | 使用者自訂相對路徑 | 使用者自訂副檔名（支援多選） | 檔名／大小／修改時間 |

> 伺服器 Profile 內可新增選填 `modSettings: { relativeDir?: string; allowedExtensions?: string[]; syncConfigDirs?: string[] }`，未設定時自動套用上表預設值。

#### Master → Agent 遠端上傳 API

- 新增管理端點：`POST /api/v1/servers/:id/mods/upload`
  - 驗證：沿用既有 **HMAC-SHA256 簽章 + timestamp/nonce 防重放**。
  - 安全防護：
    - 若節點啟用 **`securityLock`**，拒絕遠端寫入／上傳模組（回傳 `403`）。
    - 嚴格檔名淨化（禁止路徑穿越、`..`、斜線、隱藏系統檔）並限制必須位於該 Profile 的模組目錄內。
    - 檢查副檔名白名單與單檔大小上限（預設可設 `256 MB`，支援串流寫入避免吃滿記憶體）。
    - 強制校驗標頭 `X-GSM-SHA256`（或於回應回傳計算後的雜湊值），先寫入 `.tmp` 暫存檔，校驗成功後原子更名（atomic rename）至正式檔名，避免斷線產生損壞模組。
- 桌面端 UI：在「設定與模組」分頁開放遠端 Agent 伺服器使用「選擇檔案／拖曳上傳模組」，並顯示上傳進度條與結果摘要。

---

### 3.2 版本辨識與差異比對（Metadata + SHA-256）

同步引擎採用雙層識別，兼具「跨遊戲 100% 精準」與「友善人類可讀顯示」：

1. **精準更新判斷（全遊戲通用）→ `SHA-256` 內容雜湊**
   - 即使兩個檔案名稱完全相同，只要內容差 1 byte，雜湊值即不同，小視窗便會判定為需要更新。
   - 雜湊與內容完全相同的檔案直接略過，達成真正增量同步。
2. **名稱與版本號顯示（支援時自動解析）**
   - **Minecraft（`.jar`）**：解析 `.jar` 壓縮檔內的 `fabric.mod.json`（Fabric / Quilt）、`META-INF/mods.toml`（Forge）或 `META-INF/neoforge.mods.toml`（NeoForge），取出 `modId`、`displayName`、`version`。
   - **Factorio（`.zip`）**：解析 `info.json` 的 `name` 與 `version`。
   - **其他遊戲**：退回顯示檔名、檔案大小與最後修改時間。
   - 若本機與伺服器端存在**相同 `modId` 但雜湊不同／檔名不同**，視覺化清單會將其合併顯示為單一 **「🟡 更新：`舊版 → 新版`」** 條目，並在下載新版後自動移除舊版檔案。

---

### 3.3 「僅伺服器端（Server-Only）」偵測與三態分發標籤

採「自動提示 + 服主手動覆寫」雙重機制，確保不會把伺服器專用管理模組錯傳給玩家：

1. **自動偵測提示（減少手動勾選）**
   - **Fabric / Quilt**：讀取 `fabric.mod.json` 中的 `"environment": "server"`。
   - **Forge / NeoForge**：檢查 `mods.toml` / `neoforge.mods.toml` 中是否有 `side="SERVER"` 且未要求客戶端載入的相依提示。
   - **Modrinth API 反查（選配、免登入）**：檢查回傳的 `client_side === "unsupported"` 欄位。
   - 自動偵測僅作為「建議標籤」提示服主，避免誤判。
2. **服主三態分發標籤（全遊戲通用，最終以服主為準）**
   - 於伺服器資料中保存一份輕量中繼設定（例如 `gsm-mod-meta.json` 或 Profile 內對應欄位），讓服主可在 GSM 介面直接為每顆檔案切換：
     - 🌐 **`required`（必須同步，預設）**：所有玩家預設必裝。
     - 🖥️ **`server-only`（僅伺服器端）**：**完全排除**於玩家 `manifest.json` 之外，不會下載也不會暴露給玩家。
     - ⭐ **`optional`（玩家可選）**：出現在玩家小視窗中，預設可依服主設定決定是否預勾選，讓玩家自行決定是否安裝（如小地圖、HUD、音效或光影）。

---

### 3.4 雙軌混合下載與資安隔離

#### 雙軌下載策略

1. **第一順位：Modrinth 官方 CDN 直抓**
   - GSM 在背景掃描模組（並快取結果於 `data/mod-hash-cache.json`，以 `sha512` 為鍵避免重複呼叫 API）時，透過 Modrinth 公開端點 `POST https://api.modrinth.com/v2/version_files` 批次反查（免 API Key）。
   - 若命中完全相同的檔案，便將官方 `url`（CDN 下載網址）與 `projectId` / `versionNumber` 寫入 `manifest.json`。
   - 玩家同步時直接從 Modrinth CDN 下載，下載完成後**仍強制驗證 `SHA-256`**，確保檔案未被竄改，同時讓服主家裡的上傳頻寬接近零負擔。
2. **第二順位：GSM 主機串流兜底（全遊戲通用）**
   - 未命中 Modrinth 的檔案（例如 CurseForge 獨佔模組、自製／魔改模組、Palworld `.pak`、Valheim `.dll`、或伺服器要同步的 `config/` 檔案），改走 `GET /sync/v1/:profileId/files/:sha256` 由 GSM 主機串流傳送。
   - 若該伺服器位於 **Agent 電腦**，主電腦 Hub 會透明將請求轉發至 Agent 並直接串流回傳，對外依然只需開放主電腦原本的單一連接埠（例如 HTTPS `3456`），無需額外開 Port。

#### 唯讀同步端點與資安邊界

- **獨立 `syncToken`**：每個伺服器各自可啟用／停用模組同步，並產生專屬的高強度隨機 **唯讀 `syncToken`**（可隨時一鍵重設使舊邀請碼失效）。
  - 該 Token **僅允許**存取以下唯讀端點：
    - `GET /sync/v1/:profileId/manifest.json`（回傳允許分發的檔案清單、雜湊、版本、`required`/`optional` 標籤與 CDN 網址）
    - `GET /sync/v1/:profileId/files/:sha256`（僅允許下載存在於目前 `manifest.json` 且非 `server-only` 的檔案，並以串流輸出與嚴格頻率限制保護）
  - **絕對禁止**使用 `syncToken` 存取任何 `/api/v1/*` 管理端點（開關服、Console、上傳、刪檔、讀取日誌或 `.env`）。
- **玩家同步邀請碼（Invite Code）**：
  - 由 GSM 主控端一鍵複製，內容為 Base64URL 編碼的 JSON 物件（含易辨識前綴如 `GSM-SYNC:`）：
    ```json
    {
      "v": 1,
      "name": "Cobblemon 生存服",
      "url": "https://example.ddns.net:3456",
      "profileId": "cobblemon-602",
      "token": "<read-only-sync-token>",
      "tlsFingerprint": "<optional-sha256-cert-pin>"
    }
    ```
  - 連線若採用自簽 HTTPS，同步小視窗嚴格執行 **TOFU 憑證指紋鎖定**（與 `GSM Mobile` 一致）。
- **玩家端非破壞性狀態檔（`.gsm-sync-state.json`）**：
  - 儲存於玩家指定的目標目錄內，記錄「所有由 GSM 同步器下載安裝的檔案清單與最後一次雜湊值」。
  - 執行同步刪除時，只會刪除「紀錄在 `.gsm-sync-state.json` 中、且已從伺服器清單移除／停用」的檔案；玩家手動放進資料夾的第三方模組不會被觸碰。

---

## 4. 視覺化玩家同步小視窗（`apps/mod-sync`）UX 設計

打造一個極簡、免安裝、零管理權限的獨立桌面小視窗（`GSM-ModSync-<ver>-win-x64.zip`），讓完全不想開命令提示字元的親友也能輕鬆更新模組：

1. **極簡雙語介面（`繁中 / EN`）**：
   - 支援記住多個伺服器的同步碼，切換即可檢查不同伺服器。
   - 選擇遊戲／模組資料夾（支援手動瀏覽或拖曳資料夾）。
2. **視覺化差異預覽清單（檢查更新後呈現）**：
   - 🟢 **新增**：伺服器新增、本機缺少的模組
   - 🟡 **更新**：同 `modId` 或內容雜湊不同的模組（如 `1.6.0 → 1.6.1`）
   - 🔴 **移除**：服主已刪除／停用、且先前由 GSM 同步的模組
   - ⭐ **可選模組**：附帶勾選框讓玩家自由選擇是否安裝／移除
   - ⚪ **玩家自裝（保留）**：不在同步紀錄內且伺服器沒有的本機檔案，明確標示「不會刪除」
3. **下載與容錯體驗**：
   - 併發下載進度條與即時速率，並在每列顯示來源標籤（`[CDN]` 或 `[Host]`）。
   - 下載完成後進行 `SHA-256` 校驗；校驗失敗自動重試或退回主機兜底。
   - 若偵測到遊戲正在執行中導致 Windows 鎖定 `.jar` / `.dll` 檔案，彈出友善提示請玩家先關閉遊戲後再套用（避免覆寫失敗或毀損）。
4. **進階 CLI 模式（`--headless`）**：
   - 同一支執行檔預留 `--headless --profile <name>` 參數，方便進階玩家綁定 Prism Launcher / MultiMC 的「啟動前指令」，達成每次開遊戲自動靜默同步。

---

## 5. 分階段實作計畫（Phase 11 Roadmap）

- **Stage 11.1：跨遊戲通用模組管理 & Master → Agent 遠端上傳**
  - 擴充 `ServerFilesManager` 支援跨遊戲預設目錄／副檔名與 `modSettings` 自訂。
  - 新增輕量壓縮檔元資料解析器（Minecraft `fabric.mod.json` / `mods.toml`、Factorio `info.json`）與 `SHA-256` 雜湊計算。
  - 於 `@gsm/agent-protocol` 新增 `POST /api/v1/servers/:id/mods/upload`（HMAC、大小上限、暫存原子寫入、`securityLock` 防護）。
  - 解除桌面端 `ipc.ts` 遠端限制，支援在「設定與模組」分頁直接對 Agent 電腦拖曳／選檔上傳模組。

- **Stage 11.2：唯讀同步端點、三態標籤與 Modrinth CDN 反查快取**
  - 新增各伺服器獨立的 `syncToken` 生成／重設與 `required` / `server-only` / `optional` 三態分發標籤（含自動偵測提示）。
  - 實作 `GET /sync/v1/:profileId/manifest.json` 與 `GET /sync/v1/:profileId/files/:sha256`（嚴格權限隔離與限流）。
  - 加入 Modrinth `SHA-512` 批次反查與本地快取，並實作 Master Hub 對 Agent 同步清單與檔案的透明串流中繼。
  - 桌面端新增「玩家模組同步」設定面板與一鍵複製 `GSM-SYNC:` 邀請碼。

- **Stage 11.3：視覺化玩家同步小視窗（`apps/mod-sync`）**
  - 建立極簡獨立 GUI 應用（支援 `繁中 / EN`、多伺服器切換、TOFU 憑證指紋鎖定）。
  - 實作差異比對引擎、視覺化狀態列表（新增／更新／移除／選裝／保留）、`.gsm-sync-state.json` 非破壞性狀態追蹤。
  - 實作雙軌下載器（Modrinth CDN 優先、失敗自動回退 GSM 主機、`SHA-256` 校驗與檔案鎖定偵測）與 `--headless` CLI 預留介面。

- **Stage 11.4：Discord 模組更新通知、測試與封裝整合**
  - 選配：服主在 GSM 完成模組變動後，可一鍵發送「📦 模組更新清單」Embed 至 Discord 公告頻道（含新增／更新／移除摘要與邀請碼提示）。
  - 補齊 Vitest 單元與整合測試（遠端上傳安全性、權限隔離、Modrinth 快取、非破壞性同步、雙語字典一致性）。
  - 整合 `scripts/package-desktop.mjs` 與 `scripts/release.mjs`，產出 `GSM-ModSync-<ver>-win-x64.zip`。
