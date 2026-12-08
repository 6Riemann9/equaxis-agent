use crate::path_guard::{self, read_pipe_bounded_flagged, relative_path_within_root};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 单个文件纳入影子快照的默认体积上限（50 MiB）
pub const DEFAULT_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
/// `checkpoint.diff` 统一 diff 文本的默认字节上限（1 MiB），防止大变更触发 OOM
pub const DEFAULT_MAX_DIFF_BYTES: usize = 1024 * 1024;
/// `checkpoint.diff` 允许设置的 diff 字节硬上限（8 MiB）
const HARD_MAX_DIFF_BYTES: usize = 8 * 1024 * 1024;
/// 元数据/文件清单 Git 命令输出的流读取安全上限（32 MiB）
const MAX_META_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
/// `checkpoint.list` 默认与最大返回条数
const DEFAULT_LIST_LIMIT: usize = 100;
const MAX_LIST_LIMIT: usize = 1000;
/// 影子 Git 命令超时上限
const SHADOW_GIT_TIMEOUT: Duration = Duration::from_secs(60);

const CHECKPOINT_BRANCH_REF: &str = "refs/heads/checkpoints";
const META_LINE_PREFIX: &str = "Equaxis-Checkpoint-Meta: ";

/// 基础排除规则：严格隔离用户 `.git` 与构建/运行时产物目录
const BASE_EXCLUDE_PATTERNS: &[&str] = &[
    ".git/",
    ".git",
    ".pi/runtime/",
    "node_modules/",
    "target/",
    "dist/",
    "build/",
    ".next/",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSnapshotParams {
    pub cwd: String,
    pub shadow_dir: Option<String>,
    pub label: Option<String>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSnapshotResult {
    pub id: String,
    pub commit: String,
    pub label: String,
    pub created_at: String,
    pub file_count: usize,
    pub changed_count: usize,
    pub skipped_large_files: usize,
    pub shadow_dir: String,
    pub elapsed_ms: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointListParams {
    pub cwd: String,
    pub shadow_dir: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointMeta {
    pub id: String,
    pub commit: String,
    pub label: String,
    pub created_at: String,
    #[serde(default)]
    pub file_count: usize,
    #[serde(default)]
    pub changed_count: usize,
    #[serde(default)]
    pub skipped_large_files: usize,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointListResult {
    pub checkpoints: Vec<CheckpointMeta>,
    pub shadow_dir: String,
    pub elapsed_ms: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffParams {
    pub cwd: String,
    pub shadow_dir: Option<String>,
    #[serde(alias = "base", alias = "baseId")]
    pub from: Option<String>,
    #[serde(alias = "target", alias = "targetId")]
    pub to: Option<String>,
    #[serde(alias = "checkpointId")]
    pub id: Option<String>,
    pub max_diff_bytes: Option<usize>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: String,
    pub added: usize,
    pub removed: usize,
    pub binary: bool,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffResult {
    pub from: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    pub files: Vec<CheckpointDiffFile>,
    pub added: usize,
    pub removed: usize,
    pub unified_diff: String,
    pub truncated: bool,
    pub shadow_dir: String,
    pub elapsed_ms: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreParams {
    pub cwd: String,
    pub shadow_dir: Option<String>,
    #[serde(alias = "checkpointId")]
    pub id: Option<String>,
    pub commit: Option<String>,
    pub dry_run: Option<bool>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub ok: bool,
    pub id: String,
    pub commit: String,
    pub dry_run: bool,
    pub restored_files: Vec<String>,
    pub deleted_files: Vec<String>,
    pub restored_count: usize,
    pub deleted_count: usize,
    pub skipped_large_files: usize,
    pub shadow_dir: String,
    pub elapsed_ms: f64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitTrailerMeta {
    id: String,
    label: String,
    created_at: String,
    file_count: usize,
    changed_count: usize,
    skipped_large_files: usize,
}

/// 临时 `GIT_INDEX_FILE` 守卫：离开作用域自动清理，避免遗留锁或临时索引
struct TempIndexGuard {
    path: PathBuf,
}

impl TempIndexGuard {
    fn new(shadow_dir: &Path) -> Self {
        let path = shadow_dir.join(format!("tmp-index-{}", Uuid::new_v4()));
        Self { path }
    }
}

impl Drop for TempIndexGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

struct GitRunOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
}

/// 每个影子仓库对应一把互斥锁，避免并发快照/恢复竞争同一引用与排除配置
fn shadow_repo_lock(shadow_dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = path_guard::strip_windows_verbatim(shadow_dir);
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn elapsed_ms_rounded(start: Instant) -> f64 {
    (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

/// 纯 Rust 标准库实现的确定性 SHA-256（用于生成稳定的影子仓库目录哈希，不依赖外部 crate）
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (idx, &word_bytes) in block.as_chunks::<4>().0.iter().enumerate() {
            w[idx] = u32::from_be_bytes(word_bytes);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut hex = String::with_capacity(64);
    for word in state {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:08x}", word);
    }
    hex
}

fn format_utc_millis(millis_since_epoch: u128) -> String {
    let total_secs = (millis_since_epoch / 1000) as i64;
    let ms = (millis_since_epoch % 1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant 公历日期换算（精确处理闰年）
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, minute, second, ms
    )
}

fn current_utc_millis_and_iso() -> (u128, String) {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let ms = dur.as_millis();
    (ms, format_utc_millis(ms))
}

fn is_windows_abs_prefix(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return true;
    }
    let bytes = trimmed.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn resolve_existing_or_missing_abs_inside(
    canon_root: &Path,
    raw_abs: &str,
) -> Result<PathBuf, String> {
    let target = PathBuf::from(raw_abs);
    if fs::symlink_metadata(&target).is_ok() {
        let canon = path_guard::canonical_path(&target).map_err(|_| {
            format!(
                "Sandbox violation: shadowDir '{}' is an unreadable or broken symlink",
                raw_abs
            )
        })?;
        if !path_guard::is_within_root(canon_root, &canon) {
            return Err(format!(
                "Sandbox violation: shadowDir '{}' resolves outside workspace root",
                raw_abs
            ));
        }
        return Ok(canon);
    }

    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = target.as_path();
    loop {
        if fs::symlink_metadata(cursor).is_ok() {
            let canon_ancestor = path_guard::canonical_path(cursor)?;
            if !path_guard::is_within_root(canon_root, &canon_ancestor) {
                return Err(format!(
                    "Sandbox violation: ancestor of shadowDir '{}' escapes workspace root",
                    raw_abs
                ));
            }
            let mut result = canon_ancestor;
            for part in missing_tail.into_iter().rev() {
                let seg = part.to_string_lossy();
                if seg.contains(':') || seg == ".." {
                    return Err(format!("Unsafe segment in shadowDir: '{}'", raw_abs));
                }
                result.push(part);
            }
            return Ok(path_guard::strip_windows_verbatim(&result));
        }
        match (cursor.file_name(), cursor.parent()) {
            (Some(name), Some(parent)) => {
                missing_tail.push(name.to_os_string());
                cursor = parent;
            }
            _ => {
                return Err(format!(
                    "Sandbox violation: shadowDir '{}' resolves outside workspace root",
                    raw_abs
                ));
            }
        }
    }
}

/// 解析并校验影子仓库目录：默认 `<cwd>/.pi/runtime/shadow-checkpoints/<hash>.git`；
/// 自定义 `shadowDir` 必须经 `path_guard` 校验位于工作区内且不得与 `.git` 重叠。
pub(crate) fn resolve_shadow_dir(
    canon_cwd: &Path,
    custom_shadow_dir: Option<&str>,
) -> Result<PathBuf, String> {
    let resolved = match custom_shadow_dir {
        None => {
            let raw = canon_cwd.to_string_lossy().replace('\\', "/");
            #[cfg(windows)]
            let hash_input = raw.to_ascii_lowercase();
            #[cfg(not(windows))]
            let hash_input = raw;
            let digest = sha256_hex(hash_input.as_bytes());
            canon_cwd
                .join(".pi")
                .join("runtime")
                .join("shadow-checkpoints")
                .join(format!("{}.git", &digest[..16]))
        }
        Some(raw) => {
            if raw.contains('\0') || raw.trim().is_empty() {
                return Err("Invalid params: shadowDir must not be empty".to_string());
            }
            if raw.split(['/', '\\']).any(|seg| seg == "..") {
                return Err(format!(
                    "Parent traversal ('..') is not allowed in shadowDir: '{}'",
                    raw
                ));
            }
            if is_windows_abs_prefix(raw) {
                let candidate = resolve_existing_or_missing_abs_inside(canon_cwd, raw)?;
                let rel = relative_path_within_root(canon_cwd, &candidate).ok_or_else(|| {
                    format!(
                        "Sandbox violation: shadowDir '{}' resolves outside workspace root",
                        raw
                    )
                })?;
                let rel_slash = path_guard::normalize_rel_slashes(&rel);
                if rel_slash.is_empty() {
                    return Err("shadowDir must not be the workspace root itself".to_string());
                }
                path_guard::validate_non_empty_rel_path(&rel_slash)?;
                candidate
            } else {
                path_guard::resolve_sandboxed_path_allow_missing(canon_cwd, raw)?
            }
        }
    };

    let clean_resolved = path_guard::strip_windows_verbatim(&resolved);
    let rel = relative_path_within_root(canon_cwd, &clean_resolved).ok_or_else(|| {
        "Sandbox violation: shadowDir must stay inside workspace root".to_string()
    })?;
    let rel_slash = path_guard::normalize_rel_slashes(&rel);
    if rel_slash.is_empty() {
        return Err("shadowDir must not be the workspace root itself".to_string());
    }
    if rel_slash
        .split('/')
        .any(|seg| seg.eq_ignore_ascii_case(".git"))
    {
        return Err("shadowDir must not overlap workspace .git directory".to_string());
    }

    Ok(clean_resolved)
}

fn prepare_shadow_git_command(
    current_dir: &Path,
    shadow_dir: Option<&Path>,
    work_tree: Option<&Path>,
    index_file: Option<&Path>,
    args: &[&str],
) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(current_dir);

    // 彻底剥离宿主进程可能继承的 GIT_* 环境变量，确保绝对不触碰用户真实 .git
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    ] {
        cmd.env_remove(key);
    }

    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("LC_ALL", "C");
    cmd.env("GIT_AUTHOR_NAME", "Equaxis Checkpoint");
    cmd.env("GIT_AUTHOR_EMAIL", "checkpoint@equaxis.local");
    cmd.env("GIT_COMMITTER_NAME", "Equaxis Checkpoint");
    cmd.env("GIT_COMMITTER_EMAIL", "checkpoint@equaxis.local");

    if let Some(gd) = shadow_dir {
        cmd.env("GIT_DIR", gd);
        cmd.arg("--git-dir").arg(gd);
    }
    if let Some(wt) = work_tree {
        cmd.env("GIT_WORK_TREE", wt);
        cmd.arg("--work-tree").arg(wt);
    }
    if let Some(idx) = index_file {
        cmd.env("GIT_INDEX_FILE", idx);
    }

    cmd.arg("-c").arg("core.quotepath=false");
    cmd.arg("-c").arg("core.autocrlf=false");
    cmd.args(args);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn execute_git(
    mut cmd: Command,
    stdin_bytes: Option<&[u8]>,
    max_stdout_bytes: usize,
    label_args: &[&str],
) -> Result<GitRunOutput, String> {
    cmd.stdin(if stdin_bytes.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn git {:?}: {}", label_args, e))?;

    let in_handle = if let Some(data) = stdin_bytes {
        let pipe = child.stdin.take();
        let owned = data.to_vec();
        Some(std::thread::spawn(move || {
            if let Some(mut w) = pipe {
                let _ = w.write_all(&owned);
                let _ = w.flush();
            }
        }))
    } else {
        None
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || match stdout_pipe {
        Some(r) => read_pipe_bounded_flagged(r, max_stdout_bytes),
        None => (Vec::new(), false),
    });
    let err_handle = std::thread::spawn(move || match stderr_pipe {
        Some(r) => read_pipe_bounded_flagged(r, 256 * 1024).0,
        None => Vec::new(),
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() >= SHADOW_GIT_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = in_handle {
                        let _ = h.join();
                    }
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "Shadow git {:?} timed out after {:?}",
                        label_args, SHADOW_GIT_TIMEOUT
                    ));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = in_handle {
                    let _ = h.join();
                }
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!(
                    "Failed waiting for shadow git {:?}: {}",
                    label_args, e
                ));
            }
        }
    };

    if let Some(h) = in_handle {
        let _ = h.join();
    }
    let (stdout, stdout_truncated) = out_handle.join().unwrap_or((Vec::new(), false));
    let stderr = err_handle.join().unwrap_or_default();

    Ok(GitRunOutput {
        status,
        stdout,
        stderr,
        stdout_truncated,
    })
}

fn run_shadow_checked(
    current_dir: &Path,
    shadow_dir: &Path,
    work_tree: Option<&Path>,
    index_file: Option<&Path>,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<GitRunOutput, String> {
    let cmd =
        prepare_shadow_git_command(current_dir, Some(shadow_dir), work_tree, index_file, args);
    let out = execute_git(cmd, stdin_bytes, MAX_META_OUTPUT_BYTES, args)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("Shadow git {:?} failed: {}", args, detail));
    }
    Ok(out)
}

fn escape_gitignore_pattern(rel: &str) -> String {
    let mut out = String::with_capacity(rel.len());
    for ch in rel.chars() {
        if matches!(ch, '\\' | '#' | '!' | '*' | '?' | '[') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn write_shadow_exclude(canon_cwd: &Path, shadow_dir: &Path) -> Result<(), String> {
    let info_dir = shadow_dir.join("info");
    fs::create_dir_all(&info_dir)
        .map_err(|e| format!("Failed to create shadow info directory: {}", e))?;

    let mut lines: Vec<String> = BASE_EXCLUDE_PATTERNS
        .iter()
        .map(|s| (*s).to_string())
        .collect();

    if let Some(rel) = relative_path_within_root(canon_cwd, shadow_dir) {
        let rel_slash = path_guard::normalize_rel_slashes(&rel);
        if !rel_slash.is_empty() {
            let escaped = escape_gitignore_pattern(&rel_slash);
            lines.push(format!("/{}/", escaped));
            lines.push(format!("/{}", escaped));
        }
    }

    let content = format!("{}\n", lines.join("\n"));
    fs::write(info_dir.join("exclude"), content)
        .map_err(|e| format!("Failed to write shadow info/exclude: {}", e))
}

fn is_shadow_repo_initialized(shadow_dir: &Path) -> bool {
    shadow_dir.join("HEAD").is_file() && shadow_dir.join("objects").is_dir()
}

/// 初始化或刷新独立影子 Bare Git 仓库（写入严格 exclude 与无干扰 config）
fn ensure_shadow_repo(canon_cwd: &Path, shadow_dir: &Path) -> Result<(), String> {
    if !is_shadow_repo_initialized(shadow_dir) {
        if let Some(parent) = shadow_dir.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create shadow parent directory: {}", e))?;
        }
        let shadow_str = shadow_dir.to_string_lossy().into_owned();
        let init_dir = shadow_dir.parent().unwrap_or(canon_cwd);
        let init_args = ["init", "--bare", shadow_str.as_str()];
        let cmd = prepare_shadow_git_command(init_dir, None, None, None, &init_args);
        let out = execute_git(cmd, None, MAX_META_OUTPUT_BYTES, &init_args)?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!("Failed to initialize shadow git repo: {}", stderr));
        }

        let _ = run_shadow_checked(
            canon_cwd,
            shadow_dir,
            None,
            None,
            &["symbolic-ref", "HEAD", CHECKPOINT_BRANCH_REF],
            None,
        );
        for (k, v) in [
            ("core.autocrlf", "false"),
            ("core.safecrlf", "false"),
            ("core.quotepath", "false"),
            ("core.fsmonitor", "false"),
            ("gc.auto", "0"),
            ("commit.gpgsign", "false"),
        ] {
            run_shadow_checked(canon_cwd, shadow_dir, None, None, &["config", k, v], None)?;
        }
    }

    write_shadow_exclude(canon_cwd, shadow_dir)
}

fn eq_segment_platform(seg: &str, expected: &str) -> bool {
    #[cfg(windows)]
    {
        seg.eq_ignore_ascii_case(expected)
    }
    #[cfg(not(windows))]
    {
        seg == expected
    }
}

/// 判断相对路径是否命中必须保护的内置排除目录或影子目录自身
fn is_protected_rel_path(rel_slash: &str, shadow_rel: Option<&str>) -> bool {
    if rel_slash.is_empty() {
        return true;
    }
    let mut segs = rel_slash.split('/');
    let first = segs.next().unwrap_or("");
    if eq_segment_platform(first, ".pi") {
        if let Some(second) = segs.next() {
            if eq_segment_platform(second, "runtime") {
                return true;
            }
        }
    }
    for seg in rel_slash.split('/') {
        if seg.eq_ignore_ascii_case(".git") {
            return true;
        }
        if eq_segment_platform(seg, "node_modules")
            || eq_segment_platform(seg, "target")
            || eq_segment_platform(seg, "dist")
            || eq_segment_platform(seg, "build")
            || eq_segment_platform(seg, ".next")
        {
            return true;
        }
    }
    if let Some(sr) = shadow_rel {
        if !sr.is_empty() {
            #[cfg(windows)]
            let matches_shadow = rel_slash.eq_ignore_ascii_case(sr)
                || rel_slash
                    .to_ascii_lowercase()
                    .starts_with(&format!("{}/", sr.to_ascii_lowercase()));
            #[cfg(not(windows))]
            let matches_shadow = rel_slash == sr || rel_slash.starts_with(&format!("{}/", sr));
            if matches_shadow {
                return true;
            }
        }
    }
    false
}

struct WorkspaceCandidates {
    kept_paths: Vec<String>,
    skipped_large_files: usize,
}

/// 扫描当前工作区可纳入快照的文件（过滤内置排除目录、嵌套 `.git` 仓库、越界 symlink 与超大单文件）
fn collect_workspace_candidates(
    canon_cwd: &Path,
    shadow_dir: &Path,
    max_file_bytes: u64,
) -> Result<WorkspaceCandidates, String> {
    let empty_idx = TempIndexGuard::new(shadow_dir);
    let ls_out = run_shadow_checked(
        canon_cwd,
        shadow_dir,
        Some(canon_cwd),
        Some(&empty_idx.path),
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
    )?;

    let shadow_rel = relative_path_within_root(canon_cwd, shadow_dir)
        .map(|p| path_guard::normalize_rel_slashes(&p));

    let mut kept_paths = Vec::new();
    let mut skipped_large_files = 0usize;

    for raw_tok in ls_out.stdout.split(|&b| b == 0) {
        if raw_tok.is_empty() {
            continue;
        }
        let rel_str = String::from_utf8_lossy(raw_tok).into_owned();
        // `git ls-files --others` 对嵌套 git 仓会输出 `subrepo/`，必须跳过避免记录 gitlink
        if rel_str.ends_with('/') || rel_str.ends_with('\\') {
            continue;
        }
        let Ok(clean_rel) = path_guard::validate_non_empty_rel_path(&rel_str) else {
            continue;
        };
        let norm_rel = path_guard::normalize_rel_slashes(&clean_rel);
        if is_protected_rel_path(&norm_rel, shadow_rel.as_deref()) {
            continue;
        }

        let abs_path = canon_cwd.join(&clean_rel);
        let Ok(meta) = fs::symlink_metadata(&abs_path) else {
            continue;
        };
        if meta.is_dir() {
            continue;
        }
        if path_guard::is_symlink_or_reparse(&meta) {
            // 仅允许解析到工作区内部的安全符号链接，防止外逃或悬空链接污染快照
            if path_guard::resolve_sandboxed_existing_path(canon_cwd, &norm_rel).is_err() {
                continue;
            }
        } else {
            if path_guard::resolve_sandboxed_existing_path(canon_cwd, &norm_rel).is_err() {
                continue;
            }
            if meta.len() > max_file_bytes {
                skipped_large_files += 1;
                continue;
            }
        }

        kept_paths.push(norm_rel);
    }

    kept_paths.sort();
    kept_paths.dedup();

    Ok(WorkspaceCandidates {
        kept_paths,
        skipped_large_files,
    })
}

/// 将候选文件写入独立临时 `GIT_INDEX_FILE`
fn stage_candidates_to_temp_index(
    canon_cwd: &Path,
    shadow_dir: &Path,
    temp_index: &Path,
    kept_paths: &[String],
) -> Result<(), String> {
    if kept_paths.is_empty() {
        run_shadow_checked(
            canon_cwd,
            shadow_dir,
            None,
            Some(temp_index),
            &["read-tree", "--empty"],
            None,
        )?;
        return Ok(());
    }

    let mut payload = Vec::new();
    for p in kept_paths {
        payload.extend_from_slice(p.as_bytes());
        payload.push(0);
    }
    run_shadow_checked(
        canon_cwd,
        shadow_dir,
        Some(canon_cwd),
        Some(temp_index),
        &["update-index", "--add", "-z", "--stdin"],
        Some(&payload),
    )?;
    Ok(())
}

fn current_head_commit(canon_cwd: &Path, shadow_dir: &Path) -> Option<String> {
    let args = ["rev-parse", "--verify", "--quiet", CHECKPOINT_BRANCH_REF];
    let cmd = prepare_shadow_git_command(canon_cwd, Some(shadow_dir), None, None, &args);
    let out = execute_git(cmd, None, 4096, &args).ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

fn count_diff_tree_files(
    canon_cwd: &Path,
    shadow_dir: &Path,
    prev_commit: &str,
    new_tree: &str,
) -> Result<usize, String> {
    let out = run_shadow_checked(
        canon_cwd,
        shadow_dir,
        None,
        None,
        &[
            "diff-tree",
            "--no-renames",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            prev_commit,
            new_tree,
        ],
        None,
    )?;
    let count = out
        .stdout
        .split(|&b| b == 0)
        .filter(|tok| !tok.is_empty())
        .count();
    Ok(count)
}

fn parse_checkpoint_list_records(raw: &[u8]) -> Vec<CheckpointMeta> {
    let text = String::from_utf8_lossy(raw);
    let mut items: Vec<(usize, CheckpointMeta)> = Vec::new();

    for (idx, record) in text.split('\x1e').enumerate() {
        let trimmed = record.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, '\x1f');
        let commit = parts.next().unwrap_or("").trim().to_string();
        let git_iso = parts.next().unwrap_or("").trim().to_string();
        let body = parts.next().unwrap_or("");
        if commit.is_empty() {
            continue;
        }

        let mut parsed_meta: Option<CommitTrailerMeta> = None;
        for line in body.lines() {
            if let Some(json_str) = line.strip_prefix(META_LINE_PREFIX) {
                if let Ok(m) = serde_json::from_str::<CommitTrailerMeta>(json_str.trim()) {
                    parsed_meta = Some(m);
                    break;
                }
            }
        }

        let meta = if let Some(m) = parsed_meta {
            CheckpointMeta {
                id: m.id,
                commit,
                label: m.label,
                created_at: m.created_at,
                file_count: m.file_count,
                changed_count: m.changed_count,
                skipped_large_files: m.skipped_large_files,
            }
        } else {
            let subject = body.lines().next().unwrap_or("").trim();
            let fallback_label = subject
                .strip_prefix("checkpoint:")
                .unwrap_or(subject)
                .trim()
                .to_string();
            CheckpointMeta {
                id: commit.clone(),
                commit,
                label: fallback_label,
                created_at: git_iso,
                file_count: 0,
                changed_count: 0,
                skipped_large_files: 0,
            }
        };
        items.push((idx, meta));
    }

    // 按创建时间倒序排列，同毫秒内保留 Git 提交链最新优先顺序
    items.sort_by(|(idx_a, a), (idx_b, b)| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| idx_a.cmp(idx_b))
    });

    items.into_iter().map(|(_, m)| m).collect()
}

fn list_checkpoints_internal(
    canon_cwd: &Path,
    shadow_dir: &Path,
    limit: usize,
) -> Result<Vec<CheckpointMeta>, String> {
    if !is_shadow_repo_initialized(shadow_dir) {
        return Ok(Vec::new());
    }
    if current_head_commit(canon_cwd, shadow_dir).is_none() {
        return Ok(Vec::new());
    }
    let limit_str = limit.clamp(1, MAX_LIST_LIMIT).to_string();
    let out = run_shadow_checked(
        canon_cwd,
        shadow_dir,
        None,
        None,
        &[
            "log",
            CHECKPOINT_BRANCH_REF,
            "-n",
            &limit_str,
            "--format=%H%x1f%cI%x1f%B%x1e",
        ],
        None,
    )?;
    Ok(parse_checkpoint_list_records(&out.stdout))
}

fn resolve_checkpoint_target(
    canon_cwd: &Path,
    shadow_dir: &Path,
    reference: &str,
) -> Result<CheckpointMeta, String> {
    let trimmed = reference.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid checkpoint reference".to_string());
    }
    if !is_shadow_repo_initialized(shadow_dir) {
        return Err(format!("Checkpoint not found: {}", trimmed));
    }
    let all = list_checkpoints_internal(canon_cwd, shadow_dir, MAX_LIST_LIMIT)?;
    if let Some(exact_id) = all.iter().find(|c| c.id == trimmed) {
        return Ok(exact_id.clone());
    }
    if let Some(exact_commit) = all.iter().find(|c| c.commit == trimmed) {
        return Ok(exact_commit.clone());
    }
    if trimmed.len() >= 4 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        let lower = trimmed.to_ascii_lowercase();
        let prefix_matches: Vec<&CheckpointMeta> = all
            .iter()
            .filter(|c| c.commit.starts_with(&lower))
            .collect();
        if prefix_matches.len() == 1 {
            return Ok(prefix_matches[0].clone());
        }
        if prefix_matches.len() > 1 {
            return Err(format!("Ambiguous checkpoint prefix: {}", trimmed));
        }
    }
    Err(format!("Checkpoint not found: {}", trimmed))
}

