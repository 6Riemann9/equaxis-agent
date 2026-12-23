use crate::checkpoint_engine::sha256_hex;
use crate::fs_conflict;
use crate::path_guard;
use ignore::{DirEntry, WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const DEFAULT_TREE_DEPTH: usize = 2;
const MAX_TREE_DEPTH: usize = 10;
const DEFAULT_SEARCH_LIMIT: usize = 50;
const MAX_SEARCH_LIMIT: usize = 500;
const MAX_SEARCH_SCANNED_FILES: usize = 200_000;
const MAX_SEARCH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_WORKER_LOCAL_MATCHES: usize = 2048;
const DEFAULT_READ_MAX_BYTES: usize = 512 * 1024;
const HARD_READ_MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsTreeParams {
    pub root: String,
    pub rel_path: Option<String>,
    pub depth: Option<usize>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNode {
    pub name: String,
    pub rel_path: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileTreeNode>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsSearchParams {
    pub root: String,
    pub query: String,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchMatch {
    pub rel_path: String,
    pub score: f64,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResult {
    pub root: String,
    pub query: String,
    pub matches: Vec<FileSearchMatch>,
    pub total_scanned: usize,
    pub elapsed_ms: f64,
    pub engine: &'static str,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsReadParams {
    pub root: String,
    pub rel_path: String,
    pub max_bytes: Option<usize>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    pub rel_path: String,
    pub content: String,
    pub bytes: u64,
    pub lines: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsWriteParams {
    pub root: String,
    pub rel_path: String,
    pub content: String,
    #[serde(default)]
    pub expected_hash: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileWriteResult {
    pub ok: bool,
    pub rel_path: String,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

fn should_skip_entry(entry: &DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    matches!(name.as_ref(), ".git" | "node_modules" | "target")
}

struct RawTreeEntry {
    name: String,
    rel_from_root: String,
    rel_from_target: PathBuf,
    is_dir: bool,
    size: Option<u64>,
}

fn assemble_tree_nodes(
    parent_key: &Path,
    current_depth: usize,
    max_depth: usize,
    buckets: &HashMap<PathBuf, Vec<RawTreeEntry>>,
) -> Vec<FileTreeNode> {
    let Some(items) = buckets.get(parent_key) else {
        return Vec::new();
    };

    let mut refs: Vec<&RawTreeEntry> = items.iter().collect();
    refs.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    refs.into_iter()
        .map(|item| {
            let children = if item.is_dir {
                if current_depth < max_depth {
                    Some(assemble_tree_nodes(
                        &item.rel_from_target,
                        current_depth + 1,
                        max_depth,
                        buckets,
                    ))
                } else {
                    None
                }
            } else {
                None
            };

            FileTreeNode {
                name: item.name.clone(),
                rel_path: item.rel_from_root.clone(),
                kind: if item.is_dir { "dir" } else { "file" },
                size: if item.is_dir { None } else { item.size },
                children,
            }
        })
        .collect()
}

/// Build a directory-first file tree respecting `.gitignore` and skipping `.git`/`node_modules`/`target`.
pub fn fs_tree(params: FsTreeParams) -> Result<Vec<FileTreeNode>, String> {
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    let rel_arg = params.rel_path.as_deref().unwrap_or("");
    let target_dir = path_guard::resolve_sandboxed_existing_path(&canon_root, rel_arg)?;
    if !target_dir.is_dir() {
        return Err(format!(
            "Target path is not a directory: {}",
            params.rel_path.as_deref().unwrap_or(".")
        ));
    }

    let max_depth = params
        .depth
        .unwrap_or(DEFAULT_TREE_DEPTH)
        .clamp(1, MAX_TREE_DEPTH);

    let walker = WalkBuilder::new(&target_dir)
        .max_depth(Some(max_depth))
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| !should_skip_entry(entry))
        .build();

    let mut buckets: HashMap<PathBuf, Vec<RawTreeEntry>> = HashMap::new();

    for entry_res in walker {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }

        let entry_path = entry.path();
        if entry.path_is_symlink() {
            // Skip any symlink that escapes the workspace root.
            match path_guard::canonical_path(entry_path) {
                Ok(canon) if path_guard::is_within_root(&canon_root, &canon) => {}
                _ => continue,
            }
        }

        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        let rel_from_target = match entry_path.strip_prefix(&target_dir) {
            Ok(p) => p.to_path_buf(),
            Err(_) => continue,
        };
        let parent_key = rel_from_target
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();

        let rel_from_root = match entry_path.strip_prefix(&canon_root) {
            Ok(p) => path_guard::normalize_rel_slashes(p),
            Err(_) => continue,
        };
        if rel_from_root.is_empty() {
            continue;
        }

        let name = entry.file_name().to_string_lossy().into_owned();
        let size = if is_dir {
            None
        } else {
            entry.metadata().ok().map(|m| m.len())
        };

        buckets.entry(parent_key).or_default().push(RawTreeEntry {
            name,
            rel_from_root,
            rel_from_target,
            is_dir,
            size,
        });
    }

    Ok(assemble_tree_nodes(Path::new(""), 1, max_depth, &buckets))
}

fn is_boundary_char(ch: char) -> bool {
    matches!(ch, '/' | '\\' | '_' | '-' | '.' | ' ')
}

fn score_subsequence(token_chars: &[char], target_chars: &[char]) -> Option<f64> {
    if token_chars.is_empty() {
        return Some(1.0);
    }
    if token_chars.len() > target_chars.len() {
        return None;
    }

    let mut ti = 0usize;
    let mut score = 0.0f64;
    let mut prev_matched_idx: Option<usize> = None;
    let mut streak = 0usize;

    for (idx, &ch) in target_chars.iter().enumerate() {
        if ti >= token_chars.len() {
            break;
        }
        let qch = token_chars[ti];
        if ch.eq_ignore_ascii_case(&qch) || ch.to_lowercase().eq(qch.to_lowercase()) {
            score += 10.0;
            if ch == qch {
                score += 1.5;
            }
            if idx == 0 {
                score += 12.0;
            } else {
                let prev = target_chars[idx - 1];
                if is_boundary_char(prev) {
                    score += 10.0;
                } else if prev.is_lowercase() && ch.is_uppercase() {
                    score += 8.0;
                }
            }

            if let Some(prev_idx) = prev_matched_idx {
                if idx == prev_idx + 1 {
                    streak += 1;
                    score += 6.0 + (streak.min(6) as f64) * 2.0;
                } else {
                    streak = 0;
                    let gap = (idx - prev_idx - 1) as f64;
                    score -= (gap * 0.35).min(5.0);
                }
            }
            prev_matched_idx = Some(idx);
            ti += 1;
        }
    }

    if ti == token_chars.len() {
        Some(score.max(1.0))
    } else {
        None
    }
}

/// Compute a fuzzy match score for `query` against a forward-slash relative path.
pub fn fuzzy_score(query: &str, rel_path: &str) -> Option<f64> {
    let tokens: Vec<&str> = query.split_whitespace().collect();
    if tokens.is_empty() {
        // Empty query returns files with baseline score preferring shallower/shorter paths.
        let depth_penalty = (rel_path.matches('/').count() as f64) * 2.0;
        let len_penalty = (rel_path.len() as f64) * 0.05;
        return Some((100.0 - depth_penalty - len_penalty).max(1.0));
    }

    let basename = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let path_lower = rel_path.to_lowercase();
    let base_lower = basename.to_lowercase();
    let path_chars: Vec<char> = rel_path.chars().collect();
    let base_chars: Vec<char> = basename.chars().collect();

    let mut total = 0.0f64;

    for token in tokens {
        let token_lower = token.to_lowercase();
        let token_chars: Vec<char> = token.chars().collect();

        let path_sub_score = score_subsequence(&token_chars, &path_chars)?;
        let mut best_token_score = path_sub_score;

        if let Some(base_sub_score) = score_subsequence(&token_chars, &base_chars) {
            best_token_score = best_token_score.max(base_sub_score * 1.35 + 20.0);
        }

        if base_lower == token_lower {
            best_token_score += 80.0;
        } else if base_lower.starts_with(&token_lower) {
            best_token_score += 50.0;
        } else if base_lower.contains(&token_lower) {
            best_token_score += 32.0;
        } else if path_lower.contains(&token_lower) {
            best_token_score += 18.0;
        }

        total += best_token_score;
    }

    let length_penalty = (rel_path.len() as f64) * 0.08;
    let depth_penalty = (rel_path.matches('/').count() as f64) * 1.2;
    Some((total - length_penalty - depth_penalty).max(0.1))
}

/// Parallel file search powered by `ignore::WalkBuilder` + fuzzy scoring.
pub fn fs_search(params: FsSearchParams) -> Result<FileSearchResult, String> {
    let start = Instant::now();
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);

    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);

    fs_search_parallel_collected(&canon_root, &params.query, limit, threads, start)
}

struct SearchWorkerCollector {
    root: Arc<PathBuf>,
    query: Arc<String>,
    scanned: usize,
    max_kept: usize,
    matches: Vec<FileSearchMatch>,
    sink: Arc<Mutex<(usize, Vec<FileSearchMatch>)>>,
}

impl SearchWorkerCollector {
    fn compact_if_needed(&mut self) {
        let threshold = self.max_kept.saturating_mul(2);
        if self.matches.len() > threshold {
            self.matches.sort_by(|a, b| {
                b.score
                    .total_cmp(&a.score)
                    .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
                    .then_with(|| a.rel_path.cmp(&b.rel_path))
            });
            self.matches.truncate(self.max_kept);
        }
    }
}

impl Drop for SearchWorkerCollector {
    fn drop(&mut self) {
        self.matches.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });
        self.matches.truncate(self.max_kept);
        if let Ok(mut guard) = self.sink.lock() {
            guard.0 += self.scanned;
            guard.1.append(&mut self.matches);
        }
    }
}

fn fs_search_parallel_collected(
    canon_root: &Path,
    query: &str,
    limit: usize,
    threads: usize,
    start: Instant,
) -> Result<FileSearchResult, String> {
    let sink = Arc::new(Mutex::new((0usize, Vec::<FileSearchMatch>::new())));
    let root_arc = Arc::new(canon_root.to_path_buf());
    let query_arc = Arc::new(query.to_string());
    let cancelled = Arc::new(AtomicBool::new(false));
    let global_scanned = Arc::new(AtomicUsize::new(0));
    let max_kept = MAX_WORKER_LOCAL_MATCHES.max(limit.saturating_mul(4));

    let walker = WalkBuilder::new(canon_root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .threads(threads)
        .filter_entry(|entry| !should_skip_entry(entry))
        .build_parallel();

    walker.run(|| {
        let mut collector = SearchWorkerCollector {
            root: Arc::clone(&root_arc),
            query: Arc::clone(&query_arc),
            scanned: 0,
            max_kept,
            matches: Vec::new(),
            sink: Arc::clone(&sink),
        };
        let cancelled_ref = Arc::clone(&cancelled);
        let global_scanned_ref = Arc::clone(&global_scanned);

        Box::new(move |entry_res| {
            if cancelled_ref.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => return WalkState::Continue,
            };

            let is_file = entry.file_type().map(|ft| ft.is_file()).unwrap_or(false);
            if !is_file {
                return WalkState::Continue;
            }

            collector.scanned += 1;
            if collector.scanned & 0xFF == 0 {
                let total_now = global_scanned_ref.fetch_add(256, Ordering::Relaxed) + 256;
                if total_now >= MAX_SEARCH_SCANNED_FILES || start.elapsed() >= MAX_SEARCH_TIMEOUT {
                    cancelled_ref.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
            }

            let rel_os = match entry.path().strip_prefix(collector.root.as_path()) {
                Ok(p) => p,
                Err(_) => return WalkState::Continue,
            };
            let rel_path = path_guard::normalize_rel_slashes(rel_os);
            if rel_path.is_empty() {
                return WalkState::Continue;
            }

            if let Some(score) = fuzzy_score(&collector.query, &rel_path) {
                collector.matches.push(FileSearchMatch { rel_path, score });
                collector.compact_if_needed();
            }

            WalkState::Continue
        })
    });

    let (total_scanned, mut all_matches) = {
        let mut guard = sink
            .lock()
            .map_err(|_| "Failed to collect parallel search results".to_string())?;
        (guard.0, std::mem::take(&mut guard.1))
    };

    all_matches.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    all_matches.truncate(limit);

    let elapsed_ms = (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    Ok(FileSearchResult {
        root: path_guard::strip_windows_verbatim(canon_root)
            .to_string_lossy()
            .into_owned(),
        query: query.to_string(),
        matches: all_matches,
        total_scanned,
        elapsed_ms,
        engine: "rust",
    })
}

fn has_excessive_control_bytes(sample: &[u8]) -> bool {
    if sample.is_empty() {
        return false;
    }
    let ctrl_count = sample
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0C | 0x1B))
        .count();
    ctrl_count * 10 > sample.len()
}

/// Safely read a UTF-8 text file inside the workspace with max-bytes truncation and binary detection.
pub fn fs_read(params: FsReadParams) -> Result<FileReadResult, String> {
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    let _ = path_guard::validate_non_empty_rel_path(&params.rel_path)?;
    let canon_file = path_guard::resolve_sandboxed_existing_path(&canon_root, &params.rel_path)?;

    let meta = fs::metadata(&canon_file)
        .map_err(|e| format!("Failed to stat file '{}': {}", params.rel_path, e))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: '{}'", params.rel_path));
    }

    let total_bytes = meta.len();
    let max_bytes = params
        .max_bytes
        .unwrap_or(DEFAULT_READ_MAX_BYTES)
        .clamp(1, HARD_READ_MAX_BYTES);

    let file = File::open(&canon_file)
        .map_err(|e| format!("Failed to open file '{}': {}", params.rel_path, e))?;
    let mut buf = Vec::with_capacity(max_bytes.min(total_bytes as usize));
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file '{}': {}", params.rel_path, e))?;

    let truncated = buf.len() > max_bytes || total_bytes > max_bytes as u64;
    if buf.len() > max_bytes {
        buf.truncate(max_bytes);
    }

    let rel_path = canon_file
        .strip_prefix(&canon_root)
        .map(path_guard::normalize_rel_slashes)
        .unwrap_or_else(|_| params.rel_path.replace('\\', "/"));

    let probe_len = buf.len().min(8192);
    if buf[..probe_len].contains(&0) {
        return Ok(FileReadResult {
            rel_path,
            content: String::new(),
            bytes: total_bytes,
            lines: 0,
            truncated,
            binary: Some(true),
            content_hash: None,
        });
    }

    let valid_text = match std::str::from_utf8(&buf) {
        Ok(s) => s.to_string(),
        Err(err) => {
            // If truncation split a multi-byte UTF-8 character at the end of the buffer,
            // keep the valid prefix rather than falsely flagging as binary.
            if truncated && err.error_len().is_none() && err.valid_up_to() > 0 {
                String::from_utf8_lossy(&buf[..err.valid_up_to()]).into_owned()
            } else {
                return Ok(FileReadResult {
                    rel_path,
                    content: String::new(),
                    bytes: total_bytes,
                    lines: 0,
                    truncated,
                    binary: Some(true),
                    content_hash: None,
                });
            }
        }
    };

    if has_excessive_control_bytes(&valid_text.as_bytes()[..valid_text.len().min(4096)]) {
        return Ok(FileReadResult {
            rel_path,
            content: String::new(),
            bytes: total_bytes,
            lines: 0,
            truncated,
            binary: Some(true),
            content_hash: None,
        });
    }

    let lines = if valid_text.is_empty() {
        0
    } else {
        valid_text.lines().count()
    };
    let content_hash = if truncated {
        None
    } else {
        Some(sha256_hex(&buf))
    };

    Ok(FileReadResult {
        rel_path,
        content: valid_text,
        bytes: total_bytes,
        lines,
        truncated,
        binary: Some(false),
        content_hash,
    })
}

const FS_WRITE_LOCK_STRIPES: usize = 64;
static FS_WRITE_STRIPES: OnceLock<Vec<Mutex<()>>> = OnceLock::new();

fn fs_write_stripe_index(path: &Path) -> usize {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    let key = raw.replace('/', "\\").to_ascii_lowercase();
    #[cfg(not(windows))]
    let key = raw.into_owned();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    (hash as usize) % FS_WRITE_LOCK_STRIPES
}

fn fs_write_stripe_mutex(idx: usize) -> &'static Mutex<()> {
    let stripes = FS_WRITE_STRIPES
        .get_or_init(|| (0..FS_WRITE_LOCK_STRIPES).map(|_| Mutex::new(())).collect());
    &stripes[idx]
}

