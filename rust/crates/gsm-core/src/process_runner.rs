use crate::adapter::LaunchSpec;
use crate::events::{ConsoleLogEvent, LogLevel};
use crate::path_utils::{build_safe_child_env, iso_now};
use regex::Regex;
use std::collections::VecDeque;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, Notify};

static ANSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("valid regex"));
static ERROR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(FATAL|ERROR|Exception|SEVERE)\b").expect("valid regex"));
static WARN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bWARN(ING)?\b").expect("valid regex"));

pub fn strip_ansi(text: &str) -> String {
    ANSI_RE.replace_all(text, "").into_owned()
}

pub fn classify_log_level(line: &str, is_stderr: bool) -> LogLevel {
    if is_stderr {
        return LogLevel::Error;
    }
    if ERROR_RE.is_match(line) {
        return LogLevel::Error;
    }
    if WARN_RE.is_match(line) {
        return LogLevel::Warn;
    }
    LogLevel::Info
}

#[derive(Debug, Clone)]
pub struct ExitResult {
    pub exited: bool,
    pub code: Option<i32>,
    pub signal: Option<String>,
}

struct RunnerInner {
    running: bool,
    pid: Option<u32>,
    started_at: Option<std::time::Instant>,
    stdin_tx: Option<mpsc::UnboundedSender<String>>,
    last_exit: (Option<i32>, Option<String>),
    history: VecDeque<ConsoleLogEvent>,
    #[cfg(windows)]
    job_handle: Option<usize>,
}

#[cfg(windows)]
impl Drop for RunnerInner {
    fn drop(&mut self) {
        if let Some(h) = self.job_handle.take() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(h as _);
            }
        }
    }
}

#[cfg(windows)]
fn assign_pid_to_kill_on_close_job(pid: u32) -> Option<usize> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_info = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_info == 0 {
            CloseHandle(job);
            return None;
        }
        let proc_h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if proc_h.is_null() {
            CloseHandle(job);
            return None;
        }
        let assigned = AssignProcessToJobObject(job, proc_h);
        CloseHandle(proc_h);
        if assigned == 0 {
            CloseHandle(job);
            return None;
        }
        Some(job as usize)
    }
}

pub fn build_windows_batch_command_line(exe: &str, args: &[String]) -> anyhow::Result<String> {
    for part in std::iter::once(exe).chain(args.iter().map(String::as_str)) {
        if part.contains(['\r', '\n', '\0', '"', '%']) {
            anyhow::bail!("批次檔啟動路徑或參數包含無效字元（禁止換行、雙引號或 % 環境變數展開）");
        }
    }
    let quote_arg = |v: &str| {
        if v.is_empty()
            || v.chars()
                .any(|c| c.is_whitespace() || matches!(c, '&' | '|' | '<' | '>' | '^' | '(' | ')' | '!' | '=' | ',' | ';'))
        {
            format!("\"{v}\"")
        } else {
            v.to_string()
        }
    };
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(format!("\"{exe}\""));
    for a in args {
        parts.push(quote_arg(a));
    }
    Ok(format!("\"{}\"", parts.join(" ")))
}

#[derive(Clone)]
pub struct ProcessRunner {
    profile_id: String,
    max_buffer_lines: usize,
    inner: Arc<Mutex<RunnerInner>>,
    exit_notify: Arc<Notify>,
    killed_flag: Arc<AtomicBool>,
}

impl ProcessRunner {
    pub fn new(profile_id: impl Into<String>, max_buffer_lines: usize) -> Self {
        Self {
            profile_id: profile_id.into(),
            max_buffer_lines: max_buffer_lines.max(50),
            inner: Arc::new(Mutex::new(RunnerInner {
                running: false,
                pid: None,
                started_at: None,
                stdin_tx: None,
                last_exit: (Some(0), None),
                history: VecDeque::new(),
                #[cfg(windows)]
                job_handle: None,
            })),
            exit_notify: Arc::new(Notify::new()),
            killed_flag: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().map(|g| g.running).unwrap_or(false)
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| if g.running { g.pid } else { None })
    }

    pub fn uptime_sec(&self) -> Option<u64> {
        self.inner.lock().ok().and_then(|g| {
            if g.running {
                g.started_at.map(|s| s.elapsed().as_secs())
            } else {
                None
            }
        })
    }

