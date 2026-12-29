# Game Server Manager（通用遊戲伺服器管理生態系）

[English](./README.md) | **繁體中文**

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Mobile%20PWA-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Stack-Rust%20%C2%B7%20Tauri%20v2%20%C2%B7%20WebView2-dea584?style=flat-square)
![i18n](https://img.shields.io/badge/Language-EN%20%7C%20%E7%B9%81%E4%B8%AD-10b981?style=flat-square)

一套**不綁定特定遊戲**的自架伺服器管理平台，由 **三個互補 App** 組成：

1. **`GSM Desktop`（主控端 / Master Control Center）**：主力 Windows 桌面管理中心，同時作為「中樞（Hub）」代理所有遠端電腦。
2. **`GSM Agent`（接收器節點 / Receiver Node）**：安裝在另一台遊戲主機的輕量節點程式。
3. **`GSM Mobile Web UI`（內建 HTML/PWA 手機網頁介面）**：直接由 `GSM Master` / `GSM Agent` 在 `3456` 埠內嵌提供，免裝 APK，iOS／Android 瀏覽器開網址即可控服並可加入主畫面。

```mermaid
flowchart LR
  Mobile["手機瀏覽器 / PWA (iOS & Android)"] -->|"HTTP(S) + HMAC-SHA256"| Master["GSM Master (Rust + Tauri v2, 約 13.2 MB)"]
  Master -->|"區網 HTTP(S) + HMAC-SHA256"| Agent["GSM Agent (Rust + Tauri v2, 約 12.5 MB)"]
  Master -->|"本機程序 / RCON"| LocalGames["主電腦遊戲伺服器"]
  Agent -->|"本機程序 / RCON"| RemoteGames["遠端電腦遊戲伺服器"]
```

> **設計核心**：核心引擎與遊戲邏輯完全解耦，透過 **設定檔 (`profiles/*.json`) + 8 種遊戲適配器**（`minecraft`、`palworld`、`terraria`、`valheim`、`satisfactory`、`7dtd`、`factorio`、`generic`），統一管理 Minecraft（Vanilla / Fabric / Forge / NeoForge / Paper 與各式整合包）、Palworld、Steam 伺服器與自訂執行檔。

---

## 三個 App 快速對照

| App | 下載檔案 | 裝在哪裡 | 核心定位與功能 |
| :--- | :--- | :--- | :--- |
| **GSM Desktop**（主控端） | `GameServerManager-<ver>-win-x64.zip`（exe 約 13.2 MB） | **主電腦**（Windows） | 完整管理本機＋遠端節點、主電腦中樞代理（`?scope=hub`）、即時控制台、玩家管理、模組與 `server.properties`、熱備份、跨機拉取日誌、監控圖表、排程、智慧維運、Discord 機器人、內建 HTTPS、內建手機 Web UI |
| **GSM Agent**（接收器節點） | `GSM-Agent-<ver>-win-x64.zip`（exe 約 12.5 MB） | **其他開服電腦**（Windows） | 輕量琉璃介面、16 碼配對金鑰、安全鎖定、指定伺服器路徑、基本開關服、可選 HTTPS、除錯日誌、內建手機 Web UI |
| **GSM Headless**（CLI） | `GSM-Headless-<ver>-win-x64.zip`（exe 約 9.6 MB） | **純後台主機** | 無視窗極輕量常駐節點（內建 DPAPI、排程、智慧維運與手機/Agent API） |
| **GSM Mobile Web UI**（PWA） | 內建於 Master 與 Agent（`http(s)://<IP>:3456/`） | **手機／平板瀏覽器** | 免裝 APK、支援 iOS 與 Android、純 JS HMAC-SHA256 簽章驗證、開服 / 安全關服確認 / 重啟 / 存檔、即時 SSE 控制台與快捷指令 |

---

## 1. GSM Desktop（主控端管理中心）

### 功能介紹
- **統一四態控服與即時控制台**：精準區分 `offline`（離線）/ `starting`（啟動中）/ `online`（運行中）/ `closing`（倒數關服中），提供關鍵字過濾、可自訂多行巨集快捷指令。
- **機台看板 & 手機中樞代理（Hub Mode）**：在主控端「機台看板」配對多台 `GSM Agent` 電腦後，主控端即可原生操控所有遠端電腦；手機端連上主電腦時，主電腦會自動把**本機 + 全部遠端電腦**的伺服器聚合給手機操作。
- **玩家、模組與設定中心**：Minecraft 線上玩家／白名單／OP／封禁管理、`server.properties` 圖形化編輯、`.jar` 模組啟停與刪除、跨電腦拉取最近 3 次開服日誌，以及系統除錯日誌（自動保留最近 5 次啟動紀錄並提供一鍵清除）。
- **安全熱備份、排程與智慧維運**：Minecraft 熱備份（`save-off` → `save-all flush` → `.zip` 壓縮 → `save-on`）、自動建立專屬備份資料夾（`gsm-data/backups/<profileId>`）、Cron 自動存檔／備份／重啟／公告、崩潰自動重啟、無人自動休眠、SteamCMD 更新與資源異常告警。
- **雙語 Discord 機器人**：支援 Slash 指令（`/status`、`/players`、`/stats`、`/start`、管理員 `/save` 與 `/shutdown`）、頻道名稱四態自動同步（含防改名限流佇列）與狀態通知卡片。
- **內建自簽 HTTPS 與自動更新**：可於「全域整合設定」一鍵啟用內建 HTTPS（`AGENT_TLS_ENABLED`）並複製 `TLS SHA-256` 指紋供手機外網免 VPN 直連；自動更新器強制驗證 `SHA256SUMS.txt` 並支援失敗自動回滾。

### 用法
1. 從 [GitHub Releases](https://github.com/QWQOUOT485/game-server-manager/releases/latest) 下載並解壓 `GameServerManager-<ver>-win-x64.zip`，執行 `Game Server Manager.exe`。
2. 點左上角 **「＋ 新增」** 建立本機伺服器設定檔。
3. *（選用）* 若有第二台電腦開服，至 **「機台看板」** 輸入該電腦的區網 IP 與配對金鑰。
4. *（選用）* 若要讓手機從外網免 VPN 連線，至 **「全域整合設定」** 勾選 **「啟用內建 HTTPS 加密」** 並儲存。
5. 有新版本時點左下角 **「檢查更新」** 即可自動升級並保留 `gsm-data`。

---

## 2. GSM Agent（輕量接收器節點）

### 功能介紹
- **專為副機／開服機打造**：介面極簡低耗能，無需在多台電腦都設定 Discord Bot 或重複維護主控設定。
- **16 碼配對金鑰與安全鎖定**：顯示大小寫皆可的 16 碼配對金鑰與節點指紋；勾選 **「安全鎖定」** 後，遠端主控端無法新增設定檔、更改啟動路徑／執行檔或刪除伺服器檔案。
- **獨立運行與雙端同步更新**：內建指定伺服器路徑、基本開關存檔重啟、系統除錯日誌清理與系統匣常駐；使用獨立的互斥鎖與更新日誌（`gsm-last-update-agent.log`），就算和主控端裝在同一台電腦同時按下更新也不會互相卡死。

### 用法
1. 在另一台電腦解壓 `GSM-Agent-<ver>-win-x64.zip` 並執行 `GSM Agent.exe`。
2. 點擊 **「＋ 指定伺服器路徑」** 選取該電腦上的伺服器資料夾、執行檔與參數。
3. 複製上方顯示的 **配對金鑰** 與 **區網 IP**，填回主電腦 `GSM Desktop` 的 **「機台看板」** 完成配對。
4. 路徑設定完成後，建議勾選右上角 **「安全鎖定」** 提升防護。

---

## 3. GSM Mobile Web UI（內建 HTML/PWA 手機介面）

已移除原本需要安裝 APK 的 Android 專案，改由 `GSM Master` 與 `GSM Agent` 內建提供響應式 **HTML5 PWA 手機控制網頁**。只需用手機瀏覽器開啟 `http://<電腦IP>:3456/`（開啟 HTTPS 時為 `https://<IP或DDNS>:3456/`）即可使用：

- **單節點中樞控制**：連上主電腦（Master）即可同時看到並操作本機與所有已配對 Agent 電腦的伺服器。
- **純 JS HMAC-SHA256 簽章驗證**：HTTP 區網與 HTTPS 外網皆可使用，絕不傳送明文配對金鑰。
- **可加入主畫面（PWA）**：支援 iOS Safari 與 Android Chrome「加入主畫面」獲得類原生體驗。
- **完整控服與即時控制台**：一鍵開啟 / 存檔 / 重啟 / 安全關服（含二次確認）、即時 SSE 控制台、關鍵字過濾與快捷指令（支援 `{placeholder}` 自動填入）。

---

## 重要提醒與常見注意事項

- **切勿將未加密的 HTTP Port `3456` 直接對公網開放**：若要開路由器 Port `3456` 給外網使用，務必先在主電腦開啟「內建 HTTPS」。
- **主電腦開啟 HTTPS 後，區網也是 HTTPS**：勾選 HTTPS 後，主電腦的 `3456` 埠會全面切換為 HTTPS，因此手機上的 **LAN URL** 也要改填 `https://<區網IP>:3456`。
- **在家連 Wi-Fi 測公網 IP 失敗（NAT Loopback 限制）**：多數家用分享器不支援從內網連自己的公網 IP，測試 **WAN URL** 時請先切到 **4G/5G 行動網路**；平常兩欄都填好就會自動切換。
- **遇到 CGNAT（無真實公網 IPv4）**：若中華電信／第四台配發給路由器的 WAN IP 與查到的公網 IP 不同，表示處於 CGNAT 下無法轉發 Port，建議改用 **Cloudflare Tunnel** 或 **Tailscale / WireGuard VPN**。
- **中樞模式只需暴露主電腦**：建議把副機（Agent）留在純區網內並開啟「安全鎖定」，只由主電腦對手機提供服務，安全性最高。
- **手機端 OTA 原地升級**：手機 App 內建更新會檢查 APK 簽章一致性（官方 Release 彼此可直接原地覆蓋升級；若從舊版不同簽章切換，移除重裝一次即可，之後便能持續 OTA 升級）。
- **機密檔案切勿外流**：`.env`、`gsm-data/`、`/data/` 與私人 `profiles/*.json` 含金鑰與 Token，已由 `.gitignore` 排除，請勿手動上傳公開。

---

## 從原始碼自行建置

### Rust + Tauri v2（推薦：單一執行檔約 13 MB，零 Electron 依賴）
```powershell
cd rust
cargo test --workspace
cargo build --release --workspace
cd ..
node scripts/package-rust.mjs --skip-build   # 封裝至 release-rust/
```

### 前端與測試檢查
```powershell
npm install
npm test
```

---

## Repo 結構（Monorepo）

```text
game-server-manager/
├── apps/
│   ├── desktop/                # Electron 主控端（含中樞代理、機台看板、主控台、模組/設定/日誌中心、監控圖表）
│   ├── agent/                  # Electron 輕量接收器節點（配對金鑰、安全鎖定、基本開關服、獨立自動更新）
│   ├── android/                # 原生 Kotlin + Jetpack Compose Android 手機端 App（GSM Mobile）
│   └── headless/               # 無介面背景執行入口（Core + Scheduler + AgentServer + Discord）
├── packages/
│   ├── core/                   # 通用核心引擎（ServerManager, ProcessRunner, BackupManager, Scheduler, AppUpdater, i18n）
│   ├── adapters/               # 遊戲適配器（minecraft / palworld / steam / generic / lan 探索）
│   ├── agent-protocol/         # Master-Agent HMAC-SHA256 HTTP/HTTPS + SSE + 中樞代理協定
│   └── discord-bot/            # 通用 Discord 機器人（頻道同步 + Rate-limit 佇列 + Slash 指令）
├── profiles/                   # 伺服器設定檔範本（實際本機設定檔不入版控）
├── scripts/                    # Windows + Android 封裝與 GitHub Release 自動化腳本
├── tests/                      # Vitest 單元與整合測試
└── docs/                       # 雙語架構與開發路線文件（繁中 / EN）
```

## 文件導覽

- 系統架構與介面設計：[docs/ARCHITECTURE.zh-TW.md](./docs/ARCHITECTURE.zh-TW.md) | [English](./docs/ARCHITECTURE.md)
- 跨電腦 Master-Agent 架構：[docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md](./docs/MASTER_AGENT_ARCHITECTURE.zh-TW.md) | [English](./docs/MASTER_AGENT_ARCHITECTURE.md)
- Android 原生遠端控制 App 架構：[docs/ANDROID_APP_ARCHITECTURE.zh-TW.md](./docs/ANDROID_APP_ARCHITECTURE.zh-TW.md) | [English](./docs/ANDROID_APP_ARCHITECTURE.md)
- 開發里程碑與進度：[docs/ROADMAP.zh-TW.md](./docs/ROADMAP.zh-TW.md) | [English](./docs/ROADMAP.md)

---

## 隱私與資料安全聲明

Game Server Manager 是一套**自架（Self-hosted）工具**，開發者**沒有**架設任何雲端後台、帳號系統或中轉伺服器。

- **不收集任何使用資料**：三個 App 皆不包含任何統計或遙測回傳，你的伺服器資訊、後台日誌、指令、玩家名單與各種金鑰都**不會**傳送給開發者。
- **只在你自己的裝置之間直連**：主控端 ↔ Agent 與手機端 ↔ 主控端都是透過你的區網或你自己的路由器**直接連線**，流量不會經過第三方中轉伺服器。
- **機密資料只存在你的裝置**：配對金鑰、節點指紋與自簽 TLS 憑證皆於本機生成；Windows 上 `.env` 敏感值以 DPAPI 加密，Android 上配對金鑰以 Android Keystore AES-256-GCM 加密。
- **程式僅有的對外連線**：
  - `api.github.com` / `github.com`：檢查與下載本 Repo 的 GitHub Releases 更新（強制以 `SHA256SUMS.txt` 校驗）。
  - `discord.com`：**僅在你自行啟用** Discord 機器人並填入自己的 Bot Token 時才會連線。
  - 你自己設定的遊戲伺服器與 SteamCMD。

---

## AI 協作與開發聲明

本專案於開發過程中**搭配 AI 協作生成與輔助維護**：

- **分工方式**：由開發者主導需求定義、架構方向、實機測試、問題回報與最終審查；AI 協助進行程式碼撰寫、重構、安全審查、測試案例補齊與文件整理。
- **使用提醒**：雖然核心流程與功能均已通過自動化測試與實際環境驗證，但在正式部署前仍建議自行檢視本機設定檔（`profiles/*.json`）與機密設定（`.env`），並定期備份重要存檔資料。
