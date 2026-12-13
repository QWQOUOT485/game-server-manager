# Master-Agent 跨電腦原生主控架構設計（網咖／電腦教室模式）

本文件定義 Game Server Manager（以下簡稱 GSM）下一階段的核心架構轉型：

- **完全移除瀏覽器網頁端**（不再依賴 Browser 遠端管理或公開狀態網頁）。
- **主控端（Master）**：集中於主力電腦的單一桌面 App 內，以**原生介面**直接查看與操控所有區網機台上的遊戲伺服器與主控台。
- **輕量節點端（Agent／閹割版）**：專給開服電腦背景掛載，只保留必要的託管、連線、備份與自動更新能力，極低資源佔用。

---

## 1. 整體願景與角色分工

```mermaid
flowchart LR
  subgraph MasterPC["主控電腦（Master）"]
    Desktop["apps/desktop\n完整版桌面 App\n機台看板 + 原生主控台 + Discord Bot"]
  end

  subgraph NodeA["開服電腦 A（Agent）"]
    AgentA["apps/agent\n輕量閹割節點版\n(Port 3456)"]
    MC1["Minecraft / Cobblemon"]
    AgentA --> MC1
  end

  subgraph NodeB["開服電腦 B（Agent）"]
    AgentB["apps/agent\n輕量閹割節點版\n(Port 3456)"]
    Pal["Palworld / Steam 遊戲"]
    AgentB --> Pal
  end

  Desktop -- "UDP 41234 自動探索" --> AgentA
  Desktop -- "UDP 41234 自動探索" --> AgentB
  Desktop -- "Bearer 配對金鑰\nHTTP JSON + SSE 即時主控台" --> AgentA
  Desktop -- "Bearer 配對金鑰\nHTTP JSON + SSE 即時主控台" --> AgentB
```

| 能力項目 | 主控端（Master / `apps/desktop`） | 輕量節點端（Agent / `apps/agent`） |
| --- | :---: | :---: |
| 區網機台自動發現與配對 | ✅ | ✅（僅廣播自身） |
| 本機伺服器託管／主控台／備份 | ✅（可選保留） | ✅ |
| 跨電腦原生主控台（Console 串流） | ✅（集中操控） | 僅提供串流來源 |
| 遠端開關服／存檔／重啟／備份／指令 | ✅（全原生按鈕） | 接收並執行 |
| 遠端玩家管理／`server.properties`／模組／日誌 | ✅（透明代理） | 接收並執行 |
| 監控趨勢圖表與玩家時長統計 | ✅（集中檢視） | 持續採樣並回傳 |
| 智慧自動顧服／定時排程 | ✅ | ✅（斷線仍獨立運作） |
| Discord 狀態機器人（外觀／頻道／Slash） | ✅ | ❌（移除） |
| 完整琉璃風多頁簽主介面 | ✅ | ❌（移除，零 GPU 負擔） |
| 瀏覽器公開狀態頁／網頁後台 | ❌（全部移除） | ❌（全部移除） |
| GitHub Releases 自動更新 | ✅ | ✅（獨立更新包） |

---

## 2. 移除瀏覽器功能（StatusWeb 汰換對照）

| 原有瀏覽器功能（`packages/status-web`） | 處置方式 |
| --- | --- |
| 公開 HTML 狀態頁（`src/public/index.html`） | **移除** |
| 瀏覽器登入與網頁管理後台 | **移除** |
| 側邊欄「狀態網頁」開啟瀏覽器膠囊 | **移除** |
| 區網雷達「開啟遠端管理頁（瀏覽器）」按鈕 | **改為「配對並連線至本機主控」** |
| `StatusWebServer` HTTP + SSE 基礎層 | **轉型為 `packages/agent-protocol`**（純內部 JSON API + SSE，預設埠 `3456`，不輸出任何 HTML 網頁） |

> 仍保留 `GET /api/v1/agent/info` 等純 JSON 端點供主控端與「區網雷達」查詢，不再提供任何瀏覽器前端。

---

## 3. 主控端原生介面與「機台看板」設計

1. **新增「機台看板」分頁（網咖／電腦教室視圖）**
   - 以卡片格子列出每台已探索或已配對的電腦節點：
     - 電腦名稱、區網 IP、`agentPort`、節點版本、連線狀態燈與跨機延遲（ms）。
     - 節點主機資源（CPU% / 記憶體 / 磁碟剩餘）與其託管伺服器清單。
   - 提供一鍵動作：
     - **自動探索 / 配對連線**（輸入對方 6～16 碼配對金鑰即可綁定，金鑰加密/存於主控端設定）。
     - **手動新增機台**（適用跨 VLAN 或路由器阻擋 UDP 廣播環境）。
     - **全部機台安全存檔／關服**（網咖收班一鍵操作）。
2. **側邊欄分組**
   - `本機伺服器`：顯示主控電腦自己的設定檔（若使用者有在本機開服）。
   - `遠端機台（例如 SERVER-PC）`：自動展開該機台底下的伺服器。
3. **透明原生代理（關鍵體驗）**
   - 點擊任意遠端伺服器時，主控端**沿用同一套原生介面分頁**，不需跳出瀏覽器或開新視窗：
     - 總覽與即時主控台（Console 串流 + 指令輸入 + 快捷指令）
     - 頂部原生操作鈕（開啟伺服器／立即存檔／立即備份／重啟／安全關服）
     - 玩家管理（在線名單／白名單／OP／封禁）
     - 世界備份（列表／建立／刪除）
     - 排程自動化
     - 設定與模組中心（`server.properties`、模組啟停、`logs/` 與 `crash-logs/`）
     - 監控與統計（CPU / RAM / 延遲 / 人數曲線與玩家遊玩時長）