fn resolve_write_dest(
    canon_root: &Path,
    target_path: &Path,
    rel_path: &str,
) -> Result<(PathBuf, bool), String> {
    if fs::symlink_metadata(target_path).is_ok() {
        let canon_target = path_guard::canonical_path(target_path).map_err(|_| {
            format!(
                "Sandbox violation: '{}' is a broken or unreadable symlink",
                rel_path
            )
        })?;
        if !path_guard::is_within_root(canon_root, &canon_target) {
            return Err(format!(
                "Sandbox violation: '{}' resolves outside workspace root",
                rel_path
            ));
        }
        if canon_target.is_dir() {
            return Err(format!("Path is a directory, not a file: '{}'", rel_path));
        }
        Ok((canon_target, true))
    } else {
        Ok((target_path.to_path_buf(), false))
    }
}

struct TempWriteGuard {
    path: PathBuf,
    active: bool,
}

impl TempWriteGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, active: true }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for TempWriteGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn rename_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        const MAX_ATTEMPTS: usize = 6;
        for attempt in 0..MAX_ATTEMPTS {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let retryable = err.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(err.raw_os_error(), Some(5 | 16 | 32 | 33));
                    if !retryable || attempt + 1 >= MAX_ATTEMPTS {
                        return Err(err);
                    }
                    std::thread::sleep(Duration::from_millis(15 * (attempt as u64 + 1)));
                }
            }
        }
        Err(std::io::Error::other("rename retry exhausted"))
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst)
    }
}

