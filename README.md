# Cobblemon Server Manager（方可夢伺服器桌面管理中心 + Discord AI 客服）

基於原本的 `palworld-status` 重構與全面升級，專為 **Minecraft 1.21.1 Fabric + Cobblemon（方可夢 6.0.2fix 科技版）** 私服打造的整合管理工具。

## 核心目標

將原本分散的「PowerShell 黑框選單 + Node 監控服務 + 靜態查詢頁 + Discord AI 客服」，升級為一套 **桌面應用程式（Desktop App）為核心** 的一體化管理平台：

- **開服 / 安全關服 / 重啟 / 手動存檔 / 世界備份** 全部可視化、一鍵操作，不再需要開黑框打指令。
- **即時主控台（Console）** 直接內嵌在桌面 App 中，能即時觀看伺服器日誌並下達 Minecraft 指令。
- **統一狀態機（離線 / 啟動中 / 運行中 / 關閉倒數中）** 即時同步至桌面 App、對外唯讀狀態頁、Discord 頻道名稱與 AI 客服。
- **Cobblemon 專屬本地 AI 客服**，讀取真實伺服器設定、Cobblemon 規則與線上玩家，搭配網搜回答寶可夢攻略與私服問題。

---

## 大框架架構

```text
┌─────────────────────────────────────────────────────────────────┐
│                    Electron 桌面管理端 (本機專用)                 │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────┐ │
│  │ 儀表板/開關服 │ │ 即時 Console │ │ 備份與排程    │ │ 設定中心 │ │
│  └──────┬──────┘ └──────┬───────┘ └──────┬───────┘ └────┬─────┘ │
│         └───────────────┴────────────────┴──────────────┘       │
│                         IPC / WebSocket                         │
├─────────────────────────────────────────────────────────────────┤
│                    Core Engine (Node.js 核心服務)                │
│  ┌──────────────────┐  ┌──────────────────┐  ┌────────────────┐ │
│  │ Process Manager  │  │ Status & Ping    │  │ Backup Manager │ │
│  │ - Java 子程序託管 │  │ - TCP 25565 Ping │  │ - save-all     │ │
│  │ - stdin 指令控制  │  │ - 四態狀態機      │  │ - 世界自動壓縮  │ │
│  │ - 安全倒數關服    │  │ - CPU/RAM 監控   │  │ - 保留份數輪替  │ │
│  └────────┬─────────┘  └────────┬─────────┘  └────────────────┘ │
│           │                     │                               │
│  ┌────────┴─────────┐  ┌────────┴─────────┐  ┌────────────────┐ │
│  │ Public Status    │  │ Discord Bot      │  │ AI Agent       │ │
│  │ - 唯讀查詢網頁    │  │ - 頻道狀態同步    │  │ - LM Studio/   │ │
│  │ - SSE 即時推送    │  │ - @ 客服回覆     │  │   OpenAI 相容   │ │
│  │ - 顯示倒數/人數  │  │ - 開關服公告通知  │  │ - Cobblemon工具 │ │
│  └──────────────────┘  └──────────────────┘  │ - Tavily 網搜   │ │
│                                              └────────────────┘ │
└─────────────────────────────────────────────────────────────────┘
                                 │
                                 ▼
              Minecraft 1.21.1 Fabric + Cobblemon Server
             (server.jar / server.properties / config/cobblemon)
```

---

## 相較於原本 `palworld-status` 的關鍵升級

| 面向 | 舊版（Palworld） | 新版（Cobblemon Manager） |
| :--- | :--- | :--- |
| **操作介面** | PowerShell 文字選單（`manage.ps1`） | **Electron 桌面 App** + Windows 系統匣常駐（縮到右下角背景執行） |
| **狀態偵測** | `netstat` 掃 UDP 8211 + `shutdown-state.json` 檔案輪詢 | **Minecraft Server List Ping (TCP 25565)** + 子程序狀態 + 事件即時推播 |
| **伺服器狀態** | 僅開 / 關 / 關閉中（前端網頁尚未顯示關閉中） | **四態狀態機**：`offline` / `starting`（載入模組中） / `online` / `closing`（倒數中） |
| **控制方式** | Palworld REST API | **直接託管 Java 子程序（stdin/stdout）**，可選支援 RCON；嚴格執行 `say` → `save-all` → `stop` 安全關服，杜絕強制殺進程損檔 |
| **存檔與備份** | 僅單次呼叫 `/api/save` | 一鍵手動存檔 + **世界自動備份壓縮**（支援定時排程與份數上限清理） |
| **AI 客服資料來源** | Palworld REST API 設定 | 讀取 `server.properties` + `config/cobblemon/main.json`（色違率、經驗倍率、等級上限等）+ 線上玩家名單 + 模組清單 + Tavily 網搜 |
| **語音控制** | 獨立腳本、強制依賴外部 SoX/Vosk | 改為**可選外掛模組**，由桌面 App 內建開關控制 |
| **崩潰防護** | 僅記錄 Node 崩潰 | 同時監控 App 與 Minecraft `crash-reports`，異常時可選發送 Discord 通知 |

