pub use crate::git_diff_parser::parse_unified_diff;
use crate::git_diff_parser::{
    build_untracked_diff_file, count_untracked_file_lines, extract_single_hunk_patch,
    parse_hunk_header,
};
use crate::path_guard;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const MAX_UNTRACKED_DIFF_FILES: usize = 50;
const MAX_GIT_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_DIFF_FILES: usize = 500;
const GIT_CMD_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCwdParams {
    pub cwd: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub added: usize,
    pub removed: usize,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusResult {
    pub is_repo: bool,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub added: usize,
    pub removed: usize,
    pub dirty: bool,
    pub files: Vec<GitFileChange>,
    pub elapsed_ms: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffParams {
    pub cwd: String,
    pub file_path: Option<String>,
    pub staged: Option<bool>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffLine {
    #[serde(rename = "type")]
    pub line_type: &'static str,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub content: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffHunk {
    pub header: String,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: &'static str,
    pub added: usize,
    pub removed: usize,
    pub binary: bool,
    pub hunks: Vec<GitDiffHunk>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResult {
    pub cwd: String,
    pub files: Vec<GitDiffFile>,
    pub added: usize,
    pub removed: usize,
    pub elapsed_ms: f64,
    pub truncated: bool,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeInfo {
    pub path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
    pub dirty: bool,
    pub changed_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeCreateParams {
    pub cwd: String,
    pub branch: String,
    pub dir_name: Option<String>,
    pub include_sync: Option<bool>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeCreateResult {
    pub ok: bool,
    pub path: String,
    pub branch: String,
    pub copied_includes: Vec<String>,
    pub skipped_includes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeRemoveParams {
    pub cwd: String,
    pub worktree_path: String,
    pub force: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiscardParams {
    pub cwd: String,
    pub file_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiscardHunkParams {
    pub cwd: String,
    pub file_path: String,
    pub hunk_index: usize,
    pub old_start: Option<usize>,
    pub new_start: Option<usize>,
    pub staged: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStageHunkParams {
    pub cwd: String,
    pub file_path: String,
    pub hunk_index: usize,
    pub old_start: Option<usize>,
    pub new_start: Option<usize>,
    pub staged: Option<bool>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OkResult {
    pub ok: bool,
}

fn build_git_command(cwd: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd);
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("LC_ALL", "C");
    cmd.arg("-c").arg("core.quotepath=false");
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

struct GitOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
}

fn run_git_exec(
    cwd: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
    max_stdout_bytes: usize,
) -> Result<GitOutput, String> {
    let mut cmd = build_git_command(cwd, args);
    cmd.stdin(if stdin_bytes.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn git {:?}: {}", args, e))?;

    let in_handle = stdin_bytes.map(|data| {
        let pipe = child.stdin.take();
        let payload = data.to_vec();
        std::thread::spawn(move || {
            use std::io::Write as _;
            if let Some(mut w) = pipe {
                let _ = w.write_all(&payload);
                let _ = w.flush();
            }
        })
    });
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || match stdout_pipe {
        Some(r) => path_guard::read_pipe_bounded_flagged(r, max_stdout_bytes),
        None => (Vec::new(), false),
    });
    let err_handle = std::thread::spawn(move || match stderr_pipe {
        Some(r) => path_guard::read_pipe_bounded_flagged(r, 256 * 1024).0,
        None => Vec::new(),
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() >= GIT_CMD_TIMEOUT {
                    let _ = child.kill();
                    let _ = child
                        .wait()
                        .map_err(|e| format!("git {:?} timed out: {}", args, e))?;
                    if let Some(h) = in_handle {
                        let _ = h.join();
                    }
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "git {:?} timed out after {:?}",
                        args, GIT_CMD_TIMEOUT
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
                return Err(format!("Failed waiting for git {:?}: {}", args, e));
            }
        }
    };

    if let Some(h) = in_handle {
        let _ = h.join();
    }
    let (stdout, stdout_truncated) = out_handle.join().unwrap_or((Vec::new(), false));
    let stderr = err_handle.join().unwrap_or_default();
    Ok(GitOutput {
        status,
        stdout,
        stderr,
        stdout_truncated,
    })
}

fn ensure_git_output_untruncated_and_ok(
    out: GitOutput,
    args: &[&str],
    max_stdout_bytes: usize,
) -> Result<Output, String> {
    if out.stdout_truncated {
        return Err(format!(
            "DIFF_TOO_LARGE_TRUNCATED: git {:?} output exceeded {} bytes limit",
            args, max_stdout_bytes
        ));
    }
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("git {:?} failed: {}", args, detail));
    }
    Ok(Output {
        status: out.status,
        stdout: out.stdout,
        stderr: out.stderr,
    })
}

fn run_git_checked_bounded(
    cwd: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
) -> Result<Output, String> {
    let out = run_git_exec(cwd, args, None, max_stdout_bytes)?;
    ensure_git_output_untruncated_and_ok(out, args, max_stdout_bytes)
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<Output, String> {
    let out = run_git_exec(cwd, args, None, MAX_GIT_OUTPUT_BYTES)?;
    if out.stdout_truncated {
        return Err(format!(
            "DIFF_TOO_LARGE_TRUNCATED: git {:?} output exceeded {} bytes limit",
            args, MAX_GIT_OUTPUT_BYTES
        ));
    }
    Ok(Output {
        status: out.status,
        stdout: out.stdout,
        stderr: out.stderr,
    })
}

fn run_git_checked(cwd: &Path, args: &[&str]) -> Result<Output, String> {
    run_git_checked_bounded(cwd, args, MAX_GIT_OUTPUT_BYTES)
}

fn run_git_with_stdin(cwd: &Path, args: &[&str], input: &[u8]) -> Result<Output, String> {
    let out = run_git_exec(cwd, args, Some(input), MAX_GIT_OUTPUT_BYTES)?;
    Ok(Output {
        status: out.status,
        stdout: out.stdout,
        stderr: out.stderr,
    })
}

fn git_toplevel(cwd: &Path) -> Option<PathBuf> {
    let out = run_git(cwd, &["rev-parse", "--show-toplevel"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if raw.is_empty() {
        return None;
    }
    path_guard::canonical_path(Path::new(&raw))
        .ok()
        .or_else(|| Some(path_guard::strip_windows_verbatim(Path::new(&raw))))
}

fn elapsed_ms_rounded(start: Instant) -> f64 {
    (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

fn parse_numstat_z(stdout: &[u8]) -> HashMap<String, (usize, usize)> {
    let mut map: HashMap<String, (usize, usize)> = HashMap::new();
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let tok = tokens[idx];
        if tok.is_empty() {
            idx += 1;
            continue;
        }
        let s = String::from_utf8_lossy(tok);
        let mut parts = s.splitn(3, '\t');
        let added_str = parts.next().unwrap_or("0");
        let removed_str = parts.next().unwrap_or("0");
        let path_part = parts.next().unwrap_or("");

        let added = added_str.parse::<usize>().unwrap_or(0);
        let removed = removed_str.parse::<usize>().unwrap_or(0);

        let path = if path_part.is_empty() && idx + 2 < tokens.len() {
            // Rename format in `git diff --numstat -z`: "<add>\t<del>\t\0<old>\0<new>\0"
            let new_path = String::from_utf8_lossy(tokens[idx + 2]).into_owned();
            idx += 3;
            new_path
        } else {
            idx += 1;
            path_part.to_string()
        };

        if !path.is_empty() {
            let entry = map.entry(path).or_insert((0, 0));
            entry.0 += added;
            entry.1 += removed;
        }
    }
    map
}

fn porcelain_xy_to_status(xy: &str) -> String {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    match (x, y) {
        ('?', '?') => "?".to_string(),
        ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => "U".to_string(),
        ('R', _) | (_, 'R') => "R".to_string(),
        ('A', _) => "A".to_string(),
        ('D', _) | (_, 'D') => "D".to_string(),
        ('M', _) | (_, 'M') => "M".to_string(),
        _ => xy.trim_matches('.').to_string(),
    }
}

/// Inspect repository status: branch, head, ahead/behind, line +/- totals, and changed files.
pub fn git_status(params: GitCwdParams) -> Result<GitStatusResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;

    let status_out = run_git(
        &canon_cwd,
        &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
    )?;

    if !status_out.status.success() {
        let stderr = String::from_utf8_lossy(&status_out.stderr).to_lowercase();
        if stderr.contains("not a git repository") {
            return Ok(GitStatusResult {
                is_repo: false,
                branch: String::new(),
                head: None,
                ahead: 0,
                behind: 0,
                added: 0,
                removed: 0,
                dirty: false,
                files: Vec::new(),
                elapsed_ms: elapsed_ms_rounded(start),
            });
        }
        return Err(format!(
            "git status failed: {}",
            String::from_utf8_lossy(&status_out.stderr).trim()
        ));
    }

    let repo_root = git_toplevel(&canon_cwd).unwrap_or_else(|| canon_cwd.clone());

    let mut branch = String::new();
    let mut head: Option<String> = None;
    let mut ahead = 0usize;
    let mut behind = 0usize;

    // Collect numstats for unstaged + staged changes.
    let mut numstats: HashMap<String, (usize, usize)> = HashMap::new();
    if let Ok(unstaged) = run_git(&canon_cwd, &["diff", "--numstat", "-z"]) {
        if unstaged.status.success() {
            for (k, (a, r)) in parse_numstat_z(&unstaged.stdout) {
                let entry = numstats.entry(k).or_insert((0, 0));
                entry.0 += a;
                entry.1 += r;
            }
        }
    }
    if let Ok(staged) = run_git(&canon_cwd, &["diff", "--cached", "--numstat", "-z"]) {
        if staged.status.success() {
            for (k, (a, r)) in parse_numstat_z(&staged.stdout) {
                let entry = numstats.entry(k).or_insert((0, 0));
                entry.0 += a;
                entry.1 += r;
            }
        }
    }

    let mut files_map: HashMap<String, GitFileChange> = HashMap::new();
    let mut file_order: Vec<String> = Vec::new();

    let tokens: Vec<&[u8]> = status_out.stdout.split(|&b| b == 0).collect();
    let mut i = 0usize;
    while i < tokens.len() {
        let tok = tokens[i];
        i += 1;
        if tok.is_empty() {
            continue;
        }

        let line = String::from_utf8_lossy(tok);
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            let oid = oid.trim();
            if oid != "(initial)" && !oid.is_empty() {
                head = Some(oid.to_string());
            }
        } else if let Some(b) = line.strip_prefix("# branch.head ") {
            branch = b.trim().to_string();
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    ahead = n.parse::<usize>().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    behind = n.parse::<usize>().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("1 ") {
            let mut parts = rest.splitn(8, ' ');
            let xy = parts.next().unwrap_or("..");
            let _sub = parts.next();
            let _mh = parts.next();
            let _mi = parts.next();
            let _mw = parts.next();
            let _hh = parts.next();
            let _hi = parts.next();
            if let Some(path) = parts.next() {
                let staged = !xy.starts_with('.');
                let status = porcelain_xy_to_status(xy);
                let (added, removed) = numstats.get(path).copied().unwrap_or((0, 0));
                if !files_map.contains_key(path) {
                    file_order.push(path.to_string());
                }
                files_map.insert(
                    path.to_string(),
                    GitFileChange {
                        path: path.to_string(),
                        status,
                        staged,
                        added,
                        removed,
                    },
                );
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            let mut parts = rest.splitn(9, ' ');
            let xy = parts.next().unwrap_or("..");
            let _sub = parts.next();
            let _mh = parts.next();
            let _mi = parts.next();
            let _mw = parts.next();
            let _hh = parts.next();
            let _hi = parts.next();
            let _score = parts.next();
            // Next NUL token is origPath, consume it.
            if i < tokens.len() {
                i += 1;
            }
            if let Some(path) = parts.next() {
                let staged = !xy.starts_with('.');
                let status = porcelain_xy_to_status(xy);
                let (added, removed) = numstats.get(path).copied().unwrap_or((0, 0));
                if !files_map.contains_key(path) {
                    file_order.push(path.to_string());
                }
                files_map.insert(
                    path.to_string(),
                    GitFileChange {
                        path: path.to_string(),
                        status,
                        staged,
                        added,
                        removed,
                    },
                );
            }
        } else if let Some(rest) = line.strip_prefix("u ") {
            let mut parts = rest.splitn(10, ' ');
            let xy = parts.next().unwrap_or("UU");
            for _ in 0..8 {
                let _ = parts.next();
            }
            if let Some(path) = parts.next() {
                if !files_map.contains_key(path) {
                    file_order.push(path.to_string());
                }
                files_map.insert(
                    path.to_string(),
                    GitFileChange {
                        path: path.to_string(),
                        status: porcelain_xy_to_status(xy),
                        staged: false,
                        added: 0,
                        removed: 0,
                    },
                );
            }
        } else if let Some(path) = line.strip_prefix("? ") {
            let added = count_untracked_file_lines(&repo_root, path);
            if !files_map.contains_key(path) {
                file_order.push(path.to_string());
            }
            files_map.insert(
                path.to_string(),
                GitFileChange {
                    path: path.to_string(),
                    status: "?".to_string(),
                    staged: false,
                    added,
                    removed: 0,
                },
            );
        }
    }

    let mut total_added = 0usize;
    let mut total_removed = 0usize;
    let mut files = Vec::with_capacity(file_order.len());
    for key in file_order {
        if let Some(item) = files_map.remove(&key) {
            total_added += item.added;
            total_removed += item.removed;
            files.push(item);
        }
    }

    let dirty = !files.is_empty();

    Ok(GitStatusResult {
        is_repo: true,
        branch,
        head,
        ahead,
        behind,
        added: total_added,
        removed: total_removed,
        dirty,
        files,
        elapsed_ms: elapsed_ms_rounded(start),
    })
}

struct ResolvedGitPaths {
    repo_root: PathBuf,
    repo_rel_slash: String,
    safe_leaf_path: PathBuf,
}

fn is_git_tracked_or_head(repo_root: &Path, repo_rel_slash: &str) -> bool {
    let head_spec = format!("HEAD:{}", repo_rel_slash);
    run_git(repo_root, &["cat-file", "-e", &head_spec])
        .map(|o| o.status.success())
        .unwrap_or(false)
        || run_git(
            repo_root,
            &["ls-files", "--error-unmatch", "--", repo_rel_slash],
        )
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn resolve_git_target_paths(
    canon_cwd: &Path,
    raw_file_path: &str,
) -> Result<ResolvedGitPaths, String> {
    let clean_rel = path_guard::validate_non_empty_rel_path(raw_file_path)?;
    let rel_slash = path_guard::normalize_rel_slashes(&clean_rel);
    let repo_root = git_toplevel(canon_cwd).unwrap_or_else(|| canon_cwd.to_path_buf());
    let ws_prefix = path_guard::relative_path_within_root(&repo_root, canon_cwd)
        .map(|p| path_guard::normalize_rel_slashes(&p))
        .filter(|s| !s.is_empty());

    let (cwd_rel_slash, repo_rel_slash) = if let Some(ref prefix) = ws_prefix {
        if let Some(stripped) = path_guard::strip_workspace_prefix(&rel_slash, prefix) {
            let cwd_has_stripped = fs::symlink_metadata(canon_cwd.join(stripped)).is_ok();
            let cwd_has_raw = fs::symlink_metadata(canon_cwd.join(&rel_slash)).is_ok();
            if cwd_has_stripped || !cwd_has_raw || is_git_tracked_or_head(&repo_root, &rel_slash) {
                (stripped.to_string(), rel_slash)
            } else {
                (rel_slash.clone(), format!("{}/{}", prefix, rel_slash))
            }
        } else {
            (rel_slash.clone(), format!("{}/{}", prefix, rel_slash))
        }
    } else {
        (rel_slash.clone(), rel_slash)
    };

    let safe_leaf_path = path_guard::resolve_sandboxed_leaf_no_follow(canon_cwd, &cwd_rel_slash)?;
    Ok(ResolvedGitPaths {
        repo_root,
        repo_rel_slash,
        safe_leaf_path,
    })
}

/// Generate structured diffs (`files[] -> hunks[] -> lines[]`) with exact `oldLine`/`newLine`.
pub fn git_diff(params: GitDiffParams) -> Result<GitDiffResult, String> {
    let start = Instant::now();
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let target = match params.file_path {
        Some(ref fp) => Some(resolve_git_target_paths(&canon_cwd, fp)?),
        None => None,
    };
    let git_dir = target
        .as_ref()
        .map(|t| t.repo_root.as_path())
        .unwrap_or(&canon_cwd);
    let safe_file_spec = target.as_ref().map(|t| t.repo_rel_slash.as_str());

    let has_head = run_git(git_dir, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .map(|o| o.status.success())
        .unwrap_or(false);

    let mut args: Vec<&str> = vec!["diff", "--unified=3", "--no-color", "--no-ext-diff"];
    match params.staged {
        Some(true) => args.push("--cached"),
        Some(false) => {}
        None => args.push(if has_head { "HEAD" } else { "--cached" }),
    }
    if let Some(fp) = safe_file_spec {
        args.push("--");
        args.push(fp);
    }

    let diff_out = run_git_exec(git_dir, &args, None, MAX_GIT_OUTPUT_BYTES)?;
    if !diff_out.stdout_truncated && !diff_out.status.success() {
        let stderr = String::from_utf8_lossy(&diff_out.stderr).to_lowercase();
        if stderr.contains("not a git repository") {
            return Ok(GitDiffResult {
                cwd: canon_cwd.to_string_lossy().into_owned(),
                files: Vec::new(),
                added: 0,
                removed: 0,
                elapsed_ms: elapsed_ms_rounded(start),
                truncated: false,
            });
        }
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&diff_out.stderr).trim()
        ));
    }

    let raw_bytes = if diff_out.stdout_truncated {
        match diff_out.stdout.iter().rposition(|&b| b == b'\n') {
            Some(pos) => &diff_out.stdout[..=pos],
            None => &diff_out.stdout[..],
        }
    } else {
        &diff_out.stdout[..]
    };
    let diff_text = String::from_utf8_lossy(raw_bytes);
    let mut files = parse_unified_diff(&diff_text);
    let mut truncated = diff_out.stdout_truncated;
    if files.len() > MAX_DIFF_FILES {
        files.truncate(MAX_DIFF_FILES);
        truncated = true;
    }

    // Include untracked files when not strictly requesting staged-only diff.
    if params.staged != Some(true) {
        let repo_root = target
            .as_ref()
            .map(|t| t.repo_root.clone())
            .unwrap_or_else(|| git_toplevel(&canon_cwd).unwrap_or_else(|| canon_cwd.clone()));
        let mut ls_args = vec![
            "ls-files",
            "--others",
            "--exclude-standard",
            "--full-name",
            "-z",
        ];
        if let Some(fp) = safe_file_spec {
            ls_args.push("--");
            ls_args.push(fp);
        }
        if let Ok(untracked_out) = run_git(git_dir, &ls_args) {
            if untracked_out.status.success() {
                let mut seen: std::collections::HashSet<String> =
                    files.iter().map(|f| f.path.clone()).collect();
                for tok in untracked_out
                    .stdout
                    .split(|&b| b == 0)
                    .take(MAX_UNTRACKED_DIFF_FILES)
                {
                    if tok.is_empty() {
                        continue;
                    }
                    let rel = String::from_utf8_lossy(tok).into_owned();
                    if seen.contains(&rel) {
                        continue;
                    }
                    if let Some(df) = build_untracked_diff_file(&repo_root, &rel) {
                        seen.insert(rel);
                        files.push(df);
                    }
                }
            }
        }
    }

    let added = files.iter().map(|f| f.added).sum();
    let removed = files.iter().map(|f| f.removed).sum();

    Ok(GitDiffResult {
        cwd: canon_cwd.to_string_lossy().into_owned(),
        files,
        added,
        removed,
        elapsed_ms: elapsed_ms_rounded(start),
        truncated,
    })
}

fn worktree_dirty_count(wt_path: &Path) -> (bool, usize) {
    if !wt_path.is_dir() {
        return (false, 0);
    }
    let Ok(out) = run_git(wt_path, &["status", "--porcelain", "-z", "-uall"]) else {
        return (false, 0);
    };
    if !out.status.success() {
        return (false, 0);
    }
    let tokens: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < tokens.len() {
        let tok = tokens[i];
        i += 1;
        if tok.is_empty() {
            continue;
        }
        count += 1;
        // Rename/copy entries (`R ` or `C `) have an extra NUL-separated orig path.
        if tok.len() >= 2 && (tok[0] == b'R' || tok[0] == b'C') && i < tokens.len() {
            i += 1;
        }
    }
    (count > 0, count)
}

/// List all git worktrees with branch, head, lock/prunable flags, and dirty counts.
pub fn git_worktrees(params: GitCwdParams) -> Result<Vec<GitWorktreeInfo>, String> {
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let out = run_git(&canon_cwd, &["worktree", "list", "--porcelain", "-z"])?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).to_lowercase();
        if stderr.contains("not a git repository") {
            return Ok(Vec::new());
        }
        return Err(format!(
            "git worktree list failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    let mut list = Vec::new();
    let mut cur_path: Option<String> = None;
    let mut cur_head = String::new();
    let mut cur_branch = String::new();
    let mut cur_bare = false;
    let mut cur_locked = false;
    let mut cur_prunable = false;

    let flush = |idx: usize,
                 path_opt: &mut Option<String>,
                 head: &mut String,
                 branch: &mut String,
                 bare: &mut bool,
                 locked: &mut bool,
                 prunable: &mut bool,
                 out_list: &mut Vec<GitWorktreeInfo>| {
        if let Some(raw_p) = path_opt.take() {
            let p_buf = PathBuf::from(&raw_p);
            let display_path = path_guard::canonical_path(&p_buf)
                .unwrap_or_else(|_| path_guard::strip_windows_verbatim(&p_buf));
            let (dirty, changed_count) = if !*bare && !*prunable {
                worktree_dirty_count(&display_path)
            } else {
                (false, 0)
            };

            out_list.push(GitWorktreeInfo {
                path: display_path.to_string_lossy().into_owned(),
                branch: if branch.is_empty() {
                    "(detached)".to_string()
                } else {
                    std::mem::take(branch)
                },
                head: std::mem::take(head),
                is_main: idx == 0,
                bare: *bare,
                locked: *locked,
                prunable: *prunable,
                dirty,
                changed_count,
            });
            *bare = false;
            *locked = false;
            *prunable = false;
        }
    };

    for tok in out.stdout.split(|&b| b == 0) {
        if tok.is_empty() {
            let idx = list.len();
            flush(
                idx,
                &mut cur_path,
                &mut cur_head,
                &mut cur_branch,
                &mut cur_bare,
                &mut cur_locked,
                &mut cur_prunable,
                &mut list,
            );
            continue;
        }

        let line = String::from_utf8_lossy(tok);
        if let Some(p) = line.strip_prefix("worktree ") {
            cur_path = Some(p.to_string());
        } else if let Some(h) = line.strip_prefix("HEAD ") {
            cur_head = h.to_string();
        } else if let Some(b) = line.strip_prefix("branch ") {
            cur_branch = b.strip_prefix("refs/heads/").unwrap_or(b).to_string();
        } else if line == "detached" {
            cur_branch = "(detached)".to_string();
        } else if line == "bare" {
            cur_bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            cur_locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            cur_prunable = true;
        }
    }

    let idx = list.len();
    flush(
        idx,
        &mut cur_path,
        &mut cur_head,
        &mut cur_branch,
        &mut cur_bare,
        &mut cur_locked,
        &mut cur_prunable,
        &mut list,
    );

    Ok(list)
}

fn sanitize_branch_for_dir(branch: &str) -> String {
    let cleaned: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect();
    cleaned.trim_matches('.').trim_matches('-').to_string()
}

static WORKTREE_MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static REPO_WRITE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn worktree_mutation_lock() -> &'static Mutex<()> {
    WORKTREE_MUTATION_LOCK.get_or_init(|| Mutex::new(()))
}

fn normalize_repo_lock_key(repo_root: &Path) -> PathBuf {
    let canon = path_guard::canonical_path(repo_root)
        .unwrap_or_else(|_| path_guard::strip_windows_verbatim(repo_root));
    #[cfg(windows)]
    {
        PathBuf::from(canon.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        canon
    }
}

fn repo_write_lock(repo_root: &Path) -> Arc<Mutex<()>> {
    let key = normalize_repo_lock_key(repo_root);
    let table = REPO_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = table.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

/// Create a new git worktree and optionally sync `.worktreeinclude` files.
pub fn git_worktree_create(
    params: GitWorktreeCreateParams,
) -> Result<GitWorktreeCreateResult, String> {
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let branch = params.branch.trim();
    if branch.is_empty()
        || branch.contains('\0')
        || branch.contains("..")
        || branch.starts_with('-')
    {
        return Err(format!("Invalid branch name: '{}'", params.branch));
    }

    run_git_checked(&canon_cwd, &["check-ref-format", "--branch", branch])?;

    let main_root = git_toplevel(&canon_cwd).unwrap_or_else(|| canon_cwd.clone());
    let parent_dir = main_root
        .parent()
        .ok_or_else(|| "Cannot determine parent directory for worktree".to_string())?;
    let repo_name = main_root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "repo".to_string());

    let folder_name = if let Some(ref dn) = params.dir_name {
        path_guard::validate_single_dir_name(dn)?
    } else {
        let slug = sanitize_branch_for_dir(branch);
        if slug.is_empty() {
            return Err("Unable to derive worktree directory name from branch".to_string());
        }
        format!("{}-wt-{}", repo_name, slug)
    };

    let target_path = parent_dir.join(&folder_name);
    {
        let _guard = worktree_mutation_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if target_path.exists() {
            return Err(format!(
                "Target worktree path already exists: {}",
                target_path.display()
            ));
        }

        let ref_name = format!("refs/heads/{}", branch);
        let branch_exists = run_git(&main_root, &["show-ref", "--verify", "--quiet", &ref_name])
            .map(|o| o.status.success())
            .unwrap_or(false);

        let target_str = target_path.to_string_lossy().into_owned();
        if branch_exists {
            run_git_checked(&main_root, &["worktree", "add", &target_str, branch])?;
        } else {
            run_git_checked(&main_root, &["worktree", "add", "-b", branch, &target_str])?;
        }
    }

    let canon_target = path_guard::canonical_path(&target_path)
        .unwrap_or_else(|_| path_guard::strip_windows_verbatim(&target_path));

    let (copied_includes, skipped_includes) = if params.include_sync.unwrap_or(true) {
        path_guard::sync_worktree_includes(&main_root, &canon_target)?
    } else {
        (Vec::new(), Vec::new())
    };

    Ok(GitWorktreeCreateResult {
        ok: true,
        path: canon_target.to_string_lossy().into_owned(),
        branch: branch.to_string(),
        copied_includes,
        skipped_includes,
    })
}

/// Remove a non-main git worktree registered under the repository.
pub fn git_worktree_remove(params: GitWorktreeRemoveParams) -> Result<OkResult, String> {
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    if params.worktree_path.contains('\0') || params.worktree_path.trim().is_empty() {
        return Err("Invalid worktreePath".to_string());
    }

    let req_path = Path::new(&params.worktree_path);
    let req_norm = path_guard::canonical_path(req_path)
        .unwrap_or_else(|_| path_guard::strip_windows_verbatim(req_path));

    {
        let _guard = worktree_mutation_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let existing = git_worktrees(GitCwdParams {
            cwd: canon_cwd.to_string_lossy().into_owned(),
        })?;

        let matched = existing.into_iter().find(|wt| {
            let wt_p = Path::new(&wt.path);
            #[cfg(windows)]
            {
                let norm = |p: &Path| {
                    let mut s = p.to_string_lossy().replace('/', r"\").to_ascii_lowercase();
                    while s.len() > 3 && s.ends_with('\\') {
                        s.pop();
                    }
                    s
                };
                norm(wt_p) == norm(&req_norm)
            }
            #[cfg(not(windows))]
            {
                wt_p == req_norm
            }
        });

        let wt = matched.ok_or_else(|| {
            format!(
                "Path is not a registered git worktree: {}",
                params.worktree_path
            )
        })?;
        if wt.is_main {
            return Err("Cannot remove the main git worktree".to_string());
        }

        let mut args = vec!["worktree", "remove"];
        if params.force.unwrap_or(false) {
            args.push("--force");
        }
        args.push("--");
        args.push(&wt.path);

        run_git_checked(&canon_cwd, &args)?;
    }
    Ok(OkResult { ok: true })
}

/// Discard uncommitted changes for a file inside the repository sandbox.
pub fn git_discard(params: GitDiscardParams) -> Result<OkResult, String> {
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let resolved = resolve_git_target_paths(&canon_cwd, &params.file_path)?;
    let repo_lock = repo_write_lock(&resolved.repo_root);
    let _write_guard = repo_lock.lock().unwrap_or_else(|e| e.into_inner());

    let head_spec = format!("HEAD:{}", resolved.repo_rel_slash);
    let in_head = run_git(&resolved.repo_root, &["cat-file", "-e", &head_spec])
        .map(|o| o.status.success())
        .unwrap_or(false);

    if in_head {
        if let Ok(meta) = fs::symlink_metadata(&resolved.safe_leaf_path) {
            if path_guard::is_symlink_or_reparse(&meta) {
                let _ = path_guard::remove_unfollowed_entry(&resolved.safe_leaf_path, false);
            }
        }
        let _ = run_git(
            &resolved.repo_root,
            &["reset", "-q", "HEAD", "--", &resolved.repo_rel_slash],
        );
        run_git_checked(
            &resolved.repo_root,
            &["checkout", "--", &resolved.repo_rel_slash],
        )?;
        return Ok(OkResult { ok: true });
    }

    let in_index = run_git(
        &resolved.repo_root,
        &[
            "ls-files",
            "--error-unmatch",
            "--",
            &resolved.repo_rel_slash,
        ],
    )
    .map(|o| o.status.success())
    .unwrap_or(false);

    if in_index {
        if let Ok(meta) = fs::symlink_metadata(&resolved.safe_leaf_path) {
            if path_guard::is_symlink_or_reparse(&meta) {
                let _ = path_guard::remove_unfollowed_entry(&resolved.safe_leaf_path, false);
            }
        }
        run_git_checked(
            &resolved.repo_root,
            &["rm", "-f", "--", &resolved.repo_rel_slash],
        )?;
        return Ok(OkResult { ok: true });
    }

    // Untracked path: remove safely without ever following leaf symlinks or junctions.
    path_guard::remove_unfollowed_entry(&resolved.safe_leaf_path, true)?;
    Ok(OkResult { ok: true })
}

fn run_git_apply(repo_root: &Path, extra_flags: &[&str], patch: &[u8]) -> Result<(), String> {
    let mut args = Vec::with_capacity(extra_flags.len() + 2);
    args.push("apply");
    args.extend_from_slice(extra_flags);
    args.push("-");
    let out = run_git_with_stdin(repo_root, &args, patch)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("git {:?} failed: {}", args, detail));
    }
    Ok(())
}

fn run_git_apply_reverse(
    repo_root: &Path,
    extra_flag: Option<&str>,
    patch: &[u8],
) -> Result<(), String> {
    let mut flags = vec!["--reverse", "--whitespace=nowarn"];
    if let Some(flag) = extra_flag {
        flags.push(flag);
    }
    run_git_apply(repo_root, &flags, patch)
}

fn reject_if_symlink_leaf(safe_leaf_path: &Path, op_label: &str) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(safe_leaf_path) {
        if path_guard::is_symlink_or_reparse(&meta) {
            return Err(format!(
                "Hunk-level {} is not supported for symbolic links",
                op_label
            ));
        }
    }
    Ok(())
}

fn ensure_tracked_in_head(repo_root: &Path, rel_slash: &str, op_label: &str) -> Result<(), String> {
    let has_head = run_git(repo_root, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !has_head {
        return Err(format!(
            "Hunk-level {} is only supported for modified tracked text files",
            op_label
        ));
    }

    let tracked_out = run_git(
        repo_root,
        &["ls-tree", "-r", "--name-only", "HEAD", "--", rel_slash],
    )?;
    if !tracked_out.status.success()
        || String::from_utf8_lossy(&tracked_out.stdout)
            .trim()
            .is_empty()
    {
        return Err(format!(
            "Hunk-level {} is only supported for modified tracked text files",
            op_label
        ));
    }
    Ok(())
}

fn ensure_tracked_in_index(
    repo_root: &Path,
    rel_slash: &str,
    op_label: &str,
) -> Result<(), String> {
    let tracked_out = run_git(repo_root, &["ls-files", "--error-unmatch", "--", rel_slash])?;
    if !tracked_out.status.success()
        || String::from_utf8_lossy(&tracked_out.stdout)
            .trim()
            .is_empty()
    {
        return Err(format!(
            "Hunk-level {} is only supported for modified tracked text files",
            op_label
        ));
    }
    Ok(())
}

fn is_symlink_index_header_line(line: &[u8]) -> bool {
    if !line.starts_with(b"index ") {
        return false;
    }
    let trimmed = line.trim_ascii_end();
    trimmed.ends_with(b" 120000")
}

fn validate_hunk_diff_header(raw_diff: &[u8], op_label: &str) -> Result<(), String> {
    if raw_diff.is_empty() {
        return Err("No diff hunks available for this file".to_string());
    }
    for line in raw_diff.split_inclusive(|&b| b == b'\n') {
        if line.starts_with(b"@@ ") {
            break;
        }
        if line.starts_with(b"Binary files ") || line.starts_with(b"GIT binary patch") {
            return Err(format!(
                "Hunk-level {} is not supported for binary files",
                op_label
            ));
        }
        if line.starts_with(b"new file mode ")
            || line.starts_with(b"deleted file mode ")
            || line.starts_with(b"rename from ")
            || line.starts_with(b"old mode 120000")
            || line.starts_with(b"new mode 120000")
            || is_symlink_index_header_line(line)
        {
            return Err(format!(
                "Hunk-level {} is only supported for modified tracked text files",
                op_label
            ));
        }
    }
    Ok(())
}

fn hunk_old_boundary_interval(old_start: usize, old_count: usize) -> (usize, usize) {
    if old_count > 0 {
        let start = old_start.saturating_sub(1);
        (start, start.saturating_add(old_count))
    } else {
        (old_start, old_start)
    }
}

fn hunk_intervals_overlap(a: (usize, usize), b: (usize, usize)) -> bool {
    a.0 <= b.1 && b.0 <= a.1
}

fn hunk_is_unstaged_only(repo_root: &Path, rel_slash: &str, patch: &[u8]) -> bool {
    let patch_text = String::from_utf8_lossy(patch);
    let Some((t_old_start, t_old_count, _, _)) = patch_text.lines().find_map(parse_hunk_header)
    else {
        return false;
    };
    let target_interval = hunk_old_boundary_interval(t_old_start, t_old_count);
    let Ok(staged_out) = run_git_checked(
        repo_root,
        &[
            "diff",
            "--cached",
            "--unified=0",
            "--no-color",
            "--no-ext-diff",
            "--",
            rel_slash,
        ],
    ) else {
        return false;
    };
    let staged_text = String::from_utf8_lossy(&staged_out.stdout);
    let mut saw_staged_hunk = false;
    for line in staged_text.lines() {
        if let Some((s_old_start, s_old_count, _, _)) = parse_hunk_header(line) {
            saw_staged_hunk = true;
            let staged_interval = hunk_old_boundary_interval(s_old_start, s_old_count);
            if hunk_intervals_overlap(target_interval, staged_interval) {
                return false;
            }
        }
    }
    saw_staged_hunk
}

/// Discard uncommitted changes for a single diff hunk in a tracked text file inside the sandbox.
pub fn git_discard_hunk(params: GitDiscardHunkParams) -> Result<OkResult, String> {
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let resolved = resolve_git_target_paths(&canon_cwd, &params.file_path)?;
    let repo_lock = repo_write_lock(&resolved.repo_root);
    let _write_guard = repo_lock.lock().unwrap_or_else(|e| e.into_inner());
    reject_if_symlink_leaf(&resolved.safe_leaf_path, "discard")?;
    let repo_root = &resolved.repo_root;
    let rel_slash = &resolved.repo_rel_slash;

    ensure_tracked_in_head(repo_root, rel_slash, "discard")?;

    let mut diff_args: Vec<&str> = vec!["diff", "--unified=3", "--no-color", "--no-ext-diff"];
    match params.staged {
        Some(true) => diff_args.push("--cached"),
        Some(false) => {}
        None => diff_args.push("HEAD"),
    }
    diff_args.push("--");
    diff_args.push(rel_slash);

    let diff_out = run_git_checked(repo_root, &diff_args)?;
    validate_hunk_diff_header(&diff_out.stdout, "discard")?;
    let patch = extract_single_hunk_patch(
        &diff_out.stdout,
        params.hunk_index,
        params.old_start,
        params.new_start,
    )?;

    match params.staged {
        Some(true) => run_git_apply_reverse(repo_root, Some("--cached"), &patch)?,
        Some(false) => run_git_apply_reverse(repo_root, None, &patch)?,
        None => {
            let has_staged = run_git(repo_root, &["diff", "--cached", "--quiet", "--", rel_slash])
                .map(|o| !o.status.success())
                .unwrap_or(false);
            if has_staged {
                if let Err(index_err) = run_git_apply_reverse(repo_root, Some("--index"), &patch) {
                    if hunk_is_unstaged_only(repo_root, rel_slash, &patch) {
                        run_git_apply_reverse(repo_root, None, &patch)?;
                    } else {
                        return Err(format!(
                            "Cannot discard hunk across index and working tree because staged and unstaged changes diverge on this hunk (discard staged/unstaged separately): {}",
                            index_err
                        ));
                    }
                }
            } else {
                run_git_apply_reverse(repo_root, None, &patch)?;
            }
        }
    }

    Ok(OkResult { ok: true })
}

/// Stage (`staged=false`) or unstage (`staged=true`) a single diff hunk in a tracked text file.
pub fn git_stage_hunk(params: GitStageHunkParams) -> Result<OkResult, String> {
    let unstage = params.staged.unwrap_or(false);
    let op_label = if unstage { "unstage" } else { "stage" };
    let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
    let resolved = resolve_git_target_paths(&canon_cwd, &params.file_path)?;
    let repo_lock = repo_write_lock(&resolved.repo_root);
    let _write_guard = repo_lock.lock().unwrap_or_else(|e| e.into_inner());
    reject_if_symlink_leaf(&resolved.safe_leaf_path, op_label)?;
    let repo_root = &resolved.repo_root;
    let rel_slash = &resolved.repo_rel_slash;

    if unstage {
        ensure_tracked_in_head(repo_root, rel_slash, op_label)?;
    } else {
        ensure_tracked_in_index(repo_root, rel_slash, op_label)?;
    }

    let mut diff_args: Vec<&str> = vec!["diff", "--unified=3", "--no-color", "--no-ext-diff"];
    if unstage {
        diff_args.push("--cached");
    }
    diff_args.push("--");
    diff_args.push(rel_slash);

    let diff_out = run_git_checked(repo_root, &diff_args)?;
    validate_hunk_diff_header(&diff_out.stdout, op_label)?;
    let patch = extract_single_hunk_patch(
        &diff_out.stdout,
        params.hunk_index,
        params.old_start,
        params.new_start,
    )?;

    if unstage {
        run_git_apply(
            repo_root,
            &[
                "--cached",
                "--reverse",
                "--recount",
                "--unidiff-zero",
                "--whitespace=nowarn",
            ],
            &patch,
        )?;
    } else {
        run_git_apply(
            repo_root,
            &[
                "--cached",
                "--recount",
                "--unidiff-zero",
                "--whitespace=nowarn",
            ],
            &patch,
        )?;
    }

    Ok(OkResult { ok: true })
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
    fn parses_unified_diff_hunks_with_exact_old_and_new_lines() {
        let sample = "\
diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,4 +10,5 @@ export function demo() {
   const a = 1;
-  const b = 2;
+  const b = 20;
+  const c = 30;
   return a + b;
 }
diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/assets/logo.png differ
diff --git a/old name.txt b/new name.txt
similarity index 100%
rename from old name.txt
rename to new name.txt
";

        let files = parse_unified_diff(sample);
        assert_eq!(files.len(), 3);

        let f0 = &files[0];
        assert_eq!(f0.path, "src/app.ts");
        assert_eq!(f0.status, "modified");
        assert_eq!(f0.added, 2);
        assert_eq!(f0.removed, 1);
        assert!(!f0.binary);
        assert_eq!(f0.hunks.len(), 1);

        let h0 = &f0.hunks[0];
        assert_eq!(h0.old_start, 10);
        assert_eq!(h0.old_lines, 4);
        assert_eq!(h0.new_start, 10);
        assert_eq!(h0.new_lines, 5);
        assert_eq!(h0.lines.len(), 6);

        assert_eq!(h0.lines[0].line_type, "context");
        assert_eq!(h0.lines[0].old_line, Some(10));
        assert_eq!(h0.lines[0].new_line, Some(10));

        assert_eq!(h0.lines[1].line_type, "del");
        assert_eq!(h0.lines[1].old_line, Some(11));
        assert_eq!(h0.lines[1].new_line, None);
        assert_eq!(h0.lines[1].content, "  const b = 2;");

        assert_eq!(h0.lines[2].line_type, "add");
        assert_eq!(h0.lines[2].old_line, None);
        assert_eq!(h0.lines[2].new_line, Some(11));
        assert_eq!(h0.lines[2].content, "  const b = 20;");

        assert_eq!(h0.lines[3].line_type, "add");
        assert_eq!(h0.lines[3].old_line, None);
        assert_eq!(h0.lines[3].new_line, Some(12));

        assert_eq!(h0.lines[4].line_type, "context");
        assert_eq!(h0.lines[4].old_line, Some(12));
        assert_eq!(h0.lines[4].new_line, Some(13));

        let f1 = &files[1];
        assert_eq!(f1.path, "assets/logo.png");
        assert_eq!(f1.status, "added");
        assert!(f1.binary);

        let f2 = &files[2];
        assert_eq!(f2.status, "renamed");
        assert_eq!(f2.old_path.as_deref(), Some("old name.txt"));
        assert_eq!(f2.path, "new name.txt");
    }

    #[test]
    fn parses_single_line_hunk_omitted_counts_and_no_newline_marker() {
        let sample = "\
diff --git a/single.txt b/single.txt
--- a/single.txt
+++ b/single.txt
@@ -1 +1,2 @@
-old
\\ No newline at end of file
+new
+extra
";
        let files = parse_unified_diff(sample);
        assert_eq!(files.len(), 1);
        let h = &files[0].hunks[0];
        assert_eq!(h.old_start, 1);
        assert_eq!(h.old_lines, 1);
        assert_eq!(h.new_start, 1);
        assert_eq!(h.new_lines, 2);
        assert_eq!(h.lines.len(), 3);
        assert_eq!(h.lines[0].old_line, Some(1));
        assert_eq!(h.lines[1].new_line, Some(1));
        assert_eq!(h.lines[2].new_line, Some(2));
    }

    #[test]
    fn git_status_diff_worktrees_and_discard_end_to_end() {
        let guard = TempDirGuard::new("equaxis-git-e2e");
        let repo = &guard.path;

        run_git_checked(repo, &["init", "-b", "main"]).unwrap();
        run_git_checked(repo, &["config", "user.email", "test@equaxis.dev"]).unwrap();
        run_git_checked(repo, &["config", "user.name", "Equaxis Test"]).unwrap();
        run_git_checked(repo, &["config", "core.autocrlf", "false"]).unwrap();

        fs::write(repo.join(".gitignore"), ".env\n").unwrap();
        fs::write(repo.join(".worktreeinclude"), ".env\n").unwrap();
        fs::write(repo.join("hello.txt"), "line1\nline2\n").unwrap();
        run_git_checked(repo, &["add", "."]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init"]).unwrap();

        // Create gitignored .env + modify tracked file + add untracked file
        fs::write(repo.join(".env"), "SECRET=abc\n").unwrap();
        fs::write(repo.join("hello.txt"), "line1\nline2-edited\nline3\n").unwrap();
        fs::write(repo.join("untracked.txt"), "u1\nu2\n").unwrap();

        let status = git_status(GitCwdParams {
            cwd: repo.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert!(status.is_repo);
        assert_eq!(status.branch, "main");
        assert!(status.dirty);
        assert!(status.added >= 4);
        assert_eq!(status.removed, 1);

        let diff = git_diff(GitDiffParams {
            cwd: repo.to_string_lossy().into_owned(),
            file_path: None,
            staged: None,
        })
        .unwrap();
        assert_eq!(diff.files.len(), 2);

        // Create worktree and verify .worktreeinclude sync + removal
        let wt_res = git_worktree_create(GitWorktreeCreateParams {
            cwd: repo.to_string_lossy().into_owned(),
            branch: "feat/wt-test".to_string(),
            dir_name: Some(format!("wt-{}", Uuid::new_v4())),
            include_sync: Some(true),
        })
        .unwrap();
        assert!(wt_res.ok);
        assert_eq!(wt_res.copied_includes, vec![".env".to_string()]);
        assert_eq!(
            fs::read_to_string(Path::new(&wt_res.path).join(".env")).unwrap(),
            "SECRET=abc\n"
        );

        let wts = git_worktrees(GitCwdParams {
            cwd: repo.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert_eq!(wts.len(), 2);

        let rm_res = git_worktree_remove(GitWorktreeRemoveParams {
            cwd: repo.to_string_lossy().into_owned(),
            worktree_path: wt_res.path.clone(),
            force: Some(true),
        })
        .unwrap();
        assert!(rm_res.ok);

        // Discard modified and untracked files
        git_discard(GitDiscardParams {
            cwd: repo.to_string_lossy().into_owned(),
            file_path: "hello.txt".to_string(),
        })
        .unwrap();
        git_discard(GitDiscardParams {
            cwd: repo.to_string_lossy().into_owned(),
            file_path: "untracked.txt".to_string(),
        })
        .unwrap();

        let clean_status = git_status(GitCwdParams {
            cwd: repo.to_string_lossy().into_owned(),
        })
        .unwrap();
        assert!(!clean_status.dirty);
    }

    fn init_temp_git_repo(prefix: &str) -> TempDirGuard {
        let guard = TempDirGuard::new(prefix);
        run_git_checked(&guard.path, &["init", "-b", "main"]).unwrap();
        run_git_checked(&guard.path, &["config", "user.email", "test@equaxis.dev"]).unwrap();
        run_git_checked(&guard.path, &["config", "user.name", "Equaxis Test"]).unwrap();
        run_git_checked(&guard.path, &["config", "core.autocrlf", "false"]).unwrap();
        guard
    }

    #[test]
    fn git_discard_hunk_reverts_target_hunk_preserves_other_and_rejects_stale() {
        let guard = init_temp_git_repo("equaxis-hunk-revert");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let original_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let original = format!("{}\n", original_lines.join("\n"));
        fs::write(repo.join("multi.txt"), &original).unwrap();
        run_git_checked(repo, &["add", "multi.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init multi"]).unwrap();

        let mut modified_lines = original_lines.clone();
        modified_lines[1] = "line 2 edited".to_string();
        modified_lines[27] = "line 28 edited".to_string();
        let modified = format!("{}\n", modified_lines.join("\n"));
        fs::write(repo.join("multi.txt"), &modified).unwrap();

        let diff0 = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(diff0.files.len(), 1);
        assert_eq!(diff0.files[0].hunks.len(), 2);

        // Stale offsets must be rejected without modifying working tree
        let h1 = &diff0.files[0].hunks[1];
        let stale_err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start + 5),
            new_start: Some(h1.new_start),
            staged: None,
        })
        .unwrap_err();
        assert!(stale_err.contains("no longer matches"));
        assert_eq!(
            fs::read_to_string(repo.join("multi.txt")).unwrap(),
            modified
        );

        // Revert only hunk 1; hunk 0 must remain untouched
        git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start),
            new_start: Some(h1.new_start),
            staged: None,
        })
        .unwrap();
        let after_first = fs::read_to_string(repo.join("multi.txt")).unwrap();
        assert!(after_first.contains("line 2 edited"));
        assert!(!after_first.contains("line 28 edited"));

        // Revert remaining hunk 0 cleanly back to HEAD
        let diff1 = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(diff1.files[0].hunks.len(), 1);
        let h0 = &diff1.files[0].hunks[0];
        git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 0,
            old_start: Some(h0.old_start),
            new_start: Some(h0.new_start),
            staged: None,
        })
        .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("multi.txt")).unwrap(),
            original
        );
        assert!(!git_status(GitCwdParams { cwd: cwd_str }).unwrap().dirty);
    }

    #[test]
    fn git_discard_hunk_reverts_staged_hunk_and_preserves_crlf_and_blocks_invalid() {
        let guard = init_temp_git_repo("equaxis-hunk-edge");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let crlf_base = (1..=26)
            .map(|n| format!("row {}", n))
            .collect::<Vec<_>>()
            .join("\r\n")
            + "\r\n";
        fs::write(repo.join("crlf.txt"), crlf_base.as_bytes()).unwrap();
        fs::write(repo.join("untracked.txt"), "brand new\n").unwrap();
        run_git_checked(repo, &["add", "crlf.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init crlf"]).unwrap();

        let mut crlf_rows: Vec<String> = (1..=26).map(|n| format!("row {}", n)).collect();
        crlf_rows[0] = "row 1 staged".to_string();
        crlf_rows[24] = "row 25 staged".to_string();
        let crlf_edited = crlf_rows.join("\r\n") + "\r\n";
        fs::write(repo.join("crlf.txt"), crlf_edited.as_bytes()).unwrap();
        run_git_checked(repo, &["add", "crlf.txt"]).unwrap();

        let diff = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("crlf.txt".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(diff.files[0].hunks.len(), 2);

        // Revert staged hunk 1 via default staged=None (--index path) while keeping hunk 0 and CRLF intact
        git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "crlf.txt".to_string(),
            hunk_index: 1,
            old_start: Some(diff.files[0].hunks[1].old_start),
            new_start: Some(diff.files[0].hunks[1].new_start),
            staged: None,
        })
        .unwrap();

        let raw_after = fs::read_to_string(repo.join("crlf.txt")).unwrap();
        assert!(raw_after.contains("row 1 staged\r\n"));
        assert!(raw_after.contains("row 25\r\n"));
        assert!(!raw_after.contains("row 25 staged"));
        assert_eq!(
            raw_after.matches('\r').count(),
            raw_after.matches('\n').count()
        );

        // Reject traversal & untracked file
        let trav = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "../escape.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: None,
        });
        assert!(trav.is_err());

        let untracked = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str,
            file_path: "untracked.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: None,
        })
        .unwrap_err();
        assert!(untracked.contains("tracked text files"));
    }

    #[test]
    fn git_worktree_create_and_remove_serialize_concurrent_calls() {
        let guard = TempDirGuard::new("equaxis-wt-race");
        let repo = guard.path.join("main-repo");
        fs::create_dir_all(&repo).unwrap();

        run_git_checked(&repo, &["init", "-b", "main"]).unwrap();
        run_git_checked(&repo, &["config", "user.email", "test@equaxis.dev"]).unwrap();
        run_git_checked(&repo, &["config", "user.name", "Equaxis Test"]).unwrap();
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git_checked(&repo, &["add", "."]).unwrap();
        run_git_checked(&repo, &["commit", "-m", "init"]).unwrap();

        let cwd_str = repo.to_string_lossy().into_owned();
        let handles: Vec<_> = (1..=5)
            .map(|i| {
                let cwd = cwd_str.clone();
                std::thread::spawn(move || {
                    git_worktree_create(GitWorktreeCreateParams {
                        cwd,
                        branch: format!("feat/race-{}", i),
                        dir_name: None,
                        include_sync: Some(false),
                    })
                })
            })
            .collect();

        let mut created_paths = Vec::with_capacity(5);
        for h in handles {
            let res = h
                .join()
                .unwrap()
                .expect("concurrent git_worktree_create must succeed");
            assert!(res.ok);
            created_paths.push(res.path);
        }
        let unique: std::collections::HashSet<_> = created_paths.iter().collect();
        assert_eq!(unique.len(), 5);

        let rm_handles: Vec<_> = created_paths
            .into_iter()
            .map(|wt_path| {
                let cwd = cwd_str.clone();
                std::thread::spawn(move || {
                    git_worktree_remove(GitWorktreeRemoveParams {
                        cwd,
                        worktree_path: wt_path,
                        force: Some(true),
                    })
                })
            })
            .collect();
        for h in rm_handles {
            let res = h
                .join()
                .unwrap()
                .expect("concurrent git_worktree_remove must succeed");
            assert!(res.ok);
        }

        let remaining = git_worktrees(GitCwdParams { cwd: cwd_str }).unwrap();
        assert_eq!(remaining.len(), 1);
    }

    #[test]
    fn git_discard_untracked_symlink_and_junction_does_not_delete_targets() {
        let guard = init_temp_git_repo("equaxis-git-symlink-discard");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let protected = repo.join("protected_src");
        fs::create_dir_all(&protected).unwrap();
        let important = protected.join("important.ts");
        fs::write(&important, "export const safe = true;\n").unwrap();
        run_git_checked(repo, &["add", "."]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init"]).unwrap();

        #[cfg(windows)]
        {
            let junc = repo.join("tmp_junc");
            let mk = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&junc)
                .arg(&protected)
                .output()
                .unwrap();
            if mk.status.success() {
                git_discard(GitDiscardParams {
                    cwd: cwd_str.clone(),
                    file_path: "tmp_junc".to_string(),
                })
                .expect("discard junction");
                assert!(
                    fs::symlink_metadata(&junc).is_err(),
                    "junction must be removed"
                );
                assert!(
                    important.is_file(),
                    "protected_src/important.ts must survive"
                );
            }
        }

        let dir_link = repo.join("tmp_dir_link");
        #[cfg(unix)]
        let dir_linked = std::os::unix::fs::symlink(&protected, &dir_link).is_ok();
        #[cfg(windows)]
        let dir_linked = std::os::windows::fs::symlink_dir(&protected, &dir_link).is_ok();
        if dir_linked {
            git_discard(GitDiscardParams {
                cwd: cwd_str.clone(),
                file_path: "tmp_dir_link".to_string(),
            })
            .expect("discard dir symlink");
            assert!(fs::symlink_metadata(&dir_link).is_err());
            assert!(important.is_file());
        }

        let file_link = repo.join("tmp_file_link");
        #[cfg(unix)]
        let file_linked = std::os::unix::fs::symlink(&important, &file_link).is_ok();
        #[cfg(windows)]
        let file_linked = std::os::windows::fs::symlink_file(&important, &file_link).is_ok();
        if file_linked {
            git_discard(GitDiscardParams {
                cwd: cwd_str,
                file_path: "tmp_file_link".to_string(),
            })
            .expect("discard file symlink");
            assert!(fs::symlink_metadata(&file_link).is_err());
            assert!(important.is_file());
        }
    }

    #[test]
    fn git_diff_large_output_truncates_cleanly_without_broken_pipe() {
        let guard = init_temp_git_repo("equaxis-git-large-diff");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        fs::write(repo.join("big.txt"), "seed\n").unwrap();
        run_git_checked(repo, &["add", "big.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init"]).unwrap();

        // Write >8 MiB content so real git diff exceeds MAX_GIT_OUTPUT_BYTES and triggers pipe truncation.
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
        let payload = line.repeat(140_000); // ~9.1 MiB
        assert!(payload.len() > MAX_GIT_OUTPUT_BYTES);
        fs::write(repo.join("big.txt"), payload).unwrap();

        let res = git_diff(GitDiffParams {
            cwd: cwd_str,
            file_path: None,
            staged: None,
        })
        .expect("large >8 MiB git_diff must return truncated result instead of BrokenPipe error");
        assert!(res.truncated, "expected truncated=true for >8 MiB diff");
        assert!(!res.files.is_empty());
    }

    #[test]
    fn git_diff_discard_and_hunk_work_in_monorepo_subdirectory() {
        let guard = init_temp_git_repo("equaxis-git-monorepo");
        let repo = &guard.path;
        let app_dir = repo.join("packages").join("app");
        let other_dir = repo.join("packages").join("other");
        fs::create_dir_all(app_dir.join("src")).unwrap();
        fs::create_dir_all(&other_dir).unwrap();

        let base_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let base = format!("{}\n", base_lines.join("\n"));
        fs::write(app_dir.join("src/index.ts"), &base).unwrap();
        fs::write(other_dir.join("secret.ts"), "keep\n").unwrap();
        run_git_checked(repo, &["add", "."]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init monorepo"]).unwrap();

        let mut mod_lines = base_lines.clone();
        mod_lines[1] = "line 2 edited".to_string();
        mod_lines[27] = "line 28 edited".to_string();
        fs::write(
            app_dir.join("src/index.ts"),
            format!("{}\n", mod_lines.join("\n")),
        )
        .unwrap();
        fs::write(app_dir.join("src/untracked.ts"), "export const u = 1;\n").unwrap();
        fs::write(other_dir.join("secret.ts"), "modified-outside-subws\n").unwrap();

        let sub_cwd = app_dir.to_string_lossy().into_owned();
        let st = git_status(GitCwdParams {
            cwd: sub_cwd.clone(),
        })
        .unwrap();
        assert!(st
            .files
            .iter()
            .any(|f| f.path == "packages/app/src/index.ts"));
        assert!(st
            .files
            .iter()
            .any(|f| f.path == "packages/app/src/untracked.ts"));

        // git_diff with repo-root relative path from git_status
        let d_tracked = git_diff(GitDiffParams {
            cwd: sub_cwd.clone(),
            file_path: Some("packages/app/src/index.ts".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(d_tracked.files.len(), 1);
        assert_eq!(d_tracked.files[0].hunks.len(), 2);

        let d_untracked = git_diff(GitDiffParams {
            cwd: sub_cwd.clone(),
            file_path: Some("packages/app/src/untracked.ts".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(d_untracked.files.len(), 1);

        // git_discard_hunk with repo-root relative path
        let h1 = &d_tracked.files[0].hunks[1];
        git_discard_hunk(GitDiscardHunkParams {
            cwd: sub_cwd.clone(),
            file_path: "packages/app/src/index.ts".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start),
            new_start: Some(h1.new_start),
            staged: None,
        })
        .unwrap();
        let after_hunk = fs::read_to_string(app_dir.join("src/index.ts")).unwrap();
        assert!(after_hunk.contains("line 2 edited"));
        assert!(!after_hunk.contains("line 28 edited"));

        // git_discard with repo-root relative paths (tracked + untracked)
        git_discard(GitDiscardParams {
            cwd: sub_cwd.clone(),
            file_path: "packages/app/src/index.ts".to_string(),
        })
        .unwrap();
        assert_eq!(
            fs::read_to_string(app_dir.join("src/index.ts")).unwrap(),
            base
        );

        git_discard(GitDiscardParams {
            cwd: sub_cwd.clone(),
            file_path: "packages/app/src/untracked.ts".to_string(),
        })
        .unwrap();
        assert!(!app_dir.join("src/untracked.ts").exists());

        // Must NOT allow discarding sibling package outside sub_cwd
        let _ = git_discard(GitDiscardParams {
            cwd: sub_cwd,
            file_path: "packages/other/secret.ts".to_string(),
        });
        assert_eq!(
            fs::read_to_string(other_dir.join("secret.ts")).unwrap(),
            "modified-outside-subws\n"
        );
    }

    #[test]
    fn git_stage_hunk_stages_and_unstages_individual_hunks_and_rejects_stale() {
        let guard = init_temp_git_repo("equaxis-hunk-stage");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let original_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let original = format!("{}\n", original_lines.join("\n"));
        fs::write(repo.join("multi.txt"), &original).unwrap();
        run_git_checked(repo, &["add", "multi.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init multi"]).unwrap();

        let mut modified_lines = original_lines.clone();
        modified_lines[1] = "line 2 edited".to_string();
        modified_lines[27] = "line 28 edited".to_string();
        let modified = format!("{}\n", modified_lines.join("\n"));
        fs::write(repo.join("multi.txt"), &modified).unwrap();

        let unstaged0 = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(unstaged0.files.len(), 1);
        assert_eq!(unstaged0.files[0].hunks.len(), 2);

        // Stale oldStart must be rejected without touching index or working tree
        let h1 = &unstaged0.files[0].hunks[1];
        let stale_err = git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start + 7),
            new_start: Some(h1.new_start),
            staged: Some(false),
        })
        .unwrap_err();
        assert!(stale_err.contains("no longer matches"));
        let staged_empty = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert!(staged_empty.files.is_empty());
        assert_eq!(
            fs::read_to_string(repo.join("multi.txt")).unwrap(),
            modified
        );

        // Out-of-range hunkIndex must be rejected without polluting index
        let oob_err = git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 9,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(oob_err.contains("out of range"));

        // Stage ONLY hunk 1: index gets hunk 1, working tree keeps both, unstaged keeps hunk 0
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start),
            new_start: Some(h1.new_start),
            staged: Some(false),
        })
        .unwrap();

        let staged1 = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert_eq!(staged1.files.len(), 1);
        assert_eq!(staged1.files[0].hunks.len(), 1);
        assert!(staged1.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.line_type == "add" && l.content == "line 28 edited"));
        assert!(!staged1.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.content.contains("line 2 edited")));

        let unstaged1 = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(unstaged1.files.len(), 1);
        assert_eq!(unstaged1.files[0].hunks.len(), 1);
        assert!(unstaged1.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.line_type == "add" && l.content == "line 2 edited"));
        assert_eq!(
            fs::read_to_string(repo.join("multi.txt")).unwrap(),
            modified
        );

        // Stage remaining hunk 0 so both hunks are staged
        let rem_h0 = &unstaged1.files[0].hunks[0];
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 0,
            old_start: Some(rem_h0.old_start),
            new_start: Some(rem_h0.new_start),
            staged: Some(false),
        })
        .unwrap();
        let unstaged_empty = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert!(unstaged_empty.files.is_empty());

        let staged_both = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert_eq!(staged_both.files.len(), 1);
        assert_eq!(staged_both.files[0].hunks.len(), 2);

        // Partial unstage: unstage ONLY hunk 0, leaving hunk 1 staged and working tree intact
        let sh0 = &staged_both.files[0].hunks[0];
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "multi.txt".to_string(),
            hunk_index: 0,
            old_start: Some(sh0.old_start),
            new_start: Some(sh0.new_start),
            staged: Some(true),
        })
        .unwrap();

        let staged_after_unstage = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("multi.txt".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert_eq!(staged_after_unstage.files.len(), 1);
        assert_eq!(staged_after_unstage.files[0].hunks.len(), 1);
        assert!(staged_after_unstage.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.line_type == "add" && l.content == "line 28 edited"));

        let unstaged_after_unstage = git_diff(GitDiffParams {
            cwd: cwd_str,
            file_path: Some("multi.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(unstaged_after_unstage.files.len(), 1);
        assert_eq!(unstaged_after_unstage.files[0].hunks.len(), 1);
        assert!(unstaged_after_unstage.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.line_type == "add" && l.content == "line 2 edited"));
        assert_eq!(
            fs::read_to_string(repo.join("multi.txt")).unwrap(),
            modified
        );
    }

    #[test]
    fn git_stage_hunk_preserves_crlf_handles_zero_context_and_blocks_invalid() {
        let guard = init_temp_git_repo("equaxis-hunk-stage-edge");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let crlf_base = (1..=26)
            .map(|n| format!("row {}", n))
            .collect::<Vec<_>>()
            .join("\r\n")
            + "\r\n";
        fs::write(repo.join("crlf.txt"), crlf_base.as_bytes()).unwrap();
        fs::write(repo.join("empty.txt"), b"").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 1, 2, 3, 255]).unwrap();
        fs::write(repo.join("untracked.txt"), "new file\n").unwrap();
        run_git_checked(repo, &["add", "crlf.txt", "empty.txt", "bin.dat"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init edge"]).unwrap();

        let mut crlf_rows: Vec<String> = (1..=26).map(|n| format!("row {}", n)).collect();
        crlf_rows[0] = "row 1 staged".to_string();
        crlf_rows[24] = "row 25 unstaged".to_string();
        let crlf_edited = crlf_rows.join("\r\n") + "\r\n";
        fs::write(repo.join("crlf.txt"), crlf_edited.as_bytes()).unwrap();
        fs::write(repo.join("empty.txt"), "first\nsecond\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 9, 8, 7, 255]).unwrap();

        let crlf_diff = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("crlf.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(crlf_diff.files[0].hunks.len(), 2);

        // Stage hunk 0 of CRLF file and verify index content retains CRLF line endings
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "crlf.txt".to_string(),
            hunk_index: 0,
            old_start: Some(crlf_diff.files[0].hunks[0].old_start),
            new_start: Some(crlf_diff.files[0].hunks[0].new_start),
            staged: Some(false),
        })
        .unwrap();

        let indexed_blob = run_git_checked(repo, &["show", ":crlf.txt"])
            .unwrap()
            .stdout;
        let indexed_str = String::from_utf8(indexed_blob).unwrap();
        assert!(indexed_str.contains("row 1 staged\r\n"));
        assert!(indexed_str.contains("row 25\r\n"));
        assert!(!indexed_str.contains("row 25 unstaged"));
        assert_eq!(
            indexed_str.matches('\r').count(),
            indexed_str.matches('\n').count()
        );

        // Unstage hunk 0 of CRLF file and verify index returns to exact CRLF base
        let staged_crlf = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("crlf.txt".to_string()),
            staged: Some(true),
        })
        .unwrap();
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "crlf.txt".to_string(),
            hunk_index: 0,
            old_start: Some(staged_crlf.files[0].hunks[0].old_start),
            new_start: Some(staged_crlf.files[0].hunks[0].new_start),
            staged: Some(true),
        })
        .unwrap();
        let indexed_after = run_git_checked(repo, &["show", ":crlf.txt"])
            .unwrap()
            .stdout;
        assert_eq!(String::from_utf8(indexed_after).unwrap(), crlf_base);

        // Zero-context empty tracked file hunk (@@ -0,0 +1,2 @@) stages & unstages cleanly
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "empty.txt".to_string(),
            hunk_index: 0,
            old_start: Some(0),
            new_start: Some(1),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(
            String::from_utf8(
                run_git_checked(repo, &["show", ":empty.txt"])
                    .unwrap()
                    .stdout
            )
            .unwrap(),
            "first\nsecond\n"
        );
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "empty.txt".to_string(),
            hunk_index: 0,
            old_start: Some(0),
            new_start: Some(1),
            staged: Some(true),
        })
        .unwrap();
        assert!(run_git_checked(repo, &["show", ":empty.txt"])
            .unwrap()
            .stdout
            .is_empty());

        // Reject path traversal, untracked file, and binary file
        assert!(git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "../escape.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .is_err());

        let untracked_err = git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "untracked.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(untracked_err.contains("tracked text files"));

        let bin_err = git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str,
            file_path: "bin.dat".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(bin_err.contains("binary files"));
    }

    #[test]
    fn git_stage_hunk_works_in_monorepo_subdirectory_and_blocks_sibling() {
        let guard = init_temp_git_repo("equaxis-hunk-stage-mono");
        let repo = &guard.path;
        let app_dir = repo.join("packages").join("app");
        let other_dir = repo.join("packages").join("other");
        fs::create_dir_all(app_dir.join("src")).unwrap();
        fs::create_dir_all(&other_dir).unwrap();

        let base_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let base = format!("{}\n", base_lines.join("\n"));
        fs::write(app_dir.join("src/index.ts"), &base).unwrap();
        fs::write(other_dir.join("secret.ts"), "keep\n").unwrap();
        run_git_checked(repo, &["add", "."]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init mono"]).unwrap();

        let mut mod_lines = base_lines.clone();
        mod_lines[1] = "line 2 app".to_string();
        mod_lines[27] = "line 28 app".to_string();
        fs::write(
            app_dir.join("src/index.ts"),
            format!("{}\n", mod_lines.join("\n")),
        )
        .unwrap();
        fs::write(other_dir.join("secret.ts"), "mutated\n").unwrap();

        let sub_cwd = app_dir.to_string_lossy().into_owned();
        let d_unstaged = git_diff(GitDiffParams {
            cwd: sub_cwd.clone(),
            file_path: Some("packages/app/src/index.ts".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(d_unstaged.files.len(), 1);
        assert_eq!(d_unstaged.files[0].hunks.len(), 2);

        // Stage hunk 1 via repo-root relative path from monorepo subdir
        let h1 = &d_unstaged.files[0].hunks[1];
        git_stage_hunk(GitStageHunkParams {
            cwd: sub_cwd.clone(),
            file_path: "packages/app/src/index.ts".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start),
            new_start: Some(h1.new_start),
            staged: Some(false),
        })
        .unwrap();

        let d_staged = git_diff(GitDiffParams {
            cwd: sub_cwd.clone(),
            file_path: Some("packages/app/src/index.ts".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert_eq!(d_staged.files.len(), 1);
        assert_eq!(d_staged.files[0].hunks.len(), 1);

        // Unstage hunk 0 via cwd-relative path
        let sh0 = &d_staged.files[0].hunks[0];
        git_stage_hunk(GitStageHunkParams {
            cwd: sub_cwd.clone(),
            file_path: "src/index.ts".to_string(),
            hunk_index: 0,
            old_start: Some(sh0.old_start),
            new_start: Some(sh0.new_start),
            staged: Some(true),
        })
        .unwrap();
        let d_staged_after = git_diff(GitDiffParams {
            cwd: sub_cwd.clone(),
            file_path: Some("packages/app/src/index.ts".to_string()),
            staged: Some(true),
        })
        .unwrap();
        assert!(d_staged_after.files.is_empty());

        // Must NOT allow staging sibling package outside sub_cwd
        let sibling_res = git_stage_hunk(GitStageHunkParams {
            cwd: sub_cwd,
            file_path: "packages/other/secret.ts".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        });
        assert!(sibling_res.is_err());
        let other_staged = run_git_checked(
            repo,
            &["diff", "--cached", "--", "packages/other/secret.ts"],
        )
        .unwrap();
        assert!(other_staged.stdout.is_empty());
    }

    #[test]
    fn git_stage_hunk_serializes_concurrent_calls_without_index_corruption() {
        let guard = init_temp_git_repo("equaxis-hunk-concurrent");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let base_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let base = format!("{}\n", base_lines.join("\n"));

        let file_count = 6usize;
        for idx in 0..file_count {
            let name = format!("file_{}.txt", idx);
            fs::write(repo.join(&name), &base).unwrap();
        }
        run_git_checked(repo, &["add", "."]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init concurrent files"]).unwrap();

        for idx in 0..file_count {
            let name = format!("file_{}.txt", idx);
            let mut mod_lines = base_lines.clone();
            mod_lines[1] = format!("line 2 file {}", idx);
            mod_lines[27] = format!("line 28 file {}", idx);
            fs::write(repo.join(&name), format!("{}\n", mod_lines.join("\n"))).unwrap();
        }

        let barrier = Arc::new(std::sync::Barrier::new(file_count));
        let handles: Vec<_> = (0..file_count)
            .map(|idx| {
                let cwd = cwd_str.clone();
                let b = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    b.wait();
                    git_stage_hunk(GitStageHunkParams {
                        cwd,
                        file_path: format!("file_{}.txt", idx),
                        hunk_index: 0,
                        old_start: None,
                        new_start: None,
                        staged: Some(false),
                    })
                })
            })
            .collect();

        for handle in handles {
            let res = handle.join().unwrap().expect(
                "serialized concurrent git_stage_hunk must succeed without index.lock failure",
            );
            assert!(res.ok);
        }

        assert!(!repo.join(".git").join("index.lock").exists());
        for idx in 0..file_count {
            let name = format!("file_{}.txt", idx);
            let staged_diff = git_diff(GitDiffParams {
                cwd: cwd_str.clone(),
                file_path: Some(name.clone()),
                staged: Some(true),
            })
            .unwrap();
            assert_eq!(staged_diff.files.len(), 1);
            assert_eq!(staged_diff.files[0].hunks.len(), 1);
            assert!(staged_diff.files[0].hunks[0]
                .lines
                .iter()
                .any(|l| l.line_type == "add" && l.content == format!("line 2 file {}", idx)));

            let unstaged_diff = git_diff(GitDiffParams {
                cwd: cwd_str.clone(),
                file_path: Some(name),
                staged: Some(false),
            })
            .unwrap();
            assert_eq!(unstaged_diff.files.len(), 1);
            assert_eq!(unstaged_diff.files[0].hunks.len(), 1);
            assert!(unstaged_diff.files[0].hunks[0]
                .lines
                .iter()
                .any(|l| l.line_type == "add" && l.content == format!("line 28 file {}", idx)));
        }
    }

    #[test]
    fn single_hunk_patch_strips_mode_headers_and_preserves_executable_bit() {
        let synthetic_diff = b"\
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
index 1111111..2222222
--- a/run.sh
+++ b/run.sh
@@ -1,3 +1,3 @@
 #!/bin/sh
-echo old
+echo new
 exit 0
";
        let patch = extract_single_hunk_patch(synthetic_diff, 0, Some(1), Some(1)).unwrap();
        let patch_str = String::from_utf8(patch).unwrap();
        assert!(!patch_str.contains("old mode "));
        assert!(!patch_str.contains("new mode "));
        assert!(patch_str.contains("+echo new"));

        // Real repo verification: unstaging/discarding one text hunk preserves index 100755 mode
        let guard = init_temp_git_repo("equaxis-hunk-mode");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let base_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let base = format!("{}\n", base_lines.join("\n"));
        fs::write(repo.join("run.sh"), &base).unwrap();
        run_git_checked(repo, &["add", "run.sh"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init script"]).unwrap();

        let mut mod_lines = base_lines.clone();
        mod_lines[1] = "line 2 edited".to_string();
        mod_lines[27] = "line 28 edited".to_string();
        fs::write(repo.join("run.sh"), format!("{}\n", mod_lines.join("\n"))).unwrap();
        run_git_checked(repo, &["add", "run.sh"]).unwrap();
        run_git_checked(repo, &["update-index", "--chmod=+x", "run.sh"]).unwrap();

        // Unstage hunk 0 while executable mode change is staged
        git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "run.sh".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(true),
        })
        .unwrap();

        let mode_after_unstage = String::from_utf8(
            run_git_checked(repo, &["ls-files", "-s", "--", "run.sh"])
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert!(
            mode_after_unstage.starts_with("100755 "),
            "unstaging a single text hunk must not strip executable mode bit: {}",
            mode_after_unstage
        );

        // Discard remaining staged hunk 0 via git_discard_hunk(staged=true) and verify mode still 100755
        git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str,
            file_path: "run.sh".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(true),
        })
        .unwrap();

        let mode_after_discard = String::from_utf8(
            run_git_checked(repo, &["ls-files", "-s", "--", "run.sh"])
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert!(
            mode_after_discard.starts_with("100755 "),
            "discarding a single text hunk must not strip executable mode bit: {}",
            mode_after_discard
        );
    }

    #[test]
    fn git_discard_hunk_rejects_symlink_mode_and_deleted_file() {
        let guard = init_temp_git_repo("equaxis-hunk-discard-symlink");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        fs::write(repo.join("target.txt"), "plain content\n").unwrap();
        fs::write(repo.join("gone.txt"), "will be deleted\n").unwrap();
        run_git_checked(repo, &["add", "target.txt", "gone.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init"]).unwrap();

        // Replace target.txt in git index with symlink mode 120000 (works cross-platform without symlink privilege)
        let blob_out =
            run_git_with_stdin(repo, &["hash-object", "-w", "--stdin"], b"../outside").unwrap();
        assert!(blob_out.status.success());
        let oid = String::from_utf8(blob_out.stdout)
            .unwrap()
            .trim()
            .to_string();
        let cacheinfo = format!("120000,{},target.txt", oid);
        run_git_checked(repo, &["update-index", "--cacheinfo", &cacheinfo]).unwrap();

        let symlink_err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "target.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(true),
        })
        .unwrap_err();
        assert!(
            symlink_err.contains("only supported for modified tracked text files"),
            "expected symlink mode rejection, got: {}",
            symlink_err
        );

        // Deleted tracked file must also be rejected symmetrically by validate_hunk_diff_header
        fs::remove_file(repo.join("gone.txt")).unwrap();
        let deleted_err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str,
            file_path: "gone.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(
            deleted_err.contains("only supported for modified tracked text files"),
            "expected deleted file rejection, got: {}",
            deleted_err
        );
    }

    #[test]
    fn pre_write_git_diff_rejects_truncated_output_with_error_code() {
        let guard = init_temp_git_repo("equaxis-hunk-truncated");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        fs::write(repo.join("big.txt"), "seed\n").unwrap();
        run_git_checked(repo, &["add", "big.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init big"]).unwrap();

        // 1) Direct bounded helper verification with small byte cap
        fs::write(repo.join("big.txt"), "a".repeat(256) + "\n").unwrap();
        let helper_err = run_git_checked_bounded(repo, &["diff", "--", "big.txt"], 64).unwrap_err();
        assert!(
            helper_err.contains("DIFF_TOO_LARGE_TRUNCATED"),
            "expected DIFF_TOO_LARGE_TRUNCATED from bounded helper, got: {}",
            helper_err
        );

        // 2) Real >8 MiB diff verification through git_stage_hunk and git_discard_hunk
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
        let payload = line.repeat(140_000); // ~9.1 MiB > MAX_GIT_OUTPUT_BYTES
        assert!(payload.len() > MAX_GIT_OUTPUT_BYTES);
        fs::write(repo.join("big.txt"), &payload).unwrap();

        let stage_err = git_stage_hunk(GitStageHunkParams {
            cwd: cwd_str.clone(),
            file_path: "big.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(
            stage_err.contains("DIFF_TOO_LARGE_TRUNCATED"),
            "git_stage_hunk must reject truncated >8 MiB diff, got: {}",
            stage_err
        );

        let discard_err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str,
            file_path: "big.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: Some(false),
        })
        .unwrap_err();
        assert!(
            discard_err.contains("DIFF_TOO_LARGE_TRUNCATED"),
            "git_discard_hunk must reject truncated >8 MiB diff, got: {}",
            discard_err
        );

        // Index and working tree must remain uncorrupted after truncation rejection
        let staged_blob = run_git_checked(repo, &["show", ":big.txt"]).unwrap().stdout;
        assert_eq!(staged_blob, b"seed\n");
        assert_eq!(
            fs::read_to_string(repo.join("big.txt")).unwrap().len(),
            payload.len()
        );
    }

    #[test]
    fn diff_config_overrides_noprefix_mnemonic_and_relative() {
        let guard = init_temp_git_repo("equaxis-diff-cfg");
        let repo = &guard.path;
        let sub = repo.join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("note.txt"), "before\n").unwrap();
        run_git_checked(repo, &["add", "sub/note.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init note"]).unwrap();

        run_git_checked(repo, &["config", "diff.noprefix", "true"]).unwrap();
        run_git_checked(repo, &["config", "diff.mnemonicPrefix", "true"]).unwrap();
        run_git_checked(repo, &["config", "diff.relative", "true"]).unwrap();

        fs::write(sub.join("note.txt"), "after\n").unwrap();

        let raw_diff = run_git_checked(&sub, &["diff", "--", "note.txt"]).unwrap();
        let diff_text = String::from_utf8_lossy(&raw_diff.stdout);
        assert!(
            diff_text.contains("diff --git a/sub/note.txt b/sub/note.txt"),
            "expected canonical a/ b/ repo-root paths, got:\n{}",
            diff_text
        );

        let parsed = git_diff(GitDiffParams {
            cwd: repo.to_string_lossy().into_owned(),
            file_path: Some("sub/note.txt".to_string()),
            staged: Some(false),
        })
        .unwrap();
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].path, "sub/note.txt");
    }

    #[test]
    fn git_discard_hunk_staged_none_rejects_diverging_hunk_and_allows_unstaged_only() {
        let guard = init_temp_git_repo("equaxis-hunk-diverge");
        let repo = &guard.path;
        let cwd_str = repo.to_string_lossy().into_owned();

        let base_lines: Vec<String> = (1..=30).map(|n| format!("line {}", n)).collect();
        let base = format!("{}\n", base_lines.join("\n"));
        fs::write(repo.join("mix.txt"), &base).unwrap();
        run_git_checked(repo, &["add", "mix.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init mix"]).unwrap();

        // Case 1: staged hunk 0 + diverging unstaged change on hunk 0 + unstaged-only hunk 1
        let mut staged_lines = base_lines.clone();
        staged_lines[1] = "line 2 staged".to_string();
        let staged_text = format!("{}\n", staged_lines.join("\n"));
        fs::write(repo.join("mix.txt"), &staged_text).unwrap();
        run_git_checked(repo, &["add", "mix.txt"]).unwrap();

        let mut wt_lines = base_lines.clone();
        wt_lines[1] = "line 2 both".to_string();
        wt_lines[27] = "line 28 unstaged".to_string();
        let wt_text = format!("{}\n", wt_lines.join("\n"));
        fs::write(repo.join("mix.txt"), &wt_text).unwrap();

        let diff = git_diff(GitDiffParams {
            cwd: cwd_str.clone(),
            file_path: Some("mix.txt".to_string()),
            staged: None,
        })
        .unwrap();
        assert_eq!(diff.files[0].hunks.len(), 2);

        // Diverging hunk 0 MUST error and leave both index and worktree intact.
        let h0 = &diff.files[0].hunks[0];
        let err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "mix.txt".to_string(),
            hunk_index: 0,
            old_start: Some(h0.old_start),
            new_start: Some(h0.new_start),
            staged: None,
        })
        .unwrap_err();
        assert!(
            err.contains("diverge"),
            "expected diverging staged/unstaged error, got: {}",
            err
        );
        assert_eq!(fs::read_to_string(repo.join("mix.txt")).unwrap(), wt_text);
        let staged_blob =
            String::from_utf8(run_git_checked(repo, &["show", ":mix.txt"]).unwrap().stdout)
                .unwrap();
        assert!(staged_blob.contains("line 2 staged"));

        // Unstaged-only hunk 1 MUST succeed while keeping staged hunk 0 intact.
        let h1 = &diff.files[0].hunks[1];
        git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str.clone(),
            file_path: "mix.txt".to_string(),
            hunk_index: 1,
            old_start: Some(h1.old_start),
            new_start: Some(h1.new_start),
            staged: None,
        })
        .unwrap();
        let after_wt = fs::read_to_string(repo.join("mix.txt")).unwrap();
        assert!(after_wt.contains("line 2 both"));
        assert!(!after_wt.contains("line 28 unstaged"));
        let after_idx =
            String::from_utf8(run_git_checked(repo, &["show", ":mix.txt"]).unwrap().stdout)
                .unwrap();
        assert!(after_idx.contains("line 2 staged"));

        // Case 2: pure insertion overlap (staged +b, unstaged +c at same position) MUST error.
        fs::write(repo.join("ins.txt"), "a\n1\n2\n3\n").unwrap();
        run_git_checked(repo, &["add", "ins.txt"]).unwrap();
        run_git_checked(repo, &["commit", "-m", "init ins"]).unwrap();
        fs::write(repo.join("ins.txt"), "a\nb\n1\n2\n3\n").unwrap();
        run_git_checked(repo, &["add", "ins.txt"]).unwrap();
        fs::write(repo.join("ins.txt"), "a\nb\nc\n1\n2\n3\n").unwrap();

        let ins_err = git_discard_hunk(GitDiscardHunkParams {
            cwd: cwd_str,
            file_path: "ins.txt".to_string(),
            hunk_index: 0,
            old_start: None,
            new_start: None,
            staged: None,
        })
        .unwrap_err();
        assert!(
            ins_err.contains("diverge"),
            "expected diverging pure-insertion error, got: {}",
            ins_err
        );
        assert_eq!(
            fs::read_to_string(repo.join("ins.txt")).unwrap(),
            "a\nb\nc\n1\n2\n3\n"
        );
    }

    #[test]
    fn git_worktree_remove_handles_prunable_deleted_directory() {
        let parent = TempDirGuard::new("equaxis-git-wt-prune");
        let repo = parent.path.join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git_checked(&repo, &["init", "-b", "main"]).unwrap();
        run_git_checked(&repo, &["config", "user.email", "test@equaxis.local"]).unwrap();
        run_git_checked(&repo, &["config", "user.name", "Equaxis Test"]).unwrap();
        fs::write(repo.join("base.txt"), "seed\n").unwrap();
        run_git_checked(&repo, &["add", "base.txt"]).unwrap();
        run_git_checked(&repo, &["commit", "-m", "init"]).unwrap();

        let cwd_str = repo.to_string_lossy().into_owned();
        let created = git_worktree_create(GitWorktreeCreateParams {
            cwd: cwd_str.clone(),
            branch: "feat-prunable".to_string(),
            dir_name: Some("wt-prunable".to_string()),
            include_sync: Some(false),
        })
        .expect("create worktree");

        // Delete the worktree directory externally so Git marks it prunable (causing forward-slash output on Windows).
        fs::remove_dir_all(&created.path).expect("remove worktree dir");

        let removed = git_worktree_remove(GitWorktreeRemoveParams {
            cwd: cwd_str.clone(),
            worktree_path: created.path.clone(),
            force: Some(true),
        })
        .expect("git_worktree_remove must match and remove prunable worktree");
        assert!(removed.ok);

        let after = git_worktrees(GitCwdParams { cwd: cwd_str }).expect("list worktrees");
        assert_eq!(
            after.len(),
            1,
            "only main worktree should remain: {:?}",
            after
        );
    }
}