    pub fn get_history(&self) -> Vec<ConsoleLogEvent> {
        self.inner
            .lock()
            .map(|g| g.history.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn push_system_log(&self, line: &str, level: LogLevel) -> ConsoleLogEvent {
        let evt = ConsoleLogEvent {
            profile_id: self.profile_id.clone(),
            timestamp: iso_now(),
            level,
            line: line.to_string(),
        };
        self.record_line(&evt);
        evt
    }

    fn record_line(&self, evt: &ConsoleLogEvent) {
        if let Ok(mut g) = self.inner.lock() {
            g.history.push_back(evt.clone());
            while g.history.len() > self.max_buffer_lines {
                g.history.pop_front();
            }
        }
    }

    pub fn write_stdin(&self, command: &str) -> bool {
        let tx = self.inner.lock().ok().and_then(|g| {
            if g.running {
                g.stdin_tx.clone()
            } else {
                None
            }
        });
        match tx {
            Some(sender) => sender.send(command.to_string()).is_ok(),
            None => false,
        }
    }

    pub fn start<FLine, FExit>(
        &self,
        spec: &LaunchSpec,
        on_line: FLine,
        on_exit: FExit,
    ) -> anyhow::Result<u32>
    where
        FLine: Fn(ConsoleLogEvent) + Send + Sync + 'static,
        FExit: Fn(Option<i32>, Option<String>) + Send + Sync + 'static,
    {
        if self.is_running() {
            anyhow::bail!("伺服器 {} 程序已在執行中", self.profile_id);
        }
        if spec.command.trim().is_empty() {
            anyhow::bail!("未設定啟動執行檔路徑 (executable)");
        }
        if !spec.cwd.trim().is_empty() && !Path::new(&spec.cwd).exists() {
            anyhow::bail!("找不到伺服器工作目錄: {}", spec.cwd);
        }
        if spec.command.contains('\\') || spec.command.contains('/') {
            let cmd_path = Path::new(&spec.command);
            let resolved = if cmd_path.is_relative() && !spec.cwd.trim().is_empty() {
                Path::new(&spec.cwd).join(cmd_path)
            } else {
                cmd_path.to_path_buf()
            };
            if !resolved.exists() {
                anyhow::bail!("找不到啟動執行檔: {}", spec.command);
            }
        }

        let is_win_batch = cfg!(windows)
            && (spec.command.to_ascii_lowercase().ends_with(".bat")
                || spec.command.to_ascii_lowercase().ends_with(".cmd"));

        let mut cmd = if is_win_batch {
            let batch_line = build_windows_batch_command_line(&spec.command, &spec.args)?;
            let mut c = Command::new("cmd.exe");
            c.arg("/d").arg("/s").arg("/c");
            #[cfg(windows)]
            {
                c.raw_arg(batch_line);
                c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            #[cfg(not(windows))]
            {
                c.arg(batch_line);
            }
            c
        } else {
            let mut c = Command::new(&spec.command);
            c.args(&spec.args);
            #[cfg(windows)]
            {
                c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            c
        };

        if !spec.cwd.trim().is_empty() {
            cmd.current_dir(&spec.cwd);
        }
        cmd.env_clear();
        for (k, v) in build_safe_child_env(if spec.env.is_empty() {
            None
        } else {
            Some(&spec.env)
        }) {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);

        let mut child = cmd.spawn().map_err(|e| anyhow::anyhow!("啟動失敗: {e}"))?;
        let pid = child.id().unwrap_or(0);

        #[cfg(windows)]
        let job_handle = if pid > 0 {
            assign_pid_to_kill_on_close_job(pid)
        } else {
            None
        };

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();

        self.killed_flag.store(false, Ordering::SeqCst);
        if let Ok(mut g) = self.inner.lock() {
            g.running = true;
            g.pid = Some(pid);
            g.started_at = Some(std::time::Instant::now());
            g.stdin_tx = Some(stdin_tx);
            g.last_exit = (None, None);
            #[cfg(windows)]
            {
                g.job_handle = job_handle;
            }
        }

        // Stdin writer task
        if let Some(mut stdin_pipe) = stdin {
            tokio::spawn(async move {
                while let Some(line) = stdin_rx.recv().await {
                    let payload = format!("{line}\n");
                    if stdin_pipe.write_all(payload.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = stdin_pipe.flush().await;
                }
            });
        }

        let on_line = Arc::new(on_line);
        let on_exit = Arc::new(on_exit);
        let runner_for_out = self.clone();
        let on_line_out = on_line.clone();
        let out_task = tokio::spawn(async move {
            if let Some(pipe) = stdout {
                let mut reader = BufReader::new(pipe);
                let mut buf = Vec::with_capacity(512);
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if buf.len() > 64 * 1024 {
                                buf.truncate(64 * 1024);
                            }
                            while buf.last().is_some_and(|&b| b == b'\n' || b == b'\r') {
                                buf.pop();
                            }
                            let raw = String::from_utf8_lossy(&buf);
                            let clean = strip_ansi(&raw).trim_end().to_string();
                            if clean.is_empty() {
                                continue;
                            }
                            let evt = ConsoleLogEvent {
                                profile_id: runner_for_out.profile_id.clone(),
                                timestamp: iso_now(),
                                level: classify_log_level(&clean, false),
                                line: clean,
                            };
                            runner_for_out.record_line(&evt);
                            on_line_out(evt);
                        }
                    }
                }
            }
        });

        let runner_for_err = self.clone();
        let on_line_err = on_line.clone();
        let err_task = tokio::spawn(async move {
            if let Some(pipe) = stderr {
                let mut reader = BufReader::new(pipe);
                let mut buf = Vec::with_capacity(512);
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if buf.len() > 64 * 1024 {
                                buf.truncate(64 * 1024);
                            }
                            while buf.last().is_some_and(|&b| b == b'\n' || b == b'\r') {
                                buf.pop();
                            }
                            let raw = String::from_utf8_lossy(&buf);
                            let clean = strip_ansi(&raw).trim_end().to_string();
                            if clean.is_empty() {
                                continue;
                            }
                            let evt = ConsoleLogEvent {
                                profile_id: runner_for_err.profile_id.clone(),
                                timestamp: iso_now(),
                                level: classify_log_level(&clean, true),
                                line: clean,
                            };
                            runner_for_err.record_line(&evt);
                            on_line_err(evt);
                        }
                    }
                }
            }
        });