---

## 分階段開發路線圖（Roadmap）

### Phase 1：核心引擎與安全控制（Core + Minecraft 整合）
- 建立模組化 Node.js 核心（`core/`）：
  - `serverProcess.js`：啟動/託管 `jre\bin\java.exe ... -jar server.jar nogui`，擷取 stdout 判定開服完成（`Done`）、玩家進出、錯誤訊息；透過 stdin 執行 `save-all`、`say`、`stop`。
  - `mcPing.js`：實作 Minecraft Server List Ping（TCP 25565），即時取得延遲、人數、版本、MOTD。
  - `stateManager.js`：統一四態狀態機（`offline` / `starting` / `online` / `closing`）與事件廣播。
  - `configReader.js`：安全解析 `server.properties` 與 `config/cobblemon/main.json`（自動過濾密碼類欄位，附帶中文說明對照表）。

### Phase 2：桌面管理 App（Desktop UI）
- 使用 **Electron + Vite（現代化深色儀表板介面）** 建立桌面 App：
  - **主控儀表板**：一鍵開服 / 倒數安全關服（可自訂秒數與廣播詞） / 重啟 / 立即存檔 / CPU 與記憶體即時監控。
  - **即時主控台（Console）**：即時日誌串流、關鍵字過濾、快捷指令列（`list`、`save-all`、`say`、`whitelist`）。
  - **系統匣常駐（System Tray）**：關閉視窗縮小至右下角，右鍵選單即可快速查看狀態與執行存檔/關服。
  - **設定中心**：圖形化編輯 `.env` 與常用設定（記憶體 `-Xms/-Xmx`、Discord 開關、AI 模型端點）。

### Phase 3：公開狀態頁 + Discord 機器人 + Cobblemon AI 客服
- **對外唯讀查詢網頁**：顯示即時四態狀態（含「啟動中」、「倒數幾秒關閉中」與公告）、線上人數與玩家清單、伺服器版本，使用 SSE 即時更新。
- **Discord 機器人**：
  - 頻道名稱四態自動同步（`🔴` / `🟠` / `🟢` / `🟡`）。
  - 可選開服/關服/崩潰自動公告通知。
  - `@機器人` 串接新版 **Cobblemon AI 客服**（支援 LM Studio / 任何 OpenAI 相容端點、Tool Calling、玩家短期記憶、Tavily 網搜）。

### Phase 4：自動備份、排程與進階擴充
- **世界備份系統**：關服前自動備份或定時備份 `world/`（先執行 `save-off` → `save-all flush` → 壓縮備份 → `save-on`），支援一鍵還原與自動清理舊檔。
- **排程中心**：定時重啟、定時廣播提醒。
- **可選模組**：重新整合離線語音控制（Vosk）、玩家白名單/OP 圖形化管理。

---

## 預計專案目錄結構

```text
cobblemon-server-manager/
├── src/
│   ├── main/           # Electron 主程序、系統匣、IPC 橋接
│   ├── renderer/       # 桌面 App 前端介面 (儀表板 / Console / 備份 / 設定)
│   ├── core/           # 伺服器程序託管、MC Ping、狀態機、備份引擎、設定讀取
│   ├── web/            # 對外唯讀狀態查詢網頁 & API
│   ├── discord/        # Discord 機器人 & 頻道狀態同步
│   └── ai/             # Cobblemon AI 客服 (LLM + Tools + 中文對照 + Tavily)
├── .env.example        # 環境變數範本（不含機密）
├── .gitignore
├── package.json
└── README.md
```
