use crate::path_guard;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnParams {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub shell: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnResult {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyWriteParams {
    pub id: String,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyResizeParams {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyKillParams {
    pub id: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyDataPayload {
    pub id: String,
    pub data_base64: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitPayload {
    pub id: String,
    pub code: Option<u32>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyOkResult {
    pub ok: bool,
}

#[derive(Debug, Clone)]
pub enum PtyEvent {
    Data(PtyDataPayload),
    Exit(PtyExitPayload),
}

pub type PtyEventSink = Arc<dyn Fn(PtyEvent) + Send + Sync>;

const PTY_WRITE_QUEUE_CAPACITY: usize = 256;
const PTY_DRAIN_IDLE_MS: u64 = 35;
const PTY_DRAIN_MAX_WAIT_MS: u64 = 250;

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::ptr;

    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobobjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        _pad0: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        _pad1: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobobjectExtendedLimitInformation {
        basic_limit_information: JobobjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn CreateJobObjectW(
            lp_job_attributes: *const SecurityAttributes,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn TerminateJobObject(h_job: *mut c_void, u_exit_code: u32) -> i32;
    }

    struct OwnedProcessHandle(*mut c_void);

    impl Drop for OwnedProcessHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    /// 绑定 ConPTY shell 及其全部后代子进程的 Windows Job Object，关闭或终止时回收整棵进程树。
    pub(super) struct WinJobObject {
        handle: *mut c_void,
    }

    // Win32 Job Object 内核句柄可安全跨线程转移所有权，所有访问均经 Mutex 串行化保护。
    unsafe impl Send for WinJobObject {}

    impl WinJobObject {
        pub(super) fn create_kill_on_close() -> Result<Self, String> {
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Err(format!("CreateJobObjectW failed (win32={})", unsafe {
                    GetLastError()
                }));
            }
            let job = Self { handle };
            let mut ext_limits = JobobjectExtendedLimitInformation::default();
            ext_limits.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = unsafe {
                SetInformationJobObject(
                    job.handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
                    &ext_limits as *const _ as *const c_void,
                    std::mem::size_of::<JobobjectExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "SetInformationJobObject failed (win32={})",
                    unsafe { GetLastError() }
                ));
            }
            Ok(job)
        }

        pub(super) fn assign_pid(&self, pid: u32) -> Result<(), String> {
            if self.handle.is_null() {
                return Err("Job Object handle already closed".to_string());
            }
            let proc_raw = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if proc_raw.is_null() {
                return Err(format!("OpenProcess({}) failed (win32={})", pid, unsafe {
                    GetLastError()
                }));
            }
            let proc = OwnedProcessHandle(proc_raw);
            let ok = unsafe { AssignProcessToJobObject(self.handle, proc.0) };
            if ok == 0 {
                return Err(format!(
                    "AssignProcessToJobObject({}) failed (win32={})",
                    pid,
                    unsafe { GetLastError() }
                ));
            }
            Ok(())
        }

        pub(super) fn terminate_and_close(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    TerminateJobObject(self.handle, 1);
                    CloseHandle(self.handle);
                }
                self.handle = ptr::null_mut();
            }
        }
    }

    impl Drop for WinJobObject {
        fn drop(&mut self) {
            self.terminate_and_close();
        }
    }

    #[cfg(test)]
    pub(super) fn is_pid_alive(pid: u32) -> bool {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const WAIT_TIMEOUT: u32 = 0x0000_0102;
        const STILL_ACTIVE: u32 = 259;

        extern "system" {
            fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
            fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
        }

        let proc_raw =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
        if proc_raw.is_null() {
            return false;
        }
        let proc = OwnedProcessHandle(proc_raw);
        let wait_res = unsafe { WaitForSingleObject(proc.0, 0) };
        if wait_res != WAIT_TIMEOUT {
            return false;
        }
        let mut exit_code: u32 = 0;
        if unsafe { GetExitCodeProcess(proc.0, &mut exit_code) } == 0 {
            return false;
        }
        exit_code == STILL_ACTIVE
    }

    #[cfg(test)]
    pub(super) fn force_terminate_pid(pid: u32) {
        extern "system" {
            fn TerminateProcess(h_process: *mut c_void, u_exit_code: u32) -> i32;
        }
        let proc_raw = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if !proc_raw.is_null() {
            let proc = OwnedProcessHandle(proc_raw);
            unsafe {
                TerminateProcess(proc.0, 1);
            }
        }
    }
}

#[cfg(unix)]
mod unix_pgid {
    const SIGKILL: i32 = 9;

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }

    #[cfg(target_os = "linux")]
    fn kill_remaining_session_members(sid: i32) {
        let self_pid = std::process::id() as i32;
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(pid) = name.to_str().and_then(|s| s.parse::<i32>().ok()) else {
                continue;
            };
            if pid <= 0 || pid == self_pid {
                continue;
            }
            let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            let Some(after_comm) = stat.rsplit(") ").next() else {
                continue;
            };
            // After "<pid> (<comm>) ": 0=state, 1=ppid, 2=pgrp, 3=session
            let mut fields = after_comm.split_whitespace();
            let _state = fields.next();
            let _ppid = fields.next();
            let _pgrp = fields.next();
            let Some(session_str) = fields.next() else {
                continue;
            };
            if session_str.parse::<i32>().ok() == Some(sid) {
                unsafe {
                    let _ = kill(pid, SIGKILL);
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn kill_remaining_session_members(sid: i32) {
        extern "C" {
            fn proc_listallpids(buffer: *mut std::ffi::c_void, buffersize: i32) -> i32;
            fn getsid(pid: i32) -> i32;
        }
        let self_pid = std::process::id() as i32;
        let est = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        if est <= 0 {
            return;
        }
        let mut pids = vec![0i32; (est as usize).saturating_add(64)];
        let Ok(buf_bytes) = i32::try_from(pids.len().saturating_mul(std::mem::size_of::<i32>()))
        else {
            return;
        };
        let count = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), buf_bytes) };
        if count <= 0 {
            return;
        }
        let n = (count as usize).min(pids.len());
        for &pid in &pids[..n] {
            if pid <= 0 || pid == self_pid {
                continue;
            }
            if unsafe { getsid(pid) } == sid {
                unsafe {
                    let _ = kill(pid, SIGKILL);
                }
            }
        }
    }

    pub(super) fn kill_process_group(pgid: i32) {
        if pgid > 0 {
            unsafe {
                // portable-pty calls setsid() in the spawned child, so child PID == PGID == SID.
                let _ = kill(-pgid, SIGKILL);
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            kill_remaining_session_members(pgid);
        }
    }
}

struct PtySession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    write_tx: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    #[cfg(windows)]
    job_object: Mutex<Option<win_job::WinJobObject>>,
    #[cfg(unix)]
    child_pgid: Mutex<Option<i32>>,
    killed: AtomicBool,
}

impl PtySession {
    fn terminate_processes(&self) {
        if let Ok(mut tx_guard) = self.write_tx.lock() {
            *tx_guard = None;
        }
        if !self.killed.swap(true, Ordering::SeqCst) {
            #[cfg(windows)]
            if let Ok(mut job_guard) = self.job_object.lock() {
                if let Some(mut job) = job_guard.take() {
                    job.terminate_and_close();
                }
            }
            #[cfg(unix)]
            if let Ok(mut pgid_guard) = self.child_pgid.lock() {
                if let Some(pgid) = pgid_guard.take() {
                    unix_pgid::kill_process_group(pgid);
                }
            }
            if let Ok(mut killer) = self.killer.lock() {
                let _ = killer.kill();
            }
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.terminate_processes();
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<PtySession>>>>,
    sink: PtyEventSink,
}

/// 剥离 Windows `std::fs::canonicalize` 产生的 `\\?\` 或 `\\?\UNC\` 扩展路径前缀。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn strip_unc_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        return format!(r"\\{}", rest);
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    raw.to_string()
}

#[cfg(windows)]
fn has_windows_drive_prefix(path_str: &str) -> bool {
    let bytes = path_str.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// 在通过 `path_guard::validate_root_dir` 校验后选择传递给 PTY 的工作目录：
/// Windows 下优先保留合法的驱动器映射路径（如 `Z:\repo`），避免映射盘经 `canonicalize` 退化为 `\\server\share` UNC 路径导致 `cmd.exe` 拒跑，同时剥离 `\\?\` 前缀。
pub(crate) fn select_pty_spawn_cwd(requested_cwd: &str, validated_canon_cwd: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let stripped_req = strip_unc_verbatim_prefix(requested_cwd.trim());
        if has_windows_drive_prefix(&stripped_req)
            && !stripped_req.split(['\\', '/']).any(|seg| seg == "..")
        {
            let mut normalized = stripped_req.replace('/', "\\");
            while normalized.len() > 3 && normalized.ends_with('\\') {
                normalized.pop();
            }
            let candidate = PathBuf::from(&normalized);
            let canon_str = validated_canon_cwd.to_string_lossy();
            if candidate.is_dir() || canon_str.starts_with(r"\\") {
                return candidate;
            }
        }
        let canon_str = validated_canon_cwd.to_string_lossy();
        PathBuf::from(strip_unc_verbatim_prefix(&canon_str))
    }
    #[cfg(not(windows))]
    {
        let _ = requested_cwd;
        validated_canon_cwd.to_path_buf()
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn find_exe_in_path_var(exe_name: &str, path_var: Option<&OsStr>) -> Option<PathBuf> {
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(windows)]
fn command_exists_in_path(exe_name: &str) -> bool {
    let path_os = std::env::var_os("PATH");
    find_exe_in_path_var(exe_name, path_os.as_deref()).is_some()
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn is_wsl_bash_shim(path: &Path) -> bool {
    let lower = path
        .to_string_lossy()
        .to_ascii_lowercase()
        .replace('/', "\\");
    lower.ends_with(r"\system32\bash.exe")
        || lower.ends_with(r"\syswow64\bash.exe")
        || lower.contains(r"\windowsapps\bash.exe")
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn resolve_git_bash_from(
    path_var: Option<&OsStr>,
    fallback_candidates: &[PathBuf],
) -> Result<String, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    // 1. 优先由 PATH 中的 git.exe 位置反推配套 Git\bin\bash.exe / Git\usr\bin\bash.exe
    if let Some(git_exe) = find_exe_in_path_var("git.exe", path_var) {
        if let Some(git_dir) = git_exe.parent() {
            candidates.push(git_dir.join("bash.exe"));
            if let Some(root) = git_dir.parent() {
                candidates.push(root.join("bin").join("bash.exe"));
                candidates.push(root.join("usr").join("bin").join("bash.exe"));
                // Scoop shim: <scoop>\shims\git.exe -> <scoop>\apps\git\current\bin\bash.exe
                candidates.push(
                    root.join("apps")
                        .join("git")
                        .join("current")
                        .join("bin")
                        .join("bash.exe"),
                );
                candidates.push(
                    root.join("apps")
                        .join("git")
                        .join("current")
                        .join("usr")
                        .join("bin")
                        .join("bash.exe"),
                );
                if let Some(grand_root) = root.parent() {
                    candidates.push(grand_root.join("bin").join("bash.exe"));
                    candidates.push(grand_root.join("usr").join("bin").join("bash.exe"));
                }
            }
        }
    }

    // 2. 搜索 PATH 中的 bash.exe（显式跳过 WSL System32\bash.exe 避免误启动 WSL）
    if let Some(pv) = path_var {
        for dir in std::env::split_paths(pv) {
            let candidate = dir.join("bash.exe");
            if candidate.is_file() && !is_wsl_bash_shim(&candidate) {
                candidates.push(candidate);
            }
        }
    }

    // 3. 标准安装目录与 Scoop 目录回退
    candidates.extend(fallback_candidates.iter().cloned());

    for candidate in candidates {
        if candidate.is_file() && !is_wsl_bash_shim(&candidate) {
            return Ok(candidate.to_string_lossy().into_owned());
        }
    }

    Err("Git Bash (bash.exe) not found in PATH, standard Git directories, or Scoop".to_string())
}

#[cfg(windows)]
fn resolve_git_bash() -> Result<String, String> {
    let mut fallbacks = Vec::new();
    for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(env_key) {
            let git_root = PathBuf::from(base).join("Git");
            fallbacks.push(git_root.join("bin").join("bash.exe"));
            fallbacks.push(git_root.join("usr").join("bin").join("bash.exe"));
        }
    }
    if let Some(local_app) = std::env::var_os("LOCALAPPDATA") {
        let git_root = PathBuf::from(local_app).join("Programs").join("Git");
        fallbacks.push(git_root.join("bin").join("bash.exe"));
        fallbacks.push(git_root.join("usr").join("bin").join("bash.exe"));
    }
    if let Some(scoop) = std::env::var_os("SCOOP") {
        let git_root = PathBuf::from(scoop)
            .join("apps")
            .join("git")
            .join("current");
        fallbacks.push(git_root.join("bin").join("bash.exe"));
        fallbacks.push(git_root.join("usr").join("bin").join("bash.exe"));
    }
    if let Some(user_profile) = std::env::var_os("USERPROFILE") {
        let git_root = PathBuf::from(user_profile)
            .join("scoop")
            .join("apps")
            .join("git")
            .join("current");
        fallbacks.push(git_root.join("bin").join("bash.exe"));
        fallbacks.push(git_root.join("usr").join("bin").join("bash.exe"));
    }
    fallbacks.push(PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"));
    fallbacks.push(PathBuf::from(r"C:\Program Files\Git\usr\bin\bash.exe"));

    let path_var = std::env::var_os("PATH");
    resolve_git_bash_from(path_var.as_deref(), &fallbacks)
}

fn resolve_shell(requested: Option<&str>) -> Result<String, String> {
    if let Some(raw) = requested {
        let trimmed = raw.trim();
        if trimmed.contains('\0') {
            return Err("Shell path contains invalid NUL byte".to_string());
        }
        if !trimmed.is_empty() {
            let lower = trimmed.to_ascii_lowercase();
            match lower.as_str() {
                "pwsh" => {
                    #[cfg(windows)]
                    {
                        if let Some(found) =
                            find_exe_in_path_var("pwsh.exe", std::env::var_os("PATH").as_deref())
                        {
                            return Ok(found.to_string_lossy().into_owned());
                        }
                        if let Some(pf) = std::env::var_os("ProgramFiles") {
                            let candidate = PathBuf::from(pf)
                                .join("PowerShell")
                                .join("7")
                                .join("pwsh.exe");
                            if candidate.is_file() {
                                return Ok(candidate.to_string_lossy().into_owned());
                            }
                        }
                        return Ok("pwsh.exe".to_string());
                    }
                    #[cfg(not(windows))]
                    {
                        return Ok("pwsh".to_string());
                    }
                }
                "powershell" => {
                    #[cfg(windows)]
                    {
                        return Ok("powershell.exe".to_string());
                    }
                    #[cfg(not(windows))]
                    {
                        return Ok("powershell".to_string());
                    }
                }
                "cmd" => {
                    #[cfg(windows)]
                    {
                        return Ok("cmd.exe".to_string());
                    }
                    #[cfg(not(windows))]
                    {
                        return Ok("cmd".to_string());
                    }
                }
                "git-bash" => {
                    #[cfg(windows)]
                    {
                        return resolve_git_bash();
                    }
                    #[cfg(not(windows))]
                    {
                        if Path::new("/bin/bash").exists() {
                            return Ok("/bin/bash".to_string());
                        }
                        return Err("git-bash alias is only supported on Windows".to_string());
                    }
                }
                _ => return Ok(trimmed.to_string()),
            }
        }
    }

    #[cfg(windows)]
    {
        if command_exists_in_path("pwsh.exe") {
            return Ok("pwsh.exe".to_string());
        }
        if command_exists_in_path("powershell.exe") {
            return Ok("powershell.exe".to_string());
        }
        if let Ok(comspec) = std::env::var("COMSPEC") {
            if !comspec.trim().is_empty() {
                return Ok(comspec);
            }
        }
        Ok("cmd.exe".to_string())
    }

    #[cfg(not(windows))]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            if !shell.trim().is_empty() {
                return Ok(shell);
            }
        }
        if std::path::Path::new("/bin/bash").exists() {
            Ok("/bin/bash".to_string())
        } else {
            Ok("/bin/sh".to_string())
        }
    }
}

impl PtyManager {
    pub fn new(sink: PtyEventSink) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            sink,
        }
    }

    /// Spawn a ConPTY / POSIX PTY session and start background stdout/exit streaming.
    pub fn spawn(&self, params: PtySpawnParams) -> Result<PtySpawnResult, String> {
        let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
        let spawn_cwd = select_pty_spawn_cwd(&params.cwd, &canon_cwd);
        let shell = resolve_shell(params.shell.as_deref())?;
        let cols = params.cols.clamp(2, 1000);
        let rows = params.rows.clamp(2, 500);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.cwd(&spawn_cwd);
        apply_sanitized_pty_env(&mut cmd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell '{}': {}", shell, e))?;

        // Drop slave handle in parent immediately so EOF propagates when child exits.
        drop(pair.slave);

        #[cfg(windows)]
        let job_object = match win_job::WinJobObject::create_kill_on_close() {
            Ok(job) => match child.process_id() {
                Some(pid) => match job.assign_pid(pid) {
                    Ok(()) => Some(job),
                    Err(err) => {
                        eprintln!(
                            "[equaxis-native] warning: failed to assign PTY child pid {} to Job Object ({}); falling back to ChildKiller",
                            pid, err
                        );
                        None
                    }
                },
                None => {
                    eprintln!(
                        "[equaxis-native] warning: spawned PTY child returned no process_id; falling back to ChildKiller"
                    );
                    None
                }
            },
            Err(err) => {
                eprintln!(
                    "[equaxis-native] warning: failed to create PTY Job Object ({}); falling back to ChildKiller",
                    err
                );
                None
            }
        };

        #[cfg(unix)]
        let child_pgid = child
            .process_id()
            .and_then(|pid| i32::try_from(pid).ok())
            .filter(|&pid| pid > 0);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to acquire PTY writer: {}", e))?;

        let (write_tx, write_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_WRITE_QUEUE_CAPACITY);

        let id = Uuid::new_v4().to_string();
        let session = Arc::new(PtySession {
            master: Mutex::new(pair.master),
            write_tx: Mutex::new(Some(write_tx)),
            killer: Mutex::new(killer),
            #[cfg(windows)]
            job_object: Mutex::new(job_object),
            #[cfg(unix)]
            child_pgid: Mutex::new(child_pgid),
            killed: AtomicBool::new(false),
        });

        let id_writer = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-write-{}", &id_writer[..8]))
            .spawn(move || {
                while let Ok(bytes) = write_rx.recv() {
                    if writer.write_all(&bytes).is_err() {
                        break;
                    }
                    // 仅在队列暂空时 flush，避免连击/粘贴期间频繁阻塞
                    if writer.flush().is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn PTY writer thread: {}", e))?;

        {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard.insert(id.clone(), Arc::clone(&session));
        }

        let (exit_tx, exit_rx) = mpsc::sync_channel::<Option<u32>>(1);
        let chunk_seq = Arc::new(AtomicU64::new(0));
        let reader_done = Arc::new(AtomicBool::new(false));

        // 进程退出后先排空读侧剩余输出窗口再移除会话，防止 ConPTY 截断尾部字节并避免永久阻塞
        let sessions_waiter = Arc::clone(&self.sessions);
        let session_waiter = Arc::clone(&session);
        let chunk_seq_waiter = Arc::clone(&chunk_seq);
        let reader_done_waiter = Arc::clone(&reader_done);
        let id_waiter = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-wait-{}", &id_waiter[..8]))
            .spawn(move || {
                let code = child.wait().ok().map(|s| s.exit_code());
                #[cfg(unix)]
                if let Ok(mut pgid_guard) = session_waiter.child_pgid.lock() {
                    *pgid_guard = None;
                }
                if let Ok(mut tx_guard) = session_waiter.write_tx.lock() {
                    *tx_guard = None;
                }

                let drain_start = Instant::now();
                let mut last_seq = chunk_seq_waiter.load(Ordering::Acquire);
                let mut last_change = Instant::now();
                while drain_start.elapsed() < Duration::from_millis(PTY_DRAIN_MAX_WAIT_MS) {
                    if reader_done_waiter.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                    let cur_seq = chunk_seq_waiter.load(Ordering::Acquire);
                    if cur_seq != last_seq {
                        last_seq = cur_seq;
                        last_change = Instant::now();
                    } else if last_change.elapsed() >= Duration::from_millis(PTY_DRAIN_IDLE_MS) {
                        break;
                    }
                }

                drop(session_waiter);
                // 在释放 sessions 互斥锁后再 drop Arc<PtySession>，避免 Windows ClosePseudoConsole 阻塞其它 PTY 的快路径读写
                let removed = sessions_waiter
                    .lock()
                    .ok()
                    .and_then(|mut guard| guard.remove(&id_waiter));
                drop(removed);
                let _ = exit_tx.send(code);
            })
            .map_err(|e| {
                let removed = self.sessions.lock().ok().and_then(|mut g| g.remove(&id));
                drop(removed);
                session.terminate_processes();
                format!("Failed to spawn PTY waiter thread: {}", e)
            })?;

        // 读线程：将 PTY 输出分片编码为 base64 `pty.data` 事件，EOF 后发送 `pty.exit`
        let sink_reader = Arc::clone(&self.sink);
        let chunk_seq_reader = Arc::clone(&chunk_seq);
        let reader_done_reader = Arc::clone(&reader_done);
        let id_reader = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-read-{}", &id_reader[..8]))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            chunk_seq_reader.fetch_add(1, Ordering::Release);
                            let encoded = STANDARD.encode(&buf[..n]);
                            (sink_reader)(PtyEvent::Data(PtyDataPayload {
                                id: id_reader.clone(),
                                data_base64: encoded,
                            }));
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                reader_done_reader.store(true, Ordering::Release);

                let code = exit_rx.recv_timeout(Duration::from_secs(2)).ok().flatten();
                (sink_reader)(PtyEvent::Exit(PtyExitPayload {
                    id: id_reader,
                    code,
                }));
            })
            .map_err(|e| {
                let removed = self.sessions.lock().ok().and_then(|mut g| g.remove(&id));
                drop(removed);
                session.terminate_processes();
                format!("Failed to spawn PTY reader thread: {}", e)
            })?;

        Ok(PtySpawnResult {
            id,
            shell,
            cwd: spawn_cwd.to_string_lossy().into_owned(),
            cols,
            rows,
        })
    }

    /// 将 base64 数据入队写入活跃 PTY 的独立写通道，避免阻塞主 RPC 分发线程并施加有界背压。
    pub fn write(&self, params: PtyWriteParams) -> Result<PtyOkResult, String> {
        let bytes = STANDARD
            .decode(params.data_base64.as_bytes())
            .map_err(|e| format!("Invalid base64 data: {}", e))?;

        let session = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard
                .get(&params.id)
                .cloned()
                .ok_or_else(|| format!("PTY session not found: {}", params.id))?
        };

        let tx = {
            let guard = session
                .write_tx
                .lock()
                .map_err(|_| "PTY write queue lock poisoned".to_string())?;
            guard
                .clone()
                .ok_or_else(|| format!("PTY write channel closed for '{}'", params.id))?
        };

        match tx.try_send(bytes) {
            Ok(()) => Ok(PtyOkResult { ok: true }),
            Err(mpsc::TrySendError::Full(_)) => Err(format!(
                "PTY write backpressure limit exceeded for '{}'",
                params.id
            )),
            Err(mpsc::TrySendError::Disconnected(_)) => {
                Err(format!("Failed to write to PTY '{}': closed", params.id))
            }
        }
    }

    /// Resize an active PTY session.
    pub fn resize(&self, params: PtyResizeParams) -> Result<PtyOkResult, String> {
        let cols = params.cols.clamp(2, 1000);
        let rows = params.rows.clamp(2, 500);

        let session = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard
                .get(&params.id)
                .cloned()
                .ok_or_else(|| format!("PTY session not found: {}", params.id))?
        };

        let master = session
            .master
            .lock()
            .map_err(|_| "PTY master lock poisoned".to_string())?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize PTY '{}': {}", params.id, e))?;

        Ok(PtyOkResult { ok: true })
    }

    /// Kill an active PTY session.
    pub fn kill(&self, params: PtyKillParams) -> Result<PtyOkResult, String> {
        let session = {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard.remove(&params.id)
        };

        let Some(session) = session else {
            return Ok(PtyOkResult { ok: true });
        };

        session.terminate_processes();

        Ok(PtyOkResult { ok: true })
    }

    /// Terminate all active PTY sessions (invoked on stdin EOF to prevent orphan processes).
    pub fn kill_all(&self) {
        let drained: Vec<(String, Arc<PtySession>)> = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            guard.drain().collect()
        };

        for (_, session) in drained {
            session.terminate_processes();
        }
    }
}

