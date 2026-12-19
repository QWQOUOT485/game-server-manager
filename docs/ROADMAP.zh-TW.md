# 開發路線圖（Roadmap）

[English](./ROADMAP.md) | **繁體中文**

本專案採分階段交付，每個階段結束皆可獨立執行與驗證，優先把 **Minecraft（原版與模組整合包）伺服器可用性** 與 **通用多遊戲底座** 做到穩定好用。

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
    - Java 子程序啟動（完整支援 `<server-dir>` 內建 JRE 與自訂 JVM 參數）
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

---

## Phase 5：桌面進階管理、機器人外觀與即時數據分析
**目標**：把日常調參、模組排錯、機器人客製化與效能／玩家數據分析全部收斂進桌面端操作。

- [x] **App 內建 Discord 機器人外觀管理**：
  - [x] 於「全域整合設定」提供圖形化介面，直接更換機器人頭像 / App Icon、簡介（About Me）與個人資料橫幅（Banner）。
  - [x] 支援於 App 內自訂 Discord Embed 四態（`online` / `starting` / `closing` / `offline`）與玩家列表／崩潰告警卡片的側邊主題配色。
- [x] **伺服器設定與模組／日誌中心（Config & Mod Manager）**：
  - [x] `server.properties` 圖形化編輯器（人數上限、難度、PvP、視距、MOTD、RCON 開關等），並標示需重啟才會生效的項目。
  - [x] `mods/` 模組清單與管理（支援一鍵切換啟用／停用 `.disabled` 與拖曳匯入 `.jar` 模組）。
  - [x] 歷史日誌與崩潰檢視器（直接瀏覽 `logs/` 與 `crash-logs/`，支援一鍵篩選 `ERROR` / `Exception` 與複製錯誤摘要）。
- [x] **即時監控圖表與玩家統計（Telemetry & Analytics）**：
  - [x] 記錄並繪製近 1 小時／24 小時的 CPU、RAM、延遲（ms）與在線人數琉璃風趨勢折線圖。
  - [x] 統計每位玩家的累計上線時數、最後登入時間與活躍時段，支援桌面端檢視與 Discord `/stats` 指令查詢。

---

## Phase 6：多遊戲生態系擴充與 SteamCMD 自動更新
**目標**：讓通用架構能直接管理更多主流 Steam 與獨立聯機遊戲伺服器。

- [x] **SteamCMD 自動更新引擎**：
  - [x] 支援本機 SteamCMD 偵測與引導安裝，並可在開服前或排程內透過指定 AppID 自動檢查並更新伺服器檔案。
  - [x] 執行更新前自動觸發安全存檔與世界備份，降低版本升級風險。
- [x] **更多遊戲適配器（Game Adapters）**：
  - [x] 擴充支援 Terraria、Valheim、Satisfactory、7 Days to Die、Factorio 等常見聯機遊戲適配器。
  - [x] 補齊各適配器對應的 `profiles/*.example.json` 範本、狀態探測與自動化單元測試。

---

## Phase 7：智慧自動顧服、網頁遠端後台與一鍵發版自動化
**目標**：強化無人值守穩定性、公開網頁互動與遠端控服能力，並讓版本發布與日常維護全面自動化。

- [x] **智慧自動顧服與防呆（Smart Ops Guard）**：
  - [x] 異常崩潰自動重啟（含時間窗重試次數上限與退避保護，避免無限閃退重開）。
  - [x] 連續無人上線自動安全存檔關服，並支援授權成員或指定伺服器於 Discord 透過 `/start` 喚醒開服。
  - [x] 記憶體用量、延遲（ms）與磁碟剩餘空間閾值告警（發送桌面系統通知與 Discord 告警卡片）。
- [x] **對外狀態網頁 v2 與選配管理員後台**：
  - [x] 輕量流光琉璃公開狀態頁，支援「一鍵複製伺服器 IP」、整合包下載連結與 24 小時在線趨勢折線圖。
  - [x] 選配 `STATUS_WEB_ADMIN_PASSWORD` 保護的遠端控服後台（支援手機／瀏覽器即時 Console 與遠端開關服／存檔／備份／快捷指令）。
- [x] **應用程式自動更新、GPU 效能優化與發版自動化**：
  - [x] 內建 GitHub Releases 自動更新引擎（支援 `portable.exe` 與 `win-x64.zip`、SHA-256 校驗與背景替換重啟）。
  - [x] 桌面端 GPU 渲染大幅優化、失焦自動休眠暫停、省電開關與 4 款流光琉璃主題切換（極光／櫻花／夕陽／賽博）。
  - [x] 提供一鍵自動化發版腳本（`npm run release -- <version>`）。

---

