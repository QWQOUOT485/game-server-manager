# @gsm/discord-bot

通用 Discord 狀態與通知機器人（不綁定特定遊戲、無多餘固定回覆前綴）：

- 訂閱 `@gsm/core` 的 `EventBus`，自動同步各伺服器對應的 Discord 頻道名稱（含每頻道 Rate-Limit 冷卻合併佇列，避免觸發 10 分鐘 2 次改名限制）。
- 提供通用 Slash 指令：`/status`、`/players`，以及可選的管理員遠端控制指令（白名單 Role/User 保護）。
- 開服、倒數關服與異常崩潰自動發送 Embed 通知卡片。
