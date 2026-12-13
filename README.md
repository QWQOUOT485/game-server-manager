# Game Server Manager（通用遊戲伺服器桌面管理中心 & 狀態機器人）

一套**不綁定特定遊戲**的通用伺服器管理平台，提供 **Electron 桌面管理 App、安全開關服/存檔/熱備份、自動排程、玩家管理、對外即時狀態網頁，以及通用 Discord 狀態機器人**。

> **設計核心**：核心引擎與遊戲邏輯完全解耦。透過 **Profile 設定檔 + Game Adapter（遊戲適配器）**，同一套工具與機器人可以無縫管理 **Minecraft（Vanilla / Fabric / Forge / Cobblemon 等整合包）**、**Palworld**，以及未來任意自訂遊戲伺服器。

---

## 核心特色

- **通用多遊戲架構（Adapter + Profile）**
  - 內建 `minecraft`、`palworld`、`generic` 三種適配器。
  - 透過 `profiles/*.json` 管理多個伺服器設定檔，換遊戲或換整合包只需新增 Profile，不需改程式碼。
- **桌面管理 App（Electron + Windows 系統匣常駐）**
  - 一鍵**開服 / 倒數安全關服 / 重啟 / 立即存檔 / 世界備份**。
  - 內嵌 **即時主控台（Console）**、**可自訂分類／參數化／多行巨集快捷指令**、CPU/RAM 監控、**Minecraft 白名單/OP/封禁與線上玩家管理**、**排程自動化**與圖形化設定中心。
  - 關閉視窗自動縮小至系統匣背景執行；結束 App 時若伺服器仍在運行，會主動防護避免誤殺進程損檔。
- **雙運行模式（Desktop / Headless）**
  - 日常使用 `apps/desktop` 桌面介面；若移至無螢幕主機或 Linux VPS，可直接跑 `apps/headless` 純背景模式。
- **統一四態狀態機 + 即時推播**
  - 精準區分 `offline`（離線）/ `starting`（啟動載入中）/ `online`（運行中）/ `closing`（倒數關服中），即時同步到桌面端、公開狀態頁與 Discord。
- **通用 Discord 狀態機器人**
  - 頻道名稱四態自動同步，內建 **Rate-Limit 冷卻合併保護**（防止觸發 Discord 每 10 分鐘 2 次改名限制）。
  - 支援 Slash 指令（`/status`、`/players`、管理員 `/save` 與 `/shutdown`）、`@機器人` 狀態回覆，以及開服/關服/崩潰自動公告卡片。
- **對外唯讀狀態查詢網頁**
  - 提供給朋友查看的深色極簡狀態頁，支援 **SSE 即時推播**，清楚顯示多伺服器狀態、線上玩家與關服倒數。
- **安全熱備份與排程中心**
  - 支援 Minecraft 熱備份流程（`save-off` → `save-all flush` → `.zip` 壓縮 → `save-on`）、關服前自動備份、份數輪替清理，以及定時存檔/備份/重啟/全服公告。

---

## 快速開始

1. 安裝相依套件並編譯：
   ```powershell
   npm install
   npm run build
   ```
   > 若使用的是較新版 npm 且阻擋 `electron` 安裝腳本，請補跑一次 `node node_modules/electron/install.js`。
2. 複製 [`.env.example`](./.env.example) 為 `.env`（或啟動 App 後於「全域整合設定」填入 Discord Token 等設定）。
3. 複製 [`profiles/minecraft-cobblemon.example.json`](./profiles/minecraft-cobblemon.example.json)（或其它範例）為 `profiles/<你的id>.json`，或啟動 App 後於介面「＋ 新增」。
4. 雙擊專案根目錄的 [`啟動桌面管理中心.bat`](./啟動桌面管理中心.bat) 即可開啟桌面 App（或執行 `npm run dev:headless` 以無介面模式啟動）。
5. 打包成 Windows 獨立執行檔（免裝 Node.js 即可在其他電腦執行）：
   ```powershell
   npm run package:win
   ```
   產出會放在 `release/`（單一可攜版 `GameServerManager-<version>-portable.exe` 與免安裝資料夾 `win-unpacked/`）。首次執行會於 `.exe` 同層建立 `gsm-data/` 存放 `.env` 與 `profiles/`（若同層已有 `.env` 或 `profiles/` 則直接沿用）。

---

## Repo 結構（Monorepo）

```text
game-server-manager/
├── apps/
│   ├── desktop/
│   │   └── src/
│   │       ├── main.ts         # Electron 主程序、視窗與生命週期管理
│   │       ├── ipc.ts          # IPC 處理與設定/玩家/備份操作橋接
│   │       ├── tray.ts         # Windows 系統匣常駐選單與狀態燈
│   │       ├── trayIcon.ts     # 動態系統匣 PNG 圖示產生器
│   │       ├── preload.cjs     # contextBridge 安全 API 暴露層
│   │       └── renderer/       # 前端介面 (index.html, styles.css, js/*.js)
│   └── headless/               # 無介面背景執行入口（Core + Scheduler + Discord + Web）
├── packages/
│   ├── core/                   # 通用核心引擎（ServerManager, ProcessRunner, BackupManager, Scheduler, EventBus）
│   ├── adapters/               # 遊戲適配器（minecraft / palworld / generic + 共用網路探測）
│   ├── discord-bot/            # 通用 Discord 機器人（頻道同步 + Rate-limit 佇列 + Slash 指令）
│   └── status-web/             # 對外唯讀即時狀態網頁（HTTP API + SSE）
├── profiles/                   # 伺服器設定檔範本（實際本機設定檔不入版控）
├── tests/                      # Vitest 單元與整合測試
├── docs/
│   ├── ARCHITECTURE.md         # 系統架構、四態狀態機、Adapter 契約與設計決策
│   └── ROADMAP.md              # 開發里程碑與規劃
├── 啟動桌面管理中心.bat         # Windows 一鍵啟動腳本
├── .env.example                # 機密資訊範本（Discord Token、RCON/API 密碼等）
├── tsconfig.base.json          # 共用 TypeScript 嚴格編譯設定
└── package.json                # npm workspaces 根目錄設定
```

---

## 文件導覽

- 系統架構與介面設計：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- 開發里程碑與進度：[docs/ROADMAP.md](./docs/ROADMAP.md)
- 伺服器設定檔範本：
  - [Minecraft 範例（含 Cobblemon 整合包參數）](./profiles/minecraft-cobblemon.example.json)
  - [Palworld 範例](./profiles/palworld.example.json)
  - [通用自訂遊戲範例](./profiles/generic.example.json)
