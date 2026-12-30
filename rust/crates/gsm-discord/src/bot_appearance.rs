use serde::{Deserialize, Serialize};
use std::time::Duration;

const DISCORD_API_BASE: &str = "https://discord.com/api/v10";
const DISCORD_CDN_BASE: &str = "https://cdn.discordapp.com";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscordBotProfileInfo {
    pub id: String,
    pub username: String,
    #[serde(rename = "avatarHash")]
    pub avatar_hash: Option<String>,
    #[serde(rename = "avatarUrl")]
    pub avatar_url: Option<String>,
    #[serde(rename = "bannerHash")]
    pub banner_hash: Option<String>,
    #[serde(rename = "bannerUrl")]
    pub banner_url: Option<String>,
    pub description: String,
    #[serde(rename = "appName")]
    pub app_name: String,
    #[serde(rename = "iconHash")]
    pub icon_hash: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiscordBotAppearanceUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "avatarDataUri", skip_serializing_if = "Option::is_none")]
    pub avatar_data_uri: Option<Option<String>>,
    #[serde(rename = "syncAppIcon", skip_serializing_if = "Option::is_none")]
    pub sync_app_icon: Option<bool>,
    #[serde(rename = "bannerDataUri", skip_serializing_if = "Option::is_none")]
    pub banner_data_uri: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct DiscordUserResp {
    id: Option<String>,
    username: Option<String>,
    avatar: Option<String>,
    banner: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct DiscordAppResp {
    id: Option<String>,
    name: Option<String>,
    description: Option<String>,
    icon: Option<String>,
}

pub fn normalize_discord_bot_token(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'').trim();
    trimmed
        .strip_prefix("Bot ")
        .or_else(|| trimmed.strip_prefix("bot "))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

fn require_token(token: &str) -> anyhow::Result<String> {
    let clean = normalize_discord_bot_token(token);
    if clean.is_empty() {
        anyhow::bail!("請先設定並儲存有效的 Discord Bot Token");
    }
    Ok(clean)
}

fn build_avatar_url(user_id: &str, hash: Option<&str>) -> Option<String> {
    let h = hash?;
    if user_id.is_empty() || h.is_empty() {
        return None;
    }
    let ext = if h.starts_with("a_") { "gif" } else { "png" };
    Some(format!("{DISCORD_CDN_BASE}/avatars/{user_id}/{h}.{ext}?size=256"))
}

fn build_banner_url(user_id: &str, hash: Option<&str>) -> Option<String> {
    let h = hash?;
    if user_id.is_empty() || h.is_empty() {
        return None;
    }
    let ext = if h.starts_with("a_") { "gif" } else { "png" };
    Some(format!("{DISCORD_CDN_BASE}/banners/{user_id}/{h}.{ext}?size=600"))
}

async fn parse_discord_json<T: for<'de> Deserialize<'de>>(
    res: reqwest::Response,
) -> anyhow::Result<T> {
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if status.is_success() {
        let parsed: T = serde_json::from_str(&text)
            .map_err(|e| anyhow::anyhow!("Discord API JSON parse error: {e}"))?;
        return Ok(parsed);
    }
    let val: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    let raw_msg = val
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {status}"));
    if status.as_u16() == 401 || status.as_u16() == 403 {
        anyhow::bail!("Discord Bot Token 無效或權限不足，請確認 Token 是否正確");
    }
    if status.as_u16() == 429 {
        anyhow::bail!("Discord API 操作過於頻繁（Rate Limit），請稍候幾分鐘再試");
    }
    if status.as_u16() == 400 {
        anyhow::bail!("圖片或欄位格式不符 Discord 規範：{raw_msg}");
    }
    anyhow::bail!("Discord API 請求失敗 ({status})：{raw_msg}");
}

pub async fn fetch_discord_bot_profile(token: &str) -> anyhow::Result<DiscordBotProfileInfo> {
    let clean = require_token(token)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;
    let auth = format!("Bot {clean}");
    let (user_res, app_res) = tokio::join!(
        client
            .get(format!("{DISCORD_API_BASE}/users/@me"))
            .header("Authorization", &auth)
            .send(),
        client
            .get(format!("{DISCORD_API_BASE}/applications/@me"))
            .header("Authorization", &auth)
            .send()
    );
    let user: DiscordUserResp = parse_discord_json(user_res?).await?;
    let app: DiscordAppResp = parse_discord_json(app_res?).await?;
    let id = user.id.or(app.id).unwrap_or_default();
    let username = user
        .username
        .or_else(|| app.name.clone())
        .unwrap_or_else(|| "Bot".to_string());
    let app_name = app.name.unwrap_or_else(|| username.clone());
    let avatar_url = build_avatar_url(&id, user.avatar.as_deref());
    let banner_url = build_banner_url(&id, user.banner.as_deref());
    Ok(DiscordBotProfileInfo {
        id,
        username,
        avatar_hash: user.avatar,
        avatar_url,
        banner_hash: user.banner,
        banner_url,
        description: app.description.unwrap_or_default(),
        app_name,
        icon_hash: app.icon,
    })
}

pub async fn update_discord_bot_profile(
    token: &str,
    update: DiscordBotAppearanceUpdate,
) -> anyhow::Result<DiscordBotProfileInfo> {
    let clean = require_token(token)?;
    if let Some(ref desc) = update.description {
        if desc.chars().count() > 400 {
            anyhow::bail!("機器人簡介（關於我）不可超過 400 個字元");
        }
    }
    if let Some(ref uname) = update.username {
        let len = uname.trim().chars().count();
        if !(2..=32).contains(&len) {
            anyhow::bail!("機器人名稱長度需介於 2 到 32 個字元之間");
        }
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let auth = format!("Bot {clean}");

    let mut user_body = serde_json::Map::new();
    if let Some(ref uname) = update.username {
        user_body.insert("username".to_string(), serde_json::json!(uname.trim()));
    }
    if let Some(ref av) = update.avatar_data_uri {
        user_body.insert("avatar".to_string(), serde_json::json!(av));
    }
    if let Some(ref bn) = update.banner_data_uri {
        user_body.insert("banner".to_string(), serde_json::json!(bn));
    }

    let mut user: Option<DiscordUserResp> = None;
    if !user_body.is_empty() {
        let res = client
            .patch(format!("{DISCORD_API_BASE}/users/@me"))
            .header("Authorization", &auth)
            .json(&serde_json::Value::Object(user_body))
            .send()
            .await?;
        user = Some(parse_discord_json(res).await?);
    }

    let mut app_body = serde_json::Map::new();
    if let Some(ref desc) = update.description {
        app_body.insert("description".to_string(), serde_json::json!(desc));
    }
    if let Some(ref av) = update.avatar_data_uri {
        if update.sync_app_icon != Some(false) {
            app_body.insert("icon".to_string(), serde_json::json!(av));
        }
    }

    let mut app: Option<DiscordAppResp> = None;
    if !app_body.is_empty() {
        let res = client
            .patch(format!("{DISCORD_API_BASE}/applications/@me"))
            .header("Authorization", &auth)
            .json(&serde_json::Value::Object(app_body))
            .send()
            .await?;
        app = Some(parse_discord_json(res).await?);
    }

    let user = match user {
        Some(u) => u,
        None => {
            let res = client
                .get(format!("{DISCORD_API_BASE}/users/@me"))
                .header("Authorization", &auth)
                .send()
                .await?;
            parse_discord_json(res).await?
        }
    };
    let app = match app {
        Some(a) => a,
        None => {
            let res = client
                .get(format!("{DISCORD_API_BASE}/applications/@me"))
                .header("Authorization", &auth)
                .send()
                .await?;
            parse_discord_json(res).await?
        }
    };

    let id = user.id.or(app.id).unwrap_or_default();
    let username = user
        .username
        .or_else(|| app.name.clone())
        .unwrap_or_else(|| "Bot".to_string());
    let app_name = app.name.unwrap_or_else(|| username.clone());
    let avatar_url = build_avatar_url(&id, user.avatar.as_deref());
    let banner_url = build_banner_url(&id, user.banner.as_deref());
    Ok(DiscordBotProfileInfo {
        id,
        username,
        avatar_hash: user.avatar,
        avatar_url,
        banner_hash: user.banner,
        banner_url,
        description: app.description.unwrap_or_default(),
        app_name,
        icon_hash: app.icon,
    })
}

#[cfg(test)]
mod tests {
    use super::normalize_discord_bot_token;

    #[test]
    fn normalize_discord_bot_token_strips_quotes_and_prefix() {
        assert_eq!(normalize_discord_bot_token("  Bot abc.def.ghi  "), "abc.def.ghi");
        assert_eq!(normalize_discord_bot_token("\"bot abc.def.ghi\""), "abc.def.ghi");
        assert_eq!(normalize_discord_bot_token("'  abc.def.ghi  '"), "abc.def.ghi");
        assert_eq!(normalize_discord_bot_token("   "), "");
    }
}
