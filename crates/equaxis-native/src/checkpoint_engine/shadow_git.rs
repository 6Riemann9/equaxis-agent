use super::types::{
    GitRunOutput, TempIndexGuard, BASE_EXCLUDE_PATTERNS, CHECKPOINT_BRANCH_REF,
    MAX_META_OUTPUT_BYTES, SHADOW_GIT_TIMEOUT,
};
use crate::path_guard::{self, read_pipe_bounded_flagged, relative_path_within_root};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use super::types::CREATE_NO_WINDOW;
#[cfg(windows)]
use std::os::windows::ffi::{OsStrExt, OsStringExt};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const WIN_VERBATIM_THRESHOLD: usize = 200;
#[cfg(windows)]
const WIN_GIT_SHORTEN_THRESHOLD: usize = 180;

/// Windows 长路径（>=240 字符）自动附加 `\\?\` 前缀供 Rust `std::fs` 突破 260 字符 MAX_PATH；非 Windows 原样返回。
pub(super) fn win_fs_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if raw.len() >= WIN_VERBATIM_THRESHOLD && !raw.starts_with(r"\\?\") {
            let norm = raw.replace('/', r"\");
            if let Some(rest) = norm.strip_prefix(r"\\") {
                return PathBuf::from(format!(r"\\?\UNC\{}", rest));
            }
            let bytes = norm.as_bytes();
            if bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'\\'
            {
                return PathBuf::from(format!(r"\\?\{}", norm));
            }
        }
    }
    path.to_path_buf()
}

#[cfg(windows)]
fn win_short_path(path: &Path) -> Option<PathBuf> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetShortPathNameW(
            lpsz_long_path: *const u16,
            lpsz_short_path: *mut u16,
            cch_buffer: u32,
        ) -> u32;
    }

    let query_path = win_fs_path(path);
    let wide: Vec<u16> = query_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), needed) };
    if written == 0 || written >= needed {
        return None;
    }
    let os = std::ffi::OsString::from_wide(&buf[..written as usize]);
    let clean = path_guard::strip_windows_verbatim(Path::new(&os));
    if clean.to_string_lossy().len() < path.to_string_lossy().len() {
        Some(clean)
    } else {
        None
    }
}

/// 将传给 `git.exe` 的长路径在 Windows 上尽量压缩为 8.3 短路径，避免触发 Git `'$GIT_DIR' too big` 或 `MAX_PATH` 报错。
#[cfg(windows)]
fn to_git_safe_path(path: &Path) -> PathBuf {
    let clean = path_guard::strip_windows_verbatim(path);
    if clean.to_string_lossy().len() < WIN_GIT_SHORTEN_THRESHOLD {
        return clean;
    }
    if let Some(short) = win_short_path(&clean) {
        return short;
    }
    if let (Some(parent), Some(name)) = (clean.parent(), clean.file_name()) {
        if let Some(short_parent) = win_short_path(parent) {
            return short_parent.join(name);
        }
    }
    clean
}

#[cfg(not(windows))]
fn to_git_safe_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

