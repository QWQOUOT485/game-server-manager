use crate::path_utils::{build_safe_child_env, normalize_lexical_path};
use crate::process_runner::build_windows_batch_command_line;
use crate::types::SteamUpdateConfig;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

pub const STEAMCMD_DOWNLOAD_URL: &str = "https://developer.valvesoftware.com/wiki/SteamCMD";

static BRANCH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]+$").expect("regex"));

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SteamCmdDetectResult {
    pub found: bool,
    #[serde(rename = "executablePath")]
    pub executable_path: String,
    #[serde(rename = "searchedPaths")]
    pub searched_paths: Vec<String>,
    #[serde(rename = "downloadUrl")]
    pub download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SteamUpdateResult {
    pub ok: bool,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    #[serde(rename = "executablePath")]
    pub executable_path: String,
    #[serde(rename = "appId")]
    pub app_id: String,
    #[serde(rename = "installDir")]
    pub install_dir: String,
    pub output: String,
}

pub fn detect_steamcmd(root_dir: &Path, configured_path: Option<&str>) -> SteamCmdDetectResult {
    let is_win = cfg!(windows);
    let exe_name = if is_win { "steamcmd.exe" } else { "steamcmd.sh" };
    let mut searched = Vec::new();
    if let Some(cfg) = configured_path.map(str::trim).filter(|s| !s.is_empty()) {
        searched.push(cfg.to_string());
    }
    searched.push(
        root_dir
            .join("tools")
            .join("steamcmd")
            .join(exe_name)
            .to_string_lossy()
            .to_string(),
    );
    if is_win {
        searched.push(r"C:\steamcmd\steamcmd.exe".to_string());
        searched.push(r"C:\Program Files (x86)\SteamCMD\steamcmd.exe".to_string());
        searched.push(r"C:\Program Files\SteamCMD\steamcmd.exe".to_string());
    } else {
        searched.push("/usr/games/steamcmd".to_string());
        searched.push("/usr/local/bin/steamcmd".to_string());
    }
    for cand in &searched {
        if Path::new(cand).is_file() {
            return SteamCmdDetectResult {
                found: true,
                executable_path: cand.clone(),
                searched_paths: searched,
                download_url: STEAMCMD_DOWNLOAD_URL.to_string(),
            };
        }
    }
    // Check PATH
    let names = if is_win {
        vec!["steamcmd.exe", "steamcmd.bat"]
    } else {
        vec!["steamcmd", "steamcmd.sh"]
    };
    if let Ok(path_var) = std::env::var("PATH") {
        let sep = if is_win { ';' } else { ':' };
        for raw_dir in path_var.split(sep) {
            let dir = raw_dir.trim().trim_matches('"');
            if dir.is_empty() {
                continue;
            }
            for name in &names {
                let p = PathBuf::from(dir).join(name);
                if p.is_file() {
                    let s = p.to_string_lossy().to_string();
                    searched.push(s.clone());
                    return SteamCmdDetectResult {
                        found: true,
                        executable_path: s,
                        searched_paths: searched,
                        download_url: STEAMCMD_DOWNLOAD_URL.to_string(),
                    };
                }
            }
        }
    }
    SteamCmdDetectResult {
        found: false,
        executable_path: String::new(),
        searched_paths: searched,
        download_url: STEAMCMD_DOWNLOAD_URL.to_string(),
    }
}

pub fn build_steamcmd_args(cfg: &SteamUpdateConfig, target_dir: &str) -> anyhow::Result<Vec<String>> {
    let app_id = cfg.app_id.trim();
    if app_id.is_empty() || !app_id.bytes().all(|b| b.is_ascii_digit()) {
        anyhow::bail!("Steam AppID 必須為純數字（例如 Palworld 為 2394010、Valheim 為 896660）");
    }
    if target_dir.contains(['\r', '\n', '\0', '"', '%', '&', '|', '<', '>', '^', '!']) {
        anyhow::bail!("SteamCMD 安裝目錄路徑包含不允許的字元");
    }
    let clean = normalize_lexical_path(Path::new(target_dir));
    let mut clean_str = clean.to_string_lossy().to_string();
    while clean_str.len() > 3 && (clean_str.ends_with('\\') || clean_str.ends_with('/')) {
        clean_str.pop();
    }
    let mut args = vec![
        "+force_install_dir".to_string(),
        clean_str,
        "+login".to_string(),
        "anonymous".to_string(),
        "+app_update".to_string(),
        app_id.to_string(),
    ];
    if let Some(ref b) = cfg.branch {
        let bt = b.trim();
        if !bt.is_empty() {
            if !BRANCH_RE.is_match(bt) {
                anyhow::bail!("Steam 分支名稱僅允許英數字、底線 (_)、連字號 (-) 與點 (.)");
            }
            args.push("-beta".to_string());
            args.push(bt.to_string());
        }
    }
    if cfg.validate == Some(true) {
        args.push("validate".to_string());
    }
    args.push("+quit".to_string());
    Ok(args)
}

pub async fn run_steamcmd_process<F>(
    exe: &str,
    args: &[String],
    on_line: F,
) -> anyhow::Result<(bool, Option<i32>, String)>
where
    F: Fn(&str) + Send + Sync + 'static,
{
    let is_win_batch = cfg!(windows)
        && (exe.to_ascii_lowercase().ends_with(".bat") || exe.to_ascii_lowercase().ends_with(".cmd"));
    let mut cmd = if is_win_batch {
        let batch_line = build_windows_batch_command_line(exe, args)?;
        let mut c = Command::new("cmd.exe");
        c.arg("/d").arg("/s").arg("/c");
        #[cfg(windows)]
        {
            c.raw_arg(batch_line);
            c.creation_flags(0x0800_0000);
        }
        #[cfg(not(windows))]
        {
            c.arg(batch_line);
        }
        c
    } else {
        let mut c = Command::new(exe);
        c.args(args);
        #[cfg(windows)]
        {
            c.creation_flags(0x0800_0000);
        }
        c
    };
    cmd.env_clear();
    for (k, v) in build_safe_child_env(None) {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let cb = std::sync::Arc::new(on_line);

    let l1 = lines.clone();
    let cb1 = cb.clone();
    let t1 = tokio::spawn(async move {
        if let Some(p) = stdout {
            let mut r = BufReader::new(p);
            let mut buf = Vec::with_capacity(512);
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if buf.len() > 64 * 1024 {
                            buf.truncate(64 * 1024);
                        }
                        while buf.last().is_some_and(|&b| b == b'\n' || b == b'\r') {
                            buf.pop();
                        }
                        let raw = String::from_utf8_lossy(&buf);
                        let clean = raw.trim_end().to_string();
                        if clean.is_empty() {
                            continue;
                        }
                        cb1(&clean);
                        if let Ok(mut g) = l1.lock() {
                            g.push(clean);
                            if g.len() > 500 {
                                g.remove(0);
                            }
                        }
                    }
                }
            }
        }
    });

    let l2 = lines.clone();
    let cb2 = cb.clone();
    let t2 = tokio::spawn(async move {
        if let Some(p) = stderr {
            let mut r = BufReader::new(p);
            let mut buf = Vec::with_capacity(512);
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if buf.len() > 64 * 1024 {
                            buf.truncate(64 * 1024);
                        }
                        while buf.last().is_some_and(|&b| b == b'\n' || b == b'\r') {
                            buf.pop();
                        }
                        let raw = String::from_utf8_lossy(&buf);
                        let clean = raw.trim_end().to_string();
                        if clean.is_empty() {
                            continue;
                        }
                        cb2(&clean);
                        if let Ok(mut g) = l2.lock() {
                            g.push(clean);
                            if g.len() > 500 {
                                g.remove(0);
                            }
                        }
                    }
                }
            }
        }
    });

    let status = tokio::time::timeout(std::time::Duration::from_secs(30 * 60), child.wait())
        .await
        .map_err(|_| {
            let _ = child.start_kill();
            anyhow::anyhow!("SteamCMD 總執行時間逾時（超過 1800 秒）")
        })??;
    let _ = tokio::join!(t1, t2);
    let out = lines.lock().map(|g| g.join("\n")).unwrap_or_default();
    let code = status.code();
    Ok((code == Some(0), code, out))
}
