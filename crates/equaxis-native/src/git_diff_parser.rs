use crate::git_engine::{GitDiffFile, GitDiffHunk, GitDiffLine};
use crate::path_guard;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

const MAX_UNTRACKED_DIFF_BYTES: usize = 512 * 1024;

enum UntrackedFileContent {
    Binary,
    Text(String),
}

fn read_untracked_file_content(repo_root: &Path, rel_path: &str) -> Option<UntrackedFileContent> {
    let safe_path = path_guard::resolve_sandboxed_existing_path(repo_root, rel_path).ok()?;
    let meta = fs::metadata(&safe_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if meta.len() > MAX_UNTRACKED_DIFF_BYTES as u64 {
        return Some(UntrackedFileContent::Binary);
    }

    let mut file = File::open(&safe_path).ok()?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.by_ref()
        .take((MAX_UNTRACKED_DIFF_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .ok()?;

    let probe = buf.len().min(8192);
    let is_binary = buf[..probe].contains(&0) || std::str::from_utf8(&buf).is_err();
    if is_binary {
        return Some(UntrackedFileContent::Binary);
    }

    String::from_utf8(buf).ok().map(UntrackedFileContent::Text)
}

pub(crate) fn count_untracked_file_lines(repo_root: &Path, rel_path: &str) -> usize {
    match read_untracked_file_content(repo_root, rel_path) {
        Some(UntrackedFileContent::Text(text)) if !text.is_empty() => text.lines().count(),
        _ => 0,
    }
}

fn parse_hunk_range_part(token: &str, prefix: char) -> Option<(usize, usize)> {
    let rest = token.strip_prefix(prefix)?;
    if let Some((start_s, count_s)) = rest.split_once(',') {
        let start = start_s.parse::<usize>().ok()?;
        let count = count_s.parse::<usize>().ok()?;
        Some((start, count))
    } else {
        let start = rest.parse::<usize>().ok()?;
        Some((start, 1))
    }
}

pub(crate) fn parse_hunk_header(line: &str) -> Option<(usize, usize, usize, usize)> {
    let inner = line.strip_prefix("@@ ")?;
    let end_idx = inner.find(" @@")?;
    let range_str = &inner[..end_idx];
    let mut parts = range_str.split_whitespace();
    let old_tok = parts.next()?;
    let new_tok = parts.next()?;
    let (old_start, old_lines) = parse_hunk_range_part(old_tok, '-')?;
    let (new_start, new_lines) = parse_hunk_range_part(new_tok, '+')?;
    Some((old_start, old_lines, new_start, new_lines))
}

fn parse_diff_git_fallback_path(line: &str) -> Option<String> {
    let rest = line.strip_prefix("diff --git ")?;
    let rest = rest.strip_prefix("a/")?;
    // Prefer exact midpoint match when a/X and b/X are identical.
    for (idx, _) in rest.match_indices(" b/") {
        let left = &rest[..idx];
        let right = &rest[idx + 3..];
        if left == right {
            return Some(right.to_string());
        }
    }
    rest.rsplit_once(" b/").map(|(_, r)| r.to_string())
}

struct DiffFileBuilder {
    path: String,
    old_path: Option<String>,
    status: &'static str,
    added: usize,
    removed: usize,
    binary: bool,
    hunks: Vec<GitDiffHunk>,
    current_hunk: Option<HunkBuilder>,
}

struct HunkBuilder {
    header: String,
    old_start: usize,
    old_lines: usize,
    new_start: usize,
    new_lines: usize,
    old_cursor: usize,
    new_cursor: usize,
    lines: Vec<GitDiffLine>,
}

impl DiffFileBuilder {
    fn new(fallback_path: String) -> Self {
        Self {
            path: fallback_path,
            old_path: None,
            status: "modified",
            added: 0,
            removed: 0,
            binary: false,
            hunks: Vec::new(),
            current_hunk: None,
        }
    }

    fn flush_hunk(&mut self) {
        if let Some(hb) = self.current_hunk.take() {
            self.hunks.push(GitDiffHunk {
                header: hb.header,
                old_start: hb.old_start,
                old_lines: hb.old_lines,
                new_start: hb.new_start,
                new_lines: hb.new_lines,
                lines: hb.lines,
            });
        }
    }

    fn finish(mut self) -> GitDiffFile {
        self.flush_hunk();
        GitDiffFile {
            path: self.path,
            old_path: self.old_path,
            status: self.status,
            added: self.added,
            removed: self.removed,
            binary: self.binary,
            hunks: self.hunks,
        }
    }
}

/// Parse unified `git diff` output into structured `GitDiffFile` -> `GitDiffHunk` -> `GitDiffLine`.
pub fn parse_unified_diff(diff_text: &str) -> Vec<GitDiffFile> {
    let mut files: Vec<GitDiffFile> = Vec::new();
    let mut current: Option<DiffFileBuilder> = None;

    for raw_line in diff_text.lines() {
        let line = raw_line.trim_end_matches('\r');

        if line.starts_with("diff --git ") {
            if let Some(prev) = current.take() {
                files.push(prev.finish());
            }
            let fallback = parse_diff_git_fallback_path(line).unwrap_or_default();
            current = Some(DiffFileBuilder::new(fallback));
            continue;
        }

        let Some(ref mut file) = current else {
            continue;
        };

        if let Some(hb) = file.current_hunk.as_mut() {
            if line.starts_with("@@ ") {
                // Start of next hunk
            } else if let Some(rest) = line.strip_prefix('+') {
                let new_line = hb.new_cursor;
                hb.new_cursor += 1;
                file.added += 1;
                hb.lines.push(GitDiffLine {
                    line_type: "add",
                    old_line: None,
                    new_line: Some(new_line),
                    content: rest.to_string(),
                });
                continue;
            } else if let Some(rest) = line.strip_prefix('-') {
                let old_line = hb.old_cursor;
                hb.old_cursor += 1;
                file.removed += 1;
                hb.lines.push(GitDiffLine {
                    line_type: "del",
                    old_line: Some(old_line),
                    new_line: None,
                    content: rest.to_string(),
                });
                continue;
            } else if let Some(rest) = line.strip_prefix(' ') {
                let old_line = hb.old_cursor;
                let new_line = hb.new_cursor;
                hb.old_cursor += 1;
                hb.new_cursor += 1;
                hb.lines.push(GitDiffLine {
                    line_type: "context",
                    old_line: Some(old_line),
                    new_line: Some(new_line),
                    content: rest.to_string(),
                });
                continue;
            } else if line.starts_with('\\') {
                // `\ No newline at end of file` — metadata marker, does not consume line numbers.
                continue;
            } else if line.is_empty() {
                let old_consumed = hb.old_cursor.saturating_sub(hb.old_start);
                let new_consumed = hb.new_cursor.saturating_sub(hb.new_start);
                if old_consumed < hb.old_lines && new_consumed < hb.new_lines {
                    let old_line = hb.old_cursor;
                    let new_line = hb.new_cursor;
                    hb.old_cursor += 1;
                    hb.new_cursor += 1;
                    hb.lines.push(GitDiffLine {
                        line_type: "context",
                        old_line: Some(old_line),
                        new_line: Some(new_line),
                        content: String::new(),
                    });
                    continue;
                }
            }
        }

        if let Some((old_start, old_lines, new_start, new_lines)) = parse_hunk_header(line) {
            file.flush_hunk();
            file.current_hunk = Some(HunkBuilder {
                header: line.to_string(),
                old_start,
                old_lines,
                new_start,
                new_lines,
                old_cursor: old_start,
                new_cursor: new_start,
                lines: Vec::new(),
            });
        } else if line.starts_with("new file mode ") {
            file.status = "added";
        } else if line.starts_with("deleted file mode ") {
            file.status = "deleted";
        } else if let Some(old) = line.strip_prefix("rename from ") {
            file.status = "renamed";
            file.old_path = Some(old.to_string());
        } else if let Some(new_p) = line.strip_prefix("rename to ") {
            file.status = "renamed";
            file.path = new_p.to_string();
        } else if let Some(old_p) = line.strip_prefix("--- ") {
            let trimmed_old = old_p.trim_end_matches('\t');
            if trimmed_old == "/dev/null" {
                file.status = "added";
            } else if let Some(stripped) = trimmed_old.strip_prefix("a/") {
                if file.status == "renamed" && file.old_path.is_none() {
                    file.old_path = Some(stripped.to_string());
                } else if file.path.is_empty() {
                    file.path = stripped.to_string();
                }
            }
        } else if let Some(new_p) = line.strip_prefix("+++ ") {
            let trimmed_new = new_p.trim_end_matches('\t');
            if trimmed_new == "/dev/null" {
                file.status = "deleted";
            } else if let Some(stripped) = trimmed_new.strip_prefix("b/") {
                file.path = stripped.to_string();
            }
        } else if line.starts_with("Binary files ") && line.ends_with(" differ") {
            file.binary = true;
            let body = line
                .strip_prefix("Binary files ")
                .and_then(|s| s.strip_suffix(" differ"))
                .unwrap_or("");
            if let Some((left, right)) = body.split_once(" and ") {
                if left == "/dev/null" {
                    file.status = "added";
                }
                if right == "/dev/null" {
                    file.status = "deleted";
                    if let Some(lp) = left.strip_prefix("a/") {
                        file.path = lp.to_string();
                    }
                } else if let Some(rp) = right.strip_prefix("b/") {
                    file.path = rp.to_string();
                }
            }
        } else if line == "GIT binary patch" {
            file.binary = true;
        }
    }

    if let Some(last) = current.take() {
        files.push(last.finish());
    }

    files
}

pub(crate) fn build_untracked_diff_file(repo_root: &Path, rel_path: &str) -> Option<GitDiffFile> {
    let text = match read_untracked_file_content(repo_root, rel_path)? {
        UntrackedFileContent::Binary => {
            return Some(GitDiffFile {
                path: rel_path.to_string(),
                old_path: None,
                status: "added",
                added: 0,
                removed: 0,
                binary: true,
                hunks: Vec::new(),
            });
        }
        UntrackedFileContent::Text(text) => text,
    };

    let raw_lines: Vec<&str> = text.lines().collect();
    if raw_lines.is_empty() {
        return Some(GitDiffFile {
            path: rel_path.to_string(),
            old_path: None,
            status: "added",
            added: 0,
            removed: 0,
            binary: false,
            hunks: Vec::new(),
        });
    }

    let count = raw_lines.len();
    let lines = raw_lines
        .into_iter()
        .enumerate()
        .map(|(idx, line)| GitDiffLine {
            line_type: "add",
            old_line: None,
            new_line: Some(idx + 1),
            content: line.trim_end_matches('\r').to_string(),
        })
        .collect();

    Some(GitDiffFile {
        path: rel_path.to_string(),
        old_path: None,
        status: "added",
        added: count,
        removed: 0,
        binary: false,
        hunks: vec![GitDiffHunk {
            header: format!("@@ -0,0 +1,{} @@", count),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: count,
            lines,
        }],
    })
}

/// Extract a single raw-byte hunk patch (preserving CRLF and `\ No newline` markers) for `git apply --reverse`.
pub(crate) fn extract_single_hunk_patch(
    raw_diff: &[u8],
    hunk_index: usize,
    expected_old_start: Option<usize>,
    expected_new_start: Option<usize>,
) -> Result<Vec<u8>, String> {
    if raw_diff.is_empty() {
        return Err("No diff hunks available for this file".to_string());
    }

    type RawHunkEntry = (Vec<u8>, (usize, usize, usize, usize));

    let mut header_bytes: Vec<u8> = Vec::new();
    let mut hunks: Vec<RawHunkEntry> = Vec::new();
    let mut seen_hunk = false;

    for line in raw_diff.split_inclusive(|&b| b == b'\n') {
        if !seen_hunk
            && (line.starts_with(b"Binary files ") || line.starts_with(b"GIT binary patch"))
        {
            return Err("Hunk-level discard is not supported for binary files".to_string());
        }

        if line.starts_with(b"@@ ") {
            let lossy = String::from_utf8_lossy(line);
            let trimmed = lossy.trim_end_matches(&['\r', '\n'][..]);
            let parsed = parse_hunk_header(trimmed)
                .ok_or_else(|| format!("Malformed diff hunk header: {}", trimmed))?;
            seen_hunk = true;
            let mut buf = Vec::with_capacity(line.len());
            buf.extend_from_slice(line);
            hunks.push((buf, parsed));
            continue;
        }

        if !seen_hunk {
            // Strip file-level mode changes so staging/discarding a single text hunk
            // never mutates the file's executable mode bit as a side effect.
            if line.starts_with(b"old mode ") || line.starts_with(b"new mode ") {
                continue;
            }
            header_bytes.extend_from_slice(line);
        } else if let Some((buf, _)) = hunks.last_mut() {
            buf.extend_from_slice(line);
        }
    }

    if hunks.is_empty() {
        return Err("No diff hunks found in file diff".to_string());
    }

    let (target_hunk, (old_start, _, new_start, _)) = hunks.get(hunk_index).ok_or_else(|| {
        format!(
            "Hunk index {} is out of range ({} hunks)",
            hunk_index,
            hunks.len()
        )
    })?;

    if let Some(exp_old) = expected_old_start {
        if *old_start != exp_old {
            return Err("Hunk no longer matches current diff; please refresh".to_string());
        }
    }
    if let Some(exp_new) = expected_new_start {
        if *new_start != exp_new {
            return Err("Hunk no longer matches current diff; please refresh".to_string());
        }
    }

    let mut patch = Vec::with_capacity(header_bytes.len() + target_hunk.len() + 1);
    patch.extend_from_slice(&header_bytes);
    patch.extend_from_slice(target_hunk);
    if !patch.ends_with(b"\n") {
        patch.push(b'\n');
    }
    Ok(patch)
}