/// 创建整仓原子影子快照（含 untracked，跳过超大文件与排除目录）
pub fn checkpoint_snapshot(
    params: CheckpointSnapshotParams,
) -> Result<CheckpointSnapshotResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    if let Some(ref lbl) = params.label {
        if lbl.contains('\0') {
            return Err("Invalid params: label contains NUL byte".to_string());
        }
    }
    let max_file_bytes = match params.max_file_bytes {
        Some(0) => return Err("Invalid params: maxFileBytes must be > 0".to_string()),
        Some(v) => v,
        None => DEFAULT_MAX_FILE_BYTES,
    };

    let shadow_dir = resolve_shadow_dir(&canon_cwd, params.shadow_dir.as_deref())?;
    let lock = shadow_repo_lock(&shadow_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    ensure_shadow_repo(&canon_cwd, &shadow_dir)?;
    let candidates = collect_workspace_candidates(&canon_cwd, &shadow_dir, max_file_bytes)?;

    let temp_index = TempIndexGuard::new(&shadow_dir);
    stage_candidates_to_temp_index(
        &canon_cwd,
        &shadow_dir,
        &temp_index.path,
        &candidates.kept_paths,
    )?;

    let tree_out = run_shadow_checked(
        &canon_cwd,
        &shadow_dir,
        None,
        Some(&temp_index.path),
        &["write-tree"],
        None,
    )?;
    let tree_oid = String::from_utf8_lossy(&tree_out.stdout).trim().to_string();
    if tree_oid.is_empty() {
        return Err("Shadow git write-tree returned empty OID".to_string());
    }

    let prev_commit = current_head_commit(&canon_cwd, &shadow_dir);
    let changed_count = match prev_commit.as_deref() {
        Some(prev) => count_diff_tree_files(&canon_cwd, &shadow_dir, prev, &tree_oid)?,
        None => candidates.kept_paths.len(),
    };

    let (now_ms, created_at) = current_utc_millis_and_iso();
    let short_uuid = Uuid::new_v4().simple().to_string();
    let id = format!("chk_{}_{}", now_ms, &short_uuid[..8]);
    let label = params.label.unwrap_or_default();

    let trailer = CommitTrailerMeta {
        id: id.clone(),
        label: label.clone(),
        created_at: created_at.clone(),
        file_count: candidates.kept_paths.len(),
        changed_count,
        skipped_large_files: candidates.skipped_large_files,
    };
    let trailer_json = serde_json::to_string(&trailer)
        .map_err(|e| format!("Failed to serialize checkpoint metadata: {}", e))?;

    let subject_label = label.replace(['\r', '\n'], " ");
    let commit_msg = format!(
        "checkpoint: {}\n\n{}{}\n",
        if subject_label.trim().is_empty() {
            &id
        } else {
            subject_label.trim()
        },
        META_LINE_PREFIX,
        trailer_json
    );

    let mut commit_args = vec![
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        tree_oid.as_str(),
    ];
    if let Some(ref prev) = prev_commit {
        commit_args.push("-p");
        commit_args.push(prev.as_str());
    }
    commit_args.push("-F");
    commit_args.push("-");

    let commit_out = run_shadow_checked(
        &canon_cwd,
        &shadow_dir,
        None,
        None,
        &commit_args,
        Some(commit_msg.as_bytes()),
    )?;
    let commit = String::from_utf8_lossy(&commit_out.stdout)
        .trim()
        .to_string();
    if commit.is_empty() {
        return Err("Shadow git commit-tree returned empty commit hash".to_string());
    }

    if let Some(ref prev) = prev_commit {
        run_shadow_checked(
            &canon_cwd,
            &shadow_dir,
            None,
            None,
            &[
                "update-ref",
                CHECKPOINT_BRANCH_REF,
                commit.as_str(),
                prev.as_str(),
            ],
            None,
        )?;
    } else {
        run_shadow_checked(
            &canon_cwd,
            &shadow_dir,
            None,
            None,
            &["update-ref", CHECKPOINT_BRANCH_REF, commit.as_str()],
            None,
        )?;
    }

    Ok(CheckpointSnapshotResult {
        id,
        commit,
        label,
        created_at,
        file_count: candidates.kept_paths.len(),
        changed_count,
        skipped_large_files: candidates.skipped_large_files,
        shadow_dir: shadow_dir.to_string_lossy().into_owned(),
        elapsed_ms: elapsed_ms_rounded(start),
    })
}