fn write_file_atomic_sibling(write_dest: &Path, content_bytes: &[u8]) -> std::io::Result<()> {
    let parent = write_dest.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Target file has no parent directory",
        )
    })?;

    #[cfg(unix)]
    let existing_mode = {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(write_dest)
            .ok()
            .map(|m| m.permissions().mode())
    };

    let mut created: Option<(PathBuf, File)> = None;
    for attempt in 0..8 {
        let tmp_name = format!(".equaxis-write-{}.tmp", uuid::Uuid::new_v4());
        let candidate = parent.join(tmp_name);
        match OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&candidate)
        {
            Ok(file) => {
                created = Some((candidate, file));
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && attempt < 7 => continue,
            Err(err) => return Err(err),
        }
    }

    let (tmp_path, mut file) = created.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "Failed to allocate unique sibling temp file",
        )
    })?;
    let mut guard = TempWriteGuard::new(tmp_path.clone());

    file.write_all(content_bytes)?;
    file.flush()?;

    #[cfg(unix)]
    if let Some(mode) = existing_mode {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(mode))?;
    }

    // Close temp file handle before rename (required on Windows).
    drop(file);

    rename_with_retry(&tmp_path, write_dest)?;
    guard.disarm();
    Ok(())
}

/// Safely write UTF-8 text to a file inside the workspace, creating missing parent directories
/// while verifying every directory level and the final canonical path remain inside `root`.
pub fn fs_write(params: FsWriteParams) -> Result<FileWriteResult, String> {
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    let trimmed_rel = params.rel_path.trim();
    if trimmed_rel.ends_with('/') || trimmed_rel.ends_with('\\') {
        return Err(format!(
            "Target path '{}' refers to a directory, expected a file path",
            params.rel_path
        ));
    }

    let expected_hash =
        fs_conflict::parse_expected_hash(params.expected_hash.as_deref(), &params.rel_path)?;

    let clean_rel = path_guard::validate_non_empty_rel_path(&params.rel_path)?;

    // 在调用 resolve_sandboxed / ensure_target_exists 前先锁住词法路径对应条带，
    // 防止 Windows NTFS MoveFileExW 原子覆盖瞬间并发 canonicalize 误报断链或越界。
    let lexical_target = canon_root.join(&clean_rel);
    let lexical_stripe = fs_write_stripe_index(&lexical_target);
    let mut primary_guard = Some(
        fs_write_stripe_mutex(lexical_stripe)
            .lock()
            .unwrap_or_else(|e| e.into_inner()),
    );
    let mut secondary_guard: Option<std::sync::MutexGuard<'static, ()>> = None;
    let mut held_stripes = (lexical_stripe, None::<usize>);

    let prechecked = path_guard::resolve_sandboxed(&canon_root, &params.rel_path)?;

    // 若调用方要求乐观锁校验，必须在创建缺失父目录前先确认目标仍存在，避免误建空目录
    fs_conflict::ensure_target_exists(&prechecked, &params.rel_path, expected_hash.as_deref())?;

    let file_name = clean_rel
        .file_name()
        .ok_or_else(|| format!("Invalid target file path '{}'", params.rel_path))?;

    // Validate and create parent directories level by level to prevent symlink escape.
    let mut current_dir = canon_root.clone();
    if let Some(parent_rel) = clean_rel.parent() {
        for comp in parent_rel.components() {
            let seg = match comp {
                Component::Normal(s) => s,
                _ => {
                    return Err(format!(
                        "Invalid relative path component in '{}'",
                        params.rel_path
                    ));
                }
            };
            current_dir.push(seg);

            if fs::symlink_metadata(&current_dir).is_ok() {
                let canon_dir = path_guard::canonical_path(&current_dir).map_err(|_| {
                    format!(
                        "Sandbox violation: parent directory '{}' is a broken symlink or inaccessible",
                        current_dir.display()
                    )
                })?;
                if !path_guard::is_within_root(&canon_root, &canon_dir) {
                    return Err(format!(
                        "Sandbox violation: parent directory of '{}' resolves outside workspace root",
                        params.rel_path
                    ));
                }
                if !canon_dir.is_dir() {
                    return Err(format!(
                        "Parent path '{}' exists and is not a directory",
                        current_dir.display()
                    ));
                }
                current_dir = canon_dir;
            } else {
                match fs::create_dir(&current_dir) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(err) => {
                        return Err(format!(
                            "Failed to create parent directory '{}': {}",
                            current_dir.display(),
                            err
                        ));
                    }
                }
                let canon_dir = path_guard::canonical_path(&current_dir)?;
                if !path_guard::is_within_root(&canon_root, &canon_dir) || !canon_dir.is_dir() {
                    return Err(format!(
                        "Sandbox violation: created parent directory '{}' escaped workspace root",
                        current_dir.display()
                    ));
                }
                current_dir = canon_dir;
            }
        }
    }

    let target_path = current_dir.join(file_name);
    let mut attempt = 0usize;
    let (write_dest, existed) = loop {
        let (dest, exists) = resolve_write_dest(&canon_root, &target_path, &params.rel_path)?;
        let dest_stripe = fs_write_stripe_index(&dest);
        if dest_stripe == held_stripes.0 || held_stripes.1 == Some(dest_stripe) {
            break (dest, exists);
        }
        attempt += 1;
        if attempt > 3 {
            return Err(format!(
                "Sandbox violation: '{}' target changed concurrently during write",
                params.rel_path
            ));
        }
        // 工作区内符号链接别名指向不同条带：先释放再按升序条带下标加双锁避免死锁
        drop(secondary_guard.take());
        drop(primary_guard.take());
        let (first, second) = if lexical_stripe < dest_stripe {
            (lexical_stripe, dest_stripe)
        } else {
            (dest_stripe, lexical_stripe)
        };
        primary_guard = Some(
            fs_write_stripe_mutex(first)
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        );
        secondary_guard = Some(
            fs_write_stripe_mutex(second)
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        );
        held_stripes = (first, Some(second));
    };
    let _locks = (primary_guard, secondary_guard);

    fs_conflict::verify_expected_hash(
        &write_dest,
        existed,
        &params.rel_path,
        expected_hash.as_deref(),
    )?;

    let content_bytes = params.content.as_bytes();
    write_file_atomic_sibling(&write_dest, content_bytes)
        .map_err(|e| format!("Failed to write file '{}': {}", params.rel_path, e))?;

    let canon_final = path_guard::canonical_path(&write_dest)?;
    if !path_guard::is_within_root(&canon_root, &canon_final) {
        return Err(format!(
            "Sandbox violation: written file '{}' resolved outside workspace root",
            params.rel_path
        ));
    }

    let rel_path = canon_final
        .strip_prefix(&canon_root)
        .map(path_guard::normalize_rel_slashes)
        .unwrap_or_else(|_| path_guard::normalize_rel_slashes(&clean_rel));

    Ok(FileWriteResult {
        ok: true,
        rel_path,
        bytes: content_bytes.len() as u64,
        content_hash: Some(sha256_hex(content_bytes)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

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

    #[test]
    fn fs_tree_sorts_dirs_first_and_respects_gitignore_and_skips() {
        let guard = TempDirGuard::new("equaxis-fs-tree");
        let root = &guard.path;

        fs::write(root.join(".gitignore"), "ignored.log\ndist/\n").unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
        fs::write(root.join("node_modules").join("pkg").join("a.js"), "").unwrap();
        fs::create_dir_all(root.join("target").join("debug")).unwrap();
        fs::write(root.join("target").join("debug").join("bin"), "").unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("dist").join("bundle.js"), "").unwrap();
        fs::write(root.join("ignored.log"), "secret").unwrap();

        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
        fs::write(root.join("alpha.txt"), "hi").unwrap();

        let tree = fs_tree(FsTreeParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: None,
            depth: Some(2),
        })
        .expect("fs_tree ok");

        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, vec!["src", ".gitignore", "alpha.txt"]);
        assert_eq!(tree[0].kind, "dir");
        let src_children = tree[0].children.as_ref().expect("src expanded");
        assert_eq!(src_children.len(), 1);
        assert_eq!(src_children[0].rel_path, "src/main.rs");
    }

    #[test]
    fn fs_search_ranks_exact_basename_above_scattered_path_matches() {
        let guard = TempDirGuard::new("equaxis-fs-search");
        let root = &guard.path;

        fs::create_dir_all(root.join("src").join("a_p_p")).unwrap();
        fs::create_dir_all(root.join("desktop").join("src").join("shared")).unwrap();
        fs::create_dir_all(root.join("node_modules").join("app")).unwrap();

        fs::write(root.join("src").join("a_p_p").join("helper.ts"), "").unwrap();
        fs::write(
            root.join("desktop")
                .join("src")
                .join("shared")
                .join("protocol.ts"),
            "",
        )
        .unwrap();
        fs::write(root.join("desktop").join("src").join("app.tsx"), "").unwrap();
        fs::write(root.join("node_modules").join("app").join("index.js"), "").unwrap();

        let res = fs_search(FsSearchParams {
            root: root.to_string_lossy().into_owned(),
            query: "app".to_string(),
            limit: Some(10),
        })
        .expect("fs_search ok");

        assert_eq!(res.engine, "rust");
        assert_eq!(res.total_scanned, 3);
        assert!(!res.matches.is_empty());
        assert_eq!(res.matches[0].rel_path, "desktop/src/app.tsx");

        let proto = fs_search(FsSearchParams {
            root: root.to_string_lossy().into_owned(),
            query: "proto ts".to_string(),
            limit: Some(10),
        })
        .expect("multi-token search ok");
        assert_eq!(proto.matches.len(), 1);
        assert_eq!(proto.matches[0].rel_path, "desktop/src/shared/protocol.ts");
    }

    #[test]
    fn fs_read_handles_truncation_utf8_boundary_and_binary_detection() {
        let guard = TempDirGuard::new("equaxis-fs-read");
        let root = &guard.path;

        // Multi-byte UTF-8 text truncated cleanly
        fs::write(root.join("utf8.txt"), "你好世界\n第二行").unwrap();
        let truncated = fs_read(FsReadParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "utf8.txt".to_string(),
            max_bytes: Some(7), // splits inside 3rd Chinese char
        })
        .expect("utf8 read ok");
        assert!(truncated.truncated);
        assert_eq!(truncated.binary, Some(false));
        assert_eq!(truncated.content, "你好");

        // Binary NUL detection
        fs::write(root.join("img.bin"), b"\x89PNG\r\n\x1a\n\x00\x00\x00").unwrap();
        let bin = fs_read(FsReadParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "img.bin".to_string(),
            max_bytes: None,
        })
        .expect("binary read ok");
        assert_eq!(bin.binary, Some(true));
        assert_eq!(bin.content, "");
        assert_eq!(bin.bytes, 11);

        // Traversal blocked
        assert!(fs_read(FsReadParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "../secret.txt".to_string(),
            max_bytes: None,
        })
        .is_err());
    }

    #[test]
    fn fs_write_writes_utf8_creates_subdirs_and_rejects_escape() {
        let guard = TempDirGuard::new("equaxis-fs-write");
        let outside_guard = TempDirGuard::new("equaxis-fs-write-outside");
        let root = &guard.path;

        // 1. Normal write at workspace root + UTF-8 byte length check
        let res1 = fs_write(FsWriteParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "hello.txt".to_string(),
            content: "你好世界".to_string(),
            expected_hash: None,
        })
        .expect("normal write ok");
        assert!(res1.ok);
        assert_eq!(res1.rel_path, "hello.txt");
        assert_eq!(res1.bytes, 12);
        assert_eq!(
            fs::read_to_string(root.join("hello.txt")).unwrap(),
            "你好世界"
        );

        // Overwrite existing file cleanly
        let res_overwrite = fs_write(FsWriteParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "hello.txt".to_string(),
            content: "updated".to_string(),
            expected_hash: None,
        })
        .expect("overwrite ok");
        assert_eq!(res_overwrite.bytes, 7);
        assert_eq!(
            fs::read_to_string(root.join("hello.txt")).unwrap(),
            "updated"
        );

        // 2. Write creating missing nested subdirectories
        let res2 = fs_write(FsWriteParams {
            root: root.to_string_lossy().into_owned(),
            rel_path: "nested/deep/dir/note.md".to_string(),
            content: "# Title\nBody\n".to_string(),
            expected_hash: None,
        })
        .expect("nested subdir write ok");
        assert!(res2.ok);
        assert_eq!(res2.rel_path, "nested/deep/dir/note.md");
        assert_eq!(res2.bytes, 13);
        assert_eq!(
            fs::read_to_string(root.join("nested").join("deep").join("dir").join("note.md"))
                .unwrap(),
            "# Title\nBody\n"
        );

        // 3. Reject parent traversal and invalid paths
        for bad_rel in [
            "../outside.txt",
            "nested/../../outside.txt",
            "/etc/passwd",
            "",
            ".",
            "nested/",
            "nested",
        ] {
            assert!(
                fs_write(FsWriteParams {
                    root: root.to_string_lossy().into_owned(),
                    rel_path: bad_rel.to_string(),
                    content: "blocked".to_string(),
                    expected_hash: None,
                })
                .is_err(),
                "expected '{}' to be rejected",
                bad_rel
            );
        }

        assert!(!outside_guard.path.join("outside.txt").exists());

        // 4. Reject symlink directory escape when OS permits symlink creation
        let outside_dir = outside_guard.path.join("escaped");
        fs::create_dir_all(&outside_dir).unwrap();
        let link_dir = root.join("link_out");

        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside_dir, &link_dir).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside_dir, &link_dir).is_ok();

        if linked {
            let escaped_res = fs_write(FsWriteParams {
                root: root.to_string_lossy().into_owned(),
                rel_path: "link_out/sub/pwn.txt".to_string(),
                content: "escape".to_string(),
                expected_hash: None,
            });
            assert!(escaped_res.is_err(), "symlink directory escape must fail");
            assert!(!outside_dir.join("sub").join("pwn.txt").exists());
        }
    }

    #[test]
    fn fs_write_enforces_expected_hash_optimistic_concurrency() {
        let guard = TempDirGuard::new("equaxis-fs-cas");
        let root = &guard.path;
        let root_str = root.to_string_lossy().into_owned();

        // CRLF 原始字节写入与读取：未截断文本应返回 content_hash，截断与二进制文件必须省略
        fs::write(root.join("doc.txt"), b"line1\r\nline2\r\n").unwrap();
        fs::write(root.join("bin.dat"), b"\x00\x01\x02").unwrap();

        let full_read = fs_read(FsReadParams {
            root: root_str.clone(),
            rel_path: "doc.txt".to_string(),
            max_bytes: None,
        })
        .expect("full read ok");
        assert!(!full_read.truncated);
        let initial_hash = full_read
            .content_hash
            .clone()
            .expect("full text read must include content_hash");
        assert_eq!(initial_hash, sha256_hex(b"line1\r\nline2\r\n"));

        let trunc_read = fs_read(FsReadParams {
            root: root_str.clone(),
            rel_path: "doc.txt".to_string(),
            max_bytes: Some(5),
        })
        .expect("truncated read ok");
        assert!(trunc_read.truncated);
        assert_eq!(trunc_read.content_hash, None);

        let bin_read = fs_read(FsReadParams {
            root: root_str.clone(),
            rel_path: "bin.dat".to_string(),
            max_bytes: None,
        })
        .expect("binary read ok");
        assert_eq!(bin_read.binary, Some(true));
        assert_eq!(bin_read.content_hash, None);

        // 非法 expectedHash 拒绝且不改写磁盘
        for bad_hash in ["", "   ", "abc123", &"z".repeat(64)] {
            let err = fs_write(FsWriteParams {
                root: root_str.clone(),
                rel_path: "doc.txt".to_string(),
                content: "corrupted".to_string(),
                expected_hash: Some(bad_hash.to_string()),
            })
            .expect_err("malformed expectedHash must fail");
            assert!(err.contains("Invalid expectedHash"), "got: {}", err);
        }
        assert_eq!(
            fs::read(root.join("doc.txt")).unwrap(),
            b"line1\r\nline2\r\n"
        );

        // 匹配（含大写 hex 与 CRLF -> LF）写入成功并返回新 hash
        let write_ok = fs_write(FsWriteParams {
            root: root_str.clone(),
            rel_path: "doc.txt".to_string(),
            content: "line1\nedited\n".to_string(),
            expected_hash: Some(initial_hash.to_ascii_uppercase()),
        })
        .expect("matching expectedHash must succeed");
        let updated_hash = write_ok
            .content_hash
            .expect("write result must include content_hash");
        assert_eq!(updated_hash, sha256_hex(b"line1\nedited\n"));
        assert_ne!(updated_hash, initial_hash);

        // 模拟外部修改：再用旧 hash 写入必须返回 FS_CONFLICT 且保留外部改动
        fs::write(root.join("doc.txt"), b"agent change\n").unwrap();
        let conflict_err = fs_write(FsWriteParams {
            root: root_str.clone(),
            rel_path: "doc.txt".to_string(),
            content: "stale human edit\n".to_string(),
            expected_hash: Some(updated_hash.clone()),
        })
        .expect_err("stale expectedHash must fail with FS_CONFLICT");
        assert!(
            conflict_err.contains("FS_CONFLICT"),
            "got: {}",
            conflict_err
        );
        assert_eq!(
            fs::read_to_string(root.join("doc.txt")).unwrap(),
            "agent change\n"
        );

        // 目标文件被删除或位于不存在的子目录时，带 expectedHash 必须报 FS_CONFLICT 且不创建空目录
        let missing_err = fs_write(FsWriteParams {
            root: root_str.clone(),
            rel_path: "ghost_dir/removed.txt".to_string(),
            content: "should not exist".to_string(),
            expected_hash: Some(updated_hash),
        })
        .expect_err("missing file with expectedHash must fail with FS_CONFLICT");
        assert!(missing_err.contains("FS_CONFLICT"), "got: {}", missing_err);
        assert!(!root.join("ghost_dir").exists());
    }

    #[test]
    fn fs_write_concurrent_cas_allows_single_winner_and_preserves_mode() {
        let guard = TempDirGuard::new("equaxis-fs-cas-race");
        let root = &guard.path;
        let root_str = root.to_string_lossy().into_owned();
        let target = root.join("shared.sh");
        let seed = b"#!/bin/sh\necho seed\n";
        fs::write(&target, seed).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let initial_hash = sha256_hex(seed);
        let workers = 8;
        let barrier = Arc::new(std::sync::Barrier::new(workers));
        let mut handles = Vec::new();
        for idx in 0..workers {
            let b = Arc::clone(&barrier);
            let r = root_str.clone();
            let h = initial_hash.clone();
            handles.push(std::thread::spawn(move || {
                let content = format!("#!/bin/sh\necho winner-{}\n", idx);
                b.wait();
                (
                    content.clone(),
                    fs_write(FsWriteParams {
                        root: r,
                        rel_path: "shared.sh".to_string(),
                        content,
                        expected_hash: Some(h),
                    }),
                )
            }));
        }

        let mut winners = Vec::new();
        let mut conflicts = 0usize;
        for handle in handles {
            let (content, res) = handle.join().unwrap();
            match res {
                Ok(ok) => {
                    assert!(ok.ok);
                    winners.push(content);
                }
                Err(err) => {
                    assert!(err.contains("FS_CONFLICT"), "unexpected error: {}", err);
                    conflicts += 1;
                }
            }
        }
        assert_eq!(winners.len(), 1, "expected exactly 1 CAS winner");
        assert_eq!(conflicts, workers - 1);
        assert_eq!(fs::read_to_string(&target).unwrap(), winners[0]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755, "atomic rename must preserve Unix file mode");
        }

        let leftovers: Vec<_> = fs::read_dir(root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".equaxis-write-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files leaked: {:?}", leftovers);
    }

    #[cfg(unix)]
    #[test]
    fn fs_write_concurrent_cas_via_symlink_alias_serializes_cleanly() {
        let guard = TempDirGuard::new("equaxis-fs-cas-symlink");
        let root = &guard.path;
        let root_str = root.to_string_lossy().into_owned();
        let real = root.join("real.txt");
        let alias = root.join("alias.txt");
        let seed = b"initial-value\n";
        fs::write(&real, seed).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();

        let initial_hash = sha256_hex(seed);
        let workers = 8;
        let barrier = Arc::new(std::sync::Barrier::new(workers));
        let mut handles = Vec::new();
        for idx in 0..workers {
            let b = Arc::clone(&barrier);
            let r = root_str.clone();
            let h = initial_hash.clone();
            let rel = if idx % 2 == 0 {
                "real.txt"
            } else {
                "alias.txt"
            };
            handles.push(std::thread::spawn(move || {
                let content = format!("winner-{}\n", idx);
                b.wait();
                (
                    content.clone(),
                    fs_write(FsWriteParams {
                        root: r,
                        rel_path: rel.to_string(),
                        content,
                        expected_hash: Some(h),
                    }),
                )
            }));
        }

        let mut winners = Vec::new();
        let mut conflicts = 0usize;
        for handle in handles {
            let (content, res) = handle.join().unwrap();
            match res {
                Ok(ok) => {
                    assert!(ok.ok);
                    winners.push(content);
                }
                Err(err) => {
                    assert!(err.contains("FS_CONFLICT"), "unexpected error: {}", err);
                    conflicts += 1;
                }
            }
        }
        assert_eq!(winners.len(), 1, "expected exactly 1 CAS winner");
        assert_eq!(conflicts, workers - 1);
        assert_eq!(fs::read_to_string(&real).unwrap(), winners[0]);

        let leftovers: Vec<_> = fs::read_dir(root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".equaxis-write-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files leaked: {:?}", leftovers);
    }
}
