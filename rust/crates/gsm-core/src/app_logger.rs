use crate::path_utils::iso_now;
use chrono::{DateTime, Local, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

pub const DEFAULT_APP_LOG_KEEP: usize = 5;
pub const DEFAULT_APP_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+").expect("regex"));
static BASIC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(Basic\s+)[A-Za-z0-9+/=]+").expect("regex"));
static DPAPI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)enc:(?:win-)?dpapi:[A-Za-z0-9+/=]+").expect("regex"));
static KV_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(["']?\b(?:DISCORD_TOKEN|AGENT_PAIRING_KEY|GITHUB_UPDATE_TOKEN|SECRET_[A-Z0-9_]+|X-GSM-Auth-Sig|password|pairingKey|discordToken|githubUpdateToken)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)"#,
    )
    .expect("regex")
});

pub fn redact_log_secrets(text: &str) -> String {
    let s1 = BEARER_RE.replace_all(text, "${1}[REDACTED]");
    let s2 = BASIC_RE.replace_all(&s1, "${1}[REDACTED]");
    let s3 = DPAPI_RE.replace_all(&s2, "[REDACTED_DPAPI]");
    KV_SECRET_RE.replace_all(&s3, "${1}[REDACTED]").into_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppRuntimeLogFile {
    pub name: String,
    #[serde(rename = "filePath")]
    pub file_path: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "modifiedAt")]
    pub modified_at: String,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClearAppLogsResult {
    #[serde(rename = "deletedCount")]
    pub deleted_count: usize,
    #[serde(rename = "truncatedCurrent")]
    pub truncated_current: bool,
    #[serde(rename = "failedCount")]
    pub failed_count: usize,
}

struct LoggerState {
    current_bytes: u64,
    capped: bool,
}

#[derive(Clone)]
pub struct AppRuntimeLogger {
    pub current_log_path: PathBuf,
    max_file_bytes: u64,
    state: Arc<Mutex<LoggerState>>,
}

static ACTIVE_LOGGERS: LazyLock<Mutex<HashMap<String, AppRuntimeLogger>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

impl AppRuntimeLogger {
    pub fn init(log_dir: &Path, prefix: &str, app_version: &str, max_files: usize) -> Self {
        let _ = fs::create_dir_all(log_dir);
        let stamp = Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
        let file_name = format!("{prefix}_{stamp}.log");
        let log_path = log_dir.join(file_name);
        let header = format!(
            "=== {prefix} started at {} (v{app_version}, pid={}, platform={}/{}) ===\n",
            iso_now(),
            std::process::id(),
            std::env::consts::OS,
            std::env::consts::ARCH
        );
        let _ = fs::write(&log_path, &header);

        let logger = Self {
            current_log_path: log_path.clone(),
            max_file_bytes: DEFAULT_APP_LOG_MAX_BYTES,
            state: Arc::new(Mutex::new(LoggerState {
                current_bytes: header.len() as u64,
                capped: false,
            })),
        };

        if let Ok(mut map) = ACTIVE_LOGGERS.lock() {
            map.insert(
                log_path.to_string_lossy().to_ascii_lowercase(),
                logger.clone(),
            );
        }

        prune_old_app_logs(log_dir, prefix, max_files.max(1));
        logger
    }

    pub fn write(&self, level: &str, message: &str) {
        let Ok(mut st) = self.state.lock() else {
            return;
        };
        if st.capped {
            return;
        }
        let clean = redact_log_secrets(message);
        let line = format!("[{}] [{}] {}\n", iso_now(), level.to_ascii_uppercase(), clean);
        let mut line_bytes = line.into_bytes();
        if st.current_bytes + (line_bytes.len() as u64) > self.max_file_bytes {
            st.capped = true;
            line_bytes = format!("[{}] [WARN] Log file size cap reached.\n", iso_now()).into_bytes();
        }
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.current_log_path)
        {
            let _ = file.write_all(&line_bytes);
            st.current_bytes += line_bytes.len() as u64;
        }
    }

    pub fn write_raw_line(&self, raw_line: &str) {
        let Ok(mut st) = self.state.lock() else {
            return;
        };
        if st.capped {
            return;
        }
        let clean = redact_log_secrets(raw_line.trim_end_matches(['\r', '\n']));
        if clean.is_empty() {
            return;
        }
        let mut line_bytes = format!("{clean}\n").into_bytes();
        if st.current_bytes + (line_bytes.len() as u64) > self.max_file_bytes {
            st.capped = true;
            line_bytes = format!("[{}] [WARN] Log file size cap reached.\n", iso_now()).into_bytes();
        }
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.current_log_path)
        {
            let _ = file.write_all(&line_bytes);
            st.current_bytes += line_bytes.len() as u64;
        }
    }

    pub fn install_tracing(&self, also_stdout: bool) {
        let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
            tracing_subscriber::EnvFilter::new(
                "warn,gsm_core=info,gsm_adapters=info,gsm_protocol=info,gsm_discord=info,gsm_master=info,gsm_agent=info,gsm_headless=info,serenity=warn,tokio_tungstenite=warn",
            )
        });
        let maker = AppLogMakeWriter {
            logger: self.clone(),
            also_stdout,
        };
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_target(true)
            .with_writer(maker)
            .try_init();
    }

    pub fn install_panic_hook(&self) {
        let logger = self.clone();
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "unknown location".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            logger.write("FATAL", &format!("PANIC at {loc}: {payload}"));
            prev(info);
        }));
    }

    pub fn reset_after_truncate(&self, new_bytes: u64) {
        if let Ok(mut st) = self.state.lock() {
            st.current_bytes = new_bytes;
            st.capped = false;
        }
    }
}