const INTERNAL_PI_TOOL_ENV_MAP: &[(&str, Option<&str>)] = &[
    ("PI_CODING_AGENT", None),
    ("PI_CODING_AGENT_DIR", Some("EQUAXIS_AGENT_DIR")),
    ("PI_CODING_AGENT_SESSION_DIR", None),
    ("PI_SESSION_FILE", Some("EQUAXIS_SESSION_FILE")),
    ("PI_SESSION_ID", Some("EQUAXIS_SESSION_ID")),
    ("PI_PROVIDER", Some("EQUAXIS_PROVIDER")),
    ("PI_MODEL", Some("EQUAXIS_MODEL")),
    ("PI_REASONING_LEVEL", Some("EQUAXIS_REASONING_LEVEL")),
];

fn plan_sanitized_pty_env_overrides(
    vars: &[(String, String)],
) -> (Vec<String>, Vec<(String, String)>) {
    let mut remove_keys = Vec::new();
    let mut set_pairs = Vec::new();

    for &(legacy_key, equaxis_opt) in INTERNAL_PI_TOOL_ENV_MAP {
        let Some(equaxis_key) = equaxis_opt else {
            continue;
        };
        let source_val = vars
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(legacy_key))
            .map(|(_, v)| v)
            .filter(|v| !v.trim().is_empty());
        let has_existing_target = vars
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case(equaxis_key) && !v.trim().is_empty());
        if let Some(val) = source_val {
            if !has_existing_target {
                set_pairs.push((equaxis_key.to_string(), val.clone()));
            }
        }
    }

    for (key, _) in vars {
        if key.to_ascii_uppercase().starts_with("PI_") {
            remove_keys.push(key.clone());
        }
    }

    (remove_keys, set_pairs)
}