/// 按时间倒序列出影子仓库中的快照元数据
pub fn checkpoint_list(params: CheckpointListParams) -> Result<CheckpointListResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let shadow_dir = resolve_shadow_dir(&canon_cwd, params.shadow_dir.as_deref())?;
    let limit = params.limit.unwrap_or(DEFAULT_LIST_LIMIT);
    if limit == 0 {
        return Err("Invalid params: limit must be > 0".to_string());
    }

    let lock = shadow_repo_lock(&shadow_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let checkpoints = list_checkpoints_internal(&canon_cwd, &shadow_dir, limit)?;

    Ok(CheckpointListResult {
        checkpoints,
        shadow_dir: shadow_dir.to_string_lossy().into_owned(),
        elapsed_ms: elapsed_ms_rounded(start),
    })
}

struct ParsedNameStatus {
    path: String,
    old_path: Option<String>,
    status: &'static str,
}

fn parse_name_status_z(stdout: &[u8]) -> Vec<ParsedNameStatus> {
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut entries = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let tok = tokens[i];
        i += 1;
        if tok.is_empty() {
            continue;
        }
        let code = String::from_utf8_lossy(tok);
        let first = code.chars().next().unwrap_or('M');
        match first {
            'R' => {
                if i + 1 < tokens.len() {
                    let old_p = String::from_utf8_lossy(tokens[i]).into_owned();
                    let new_p = String::from_utf8_lossy(tokens[i + 1]).into_owned();
                    i += 2;
                    entries.push(ParsedNameStatus {
                        path: new_p,
                        old_path: Some(old_p),
                        status: "renamed",
                    });
                }
            }
            'C' => {
                if i + 1 < tokens.len() {
                    let _old_p = tokens[i];
                    let new_p = String::from_utf8_lossy(tokens[i + 1]).into_owned();
                    i += 2;
                    entries.push(ParsedNameStatus {
                        path: new_p,
                        old_path: None,
                        status: "added",
                    });
                }
            }
            'A' => {
                if i < tokens.len() {
                    let p = String::from_utf8_lossy(tokens[i]).into_owned();
                    i += 1;
                    entries.push(ParsedNameStatus {
                        path: p,
                        old_path: None,
                        status: "added",
                    });
                }
            }
            'D' => {
                if i < tokens.len() {
                    let p = String::from_utf8_lossy(tokens[i]).into_owned();
                    i += 1;
                    entries.push(ParsedNameStatus {
                        path: p,
                        old_path: None,
                        status: "deleted",
                    });
                }
            }
            _ => {
                if i < tokens.len() {
                    let p = String::from_utf8_lossy(tokens[i]).into_owned();
                    i += 1;
                    entries.push(ParsedNameStatus {
                        path: p,
                        old_path: None,
                        status: "modified",
                    });
                }
            }
        }
    }
    entries
}

