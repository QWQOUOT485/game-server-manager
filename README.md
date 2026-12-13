# Game Server Manager（通用遊戲伺服器桌面管理中心 & 狀態機器人）

一套**不綁定特定遊戲**的通用伺服器管理平台，將原本的 `palworld-status` 全面重構與模組化，提供 **桌面管理 App、安全開關服/存檔/熱備份、對外即時狀態網頁、以及通用 Discord 狀態機器人**。

> **設計核心**：核心引擎與遊戲邏輯完全解耦。透過 **Profile 設定檔 + Game Adapter（遊戲適配器）**，同一套工具與機器人可以無縫管理 **Minecraft（含 Fabric / Forge / Cobblemon 等整合包）**、**Palworld**，以及未來任意自訂遊戲伺服器。

---

## 核心特色

- **通用多遊戲架構（Adapter + Profile）**
  - 內建 `minecraft`（首發重點，完美相容 Cobblemon 6.0.2fix 科技版）、`palworld`、`generic` 三種適配器。
  - 透過 `profiles/*.json` 管理多個伺服器設定檔，換遊戲或換整合包只需新增 Profile，不需改程式碼。
- **桌面管理 App（Electron + Windows 系統匣常駐）**
  - 取代 PowerShell 黑框選單與 PM2 Windows Startup：一鍵**開服 / 倒數安全關服 / 重啟 / 立即存檔 / 世界備份**。
  - 內嵌 **即時主控台（Console）**、CPU/RAM 監控、線上玩家列表與圖形化設定中心。
  - 關閉視窗自動縮小至系統匣背景執行；結束 App 時若伺服器仍在運行，會主動防護避免誤殺進程損檔。
- **雙運行模式（Desktop / Headless）**
  - 日常使用 `apps/desktop` 桌面介面；若未來移至無螢幕主機或 Linux VPS，可直接跑 `apps/headless` 純背景模式。
- **統一四態狀態機 + 即時推播**
  - 精準區分 `offline`（離線）/ `starting`（啟動載入中）/ `online`（運行中）/ `closing`（倒數關服中），即時同步到桌面端、公開狀態頁與 Discord。
- **通用 Discord 狀態機器人（無硬編碼、無彩蛋前綴）**
  - 頻道名稱四態自動同步，內建 **Rate-Limit 冷卻合併保護**（防止觸發 Discord 每 10 分鐘 2 次改名限制）。
  - 支援 Slash 指令（`/status`、`/players`）、`@機器人` 狀態回覆，以及開服/關服/崩潰自動公告卡片。
- **對外唯讀狀態查詢網頁**
  - 提供給朋友查看的深色極簡狀態頁，支援 **SSE 即時推播**，清楚顯示多伺服器狀態、線上玩家與關服倒數。
- **安全備份與排程**
  - 支援 Minecraft 熱備份流程（`save-off` → `save-all flush` → 壓縮備份 → `save-on`）、關服前自動備份、定時備份與份數自動輪替。

> 本專案目前聚焦在**穩定、通用的伺服器管理、狀態同步與備份自動化**，暫不內建 AI 功能；核心事件匯流排（`EventBus`）已預留擴充點，未來可隨時以獨立外掛接入。

---

## Repo 結構（Monorepo）

```text
game-server-manager/
├── apps/
│   ├── desktop/            # Electron 桌面管理 App（視窗 UI + 系統匣 + 開機自啟）
│   └── headless/           # 無介面背景執行入口（純 Core + Discord + Status Web）
├── packages/
│   ├── core/               # 通用核心引擎（狀態機、程序託管、備份、排程、事件匯流排、設定載入）
│   ├── adapters/           # 遊戲適配器（minecraft / palworld / generic）
│   ├── discord-bot/        # 通用 Discord 機器人（頻道同步 + Rate-limit 保護 + 指令/公告）
│   └── status-web/         # 對外唯讀即時狀態網頁（HTTP API + SSE）
├── profiles/               # 伺服器設定檔範本（實際使用之私密/本機設定不入版控）
├── docs/
│   ├── ARCHITECTURE.md     # 系統架構、四態狀態機、Adapter 契約與設計決策
│   └── ROADMAP.md          # 分階段開發里程碑
├── .env.example            # 機密資訊範本（Discord Token、RCON/API 密碼等）
├── tsconfig.base.json      # 共用 TypeScript 嚴格編譯設定
└── package.json            # npm workspaces 根目錄設定
```

---

## 文件導覽

- 系統架構與介面設計：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- 開發里程碑與規劃：[docs/ROADMAP.md](./docs/ROADMAP.md)
- 伺服器設定檔範本：
  - [Minecraft / Cobblemon 範本](./profiles/minecraft-cobblemon.example.json)
  - [Palworld 範本](./profiles/palworld.example.json)
  - [通用自訂遊戲範本](./profiles/generic.example.json)
