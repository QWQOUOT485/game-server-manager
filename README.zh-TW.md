# Game Server Manager（通用遊戲伺服器桌面管理中心 & 狀態機器人）

[English](./README.md) | **繁體中文**

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Electron-TypeScript-3178C6?style=flat-square)

一套**不綁定特定遊戲**的通用伺服器管理平台，提供 **Electron 主控端 App、輕量接收器節點版（GSM Agent）、安全開關服/存檔/熱備份、自動排程、玩家管理、跨電腦原生遠端操控，以及通用 Discord 狀態機器人**。

> **設計核心**：核心引擎與遊戲邏輯完全解耦。透過 **Profile 設定檔 + Game Adapter（遊戲適配器）**，同一套工具與機器人可以無縫管理 **Minecraft（Vanilla / Fabric / Forge / Cobblemon 等整合包）**、**Palworld**、**Terraria**、**Valheim**、**Satisfactory**、**7 Days to Die**、**Factorio**，以及任意自訂遊戲伺服器。

---

## 核心特色

- **通用多遊戲架構（Adapter + Profile）**
  - 內建 `minecraft`、`palworld`、`terraria`、`valheim`、`satisfactory`、`7dtd`、`factorio`、`generic` 共 8 種適配器。
  - 透過 `profiles/*.json` 管理多個伺服器設定檔，換遊戲或換整合包只需新增 Profile，不需改程式碼。
- **全棧中英雙語（`English / 繁體中文`）**
  - 主控端與 GSM Agent 內建一鍵 `EN / 繁中` 即時切換（同步系統匣與對話框）；Discord 機器人支援原生雙語 Slash 指令說明與 `DISCORD_LOCALE` 設定。
- **資安強化（v0.5.4+）**
  - 子程序環境變數隔離、Master–Agent HMAC-SHA256 簽章防重放、16 碼配對金鑰、TOFU 主機指紋驗證、Agent 安全鎖定、Windows DPAPI 本機機密加密、Electron 沙盒／CSP 與更新器強制 SHA-256 + 防 Zip Slip。
- **Master-Agent 原生跨電腦主控（免瀏覽器）**
  - 主控端（`apps/desktop`）可透過「機台看板」配對並直接以原生主控台操控多台遠端電腦上的伺服器。
  - 輕量接收器節點（`apps/agent`）提供極簡琉璃介面、配對金鑰驗證（Bearer Token + 防爆破限流）、指定伺服器路徑、開關服與系統匣常駐。
- **桌面管理 App（Electron + Windows 系統匣常駐）**
  - 一鍵**開服 / 倒數安全關服 / 重啟 / 立即存檔 / 世界備份**。
  - 內嵌 **即時主控台（Console）**、**可自訂分類／參數化／多行巨集快捷指令**、CPU/RAM/延遲監控圖表、**Minecraft 白名單/OP/封禁與線上玩家管理**、**模組與 `server.properties` 管理**、**排程自動化**與圖形化設定中心。
  - 關閉視窗自動縮小至系統匣背景執行；結束 App 時若伺服器仍在運行，會主動防護避免誤殺進程損檔。
- **雙運行模式（Desktop / Headless）**
  - 日常使用 `apps/desktop` 桌面介面與 `apps/agent` 接收器節點；若移至無螢幕主機或 Linux VPS，可直接跑 `apps/headless` 純背景模式。
- **統一四態狀態機 + 即時推播**
  - 精準區分 `offline`（離線）/ `starting`（啟動載入中）/ `online`（運行中）/ `closing`（倒數關服中），即時同步到桌面端、遠端機台與 Discord。
- **通用 Discord 狀態機器人**
  - 頻道名稱四態自動同步（同時支援本機與跨電腦遠端伺服器），內建 **Rate-Limit 冷卻合併與重試保護**（防止觸發 Discord 每 10 分鐘 2 次改名限制）。
  - 支援 Slash 指令（`/status`、`/players`、`/stats`、`/start`、管理員 `/save` 與 `/shutdown`）、`@機器人` 狀態回覆，以及開服/關服/崩潰/資源異常自動公告卡片。
- **安全熱備份與排程中心**
  - 支援 Minecraft 熱備份流程（`save-off` → `save-all flush` → `.zip` 壓縮 → `save-on`）、關服前自動備份、份數輪替清理與定時存檔/備份/重啟/全服公告。未指定備份路徑時，會自動於 `gsm-data/backups/<profileId>` 建立專屬資料夾。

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
5. 打包成 Windows 綠色免安裝版（免裝 Node.js 即可在其他電腦執行）：
   ```powershell
   npm run package:win
   ```
   產出會放在 `release/master/win-unpacked/`（主控端）與 `release/agent/win-unpacked/`（接收器節點），並於 GitHub Releases 提供 `GameServerManager-<version>-win-x64.zip`、`GSM-Agent-<version>-win-x64.zip` 與 `SHA256SUMS.txt`。首次執行會於 `.exe` 同層建立 `gsm-data/` 存放 `.env`、`profiles/` 與預設 `backups/`（若同層已有 `.env` 或 `profiles/` 則直接沿用）。

---

## Repo 結構（Monorepo）

