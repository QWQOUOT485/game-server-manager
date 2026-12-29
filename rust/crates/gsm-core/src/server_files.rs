use crate::path_utils::{is_path_inside, iso_now, normalize_path_for_compare};
use crate::types::AdapterKind;
use chrono::{DateTime, Utc};
use flate2::read::GzDecoder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use zip::ZipArchive;

pub const MAX_MOD_UPLOAD_BYTES: u64 = 256 * 1024 * 1024;
const MAX_LOG_READ_BYTES: u64 = 16 * 1024 * 1024;

static VALID_PROP_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._-]+$").expect("regex"));
static ERROR_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(ERROR|FATAL|Exception|Caused by:|Traceback|Crash)").expect("regex")
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerPropertyEntry {
    pub key: String,
    pub value: String,
    pub label: String,
    #[serde(rename = "type")]
    pub prop_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(rename = "requiresRestart")]
    pub requires_restart: bool,
    pub known: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadPropertiesResult {
    pub exists: bool,
    #[serde(rename = "filePath")]
    pub file_path: String,
    pub entries: Vec<ServerPropertyEntry>,
    #[serde(rename = "rawMap")]
    pub raw_map: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WritePropertiesResult {
    pub ok: bool,
    #[serde(rename = "filePath")]
    pub file_path: String,
    #[serde(rename = "changedKeys")]
    pub changed_keys: Vec<String>,
    #[serde(rename = "requiresRestartKeys")]
    pub requires_restart_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModItemInfo {
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub enabled: bool,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "modifiedAt")]
    pub modified_at: String,
    #[serde(rename = "modId", skip_serializing_if = "Option::is_none")]
    pub mod_id: Option<String>,
    #[serde(rename = "modName", skip_serializing_if = "Option::is_none")]
    pub mod_name: Option<String>,
    #[serde(rename = "modVersion", skip_serializing_if = "Option::is_none")]
    pub mod_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListModsResult {
    #[serde(rename = "modsDir")]
    pub mods_dir: String,
    #[serde(rename = "relativeDir")]
    pub relative_dir: String,
    #[serde(rename = "allowedExtensions")]
    pub allowed_extensions: Vec<String>,
    pub exists: bool,
    pub mods: Vec<ModItemInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToggleModResult {
    #[serde(rename = "fileName")]
    pub file_name: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportModsResult {
    pub imported: Vec<String>,
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogFileInfo {
    pub id: String,
    pub name: String,
    pub source: String,
    #[serde(rename = "filePath")]
    pub file_path: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "modifiedAt")]
    pub modified_at: String,
    pub compressed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadLogResult {
    #[serde(rename = "filePath")]
    pub file_path: String,
    pub content: String,
    #[serde(rename = "totalLines")]
    pub total_lines: usize,
    #[serde(rename = "matchedLines")]
    pub matched_lines: usize,
    #[serde(rename = "errorSummary")]
    pub error_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteLogResult {
    pub deleted: bool,
    pub truncated: bool,
}

struct PropMeta {
    key: &'static str,
    label: &'static str,
    prop_type: &'static str,
    options: Option<&'static [&'static str]>,
    requires_restart: bool,
}

const KNOWN_MC_PROPS: &[PropMeta] = &[
    PropMeta { key: "motd", label: "伺服器簡介 (MOTD)", prop_type: "string", options: None, requires_restart: true },
    PropMeta { key: "max-players", label: "最大玩家人數", prop_type: "number", options: None, requires_restart: true },
    PropMeta { key: "difficulty", label: "遊戲難度", prop_type: "select", options: Some(&["peaceful", "easy", "normal", "hard"]), requires_restart: false },
    PropMeta { key: "gamemode", label: "預設遊戲模式", prop_type: "select", options: Some(&["survival", "creative", "adventure", "spectator"]), requires_restart: false },
    PropMeta { key: "pvp", label: "允許玩家對戰 (PvP)", prop_type: "boolean", options: None, requires_restart: true },
    PropMeta { key: "view-distance", label: "伺服器視距 (Chunks)", prop_type: "number", options: None, requires_restart: true },
    PropMeta { key: "simulation-distance", label: "模擬距離 (Chunks)", prop_type: "number", options: None, requires_restart: true },
    PropMeta { key: "online-mode", label: "正版驗證 (online-mode)", prop_type: "boolean", options: None, requires_restart: true },
    PropMeta { key: "white-list", label: "啟用白名單 (white-list)", prop_type: "boolean", options: None, requires_restart: false },
    PropMeta { key: "allow-flight", label: "允許飛行 (allow-flight)", prop_type: "boolean", options: None, requires_restart: true },
    PropMeta { key: "spawn-protection", label: "重生點保護半徑", prop_type: "number", options: None, requires_restart: true },
    PropMeta { key: "server-port", label: "伺服器連接埠", prop_type: "number", options: None, requires_restart: true },
    PropMeta { key: "enable-rcon", label: "啟用 RCON 遠端控制", prop_type: "boolean", options: None, requires_restart: true },
    PropMeta { key: "rcon.port", label: "RCON 連接埠", prop_type: "number", options: None, requires_restart: true },
];

pub fn default_mod_location(adapter: AdapterKind) -> (&'static str, Vec<&'static str>) {
    match adapter {
        AdapterKind::Minecraft => ("mods", vec![".jar"]),
        AdapterKind::Palworld => ("Pal/Content/Paks", vec![".pak"]),
        AdapterKind::Valheim => ("BepInEx/plugins", vec![".dll"]),
        AdapterKind::Factorio => ("mods", vec![".zip"]),
        AdapterKind::SevenDays => ("Mods", vec![".zip", ".xml", ".dll"]),
        AdapterKind::Terraria => ("Mods", vec![".tmod"]),
        AdapterKind::Satisfactory => ("FactoryGame/Mods", vec![".smod", ".pak", ".zip"]),
        AdapterKind::Generic => ("mods", vec!["*"]),
    }
}

pub fn resolve_mods_dir(working_dir: &str, adapter: AdapterKind) -> PathBuf {
    let (rel, _) = default_mod_location(adapter);
    Path::new(working_dir).join(rel)
}

pub fn resolve_allowed_mod_extensions(adapter: AdapterKind) -> Vec<String> {
    let (_, exts) = default_mod_location(adapter);
    exts.into_iter().map(str::to_string).collect()
}

pub fn assert_safe_mod_file_name(
    mods_dir: &Path,
    file_name: &str,
    allowed_exts: &[String],
) -> anyhow::Result<PathBuf> {
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', ':', '\0'])
    {
        anyhow::bail!("非法的模組檔名");
    }
    let lower = trimmed.to_ascii_lowercase();
    let base_lower = lower.strip_suffix(".disabled").unwrap_or(&lower);
    let allow_all = allowed_exts.iter().any(|e| e == "*");
    if !allow_all
        && !allowed_exts
            .iter()
            .any(|ext| base_lower.ends_with(&ext.to_ascii_lowercase()))
    {
        anyhow::bail!(
            "不支援的模組副檔名（允許：{}）",
            allowed_exts.join(", ")
        );
    }
    let candidate = mods_dir.join(trimmed);
    if !is_path_inside(&candidate, mods_dir, false) {
        anyhow::bail!("檔案路徑超出 mods 目錄範圍");
    }
    Ok(candidate)
}

fn unescape_prop_value(raw: &str) -> String {
    raw.replace("\\:", ":").replace("\\=", "=")
}

fn parse_properties_text(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if !key.is_empty() {
            map.insert(key.to_string(), unescape_prop_value(v.trim()));
        }
    }
    map
}

pub fn read_server_properties(working_dir: &str) -> ReadPropertiesResult {
    if working_dir.trim().is_empty() {
        return ReadPropertiesResult {
            exists: false,
            file_path: String::new(),
            entries: Vec::new(),
            raw_map: HashMap::new(),
        };
    }
    let fp = Path::new(working_dir).join("server.properties");
    if !fp.exists() {
        return ReadPropertiesResult {
            exists: false,
            file_path: fp.to_string_lossy().to_string(),
            entries: Vec::new(),
            raw_map: HashMap::new(),
        };
    }
    let content = fs::read_to_string(&fp).unwrap_or_default();
    let raw_map = parse_properties_text(&content);
    let mut entries = Vec::new();
    let mut seen = HashSet::new();

    for meta in KNOWN_MC_PROPS {
        if let Some(val) = raw_map.get(meta.key) {
            seen.insert(meta.key.to_string());
            entries.push(ServerPropertyEntry {
                key: meta.key.to_string(),
                value: val.clone(),
                label: meta.label.to_string(),
                prop_type: meta.prop_type.to_string(),
                options: meta
                    .options
                    .map(|opts| opts.iter().map(|s| s.to_string()).collect()),
                requires_restart: meta.requires_restart,
                known: true,
            });
        }
    }

    let mut extra_keys: Vec<_> = raw_map
        .keys()
        .filter(|k| !seen.contains(*k))
        .cloned()
        .collect();
    extra_keys.sort();
    for k in extra_keys {
        if let Some(val) = raw_map.get(&k) {
            entries.push(ServerPropertyEntry {
                key: k.clone(),
                value: val.clone(),
                label: k,
                prop_type: "string".to_string(),
                options: None,
                requires_restart: true,
                known: false,
            });
        }
    }

    ReadPropertiesResult {
        exists: true,
        file_path: fp.to_string_lossy().to_string(),
        entries,
        raw_map,
    }
}

pub fn write_server_properties(
    working_dir: &str,
    updates: &HashMap<String, String>,
) -> anyhow::Result<WritePropertiesResult> {
    if working_dir.trim().is_empty() {
        anyhow::bail!("尚未設定伺服器工作目錄 (workingDir)");
    }
    let fp = Path::new(working_dir).join("server.properties");
    if !fp.exists() {
        anyhow::bail!("找不到 server.properties：{}", fp.display());
    }
    let original = fs::read_to_string(&fp)?;
    let old_map = parse_properties_text(&original);
    let mut sanitized_updates: HashMap<String, String> = HashMap::new();
    for (k, v) in updates {
        let key = k.trim();
        if !VALID_PROP_KEY.is_match(key) {
            continue;
        }
        let clean_val = v.replace(['\r', '\n'], " ");
        sanitized_updates.insert(key.to_string(), clean_val);
    }

    let mut remaining = sanitized_updates.clone();
    let mut changed_keys = Vec::new();
    let mut requires_restart_keys = Vec::new();
    let mut next_lines = Vec::new();

    for line in original.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
            next_lines.push(line.to_string());
            continue;
        }
        let Some((k, _)) = line.split_once('=') else {
            next_lines.push(line.to_string());
            continue;
        };
        let key = k.trim();
        if let Some(new_val) = remaining.remove(key) {
            let old_val = old_map.get(key).map(String::as_str).unwrap_or("");
            if old_val != new_val {
                changed_keys.push(key.to_string());
                let needs_restart = KNOWN_MC_PROPS
                    .iter()
                    .find(|m| m.key == key)
                    .map(|m| m.requires_restart)
                    .unwrap_or(true);
                if needs_restart {
                    requires_restart_keys.push(key.to_string());
                }
            }
            next_lines.push(format!("{key}={new_val}"));
        } else {
            next_lines.push(line.to_string());
        }
    }

    let mut extra: Vec<_> = remaining.into_iter().collect();
    extra.sort_by(|a, b| a.0.cmp(&b.0));
    for (k, v) in extra {
        changed_keys.push(k.clone());
        let needs_restart = KNOWN_MC_PROPS
            .iter()
            .find(|m| m.key == k)
            .map(|m| m.requires_restart)
            .unwrap_or(true);
        if needs_restart {
            requires_restart_keys.push(k.clone());
        }
        next_lines.push(format!("{k}={v}"));
    }

    let content = format!("{}\n", next_lines.join("\n"));
    let tmp = fp.with_extension("properties.tmp");
    fs::write(&tmp, content)?;
    fs::rename(&tmp, &fp)?;

    Ok(WritePropertiesResult {
        ok: true,
        file_path: fp.to_string_lossy().to_string(),
        changed_keys,
        requires_restart_keys,
    })
}

