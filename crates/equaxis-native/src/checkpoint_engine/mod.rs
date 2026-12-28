mod diff;
mod restore;
mod shadow_git;
#[cfg(test)]
mod tests;
mod types;

pub use diff::checkpoint_diff;
pub use restore::checkpoint_restore;
pub use types::*;

#[allow(unused_imports)]
pub(crate) use shadow_git::{
    resolve_equaxis_project_data_dir, resolve_shadow_dir, resolve_shadow_dir_for_read, sha256_hex,
};

use crate::path_guard;
use shadow_git::{
    collect_workspace_candidates, count_diff_tree_files, current_head_commit,
    current_utc_millis_and_iso, elapsed_ms_rounded, ensure_shadow_repo, is_shadow_repo_initialized,
    run_shadow_checked, shadow_repo_lock, stage_candidates_to_temp_index,
};
use std::path::Path;
use std::time::Instant;
use types::{
    CommitTrailerMeta, TempIndexGuard, CHECKPOINT_BRANCH_REF, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT,
    META_LINE_PREFIX,
};
use uuid::Uuid;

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

pub(super) fn resolve_checkpoint_target(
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
    let shadow_dir = resolve_shadow_dir_for_read(&canon_cwd, params.shadow_dir.as_deref())?;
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
