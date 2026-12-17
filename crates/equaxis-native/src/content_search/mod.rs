mod matcher;

pub use matcher::{rpc_cancel, CancelGuard, CancelRegistry};

use crate::path_guard;
use ignore::{WalkBuilder, WalkState};
use matcher::{
    build_overrides, matches_excluded_path, normalize_glob_pattern, should_skip_walk_entry,
    PatternMatcher,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_GREP_LIMIT: usize = 100;
const MAX_GREP_LIMIT: usize = 2_000;
const DEFAULT_MAX_BYTES: usize = 50 * 1024;
const HARD_MAX_BYTES: usize = 1024 * 1024;
const DEFAULT_MAX_LINE_CHARS: usize = 500;
const MAX_LINE_CHARS_CAP: usize = 4_000;
const MAX_CONTEXT_LINES: usize = 20;
const MAX_BATCH_QUERIES: usize = 32;
const MAX_SEARCH_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SCANNED_FILES: usize = 200_000;
const MAX_SEARCH_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_RAW_MATCHES_PER_QUERY: usize = 20_000;

#[derive(Debug, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchQueryOptions {
    pub path: Option<String>,
    pub glob: Option<String>,
    pub ignore_case: Option<bool>,
    pub literal: Option<bool>,
    pub context: Option<usize>,
    pub limit: Option<usize>,
    pub max_bytes: Option<usize>,
    pub max_line_chars: Option<usize>,
    pub exclude_paths: Option<Vec<String>>,
    pub respect_gitignore: Option<bool>,
    pub hidden: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsGrepParams {
    pub root: String,
    pub pattern: String,
    #[serde(flatten)]
    pub opts: SearchQueryOptions,
    pub cancel_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsGrepBatchQuery {
    pub id: String,
    pub pattern: String,
    #[serde(flatten)]
    pub opts: SearchQueryOptions,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsGrepBatchParams {
    pub root: String,
    pub queries: Vec<FsGrepBatchQuery>,
    #[allow(dead_code)]
    pub cancel_id: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileGrepMatch {
    pub file: String,
    pub line: usize,
    pub text: String,
    pub is_match: bool,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileGrepResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub matches: Vec<FileGrepMatch>,
    pub match_count: usize,
    pub files_matched: usize,
    pub files_scanned: usize,
    pub truncated: bool,
    pub match_limit_reached: bool,
    pub lines_truncated: bool,
    pub cancelled: bool,
    pub elapsed_ms: f64,
    pub engine: &'static str,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchGrepItemResult {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub matches: Vec<FileGrepMatch>,
    pub match_count: usize,
    pub files_matched: usize,
    pub files_scanned: usize,
    pub truncated: bool,
    pub match_limit_reached: bool,
    pub lines_truncated: bool,
    pub cancelled: bool,
    pub elapsed_ms: f64,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchGrepResult {
    pub results: Vec<BatchGrepItemResult>,
    pub files_scanned: usize,
    pub truncated: bool,
    pub cancelled: bool,
    pub elapsed_ms: f64,
    pub engine: &'static str,
}

fn failed_batch_item(
    id: String,
    error: String,
    cancelled: bool,
    files_scanned: usize,
) -> BatchGrepItemResult {
    BatchGrepItemResult {
        id,
        ok: false,
        error: Some(error),
        matches: Vec::new(),
        match_count: 0,
        files_matched: 0,
        files_scanned,
        truncated: false,
        match_limit_reached: false,
        lines_truncated: false,
        cancelled,
        elapsed_ms: 0.0,
    }
}

struct PreparedQuery {
    output_index: usize,
    id: String,
    matcher: PatternMatcher,
    context: usize,
    limit: usize,
    max_bytes: usize,
    max_line_chars: usize,
    target_path: PathBuf,
    is_dir: bool,
    glob: Option<String>,
    respect_gitignore: bool,
    hidden: bool,
    exclude_paths: Vec<String>,
}

#[derive(Hash, PartialEq, Eq)]
struct ScanGroupKey {
    target_path: PathBuf,
    is_dir: bool,
    glob: Option<String>,
    respect_gitignore: bool,
    hidden: bool,
    exclude_paths: Vec<String>,
}

struct RawLineHit {
    line_num: usize,
    text: String,
    is_match: bool,
    truncated_line: bool,
}

#[derive(Default)]
struct PerQueryFileCollector {
    files: Vec<(String, Vec<RawLineHit>)>,
    raw_match_count: usize,
}

fn build_line_hit(
    raw_lines: &[&[u8]],
    idx: usize,
    is_match: bool,
    max_line_chars: usize,
) -> RawLineHit {
    let clean = raw_lines[idx].strip_suffix(b"\r").unwrap_or(raw_lines[idx]);
    let decoded = String::from_utf8_lossy(clean);
    let total_chars = decoded.chars().count();
    let (text, truncated_line) = if total_chars <= max_line_chars {
        (decoded.into_owned(), false)
    } else {
        let head: String = decoded.chars().take(max_line_chars).collect();
        (format!("{}... [truncated]", head), true)
    };
    RawLineHit {
        line_num: idx + 1,
        text,
        is_match,
        truncated_line,
    }
}

fn collect_file_hits_for_query(
    file_bytes: &[u8],
    query: &PreparedQuery,
    cap_remaining: usize,
) -> Option<Vec<RawLineHit>> {
    if cap_remaining == 0 || !query.matcher.prefilter_file(file_bytes) {
        return None;
    }
    let raw_lines: Vec<&[u8]> = file_bytes.split(|&b| b == b'\n').collect();
    let line_count = if file_bytes.is_empty() {
        0
    } else if file_bytes.ends_with(b"\n") && raw_lines.len() > 1 {
        raw_lines.len() - 1
    } else {
        raw_lines.len()
    };
    if line_count == 0 {
        return None;
    }

    // Single file can contribute at most `limit` matches, up to `context` matches inside trailing
    // context, plus 1 overflow match to prove `match_limit_reached`.
    let per_file_cap = query
        .limit
        .saturating_add(query.context)
        .saturating_add(1)
        .min(cap_remaining);
    let mut matched_indices: Vec<usize> = Vec::new();
    for (idx, raw_line) in raw_lines[..line_count].iter().enumerate() {
        let clean = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if query.matcher.matches_line(clean) {
            matched_indices.push(idx);
            if matched_indices.len() >= per_file_cap {
                break;
            }
        }
    }
    if matched_indices.is_empty() {
        return None;
    }

    if query.context == 0 {
        return Some(
            matched_indices
                .into_iter()
                .map(|i| build_line_hit(&raw_lines, i, true, query.max_line_chars))
                .collect(),
        );
    }

    let mut row_kinds: BTreeMap<usize, bool> = BTreeMap::new();
    for &idx in &matched_indices {
        let start = idx.saturating_sub(query.context);
        let end = (idx + query.context).min(line_count - 1);
        for k in start..=end {
            let entry = row_kinds.entry(k).or_insert(false);
            if k == idx {
                *entry = true;
            }
        }
    }
    Some(
        row_kinds
            .into_iter()
            .map(|(i, is_match)| build_line_hit(&raw_lines, i, is_match, query.max_line_chars))
            .collect(),
    )
}

fn finalize_query_results(
    query: &PreparedQuery,
    collectors: Vec<PerQueryFileCollector>,
    files_scanned: usize,
    guard_truncated: bool,
    user_cancelled: bool,
    elapsed_ms: f64,
) -> BatchGrepItemResult {
    if user_cancelled {
        return failed_batch_item(
            query.id.clone(),
            "Search cancelled".to_string(),
            true,
            files_scanned,
        );
    }
    let mut all_files: Vec<(String, Vec<RawLineHit>)> = Vec::new();
    for mut c in collectors {
        all_files.append(&mut c.files);
    }
    all_files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut matches: Vec<FileGrepMatch> = Vec::new();
    let mut matched_files: HashSet<String> = HashSet::new();
    let mut match_count = 0usize;
    let mut limit_hit = false;
    let mut match_limit_reached = false;
    let mut last_matched_file = String::new();
    let mut trailing_context_end = 0usize;
    let mut byte_truncated = false;
    let mut lines_truncated = false;
    let mut output_bytes = 0usize;

    'outer: for (rel_file, hits) in all_files {
        for hit in hits {
            let emit_as_match = if !limit_hit { hit.is_match } else { false };
            let in_window = !limit_hit
                || (rel_file == last_matched_file && hit.line_num <= trailing_context_end);

            if in_window {
                let line_bytes = rel_file.len() + 16 + hit.text.len() + 1;
                if !matches.is_empty() && output_bytes + line_bytes > query.max_bytes {
                    byte_truncated = true;
                    break 'outer;
                }
                output_bytes += line_bytes;
                if emit_as_match {
                    match_count += 1;
                    matched_files.insert(rel_file.clone());
                }
                if hit.truncated_line {
                    lines_truncated = true;
                }
                matches.push(FileGrepMatch {
                    file: rel_file.clone(),
                    line: hit.line_num,
                    text: hit.text,
                    is_match: emit_as_match,
                });
            }

            if !limit_hit {
                if hit.is_match && match_count >= query.limit {
                    limit_hit = true;
                    last_matched_file = rel_file.clone();
                    trailing_context_end = hit.line_num + query.context;
                }
                continue;
            }
            if hit.is_match {
                match_limit_reached = true;
            }
            if match_limit_reached && !(in_window && hit.line_num < trailing_context_end) {
                break 'outer;
            }
        }
    }

    BatchGrepItemResult {
        id: query.id.clone(),
        ok: true,
        error: None,
        matches,
        match_count,
        files_matched: matched_files.len(),
        files_scanned,
        truncated: byte_truncated || match_limit_reached || guard_truncated,
        match_limit_reached,
        lines_truncated,
        cancelled: false,
        elapsed_ms,
    }
}

fn read_text_file_if_searchable(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SEARCH_FILE_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(meta.len().min(65536) as usize);
    file.take(MAX_SEARCH_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() as u64 > MAX_SEARCH_FILE_BYTES {
        return None;
    }
    let probe_len = buf.len().min(8192);
    (!buf[..probe_len].contains(&0)).then_some(buf)
}

fn execute_scan_group(
    canon_root: &Path,
    group_key: &ScanGroupKey,
    queries: &[&PreparedQuery],
    cancel_flag: Option<&Arc<AtomicBool>>,
) -> Result<(Vec<BatchGrepItemResult>, usize, bool, bool), String> {
    let group_start = Instant::now();
    let is_user_cancelled = || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed));

    if is_user_cancelled() {
        let items = queries
            .iter()
            .map(|q| failed_batch_item(q.id.clone(), "Search cancelled".to_string(), true, 0))
            .collect();
        return Ok((items, 0, false, true));
    }

    if !group_key.is_dir {
        let file_name = group_key
            .target_path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        // Explicit single-file `path` takes precedence over `glob` filtering (matching ripgrep CLI
        // and explicit-file `.gitignore`/`hidden` semantics). Glob syntax was validated in
        // `prepare_single_query`, and `exclude_paths` / `protectPaths` remain enforced there.
        let file_buf = if !is_user_cancelled() {
            read_text_file_if_searchable(&group_key.target_path)
        } else {
            None
        };
        let files_scanned = usize::from(file_buf.is_some());
        let elapsed = (group_start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
        let user_cancelled = is_user_cancelled();

        let mut items = Vec::with_capacity(queries.len());
        for q in queries {
            let mut col = PerQueryFileCollector::default();
            if !user_cancelled {
                if let Some(buf) = file_buf.as_ref() {
                    if let Some(hits) =
                        collect_file_hits_for_query(buf, q, MAX_RAW_MATCHES_PER_QUERY)
                    {
                        col.raw_match_count += hits.iter().filter(|h| h.is_match).count();
                        col.files.push((file_name.clone(), hits));
                    }
                }
            }
            items.push(finalize_query_results(
                q,
                vec![col],
                files_scanned,
                false,
                user_cancelled,
                elapsed,
            ));
        }
        return Ok((items, files_scanned, false, user_cancelled));
    }

    let overrides = build_overrides(&group_key.target_path, group_key.glob.as_deref())?;
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let mut builder = WalkBuilder::new(&group_key.target_path);
    builder
        .hidden(!group_key.hidden)
        .git_ignore(group_key.respect_gitignore)
        .git_global(false)
        .git_exclude(group_key.respect_gitignore)
        .require_git(false)
        .follow_links(false)
        .threads(threads);
    if let Some(ov) = overrides {
        builder.overrides(ov);
    }
    let excludes_arc = Arc::new(group_key.exclude_paths.clone());
    let root_arc = Arc::new(canon_root.to_path_buf());
    builder.filter_entry(move |entry| !should_skip_walk_entry(entry, &root_arc, &excludes_arc));

    let sink = Arc::new(Mutex::new((
        0usize,
        (0..queries.len())
            .map(|_| Vec::<PerQueryFileCollector>::new())
            .collect::<Vec<_>>(),
    )));
    let guard_truncated_atomic = Arc::new(AtomicBool::new(false));
    let user_cancelled_atomic = Arc::new(AtomicBool::new(false));
    let scanned_atomic = Arc::new(AtomicUsize::new(0));
    let target_arc = Arc::new(group_key.target_path.clone());

    builder.build_parallel().run(|| {
        let mut local_scanned = 0usize;
        let sink_ref = Arc::clone(&sink);
        let cancel_ext = cancel_flag.cloned();
        let guard_trunc_int = Arc::clone(&guard_truncated_atomic);
        let user_cancel_int = Arc::clone(&user_cancelled_atomic);
        let global_scanned = Arc::clone(&scanned_atomic);
        let target_ref = Arc::clone(&target_arc);

        struct WorkerFlush<'a> {
            scanned: usize,
            collectors: Vec<PerQueryFileCollector>,
            sink: Arc<Mutex<(usize, Vec<Vec<PerQueryFileCollector>>)>>,
            _phantom: std::marker::PhantomData<&'a ()>,
        }
        impl Drop for WorkerFlush<'_> {
            fn drop(&mut self) {
                if let Ok(mut guard) = self.sink.lock() {
                    guard.0 += self.scanned;
                    for (idx, col) in self.collectors.drain(..).enumerate() {
                        guard.1[idx].push(col);
                    }
                }
            }
        }

        let mut flush = WorkerFlush {
            scanned: 0,
            collectors: (0..queries.len())
                .map(|_| PerQueryFileCollector::default())
                .collect(),
            sink: sink_ref,
            _phantom: std::marker::PhantomData,
        };

        Box::new(move |entry_res| {
            if cancel_ext
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed))
            {
                user_cancel_int.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            if guard_trunc_int.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let Ok(entry) = entry_res else {
                return WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                return WalkState::Continue;
            }
            local_scanned += 1;
            flush.scanned = local_scanned;
            if local_scanned & 0x3F == 0 {
                let total = global_scanned.fetch_add(64, Ordering::Relaxed) + 64;
                if total >= MAX_SCANNED_FILES || group_start.elapsed() >= MAX_SEARCH_TIMEOUT {
                    guard_trunc_int.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
            }
            let Some(rel_buf) =
                path_guard::relative_path_within_root(target_ref.as_path(), entry.path())
            else {
                return WalkState::Continue;
            };
            let rel_path = path_guard::normalize_rel_slashes(&rel_buf);
            if rel_path.is_empty() {
                return WalkState::Continue;
            }
            let Some(buf) = read_text_file_if_searchable(entry.path()) else {
                return WalkState::Continue;
            };
            for (idx, query) in queries.iter().enumerate() {
                let col = &mut flush.collectors[idx];
                let remaining = MAX_RAW_MATCHES_PER_QUERY.saturating_sub(col.raw_match_count);
                if remaining == 0 {
                    continue;
                }
                if let Some(hits) = collect_file_hits_for_query(&buf, query, remaining) {
                    col.raw_match_count += hits.iter().filter(|h| h.is_match).count();
                    col.files.push((rel_path.clone(), hits));
                }
            }
            WalkState::Continue
        })
    });

    let user_cancelled = user_cancelled_atomic.load(Ordering::Relaxed) || is_user_cancelled();
    let guard_truncated = guard_truncated_atomic.load(Ordering::Relaxed);
    let (files_scanned, collectors_per_query) = {
        let mut guard = sink
            .lock()
            .map_err(|_| "Failed to collect parallel grep results".to_string())?;
        (guard.0, std::mem::take(&mut guard.1))
    };
    let elapsed = (group_start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    let items = queries
        .iter()
        .zip(collectors_per_query)
        .map(|(q, cols)| {
            finalize_query_results(
                q,
                cols,
                files_scanned,
                guard_truncated,
                user_cancelled,
                elapsed,
            )
        })
        .collect();
    Ok((items, files_scanned, guard_truncated, user_cancelled))
}

fn prepare_single_query(
    canon_root: &Path,
    output_index: usize,
    id: String,
    pattern: &str,
    opts: &SearchQueryOptions,
) -> Result<PreparedQuery, String> {
    let matcher = PatternMatcher::compile(
        pattern,
        opts.literal.unwrap_or(false),
        opts.ignore_case.unwrap_or(false),
    )?;
    let mut exclude_paths: Vec<String> = opts
        .exclude_paths
        .as_ref()
        .map(|v| {
            v.iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    exclude_paths.sort();
    exclude_paths.dedup();

    let rel_arg = opts.path.as_deref().unwrap_or("");
    let target_path = if rel_arg.trim().is_empty() || rel_arg.trim() == "." {
        canon_root.to_path_buf()
    } else {
        path_guard::resolve_sandboxed_existing_path(canon_root, rel_arg)?
    };
    if let Some(rel_buf) = path_guard::relative_path_within_root(canon_root, &target_path) {
        let rel_norm = path_guard::normalize_rel_slashes(&rel_buf);
        if !rel_norm.is_empty() && matches_excluded_path(&rel_norm, &exclude_paths) {
            return Err(format!("Path excluded by protectPaths: '{}'", rel_arg));
        }
    }

    let is_dir = target_path.is_dir();
    let glob = normalize_glob_pattern(opts.glob.as_deref());
    let _ = build_overrides(
        if is_dir { &target_path } else { canon_root },
        glob.as_deref(),
    )?;

    Ok(PreparedQuery {
        output_index,
        id,
        matcher,
        context: opts.context.unwrap_or(0).min(MAX_CONTEXT_LINES),
        limit: opts
            .limit
            .unwrap_or(DEFAULT_GREP_LIMIT)
            .clamp(1, MAX_GREP_LIMIT),
        max_bytes: opts
            .max_bytes
            .unwrap_or(DEFAULT_MAX_BYTES)
            .clamp(512, HARD_MAX_BYTES),
        max_line_chars: opts
            .max_line_chars
            .unwrap_or(DEFAULT_MAX_LINE_CHARS)
            .clamp(40, MAX_LINE_CHARS_CAP),
        target_path,
        is_dir,
        glob,
        respect_gitignore: opts.respect_gitignore.unwrap_or(true),
        hidden: opts.hidden.unwrap_or(true),
        exclude_paths,
    })
}

pub fn fs_grep_with_cancel(
    params: FsGrepParams,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> Result<FileGrepResult, String> {
    let start = Instant::now();
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    let prepared = prepare_single_query(
        &canon_root,
        0,
        "single".to_string(),
        &params.pattern,
        &params.opts,
    )?;
    let group_key = ScanGroupKey {
        target_path: prepared.target_path.clone(),
        is_dir: prepared.is_dir,
        glob: if prepared.is_dir {
            prepared.glob.clone()
        } else {
            None
        },
        respect_gitignore: prepared.respect_gitignore,
        hidden: prepared.hidden,
        exclude_paths: prepared.exclude_paths.clone(),
    };
    let (mut items, files_scanned, _guard_truncated, user_cancelled) =
        execute_scan_group(&canon_root, &group_key, &[&prepared], cancel_flag.as_ref())?;
    let item = items
        .pop()
        .ok_or_else(|| "Missing grep result".to_string())?;
    let elapsed_ms = (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    Ok(FileGrepResult {
        ok: item.ok,
        error: item.error,
        matches: item.matches,
        match_count: item.match_count,
        files_matched: item.files_matched,
        files_scanned,
        truncated: item.truncated,
        match_limit_reached: item.match_limit_reached,
        lines_truncated: item.lines_truncated,
        cancelled: user_cancelled || item.cancelled,
        elapsed_ms,
        engine: "rust-native",
    })
}

pub fn fs_grep_batch_with_cancel(
    params: FsGrepBatchParams,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> Result<BatchGrepResult, String> {
    let start = Instant::now();
    let canon_root = path_guard::validate_root_dir(&params.root)?;
    if params.queries.is_empty() || params.queries.len() > MAX_BATCH_QUERIES {
        return Err(format!(
            "Invalid batch queries count {}: expected 1..={}",
            params.queries.len(),
            MAX_BATCH_QUERIES
        ));
    }

    let mut ordered_results: Vec<Option<BatchGrepItemResult>> = vec![None; params.queries.len()];
    let mut prepared_list: Vec<PreparedQuery> = Vec::new();
    for (idx, q) in params.queries.iter().enumerate() {
        match prepare_single_query(&canon_root, idx, q.id.clone(), &q.pattern, &q.opts) {
            Ok(p) => prepared_list.push(p),
            Err(err) => ordered_results[idx] = Some(failed_batch_item(q.id.clone(), err, false, 0)),
        }
    }

    let mut groups: HashMap<ScanGroupKey, Vec<usize>> = HashMap::new();
    for (p_idx, p) in prepared_list.iter().enumerate() {
        let key = ScanGroupKey {
            target_path: p.target_path.clone(),
            is_dir: p.is_dir,
            glob: if p.is_dir { p.glob.clone() } else { None },
            respect_gitignore: p.respect_gitignore,
            hidden: p.hidden,
            exclude_paths: p.exclude_paths.clone(),
        };
        groups.entry(key).or_default().push(p_idx);
    }

    let mut total_files_scanned = 0usize;
    let mut any_guard_truncated = false;
    let mut any_cancelled = false;

    for (group_key, p_indices) in groups {
        if cancel_flag
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed))
        {
            any_cancelled = true;
            for p_idx in p_indices {
                let p = &prepared_list[p_idx];
                ordered_results[p.output_index] = Some(failed_batch_item(
                    p.id.clone(),
                    "Search cancelled".to_string(),
                    true,
                    0,
                ));
            }
            continue;
        }
        let group_queries: Vec<&PreparedQuery> =
            p_indices.iter().map(|&idx| &prepared_list[idx]).collect();
        let (items, group_scanned, group_trunc, group_cancelled) = execute_scan_group(
            &canon_root,
            &group_key,
            &group_queries,
            cancel_flag.as_ref(),
        )?;
        total_files_scanned += group_scanned;
        any_guard_truncated |= group_trunc;
        any_cancelled |= group_cancelled;
        for (p_idx, item) in p_indices.into_iter().zip(items) {
            ordered_results[prepared_list[p_idx].output_index] = Some(item);
        }
    }

    let results = ordered_results
        .into_iter()
        .enumerate()
        .map(|(idx, slot)| {
            slot.unwrap_or_else(|| {
                failed_batch_item(
                    params.queries[idx].id.clone(),
                    "Internal missing batch result".to_string(),
                    any_cancelled,
                    0,
                )
            })
        })
        .collect();
    let elapsed_ms = (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    Ok(BatchGrepResult {
        results,
        files_scanned: total_files_scanned,
        truncated: any_guard_truncated,
        cancelled: any_cancelled,
        elapsed_ms,
        engine: "rust-native",
    })
}

#[cfg(test)]
fn fs_grep(registry: &CancelRegistry, params: FsGrepParams) -> Result<FileGrepResult, String> {
    let (flag, _guard) = registry.register(params.cancel_id.as_deref());
    fs_grep_with_cancel(params, flag)
}

#[cfg(test)]
fn fs_grep_batch(
    registry: &CancelRegistry,
    params: FsGrepBatchParams,
) -> Result<BatchGrepResult, String> {
    let (flag, _guard) = registry.register(params.cancel_id.as_deref());
    fs_grep_batch_with_cancel(params, flag)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(test)]
    use matcher::RpcCancelParams;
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
    fn fs_grep_supports_literal_regex_case_glob_context_and_exclude() {
        let guard = TempDirGuard::new("equaxis-grep-core");
        let root = &guard.path;
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(root.join("ignored.txt"), "executeToolPlan skipped\n").unwrap();
        fs::write(root.join(".git").join("HEAD"), "executeToolPlan\n").unwrap();
        fs::write(root.join(".env"), "API_TOKEN=executeToolPlan\n").unwrap();
        fs::write(root.join(".env.example"), "DOC_TOKEN=executeToolPlan\n").unwrap();
        fs::write(
            root.join("src").join("bin.dat"),
            b"executeToolPlan\0binary\n",
        )
        .unwrap();
        fs::write(
            root.join("src").join("a.ts"),
            "line1\nexport function executeToolPlan() {}\nline3\n中文\n",
        )
        .unwrap();
        fs::write(
            root.join("src").join("b.js"),
            "const x = ExecuteToolPlan;\n",
        )
        .unwrap();

        let reg = CancelRegistry::default();
        let exact = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "executeToolPlan".to_string(),
                opts: SearchQueryOptions {
                    literal: Some(true),
                    context: Some(1),
                    limit: Some(10),
                    exclude_paths: Some(vec![".env".to_string()]),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("exact grep ok");
        assert!(exact.ok);
        assert_eq!(exact.match_count, 2);
        let files: Vec<&str> = exact
            .matches
            .iter()
            .filter(|m| m.is_match)
            .map(|m| m.file.as_str())
            .collect();
        assert_eq!(files, vec![".env.example", "src/a.ts"]);

        // Explicit file target takes precedence over `glob` (matching ripgrep CLI),
        // while directory targets still filter via `glob` and invalid globs still error.
        let single_whitelist = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "ExecuteToolPlan".to_string(),
                opts: SearchQueryOptions {
                    path: Some("src/b.js".to_string()),
                    glob: Some("*.ts".to_string()),
                    literal: Some(true),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("single file whitelist precedence ok");
        assert_eq!(single_whitelist.match_count, 1);

        let single_neg = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "ExecuteToolPlan".to_string(),
                opts: SearchQueryOptions {
                    path: Some("src/b.js".to_string()),
                    glob: Some("!*.js".to_string()),
                    literal: Some(true),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("single file negate precedence ok");
        assert_eq!(single_neg.match_count, 1);

        let dir_glob_filtered = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "ExecuteToolPlan".to_string(),
                opts: SearchQueryOptions {
                    path: Some("src".to_string()),
                    glob: Some("*.ts".to_string()),
                    literal: Some(true),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("dir glob filter ok");
        assert_eq!(dir_glob_filtered.match_count, 0);

        let invalid_glob_on_file = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "ExecuteToolPlan".to_string(),
                opts: SearchQueryOptions {
                    path: Some("src/b.js".to_string()),
                    glob: Some("[unclosed".to_string()),
                    literal: Some(true),
                    ..Default::default()
                },
                cancel_id: None,
            },
        );
        assert!(invalid_glob_on_file.is_err());

        fs::write(
            root.join("src").join("crlf.txt"),
            "行首 中文锚点\r\nother\r\n",
        )
        .unwrap();
        let unicode_re = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "中文锚点$".to_string(),
                opts: SearchQueryOptions {
                    path: Some("src/crlf.txt".to_string()),
                    literal: Some(false),
                    limit: Some(1),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("unicode regex ok");
        assert_eq!(unicode_re.match_count, 1);
        assert_eq!(unicode_re.matches[0].file, "crlf.txt");
    }

    #[test]
    fn limit_with_context_never_leaks_orphan_context_from_next_file() {
        let guard = TempDirGuard::new("equaxis-grep-limit-ctx");
        let root = &guard.path;
        fs::write(root.join("a.txt"), "a1\nhitA\na3\n").unwrap();
        fs::write(root.join("b.txt"), "b1_before\nhitB\nb3_after\n").unwrap();

        let reg = CancelRegistry::default();
        let res = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "hit".to_string(),
                opts: SearchQueryOptions {
                    literal: Some(true),
                    context: Some(1),
                    limit: Some(1),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("limit+context grep ok");
        assert_eq!(res.match_count, 1);
        assert!(res.match_limit_reached);
        assert!(res.matches.iter().all(|m| m.file == "a.txt"));
        assert_eq!(
            res.matches.iter().map(|m| m.line).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
    }

    #[test]
    fn fs_grep_batch_preserves_overlapping_ownership_isolates_failures_and_handles_cancel() {
        let guard = TempDirGuard::new("equaxis-grep-batch");
        let root = &guard.path;
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src").join("overlap.mjs"),
            "export function executeToolPlan(plan) {\n  return ToolPlan(plan);\n}\n",
        )
        .unwrap();

        let reg = CancelRegistry::default();
        let batch = fs_grep_batch(
            &reg,
            FsGrepBatchParams {
                root: root.to_string_lossy().into_owned(),
                cancel_id: None,
                queries: vec![
                    FsGrepBatchQuery {
                        id: "q1".to_string(),
                        pattern: "executeToolPlan".to_string(),
                        opts: SearchQueryOptions {
                            path: Some("src".to_string()),
                            literal: Some(true),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "q2".to_string(),
                        pattern: "ToolPlan".to_string(),
                        opts: SearchQueryOptions {
                            path: Some("src".to_string()),
                            literal: Some(true),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "q_bad".to_string(),
                        pattern: "[unclosed".to_string(),
                        opts: SearchQueryOptions {
                            path: Some("src".to_string()),
                            literal: Some(false),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "q_esc".to_string(),
                        pattern: "secret".to_string(),
                        opts: SearchQueryOptions {
                            path: Some("../outside".to_string()),
                            literal: Some(true),
                            ..Default::default()
                        },
                    },
                ],
            },
        )
        .expect("batch ok");

        assert!(batch.results[0].ok && batch.results[0].match_count == 1);
        assert!(batch.results[1].ok && batch.results[1].match_count == 2);
        assert_eq!(
            batch.results[1]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert!(!batch.results[2].ok);
        assert!(batch.results[2]
            .error
            .as_deref()
            .unwrap()
            .contains("Invalid regex"));
        assert!(!batch.results[3].ok);
        assert!(batch.results[3]
            .error
            .as_deref()
            .unwrap()
            .contains("Parent traversal"));

        let (flag, _guard) = reg.register(Some("pre-cancel"));
        assert!(
            rpc_cancel(
                &reg,
                RpcCancelParams {
                    cancel_id: "pre-cancel".to_string()
                }
            )
            .cancelled
        );
        let cancelled_batch = fs_grep_batch_with_cancel(
            FsGrepBatchParams {
                root: root.to_string_lossy().into_owned(),
                cancel_id: Some("pre-cancel".to_string()),
                queries: vec![FsGrepBatchQuery {
                    id: "q1".to_string(),
                    pattern: "ToolPlan".to_string(),
                    opts: SearchQueryOptions::default(),
                }],
            },
            flag,
        )
        .expect("cancelled batch ok");
        assert!(cancelled_batch.cancelled);
        assert!(!cancelled_batch.results[0].ok);
        assert!(cancelled_batch.results[0].cancelled);
        assert_eq!(
            cancelled_batch.results[0].error.as_deref(),
            Some("Search cancelled")
        );
    }

    #[test]
    fn symlink_and_windows_junction_escape_are_ignored() {
        let guard = TempDirGuard::new("equaxis-grep-symlink-in");
        let outside = TempDirGuard::new("equaxis-grep-symlink-out");
        fs::write(outside.path.join("secret.txt"), "needle_escape\n").unwrap();
        fs::write(guard.path.join("local.txt"), "needle_local\n").unwrap();

        let link = guard.path.join("out_link");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside.path, &link).is_ok();
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside.path)
            .output()
            .is_ok_and(|o| o.status.success());

        let reg = CancelRegistry::default();
        let res = fs_grep(
            &reg,
            FsGrepParams {
                root: guard.path.to_string_lossy().into_owned(),
                pattern: "needle_".to_string(),
                opts: SearchQueryOptions {
                    literal: Some(true),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("junction/symlink grep ok");
        if linked {
            assert_eq!(res.match_count, 1);
            assert_eq!(res.matches[0].file, "local.txt");
        }
    }

    #[test]
    fn fs_grep_batch_aligns_unicode_word_regex_duplicate_ids_and_explicit_file_precedence() {
        let guard = TempDirGuard::new("equaxis-grep-243-06");
        let root = &guard.path;
        fs::write(root.join("demo.txt"), "alpha\nbeta\n中文\n").unwrap();
        fs::write(root.join(".env"), "alpha=secret\n").unwrap();

        let reg = CancelRegistry::default();
        let batch = fs_grep_batch(
            &reg,
            FsGrepBatchParams {
                root: root.to_string_lossy().into_owned(),
                cancel_id: None,
                queries: vec![
                    FsGrepBatchQuery {
                        id: "word".to_string(),
                        pattern: r"^\w+$".to_string(),
                        opts: SearchQueryOptions {
                            exclude_paths: Some(vec![".env".to_string()]),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "alpha".to_string(),
                        pattern: "alpha".to_string(),
                        opts: SearchQueryOptions {
                            exclude_paths: Some(vec![".env".to_string()]),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "dup".to_string(),
                        pattern: "alpha".to_string(),
                        opts: SearchQueryOptions {
                            exclude_paths: Some(vec![".env".to_string()]),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "dup".to_string(),
                        pattern: "beta".to_string(),
                        opts: SearchQueryOptions {
                            exclude_paths: Some(vec![".env".to_string()]),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "explicit-glob".to_string(),
                        pattern: "alpha".to_string(),
                        opts: SearchQueryOptions {
                            path: Some("demo.txt".to_string()),
                            glob: Some("*.js".to_string()),
                            ..Default::default()
                        },
                    },
                    FsGrepBatchQuery {
                        id: "protected-env".to_string(),
                        pattern: "alpha".to_string(),
                        opts: SearchQueryOptions {
                            path: Some(".env".to_string()),
                            exclude_paths: Some(vec![".env".to_string()]),
                            ..Default::default()
                        },
                    },
                ],
            },
        )
        .expect("batch ok");

        assert_eq!(
            batch.results[0]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            batch.results[1]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![1]
        );
        assert_eq!(batch.results[2].id, "dup");
        assert_eq!(
            batch.results[2]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![1]
        );
        assert_eq!(batch.results[3].id, "dup");
        assert_eq!(
            batch.results[3]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![2]
        );
        assert_eq!(
            batch.results[4]
                .matches
                .iter()
                .map(|m| m.line)
                .collect::<Vec<_>>(),
            vec![1]
        );
        assert!(!batch.results[5].ok);
    }

    #[test]
    fn high_hit_volume_single_file_and_context_preserve_limit_and_truncation_flags() {
        let guard = TempDirGuard::new("equaxis-grep-high-vol");
        let root = &guard.path;
        let big_content = "hit_line_payload\n".repeat(25_000);
        fs::write(root.join("z_heavy.txt"), &big_content).unwrap();
        fs::write(root.join("a_first.txt"), "hit_line_payload\n").unwrap();

        let reg = CancelRegistry::default();
        let res = fs_grep(
            &reg,
            FsGrepParams {
                root: root.to_string_lossy().into_owned(),
                pattern: "hit_line_payload".to_string(),
                opts: SearchQueryOptions {
                    literal: Some(true),
                    limit: Some(150),
                    context: Some(2),
                    ..Default::default()
                },
                cancel_id: None,
            },
        )
        .expect("high volume grep ok");

        assert!(res.ok);
        assert_eq!(res.match_count, 150);
        assert!(res.match_limit_reached);
        assert!(res.truncated);
        assert_eq!(res.matches[0].file, "a_first.txt");
    }
}