fn read_zip_text(archive: &mut ZipArchive<File>, entry_name: &str, max_bytes: usize) -> Option<String> {
    let mut entry = archive.by_name(entry_name).ok()?;
    if entry.size() > (max_bytes as u64) * 4 {
        return None;
    }
    let mut buf = Vec::new();
    entry
        .by_ref()
        .take(max_bytes as u64)
        .read_to_end(&mut buf)
        .ok()?;
    String::from_utf8(buf).ok()
}

fn extract_mod_metadata(path: &Path) -> (Option<String>, Option<String>, Option<String>) {
    let lower = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let base = lower.strip_suffix(".disabled").unwrap_or(&lower);
    if !base.ends_with(".jar") && !base.ends_with(".zip") && !base.ends_with(".smod") {
        return (None, None, None);
    }
    let Ok(file) = File::open(path) else {
        return (None, None, None);
    };
    let Ok(mut zip) = ZipArchive::new(file) else {
        return (None, None, None);
    };
    // Fabric
    if let Some(txt) = read_zip_text(&mut zip, "fabric.mod.json", 128 * 1024) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
            return (
                v.get("id").and_then(|x| x.as_str()).map(str::to_string),
                v.get("name").and_then(|x| x.as_str()).map(str::to_string),
                v.get("version").and_then(|x| x.as_str()).map(str::to_string),
            );
        }
    }
    // Factorio info.json (at root or inside top-level folder)
    if base.ends_with(".zip") {
        if let Some(txt) = read_zip_text(&mut zip, "info.json", 64 * 1024) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
                return (
                    v.get("name").and_then(|x| x.as_str()).map(str::to_string),
                    v.get("title")
                        .or_else(|| v.get("name"))
                        .and_then(|x| x.as_str())
                        .map(str::to_string),
                    v.get("version").and_then(|x| x.as_str()).map(str::to_string),
                );
            }
        }
    }
    // Forge / NeoForge mods.toml
    for cand in ["META-INF/neoforge.mods.toml", "META-INF/mods.toml"] {
        if let Some(txt) = read_zip_text(&mut zip, cand, 128 * 1024) {
            let pick = |key: &str| -> Option<String> {
                let re = Regex::new(&format!(r#"(?m)^\s*{key}\s*=\s*"([^"]+)""#)).ok()?;
                re.captures(&txt).map(|c| c[1].to_string())
            };
            return (pick("modId"), pick("displayName"), pick("version"));
        }
    }
    (None, None, None)
}

pub fn list_mods(working_dir: &str, adapter: AdapterKind) -> ListModsResult {
    let (rel_dir, _) = default_mod_location(adapter);
    let allowed = resolve_allowed_mod_extensions(adapter);
    if working_dir.trim().is_empty() {
        return ListModsResult {
            mods_dir: String::new(),
            relative_dir: rel_dir.to_string(),
            allowed_extensions: allowed,
            exists: false,
            mods: Vec::new(),
        };
    }
    let mods_dir = resolve_mods_dir(working_dir, adapter);
    if !mods_dir.exists() {
        return ListModsResult {
            mods_dir: mods_dir.to_string_lossy().to_string(),
            relative_dir: rel_dir.to_string(),
            allowed_extensions: allowed,
            exists: false,
            mods: Vec::new(),
        };
    }
    let allow_all = allowed.iter().any(|e| e == "*");
    let mut mods = Vec::new();
    if let Ok(entries) = fs::read_dir(&mods_dir) {
        for e in entries.filter_map(|e| e.ok()) {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            let enabled = !lower.ends_with(".disabled");
            let base_name = if enabled {
                name.clone()
            } else {
                name[..name.len() - ".disabled".len()].to_string()
            };
            let base_lower = base_name.to_ascii_lowercase();
            if !allow_all
                && !allowed
                    .iter()
                    .any(|ext| base_lower.ends_with(&ext.to_ascii_lowercase()))
            {
                continue;
            }
            let Ok(meta) = e.metadata() else {
                continue;
            };
            let modified_at = meta
                .modified()
                .ok()
                .map(|t| {
                    let dt: DateTime<Utc> = t.into();
                    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .unwrap_or_else(iso_now);
            let (mod_id, mod_name, mod_version) = extract_mod_metadata(&p);
            mods.push(ModItemInfo {
                file_name: name,
                display_name: base_name,
                enabled,
                size_bytes: meta.len(),
                modified_at,
                mod_id,
                mod_name,
                mod_version,
            });
        }
    }
    mods.sort_by(|a, b| a.display_name.to_ascii_lowercase().cmp(&b.display_name.to_ascii_lowercase()));
    ListModsResult {
        mods_dir: mods_dir.to_string_lossy().to_string(),
        relative_dir: rel_dir.to_string(),
        allowed_extensions: allowed,
        exists: true,
        mods,
    }
}

pub fn toggle_mod(
    working_dir: &str,
    file_name: &str,
    enable: bool,
    adapter: AdapterKind,
) -> anyhow::Result<ToggleModResult> {
    let mods_dir = resolve_mods_dir(working_dir, adapter);
    let allowed = resolve_allowed_mod_extensions(adapter);
    let src = assert_safe_mod_file_name(&mods_dir, file_name, &allowed)?;
    if !src.exists() {
        anyhow::bail!("找不到模組檔案：{file_name}");
    }
    let clean = file_name.trim();
    let lower = clean.to_ascii_lowercase();
    let next_name = if enable {
        if lower.ends_with(".disabled") {
            clean[..clean.len() - ".disabled".len()].to_string()
        } else {
            clean.to_string()
        }
    } else if lower.ends_with(".disabled") {
        clean.to_string()
    } else {
        format!("{clean}.disabled")
    };
    let dst = assert_safe_mod_file_name(&mods_dir, &next_name, &allowed)?;
    if src != dst {
        fs::rename(&src, &dst)?;
    }
    Ok(ToggleModResult {
        file_name: next_name,
        enabled: enable,
    })
}

pub fn import_mods(
    working_dir: &str,
    source_paths: &[String],
    adapter: AdapterKind,
) -> anyhow::Result<ImportModsResult> {
    let mods_dir = resolve_mods_dir(working_dir, adapter);
    let allowed = resolve_allowed_mod_extensions(adapter);
    fs::create_dir_all(&mods_dir)?;
    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    for raw in source_paths {
        let src = Path::new(raw);
        if !src.is_file() {
            skipped.push(raw.clone());
            continue;
        }
        let name = src
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        match assert_safe_mod_file_name(&mods_dir, &name, &allowed) {
            Ok(dst) => {
                fs::copy(src, dst)?;
                imported.push(name);
            }
            Err(_) => skipped.push(name),
        }
    }
    Ok(ImportModsResult { imported, skipped })
}

pub fn delete_mod(working_dir: &str, file_name: &str, adapter: AdapterKind) -> anyhow::Result<bool> {
    let mods_dir = resolve_mods_dir(working_dir, adapter);
    let allowed = resolve_allowed_mod_extensions(adapter);
    let target = assert_safe_mod_file_name(&mods_dir, file_name, &allowed)?;
    if target.exists() {
        fs::remove_file(target)?;
        return Ok(true);
    }
    Ok(false)
}

pub fn list_log_files(working_dir: &str, crash_logs_dir: Option<&Path>) -> Vec<LogFileInfo> {
    let mut out = Vec::new();
    let collect = |dir: &Path, source: &str, list: &mut Vec<LogFileInfo>| {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for e in entries.filter_map(|e| e.ok()) {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            let lower = name.to_ascii_lowercase();
            let compressed = lower.ends_with(".log.gz") || lower.ends_with(".gz");
            if !compressed && !lower.ends_with(".log") && !lower.ends_with(".txt") {
                continue;
            }
            let Ok(meta) = e.metadata() else {
                continue;
            };
            let modified_at = meta
                .modified()
                .ok()
                .map(|t| {
                    let dt: DateTime<Utc> = t.into();
                    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .unwrap_or_else(iso_now);
            let fp = p.to_string_lossy().to_string();
            list.push(LogFileInfo {
                id: format!("{source}:{name}"),
                name,
                source: source.to_string(),
                file_path: fp,
                size_bytes: meta.len(),
                modified_at,
                compressed,
            });
        }
    };
    if !working_dir.trim().is_empty() {
        collect(&Path::new(working_dir).join("logs"), "logs", &mut out);
        collect(
            &Path::new(working_dir).join("crash-reports"),
            "crash-reports",
            &mut out,
        );
    }
    if let Some(cd) = crash_logs_dir {
        collect(cd, "app-crash", &mut out);
    }
    out.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    out
}

fn ensure_allowed_log_path(file_path: &str, allowed_dirs: &[PathBuf]) -> anyhow::Result<PathBuf> {
    let target = Path::new(file_path.trim());
    if file_path.trim().is_empty() || !target.exists() || !target.is_file() {
        anyhow::bail!("找不到指定的日誌檔案");
    }
    let allowed = allowed_dirs
        .iter()
        .any(|d| !d.as_os_str().is_empty() && is_path_inside(target, d, true));
    if !allowed {
        anyhow::bail!("拒絕存取未授權的日誌路徑");
    }
    Ok(target.to_path_buf())
}

pub fn read_log_file(
    file_path: &str,
    allowed_dirs: &[PathBuf],
    errors_only: bool,
    search: Option<&str>,
    max_lines: Option<usize>,
) -> anyhow::Result<ReadLogResult> {
    let path = ensure_allowed_log_path(file_path, allowed_dirs)?;
    let lower = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let raw_bytes = if lower.ends_with(".gz") {
        let f = File::open(&path)?;
        let mut gz = GzDecoder::new(f);
        let mut buf = Vec::new();
        gz.by_ref().take(MAX_LOG_READ_BYTES).read_to_end(&mut buf)?;
        buf
    } else {
        let f = File::open(&path)?;
        let mut buf = Vec::new();
        f.take(MAX_LOG_READ_BYTES).read_to_end(&mut buf)?;
        buf
    };
    let text = String::from_utf8_lossy(&raw_bytes);
    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len();
    let search_lower = search
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let error_lines: Vec<&str> = all_lines
        .iter()
        .copied()
        .filter(|l| ERROR_LINE_RE.is_match(l))
        .collect();

    let mut matched: Vec<&str> = all_lines
        .into_iter()
        .filter(|l| {
            if errors_only && !ERROR_LINE_RE.is_match(l) {
                return false;
            }
            if let Some(ref q) = search_lower {
                if !l.to_ascii_lowercase().contains(q) {
                    return false;
                }
            }
            true
        })
        .collect();
    let matched_lines = matched.len();
    let limit = max_lines.unwrap_or(1000).clamp(1, 5000);
    if matched.len() > limit {
        matched = matched[matched.len() - limit..].to_vec();
    }

    Ok(ReadLogResult {
        file_path: path.to_string_lossy().to_string(),
        content: matched.join("\n"),
        total_lines,
        matched_lines,
        error_summary: error_lines.into_iter().rev().take(200).rev().collect::<Vec<_>>().join("\n"),
    })
}

pub fn read_raw_log_file_bytes(
    file_path: &str,
    allowed_dirs: &[PathBuf],
) -> anyhow::Result<(String, Vec<u8>)> {
    let path = ensure_allowed_log_path(file_path, allowed_dirs)?;
    let meta = fs::metadata(&path)?;
    if meta.len() > 25 * 1024 * 1024 {
        anyhow::bail!("日誌檔案過大（超過 25 MB 傳輸上限）");
    }
    let bytes = fs::read(&path)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "server.log".to_string());
    Ok((name, bytes))
}

pub fn delete_log_file(
    file_path: &str,
    allowed_dirs: &[PathBuf],
) -> anyhow::Result<DeleteLogResult> {
    let path = ensure_allowed_log_path(file_path, allowed_dirs)?;
    let norm = normalize_path_for_compare(&path);
    match fs::remove_file(&path) {
        Ok(()) => Ok(DeleteLogResult {
            deleted: true,
            truncated: false,
        }),
        Err(_) => {
            // If locked by running server (e.g. latest.log), truncate instead
            if norm.ends_with(".log") {
                fs::write(&path, "")?;
                Ok(DeleteLogResult {
                    deleted: false,
                    truncated: true,
                })
            } else {
                anyhow::bail!("無法刪除日誌檔案（可能正在使用中）")
            }
        }
    }
}
