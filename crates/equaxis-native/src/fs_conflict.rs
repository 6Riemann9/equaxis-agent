use crate::checkpoint_engine::sha256_hex;
use std::fs;
use std::path::Path;

/// 校验并归一化 `fsWrite` 的 `expectedHash`（64 位小写 SHA-256 hex）。
pub fn parse_expected_hash(raw: Option<&str>, rel_path: &str) -> Result<Option<String>, String> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let normalized = value.trim().to_ascii_lowercase();
    if normalized.len() != 64 || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "Invalid expectedHash for '{}': expected 64-char SHA-256 hex digest",
            rel_path
        ));
    }
    Ok(Some(normalized))
}

/// 若启用乐观锁校验，必须在创建缺失父目录前先确认目标仍存在，避免误建空目录。
pub fn ensure_target_exists(
    target_path: &Path,
    rel_path: &str,
    expected_hash: Option<&str>,
) -> Result<(), String> {
    let Some(expected) = expected_hash else {
        return Ok(());
    };
    if fs::symlink_metadata(target_path).is_err() {
        return Err(format!(
            "FS_CONFLICT: File '{}' no longer exists on disk (expected {})",
            rel_path, expected
        ));
    }
    Ok(())
}

/// 写入前复核磁盘文件仍存在且 SHA-256 与 `expected_hash` 一致。
pub fn verify_expected_hash(
    write_dest: &Path,
    existed: bool,
    rel_path: &str,
    expected_hash: Option<&str>,
) -> Result<(), String> {
    let Some(expected) = expected_hash else {
        return Ok(());
    };
    if !existed {
        return Err(format!(
            "FS_CONFLICT: File '{}' no longer exists on disk (expected {})",
            rel_path, expected
        ));
    }
    let existing_bytes = fs::read(write_dest).map_err(|e| {
        format!(
            "Failed to read existing file '{}' for conflict check: {}",
            rel_path, e
        )
    })?;
    let actual = sha256_hex(&existing_bytes);
    if actual != expected {
        return Err(format!(
            "FS_CONFLICT: File '{}' was modified on disk (expected {}, actual {})",
            rel_path, expected, actual
        ));
    }
    Ok(())
}
