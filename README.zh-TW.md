# Game Server Manager（通用遊戲伺服器管理生態系）

[English](./README.md) | **繁體中文**

![AI-Assisted](https://img.shields.io/badge/Developed%20with-AI%20Collaboration-6366f1?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Android%208.0%2B-0078D6?style=flat-square)
![Stack](https://img.shields.io/badge/Stack-Electron%20%C2%B7%20TypeScript%20%C2%B7%20Kotlin%20Compose-3178C6?style=flat-square)
![i18n](https://img.shields.io/badge/Language-EN%20%7C%20%E7%B9%81%E4%B8%AD-10b981?style=flat-square)

一套**不綁定特定遊戲**的自架伺服器管理平台，由 **三個互補 App** 組成：

1. **`GSM Desktop`（主控端 / Master Control Center）**：主力 Windows 桌面管理中心，同時作為「中樞（Hub）」代理所有遠端電腦。
2. **`GSM Agent`（接收器節點 / Receiver Node）**：安裝在另一台遊戲主機的輕量節點程式。
3. **`GSM Mobile`（原生 Android 手機端 App）**：Kotlin + Jetpack Compose 原生 App，連上主電腦就能在手機一鍵開關全部電腦的伺服器並打指令。

```mermaid
flowchart LR
  Mobile["GSM Mobile (手機端 Android)"] -->|"HTTPS (自簽憑證 + TOFU 指紋鎖定) + HMAC-SHA256"| Master["GSM Desktop (主電腦中樞)"]
  Master -->|"區網 HTTP + HMAC-SHA256"| Agent["GSM Agent (其他電腦節點)"]
  Master -->|"本機程序 / RCON"| LocalGames["主電腦遊戲伺服器"]
  Agent -->|"本機程序 / RCON"| RemoteGames["遠端電腦遊戲伺服器"]
```

> **設計核心**：核心引擎與遊戲邏輯完全解耦，透過 **設定檔 (`profiles/*.json`) + 8 種遊戲適配器**（`minecraft`、`palworld`、`terraria`、`valheim`、`satisfactory`、`7dtd`、`factorio`、`generic`），統一管理 Minecraft（Vanilla / Fabric / Forge / NeoForge / Paper 與各式整合包）、Palworld、Steam 伺服器與自訂執行檔。

---

## 三個 App 快速對照

| App | 下載檔案 | 裝在哪裡 | 核心定位與功能 |
| :--- | :--- | :--- | :--- |
| **GSM Desktop**（主控端） | `GameServerManager-<ver>-win-x64.zip` | **主電腦**（Windows） | 完整管理本機＋遠端節點、主電腦中樞代理（`?scope=hub`）、即時控制台、玩家管理、模組與 `server.properties`、熱備份、跨機拉取日誌、監控圖表、排程、智慧維運、Discord 機器人、內建 HTTPS、自動更新 |
| **GSM Agent**（接收器節點） | `GSM-Agent-<ver>-win-x64.zip` | **其他開服電腦**（Windows） | 輕量琉璃介面、16 碼配對金鑰、安全鎖定（防遠端改路徑／刪檔）、指定伺服器路徑、基本開關服、可選 HTTPS、除錯日誌、獨立自動更新 |
| **GSM Mobile**（手機端） | `GSM-Mobile-<ver>.apk` | **手機**（Android 8.0+） | 只要配對**主電腦**即可控管全部電腦（依主機分組）、區網＋外網雙位址自動切換、永久格式提示與自動補全、TOFU 憑證指紋鎖定、Keystore 加密金鑰、開服 / 安全關服確認 / 重啟 / 存檔、即時 SSE 控制台與指令輸入、App 內建自動更新 |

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

## 3. GSM Mobile（原生 Android 手機端 App）

### 功能介紹
- **單節點中樞控制**：手機只要配對**主電腦（Master）**這一個節點，伺服器列表就會自動依「主電腦 (本機)」與各遠端電腦分組顯示，一次控制全部電腦（離線或無伺服器的遠端電腦也會明確標示）。
- **區網＋外網雙位址自動切換**：同時填寫區網與外網位址後，在家連 Wi-Fi 自動走區網低延遲，出門切 4G/5G 自動切換外網 HTTPS。
- **常駐格式提示與防呆自動補全**：輸入框下方的格式提示（`http://IP:3456`、`https://網域:3456`、`XXXX-XXXX-XXXX-XXXX`）在打字後不會消失；配對金鑰大小寫皆可；只打 IP 或網域也會自動補齊協定與 `:3456` 並即時預覽連線位址。
- **高規格行動端資安**：
  - **純 HMAC-SHA256 簽章驗證**（網路封包永遠不傳送明文金鑰）。
  - **TOFU 嚴格憑證指紋釘選**：自簽憑證的 `TLS SHA-256` 與節點指紋會由使用者首次確認後鎖定，遭中間人替換立即中斷連線。
  - **Android Keystore AES-256-GCM**：配對金鑰加密儲存於手機硬體／系統金鑰庫。
  - **公網明文 HTTP 阻斷**：僅私人區網／Tailscale 網段允許 HTTP，公網位址強制要求 HTTPS。
- **即時控服與後台指令**：一鍵**開啟 / 存檔 / 重啟（確認框）/ 安全關服（防誤觸確認框）**，以及僅於前景維持連線的 SSE 即時控制台（支援歷史載入 `limit=200`、關鍵字搜尋、自動捲動／暫停、指令歷史上下切換、快捷指令按鈕）。
- **手機端內建自動更新**：啟動時背景檢查 GitHub Releases（或點右上角／節點管理頁「檢查更新」），強制下載並校驗 `SHA256SUMS.txt` 無誤後直接喚起系統安裝升級。

### 用法
- **在家連 Wi-Fi（區網直連）**：
  1. 手機安裝 `GSM-Mobile-<ver>.apk`（支援 Android 8.0 以上）。
  2. 打開 App → 點右上角電腦圖示進入 **「節點管理」** → 右下角 **`＋`** 新增節點。
  3. **LAN URL** 填主電腦區網 IP（如 `192.168.0.199`；若主電腦已開 HTTPS 請填 `https://192.168.0.199:3456`），填入主電腦的 **配對金鑰**。
  4. 點 **「測試並配對」** → 核對畫面上顯示的節點／TLS 指紋是否與主電腦一致 → 點 **「信任並儲存」**。
- **出門用 4G/5G（免 VPN 外網直連）**：
  1. 在 **主電腦** GSM Desktop → **全域整合設定** → 勾選 **「啟用內建 HTTPS 加密」** 並儲存（可查看並複製 `TLS SHA-256` 指紋）。*（副機 `GSM Agent` 不需要開 HTTPS，也不用設路由器轉發。）*
  2. 到 **家用路由器／數據機** 設定頁：固定主電腦的區網 IP，並新增一條 **TCP 連接埠轉發規則**：外部 Port `3456` → 主電腦區網 IP 的 Port `3456`（若浮動 IP 可順便綁定免費 DDNS 網域）。
  3. 確認主電腦 **Windows 防火牆** 允許 **TCP `3456` 入站**。
  4. 在手機 App 同時填入 **LAN URL**（`https://<主電腦區網IP>:3456`）與 **WAN URL**（`https://<公網IP或DDNS>:3456`）及配對金鑰，**關掉手機 Wi-Fi 用 4G/5G** 點「測試並配對」核對 `TLS SHA-256` 指紋後儲存即可。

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

```powershell
npm install
node .\node_modules\electron\install.js   # 若全域 npm allow-scripts 阻擋 Electron 下載時補跑
npm run build
npm test
```

打包 Windows 雙版本與 Android APK：

```powershell
npm run package:win
cd apps\android
.\gradlew.bat testDebugUnitTest assembleDebug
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
