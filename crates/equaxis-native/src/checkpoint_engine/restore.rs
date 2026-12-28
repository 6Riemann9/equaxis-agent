use super::diff::parse_name_status_z;
use super::resolve_checkpoint_target;
use super::shadow_git::{
    collect_workspace_candidates, elapsed_ms_rounded, ensure_shadow_repo, is_protected_rel_path,
    resolve_shadow_dir_for_read, run_shadow_checked, sha256_hex, shadow_repo_lock,
    stage_candidates_to_temp_index,
};
use super::types::{
    CheckpointRestoreParams, CheckpointRestoreResult, TempIndexGuard, DEFAULT_MAX_FILE_BYTES,
};
use crate::path_guard::{self, relative_path_within_root};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

const PREVIEW_CHANGED: &str = "CHECKPOINT_PREVIEW_CHANGED";

// Git 的临时索引看不到忽略项和超大文件。文件替换目录时，先确认目录中没有未列入删除清单的内容。
fn check_replaced_dir(root: &Path, dir: &Path, deletions: &[String]) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.is_dir() && !path_guard::is_symlink_or_reparse(&meta) {
            check_replaced_dir(root, &path, deletions)?;
        } else {
            let rel = relative_path_within_root(root, &path).ok_or(PREVIEW_CHANGED)?;
            if deletions
                .binary_search(&path_guard::normalize_rel_slashes(&rel))
                .is_err()
            {
                return Err(PREVIEW_CHANGED.into());
            }
        }
    }
    Ok(())
}

fn collect_subdirs_postorder_no_follow(
    root: &Path,
    dir: &Path,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if !path_guard::is_within_root(root, dir) || dir == root {
        return Err(PREVIEW_CHANGED.into());
    }
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !meta.is_dir() || path_guard::is_symlink_or_reparse(&meta) {
            return Err(PREVIEW_CHANGED.into());
        }
        collect_subdirs_postorder_no_follow(root, &path, out)?;
    }
    out.push(dir.to_path_buf());
    Ok(())
}

fn remove_empty_dir_tree_no_follow(root: &Path, dir: &Path) -> Result<(), String> {
    if !path_guard::is_within_root(root, dir) || dir == root {
        return Err(PREVIEW_CHANGED.into());
    }
    let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || path_guard::is_symlink_or_reparse(&meta) {
        return Err(PREVIEW_CHANGED.into());
    }
    check_replaced_dir(root, dir, &[])?;
    let mut dirs_postorder = Vec::new();
    collect_subdirs_postorder_no_follow(root, dir, &mut dirs_postorder)?;
    for sub in dirs_postorder {
        fs::remove_dir(&sub).map_err(|e| {
            format!(
                "Failed to remove empty directory '{}' before restore: {}",
                sub.display(),
                e
            )
        })?;
    }
    Ok(())
}

