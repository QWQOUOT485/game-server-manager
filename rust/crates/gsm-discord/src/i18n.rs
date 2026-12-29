use gsm_core::{Locale, ServerLifecycleState};

pub fn bot_state_label(locale: Locale, state: ServerLifecycleState) -> &'static str {
    match (locale, state) {
        (Locale::ZhTw, ServerLifecycleState::Online) => "🟢 運行中",
        (Locale::ZhTw, ServerLifecycleState::Starting) => "🟠 啟動載入中",
        (Locale::ZhTw, ServerLifecycleState::Closing) => "🟡 關閉倒數中",
        (Locale::ZhTw, ServerLifecycleState::Offline) => "🔴 離線",
        (Locale::En, ServerLifecycleState::Online) => "🟢 Online",
        (Locale::En, ServerLifecycleState::Starting) => "🟠 Starting",
        (Locale::En, ServerLifecycleState::Closing) => "🟡 Closing",
        (Locale::En, ServerLifecycleState::Offline) => "🔴 Offline",
    }
}

pub fn bt_raw(locale: Locale, key: &str) -> &'static str {
    match locale {
        Locale::ZhTw => match key {
            "statusFooter" => "ID: {id} • 即時探測",
            "actionRestart" => "重啟",
            "actionShutdown" => "關閉",
            "soon" => "即將",
            "closingDesc" => "⚠️ **預計 {when} 安全{action}**{notice}",
            "externalRunning" => "外部運行中",
            "fieldState" => "📡 狀態",
            "fieldLatency" => "📶 延遲",
            "fieldVersion" => "🏷️ 版本",
            "fieldPlayers" => "👥 線上人數",
            "fieldUptime" => "⏱️ 運行時間",
            "fieldResources" => "💾 資源使用",
            "fieldOnlinePlayers" => "🎮 在線玩家",
            "morePlayers" => "…等共 {count} 位",
            "playersAuthor" => "Game Server Manager • 玩家列表",
            "playersTitle" => "👥 目前共有 {count} 位玩家在線",
            "noPlayersOnline" => "目前無人上線",
            "refreshButton" => "🔄 重新整理狀態",
            "notifyAuthor" => "伺服器狀態通知",
            "startTitle" => "🟢 {name} 已開服",
            "startDesc" => "伺服器已就緒，歡迎連線遊玩！",
            "maxPlayersLabel" => "👥 上限人數",
            "maxPlayersVal" => "{count} 人",
            "closingTitle" => "🟡 {name} 即將{action}",
            "closingDefaultMsg" => "伺服器正在倒數{action}，請盡快下線保存進度。",
            "closingAnnounceDesc" => "預計 <t:{unix}:R> 執行{action}\n> 📢 {msg}",
            "stoppedTitle" => "🔴 {name} 已安全關閉",
            "stoppedDesc" => "世界存檔已完成並安全停止服務。",
            "crashedAuthor" => "伺服器異常告警",
            "crashedTitle" => "⚠️ {name} 異常終止",
            "crashedDesc" => "進程非預期結束 (exit code: `{code}`)，請管理員檢查 `crash-logs/` 崩潰紀錄。",
            "statsAuthor" => "Game Server Manager • 玩家遊玩統計",
            "statsNotFoundTitle" => "📊 {name} - 找不到玩家紀錄",
            "statsNotFoundDesc" => "目前尚未累積到 `{player}` 的上線紀錄。",
            "statsPlayerTitle" => "📊 {player} 的遊玩統計",
            "statsOnline" => "🟢 目前在線中",
            "statsOffline" => "⚪ 目前離線",
            "statsServer" => "所屬伺服器：**{name}**",
            "statsTotalTime" => "⏱️ 累計遊玩時長",
            "statsSessions" => "🔁 登入次數",
            "statsSessionsVal" => "{count} 次",
            "statsPeakHour" => "🌟 最常出沒時段",
            "statsLastSeen" => "🕒 最後上線",
            "statsRankTitle" => "📊 {name} 玩家排行統計",
            "statsEmpty" => "目前尚未累積任何玩家在線紀錄，待玩家登入後會自動統計！",
            "alertAuthor" => "智慧顧服告警 (Smart Ops)",
            "emptyTitle" => "伺服器狀態",
            "emptyDesc" => "目前沒有設定任何公開伺服器。",
            "noPublicData" => "找不到公開的伺服器資料。",
            "noProfile" => "找不到目標伺服器設定檔。",
            "noProfileId" => "找不到伺服器設定檔：`{id}`",
            "wakeDenied" => "權限不足：此伺服器未開啟「允許 Discord 喚醒開服」，請聯繫管理員啟動。",
            "alreadyState" => "伺服器「{name}」目前狀態為 **{state}**，無需重複啟動。",
            "startedReply" => "🚀 已啟動伺服器 **{name}**（`{id}`），請稍候伺服器載入完成！",
            "startFailed" => "啟動失敗：{err}",
            "adminOnly" => "權限不足：只有指定管理員可使用此指令。",
            "specifyServerId" => "請指定伺服器 ID。",
            "saveSent" => "已送出 `{id}` 存檔指令。",
            "shutdownStarted" => "已啟動 `{id}` 安全關服倒數（{sec} 秒）。",
            "shutdownFailed" => "關服失敗：{err}",
            "actionFailed" => "操作失敗：{err}",
            "interactionError" => "處理指令時發生錯誤，請稍後再試。",
            "missingToken" => "尚未設定 DISCORD_TOKEN",
            "botNotReady" => "Discord 機器人尚未連線就緒（請先在全域整合設定啟用並填入有效 Token）",
            "syncMissingProfile" => "找不到伺服器設定檔 ({id})",
            "syncMissingChannel" => "尚未填寫狀態同步頻道 ID (statusChannelId)",
            "syncMissingName" => "狀態 {state} 尚未設定對應的頻道名稱",
            "syncUnsupportedChannel" => "目標頻道不支援更改名稱（請確認為文字或語音頻道 ID）",
            "errMissingPerms" => "權限不足：請確認 Discord 機器人擁有該頻道的「管理頻道 (Manage Channels)」權限",
            "errUnknownChannel" => "找不到頻道：請確認頻道 ID 是否正確，且機器人已加入該 Discord 伺服器",
            "errMissingAccess" => "無法存取該頻道：請確認機器人有權檢視與管理該頻道",
            "errInvalidForm" => "頻道名稱格式不合 Discord 規範: {msg}",
            "errInvalidToken" => "Discord Bot Token 無效或已重設，請重新檢查並貼上正確的 Token",
            "errGatewayClosed" => "Discord Gateway 連線異常中斷，請檢查網路環境或 Bot Intents 設定",
            _ => "",
        },
        Locale::En => match key {
            "statusFooter" => "ID: {id} • Live Probe",
            "actionRestart" => "restart",
            "actionShutdown" => "shutdown",
            "soon" => "shortly",
            "closingDesc" => "⚠️ **Scheduled safe {action} {when}**{notice}",
            "externalRunning" => "External Process",
            "fieldState" => "📡 Status",
            "fieldLatency" => "📶 Latency",
            "fieldVersion" => "🏷️ Version",
            "fieldPlayers" => "👥 Players",
            "fieldUptime" => "⏱️ Uptime",
            "fieldResources" => "💾 Resources",
            "fieldOnlinePlayers" => "🎮 Online Players",
            "morePlayers" => "…and {count} total",
            "playersAuthor" => "Game Server Manager • Players",
            "playersTitle" => "👥 {count} player(s) currently online",
            "noPlayersOnline" => "No players online",
            "refreshButton" => "🔄 Refresh Status",
            "notifyAuthor" => "Server Notification",
            "startTitle" => "🟢 {name} is Online",
            "startDesc" => "The server is ready — come join!",
            "maxPlayersLabel" => "👥 Max Players",
            "maxPlayersVal" => "{count}",
            "closingTitle" => "🟡 {name} is about to {action}",
            "closingDefaultMsg" => "Server {action} countdown started. Please save and log off.",
            "closingAnnounceDesc" => "Scheduled to {action} <t:{unix}:R>\n> 📢 {msg}",
            "stoppedTitle" => "🔴 {name} Stopped Safely",
            "stoppedDesc" => "World save completed and the server has shut down.",
            "crashedAuthor" => "Server Crash Alert",
            "crashedTitle" => "⚠️ {name} Crashed",
            "crashedDesc" => "Process exited unexpectedly (exit code: `{code}`). Please check `crash-logs/`.",
            "statsAuthor" => "Game Server Manager • Player Stats",
            "statsNotFoundTitle" => "📊 {name} - Player Not Found",
            "statsNotFoundDesc" => "No playtime records found for `{player}` yet.",
            "statsPlayerTitle" => "📊 Stats for {player}",
            "statsOnline" => "🟢 Currently Online",
            "statsOffline" => "⚪ Offline",
            "statsServer" => "Server: **{name}**",
            "statsTotalTime" => "⏱️ Total Playtime",
            "statsSessions" => "🔁 Sessions",
            "statsSessionsVal" => "{count}",
            "statsPeakHour" => "🌟 Peak Hour",
            "statsLastSeen" => "🕒 Last Seen",
            "statsRankTitle" => "📊 {name} Leaderboard",
            "statsEmpty" => "No player sessions recorded yet. Stats will appear after players join!",
            "alertAuthor" => "Smart Ops Alert",
            "emptyTitle" => "Server Status",
            "emptyDesc" => "No public servers are currently configured.",
            "noPublicData" => "No public server data found.",
            "noProfile" => "Target server profile not found.",
            "noProfileId" => "Server profile not found: `{id}`",
            "wakeDenied" => "Permission denied: Discord wake-on-start is not enabled for this server.",
            "alreadyState" => "Server **{name}** is already **{state}**.",
            "startedReply" => "🚀 Starting server **{name}** (`{id}`). Please wait until it is ready!",
            "startFailed" => "Failed to start: {err}",
            "adminOnly" => "Permission denied: Only configured admins can use this command.",
            "specifyServerId" => "Please specify a server ID.",
            "saveSent" => "World save command sent to `{id}`.",
            "shutdownStarted" => "Safe shutdown countdown started for `{id}` ({sec}s).",
            "shutdownFailed" => "Shutdown failed: {err}",
            "actionFailed" => "Action failed: {err}",
            "interactionError" => "An error occurred while processing the command. Please try again.",
            "missingToken" => "DISCORD_TOKEN is not configured",
            "botNotReady" => "Discord bot is not ready yet. Enable it and configure a valid token first.",
            "syncMissingProfile" => "Server profile not found ({id})",
            "syncMissingChannel" => "Status channel ID (statusChannelId) is empty",
            "syncMissingName" => "No channel name configured for state {state}",
            "syncUnsupportedChannel" => "Target channel does not support renaming (check channel ID).",
            "errMissingPerms" => "Missing Permissions: Grant \"Manage Channels\" permission to the bot.",
            "errUnknownChannel" => "Unknown Channel: Check the channel ID and verify the bot is in that guild.",
            "errMissingAccess" => "Missing Access: Ensure the bot can view and manage that channel.",
            "errInvalidForm" => "Invalid channel name format: {msg}",
            "errInvalidToken" => "Invalid Discord Bot Token. Please verify and re-paste your bot token.",
            "errGatewayClosed" => "Discord Gateway disconnected unexpectedly. Check network or Bot Intents settings.",
            _ => "",
        },
    }
}

pub fn bt(locale: Locale, key: &str, params: &[(&str, &str)]) -> String {
    let raw = bt_raw(locale, key);
    let base = if raw.is_empty() {
        let fb = bt_raw(Locale::ZhTw, key);
        if fb.is_empty() {
            return key.to_string();
        }
        fb
    } else {
        raw
    };
    let mut out = base.to_string();
    for (k, v) in params {
        out = out.replace(&format!("{{{k}}}"), v);
    }
    out
}

pub fn format_discord_error(err: &str, locale: Locale) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("invalid authentication")
        || lower.contains("invalid token")
    {
        return bt(locale, "errInvalidToken", &[]);
    }
    if lower.contains("missing permissions") {
        return bt(locale, "errMissingPerms", &[]);
    }
    if lower.contains("unknown channel") {
        return bt(locale, "errUnknownChannel", &[]);
    }
    if lower.contains("missing access") {
        return bt(locale, "errMissingAccess", &[]);
    }
    if lower.contains("invalid form body") || lower.contains("400 bad request") {
        return bt(locale, "errInvalidForm", &[("msg", err)]);
    }
    err.to_string()
}
