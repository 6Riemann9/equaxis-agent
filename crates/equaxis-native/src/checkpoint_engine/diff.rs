use super::resolve_checkpoint_target;
use super::shadow_git::{
    collect_workspace_candidates, elapsed_ms_rounded, ensure_shadow_repo, execute_git,
    prepare_shadow_git_command, resolve_shadow_dir_for_read, run_shadow_checked, shadow_repo_lock,
    stage_candidates_to_temp_index,
};
use super::types::{
    CheckpointDiffFile, CheckpointDiffParams, CheckpointDiffResult, TempIndexGuard,
    DEFAULT_MAX_DIFF_BYTES, DEFAULT_MAX_FILE_BYTES, HARD_MAX_DIFF_BYTES,
};
use crate::path_guard;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Instant;

pub(super) struct ParsedNameStatus {
    pub(super) path: String,
    pub(super) old_path: Option<String>,
    pub(super) status: &'static str,
}

pub(super) fn parse_name_status_z(stdout: &[u8]) -> Vec<ParsedNameStatus> {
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
    let shadow_dir = resolve_shadow_dir_for_read(&canon_cwd, params.shadow_dir.as_deref())?;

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
