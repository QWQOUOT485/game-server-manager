# 系統架構設計（Architecture）

[English](./ARCHITECTURE.md) | **繁體中文**

## 1. 設計原則

1. **核心與遊戲解耦（Adapter Pattern）**
   - `@gsm/core` 不包含任何特定遊戲的指令、協定或設定檔格式。
   - 所有遊戲專屬能力（啟動方式、存活偵測、玩家查詢、廣播、存檔、安全關服、備份前後鉤子）皆由實作 `GameAdapter` 介面的適配器提供。
2. **設定與機密分離（Config vs. Secrets）**
   - 每個遊戲伺服器對應一份 `profiles/<id>.json`（路徑、記憶體、Port、備份策略、Discord 頻道與名稱模板）。
   - 所有密碼與 Token（`DISCORD_TOKEN`、RCON / REST API 密碼）一律存在 `.env`，Profile 僅以 `secretRef`（環境變數名稱）引用，避免誤傳機密上 Git。
3. **單一狀態來源（Single Source of Truth）**
   - 所有狀態由 `ServerManager` 透過嚴格狀態機統一維護，並經由強型別 `EventBus` 推播給桌面端（IPC）、公開狀態網頁（SSE）與 Discord 機器人，不再依賴暫存檔輪詢。
4. **安全優先（Zero-Corruption Shutdown & Backup）**
   - 關服一律走「廣播倒數 → 強制存檔 → 優雅停止指令 → 等待行程自然結束」，絕不直接殺程序。
   - 關閉桌面 App 視窗預設縮小至系統匣；完全結束 App 前若偵測到遊戲伺服器仍在運行，會要求使用者選擇「安全關服後離開」或「保持背景運行 / 取消」。
5. **雙模式運行（Desktop / Headless）**
   - `@gsm/desktop` 與 `@gsm/headless` 共用完全相同的 `@gsm/core` 與整合套件；未來移機到無圖形介面的主機也能原封不動運行。

---

## 2. 分層架構圖

```text
┌────────────────────────────────────────────────────────────────────────┐
│                       Presentation / Host Layer                        │
│ apps/desktop (Master UI) │ apps/agent (Node UI) │ apps/headless (CLI)  │
└────────────┬─────────────┴───────────┬──────────┴──────────┬───────────┘
             │ Typed IPC               │ Direct Call         │ Direct Call
             ▼                         ▼                     ▼
┌────────────────────────────────────────────────────────────────────────┐
│                       Integration Layer (可獨立開關)                     │
│  @gsm/discord-bot (頻道同步/指令/公告) │ @gsm/agent-protocol (HTTP+SSE) │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ Subscribe / Invoke
                                ▼
┌────────────────────────────────────────────────────────────────────────┐
│                          @gsm/core (通用核心引擎)                        │
│  ┌───────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐  │
│  │ ServerManager │ │ StateMachine │ │ BackupManager│ │  Scheduler   │  │
│  ├───────────────┤ ├──────────────┤ ├──────────────┤ ├──────────────┤  │
│  │ ProcessRunner │ │ MetricsProbe │ │  CrashGuard  │ │   EventBus   │  │
│  └───────┬───────┘ └──────────────┘ └──────────────┘ └──────────────┘  │
└──────────┼─────────────────────────────────────────────────────────────┘
           │ GameAdapter Interface
           ▼
┌────────────────────────────────────────────────────────────────────────┐
│                      @gsm/adapters (遊戲適配器插件)                      │
│   MinecraftAdapter (stdin/Ping/RCON) │ PalworldAdapter (REST/UDP)      │
│   SteamGameAdapters (Terraria/Valheim/Satisfactory/7DTD/Factorio)      │
│   GenericAdapter (Executable/Port)   │ LanDiscoveryService (UDP/Scan)  │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 統一四態狀態機（State Machine）

每個受管伺服器 Profile 皆遵循同一套狀態轉換：

```text
               start()                  ready signal / ping ok
  [offline] ───────────► [starting] ────────────────────────────► [online]
      ▲                      │                                        │
      │ process exit         │ startup timeout / crash                │ stop() / restart()
      │                      ▼                                        ▼
      └────────────────  [offline] ◄─────── process exit ─────── [closing]
                        (emit crash)                            (countdown + save)
