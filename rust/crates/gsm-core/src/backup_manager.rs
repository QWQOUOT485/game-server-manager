use crate::path_utils::{is_drive_root_available, is_same_or_parent, normalize_lexical_path};
use crate::types::{BackupRecord, BackupTrigger, ServerProfile};
use chrono::{DateTime, Utc};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn backup_file_regex(profile_id: &str) -> Regex {
    let escaped = regex::escape(profile_id);
    Regex::new(&format!(
        r"^{escaped}_\d{{4}}-\d{{2}}-\d{{2}}T\d{{2}}-\d{{2}}-\d{{2}}(?:-\d{{3}})?_(manual|scheduled|pre-shutdown)\.zip$"
    ))
    .expect("valid backup regex")
}

fn should_skip_lock_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    name == "session.lock" || name.ends_with(".lock") || name.ends_with(".lck")
}

#[derive(Clone)]
pub struct BackupManager {
    default_backup_root: Option<PathBuf>,
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
}

impl BackupManager {
    pub fn new(default_backup_root: Option<PathBuf>) -> Self {
        Self {
            default_backup_root,
            active: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn resolve_output_dir(&self, profile: &ServerProfile) -> Option<PathBuf> {
        let configured = profile.backup.output_dir.trim();
        if !configured.is_empty() {
            let p = PathBuf::from(configured);
            if self.default_backup_root.is_none() || is_drive_root_available(&p) {
                return Some(p);
            }
            let fallback = self.default_backup_root.as_ref().unwrap().join(&profile.id);
            tracing::warn!(
                "Configured outputDir \"{configured}\" references an unavailable drive; falling back to \"{}\"",
                fallback.display()
            );
            return Some(fallback);
        }
        self.default_backup_root
            .as_ref()
            .map(|r| r.join(&profile.id))
    }

    pub fn is_backing_up(&self, profile_id: &str) -> bool {
        self.active
            .lock()
            .map(|m| m.contains_key(profile_id))
            .unwrap_or(false)
    }

    pub async fn wait_for_backup(&self, profile_id: &str) {
        let rx_opt = self
            .active
            .lock()
            .ok()
            .and_then(|m| m.get(profile_id).map(|tx| tx.subscribe()));
        if let Some(mut rx) = rx_opt {
            let _ = rx.wait_for(|done| *done).await;
        }
    }

    pub fn list_backups(&self, profile: &ServerProfile) -> Vec<BackupRecord> {
        let Some(out_dir) = self.resolve_output_dir(profile) else {
            return Vec::new();
        };
        if !out_dir.exists() {
            return Vec::new();
        }
        let re = backup_file_regex(&profile.id);
        let Ok(entries) = fs::read_dir(&out_dir) else {
            return Vec::new();
        };
        let mut records = Vec::new();
        for entry in entries.filter_map(|e| e.ok()) {
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(caps) = re.captures(&file_name) else {
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let trigger = match caps.get(1).map(|m| m.as_str()) {
                Some("scheduled") => BackupTrigger::Scheduled,
                Some("pre-shutdown") => BackupTrigger::PreShutdown,
                _ => BackupTrigger::Manual,
            };
            let created_at = meta
                .modified()
                .ok()
                .map(|t| {
                    let dt: DateTime<Utc> = t.into();
                    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .unwrap_or_default();
            let id = file_name.trim_end_matches(".zip").to_string();
            records.push(BackupRecord {
                id,
                profile_id: profile.id.clone(),
                file_name,
                file_path: entry.path().to_string_lossy().to_string(),
                size_bytes: meta.len(),
                created_at,
                trigger,
            });
        }
        records.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        records
    }

    pub fn delete_backup(&self, profile: &ServerProfile, file_name: &str) -> anyhow::Result<bool> {
        let Some(out_dir) = self.resolve_output_dir(profile) else {
            return Ok(false);
        };
        let safe_name = Path::new(file_name)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if !backup_file_regex(&profile.id).is_match(&safe_name) {
            anyhow::bail!("無效的備份檔名");
        }
        let target = out_dir.join(&safe_name);
        if target.exists() {
            fs::remove_file(target)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn create_backup<FBefore, FAfter>(
        &self,
        profile: &ServerProfile,
        trigger: BackupTrigger,
        before_archive: Option<FBefore>,
        after_archive: Option<FAfter>,
    ) -> anyhow::Result<BackupRecord>
    where
        FBefore: std::future::Future<Output = anyhow::Result<()>>,
        FAfter: std::future::Future<Output = anyhow::Result<()>>,
    {
        let (tx, _rx) = watch::channel(false);
        {
            let mut active = self
                .active
                .lock()
                .map_err(|_| anyhow::anyhow!("backup lock poisoned"))?;
            if active.contains_key(&profile.id) {
                anyhow::bail!("伺服器 {} 目前正在執行備份中", profile.name);
            }
            active.insert(profile.id.clone(), tx.clone());
        }

        struct ActiveGuard {
            active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
            id: String,
            tx: watch::Sender<bool>,
        }
        impl Drop for ActiveGuard {
            fn drop(&mut self) {
                if let Ok(mut m) = self.active.lock() {
                    m.remove(&self.id);
                }
                let _ = self.tx.send(true);
            }
        }
        let _guard = ActiveGuard {
            active: self.active.clone(),
            id: profile.id.clone(),
            tx,
        };

        let resolved_output_dir = self
            .resolve_output_dir(profile)
            .ok_or_else(|| anyhow::anyhow!("尚未設定備份輸出資料夾 (backup.outputDir)"))?;
        if profile.backup.source_dirs.is_empty() {
            anyhow::bail!("尚未設定要備份的來源目錄 (backup.sourceDirs)");
        }

        let abs_output_dir = normalize_lexical_path(&resolved_output_dir);
        let mut seen_names = HashSet::new();
        let mut sources: Vec<(PathBuf, String, bool)> = Vec::new();
        for rel_or_abs in &profile.backup.source_dirs {
            let candidate = Path::new(rel_or_abs);
            let abs_src = if candidate.is_absolute() {
                normalize_lexical_path(candidate)
            } else {
                normalize_lexical_path(&Path::new(&profile.launch.working_dir).join(candidate))
            };
            if !abs_src.exists() {
                anyhow::bail!("找不到要備份的目錄或檔案: {}", abs_src.display());
            }
            let meta = fs::metadata(&abs_src)?;
            if meta.is_dir() && is_same_or_parent(&abs_src, &abs_output_dir) {
                anyhow::bail!(
                    "備份輸出資料夾不可位於來源目錄內，避免遞迴備份：{}",
                    abs_output_dir.display()
                );
            }
            let base = abs_src
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "item".to_string());
            let mut archive_name = base.clone();
            let mut counter = 2usize;
            while !seen_names.insert(archive_name.to_ascii_lowercase()) {
                archive_name = format!("{base}_{counter}");
                counter += 1;
            }
            sources.push((abs_src, archive_name, meta.is_dir()));
        }

        fs::create_dir_all(&abs_output_dir)?;
        let stamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3f").to_string();
        let file_name = format!("{}_{}_{}.zip", profile.id, stamp, trigger.as_str());
        let file_path = abs_output_dir.join(&file_name);

        let mut hooked_before = false;
        let archive_res = async {
            if let Some(before) = before_archive {
                hooked_before = true;
                before.await?;
            }
            let file_path_clone = file_path.clone();
            tokio::task::spawn_blocking(move || zip_sources(&sources, &file_path_clone))
                .await
                .map_err(|e| anyhow::anyhow!("backup task join error: {e}"))??;
            Ok::<(), anyhow::Error>(())
        }
        .await;

        if hooked_before {
            if let Some(after) = after_archive {
                if let Err(err) = after.await {
                    tracing::error!("afterArchive hook failed: {err}");
                }
            }
        }

        if let Err(err) = archive_res {
            let _ = fs::remove_file(&file_path);
            return Err(err);
        }

        let meta = fs::metadata(&file_path)?;
        self.prune_old_backups(profile);

        let created_at = meta
            .modified()
            .ok()
            .map(|t| {
                let dt: DateTime<Utc> = t.into();
                dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            })
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));

        Ok(BackupRecord {
            id: file_name.trim_end_matches(".zip").to_string(),
            profile_id: profile.id.clone(),
            file_name,
            file_path: file_path.to_string_lossy().to_string(),
            size_bytes: meta.len(),
            created_at,
            trigger,
        })
    }

    fn prune_old_backups(&self, profile: &ServerProfile) {
        let max_keep = profile.backup.max_keep.max(1);
        let all = self.list_backups(profile);
        if all.len() <= max_keep {
            return;
        }
        for obsolete in all.into_iter().skip(max_keep) {
            let _ = fs::remove_file(obsolete.file_path);
        }
    }
}

fn open_file_with_retry(path: &Path) -> std::io::Result<File> {
    let mut last_err = None;
    for attempt in 0..3 {
        match File::open(path) {
            Ok(f) => return Ok(f),
            Err(e) => {
                last_err = Some(e);
                if attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "failed to open backup source file")
    }))
}

fn zip_sources(sources: &[(PathBuf, String, bool)], output_zip: &Path) -> anyhow::Result<()> {
    let out_file = File::create(output_zip)?;
    let mut zip = ZipWriter::new(out_file);
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    let mut buf = vec![0u8; 64 * 1024];

    for (abs_src, archive_name, is_dir) in sources {
        if *is_dir {
            for entry in WalkDir::new(abs_src).into_iter().filter_map(|e| e.ok()) {
                let p = entry.path();
                if p.is_dir() {
                    continue;
                }
                if should_skip_lock_file(p) {
                    continue;
                }
                let Ok(rel) = p.strip_prefix(abs_src) else {
                    continue;
                };
                let rel_posix = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().to_string())
                    .collect::<Vec<_>>()
                    .join("/");
                let entry_name = format!("{archive_name}/{rel_posix}");
                let mut f = open_file_with_retry(p).map_err(|e| {
                    anyhow::anyhow!(
                        "無法讀取備份來源檔案（可能遭佔用）: {} ({e})",
                        p.display()
                    )
                })?;
                zip.start_file(&entry_name, opts)?;
                loop {
                    let n = f.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    zip.write_all(&buf[..n])?;
                }
            }
        } else {
            let mut f = open_file_with_retry(abs_src).map_err(|e| {
                anyhow::anyhow!(
                    "無法讀取備份來源檔案（可能遭佔用）: {} ({e})",
                    abs_src.display()
                )
            })?;
            zip.start_file(archive_name, opts)?;
            loop {
                let n = f.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                zip.write_all(&buf[..n])?;
            }
        }
    }
    zip.finish()?;
    Ok(())
}
