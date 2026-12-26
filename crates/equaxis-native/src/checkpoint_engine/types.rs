use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::time::Duration;
use uuid::Uuid;

#[cfg(windows)]
pub(super) const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 单个文件纳入影子快照的默认体积上限（50 MiB）
pub const DEFAULT_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
/// `checkpoint.diff` 统一 diff 文本的默认字节上限（1 MiB），防止大变更触发 OOM
pub const DEFAULT_MAX_DIFF_BYTES: usize = 1024 * 1024;
/// `checkpoint.diff` 允许设置的 diff 字节硬上限（8 MiB）
pub(super) const HARD_MAX_DIFF_BYTES: usize = 8 * 1024 * 1024;
/// 元数据/文件清单 Git 命令输出的流读取安全上限（32 MiB）
pub(super) const MAX_META_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
/// `checkpoint.list` 默认与最大返回条数
pub(super) const DEFAULT_LIST_LIMIT: usize = 100;
pub(super) const MAX_LIST_LIMIT: usize = 1000;
/// 影子 Git 命令超时上限
pub(super) const SHADOW_GIT_TIMEOUT: Duration = Duration::from_secs(60);

pub(super) const CHECKPOINT_BRANCH_REF: &str = "refs/heads/checkpoints";
pub(super) const META_LINE_PREFIX: &str = "Equaxis-Checkpoint-Meta: ";

/// 基础排除规则：严格隔离用户 `.git` 与构建/运行时产物目录
pub(super) const BASE_EXCLUDE_PATTERNS: &[&str] = &[
    ".git/",
    ".git",
    ".pi/runtime/",
    ".equaxis/runtime/",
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

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreParams {
    pub cwd: String,
    pub shadow_dir: Option<String>,
    #[serde(alias = "checkpointId")]
    pub id: Option<String>,
    pub commit: Option<String>,
    pub dry_run: Option<bool>,
    pub preview_hash: Option<String>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub ok: bool,
    pub id: String,
    pub commit: String,
    pub dry_run: bool,
    pub preview_hash: String,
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
pub(super) struct CommitTrailerMeta {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) created_at: String,
    pub(super) file_count: usize,
    pub(super) changed_count: usize,
    pub(super) skipped_large_files: usize,
}

/// 临时 `GIT_INDEX_FILE` 守卫：离开作用域自动清理，避免遗留锁或临时索引
pub(super) struct TempIndexGuard {
    pub(super) path: PathBuf,
}

impl TempIndexGuard {
    pub(super) fn new(shadow_dir: &Path) -> Self {
        let short_id = Uuid::new_v4().simple().to_string();
        let path = shadow_dir.join(format!("idx-{}", &short_id[..12]));
        Self { path }
    }
}

impl Drop for TempIndexGuard {
    fn drop(&mut self) {
        let target = super::shadow_git::win_fs_path(&self.path);
        let _ = fs::remove_file(&target);
    }
}

pub(super) struct GitRunOutput {
    pub(super) status: ExitStatus,
    pub(super) stdout: Vec<u8>,
    pub(super) stderr: Vec<u8>,
    pub(super) stdout_truncated: bool,
}