#[derive(Clone)]
struct AppLogMakeWriter {
    logger: AppRuntimeLogger,
    also_stdout: bool,
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for AppLogMakeWriter {
    type Writer = AppLogWriter;

    fn make_writer(&'a self) -> Self::Writer {
        AppLogWriter {
            logger: self.logger.clone(),
            also_stdout: self.also_stdout,
            buf: Vec::with_capacity(256),
        }
    }
}

struct AppLogWriter {
    logger: AppRuntimeLogger,
    also_stdout: bool,
    buf: Vec<u8>,
}

impl AppLogWriter {
    fn flush_buffer(&mut self) {
        if self.buf.is_empty() {
            return;
        }
        let text = String::from_utf8_lossy(&self.buf).into_owned();
        self.buf.clear();
        for line in text.lines() {
            self.logger.write_raw_line(line);
        }
    }
}

impl Write for AppLogWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.also_stdout {
            let _ = std::io::stdout().write_all(data);
        }
        self.buf.extend_from_slice(data);
        if self.buf.contains(&b'\n') {
            self.flush_buffer();
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.also_stdout {
            let _ = std::io::stdout().flush();
        }
        self.flush_buffer();
        Ok(())
    }
}

impl Drop for AppLogWriter {
    fn drop(&mut self) {
        self.flush_buffer();
    }
}

fn prune_old_app_logs(log_dir: &Path, prefix: &str, max_files: usize) {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            if !name.starts_with(prefix) || !name.ends_with(".log") {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((e.path(), meta.modified().unwrap_or(std::time::UNIX_EPOCH)))
        })
        .collect();
    files.sort_by(|a, b| b.1.cmp(&a.1));
    for (obsolete, _) in files.into_iter().skip(max_files) {
        let _ = fs::remove_file(obsolete);
    }
}

pub fn list_app_runtime_logs(log_dir: &Path, crash_logs_dir: Option<&Path>) -> Vec<AppRuntimeLogFile> {
    let mut out = Vec::new();
    let collect = |dir: &Path, source: &str, list: &mut Vec<AppRuntimeLogFile>| {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for e in entries.filter_map(|e| e.ok()) {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if !name.to_ascii_lowercase().ends_with(".log") {
                continue;
            }
            let Ok(meta) = e.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified_at: String = meta
                .modified()
                .ok()
                .map(|t| {
                    let dt: DateTime<Utc> = t.into();
                    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .unwrap_or_else(iso_now);
            list.push(AppRuntimeLogFile {
                name,
                file_path: e.path().to_string_lossy().to_string(),
                size_bytes: meta.len(),
                modified_at,
                source: source.to_string(),
            });
        }
    };
    collect(log_dir, "app-runtime", &mut out);
    if let Some(cd) = crash_logs_dir {
        collect(cd, "app-crash", &mut out);
    }
    out.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    out
}

pub fn clear_app_runtime_logs(
    log_dir: &Path,
    active_log_path: Option<&Path>,
    crash_logs_dir: Option<&Path>,
) -> ClearAppLogsResult {
    let mut res = ClearAppLogsResult::default();
    let active_norm = active_log_path.map(|p| p.to_string_lossy().to_ascii_lowercase());

    let clear_dir = |dir: &Path, res: &mut ClearAppLogsResult| {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for e in entries.filter_map(|e| e.ok()) {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !name.ends_with(".log") {
                continue;
            }
            let p_norm = p.to_string_lossy().to_ascii_lowercase();
            if active_norm.as_deref() == Some(p_norm.as_str()) {
                let marker = format!("=== Log cleared at {} ===\n", iso_now());
                match fs::write(&p, &marker) {
                    Ok(_) => {
                        res.truncated_current = true;
                        if let Ok(map) = ACTIVE_LOGGERS.lock() {
                            if let Some(logger) = map.get(&p_norm) {
                                logger.reset_after_truncate(marker.len() as u64);
                            }
                        }
                    }
                    Err(_) => res.failed_count += 1,
                }
                continue;
            }
            match fs::remove_file(&p) {
                Ok(_) => res.deleted_count += 1,
                Err(_) => res.failed_count += 1,
            }
        }
    };

    clear_dir(log_dir, &mut res);
    if let Some(cd) = crash_logs_dir {
        clear_dir(cd, &mut res);
    }
    res
}

pub fn write_crash_log(crash_logs_dir: &Path, label: &str, detail: &str) -> Option<PathBuf> {
    let _ = fs::create_dir_all(crash_logs_dir);
    let stamp = Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let safe_label: String = label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let path = crash_logs_dir.join(format!("crash_{safe_label}_{stamp}.log"));
    let body = format!(
        "=== Crash Report ({label}) at {} ===\n{}\n",
        iso_now(),
        redact_log_secrets(detail)
    );
    fs::write(&path, body).ok().map(|_| path)
}