fn parse_numstat_z(stdout: &[u8]) -> HashMap<String, (usize, usize, bool)> {
    let mut map: HashMap<String, (usize, usize, bool)> = HashMap::new();
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let tok = tokens[idx];
        if tok.is_empty() {
            idx += 1;
            continue;
        }
        let line = String::from_utf8_lossy(tok);
        let mut parts = line.splitn(3, '\t');
        let add_s = parts.next().unwrap_or("0");
        let del_s = parts.next().unwrap_or("0");
        let path_part = parts.next().unwrap_or("");
        let binary = add_s == "-" || del_s == "-";
        let added = add_s.parse::<usize>().unwrap_or(0);
        let removed = del_s.parse::<usize>().unwrap_or(0);

        let path = if path_part.is_empty() && idx + 2 < tokens.len() {
            let new_path = String::from_utf8_lossy(tokens[idx + 2]).into_owned();
            idx += 3;
            new_path
        } else {
            idx += 1;
            path_part.to_string()
        };

        if !path.is_empty() {
            let entry = map.entry(path).or_insert((0, 0, false));
            entry.0 += added;
            entry.1 += removed;
            entry.2 |= binary;
        }
    }
    map
}

fn trim_incomplete_trailing_utf8(bytes: &[u8]) -> &[u8] {
    let len = bytes.len();
    if len == 0 || bytes[len - 1] < 0x80 {
        return bytes;
    }
    // 最多回溯 3 字节定位多字节 UTF-8 起始字节，若末尾序列不完整则整段截去
    let min_idx = len.saturating_sub(4);
    let mut lead = len - 1;
    while lead > min_idx && (bytes[lead] & 0xC0) == 0x80 {
        lead -= 1;
    }
    let expected_len = if (bytes[lead] & 0x80) == 0 {
        1
    } else if (bytes[lead] & 0xE0) == 0xC0 {
        2
    } else if (bytes[lead] & 0xF0) == 0xE0 {
        3
    } else if (bytes[lead] & 0xF8) == 0xF0 {
        4
    } else {
        return bytes;
    };
    if len - lead < expected_len {
        &bytes[..lead]
    } else {
        bytes
    }
}

