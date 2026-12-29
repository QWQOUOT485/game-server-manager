use crate::types::{AdapterKind, QuickCommandItem};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

fn qc(
    id: &str,
    label: &str,
    command: &str,
    category: &str,
    confirm: bool,
) -> QuickCommandItem {
    QuickCommandItem {
        id: id.to_string(),
        label: label.to_string(),
        command: command.to_string(),
        category: Some(category.to_string()),
        confirm: if confirm { Some(true) } else { None },
        fill_only: None,
    }
}

pub fn get_default_quick_commands(adapter: AdapterKind) -> Vec<QuickCommandItem> {
    match adapter {
        AdapterKind::Minecraft => vec![
            qc("mc-list", "查看在線", "list", "常用", false),
            qc("mc-save", "強制存檔", "save-all flush", "常用", false),
            qc("mc-say", "全服廣播", "say {公告內容}", "常用", false),
            qc("mc-tps", "效能 TPS", "tick query", "常用", false),
            qc("mc-day", "切換白天", "time set day", "世界", false),
            qc("mc-clear-weather", "天氣放晴", "weather clear", "世界", false),
            qc("mc-keep-inv", "死亡不掉落", "gamerule keepInventory true", "世界", false),
            qc("mc-clear-items", "清除掉落物", "kill @e[type=item]", "世界", true),
            qc("mc-tp", "傳送玩家", "tp {玩家} {目標玩家}", "玩家", false),
            qc("mc-gamemode", "切換模式", "gamemode {模式} {玩家}", "玩家", false),
            qc("mc-give", "給予物品", "give {玩家} {物品ID} {數量}", "玩家", false),
        ],
        AdapterKind::Palworld => vec![
            qc("pal-announce", "全服廣播", "announce {公告內容}", "常用", false),
            qc("pal-save", "立即存檔", "save", "常用", false),
        ],
        AdapterKind::Terraria => vec![
            qc("tr-save", "儲存世界", "save", "常用", false),
            qc("tr-playing", "在線玩家", "playing", "常用", false),
            qc("tr-say", "全服廣播", "say {公告內容}", "常用", false),
            qc("tr-dawn", "切換黎明", "dawn", "世界", false),
            qc("tr-settle", "結算液體", "settle", "世界", false),
        ],
        AdapterKind::Valheim => vec![
            qc("vh-save", "保存世界", "save", "常用", false),
            qc("vh-info", "狀態資訊", "info", "常用", false),
        ],
        AdapterKind::Satisfactory => vec![qc(
            "sf-save",
            "儲存存檔",
            "server.SaveGame {存檔名稱}",
            "常用",
            false,
        )],
        AdapterKind::SevenDays => vec![
            qc("7d-lp", "在線玩家", "listplayers", "常用", false),
            qc("7d-save", "儲存世界", "saveworld", "常用", false),
            qc("7d-say", "全服廣播", "say \"{公告內容}\"", "常用", false),
        ],
        AdapterKind::Factorio => vec![
            qc("fac-save", "立即存檔", "/server-save", "常用", false),
            qc("fac-players", "在線玩家", "/players online", "常用", false),
            qc("fac-shout", "全服公告", "{公告內容}", "常用", false),
        ],
        AdapterKind::Generic => vec![
            qc("gen-say", "全服廣播", "say {公告內容}", "常用", false),
            qc("gen-save", "立即存檔", "save", "常用", false),
        ],
    }
}

pub fn sanitize_quick_commands(raw: &[serde_json::Value]) -> Vec<QuickCommandItem> {
    let mut out = Vec::new();
    for (idx, entry) in raw.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let label = obj
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let command = obj
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if label.is_empty() || command.is_empty() {
            continue;
        }
        let id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("qc-{}", idx + 1));
        let category = obj
            .get("category")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let confirm = obj.get("confirm").and_then(|v| v.as_bool()) == Some(true);
        let fill_only = obj.get("fillOnly").and_then(|v| v.as_bool()) == Some(true);
        out.push(QuickCommandItem {
            id,
            label,
            command,
            category,
            confirm: if confirm { Some(true) } else { None },
            fill_only: if fill_only { Some(true) } else { None },
        });
    }
    out
}

static PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{([^{}\r\n]+)\}").expect("valid regex"));

pub fn extract_command_placeholders(template: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for cap in PLACEHOLDER_RE.captures_iter(template) {
        let name = cap[1].trim();
        if name.is_empty() || name.contains(':') {
            continue;
        }
        if seen.insert(name.to_string()) {
            ordered.push(name.to_string());
        }
    }
    ordered
}

pub fn render_command_lines(template: &str, values: &HashMap<String, String>) -> Vec<String> {
    let substituted = PLACEHOLDER_RE.replace_all(template, |caps: &regex::Captures| {
        let key = caps[1].trim();
        if let Some(val) = values.get(key) {
            val.replace(['\r', '\n'], " ")
        } else if key.contains(':') {
            caps[0].to_string()
        } else {
            String::new()
        }
    });
    substituted
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}