---

## 4. 通訊協定與安全設計（`packages/agent-protocol`）

### 4.1 探索與連線
- **UDP 廣播（`41234`）**：節點端定期廣播 `magic: 'GSM_AGENT_V1'`、主機名稱、版本、`agentPort`、與簡要伺服器狀態（**絕不包含配對金鑰**）。
- **斷線重連**：主控端對已配對節點維持 SSE 長連線，斷線後採指數退避重連（1s → 2s → 5s → 10s）。

### 4.2 驗證與防護
- **配對金鑰（`AGENT_PAIRING_KEY`）**：節點端首次啟動自動產生隨機高強度金鑰，支援手動自訂或一鍵重設。
- **所有控制端點與 SSE 強制驗證**：`Authorization: Bearer <AGENT_PAIRING_KEY>`（使用 `crypto.timingSafeEqual` 常數時間比對）。
- **防爆破限流**：同一 IP 連續錯誤達上限時短暫鎖定並記錄事件。

### 4.3 核心端點一覽（純 JSON + SSE）

| 方法 | 路徑 | 用途 |
| --- | --- | --- |
| `GET` | `/api/v1/agent/ping` | 免驗證基本探索心跳（回傳主機名、版本、是否需配對） |
| `GET` | `/api/v1/agent/info` | 節點主機資訊（CPU / RAM / 磁碟 / 系統運作時間） |
| `GET` | `/api/v1/events` | SSE 即時事件串流（快照、Console 行、狀態切換、備份完成、告警） |
| `GET` | `/api/v1/servers` | 取得節點所有伺服器設定檔與即時快照 |
| `POST` | `/api/v1/servers/:id/start` | 遠端開服 |
| `POST` | `/api/v1/servers/:id/stop` | 遠端倒數安全關服 |
| `POST` | `/api/v1/servers/:id/restart` | 遠端重啟 |
| `POST` | `/api/v1/servers/:id/save` | 遠端立即存檔 |
| `POST` | `/api/v1/servers/:id/command` | 遠端送出 Console 指令／快捷指令 |
| `GET` | `/api/v1/servers/:id/console` | 取得歷史 Console 紀錄 |
| `GET/POST/DELETE` | `/api/v1/servers/:id/backups` | 遠端備份管理 |
| `GET/POST` | `/api/v1/servers/:id/players` | 遠端玩家清單與處置（kick / op / whitelist / ban） |
| `GET/PUT` | `/api/v1/servers/:id/properties` | 遠端 `server.properties` 讀寫 |
| `GET/POST/DELETE` | `/api/v1/servers/:id/mods` | 遠端模組列表與啟停／刪除 |
| `GET` | `/api/v1/servers/:id/logs` | 遠端日誌清單與錯誤篩選讀取 |
| `GET` | `/api/v1/servers/:id/telemetry` | 遠端監控歷史與玩家統計 |

---

## 5. Monorepo 結構與雙版本封裝

```text
game-server-manager/
├── apps/
│   ├── desktop/                 # 主控端完整版（原生管理本機＋所有遠端機台）
│   ├── agent/                   # 新增：輕量閹割節點版（系統匣／極簡配對視窗 + 託管服務）
│   └── headless/                # CLI 無介面模式（可選）
├── packages/
│   ├── core/                    # 共用核心引擎（ServerManager / Backup / Scheduler / SmartOps / Updater）
│   ├── adapters/                # 共用遊戲適配器與區網探索（LAN Discovery）
│   ├── agent-protocol/          # 新增：純 JSON + SSE 遠端節點協定（取代 status-web 網頁）
│   └── discord-bot/             # 僅主控端載入
```

同一套程式碼與發版腳本將同步產出兩組 Windows 執行檔：
- **主控端完整版**：`GameServerManager-<ver>-win-x64.zip` / `GameServerManager-<ver>-portable.exe`
- **輕量節點端（閹割版）**：`GSM-Agent-<ver>-win-x64.zip` / `GSM-Agent-<ver>-portable.exe`

> 同步強化 `scripts/package-desktop.mjs`：本地封裝前自動備份並還原 `gsm-data/`（絕不打包進公開壓縮檔）。

---

## 6. 分階段實作里程碑（Phase 8）

- **Stage 8.1 — 協定層與移除瀏覽器端**：建立 `packages/agent-protocol`（`AgentServer` + `RemoteNodeClient` + 配對驗證／限流），完整移除 `packages/status-web` 瀏覽器網頁功能與相關 UI 入口。
- **Stage 8.2 — 輕量閹割節點版（`apps/agent`）**：建立只保留伺服器託管、排程／備份、區網廣播、配對金鑰顯示／複製與自動更新的極簡節點程式與獨立封裝腳本。
- **Stage 8.3 — 主控端原生代理與機台看板（`apps/desktop`）**：新增「機台看板」網咖式格子視圖，讓所有遠端伺服器共用原生主控台、按鈕、玩家、備份、設定模組與監控圖表分頁。
- **Stage 8.4 — 跨機測試與雙版本發版（`v0.5.0`）**：補齊協定與代理整合測試，升級一鍵發版腳本同時產出主控版與閹割節點版並發布 `v0.5.0`。
