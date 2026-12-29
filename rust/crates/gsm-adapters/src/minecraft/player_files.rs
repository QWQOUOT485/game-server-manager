use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MinecraftWhitelistEntry {
    pub uuid: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MinecraftOpEntry {
    pub uuid: String,
    pub name: String,
    pub level: i32,
    #[serde(rename = "bypassesPlayerLimit", skip_serializing_if = "Option::is_none")]
    pub bypasses_player_limit: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MinecraftBanEntry {
    pub uuid: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MinecraftPlayerLists {
    pub whitelist: Vec<MinecraftWhitelistEntry>,
    pub ops: Vec<MinecraftOpEntry>,
    pub banned: Vec<MinecraftBanEntry>,
}

fn read_json_vec<T: for<'de> Deserialize<'de>>(path: &Path) -> Vec<T> {
    if !path.is_file() {
        return Vec::new();
    }
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<T>>(&s).ok())
        .unwrap_or_default()
}

pub fn read_minecraft_player_lists(working_dir: &str) -> MinecraftPlayerLists {
    if working_dir.trim().is_empty() {
        return MinecraftPlayerLists::default();
    }
    let dir = Path::new(working_dir);
    MinecraftPlayerLists {
        whitelist: read_json_vec(&dir.join("whitelist.json")),
        ops: read_json_vec(&dir.join("ops.json")),
        banned: read_json_vec(&dir.join("banned-players.json")),
    }
}
