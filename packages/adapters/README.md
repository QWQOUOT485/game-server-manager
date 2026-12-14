# @gsm/adapters

遊戲適配器插件集合，統一實作 `@gsm/core` 的 `GameAdapter` 介面：

- `minecraft/`：Minecraft 伺服器適配器（Vanilla / Fabric / Forge / NeoForge / Paper（含各式模組整合包）），支援 `stdin`/`stdout`、TCP Server List Ping、可選 RCON、安全倒數關服與熱備份鉤子。
- `palworld/`：Palworld 伺服器適配器（承接舊版 UDP 偵測 + REST API）。
- `steam/`：Steam 聯機遊戲適配器集合（Terraria、Valheim、Satisfactory、7 Days to Die、Factorio）。
- `generic/`：通用遊戲適配器（支援任意可執行檔、Port 探測與自訂指令）。
- `lan/`：區網節點廣播與 Minecraft 區網探索服務（`LanDiscoveryService`）。
