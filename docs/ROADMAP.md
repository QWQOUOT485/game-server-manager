# 開發路線圖（Roadmap）

本專案採分階段交付，每個階段結束皆可獨立執行與驗證，優先把 **Minecraft / Cobblemon 伺服器可用性** 與 **通用多遊戲底座** 做到穩定好用。

---

## Phase 1：核心引擎與遊戲適配器（Core + Adapters）
**目標**：建立穩定、通用、經過單元測試的後端控制底座。

- [x] 建立 `@gsm/core`：
  - [x] `ConfigLoader`：載入並驗證 `profiles/*.json` 與 `.env` 機密引用。
  - [x] `EventBus`：強型別事件匯流排。
  - [x] `StateMachine`：統一四態狀態機（`offline` / `starting` / `online` / `closing`）與異常崩潰判定。
  - [x] `ProcessRunner`：安全的子程序啟動、`stdin`/`stdout` UTF-8 串流、日誌環形緩衝區、防重複啟動鎖。
  - [x] `MetricsProbe`：追蹤託管遊戲進程 CPU、記憶體與運行時間。
  - [x] `CrashGuard`：統一異常捕捉與診斷紀錄（`crash-logs/`）。
- [x] 建立 `@gsm/adapters`：
  - [x] `MinecraftAdapter`（首發主力）：
    - Java 子程序啟動（完整支援 `d:\pokemone\sever` 內建 JRE 與自訂 JVM 參數）
    - TCP `25565` Server List Ping（原生解析狀態、版本、MOTD、線上人數與玩家清單）
    - 主控台解析（精準偵測 `Done (...)!`、玩家進出、存檔完成）
    - 安全倒數關服（`say` → `save-all flush` → `stop`）與熱備份鉤子（`save-off` / `save-on`）
    - 可選 RCON 客戶端（外部啟動備援）
  - [x] `PalworldAdapter`：移植舊版 `palworld-status` 的 UDP 偵測與 REST API 控制。
  - [x] `GenericAdapter`：通用執行檔啟動 + TCP/UDP Port 探測。

---

## Phase 2：桌面管理 App（Electron Desktop App）
**目標**：完全取代 PowerShell 黑框選單與 PM2，提供順手的 Windows 桌面操作體驗。

- [x] 建立 `@gsm/desktop`（Electron + TypeScript）：
  - [x] **主控儀表板**：多伺服器 Profile 切換、一鍵開服 / 倒數關服（自訂秒數與廣播詞）/ 重啟 / 立即存檔。
  - [x] **即時主控台（Console）**：即時日誌串流、等級著色（INFO / WARN / ERROR / SYSTEM）、關鍵字篩選、快捷指令按鈕與指令歷史（↑↓）。
  - [x] **即時資源卡片**：四態狀態燈、線上玩家名單、CPU / RAM 佔用與開機時長。
  - [x] **系統匣常駐（System Tray）**：關閉視窗縮至右下角、右鍵快速查看狀態/存檔/關服、防誤關保護彈窗。
  - [x] **Windows 開機自啟開關**：使用 Electron 原生 `app.setLoginItemSettings`，擺脫 PM2 設定繁瑣問題。
  - [x] **圖形化設定中心**：編輯 Profile（路徑、記憶體、Port、啟動參數）與機器人/網頁開關。
- [x] 建立 `@gsm/headless`：純無介面 CLI 入口，與桌面端共用同一份設定與核心。

---

## Phase 3：通用 Discord 機器人 + 即時公開狀態網頁
**目標**：朋友隨時能看伺服器狀態，Discord 頻道與公告自動化且不再撞限速。

- [x] 建立 `@gsm/discord-bot`：
  - [x] 頻道名稱四態自動同步 + **Rate-Limit 冷卻合併佇列**。
  - [x] 通用化訊息格式（無特定遊戲寫死字詞、無多餘固定前綴）。
  - [x] Slash 指令：`/status`（查單一或所有伺服器狀態）、`/players`（查線上玩家）。
  - [x] 可選管理員指令：限定指定 Role/User ID 遠端執行存檔或倒數安全關服。
  - [x] 開服 / 倒數關服 / 異常崩潰自動公告 Embed 卡片。
- [x] 建立 `@gsm/status-web`：
  - [x] 唯讀 API（`GET /api/servers`、`GET /api/events` SSE 即時串流）。
  - [x] 深色極簡響應式狀態頁：完整呈現四態狀態（含啟動進度提示、關服剩餘秒數倒數與公告、線上玩家）。

---

## Phase 4：自動備份、排程與可選擴充
**目標**：把日常維運全面自動化，減少人工顧服負擔。

- [x] **世界備份管理（`BackupManager`）**：
  - [x] 一鍵熱備份壓縮（`.zip`）、關服前自動備份。
  - [x] 保留份數上限自動輪替清理、桌面端備份紀錄列表與一鍵開啟備份資料夾。
  - [x] 定時備份排程（Cron）。
- [x] **排程中心（`Scheduler`）**：
  - [x] 定時自動存檔、定時重啟（附自動倒數廣播）、定時伺服器公告。
- [x] **進階管理功能**：
  - [x] Minecraft 白名單 / OP / 封禁清單圖形化管理。
- [x] **獨立打包發布**：
  - [x] 打包為 Windows 可攜版單一 `.exe` 與免安裝資料夾（`npm run package:win`）。

> **備註**：AI 客服模組目前不列入實作排程，架構層已保留事件匯流排與介面擴充點，未來若有需要可作為獨立套件外掛加入。