// 额外校验实际文件字节，覆盖 .gitattributes 归一化、同名替换以及未纳入索引的冲突。
fn restore_leaf_state(
    root: &Path,
    rel: &str,
    kept: &[String],
    deletions: &[String],
    max_bytes: u64,
) -> Result<String, String> {
    path_guard::resolve_sandboxed_leaf_no_follow(root, rel)?;
    let path = root.join(rel);
    let tracked = kept.binary_search_by(|p| p.as_str().cmp(rel)).is_ok();
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(e)
            if !tracked
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
        {
            // 允许待删除的文件替换为目录，但禁止覆盖被忽略的同名父文件。
            for parent in path.ancestors().skip(1).take_while(|p| *p != root) {
                if let Ok(parent_meta) = fs::symlink_metadata(parent) {
                    if !parent_meta.is_dir() {
                        let parent_rel =
                            relative_path_within_root(root, parent).ok_or(PREVIEW_CHANGED)?;
                        if deletions
                            .binary_search(&path_guard::normalize_rel_slashes(&parent_rel))
                            .is_err()
                        {
                            return Err(PREVIEW_CHANGED.into());
                        }
                    }
                    break;
                }
            }
            return Ok("missing".into());
        }
        Err(_) => return Err(PREVIEW_CHANGED.into()),
    };
    if meta.is_dir() && !path_guard::is_symlink_or_reparse(&meta) {
        if tracked {
            return Err(PREVIEW_CHANGED.into());
        }
        check_replaced_dir(root, &path, deletions)?;
        return Ok("directory".into());
    }
    if !tracked {
        return Err(PREVIEW_CHANGED.into());
    }
    if path_guard::is_symlink_or_reparse(&meta) {
        let link = fs::read_link(&path).map_err(|e| e.to_string())?;
        return Ok(format!(
            "link:{}",
            sha256_hex(link.as_os_str().as_encoded_bytes())
        ));
    }
    if !meta.is_file() || meta.len() > max_bytes {
        return Err(PREVIEW_CHANGED.into());
    }
    let contents = fs::read(&path).map_err(|e| e.to_string())?;
    Ok(sha256_hex(&contents))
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
    let shadow_dir = resolve_shadow_dir_for_read(&canon_cwd, params.shadow_dir.as_deref())?;
    let target_raw = params
        .id
        .or(params.commit)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Invalid params: 'id' (or 'commit') is required".to_string())?;
    let dry_run = params.dry_run.unwrap_or(false);
    if !dry_run && params.preview_hash.is_none() {
        return Err("CHECKPOINT_PREVIEW_REQUIRED".into());
    }
    let max_file_bytes = match params.max_file_bytes {
        Some(0) => return Err("Invalid params: maxFileBytes must be > 0".to_string()),
        Some(v) => v,
        None => DEFAULT_MAX_FILE_BYTES,
    };

    let lock = shadow_repo_lock(&shadow_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    // 先校验目标快照存在再刷新影子仓库，确保对未初始化工作区执行 dryRun/无效 id 查询零落盘副作用
    let target_meta = resolve_checkpoint_target(&canon_cwd, &shadow_dir, &target_raw)?;
    ensure_shadow_repo(&canon_cwd, &shadow_dir)?;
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

    // 在同一把影子仓库锁下绑定目标提交、工作区、当前索引树、操作清单与真实磁盘内容。
    // 任何校验失败都必须早于第一处工作区写入。
    let tree = run_shadow_checked(
        &canon_cwd,
        &shadow_dir,
        None,
        Some(&curr_idx.path),
        &["write-tree"],
        None,
    )?;
    let states = to_restore
        .iter()
        .chain(&to_delete)
        .map(|rel| {
            restore_leaf_state(
                &canon_cwd,
                rel,
                &candidates.kept_paths,
                &to_delete,
                max_file_bytes,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let binding = serde_json::to_vec(&(
        &canon_cwd,
        &shadow_dir,
        &target_meta.commit,
        max_file_bytes,
        &tree.stdout,
        &to_restore,
        &to_delete,
        &states,
    ))
    .map_err(|e| e.to_string())?;
    let preview_hash = format!("shadow-v1:{}", sha256_hex(&binding));
    if !dry_run {
        if params.preview_hash.as_ref() != Some(&preview_hash) {
            return Err(PREVIEW_CHANGED.into());
        }
        let target_idx = TempIndexGuard::new(&shadow_dir);
        if !to_restore.is_empty() {
            run_shadow_checked(
                &canon_cwd,
                &shadow_dir,
                None,
                Some(&target_idx.path),
                &["read-tree", target_meta.commit.as_str()],
                None,
            )?;
        }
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
                path_guard::resolve_sandboxed_leaf_no_follow(&canon_cwd, rel_slash)?;
                let safe_target = canon_cwd.join(rel_slash);
                if let Ok(meta) = fs::symlink_metadata(&safe_target) {
                    if path_guard::is_symlink_or_reparse(&meta) {
                        let _ = path_guard::remove_unfollowed_entry(&safe_target, false);
                    } else if meta.is_dir() {
                        remove_empty_dir_tree_no_follow(&canon_cwd, &safe_target)?;
                    }
                }
            }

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
        preview_hash,
        restored_files: to_restore,
        deleted_files: to_delete,
        restored_count,
        deleted_count,
        skipped_large_files: candidates.skipped_large_files,
        shadow_dir: shadow_dir.to_string_lossy().into_owned(),
        elapsed_ms: elapsed_ms_rounded(start),
    })
}
