use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

pub const ENCRYPTED_SECRET_PREFIX: &str = "enc:win-dpapi:";
pub const LEGACY_ENCRYPTED_SECRET_PREFIX: &str = "enc:dpapi:";

pub fn is_valid_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_port(port: u16) -> bool {
    port >= 1
}

pub fn parse_valid_port(raw: &str, fallback: Option<u16>) -> Option<u16> {
    let trimmed = raw.trim();
    if let Ok(n) = trimmed.parse::<u32>() {
        if (1..=65535).contains(&n) {
            return Some(n as u16);
        }
    }
    fallback
}

pub fn normalize_lexical_path(p: &Path) -> PathBuf {
    let mut abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(p)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::Prefix(pref) => out.push(pref.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    if out.as_os_str().is_empty() {
        abs = std::env::current_dir().unwrap_or_default();
        return abs;
    }
    out
}

pub fn normalize_path_for_compare(p: &Path) -> String {
    let norm = normalize_lexical_path(p);
    let mut s = norm.to_string_lossy().to_string();
    // Strip Windows extended-length verbatim prefix \\?\
    if cfg!(windows) {
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            s = stripped.to_string();
        }
        s = s.to_lowercase();
    }
    while s.len() > 3 && (s.ends_with('\\') || s.ends_with('/')) {
        s.pop();
    }
    s
}

pub fn is_same_or_parent(candidate: &Path, target: &Path) -> bool {
    let cand = normalize_path_for_compare(candidate);
    let tgt = normalize_path_for_compare(target);
    if cand == tgt {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let cand_prefix = if cand.ends_with(sep) || cand.ends_with('/') {
        cand
    } else {
        format!("{cand}{sep}")
    };
    tgt.starts_with(&cand_prefix)
}

fn resolve_realpath_or_nearest_ancestor(target_resolved: &Path) -> PathBuf {
    if target_resolved.exists() {
        if let Ok(rp) = std::fs::canonicalize(target_resolved) {
            return rp;
        }
    }
    let mut missing = Vec::new();
    let mut cursor = target_resolved.to_path_buf();
    loop {
        if cursor.exists() {
            if let Ok(mut rp) = std::fs::canonicalize(&cursor) {
                for seg in missing.into_iter().rev() {
                    rp.push(seg);
                }
                return rp;
            }
            break;
        }
        if let Some(name) = cursor.file_name() {
            missing.push(name.to_os_string());
        }
        if !cursor.pop() {
            break;
        }
    }
    target_resolved.to_path_buf()
}

pub fn is_path_inside(target_path: &Path, allowed_dir: &Path, resolve_realpath: bool) -> bool {
    if target_path.as_os_str().is_empty() || allowed_dir.as_os_str().is_empty() {
        return false;
    }
    let mut target_resolved = normalize_lexical_path(target_path);
    let mut allowed_resolved = normalize_lexical_path(allowed_dir);
    if resolve_realpath {
        if allowed_resolved.exists() {
            if let Ok(rp) = std::fs::canonicalize(&allowed_resolved) {
                allowed_resolved = rp;
            } else {
                return false;
            }
        }
        target_resolved = resolve_realpath_or_nearest_ancestor(&target_resolved);
    }
    is_same_or_parent(&allowed_resolved, &target_resolved)
}

pub fn normalize_host_input(raw: &str, map_bind_all_to_loopback: bool) -> anyhow::Result<String> {
    let mut host = raw.trim().to_string();
    let lower = host.to_ascii_lowercase();
    if lower.starts_with("http://") {
        host = host[7..].to_string();
    } else if lower.starts_with("https://") {
        host = host[8..].to_string();
    }
    if let Some((before_slash, _)) = host.split_once('/') {
        host = before_slash.to_string();
    }
    if host.is_empty() {
        return Ok(String::new());
    }
    if host
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '@' | '?' | '#' | '\\'))
    {
        anyhow::bail!("無效的主機位址格式：{raw}");
    }
    let bare = if host.starts_with('[') && host.ends_with(']') && host.len() >= 2 {
        &host[1..host.len() - 1]
    } else {
        &host
    };
    if map_bind_all_to_loopback && matches!(bare, "0.0.0.0" | "*" | "::") {
        return Ok("127.0.0.1".to_string());
    }
    Ok(bare.to_string())
}

pub fn format_host_for_url(host: &str) -> String {
    let clean = host.trim();
    if clean.contains(':') && !(clean.starts_with('[') && clean.ends_with(']')) {
        format!("[{clean}]")
    } else {
        clean.to_string()
    }
}

pub fn strip_host_port(raw: &str) -> String {
    let clean = raw.trim();
    if clean.starts_with('[') {
        if let Some(end) = clean.find(']') {
            return clean[1..end].trim().to_string();
        }
    }
    if clean.matches(':').count() == 1 {
        if let Some((h, p)) = clean.split_once(':') {
            if !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) {
                return h.trim().to_string();
            }
        }
    }
    clean.to_string()
}

pub fn is_encrypted_secret_value(value: &str) -> bool {
    value.starts_with(ENCRYPTED_SECRET_PREFIX)
        || value.starts_with(LEGACY_ENCRYPTED_SECRET_PREFIX)
}

pub fn is_legacy_encrypted_secret_value(value: &str) -> bool {
    value.starts_with(LEGACY_ENCRYPTED_SECRET_PREFIX)
}

pub fn is_sensitive_env_key_for_child(key: &str) -> bool {
    let up = key.to_ascii_uppercase();
    up.starts_with("DISCORD_")
        || up.starts_with("AGENT_")
        || up.starts_with("SECRET_")
        || up.starts_with("STATUS_WEB_")
        || up.starts_with("GSM_")
        || up == "GITHUB_UPDATE_TOKEN"
}

pub fn build_safe_child_env(extra: Option<&HashMap<String, String>>) -> HashMap<String, String> {
    let mut safe = HashMap::new();
    for (k, v) in std::env::vars() {
        if !is_sensitive_env_key_for_child(&k) {
            safe.insert(k, v);
        }
    }
    if let Some(ext) = extra {
        for (k, v) in ext {
            safe.insert(k.clone(), v.clone());
        }
    }
    safe
}

pub fn is_drive_root_available(target_path: &Path) -> bool {
    if !cfg!(windows) {
        return true;
    }
    let abs = normalize_lexical_path(target_path);
    let s = abs.to_string_lossy();
    let bytes = s.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        let root = format!("{}:\\", bytes[0] as char);
        return Path::new(&root).exists();
    }
    true
}

pub fn path_root_string(p: &Path) -> String {
    let abs = normalize_lexical_path(p);
    let mut root = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::Prefix(pref) => root.push(pref.as_os_str()),
            Component::RootDir => {
                root.push(c.as_os_str());
                break;
            }
            _ => break,
        }
    }
    root.to_string_lossy().to_string()
}

pub fn unix_ms_now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