## Phase 8：網咖／電腦教室式 Master-Agent 原生跨機主控架構（移除瀏覽器＋輕量節點版）
**目標**：完全移除瀏覽器遠端網頁，改由主力電腦 App 原生集中操控所有區網機台與主控台，並提供極簡輕量的閹割版節點程式給開服電腦掛背景。詳細設計請見 [MASTER_AGENT_ARCHITECTURE.md](./MASTER_AGENT_ARCHITECTURE.md)。

- [x] **Stage 8.1：建立 `packages/agent-protocol` 並移除瀏覽器功能**
  - [x] 實作純內部 HTTP JSON + SSE 控制協定（`AgentServer` 與 `RemoteNodeClient`）、配對金鑰驗證（常數時間比對 + 防爆破限流）與自動斷線重連。
  - [x] 移除 `packages/status-web` HTML 公開狀態頁與瀏覽器登入後台，以及桌面端側邊欄與雷達中的瀏覽器開啟入口。
- [x] **Stage 8.2：新增 2.4GHz 接收器風格輕量節點版（`apps/agent`）**
  - [x] 沿用同款琉璃風極簡介面：僅保留連線狀態／配對金鑰卡、指定伺服器路徑、基本開關服／安全關服／重啟／存檔、系統匣常駐、開機自啟與自動更新。
  - [x] 取消 `portable.exe` 單檔便攜版，統一獨立封裝綠色免安裝版 `GSM-Agent-<ver>-win-x64.zip`。
- [x] **Stage 8.3：主控端「機台看板」、全原生遠端代理與延遲卡片修復（`apps/desktop`）**
  - [x] 新增網咖／電腦教室式「機台看板」分頁（主機 CPU/RAM/磁碟、配對連線、一鍵全部安全關服）。
  - [x] 側邊欄分組顯示本機與各遠端機台，點擊遠端伺服器即可直接使用原生主控台、開關服按鈕、玩家管理、備份、設定模組與監控圖表。
  - [x] 修復「版本與延遲」卡片離線／啟動中／探測失敗狀態顯示（帶出錯誤碼並優先採用 Agent 本機探測結果）。
- [x] **Stage 8.4：端對端測試、封裝保留 `gsm-data` 與雙版本發版（`v0.5.0`）**
  - [x] 補齊協定／驗證／代理測試，強化封裝腳本自動保護本地 `gsm-data`。
  - [x] 升級發版腳本僅產出綠色免安裝 `.zip` 版（主控端 + 接收器節點端），正式發布 `v0.5.0`。
- [x] **資安強化（`v0.5.4`）**：子程序環境變數隔離、Master–Agent HMAC-SHA256 + 防重放、16 碼配對金鑰、TOFU 指紋驗證、Agent 安全鎖定、DPAPI 本機機密加密、Electron `sandbox: true` + CSP、`openFolder` 白名單、更新器強制 `SHA256SUMS.txt` 與防 Zip Slip。

---

## Phase 9：全棧中英雙語國際化（Full-Stack i18n，`v0.6.0`）
**目標**：建立零外部依賴的繁體中文 / 英文雙語架構，讓海外使用者也能開箱即用英文介面與文件，同時維持單一安裝包。

- [x] **Stage 9.1：核心語系與結構化錯誤碼引擎（`@gsm/core`）**
  - [x] 新增 `packages/core/src/i18n/`（`Locale`、`resolveLocale`、`AppError`、`translateBackendError`），支援 `APP_LOCALE` 與 `DISCORD_LOCALE`（`auto | zh-TW | en`）。
- [x] **Stage 9.2：Discord 機器人與系統匣雙語化**
  - [x] Slash 指令加入 Discord 原生 `en-US` / `zh-TW` 描述，Embed 狀態卡、公告、統計與告警支援依語系動態輸出。
  - [x] 同步雙端 Electron 主程序系統匣右鍵選單與防誤關確認對話框語系。
- [x] **Stage 9.3：主控端與 GSM Agent 即時語言切換**
  - [x] 建立前端字典檔與 `i18n.js`，支援一鍵 `EN / 繁中` 即時切換並記憶偏好，不需重啟 App。
- [x] **Stage 9.4：雙語門面文件、測試與發版（`v0.6.0`）**
  - [x] 建立英文 `README.md` 與繁中 `README.zh-TW.md`、`docs/` 全套英繁雙語文件，更新 GitHub Description / Topics。
  - [x] 補齊 `tests/i18n.test.ts`（含雙端字典 Key 一致性檢查），正式發布 `v0.6.0`。

---

## Phase 10：原生 Android 遠端控服與後台指令 App（`GSM Mobile`，規劃中）
**目標**：打造極簡、省電、原生的 Kotlin + Jetpack Compose 手機端控制台，聚焦一鍵開服／安全關服／重啟／存檔與即時後台日誌指令輸入，支援**家裡 Wi-Fi 區網 + 外網公網 IP/DDNS 免 VPN 直連（內建自簽 HTTPS + TOFU 憑證指紋鎖定）**。完整架構請見 [ANDROID_APP_ARCHITECTURE.zh-TW.md](./ANDROID_APP_ARCHITECTURE.zh-TW.md)。