```

| 狀態 | 意義 | 建議視覺 / 頻道前綴 |
| :--- | :--- | :--- |
| `offline` | 伺服器程序未執行且 Port 未監聽 | `🔴` 關 |
| `starting` | 已啟動程序，正在載入世界/模組（尚未可連線） | `🟠` 啟動中 |
| `online` | 已完成啟動且可正常連線（附帶線上人數、玩家清單、延遲） | `🟢` 開 |
| `closing` | 已送出關服/重啟指令，正進行倒數廣播與存檔（附帶 `closingAt` 與 `reason`） | `🟡` 關閉中 |

> 若伺服器在非 `closing` 狀態下進程意外退出（exit code != 0），狀態機轉回 `offline` 並發出 `server:crashed` 事件，自動保存崩潰紀錄並可觸發 Discord 異常告警。

---

## 4. GameAdapter 契約設計

每個遊戲適配器實作 `packages/core/src/adapters/GameAdapter.ts` 定義的介面：

- **生命週期**：`buildLaunchSpec(profile)`、`parseConsoleLine(line)`（判斷開服完成、玩家上下線、嚴重錯誤）
- **探測查詢**：`probeStatus(profile)`（Minecraft 走 TCP 25565 Server List Ping；Palworld 走 UDP + REST API；Generic 走 TCP/UDP 探測）
- **運行期指令**：`sendCommand(cmd)`、`broadcast(message)`、`saveWorld()`、`gracefulShutdown(waitSeconds, message)`
- **熱備份鉤子**：`beforeBackup()`（如 MC 的 `save-off` + `save-all flush`）與 `afterBackup()`（如 MC 的 `save-on`）
- **唯讀資訊查詢**：`readPublicInfo(profile)`（過濾敏感欄位後，回傳伺服器版本、MOTD、基本規則供狀態頁與 Discord 顯示）

---

## 5. 關鍵設計重點

### 5.1 Discord 頻道改名 Rate-Limit 防護
Discord 限制單一頻道每 **10 分鐘最多改名 2 次**，短時間內連續開關服容易觸發 429 限速。
`@gsm/discord-bot` 實作 **Per-Channel Debounce & Cooldown Queue**：
- 短時間狀態快速跳動（例如 `offline → starting → online`）時合併為最新狀態。
- 追蹤每個頻道的最近改名時間窗口；若達上限則排程延後執行，並在窗口恢復時套用「當下最新狀態」，確保最終一致性且絕不浪費請求。

### 5.2 外部啟動接管（Adopt / External Mode）
即使使用者不是透過桌面 App、而是直接雙擊 `启动服务器.bat` 開服：
- 探測器（Ping / REST API）依然能偵測到 `online` 並標註 `managedByApp: false`，讓狀態頁與 Discord 正常同步。
- 若 Profile 啟用了 RCON（Minecraft）或 REST API（Palworld），即使非 App 啟動，仍能安全執行存檔與關服。

### 5.3 防損檔安全關服與熱備份
- Minecraft 1.21.1 Fabric 整合包（如 Cobblemon 6.0.2fix，183 個模組）開關服時間較長：
  - 倒數階段每段透過 `say` 廣播提醒玩家。
  - 存檔階段執行 `save-all flush` 並等待主控台回報 `Saved the game`。
  - 關服送出 `stop` 後等待 Java 進程自然結束（可設定最大等待逾時，例如 180 秒），不任意 `taskkill`。
- 備份時將指定目錄（如 `world/`）壓縮為帶時間戳記的 `.zip` 存至 `backupDir`，並依 `maxKeep` 自動刪除最舊備份。

### 5.4 未來擴充點（Plugin Hooks）
目前刻意保持核心純淨、不含 AI 或語音模組；所有外部擴充（例如 WebHook 通知或外部監控整合）只要訂閱 `EventBus` 並呼叫 `ServerManager` 公開 API 即可零侵入接入。
