# @gsm/status-web

對外公開的輕量**唯讀狀態查詢網頁**與 API：

- `GET /api/servers`：回傳所有 `publicVisible: true` 的伺服器最新快照。
- `GET /api/events`：透過 Server-Sent Events（SSE）即時推播四態狀態、線上玩家與關服倒數，不再依賴頻繁輪詢。
- 不暴露任何管理操作端點，確保對外開放安全。