fn truncate_utf8_lossy(bytes: &[u8], was_truncated: bool) -> String {
    let safe_slice = if was_truncated {
        trim_incomplete_trailing_utf8(bytes)
    } else {
        bytes
    };
    String::from_utf8_lossy(safe_slice).into_owned()
}

/// 对比两个快照，或对比指定快照与当前工作区的变更文件、增删行数及受限 unified diff
pub fn checkpoint_diff(params: CheckpointDiffParams) -> Result<CheckpointDiffResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let shadow_dir = resolve_shadow_dir(&canon_cwd, params.shadow_dir.as_deref())?;

    let from_raw = params
        .from
        .or(params.id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Invalid params: 'from' (or 'id') is required".to_string())?;

    let to_raw = params
        .to
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let max_diff_bytes = params
        .max_diff_bytes
        .unwrap_or(DEFAULT_MAX_DIFF_BYTES)
        .clamp(1, HARD_MAX_DIFF_BYTES);
    let max_file_bytes = match params.max_file_bytes {
        Some(0) => return Err("Invalid params: maxFileBytes must be > 0".to_string()),
        Some(v) => v,
        None => DEFAULT_MAX_FILE_BYTES,
    };

    let lock = shadow_repo_lock(&shadow_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    let from_meta = resolve_checkpoint_target(&canon_cwd, &shadow_dir, &from_raw)?;
    let to_meta = if let Some(ref tr) = to_raw {
        Some(resolve_checkpoint_target(&canon_cwd, &shadow_dir, tr)?)
    } else {
        None
    };

    // 仅在需要对比当前工作区时才使用临时索引暂存当前过滤后的工作区快照
    let _worktree_idx_guard;
    let (diff_scope_args, temp_idx_path): (Vec<String>, Option<PathBuf>) =
        if let Some(ref tm) = to_meta {
            (vec![from_meta.commit.clone(), tm.commit.clone()], None)
        } else {
            ensure_shadow_repo(&canon_cwd, &shadow_dir)?;
            let candidates = collect_workspace_candidates(&canon_cwd, &shadow_dir, max_file_bytes)?;
            let idx_guard = TempIndexGuard::new(&shadow_dir);
            stage_candidates_to_temp_index(
                &canon_cwd,
                &shadow_dir,
                &idx_guard.path,
                &candidates.kept_paths,
            )?;
            let p = idx_guard.path.clone();
            _worktree_idx_guard = Some(idx_guard);
            (
                vec!["--cached".to_string(), from_meta.commit.clone()],
                Some(p),
            )
        };

    let idx_ref = temp_idx_path.as_deref();

    let mut ns_args = vec!["diff", "--name-status", "-z"];
    for a in &diff_scope_args {
        ns_args.push(a.as_str());
    }
    let ns_out = run_shadow_checked(&canon_cwd, &shadow_dir, None, idx_ref, &ns_args, None)?;
    let ns_entries = parse_name_status_z(&ns_out.stdout);

    let mut num_args = vec!["diff", "--numstat", "-z"];
    for a in &diff_scope_args {
        num_args.push(a.as_str());
    }
    let num_out = run_shadow_checked(&canon_cwd, &shadow_dir, None, idx_ref, &num_args, None)?;
    let num_map = parse_numstat_z(&num_out.stdout);

    let mut files = Vec::with_capacity(ns_entries.len());
    let mut total_added = 0usize;
    let mut total_removed = 0usize;
    for entry in ns_entries {
        let (added, removed, binary) = num_map.get(&entry.path).copied().unwrap_or((0, 0, false));
        total_added += added;
        total_removed += removed;
        files.push(CheckpointDiffFile {
            path: entry.path,
            old_path: entry.old_path,
            status: entry.status.to_string(),
            added,
            removed,
            binary,
        });
    }

    let mut unified_args = vec!["diff", "--unified=3", "--no-color", "--no-ext-diff"];
    for a in &diff_scope_args {
        unified_args.push(a.as_str());
    }
    let cmd =
        prepare_shadow_git_command(&canon_cwd, Some(&shadow_dir), None, idx_ref, &unified_args);
    let diff_out = execute_git(cmd, None, max_diff_bytes, &unified_args)?;
    // 当输出超过字节上限时我们主动关闭读取管道，git 可能因 SIGPIPE/BrokenPipe 以非零码退出，这属于预期截断
    if !diff_out.stdout_truncated && !diff_out.status.success() {
        let stderr = String::from_utf8_lossy(&diff_out.stderr).trim().to_string();
        return Err(format!("Shadow git diff failed: {}", stderr));
    }

    let unified_diff = truncate_utf8_lossy(&diff_out.stdout, diff_out.stdout_truncated);

    Ok(CheckpointDiffResult {
        from: from_meta.id,
        to: to_meta.map(|m| m.id),
        files,
        added: total_added,
        removed: total_removed,
        unified_diff,
        truncated: diff_out.stdout_truncated,
        shadow_dir: shadow_dir.to_string_lossy().into_owned(),
        elapsed_ms: elapsed_ms_rounded(start),
    })
}

fn prune_empty_ancestors(canon_cwd: &Path, start_dir: &Path, shadow_rel: Option<&str>) {
    let mut cursor = start_dir.to_path_buf();
    while cursor != canon_cwd && path_guard::is_within_root(canon_cwd, &cursor) {
        if let Some(rel) = relative_path_within_root(canon_cwd, &cursor) {
            let rel_slash = path_guard::normalize_rel_slashes(&rel);
            if rel_slash.is_empty() || is_protected_rel_path(&rel_slash, shadow_rel) {
                break;
            }
        } else {
            break;
        }

        let Ok(meta) = fs::symlink_metadata(&cursor) else {
            break;
        };
        if !meta.is_dir() || path_guard::is_symlink_or_reparse(&meta) {
            break;
        }
        let is_empty = fs::read_dir(&cursor)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            break;
        }
        if fs::remove_dir(&cursor).is_err() {
            break;
        }
        match cursor.parent() {
            Some(p) => cursor = p.to_path_buf(),
            None => break,
        }
    }
}