- [x] **Stage 10.0：PC 端 `AgentServer` 自簽 HTTPS 與純 HMAC 強化（免 VPN 直連前置）**
  - [x] 實作可選內建自簽 TLS（`AGENT_TLS_ENABLED`）、自動生成憑證與 `tlsFingerprint`、免傳明文 Bearer 的純 HMAC 驗證，以及桌面／Agent 介面一鍵開關、指紋複製與 Vitest 測試。
- [x] **Stage 10.1：Android 專案骨架與通訊層（Core & Network）**
  - [x] 建立 `apps/android/` Gradle 工程、Kotlin 資料模型、`HmacSigner`（對齊 PC 端 `signAgentRequest`）、`TlsPinning`（TOFU 憑證指紋嚴格驗證）、`KeystoreVault`（Android Keystore + 指紋儲存）、`GsmApiClient`、`GsmSseClient` 與 JUnit + MockWebServer 單元測試。
- [x] **Stage 10.2：節點配對、雙位址切換與開關服控制介面（Nodes & Controls UI）**
  - [x] 實作主機節點新增／切換（支援區網 LAN + 外網公網 IP/DDNS 雙位址自動切換與 TOFU 憑證／節點指紋確認對話框），以及伺服器四態狀態卡片與開服 / 安全關服確認 / 重啟 / 存檔操作。
- [x] **Stage 10.3：即時後台主控台與指令互動（Live Console & Command Bar）**
  - [x] 實作歷史日誌載入、SSE 即時日誌著色串流、自動捲動／暫停、關鍵字搜尋，以及底部指令輸入列、近期指令紀錄與快捷指令按鈕。
- [ ] **Stage 10.4：雙語完善、配對體驗優化與 APK 打包（Polish & Release APK）**
  - [ ] 補齊繁中／英文雙語介面（已完成 `values/` 與 `values-zh-rTW/` 資源及 Debug APK 建置），評估加入配對 QR Code（與桌面／Agent 連動）與可選區網自動探索，建立簽章 Release APK 發布流程。

---

## Phase 11：通用遠端模組上傳與視覺化玩家模組同步（規劃中）
**目標**：補齊主控端（Master）直接上傳與管理遠端 Agent 電腦跨遊戲模組的能力，並內建權限隔離的唯讀模組同步通道（Modrinth 官方 CDN 優先 + GSM 主機／Hub 串流兜底），搭配極簡視覺化「玩家同步小視窗」（`apps/mod-sync`），避免誤刪玩家自裝模組且大幅節省服主上傳頻寬。完整架構請見 [MOD_SYNC_ARCHITECTURE.zh-TW.md](./MOD_SYNC_ARCHITECTURE.zh-TW.md)。

- [ ] **Stage 11.1：跨遊戲通用模組管理與 Master → Agent 遠端上傳**
  - [ ] 擴充 `ServerFilesManager` 支援各遊戲預設目錄／副檔名與 `modSettings` 自訂、`SHA-256` 雜湊與元資料解析（`fabric.mod.json` / `mods.toml` / `info.json`）。
  - [ ] 新增 `POST /api/v1/servers/:id/mods/upload`（HMAC、大小上限、暫存檔原子寫入、`securityLock` 防護），解除桌面端遠端上傳限制。
- [ ] **Stage 11.2：唯讀同步端點、三態標籤與 Modrinth CDN 反查快取**
  - [ ] 實作各伺服器獨立唯讀 `syncToken`、三態分發標籤（`required` / `server-only` / `optional` 與自動偵測提示）、`/sync/v1/:profileId/*` 端點與權限隔離。
  - [ ] 加入 Modrinth `SHA-512` 批次反查快取、Master Hub 透明串流代理，以及桌面端一鍵複製 `GSM-SYNC:` 邀請碼。
- [ ] **Stage 11.3：視覺化玩家同步小視窗（`apps/mod-sync`）**
  - [ ] 建立雙語免安裝獨立 GUI，支援多伺服器記憶、TOFU 憑證指紋鎖定與視覺化差異預覽（新增／更新／移除／選裝／保留）。
  - [ ] 實作 `.gsm-sync-state.json` 非破壞性狀態追蹤、雙軌下載器（CDN 優先 + 主機兜底 + SHA-256 校驗 + 檔案鎖定提示）與 `--headless` CLI 預留介面。
- [ ] **Stage 11.4：Discord 模組更新公告、測試與封裝整合**
  - [ ] 選配一鍵發送「📦 模組更新清單」Embed 至 Discord 公告頻道，補齊 Vitest 測試與 `GSM-ModSync-<ver>-win-x64.zip` 打包整合。

> **備註**：AI 客服模組目前不列入實作排程，架構層已保留事件匯流排與介面擴充點，未來若有需要可作為獨立套件外掛加入。
