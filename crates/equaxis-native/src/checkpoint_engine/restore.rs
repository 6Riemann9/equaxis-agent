use super::diff::parse_name_status_z;
use super::resolve_checkpoint_target;
use super::shadow_git::{
    collect_workspace_candidates, elapsed_ms_rounded, ensure_shadow_repo, is_protected_rel_path,
    resolve_shadow_dir_for_read, run_shadow_checked, shadow_repo_lock, stage_candidates_to_temp_index,
};
use super::types::{
    CheckpointRestoreParams, CheckpointRestoreResult, TempIndexGuard, DEFAULT_MAX_FILE_BYTES,
};
use crate::path_guard::{self, relative_path_within_root};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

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
    let shadow_dir = resolve_shadow_dir_for_read(&canon_cwd, params.shadow_dir.as_deref())?;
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
            let safe_target = path_guard::resolve_sandboxed_leaf_no_follow(&canon_cwd, rel_slash)?;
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