/// 原子恢复工作区至目标快照（支持 `dryRun`，绝不删除 `.git/` 与被 exclude 忽略的目录）
pub fn checkpoint_restore(
    params: CheckpointRestoreParams,
) -> Result<CheckpointRestoreResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let shadow_dir = resolve_shadow_dir(&canon_cwd, params.shadow_dir.as_deref())?;
    let target_raw = params
        .id
        .or(params.commit)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Invalid params: 'id' (or 'commit') is required".to_string())?;
    let dry_run = params.dry_run.unwrap_or(false);
    let max_file_bytes = match params.max_file_bytes {
        Some(0) => return Err("Invalid params: maxFileBytes must be > 0".to_string()),
        Some(v) => v,
        None => DEFAULT_MAX_FILE_BYTES,
    };

    let lock = shadow_repo_lock(&shadow_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    ensure_shadow_repo(&canon_cwd, &shadow_dir)?;
    let target_meta = resolve_checkpoint_target(&canon_cwd, &shadow_dir, &target_raw)?;
    let shadow_rel = relative_path_within_root(&canon_cwd, &shadow_dir)
        .map(|p| path_guard::normalize_rel_slashes(&p));

    // 将当前非忽略工作区文件暂存到临时索引，精确计算相对目标快照的增量与删改
    let candidates = collect_workspace_candidates(&canon_cwd, &shadow_dir, max_file_bytes)?;
    let curr_idx = TempIndexGuard::new(&shadow_dir);
    stage_candidates_to_temp_index(
        &canon_cwd,
        &shadow_dir,
        &curr_idx.path,
        &candidates.kept_paths,
    )?;

    let ns_out = run_shadow_checked(
        &canon_cwd,
        &shadow_dir,
        None,
        Some(&curr_idx.path),
        &[
            "diff",
            "--cached",
            "--no-renames",
            "--name-status",
            "-z",
            target_meta.commit.as_str(),
        ],
        None,
    )?;

    let mut to_restore: Vec<String> = Vec::new();
    let mut to_delete: Vec<String> = Vec::new();

    for entry in parse_name_status_z(&ns_out.stdout) {
        let clean_rel = path_guard::validate_non_empty_rel_path(&entry.path)?;
        let norm_rel = path_guard::normalize_rel_slashes(&clean_rel);
        if is_protected_rel_path(&norm_rel, shadow_rel.as_deref()) {
            continue;
        }
        // 预先校验沙箱路径边界，但不解引用叶节点符号链接
        let _ = path_guard::resolve_sandboxed_leaf_no_follow(&canon_cwd, &norm_rel)?;

        if entry.status == "added" {
            to_delete.push(norm_rel);
        } else {
            to_restore.push(norm_rel);
        }
    }

    to_restore.sort();
    to_restore.dedup();
    to_delete.sort();
    to_delete.dedup();

    if !dry_run {
        // 1. 先安全删除目标快照之后新增的未忽略文件/叶链接，并逐级回收空目录（绝不跟随 symlink/junction）
        let mut parent_dirs_to_prune: HashSet<PathBuf> = HashSet::new();
        for rel_slash in &to_delete {
            let safe_target =
                path_guard::resolve_sandboxed_leaf_no_follow(&canon_cwd, rel_slash)?;
            if path_guard::remove_unfollowed_entry(&safe_target, false).map_err(|e| {
                format!(
                    "Failed to remove post-checkpoint file '{}': {}",
                    rel_slash, e
                )
            })? {
                if let Some(parent) = safe_target.parent() {
                    parent_dirs_to_prune.insert(parent.to_path_buf());
                }
            }
        }

        // 按路径深度降序清理空父目录
        let mut sorted_dirs: Vec<PathBuf> = parent_dirs_to_prune.into_iter().collect();
        sorted_dirs.sort_by_key(|a| std::cmp::Reverse(a.components().count()));
        for dir in sorted_dirs {
            prune_empty_ancestors(&canon_cwd, &dir, shadow_rel.as_deref());
        }

        // 2. 从目标快照树读取受影响的 M/D/T 文件并原子检出覆盖工作区
        if !to_restore.is_empty() {
            // 若待恢复路径原本存在残余空目录或叶符号链接/junction，先仅清理该叶条目自身
            for rel_slash in &to_restore {
                let safe_target =
                    path_guard::resolve_sandboxed_leaf_no_follow(&canon_cwd, rel_slash)?;
                if let Ok(meta) = fs::symlink_metadata(&safe_target) {
                    if path_guard::is_symlink_or_reparse(&meta) {
                        let _ = path_guard::remove_unfollowed_entry(&safe_target, false);
                    } else if meta.is_dir() {
                        let is_empty = fs::read_dir(&safe_target)
                            .map(|mut it| it.next().is_none())
                            .unwrap_or(false);
                        if is_empty {
                            let _ = fs::remove_dir(&safe_target);
                        }
                    }
                }
            }

            let target_idx = TempIndexGuard::new(&shadow_dir);
            run_shadow_checked(
                &canon_cwd,
                &shadow_dir,
                None,
                Some(&target_idx.path),
                &["read-tree", target_meta.commit.as_str()],
                None,
            )?;

            let mut checkout_stdin = Vec::new();
            for rel_slash in &to_restore {
                checkout_stdin.extend_from_slice(rel_slash.as_bytes());
                checkout_stdin.push(0);
            }
            run_shadow_checked(
                &canon_cwd,
                &shadow_dir,
                Some(&canon_cwd),
                Some(&target_idx.path),
                &["checkout-index", "-f", "-z", "--stdin"],
                Some(&checkout_stdin),
            )?;
        }
    }

    let restored_count = to_restore.len();
    let deleted_count = to_delete.len();

    Ok(CheckpointRestoreResult {
        ok: true,
        id: target_meta.id,
        commit: target_meta.commit,
        dry_run,
        restored_files: to_restore,
        deleted_files: to_delete,
        restored_count,
        deleted_count,
        skipped_large_files: candidates.skipped_large_files,
        shadow_dir: shadow_dir.to_string_lossy().into_owned(),
        elapsed_ms: elapsed_ms_rounded(start),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4()));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self { path: dir }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn run_user_git(cwd: &Path, args: &[&str]) -> String {
        let mut cmd = StdCommand::new("git");
        cmd.current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "Real User")
            .env("GIT_AUTHOR_EMAIL", "real@example.com")
            .env("GIT_COMMITTER_NAME", "Real User")
            .env("GIT_COMMITTER_EMAIL", "real@example.com")
            .args(args);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output().expect("spawn user git");
        assert!(
            out.status.success(),
            "user git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn count_git_objects(git_dir: &Path) -> usize {
        let obj_dir = git_dir.join("objects");
        let mut count = 0usize;
        let Ok(entries) = fs::read_dir(&obj_dir) else {
            return 0;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.len() == 2 && name.chars().all(|c| c.is_ascii_hexdigit()) {
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    count += sub.filter_map(|r| r.ok()).count();
                }
            }
        }
        count
    }

    #[test]
    fn sha256_and_utc_formatter_are_deterministic() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(format_utc_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_utc_millis(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
    }

    #[test]
    fn snapshot_diff_restore_closed_loop_with_shell_mutations_and_unicode() {
        let ws = TempDirGuard::new("equaxis-chk-loop");
        fs::create_dir_all(ws.path.join("src")).unwrap();
        fs::create_dir_all(ws.path.join("中文 目录")).unwrap();
        fs::write(ws.path.join("src/main.txt"), "line1\nline2\n").unwrap();
        fs::write(ws.path.join("delete_me.txt"), "keep until restored\n").unwrap();
        fs::write(ws.path.join("中文 目录/笔记.txt"), "初始内容\r\n").unwrap();
        fs::write(ws.path.join("-dash-file.txt"), "dash\n").unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();

        // 1. 首次快照
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("initial".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");
        assert_eq!(s1.file_count, 4);
        assert_eq!(s1.changed_count, 4);
        assert_eq!(s1.skipped_large_files, 0);
        assert!(Path::new(&s1.shadow_dir).join("HEAD").is_file());
        assert!(Path::new(&s1.shadow_dir).join("info/exclude").is_file());

        // 2. 模拟 Shell / Agent 对工作区进行增、删、改（含新子目录）
        fs::write(
            ws.path.join("src/main.txt"),
            "line1\nline2-edited\nline3-added\n",
        )
        .unwrap();
        fs::remove_file(ws.path.join("delete_me.txt")).unwrap();
        fs::create_dir_all(ws.path.join("extra_dir/sub")).unwrap();
        fs::write(
            ws.path.join("extra_dir/sub/new.txt"),
            "post-snapshot file\n",
        )
        .unwrap();

        // 3. 对比 s1 与当前工作区
        let diff_wt = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            from: Some(s1.id.clone()),
            to: None,
            id: None,
            max_diff_bytes: None,
            max_file_bytes: None,
        })
        .expect("diff vs worktree");
        assert_eq!(diff_wt.to, None);
        assert!(diff_wt.added >= 3);
        assert!(diff_wt.removed >= 2);
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "src/main.txt" && f.status == "modified"));
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "delete_me.txt" && f.status == "deleted"));
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "extra_dir/sub/new.txt" && f.status == "added"));
        assert!(diff_wt.unified_diff.contains("line2-edited"));

        // 4. 创建第二个快照并验证 list 倒序与双快照对比
        let s2 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("after-edit".to_string()),
            max_file_bytes: None,
        })
        .expect("s2");
        assert_eq!(s2.changed_count, 3);

        let listed = checkpoint_list(CheckpointListParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            limit: None,
        })
        .expect("list");
        assert_eq!(listed.checkpoints.len(), 2);
        assert_eq!(listed.checkpoints[0].id, s2.id);
        assert_eq!(listed.checkpoints[0].label, "after-edit");
        assert_eq!(listed.checkpoints[1].id, s1.id);
        assert_eq!(listed.checkpoints[1].label, "initial");

        let diff_snaps = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            from: Some(s1.id.clone()),
            to: Some(s2.id.clone()),
            id: None,
            max_diff_bytes: None,
            max_file_bytes: None,
        })
        .expect("diff s1->s2");
        assert_eq!(diff_snaps.to.as_deref(), Some(s2.id.as_str()));
        assert_eq!(diff_snaps.files.len(), 3);

        // 5. dryRun 不修改磁盘文件
        let dry = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(true),
            max_file_bytes: None,
        })
        .expect("dryRun restore");
        assert!(dry.dry_run);
        assert!(dry.restored_files.contains(&"src/main.txt".to_string()));
        assert!(dry.restored_files.contains(&"delete_me.txt".to_string()));
        assert!(dry
            .deleted_files
            .contains(&"extra_dir/sub/new.txt".to_string()));
        assert!(ws.path.join("extra_dir/sub/new.txt").exists());
        assert!(!ws.path.join("delete_me.txt").exists());

        // 6. 正式恢复至 s1：修改恢复、删除恢复、新增文件及空目录清理、且保留历史快照可再次前进到 s2
        let res = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: None,
        })
        .expect("real restore");
        assert!(res.ok);
        assert!(!res.dry_run);
        assert_eq!(
            fs::read_to_string(ws.path.join("src/main.txt")).unwrap(),
            "line1\nline2\n"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("delete_me.txt")).unwrap(),
            "keep until restored\n"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("中文 目录/笔记.txt")).unwrap(),
            "初始内容\r\n"
        );
        assert!(!ws.path.join("extra_dir").exists());

        // 仍可前进恢复至 s2
        checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s2.commit),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: None,
        })
        .expect("forward restore s2");
        assert!(ws.path.join("extra_dir/sub/new.txt").exists());
        assert!(!ws.path.join("delete_me.txt").exists());
    }

    #[test]
    fn zero_pollution_of_real_git_and_preserves_excluded_dirs() {
        let ws = TempDirGuard::new("equaxis-chk-isolated");
        fs::write(ws.path.join(".gitignore"), ".pi/\n").unwrap();
        fs::write(ws.path.join("tracked.txt"), "base\n").unwrap();
        run_user_git(&ws.path, &["init"]);
        run_user_git(&ws.path, &["add", ".gitignore", "tracked.txt"]);
        run_user_git(&ws.path, &["commit", "-m", "user initial commit"]);

        // 在用户真实仓库制造 staged + unstaged 状态
        fs::write(ws.path.join("tracked.txt"), "staged-content\n").unwrap();
        run_user_git(&ws.path, &["add", "tracked.txt"]);
        fs::write(ws.path.join("tracked.txt"), "unstaged-content\n").unwrap();

        // 创建所有必须被 exclude 的目录及内容（刻意不写入 .gitignore，验证影子仓库 info/exclude 生效）
        for dir in [
            "node_modules/pkg",
            "target/debug",
            "dist",
            "build",
            ".next",
            ".pi/runtime/state",
        ] {
            fs::create_dir_all(ws.path.join(dir)).unwrap();
            fs::write(ws.path.join(dir).join("keep.dat"), "must-survive").unwrap();
        }

        let head_before = run_user_git(&ws.path, &["rev-parse", "HEAD"]);
        let branch_before = run_user_git(&ws.path, &["rev-parse", "--abbrev-ref", "HEAD"]);
        let status_before = run_user_git(&ws.path, &["status", "--porcelain"]);
        let staged_before = run_user_git(&ws.path, &["diff", "--cached"]);
        let reflog_before = run_user_git(&ws.path, &["reflog"]);

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("isolated".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");

        // 快照不应包含 node_modules/target/dist/build/.next/.pi/runtime/.git
        assert_eq!(s1.file_count, 2);

        // 快照后在这些忽略目录新增文件，并新增普通 untracked 文件
        fs::write(ws.path.join("node_modules/pkg/added.js"), "keep-me").unwrap();
        fs::write(ws.path.join(".pi/runtime/extra.json"), "{}").unwrap();
        fs::write(ws.path.join("target/debug/bin.dat"), "keep-bin").unwrap();
        fs::write(ws.path.join("tracked.txt"), "mutated-by-agent\n").unwrap();
        fs::write(ws.path.join("agent_temp.txt"), "delete-me").unwrap();

        let restore_res = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s1.id),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: None,
        })
        .expect("restore");

        assert!(restore_res
            .restored_files
            .contains(&"tracked.txt".to_string()));
        assert!(restore_res
            .deleted_files
            .contains(&"agent_temp.txt".to_string()));
        assert!(!ws.path.join("agent_temp.txt").exists());

        // 所有忽略目录及其后续新增文件必须完好无损
        assert_eq!(
            fs::read_to_string(ws.path.join("node_modules/pkg/added.js")).unwrap(),
            "keep-me"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join(".pi/runtime/extra.json")).unwrap(),
            "{}"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("target/debug/bin.dat")).unwrap(),
            "keep-bin"
        );
        assert!(ws.path.join("dist/keep.dat").is_file());
        assert!(ws.path.join("build/keep.dat").is_file());
        assert!(ws.path.join(".next/keep.dat").is_file());

        // 用户真实 .git 分支、提交、暂存区、reflog 零污染
        assert_eq!(run_user_git(&ws.path, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(
            run_user_git(&ws.path, &["rev-parse", "--abbrev-ref", "HEAD"]),
            branch_before
        );
        assert_eq!(
            run_user_git(&ws.path, &["status", "--porcelain"]),
            status_before
        );
        assert_eq!(run_user_git(&ws.path, &["diff", "--cached"]), staged_before);
        assert_eq!(run_user_git(&ws.path, &["reflog"]), reflog_before);
    }

    #[test]
    fn git_object_dedup_large_file_skip_and_diff_truncation() {
        let ws = TempDirGuard::new("equaxis-chk-dedup");
        let custom_shadow = ".custom-shadow/repo.git";
        let big_payload = "A".repeat(4096);
        let normal_payload = "hello world\n";
        fs::write(ws.path.join("normal.txt"), normal_payload).unwrap();
        fs::write(ws.path.join("oversized.bin"), &big_payload).unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(custom_shadow.to_string()),
            label: Some("first".to_string()),
            max_file_bytes: Some(1024),
        })
        .expect("s1");
        assert_eq!(s1.file_count, 1);
        assert_eq!(s1.skipped_large_files, 1);

        let objects_after_s1 = count_git_objects(Path::new(&s1.shadow_dir));

        // 再次快照无任何变更：Git 复用既有 tree/blob 对象，changedCount 为 0
        let s2 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(s1.shadow_dir.clone()),
            label: Some("second-no-change".to_string()),
            max_file_bytes: Some(1024),
        })
        .expect("s2");
        assert_eq!(s2.changed_count, 0);
        let objects_after_s2 = count_git_objects(Path::new(&s1.shadow_dir));
        // 仅新增 1 个 commit 对象，绝不重复存储 blob/tree
        assert_eq!(objects_after_s2, objects_after_s1 + 1);

        // 恢复时，原先就因超大而被跳过的 oversized.bin 绝不能被误删
        fs::write(ws.path.join("normal.txt"), "changed\n").unwrap();
        checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(custom_shadow.to_string()),
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: Some(1024),
        })
        .expect("restore");
        assert_eq!(
            fs::read_to_string(ws.path.join("oversized.bin")).unwrap(),
            big_payload
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("normal.txt")).unwrap(),
            normal_payload
        );

        // 验证 diff 输出字节上限截断防 OOM（含多字节中文字符边界安全）
        let mut long_text = String::new();
        for i in 0..20 {
            long_text.push_str(&format!("diff-line-{:04}-中文内容测试-0123456789\n", i));
        }
        assert!(long_text.len() < 1024);
        fs::write(ws.path.join("normal.txt"), long_text).unwrap();
        let diff_capped = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str,
            shadow_dir: Some(custom_shadow.to_string()),
            from: Some(s1.id),
            to: None,
            id: None,
            max_diff_bytes: Some(200),
            max_file_bytes: Some(1024),
        })
        .expect("capped diff");
        assert!(diff_capped.truncated);
        assert!(diff_capped.unified_diff.len() <= 200);
        assert!(!diff_capped.unified_diff.contains('\u{FFFD}'));
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_shadow_dirs() {
        let ws = TempDirGuard::new("equaxis-chk-guard");
        let outside = TempDirGuard::new("equaxis-chk-outside");
        let cwd_str = ws.path.to_string_lossy().into_owned();

        for bad in [
            "",
            "   ",
            ".",
            "../outside.git",
            "a/../../escape.git",
            ".git",
            ".git/shadow",
            "/etc/shadow-evil",
            "bad\0shadow",
            "CON",
            "shadow:ads",
        ] {
            let err = checkpoint_snapshot(CheckpointSnapshotParams {
                cwd: cwd_str.clone(),
                shadow_dir: Some(bad.to_string()),
                label: None,
                max_file_bytes: None,
            })
            .unwrap_err();
            assert!(!err.is_empty(), "expected rejection for {:?}", bad);
        }

        let outside_abs = outside.path.join("evil.git").to_string_lossy().into_owned();
        assert!(checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(outside_abs),
            label: None,
            max_file_bytes: None,
        })
        .is_err());

        // 符号链接逃逸校验
        let link_path = ws.path.join("escape_link");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside.path, &link_path).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside.path, &link_path).is_ok();
        if linked {
            assert!(checkpoint_snapshot(CheckpointSnapshotParams {
                cwd: cwd_str,
                shadow_dir: Some("escape_link/evil.git".to_string()),
                label: None,
                max_file_bytes: None,
            })
            .is_err());
        }
    }

    #[test]
    fn handles_empty_workspace_and_file_directory_replacements() {
        let ws = TempDirGuard::new("equaxis-chk-filedir");
        let cwd_str = ws.path.to_string_lossy().into_owned();

        // 空工作区也可拍照与列出
        let s_empty = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("empty".to_string()),
            max_file_bytes: None,
        })
        .expect("empty snapshot");
        assert_eq!(s_empty.file_count, 0);

        fs::write(ws.path.join("temp.txt"), "new").unwrap();
        checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s_empty.id),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: None,
        })
        .expect("restore empty");
        assert!(!ws.path.join("temp.txt").exists());

        // 文件 <-> 目录同名替换闭环
        fs::write(ws.path.join("morph"), "was-file\n").unwrap();
        fs::create_dir_all(ws.path.join("dir_morph")).unwrap();
        fs::write(ws.path.join("dir_morph/inner.txt"), "was-dir\n").unwrap();

        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("morph-base".to_string()),
            max_file_bytes: None,
        })
        .expect("morph base");

        fs::remove_file(ws.path.join("morph")).unwrap();
        fs::create_dir_all(ws.path.join("morph")).unwrap();
        fs::write(ws.path.join("morph/sub.txt"), "now-dir\n").unwrap();

        fs::remove_dir_all(ws.path.join("dir_morph")).unwrap();
        fs::write(ws.path.join("dir_morph"), "now-file\n").unwrap();

        checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s1.id),
            commit: None,
            dry_run: Some(false),
            max_file_bytes: None,
        })
        .expect("restore morph");

        assert!(ws.path.join("morph").is_file());
        assert_eq!(
            fs::read_to_string(ws.path.join("morph")).unwrap(),
            "was-file\n"
        );
        assert!(ws.path.join("dir_morph").is_dir());
        assert_eq!(
            fs::read_to_string(ws.path.join("dir_morph/inner.txt")).unwrap(),
            "was-dir\n"
        );
    }

    #[test]
    fn restore_removes_post_checkpoint_symlink_without_deleting_target() {
        let ws = TempDirGuard::new("equaxis-chk-symlink-restore");
        let protected = ws.path.join("protected");
        fs::create_dir_all(&protected).unwrap();
        let target_file = protected.join("important.txt");
        fs::write(&target_file, "keep-me\n").unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("before-symlink".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");

        let link_file = ws.path.join("post_link.txt");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&target_file, &link_file).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&target_file, &link_file).is_ok();

        if linked {
            let res = checkpoint_restore(CheckpointRestoreParams {
                cwd: cwd_str,
                shadow_dir: None,
                id: Some(s1.id),
                commit: None,
                dry_run: Some(false),
                max_file_bytes: None,
            })
            .expect("restore with post-checkpoint symlink");
            assert!(res.deleted_files.contains(&"post_link.txt".to_string()));
            assert!(fs::symlink_metadata(&link_file).is_err());
            assert_eq!(fs::read_to_string(&target_file).unwrap(), "keep-me\n");
        }
    }
}