/// 每个影子仓库对应一把互斥锁，避免并发快照/恢复竞争同一引用与排除配置
pub(super) fn shadow_repo_lock(shadow_dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let clean = path_guard::strip_windows_verbatim(shadow_dir);
    #[cfg(windows)]
    let key = PathBuf::from(
        clean
            .to_string_lossy()
            .replace('/', r"\")
            .to_ascii_lowercase(),
    );
    #[cfg(not(windows))]
    let key = clean;
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

pub(super) fn elapsed_ms_rounded(start: Instant) -> f64 {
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

pub(super) fn format_utc_millis(millis_since_epoch: u128) -> String {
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

pub(super) fn current_utc_millis_and_iso() -> (u128, String) {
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

fn resolve_equaxis_home_dir() -> PathBuf {
    for var in ["EQUAXIS_HOME", "EQUAXIS_E2E_HOME"] {
        if let Some(raw) = std::env::var_os(var) {
            let s = raw.to_string_lossy().trim().to_string();
            if !s.is_empty() {
                return PathBuf::from(s).join(".equaxis");
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(raw) = std::env::var_os("HOME") {
            let s = raw.to_string_lossy().trim().to_string();
            if !s.is_empty() && !s.starts_with('/') {
                return PathBuf::from(s).join(".equaxis");
            }
        }
        if let Some(raw) = std::env::var_os("USERPROFILE") {
            let s = raw.to_string_lossy().trim().to_string();
            if !s.is_empty() {
                return PathBuf::from(s).join(".equaxis");
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(raw) = std::env::var_os("HOME") {
            let s = raw.to_string_lossy().trim().to_string();
            if !s.is_empty() {
                return PathBuf::from(s).join(".equaxis");
            }
        }
    }
    std::env::temp_dir().join(".equaxis")
}

fn resolve_project_canonical_root(canon_cwd: &Path) -> PathBuf {
    let mut cursor = canon_cwd.to_path_buf();
    let mut candidate = canon_cwd.to_path_buf();
    loop {
        if let Some(name) = cursor.file_name().and_then(|s| s.to_str()) {
            if name.eq_ignore_ascii_case("node_modules") {
                break;
            }
        }
        let dot_git = cursor.join(".git");
        if let Ok(meta) = fs::symlink_metadata(&dot_git) {
            let mut git_dir: Option<PathBuf> = None;
            if meta.is_dir() || meta.file_type().is_symlink() {
                let target = if meta.file_type().is_symlink() {
                    fs::canonicalize(&dot_git).unwrap_or_else(|_| dot_git.clone())
                } else {
                    dot_git
                };
                if target.join("HEAD").exists() {
                    git_dir = Some(target);
                }
            } else if meta.is_file() {
                if let Ok(raw) = fs::read_to_string(&dot_git) {
                    for line in raw.lines() {
                        let trimmed = line.trim();
                        if let Some(rest) = trimmed
                            .strip_prefix("gitdir:")
                            .or_else(|| trimmed.strip_prefix("GITDIR:"))
                        {
                            let val = rest.trim();
                            if !val.is_empty() {
                                let resolved = cursor.join(val);
                                if resolved.join("HEAD").exists() {
                                    git_dir = Some(resolved);
                                }
                            }
                            break;
                        }
                    }
                }
            }
            if let Some(gdir) = git_dir {
                let mut common_dir = gdir.clone();
                let common_file = gdir.join("commondir");
                if let Ok(rel) = fs::read_to_string(&common_file) {
                    let t = rel.trim();
                    if !t.is_empty() {
                        common_dir = gdir.join(t);
                    }
                }
                let is_dot_git = common_dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case(".git"))
                    .unwrap_or(false);
                candidate = if is_dot_git {
                    common_dir.parent().unwrap_or(&common_dir).to_path_buf()
                } else {
                    common_dir
                };
                break;
            }
        }
        match cursor.parent() {
            Some(p) if p != cursor => cursor = p.to_path_buf(),
            _ => break,
        }
    }
    if let Ok(canon) = path_guard::canonical_path(&candidate) {
        return path_guard::strip_windows_verbatim(&canon);
    }
    path_guard::strip_windows_verbatim(&candidate)
}

fn project_slug_for_root(canonical_root: &Path) -> String {
    let mut normalized = canonical_root.to_string_lossy().replace('\\', "/");
    if normalized.len() > 1 {
        normalized = normalized.trim_end_matches('/').to_string();
    }
    #[cfg(windows)]
    {
        normalized = normalized.to_ascii_lowercase();
    }
    let raw_base = normalized.rsplit('/').next().unwrap_or("");
    let cleaned_base = if raw_base.len() == 2
        && raw_base.as_bytes()[0].is_ascii_alphabetic()
        && raw_base.as_bytes()[1] == b':'
    {
        "drive"
    } else {
        raw_base
    };
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in cleaned_base.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == '-' {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let clipped: String = trimmed.chars().take(32).collect();
    let final_slug = if clipped.is_empty() {
        "workspace".to_string()
    } else {
        clipped
    };
    let hash = sha256_hex(normalized.as_bytes());
    format!("{}-{}", final_slug, &hash[..12])
}

pub(crate) fn resolve_equaxis_project_data_dir(canon_cwd: &Path) -> PathBuf {
    let canonical = resolve_project_canonical_root(canon_cwd);
    let slug = project_slug_for_root(&canonical);
    resolve_equaxis_home_dir().join("projects").join(slug)
}

fn is_lexical_within(root: &Path, candidate: &Path) -> bool {
    let clean_root = path_guard::strip_windows_verbatim(root);
    let clean_cand = path_guard::strip_windows_verbatim(candidate);
    let norm_root = clean_root.to_string_lossy().replace('\\', "/");
    let norm_cand = clean_cand.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    let (r, c) = (
        norm_root.to_ascii_lowercase(),
        norm_cand.to_ascii_lowercase(),
    );
    #[cfg(not(windows))]
    let (r, c) = (norm_root, norm_cand);
    let r = r.trim_end_matches('/');
    c == r || c.starts_with(&format!("{}/", r))
}

fn default_shadow_digest16(canon_cwd: &Path) -> String {
    let raw = canon_cwd.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    let hash_input = raw.to_ascii_lowercase();
    #[cfg(not(windows))]
    let hash_input = raw;
    let digest = sha256_hex(hash_input.as_bytes());
    digest[..16].to_string()
}

/// 解析并校验影子仓库目录：默认写入用户隔离 `~/.equaxis/projects/<slug>-<hash12>/runtime/shadow-checkpoints/<hash16>.git`；
/// 只读查询允许兼容旧工作区 `.pi/runtime/shadow-checkpoints/<hash16>.git`；
/// 自定义 `shadowDir` 校验位于工作区或该项目隔离目录内且不得与 `.git` 重叠。
pub(crate) fn resolve_shadow_dir_internal(
    canon_cwd: &Path,
    custom_shadow_dir: Option<&str>,
    prefer_legacy_for_read: bool,
) -> Result<PathBuf, String> {
    let project_data_dir = resolve_equaxis_project_data_dir(canon_cwd);
    let resolved = match custom_shadow_dir {
        None => {
            let file_name = format!("{}.git", default_shadow_digest16(canon_cwd));
            let isolated = project_data_dir
                .join("runtime")
                .join("shadow-checkpoints")
                .join(&file_name);
            if prefer_legacy_for_read && !isolated.exists() {
                let legacy = canon_cwd
                    .join(".pi")
                    .join("runtime")
                    .join("shadow-checkpoints")
                    .join(&file_name);
                if legacy.exists() {
                    return Ok(path_guard::strip_windows_verbatim(&legacy));
                }
            }
            return Ok(path_guard::strip_windows_verbatim(&isolated));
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
                let candidate_raw = PathBuf::from(raw);
                if is_lexical_within(&project_data_dir, &candidate_raw) {
                    if let Ok(canon_data) = path_guard::canonical_path(&project_data_dir) {
                        resolve_existing_or_missing_abs_inside(&canon_data, raw)?
                    } else {
                        path_guard::strip_windows_verbatim(&candidate_raw)
                    }
                } else {
                    let candidate = resolve_existing_or_missing_abs_inside(canon_cwd, raw)?;
                    let rel =
                        relative_path_within_root(canon_cwd, &candidate).ok_or_else(|| {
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
                }
            } else {
                path_guard::resolve_sandboxed_path_allow_missing(canon_cwd, raw)?
            }
        }
    };

    let clean_resolved = path_guard::strip_windows_verbatim(&resolved);
    if is_lexical_within(&project_data_dir, &clean_resolved) {
        if clean_resolved
            .components()
            .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git"))
        {
            return Err("shadowDir must not overlap workspace .git directory".to_string());
        }
        return Ok(clean_resolved);
    }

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

pub(crate) fn resolve_shadow_dir(
    canon_cwd: &Path,
    custom_shadow_dir: Option<&str>,
) -> Result<PathBuf, String> {
    resolve_shadow_dir_internal(canon_cwd, custom_shadow_dir, false)
}

pub(crate) fn resolve_shadow_dir_for_read(
    canon_cwd: &Path,
    custom_shadow_dir: Option<&str>,
) -> Result<PathBuf, String> {
    resolve_shadow_dir_internal(canon_cwd, custom_shadow_dir, true)
}

pub(super) fn prepare_shadow_git_command(
    current_dir: &Path,
    shadow_dir: Option<&Path>,
    work_tree: Option<&Path>,
    index_file: Option<&Path>,
    args: &[&str],
) -> Command {
    let safe_cwd = to_git_safe_path(current_dir);
    let mut cmd = Command::new("git");
    cmd.current_dir(&safe_cwd);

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
        let safe_gd = to_git_safe_path(gd);
        cmd.env("GIT_DIR", &safe_gd);
        cmd.arg("--git-dir").arg(&safe_gd);
    }
    if let Some(wt) = work_tree {
        let safe_wt = to_git_safe_path(wt);
        cmd.env("GIT_WORK_TREE", &safe_wt);
        cmd.arg("--work-tree").arg(&safe_wt);
    }
    if let Some(idx) = index_file {
        let safe_idx = to_git_safe_path(idx);
        cmd.env("GIT_INDEX_FILE", &safe_idx);
    }

    cmd.arg("-c").arg("core.quotepath=false");
    cmd.arg("-c").arg("core.autocrlf=false");
    #[cfg(windows)]
    {
        cmd.arg("-c").arg("core.longpaths=true");
    }
    cmd.arg("-c").arg("diff.noprefix=false");
    cmd.arg("-c").arg("diff.mnemonicPrefix=false");
    cmd.arg("-c").arg("diff.relative=false");
    cmd.args(args);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub(super) fn execute_git(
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

pub(super) fn run_shadow_checked(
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
    let info_dir = win_fs_path(&shadow_dir.join("info"));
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

pub(super) fn is_shadow_repo_initialized(shadow_dir: &Path) -> bool {
    let fs_shadow = win_fs_path(shadow_dir);
    fs_shadow.join("HEAD").is_file() && fs_shadow.join("objects").is_dir()
}

#[cfg(windows)]
fn init_bare_repo_via_fs_longpath(fs_shadow: &Path) -> Result<(), String> {
    for sub in ["objects/info", "objects/pack", "refs/heads", "refs/tags"] {
        fs::create_dir_all(fs_shadow.join(sub))
            .map_err(|e| format!("Failed to create shadow git dir '{}': {}", sub, e))?;
    }
    fs::write(
        fs_shadow.join("HEAD"),
        format!("ref: {}\n", CHECKPOINT_BRANCH_REF),
    )
    .map_err(|e| format!("Failed to write shadow git HEAD: {}", e))?;
    let config = "\
[core]
\trepositoryformatversion = 0
\tfilemode = false
\tbare = true
\tautocrlf = false
\tsafecrlf = false
\tquotepath = false
\tfsmonitor = false
\tlongpaths = true
[gc]
\tauto = 0
[commit]
\tgpgsign = false
";
    fs::write(fs_shadow.join("config"), config)
        .map_err(|e| format!("Failed to write shadow git config: {}", e))?;
    Ok(())
}

/// 初始化或刷新独立影子 Bare Git 仓库（写入严格 exclude 与无干扰 config）
pub(super) fn ensure_shadow_repo(canon_cwd: &Path, shadow_dir: &Path) -> Result<(), String> {
    if !is_shadow_repo_initialized(shadow_dir) {
        let fs_shadow = win_fs_path(shadow_dir);
        fs::create_dir_all(&fs_shadow)
            .map_err(|e| format!("Failed to create shadow directory: {}", e))?;
        #[cfg(windows)]
        if shadow_dir.to_string_lossy().len() >= WIN_GIT_SHORTEN_THRESHOLD {
            init_bare_repo_via_fs_longpath(&fs_shadow)?;
            return write_shadow_exclude(canon_cwd, shadow_dir);
        }

        let git_shadow = to_git_safe_path(shadow_dir);
        let shadow_str = git_shadow.to_string_lossy().into_owned();
        let init_args = ["init", "--bare", shadow_str.as_str()];
        let cmd = prepare_shadow_git_command(canon_cwd, None, None, None, &init_args);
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
            #[cfg(windows)]
            ("core.longpaths", "true"),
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
pub(super) fn is_protected_rel_path(rel_slash: &str, shadow_rel: Option<&str>) -> bool {
    if rel_slash.is_empty() {
        return true;
    }
    let mut segs = rel_slash.split('/');
    let first = segs.next().unwrap_or("");
    if eq_segment_platform(first, ".pi") || eq_segment_platform(first, ".equaxis") {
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

pub(super) struct WorkspaceCandidates {
    pub(super) kept_paths: Vec<String>,
    pub(super) skipped_large_files: usize,
}

/// 扫描当前工作区可纳入快照的文件（过滤内置排除目录、嵌套 `.git` 仓库、越界 symlink 与超大单文件）
pub(super) fn collect_workspace_candidates(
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
pub(super) fn stage_candidates_to_temp_index(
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

pub(super) fn current_head_commit(canon_cwd: &Path, shadow_dir: &Path) -> Option<String> {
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

pub(super) fn count_diff_tree_files(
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