        let runner_for_wait = self.clone();
        tokio::spawn(async move {
            let status = child.wait().await;
            let _ = tokio::join!(out_task, err_task);
            let code = status.ok().and_then(|s| s.code());
            let signal = if runner_for_wait.killed_flag.load(Ordering::SeqCst) {
                Some("SIGKILL".to_string())
            } else {
                None
            };
            if let Ok(mut g) = runner_for_wait.inner.lock() {
                g.running = false;
                g.pid = None;
                g.started_at = None;
                g.stdin_tx = None;
                g.last_exit = (code, signal.clone());
                #[cfg(windows)]
                if let Some(h) = g.job_handle.take() {
                    unsafe {
                        windows_sys::Win32::Foundation::CloseHandle(h as _);
                    }
                }
            }
            runner_for_wait.exit_notify.notify_waiters();
            on_exit(code, signal);
        });

        Ok(pid)
    }

    pub async fn wait_for_exit(&self, timeout: std::time::Duration) -> ExitResult {
        if !self.is_running() {
            let (code, signal) = self
                .inner
                .lock()
                .map(|g| g.last_exit.clone())
                .unwrap_or((None, None));
            return ExitResult {
                exited: true,
                code,
                signal,
            };
        }
        let notified = self.exit_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if !self.is_running() {
            let (code, signal) = self
                .inner
                .lock()
                .map(|g| g.last_exit.clone())
                .unwrap_or((None, None));
            return ExitResult {
                exited: true,
                code,
                signal,
            };
        }
        match tokio::time::timeout(timeout, notified).await {
            Ok(()) => {
                let (code, signal) = self
                    .inner
                    .lock()
                    .map(|g| g.last_exit.clone())
                    .unwrap_or((None, None));
                ExitResult {
                    exited: true,
                    code,
                    signal,
                }
            }
            Err(_) => ExitResult {
                exited: false,
                code: None,
                signal: None,
            },
        }
    }

    pub fn force_kill(&self) {
        self.killed_flag.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        {
            if let Ok(mut g) = self.inner.lock() {
                if let Some(h) = g.job_handle.take() {
                    unsafe {
                        windows_sys::Win32::System::JobObjects::TerminateJobObject(h as _, 1);
                        windows_sys::Win32::Foundation::CloseHandle(h as _);
                    }
                }
            }
        }
    }
}
