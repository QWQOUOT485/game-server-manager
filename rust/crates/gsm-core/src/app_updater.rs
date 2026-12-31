use crate::path_utils::iso_now;
use futures_util::StreamExt;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallMode {
    Portable,
    Unpacked,
    Dev,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubReleaseAsset {
    pub name: String,
    pub size: u64,
    #[serde(rename = "downloadUrl")]
    pub download_url: String,
    #[serde(rename = "apiUrl")]
    pub api_url: String,
    #[serde(rename = "contentType", skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    #[serde(rename = "hasUpdate")]
    pub has_update: bool,
    pub skipped: bool,
    #[serde(rename = "currentVersion")]
    pub current_version: String,
    #[serde(rename = "latestVersion")]
    pub latest_version: String,
    #[serde(rename = "tagName")]
    pub tag_name: String,
    #[serde(rename = "releaseName")]
    pub release_name: String,
    #[serde(rename = "releaseNotes")]
    pub release_notes: String,
    #[serde(rename = "releaseUrl")]
    pub release_url: String,
    #[serde(rename = "publishedAt")]
    pub published_at: String,
    #[serde(rename = "installMode")]
    pub install_mode: InstallMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<GitHubReleaseAsset>,
    #[serde(rename = "sha256Asset", skip_serializing_if = "Option::is_none")]
    pub sha256_asset: Option<GitHubReleaseAsset>,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProgressEvent {
    pub stage: String,
    pub percent: u32,
    #[serde(rename = "transferredBytes")]
    pub transferred_bytes: u64,
    #[serde(rename = "totalBytes")]
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadedUpdateInfo {
    pub version: String,
    #[serde(rename = "filePath")]
    pub file_path: PathBuf,
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    pub sha256: String,
    #[serde(rename = "verifiedWithSums")]
    pub verified_with_sums: bool,
    #[serde(rename = "installMode")]
    pub install_mode: InstallMode,
}

pub fn cleanup_stale_update_work_dirs(updates_root: &Path, max_age_secs: u64) -> usize {
    let Ok(entries) = fs::read_dir(updates_root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("upd-")
            && !name.starts_with("gsm-upd-")
            && !name.starts_with("gsm-master-upd-")
        {
            continue;
        }
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if let Ok(elapsed) = modified.elapsed() {
                    if elapsed.as_secs() >= max_age_secs && fs::remove_dir_all(&p).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
    }
    removed
}

pub fn parse_sha256_sums(content: &str, file_name: &str) -> Option<String> {
    let target = file_name.trim().to_ascii_lowercase();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*').to_ascii_lowercase();
        if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) && name == target {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn select_release_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    asset_prefix: &str,
    _install_mode: InstallMode,
) -> Option<&'a GitHubReleaseAsset> {
    let prefix_lower = asset_prefix.to_ascii_lowercase();
    let is_agent = prefix_lower.contains("agent");
    // Prefer matching prefix zip/exe
    for a in assets {
        let lower = a.name.to_ascii_lowercase();
        if lower.starts_with(&prefix_lower) && (lower.ends_with(".zip") || lower.ends_with(".exe")) {
            return Some(a);
        }
    }
    if !is_agent {
        for a in assets {
            let lower = a.name.to_ascii_lowercase();
            if lower.starts_with("gsm-agent-") || lower.starts_with("gsm-headless-") {
                continue;
            }
            if lower.ends_with("-win-x64.zip") || lower.ends_with(".exe") {
                return Some(a);
            }
        }
    }
    None
}

pub struct AppUpdater {
    repo: String,
    token: String,
    asset_prefix: String,
    state_file_path: Option<PathBuf>,
    client: reqwest::Client,
}

impl AppUpdater {
    pub fn new(
        repo: impl Into<String>,
        token: impl Into<String>,
        asset_prefix: impl Into<String>,
        state_file_path: Option<PathBuf>,
    ) -> Self {
        let client = reqwest::Client::builder()
            .user_agent("GameServerManager-Rust-Updater")
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self {
            repo: repo.into().trim().to_string(),
            token: token.into().trim().to_string(),
            asset_prefix: asset_prefix.into(),
            state_file_path,
            client,
        }
    }

    pub fn update_settings(&mut self, repo: &str, token: &str) {
        self.repo = repo.trim().to_string();
        self.token = token.trim().to_string();
    }

    fn load_skipped_versions(&self) -> HashSet<String> {
        self.state_file_path
            .as_ref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|v| v.get("skippedVersions")?.as_array().cloned())
            .map(|arr| {
                arr.into_iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim_start_matches(['v', 'V']).to_string()))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn skip_version(&self, version: &str) {
        let Some(ref path) = self.state_file_path else {
            return;
        };
        let mut set = self.load_skipped_versions();
        set.insert(version.trim().trim_start_matches(['v', 'V']).to_string());
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let json = serde_json::json!({
            "skippedVersions": set.into_iter().collect::<Vec<_>>(),
        });
        let _ = fs::write(
            path,
            serde_json::to_string_pretty(&json).unwrap_or_default(),
        );
    }

    pub async fn check_for_updates(
        &self,
        current_version: &str,
        install_mode: InstallMode,
        include_skipped: bool,
    ) -> anyhow::Result<UpdateCheckResult> {
        let repo = self.repo.trim();
        let parts: Vec<&str> = repo.split('/').collect();
        if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
            anyhow::bail!("更新倉庫格式不正確，請使用 owner/repo");
        }
        let url = format!("https://api.github.com/repos/{repo}/releases/latest");
        let mut req = self
            .client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(15));
        if !self.token.is_empty() {
            req = req.bearer_auth(&self.token);
        }
        let resp = req.send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("GitHub API 回傳 HTTP {}", resp.status());
        }
        let body: serde_json::Value = resp.json().await?;
        let tag_name = body
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let latest_clean = tag_name.trim_start_matches(['v', 'V']).to_string();
        let cur_clean = current_version.trim().trim_start_matches(['v', 'V']);
        let is_newer = match (Version::parse(&latest_clean), Version::parse(cur_clean)) {
            (Ok(latest), Ok(cur)) => latest > cur,
            _ => !latest_clean.is_empty() && latest_clean != cur_clean,
        };
        let skipped = self.load_skipped_versions().contains(&latest_clean);
        let assets: Vec<GitHubReleaseAsset> = body
            .get("assets")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        Some(GitHubReleaseAsset {
                            name: a.get("name")?.as_str()?.to_string(),
                            size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                            download_url: a
                                .get("browser_download_url")?
                                .as_str()?
                                .to_string(),
                            api_url: a
                                .get("url")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            content_type: a
                                .get("content_type")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let asset = select_release_asset(&assets, &self.asset_prefix, install_mode).cloned();
        let sha256_asset = assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
            .cloned();

        Ok(UpdateCheckResult {
            has_update: is_newer && (include_skipped || !skipped),
            skipped,
            current_version: cur_clean.to_string(),
            latest_version: latest_clean,
            tag_name,
            release_name: body
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            release_notes: body
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            release_url: body
                .get("html_url")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            published_at: body
                .get("published_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            install_mode,
            asset,
            sha256_asset,
            checked_at: iso_now(),
        })
    }

    pub async fn download_update_asset<F>(
        &self,
        check: &UpdateCheckResult,
        work_dir: &Path,
        on_progress: F,
    ) -> anyhow::Result<DownloadedUpdateInfo>
    where
        F: Fn(UpdateProgressEvent) + Send + Sync,
    {
        let asset = check
            .asset
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("該 Release 找不到適合目前 Windows 版本的安裝檔資產"))?;
        let sums_asset = check.sha256_asset.as_ref().ok_or_else(|| {
            anyhow::anyhow!("Release 缺少 SHA256SUMS.txt 完整性校驗檔，已基於安全考量取消更新")
        })?;
        fs::create_dir_all(work_dir)?;

        // Fetch SHA256SUMS.txt (use GitHub API asset endpoint for private repos with token)
        let use_sums_api = !self.token.is_empty() && !sums_asset.api_url.is_empty();
        let sums_url = if use_sums_api {
            &sums_asset.api_url
        } else {
            &sums_asset.download_url
        };
        let mut sums_req = self.client.get(sums_url).timeout(Duration::from_secs(30));
        if !self.token.is_empty() {
            sums_req = sums_req.bearer_auth(&self.token);
            if use_sums_api {
                sums_req = sums_req.header("Accept", "application/octet-stream");
            }
        }
        let sums_text = sums_req.send().await?.error_for_status()?.text().await?;
        let expected_hash = parse_sha256_sums(&sums_text, &asset.name).ok_or_else(|| {
            anyhow::anyhow!("SHA256SUMS.txt 中找不到 {} 的校驗碼", asset.name)
        })?;

        let dl_client = reqwest::Client::builder()
            .user_agent("GameServerManager-Rust-Updater")
            .timeout(Duration::from_secs(300))
            .build()?;
        let use_asset_api = !self.token.is_empty() && !asset.api_url.is_empty();
        let asset_url = if use_asset_api {
            &asset.api_url
        } else {
            &asset.download_url
        };
        let mut req = dl_client.get(asset_url);
        if !self.token.is_empty() {
            req = req.bearer_auth(&self.token);
            if use_asset_api {
                req = req.header("Accept", "application/octet-stream");
            }
        }
        let resp = req.send().await?.error_for_status()?;
        let total = resp.content_length().unwrap_or(asset.size);
        let dst = work_dir.join(&asset.name);
        let mut file = File::create(&dst)?;
        let mut hasher = Sha256::new();
        let mut transferred = 0u64;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
            file.write_all(&bytes)?;
            hasher.update(&bytes);
            transferred += bytes.len() as u64;
            let pct = if total > 0 {
                ((transferred as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as u32
            } else {
                0
            };
            on_progress(UpdateProgressEvent {
                stage: "downloading".to_string(),
                percent: pct,
                transferred_bytes: transferred,
                total_bytes: total,
                message: Some("Downloading update...".to_string()),
            });
        }
        file.flush()?;
        drop(file);

        let actual_hash = hex::encode(hasher.finalize());
        if actual_hash != expected_hash {
            let _ = fs::remove_file(&dst);
            anyhow::bail!("SHA-256 校驗失敗，更新檔可能已毀損");
        }

        Ok(DownloadedUpdateInfo {
            version: check.latest_version.clone(),
            file_path: dst,
            file_name: asset.name.clone(),
            size_bytes: transferred,
            sha256: actual_hash,
            verified_with_sums: true,
            install_mode: check.install_mode,
        })
    }
}

/// Launches a detached hidden PowerShell helper on Windows to replace either a single `.exe`
/// or extract a `.zip` release archive into `target_exe`'s directory without touching user data,
/// then relaunches `target_exe`.
pub fn spawn_zip_or_exe_self_update(
    downloaded_file: &Path,
    target_exe: &Path,
    pid: u32,
    log_file_name: &str,
) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let script_path = std::env::temp_dir().join(format!("gsm-self-update-{pid}.ps1"));
        let log_path = std::env::temp_dir().join(log_file_name);
        let stage_dir = std::env::temp_dir().join(format!("gsm-upd-stage-{pid}"));
        let target_dir = target_exe.parent().unwrap_or_else(|| Path::new("."));
        let target_name = target_exe
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "app.exe".to_string());
        let is_zip = downloaded_file
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("zip"))
            .unwrap_or(false);
        let esc = |p: &Path| p.to_string_lossy().replace('\'', "''");
        let esc_s = |s: &str| s.replace('\'', "''");
        let ps = format!(
             "$ErrorActionPreference = 'Stop'\r\n\
             $log = '{log}'\r\n\
             function Write-Log([string]$m) {{ Add-Content -LiteralPath $log -Value ('[' + (Get-Date -Format o) + '] ' + $m) -Encoding UTF8 }}\r\n\
             function Copy-WithRetry([string]$from, [string]$to) {{\r\n\
               $maxTries = 25\r\n\
               for ($i = 1; $i -le $maxTries; $i++) {{\r\n\
                 try {{\r\n\
                   Copy-Item -LiteralPath $from -Destination $to -Force\r\n\
                   return\r\n\
                 }} catch {{\r\n\
                   if ($i -eq $maxTries) {{ throw }}\r\n\
                   Start-Sleep -Milliseconds 400\r\n\
                 }}\r\n\
               }}\r\n\
             }}\r\n\
             $src = '{src}'\r\n\
             try {{\r\n\
               Write-Log 'Updater helper started (pid={pid}, isZip={is_zip})'\r\n\
               $deadline = (Get-Date).AddSeconds(60)\r\n\
               while ((Get-Process -Id {pid} -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {{ Start-Sleep -Milliseconds 250 }}\r\n\
               Start-Sleep -Milliseconds 500\r\n\
               $dstExe = '{dst_exe}'\r\n\
               $dstDir = '{dst_dir}'\r\n\
               if ({is_zip_ps}) {{\r\n\
                 $stage = '{stage}'\r\n\
                 if (Test-Path -LiteralPath $stage) {{ Remove-Item -LiteralPath $stage -Recurse -Force }}\r\n\
                 Expand-Archive -LiteralPath $src -DestinationPath $stage -Force\r\n\
                 Write-Log 'Archive extracted'\r\n\
                 $stageRoot = (Resolve-Path -LiteralPath $stage).Path.TrimEnd('\\','/')\r\n\
                 $skip = @('gsm-data','profiles','data','logs','backups','crash-logs','remote-logs','.env')\r\n\
                 Get-ChildItem -LiteralPath $stageRoot -Recurse -File -Force | ForEach-Object {{\r\n\
                   $rel = $_.FullName.Substring($stageRoot.Length).TrimStart('\\','/')\r\n\
                   $top = ($rel -split '[\\\\/]')[0].ToLowerInvariant()\r\n\
                   if ($skip -contains $top) {{ return }}\r\n\
                   $dest = Join-Path $dstDir $rel\r\n\
                   $destParent = Split-Path -Parent $dest\r\n\
                   if ($destParent -and -not (Test-Path -LiteralPath $destParent)) {{\r\n\
                     New-Item -ItemType Directory -Path $destParent -Force | Out-Null\r\n\
                   }}\r\n\
                   Copy-WithRetry $_.FullName $dest\r\n\
                 }}\r\n\
                 $candidate = Join-Path $stageRoot '{target_name}'\r\n\
                 if (Test-Path -LiteralPath $candidate) {{\r\n\
                   Copy-WithRetry $candidate $dstExe\r\n\
                 }} else {{\r\n\
                   $rootExes = @(Get-ChildItem -LiteralPath $stageRoot -File -Filter '*.exe')\r\n\
                   if ($rootExes.Count -eq 1) {{\r\n\
                     Copy-WithRetry $rootExes[0].FullName $dstExe\r\n\
                   }}\r\n\
                 }}\r\n\
                 Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue\r\n\
               }} else {{\r\n\
                 Copy-WithRetry $src $dstExe\r\n\
               }}\r\n\
               Write-Log 'Files updated, relaunching target'\r\n\
               Start-Process -FilePath $dstExe -WorkingDirectory $dstDir\r\n\
               Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue\r\n\
             }} catch {{\r\n\
               Write-Log ('FATAL: ' + $_.Exception.Message)\r\n\
             }} finally {{\r\n\
               $srcParent = Split-Path -Parent $src\r\n\
               if ($srcParent -and (Test-Path -LiteralPath $srcParent)) {{\r\n\
                 $leaf = Split-Path -Leaf $srcParent\r\n\
                 if ($leaf -like 'gsm-upd-*' -or $leaf -like 'gsm-master-upd-*') {{\r\n\
                   Remove-Item -LiteralPath $srcParent -Recurse -Force -ErrorAction SilentlyContinue\r\n\
                 }}\r\n\
               }}\r\n\
               Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n\
             }}\r\n",
            log = esc(&log_path),
            pid = pid,
            is_zip = is_zip,
            is_zip_ps = if is_zip { "$true" } else { "$false" },
            src = esc(downloaded_file),
            dst_exe = esc(target_exe),
            dst_dir = esc(target_dir),
            stage = esc(&stage_dir),
            target_name = esc_s(&target_name),
        );
        fs::write(&script_path, ps)?;
        if let Ok(mut lf) = fs::OpenOptions::new().create(true).append(true).open(&log_path) {
            let _ = writeln!(
                lf,
                "[{}] [Rust] Spawning updater helper pid={} script={} target={}",
                iso_now(),
                pid,
                script_path.display(),
                target_exe.display()
            );
        }
        let sys_ps = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let ps_exe: &Path = if sys_ps.is_file() {
            sys_ps
        } else {
            Path::new("powershell.exe")
        };
        let mut child = std::process::Command::new(ps_exe)
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script_path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            // IMPORTANT: Do NOT combine CREATE_NO_WINDOW (0x0800_0000) with DETACHED_PROCESS (0x0000_0008);
            // Windows PowerShell silently aborts before executing line 1 under that flag combo.
            .creation_flags(0x0800_0000 | 0x0000_0200) // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            .spawn()?;
        std::thread::sleep(Duration::from_millis(250));
        if let Ok(Some(status)) = child.try_wait() {
            if !status.success() {
                let msg = format!("更新腳本啟動失敗 (exit={status})");
                if let Ok(mut lf) = fs::OpenOptions::new().create(true).append(true).open(&log_path)
                {
                    let _ = writeln!(lf, "[{}] [Rust] {msg}", iso_now());
                }
                anyhow::bail!("{msg}");
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, log_file_name);
        fs::copy(downloaded_file, target_exe)?;
        Ok(())
    }
}

/// Launches a tiny self-swap script on Windows to replace the single native `.exe`
/// after this process exits, then relaunches it.
pub fn spawn_single_exe_self_update(
    downloaded_exe: &Path,
    target_exe: &Path,
    pid: u32,
) -> anyhow::Result<()> {
    spawn_zip_or_exe_self_update(downloaded_exe, target_exe, pid, "gsm-last-update.log")
}