fn apply_sanitized_pty_env(cmd: &mut CommandBuilder) {
    let vars: Vec<(String, String)> = std::env::vars().collect();
    let (remove_keys, set_pairs) = plan_sanitized_pty_env_overrides(&vars);
    for key in remove_keys {
        cmd.env_remove(&key);
    }
    for (key, val) in set_pairs {
        cmd.env(&key, &val);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pty_loopback_write_resize_and_exit() {
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);

        let cwd = std::env::temp_dir();
        #[cfg(windows)]
        let shell = Some("cmd.exe".to_string());
        #[cfg(not(windows))]
        let shell = Some("/bin/sh".to_string());

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: cwd.to_string_lossy().into_owned(),
                cols: 80,
                rows: 24,
                shell,
            })
            .expect("spawn pty");

        let marker = "EQUAXIS_PTY_LOOPBACK_OK_9472";
        #[cfg(windows)]
        let cmd_text = format!("echo {}\r\nexit\r\n", marker);
        #[cfg(not(windows))]
        let cmd_text = format!("echo {}\nexit\n", marker);

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut collected = Vec::<u8>::new();
        let mut saw_exit = false;
        let mut replied_dsr = false;

        // On Windows ConPTY (PSEUDOCONSOLE_INHERIT_CURSOR), OpenConsole emits `\x1b[6n` on startup
        // and expects a Cursor Position Report (`\x1b[1;1R`) from the terminal emulator before
        // running shell input. Give ConPTY a short window to emit DSR, then send the test command.
        #[cfg(not(windows))]
        let mut sent_command = {
            manager
                .resize(PtyResizeParams {
                    id: spawned.id.clone(),
                    cols: 100,
                    rows: 30,
                })
                .expect("resize pty");
            manager
                .write(PtyWriteParams {
                    id: spawned.id.clone(),
                    data_base64: STANDARD.encode(cmd_text.as_bytes()),
                })
                .expect("write pty");
            true
        };
        #[cfg(windows)]
        let mut sent_command = false;

        let command_send_at = Instant::now() + Duration::from_millis(400);

        while Instant::now() < deadline {
            if !sent_command && (replied_dsr || Instant::now() >= command_send_at) {
                manager
                    .resize(PtyResizeParams {
                        id: spawned.id.clone(),
                        cols: 100,
                        rows: 30,
                    })
                    .expect("resize pty");
                manager
                    .write(PtyWriteParams {
                        id: spawned.id.clone(),
                        data_base64: STANDARD.encode(cmd_text.as_bytes()),
                    })
                    .expect("write pty");
                sent_command = true;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(PtyEvent::Data(payload)) => {
                    assert_eq!(payload.id, spawned.id);
                    let bytes = STANDARD.decode(payload.data_base64.as_bytes()).unwrap();
                    collected.extend_from_slice(&bytes);

                    if !replied_dsr && collected.windows(4).any(|w| w == b"\x1b[6n") {
                        replied_dsr = true;
                        let _ = manager.write(PtyWriteParams {
                            id: spawned.id.clone(),
                            data_base64: STANDARD.encode(b"\x1b[1;1R"),
                        });
                    }
                }
                Ok(PtyEvent::Exit(payload)) => {
                    assert_eq!(payload.id, spawned.id);
                    saw_exit = true;
                    break;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        let output_str = String::from_utf8_lossy(&collected);
        assert!(
            output_str.contains(marker),
            "expected marker '{}' in PTY output, got: {:?}",
            marker,
            output_str
        );
        assert!(saw_exit, "expected pty.exit event");
    }

    #[test]
    fn pty_kill_all_terminates_active_session_cleanly() {
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);

        #[cfg(windows)]
        let shell = Some("cmd.exe".to_string());
        #[cfg(not(windows))]
        let shell = Some("/bin/sh".to_string());

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                cols: 80,
                rows: 24,
                shell,
            })
            .expect("spawn pty");

        manager.kill_all();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut saw_exit = false;
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(PtyEvent::Exit(payload)) if payload.id == spawned.id => {
                    saw_exit = true;
                    break;
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(saw_exit, "expected pty.exit after kill_all()");
    }

    #[test]
    fn pty_write_enforces_bounded_backpressure() {
        let sink: PtyEventSink = Arc::new(|_| {});
        let manager = PtyManager::new(sink);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");

        let mut cmd = CommandBuilder::new(resolve_shell(None).unwrap());
        cmd.cwd(std::env::temp_dir());
        let mut child = pair.slave.spawn_command(cmd).expect("spawn dummy child");
        let killer = child.clone_killer();
        let (tx, _rx_kept_unread) = mpsc::sync_channel::<Vec<u8>>(2);
        let id = "test-backpressure-pty".to_string();

        {
            let mut guard = manager.sessions.lock().unwrap();
            guard.insert(
                id.clone(),
                Arc::new(PtySession {
                    master: Mutex::new(pair.master),
                    write_tx: Mutex::new(Some(tx)),
                    killer: Mutex::new(killer),
                    #[cfg(windows)]
                    job_object: Mutex::new(None),
                    #[cfg(unix)]
                    child_pgid: Mutex::new(None),
                    killed: AtomicBool::new(false),
                }),
            );
        }

        let payload = STANDARD.encode(b"a");
        assert!(manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload.clone(),
            })
            .is_ok());
        assert!(manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload.clone(),
            })
            .is_ok());
        let err = manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload,
            })
            .expect_err("3rd enqueue into capacity-2 queue must return backpressure error");
        assert!(err.to_lowercase().contains("backpressure"));

        let _ = manager.kill(PtyKillParams { id });
        let _ = child.wait();
    }

    #[test]
    fn strip_unc_verbatim_prefix_and_select_cwd_preserve_mapped_drives() {
        assert_eq!(
            strip_unc_verbatim_prefix(r"\\?\C:\Users\dev\repo"),
            r"C:\Users\dev\repo"
        );
        assert_eq!(
            strip_unc_verbatim_prefix(r"\\?\Z:\mapped\repo"),
            r"Z:\mapped\repo"
        );
        assert_eq!(
            strip_unc_verbatim_prefix(r"\\?\UNC\fileserver\share\repo"),
            r"\\fileserver\share\repo"
        );
        assert_eq!(
            strip_unc_verbatim_prefix(r"\\?\unc\fileserver\share\repo"),
            r"\\fileserver\share\repo"
        );

        #[cfg(windows)]
        {
            // 当 canonicalize 将映射盘解析为 UNC 路径时，必须保留原始 Z:\ 映射盘路径供 cmd.exe 使用
            let selected = select_pty_spawn_cwd(
                r"\\?\Z:\mapped\project\",
                Path::new(r"\\fileserver\share\project"),
            );
            assert_eq!(selected, PathBuf::from(r"Z:\mapped\project"));

            let selected_unc_raw =
                select_pty_spawn_cwd("Z:/mapped/sub/", Path::new(r"\\fileserver\share\sub"));
            assert_eq!(selected_unc_raw, PathBuf::from(r"Z:\mapped\sub"));

            // 包含 .. 或非驱动器相对路径时退回剥离 \\?\ 后的规范路径
            let fallback = select_pty_spawn_cwd(".", Path::new(r"\\?\C:\Users\dev\repo"));
            assert_eq!(fallback, PathBuf::from(r"C:\Users\dev\repo"));
        }
    }

    #[test]
    fn resolve_shell_supports_aliases_and_git_bash_discovery() {
        assert!(resolve_shell(Some("bad\0shell")).is_err());

        let cmd_resolved = resolve_shell(Some("cmd")).expect("cmd alias");
        let ps_resolved = resolve_shell(Some("powershell")).expect("powershell alias");
        let pwsh_resolved = resolve_shell(Some("pwsh")).expect("pwsh alias");
        #[cfg(windows)]
        {
            assert_eq!(cmd_resolved.to_ascii_lowercase(), "cmd.exe");
            assert_eq!(ps_resolved.to_ascii_lowercase(), "powershell.exe");
            assert!(pwsh_resolved.to_ascii_lowercase().ends_with("pwsh.exe"));
        }
        #[cfg(not(windows))]
        {
            assert_eq!(cmd_resolved, "cmd");
            assert_eq!(ps_resolved, "powershell");
            assert_eq!(pwsh_resolved, "pwsh");
        }

        // 测试 git-bash 从 PATH 中 git.exe 与 Scoop 目录发现 bash.exe，并跳过 WSL System32\bash.exe
        let root = std::env::temp_dir().join(format!("eq-gitbash-{}", Uuid::new_v4()));
        let wsl_dir = root.join("Windows").join("System32");
        let git_cmd_dir = root.join("Git").join("cmd");
        let git_bin_dir = root.join("Git").join("bin");
        let scoop_bin_dir = root
            .join("scoop")
            .join("apps")
            .join("git")
            .join("current")
            .join("usr")
            .join("bin");
        std::fs::create_dir_all(&wsl_dir).unwrap();
        std::fs::create_dir_all(&git_cmd_dir).unwrap();
        std::fs::create_dir_all(&git_bin_dir).unwrap();
        std::fs::create_dir_all(&scoop_bin_dir).unwrap();

        let fake_wsl_bash = wsl_dir.join("bash.exe");
        let fake_git_exe = git_cmd_dir.join("git.exe");
        let fake_git_bash = git_bin_dir.join("bash.exe");
        let fake_scoop_bash = scoop_bin_dir.join("bash.exe");
        std::fs::write(&fake_wsl_bash, "").unwrap();
        std::fs::write(&fake_git_exe, "").unwrap();
        std::fs::write(&fake_git_bash, "").unwrap();
        std::fs::write(&fake_scoop_bash, "").unwrap();

        let path_with_git = std::env::join_paths([&wsl_dir, &git_cmd_dir]).unwrap();
        let found_via_git = resolve_git_bash_from(Some(path_with_git.as_os_str()), &[])
            .expect("should resolve bash.exe via git.exe and skip System32\\bash.exe");
        assert_eq!(PathBuf::from(found_via_git), fake_git_bash);

        let wsl_only_path = std::env::join_paths([&wsl_dir]).unwrap();
        let found_via_scoop = resolve_git_bash_from(
            Some(wsl_only_path.as_os_str()),
            std::slice::from_ref(&fake_scoop_bash),
        )
        .expect("should fall back to Scoop bash.exe when PATH only has WSL bash");
        assert_eq!(PathBuf::from(found_via_scoop), fake_scoop_bash);

        let missing = resolve_git_bash_from(Some(wsl_only_path.as_os_str()), &[]);
        assert!(missing.is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_object_terminates_grandchild_process_tree() {
        let temp_dir = std::env::temp_dir().join(format!("eq-pty-job-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let pid_file = temp_dir.join("grandchild.pid");

        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: temp_dir.to_string_lossy().into_owned(),
                cols: 120,
                rows: 30,
                shell: Some("powershell".to_string()),
            })
            .expect("spawn powershell pty");

        let marker = "EQUAXIS_JOB_GRANDCHILD_READY_5521";
        let pid_file_ps = pid_file.to_string_lossy().replace('\'', "''");
        let cmd_line = format!(
            "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','ping -n 30 127.0.0.1 > nul' -WindowStyle Hidden -PassThru; [IO.File]::WriteAllText('{}', [string]$p.Id); Write-Output '{}'\r\n",
            pid_file_ps, marker
        );

        let deadline = Instant::now() + Duration::from_secs(15);
        let mut collected = Vec::<u8>::new();
        let mut sent_command = false;
        let mut replied_dsr = false;
        let mut saw_marker = false;
        let command_send_at = Instant::now() + Duration::from_millis(500);

        while Instant::now() < deadline {
            if !sent_command && (replied_dsr || Instant::now() >= command_send_at) {
                manager
                    .write(PtyWriteParams {
                        id: spawned.id.clone(),
                        data_base64: STANDARD.encode(cmd_line.as_bytes()),
                    })
                    .expect("write grandchild spawn command");
                sent_command = true;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(PtyEvent::Data(payload)) if payload.id == spawned.id => {
                    let bytes = STANDARD.decode(payload.data_base64.as_bytes()).unwrap();
                    collected.extend_from_slice(&bytes);
                    if !replied_dsr && collected.windows(4).any(|w| w == b"\x1b[6n") {
                        replied_dsr = true;
                        let _ = manager.write(PtyWriteParams {
                            id: spawned.id.clone(),
                            data_base64: STANDARD.encode(b"\x1b[1;1R"),
                        });
                    }
                    if String::from_utf8_lossy(&collected).contains(marker) && pid_file.exists() {
                        saw_marker = true;
                        break;
                    }
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        assert!(
            saw_marker,
            "expected grandchild spawn marker '{}' in PTY output, got: {:?}",
            marker,
            String::from_utf8_lossy(&collected)
        );

        let pid_text = std::fs::read_to_string(&pid_file).expect("read grandchild pid");
        let grandchild_pid: u32 = pid_text.trim().parse().expect("parse grandchild pid");
        assert!(
            win_job::is_pid_alive(grandchild_pid),
            "grandchild pid {} should be alive before PtyManager::kill",
            grandchild_pid
        );

        manager
            .kill(PtyKillParams {
                id: spawned.id.clone(),
            })
            .expect("kill pty session");

        let kill_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < kill_deadline && win_job::is_pid_alive(grandchild_pid) {
            std::thread::sleep(Duration::from_millis(50));
        }

        let still_alive = win_job::is_pid_alive(grandchild_pid);
        if still_alive {
            win_job::force_terminate_pid(grandchild_pid);
        }
        let _ = std::fs::remove_dir_all(&temp_dir);
        assert!(
            !still_alive,
            "grandchild pid {} survived PtyManager::kill() despite Job Object",
            grandchild_pid
        );
    }

    #[test]
    fn pty_env_sanitization_maps_known_pi_vars_and_strips_all_pi_prefix_case_insensitively() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "PIP_INDEX_URL".to_string(),
                "https://pypi.org/simple".to_string(),
            ),
            (
                "pi_coding_agent_dir".to_string(),
                "C:/custom/agent".to_string(),
            ),
            ("PI_SESSION_ID".to_string(), "pi-sess-9".to_string()),
            (
                "EQUAXIS_SESSION_ID".to_string(),
                "explicit-eq-sess".to_string(),
            ),
            ("PI_OFFLINE".to_string(), "1".to_string()),
            ("Pi_Custom_Extra".to_string(), "leak".to_string()),
        ];

        let (remove_keys, set_pairs) = plan_sanitized_pty_env_overrides(&input);
        assert!(remove_keys.iter().any(|k| k == "pi_coding_agent_dir"));
        assert!(remove_keys.iter().any(|k| k == "PI_SESSION_ID"));
        assert!(remove_keys.iter().any(|k| k == "PI_OFFLINE"));
        assert!(remove_keys.iter().any(|k| k == "Pi_Custom_Extra"));
        assert!(!remove_keys.iter().any(|k| k == "PIP_INDEX_URL"));

        assert_eq!(
            set_pairs,
            vec![(
                "EQUAXIS_AGENT_DIR".to_string(),
                "C:/custom/agent".to_string()
            )]
        );
    }

    #[test]
    fn pty_spawn_strips_pi_vars_and_exposes_equaxis_metadata_in_shell() {
        let temp_dir = std::env::temp_dir().join(format!("equaxis-pty-env-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");

        struct EnvGuard {
            saved: Vec<(&'static str, Option<String>)>,
        }
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                for (k, v) in self.saved.drain(..) {
                    match v {
                        Some(old) => unsafe { std::env::set_var(k, old) },
                        None => unsafe { std::env::remove_var(k) },
                    }
                }
            }
        }
        let keys = [
            "PI_CODING_AGENT_DIR",
            "PI_SESSION_ID",
            "PI_TEST_INTERNAL_SECRET",
            "EQUAXIS_AGENT_DIR",
            "EQUAXIS_SESSION_ID",
        ];
        let guard = EnvGuard {
            saved: keys.iter().map(|&k| (k, std::env::var(k).ok())).collect(),
        };
        unsafe {
            std::env::set_var("PI_CODING_AGENT_DIR", "C:/isolated/equaxis-agent");
            std::env::set_var("PI_SESSION_ID", "pty-sess-42");
            std::env::set_var("PI_TEST_INTERNAL_SECRET", "must-strip");
            std::env::remove_var("EQUAXIS_AGENT_DIR");
            std::env::remove_var("EQUAXIS_SESSION_ID");
        }

        let (tx, rx) = mpsc::channel();
        let manager = PtyManager::new(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));

        #[cfg(windows)]
        let shell = Some("cmd.exe".to_string());
        #[cfg(not(windows))]
        let shell = Some("/bin/sh".to_string());

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: temp_dir.to_string_lossy().into_owned(),
                cols: 120,
                rows: 30,
                shell,
            })
            .expect("spawn pty shell");

        #[cfg(windows)]
        let check_cmd = "echo PI_SID=[%PI_SESSION_ID%] PI_SEC=[%PI_TEST_INTERNAL_SECRET%] EQ_ID=[%EQUAXIS_SESSION_ID%] EQ_DIR=[%EQUAXIS_AGENT_DIR%]\r\nexit\r\n";
        #[cfg(not(windows))]
        let check_cmd = "printf 'PI=%s|%s|%s|%s\\n' \"${PI_SESSION_ID:-}\" \"${PI_TEST_INTERNAL_SECRET:-}\" \"${EQUAXIS_SESSION_ID:-}\" \"${EQUAXIS_AGENT_DIR:-}\"\nexit\n";

        manager
            .write(PtyWriteParams {
                id: spawned.id.clone(),
                data_base64: STANDARD.encode(check_cmd.as_bytes()),
            })
            .expect("write env check command");

        let mut collected = Vec::new();
        let mut exited = false;
        let mut replied_dsr = false;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline && !exited {
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(PtyEvent::Data(ev)) if ev.id == spawned.id => {
                    if let Ok(bytes) = STANDARD.decode(ev.data_base64.as_bytes()) {
                        collected.extend_from_slice(&bytes);
                        if !replied_dsr && collected.windows(4).any(|w| w == b"\x1b[6n") {
                            replied_dsr = true;
                            let _ = manager.write(PtyWriteParams {
                                id: spawned.id.clone(),
                                data_base64: STANDARD.encode(b"\x1b[1;1R"),
                            });
                        }
                    }
                }
                Ok(PtyEvent::Exit(ev)) if ev.id == spawned.id => {
                    exited = true;
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        let output = String::from_utf8_lossy(&collected).into_owned();
        drop(guard);
        let _ = std::fs::remove_dir_all(&temp_dir);

        #[cfg(windows)]
        {
            // cmd.exe 中未定义的 %VAR% 保留字面量，已定义变量才会展开为值
            assert!(
                !output.contains("PI_SID=[pty-sess-42]") && !output.contains("must-strip"),
                "expected PI_* stripped in Windows PTY child, got: {:?}",
                output
            );
            assert!(
                output.contains("PI_SID=[%PI_SESSION_ID%] PI_SEC=[%PI_TEST_INTERNAL_SECRET%] EQ_ID=[pty-sess-42] EQ_DIR=[C:/isolated/equaxis-agent]"),
                "expected EQUAXIS_* mapped and PI_* unexpanded in Windows PTY child, got: {:?}",
                output
            );
        }
        #[cfg(not(windows))]
        {
            assert!(
                output.contains("PI=||pty-sess-42|C:/isolated/equaxis-agent"),
                "expected sanitized PTY env on POSIX, got: {:?}",
                output
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn kill_terminates_grandchild_process_group_and_unblocks_reader() {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        #[cfg(target_os = "linux")]
        fn is_pid_running(pid: i32) -> bool {
            if unsafe { kill(pid, 0) } != 0 {
                return false;
            }
            if let Ok(stat) = std::fs::read_to_string(format!("/proc/{}/stat", pid)) {
                if let Some(after_comm) = stat.rsplit(") ").next() {
                    if after_comm.starts_with("Z ") {
                        return false;
                    }
                }
            }
            true
        }

        #[cfg(not(target_os = "linux"))]
        fn is_pid_running(pid: i32) -> bool {
            unsafe { kill(pid, 0) == 0 }
        }

        let temp_dir = std::env::temp_dir().join(format!("equaxis-pty-pgid-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);
        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: temp_dir.to_string_lossy().into_owned(),
                cols: 80,
                rows: 24,
                shell: Some("/bin/sh".to_string()),
            })
            .expect("spawn pty shell");

        let cmd = "sleep 30 &\ngpid=$!\nprintf '\\nGPID_MARK=%s\\n' \"$gpid\"\nwait\n";
        manager
            .write(PtyWriteParams {
                id: spawned.id.clone(),
                data_base64: STANDARD.encode(cmd.as_bytes()),
            })
            .expect("write grandchild spawn command");

        let mut collected = String::new();
        let mut grandchild_pid: Option<i32> = None;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && grandchild_pid.is_none() {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(PtyEvent::Data(ev)) if ev.id == spawned.id => {
                    if let Ok(bytes) = STANDARD.decode(ev.data_base64.as_bytes()) {
                        collected.push_str(&String::from_utf8_lossy(&bytes));
                        for seg in collected.split("GPID_MARK=").skip(1) {
                            let digits: String =
                                seg.chars().take_while(|c| c.is_ascii_digit()).collect();
                            if let Ok(pid) = digits.parse::<i32>() {
                                if pid > 0 {
                                    grandchild_pid = Some(pid);
                                    break;
                                }
                            }
                        }
                    }
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        let gpid = grandchild_pid.unwrap_or_else(|| {
            panic!(
                "must capture grandchild pid from PTY output: {:?}",
                collected
            )
        });
        assert!(
            is_pid_running(gpid),
            "grandchild pid {} should be alive before kill",
            gpid
        );

        let kill_start = Instant::now();
        manager
            .kill(PtyKillParams {
                id: spawned.id.clone(),
            })
            .expect("kill pty session");

        let mut got_exit = false;
        let exit_deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < exit_deadline && !got_exit {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(PtyEvent::Exit(ev)) if ev.id == spawned.id => got_exit = true,
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(
            got_exit,
            "pty-read must unblock and emit Exit promptly after kill (elapsed {:?})",
            kill_start.elapsed()
        );

        let reap_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < reap_deadline && is_pid_running(gpid) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            !is_pid_running(gpid),
            "grandchild pid {} must be dead after pty kill",
            gpid
        );
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