```text
game-server-manager/
├── apps/
│   ├── desktop/                # Electron 主控端（含機台看板、主控台、模組/設定/日誌中心、監控圖表）
│   ├── agent/                  # Electron 輕量接收器節點（配對金鑰、基本開關服、自動更新）
│   └── headless/               # 無介面背景執行入口（Core + Scheduler + AgentServer + Discord）
├── packages/
│   ├── core/                   # 通用核心引擎（ServerManager, ProcessRunner, BackupManager, Scheduler, AppUpdater, EventBus）
│   ├── adapters/               # 遊戲適配器（minecraft / palworld / steam / generic / lan 探索）
│   ├── agent-protocol/         # Master-Agent HTTP JSON + SSE 控制協定與配對管理
│   └── discord-bot/            # 通用 Discord 機器人（頻道同步 + Rate-limit 佇列 + Slash 指令）
├── profiles/                   # 伺服器設定檔範本（實際本機設定檔不入版控）
├── tests/                      # Vitest 單元與整合測試
├── docs/
│   ├── ARCHITECTURE.md         # 系統架構、四態狀態機、Adapter 契約與設計決策
│   ├── MASTER_AGENT_ARCHITECTURE.md # 跨電腦 Master-Agent 控制協定與架構設計
│   └── ROADMAP.md              # 開發里程碑與規劃
├── scripts/                    # 雙版本封裝與 GitHub Release 自動化腳本
├── 啟動桌面管理中心.bat         # Windows 一鍵啟動腳本
├── .env.example                # 機密與節點設定範本（Discord Token、Agent 埠號、RCON/API 密碼等）
├── tsconfig.base.json          # 共用 TypeScript 嚴格編譯設定
└── package.json                # npm workspaces 根目錄設定
```

---

## 文件導覽

- 系統架構與介面設計：[docs/ARCHITECTURE.zh-TW.md](./docs/ARCHITECTURE.zh-TW.md) | [English](./docs/ARCHITECTURE.md)
- 跨電腦 Master-Agent 架構：[docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md](./docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md) | [English](./docs/MASTER_AGENT_ARCHITECTURE.md)
- Android 原生遠端控制 App 架構（規劃中）：[docs/ANDROID_APP_ARCHITECTURE.zh-TW.md](./docs/ANDROID_APP_ARCHITECTURE.zh-TW.md) | [English](./docs/ANDROID_APP_ARCHITECTURE.md)
- 開發里程碑與進度：[docs/ROADMAP.zh-TW.md](./docs/ROADMAP.zh-TW.md) | [English](./docs/ROADMAP.md)
- 伺服器設定檔範本：
  - [Minecraft 範例（含 Cobblemon 整合包參數）](./profiles/minecraft-cobblemon.example.json)
  - [Palworld 範例](./profiles/palworld.example.json)
  - [通用自訂遊戲範例](./profiles/generic.example.json)

---

## 隱私與資料安全聲明

Game Server Manager 是一套**自架（Self-hosted）工具**，開發者**沒有**架設任何雲端後台、帳號系統或中轉伺服器。

- **不收集任何使用資料**：程式不包含任何統計或遙測回傳，你的伺服器資訊、後台日誌、指令、玩家名單與各種金鑰都**不會**傳送給開發者。
- **只在你自己的裝置之間直連**：主控端 ↔ Agent（以及規劃中的 Android App）都是透過你的區網或你自己的路由器**直接連線**，流量不會經過本專案的任何第三方伺服器。
- **機密資料只存在你的電腦**：配對金鑰、節點指紋（以及規劃中的 TLS 憑證）皆於本機生成；Windows 上 `.env` 內的敏感值（`DISCORD_TOKEN`、`AGENT_PAIRING_KEY`、RCON/REST 密碼）會以 DPAPI 加密保存。
- **程式僅有的對外連線**：
  - `api.github.com` / `github.com`：從本 Repo 的 GitHub Releases 檢查與下載更新（下載後以 `SHA256SUMS.txt` 校驗；可用 `AUTO_CHECK_UPDATES=false` 關閉自動檢查）。
  - `discord.com`：**僅在你自行啟用** Discord 機器人並填入自己的 Bot Token 時才會連線。
  - 你自己設定的遊戲伺服器（狀態探測、RCON、Palworld REST API）與 SteamCMD。
- **完全可稽核**：全部原始碼都公開在本 Repo，你可以自行檢查，或不使用預先打包的版本、直接從原始碼自行編譯。

> **使用者須自行留意**：請妥善保管配對金鑰，且切勿將未加密的 HTTP Port `3456` 直接對公網開放。

---

## AI 協作與開發聲明

本專案於開發過程中**搭配 AI 協作生成與輔助維護**：

- **分工方式**：由開發者主導需求定義、架構方向、實機測試、問題回報與最終審查；AI 協助進行程式碼撰寫、重構、安全審查、測試案例補齊與文件整理。
- **使用提醒**：雖然核心流程與功能均已通過自動化測試與實際環境驗證，但在正式部署前仍建議自行檢視本機設定檔（`profiles/*.json`）與機密設定（`.env`），並定期備份重要存檔資料。
