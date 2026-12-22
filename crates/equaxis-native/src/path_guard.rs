use ignore::gitignore::GitignoreBuilder;
use ignore::WalkBuilder;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Strip the Windows verbatim path prefix (`\\?\` or `\\?\UNC\`) so paths
/// returned to JS/Git/UI remain clean and comparable.
pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if raw
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case(r"\\?\UNC\"))
        {
            return PathBuf::from(format!(r"\\{}", &raw[8..]));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// Canonicalize an existing path and strip Windows `\\?\` verbatim prefixes.
pub fn canonical_path(path: &Path) -> Result<PathBuf, String> {
    let raw = path.to_string_lossy();
    if raw.contains('\0') {
        return Err("Path contains invalid NUL byte".to_string());
    }
    let canon = fs::canonicalize(path)
        .map_err(|e| format!("Failed to canonicalize path '{}': {}", raw, e))?;
    Ok(strip_windows_verbatim(&canon))
}

/// Normalize a relative path using forward slashes (`/`) across all platforms.
pub fn normalize_rel_slashes(path: &Path) -> String {
    let mut parts = Vec::new();
    for comp in path.components() {
        if let Component::Normal(seg) = comp {
            parts.push(seg.to_string_lossy().into_owned());
        }
    }
    parts.join("/")
}

/// Validate and canonicalize an existing workspace root directory.
pub fn validate_root_dir(root: &str) -> Result<PathBuf, String> {
    if root.is_empty() {
        return Err("Root directory must not be empty".to_string());
    }
    if root.contains('\0') {
        return Err("Root directory contains invalid NUL byte".to_string());
    }
    let canon = canonical_path(Path::new(root))?;
    if !canon.is_dir() {
        return Err(format!(
            "Workspace root is not a directory: {}",
            canon.display()
        ));
    }
    Ok(canon)
}

fn is_windows_reserved_device_name(seg: &str) -> bool {
    let trimmed = seg.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return false;
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn validate_segment_safety(seg: &str, original_rel: &str) -> Result<(), String> {
    if seg.is_empty() || seg == "." {
        return Ok(());
    }
    if seg == ".." {
        return Err(format!(
            "Parent traversal ('..') is not allowed: '{}'",
            original_rel
        ));
    }
    if seg.contains(':') {
        return Err(format!(
            "Colons / NTFS alternate data streams are not allowed in relative path: '{}'",
            original_rel
        ));
    }
    if seg.ends_with('.') || seg.ends_with(' ') {
        return Err(format!(
            "Trailing dot or space in path segment is not allowed: '{}'",
            original_rel
        ));
    }
    if is_windows_reserved_device_name(seg) {
        return Err(format!(
            "Windows reserved device name is not allowed in path: '{}'",
            original_rel
        ));
    }
    Ok(())
}

/// Validate a relative path inside a workspace sandbox.
/// Rejects NUL bytes, `..` traversal segments, absolute paths, Windows drive/UNC prefixes,
/// NTFS alternate data streams (`:`), trailing dots/spaces, and Windows reserved device names.
pub fn validate_rel_path(rel: &str) -> Result<PathBuf, String> {
    if rel.contains('\0') {
        return Err("Relative path contains invalid NUL byte".to_string());
    }

    if rel.is_empty() || rel == "." {
        return Ok(PathBuf::new());
    }

    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "Whitespace-only relative path is not allowed: '{}'",
            rel
        ));
    }

    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(format!("Absolute paths are not allowed: '{}'", rel));
    }

    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("Windows drive paths are not allowed: '{}'", rel));
    }

    for raw_seg in rel.split(['/', '\\']) {
        validate_segment_safety(raw_seg, rel)?;
    }

    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                for sub in s.split(['/', '\\']) {
                    validate_segment_safety(sub, rel)?;
                    if !sub.is_empty() && sub != "." {
                        clean.push(sub);
                    }
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!("Parent traversal ('..') is not allowed: '{}'", rel));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!("Absolute paths are not allowed: '{}'", rel));
            }
        }
    }

    Ok(clean)
}

/// Validate a non-empty relative path (e.g. for file reading or discarding).
pub fn validate_non_empty_rel_path(rel: &str) -> Result<PathBuf, String> {
    let clean = validate_rel_path(rel)?;
    if clean.as_os_str().is_empty() {
        return Err("Relative file path must not be empty".to_string());
    }
    Ok(clean)
}

/// Validate a single safe directory name (no separators, no traversal, no leading dash, no trailing dots/spaces, no Windows reserved device names).
pub fn validate_single_dir_name(name: &str) -> Result<String, String> {
    if name.ends_with(' ') || name.ends_with('.') {
        return Err(format!(
            "Invalid directory name (trailing dot or space): '{}'",
            name
        ));
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Directory name must not be empty".to_string());
    }
    if trimmed.chars().any(|c| c.is_control())
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('-')
        || trimmed.ends_with('.')
        || is_windows_reserved_device_name(trimmed)
    {
        return Err(format!("Invalid directory name: '{}'", name));
    }
    Ok(trimmed.to_string())
}

/// Check if `canon_target` resides inside `canon_root`.
pub fn is_within_root(canon_root: &Path, canon_target: &Path) -> bool {
    let root = strip_windows_verbatim(canon_root);
    let target = strip_windows_verbatim(canon_target);

    #[cfg(windows)]
    {
        let mut r_comps = root.components();
        let mut t_comps = target.components();
        loop {
            match (r_comps.next(), t_comps.next()) {
                (None, _) => return true,
                (Some(_), None) => return false,
                (Some(rc), Some(tc)) => {
                    let rs = rc.as_os_str().to_string_lossy().to_lowercase();
                    let ts = tc.as_os_str().to_string_lossy().to_lowercase();
                    if rs != ts {
                        return false;
                    }
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        target.starts_with(&root)
    }
}

/// Extract the relative path of `canon_target` inside `canon_root` (ignoring Windows drive case and verbatim prefixes).
pub fn relative_path_within_root(canon_root: &Path, canon_target: &Path) -> Option<PathBuf> {
    let root = strip_windows_verbatim(canon_root);
    let target = strip_windows_verbatim(canon_target);

    if !is_within_root(&root, &target) {
        return None;
    }

    let root_count = root.components().count();
    let mut rel = PathBuf::new();
    for comp in target.components().skip(root_count) {
        if let Component::Normal(seg) = comp {
            rel.push(seg);
        }
    }
    Some(rel)
}

/// Resolve an existing relative path inside `root`, rejecting traversal and symlink escapes.
pub fn resolve_sandboxed_existing_path(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let canon_root = canonical_path(root)?;
    if !canon_root.is_dir() {
        return Err(format!(
            "Workspace root is not a directory: {}",
            canon_root.display()
        ));
    }

    let clean_rel = validate_rel_path(rel_path)?;
    let candidate = if clean_rel.as_os_str().is_empty() {
        canon_root.clone()
    } else {
        canon_root.join(&clean_rel)
    };

    let canon_target = canonical_path(&candidate)?;
    if !is_within_root(&canon_root, &canon_target) {
        return Err(format!(
            "Sandbox violation: '{}' resolves outside workspace root",
            rel_path
        ));
    }

    Ok(canon_target)
}

/// Resolve a relative path inside `root` that may not exist yet, while still rejecting
/// traversal and intermediate/dangling symlink escapes.
pub fn resolve_sandboxed_path_allow_missing(
    root: &Path,
    rel_path: &str,
) -> Result<PathBuf, String> {
    let canon_root = canonical_path(root)?;
    let clean_rel = validate_non_empty_rel_path(rel_path)?;
    let target = canon_root.join(&clean_rel);

    // If the target itself exists (including as a dangling symlink), verify it doesn't escape.
    if fs::symlink_metadata(&target).is_ok() {
        let canon_target = canonical_path(&target).map_err(|_| {
            format!(
                "Sandbox violation: '{}' is a broken or unreadable symlink",
                rel_path
            )
        })?;
        if !is_within_root(&canon_root, &canon_target) {
            return Err(format!(
                "Sandbox violation: '{}' resolves outside workspace root",
                rel_path
            ));
        }
        return Ok(canon_target);
    }

    // Walk up until the deepest existing ancestor, canonicalize it, and verify containment.
    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = target.as_path();
    loop {
        if fs::symlink_metadata(cursor).is_ok() {
            let canon_ancestor = canonical_path(cursor)?;
            if !is_within_root(&canon_root, &canon_ancestor) {
                return Err(format!(
                    "Sandbox violation: ancestor of '{}' escapes workspace root",
                    rel_path
                ));
            }
            let mut result = canon_ancestor;
            for part in missing_tail.into_iter().rev() {
                result.push(part);
            }
            return Ok(result);
        }

        match (cursor.file_name(), cursor.parent()) {
            (Some(name), Some(parent)) => {
                missing_tail.push(name.to_os_string());
                cursor = parent;
            }
            _ => {
                return Err(format!(
                    "Unable to resolve path '{}' within workspace root",
                    rel_path
                ));
            }
        }
    }
}

/// Check whether metadata represents a symlink or Windows reparse point (including NTFS junctions).
pub fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// Remove a file, symlink, Windows directory symlink/junction, or directory
/// without dereferencing a leaf symlink or reparse point.
/// Returns `Ok(true)` if an entry was removed, `Ok(false)` if missing or skipped.
pub fn remove_unfollowed_entry(target: &Path, allow_nonempty_dir: bool) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("Failed to inspect '{}': {}", target.display(), e)),
    };

    if is_symlink_or_reparse(&meta) {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
            if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                fs::remove_dir(target).map_err(|e| {
                    format!(
                        "Failed to remove symlink/junction '{}': {}",
                        target.display(),
                        e
                    )
                })?;
                return Ok(true);
            }
        }
        fs::remove_file(target)
            .map_err(|e| format!("Failed to remove symlink '{}': {}", target.display(), e))?;
        return Ok(true);
    }

    if meta.is_dir() {
        if !allow_nonempty_dir {
            return Ok(false);
        }
        fs::remove_dir_all(target)
            .map_err(|e| format!("Failed to remove directory '{}': {}", target.display(), e))?;
        return Ok(true);
    }

    fs::remove_file(target)
        .map_err(|e| format!("Failed to remove file '{}': {}", target.display(), e))?;
    Ok(true)
}

/// Resolve a relative path inside `root` without dereferencing the leaf path itself,
/// while rejecting traversal and any intermediate symlink/reparse point components.
pub fn resolve_sandboxed_leaf_no_follow(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let canon_root = canonical_path(root)?;
    if !canon_root.is_dir() {
        return Err(format!(
            "Workspace root is not a directory: {}",
            canon_root.display()
        ));
    }
    let clean_rel = validate_non_empty_rel_path(rel_path)?;
    let mut cursor = canon_root.clone();

    if let Some(parent_rel) = clean_rel.parent() {
        for comp in parent_rel.components() {
            let Component::Normal(seg) = comp else {
                return Err(format!("Invalid relative path component in '{}'", rel_path));
            };
            cursor.push(seg);
            match fs::symlink_metadata(&cursor) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err(format!(
                            "Sandbox violation: parent component of '{}' is a symlink or reparse point",
                            rel_path
                        ));
                    }
                    if !meta.is_dir() {
                        break;
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    break;
                }
                Err(e) => {
                    return Err(format!(
                        "Failed to inspect parent component '{}' of '{}': {}",
                        cursor.display(),
                        rel_path,
                        e
                    ));
                }
            }
        }
    }

    let _leaf_name = clean_rel
        .file_name()
        .ok_or_else(|| format!("Invalid relative file path '{}'", rel_path))?;
    let full_target = canon_root.join(&clean_rel);

    if !is_within_root(&canon_root, &full_target) {
        return Err(format!(
            "Sandbox violation: '{}' resolves outside workspace root",
            rel_path
        ));
    }

    Ok(full_target)
}

/// Read from a pipe/stream up to `max_bytes`, returning `(bytes, truncated)`.
pub fn read_pipe_bounded_flagged<R: std::io::Read>(
    mut reader: R,
    max_bytes: usize,
) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() <= max_bytes {
                    let room = (max_bytes + 1).saturating_sub(out.len());
                    let take = n.min(room);
                    out.extend_from_slice(&chunk[..take]);
                }
                if out.len() > max_bytes {
                    truncated = true;
                    break;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if truncated {
        out.truncate(max_bytes);
    }
    (out, truncated)
}

/// Strip a monorepo workspace relative prefix from a normalized forward-slash path.
pub fn strip_workspace_prefix<'a>(rel_slash: &'a str, ws_prefix: &str) -> Option<&'a str> {
    let prefix = format!("{}/", ws_prefix);
    #[cfg(windows)]
    let matched = rel_slash.len() > prefix.len()
        && rel_slash
            .get(..prefix.len())
            .map(|p| p.eq_ignore_ascii_case(&prefix))
            .unwrap_or(false);
    #[cfg(not(windows))]
    let matched = rel_slash.starts_with(&prefix);
    matched.then(|| &rel_slash[prefix.len()..])
}

/// Alias matching sandboxed path resolution allowing non-existent targets inside `root`.
pub fn resolve_sandboxed(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    resolve_sandboxed_path_allow_missing(root, rel_path)
}

fn has_unsafe_include_rule(raw_line: &str) -> bool {
    if raw_line.contains('\0') {
        return true;
    }
    let trimmed = raw_line.trim();
    let pattern = trimmed.strip_prefix('!').unwrap_or(trimmed).trim();
    if pattern.is_empty() {
        return false;
    }
    let bytes = pattern.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return true;
    }
    if pattern.starts_with(r"\\") {
        return true;
    }
    pattern.split(['/', '\\']).any(|seg| seg == "..")
}

fn is_glob_pattern(pattern: &str) -> bool {
    pattern.contains('*') || pattern.contains('?') || pattern.contains('[')
}

/// Parse `.worktreeinclude` in `source_root` and safely copy matching files into `target_root`.
/// Returns `(copied_includes, skipped_includes)`.
pub fn sync_worktree_includes(
    source_root: &Path,
    target_root: &Path,
) -> Result<(Vec<String>, Vec<String>), String> {
    let canon_source = canonical_path(source_root)?;
    let canon_target = canonical_path(target_root)?;

    let include_candidate = canon_source.join(".worktreeinclude");
    if fs::symlink_metadata(&include_candidate).is_err() {
        return Ok((Vec::new(), Vec::new()));
    }

    let canon_include = resolve_sandboxed_existing_path(&canon_source, ".worktreeinclude")?;
    let raw_content = fs::read_to_string(&canon_include)
        .map_err(|e| format!("Failed to read .worktreeinclude: {}", e))?;

    let mut builder = GitignoreBuilder::new(&canon_source);
    let mut positive_count = 0usize;
    let mut literal_rules: Vec<String> = Vec::new();
    let mut skipped_includes: Vec<String> = Vec::new();
    let mut skipped_seen: HashSet<String> = HashSet::new();
    let mut allow_node_modules = false;
    let mut allow_target = false;

    for raw_line in raw_content.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }

        if has_unsafe_include_rule(line) {
            if skipped_seen.insert(line.to_string()) {
                skipped_includes.push(line.to_string());
            }
            continue;
        }

        let normalized = line.replace('\\', "/");
        let is_negated = normalized.starts_with('!');
        let pattern_body = normalized.strip_prefix('!').unwrap_or(&normalized).trim();

        if pattern_body.contains("node_modules") {
            allow_node_modules = true;
        }
        if pattern_body == "target"
            || pattern_body.starts_with("target/")
            || pattern_body.contains("/target")
        {
            allow_target = true;
        }

        // Reject OS-absolute paths like `/etc/passwd` when they don't look like
        // single-dotfile repo anchors, OR wait: in gitignore `/foo` is repo-anchored.
        // Because we ONLY scan inside `canon_source`, OS files outside the repo can never be read.
        if let Err(err) = builder.add_line(None, &normalized) {
            let label = format!("{} ({})", line, err);
            if skipped_seen.insert(label.clone()) {
                skipped_includes.push(label);
            }
            continue;
        }

        if !is_negated {
            positive_count += 1;
            if !is_glob_pattern(pattern_body) {
                let clean_lit = pattern_body.trim_matches('/').to_string();
                if !clean_lit.is_empty() {
                    literal_rules.push(clean_lit);
                }
            }
        }
    }

    if positive_count == 0 {
        return Ok((Vec::new(), skipped_includes));
    }

    let matcher = builder
        .build()
        .map_err(|e| format!("Failed to compile .worktreeinclude rules: {}", e))?;

    let mut copied_includes: Vec<String> = Vec::new();
    let mut copied_seen: HashSet<String> = HashSet::new();

    let walker = WalkBuilder::new(&canon_source)
        .hidden(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .ignore(false)
        .parents(false)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name == ".git" {
                return false;
            }
            if !allow_node_modules && name == "node_modules" {
                return false;
            }
            if !allow_target && name == "target" {
                return false;
            }
            true
        })
        .build();

    for entry_res in walker {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };

        if entry.depth() == 0 {
            continue;
        }

        let file_type = match entry.file_type() {
            Some(ft) => ft,
            None => continue,
        };

        // Never follow symlinks blindly; skip directories (we copy matching files directly).
        if file_type.is_dir() {
            continue;
        }

        let entry_path = entry.path();
        let rel_os = match entry_path.strip_prefix(&canon_source) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let rel_str = normalize_rel_slashes(rel_os);
        if rel_str.is_empty() || rel_str == ".worktreeinclude" {
            continue;
        }

        if !matcher
            .matched_path_or_any_parents(entry_path, false)
            .is_ignore()
        {
            continue;
        }

        // Verify source file does not escape `canon_source` via symlink.
        let safe_src = match resolve_sandboxed_existing_path(&canon_source, &rel_str) {
            Ok(p) if p.is_file() => p,
            _ => {
                if skipped_seen.insert(rel_str.clone()) {
                    skipped_includes.push(rel_str);
                }
                continue;
            }
        };

        // Verify target destination does not escape `canon_target` via symlink.
        let safe_dst = match resolve_sandboxed_path_allow_missing(&canon_target, &rel_str) {
            Ok(p) => p,
            Err(_) => {
                if skipped_seen.insert(rel_str.clone()) {
                    skipped_includes.push(rel_str);
                }
                continue;
            }
        };

        // Never clobber an existing tracked file in the new worktree.
        if fs::symlink_metadata(&safe_dst).is_ok() {
            if skipped_seen.insert(rel_str.clone()) {
                skipped_includes.push(rel_str);
            }
            continue;
        }

        if let Some(parent) = safe_dst.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create directory '{}' for worktree include: {}",
                    parent.display(),
                    e
                )
            })?;
        }

        fs::copy(&safe_src, &safe_dst)
            .map_err(|e| format!("Failed to copy worktree include '{}': {}", rel_str, e))?;

        if copied_seen.insert(rel_str.clone()) {
            copied_includes.push(rel_str);
        }
    }

    // Any literal rule that didn't match anything copied or skipped is reported as skipped (missing).
    for lit in literal_rules {
        let prefix = format!("{}/", lit);
        let any_copied = copied_includes
            .iter()
            .any(|p| p == &lit || p.starts_with(&prefix));
        let any_skipped = skipped_includes
            .iter()
            .any(|p| p == &lit || p.starts_with(&prefix));
        if !any_copied && !any_skipped && skipped_seen.insert(lit.clone()) {
            skipped_includes.push(lit);
        }
    }

    copied_includes.sort();
    skipped_includes.sort();

    Ok((copied_includes, skipped_includes))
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

    #[cfg(windows)]
    fn create_ntfs_junction(link: &Path, target: &Path) {
        let out = std::process::Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("spawn cmd.exe mklink /J");
        assert!(
            out.status.success(),
            "mklink /J failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn rejects_nul_bytes_and_parent_traversal() {
        assert!(validate_rel_path(" ").is_err());
        assert!(validate_rel_path("   ").is_err());
        assert!(validate_rel_path("\t").is_err());
        let root_guard = TempDirGuard::new("equaxis-pg-ws");
        assert!(resolve_sandboxed_existing_path(&root_guard.path, "   ").is_err());

        assert!(validate_rel_path("a\0b").is_err());
        assert!(validate_rel_path("..").is_err());
        assert!(validate_rel_path("../secret").is_err());
        assert!(validate_rel_path("a/../../b").is_err());
        assert!(validate_rel_path("a\\..\\b").is_err());
        assert!(validate_rel_path("/etc/passwd").is_err());
        assert!(validate_rel_path("\\Windows\\System32").is_err());
        assert!(validate_rel_path("C:\\Users\\test").is_err());
        assert!(validate_rel_path("C:relative").is_err());
        assert!(validate_rel_path(".env:hidden").is_err());
        assert!(validate_rel_path("foo.txt::$DATA").is_err());
        assert!(validate_rel_path(".env.").is_err());
        assert!(validate_rel_path(".env ").is_err());
        assert!(validate_rel_path("dir/file.").is_err());
        assert!(validate_rel_path("CON.txt").is_err());
        assert!(validate_rel_path("nested/nul").is_err());

        assert_eq!(validate_rel_path("").unwrap(), PathBuf::new());
        assert_eq!(validate_rel_path(".").unwrap(), PathBuf::new());
        assert_eq!(
            validate_rel_path("src/main.rs").unwrap(),
            PathBuf::from("src").join("main.rs")
        );
    }

    #[test]
    fn strips_windows_verbatim_prefixes_properly() {
        #[cfg(windows)]
        {
            assert_eq!(
                strip_windows_verbatim(Path::new(r"\\?\C:\Users\EDY\repo")),
                PathBuf::from(r"C:\Users\EDY\repo")
            );
            assert_eq!(
                strip_windows_verbatim(Path::new(r"\\?\UNC\server\share\dir")),
                PathBuf::from(r"\\server\share\dir")
            );
            assert_eq!(
                strip_windows_verbatim(Path::new(r"\\?\unc\server\share\dir")),
                PathBuf::from(r"\\server\share\dir")
            );
        }
        assert_eq!(
            strip_windows_verbatim(Path::new("relative/path")),
            PathBuf::from("relative/path")
        );
    }

    #[test]
    fn validate_single_dir_name_rejects_reserved_trailing_and_control() {
        assert_eq!(
            validate_single_dir_name("valid-dir_1").unwrap(),
            "valid-dir_1"
        );
        assert!(validate_single_dir_name("CON").is_err());
        assert!(validate_single_dir_name("nul.txt").is_err());
        assert!(validate_single_dir_name("foo.").is_err());
        assert!(validate_single_dir_name("foo ").is_err());
        assert!(validate_single_dir_name("a\tb").is_err());
    }

    #[test]
    fn resolve_sandboxed_allows_inside_and_rejects_escape() {
        let root_guard = TempDirGuard::new("equaxis-pg-root");
        let outside_guard = TempDirGuard::new("equaxis-pg-outside");

        let sub = root_guard.path.join("src");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("hello.txt");
        fs::write(&file, "hello").unwrap();

        let resolved = resolve_sandboxed_existing_path(&root_guard.path, "src/hello.txt").unwrap();
        assert!(resolved.ends_with(Path::new("src").join("hello.txt")));
        assert!(!resolved.to_string_lossy().starts_with(r"\\?\"));

        let missing_resolved =
            resolve_sandboxed_path_allow_missing(&root_guard.path, "src/new_dir/new_file.txt")
                .unwrap();
        assert!(missing_resolved.ends_with(Path::new("src").join("new_dir").join("new_file.txt")));

        // Attempt direct traversal
        assert!(resolve_sandboxed_existing_path(&root_guard.path, "../outside").is_err());

        // Symlink / NTFS Junction escape test
        let outside_secret = outside_guard.path.join("secret.txt");
        fs::write(&outside_secret, "top-secret").unwrap();

        #[cfg(windows)]
        {
            let escape_junc = root_guard.path.join("escape_junc");
            create_ntfs_junction(&escape_junc, &outside_guard.path);
            assert!(
                resolve_sandboxed_existing_path(&root_guard.path, "escape_junc/secret.txt")
                    .is_err(),
                "NTFS junction escaping root must be rejected for existing path"
            );
            assert!(
                resolve_sandboxed_path_allow_missing(&root_guard.path, "escape_junc/new_file.txt")
                    .is_err(),
                "NTFS junction escaping root must be rejected for allow_missing path"
            );
            assert!(
                resolve_sandboxed_leaf_no_follow(&root_guard.path, "escape_junc/new_file.txt")
                    .is_err(),
                "NTFS junction escaping root must be rejected for leaf_no_follow path"
            );
        }

        let link_path = root_guard.path.join("escape_link.txt");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_secret, &link_path).expect("create unix symlink");
            let res = resolve_sandboxed_existing_path(&root_guard.path, "escape_link.txt");
            assert!(res.is_err(), "symlink escaping root must be rejected");
        }
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_file(&outside_secret, &link_path) {
                Ok(()) => {
                    let res = resolve_sandboxed_existing_path(&root_guard.path, "escape_link.txt");
                    assert!(res.is_err(), "symlink escaping root must be rejected");
                }
                Err(e) if e.raw_os_error() == Some(1314) => {}
                Err(e) => panic!("unexpected error creating windows symlink_file: {}", e),
            }
        }
    }

    #[test]
    fn sync_worktree_includes_respects_rules_negations_and_safety() {
        let src_guard = TempDirGuard::new("equaxis-wt-src");
        let dst_guard = TempDirGuard::new("equaxis-wt-dst");

        fs::write(
            src_guard.path.join(".worktreeinclude"),
            "# comment\n.env*\n!.env.example\nconfig/local.json\n../outside_secret\nC:\\bad\\path\nmissing.txt\n",
        )
        .unwrap();

        fs::write(src_guard.path.join(".env"), "KEY=123").unwrap();
        fs::write(src_guard.path.join(".env.local"), "LOCAL=456").unwrap();
        fs::write(src_guard.path.join(".env.example"), "KEY=example").unwrap();
        fs::create_dir_all(src_guard.path.join("config")).unwrap();
        fs::write(src_guard.path.join("config").join("local.json"), "{}").unwrap();

        // Pre-create `.env.local` in dst to verify existing tracked files are not overwritten
        fs::write(dst_guard.path.join(".env.local"), "EXISTING=true").unwrap();

        let (copied, skipped) =
            sync_worktree_includes(&src_guard.path, &dst_guard.path).expect("sync succeeds");

        assert!(copied.contains(&".env".to_string()));
        assert!(copied.contains(&"config/local.json".to_string()));
        assert!(!copied.contains(&".env.example".to_string()));
        assert!(!copied.contains(&".env.local".to_string()));

        assert_eq!(
            fs::read_to_string(dst_guard.path.join(".env")).unwrap(),
            "KEY=123"
        );
        assert_eq!(
            fs::read_to_string(dst_guard.path.join(".env.local")).unwrap(),
            "EXISTING=true"
        );
        assert!(!dst_guard.path.join(".env.example").exists());

        assert!(skipped.contains(&"../outside_secret".to_string()));
        assert!(skipped.contains(&"C:\\bad\\path".to_string()));
        assert!(skipped.contains(&".env.local".to_string()));
        assert!(skipped.contains(&"missing.txt".to_string()));
    }

    #[test]
    fn leaf_no_follow_and_remove_preserves_symlink_and_junction_targets() {
        let root_guard = TempDirGuard::new("equaxis-leaf-nofol");
        let protected = root_guard.path.join("protected_src");
        fs::create_dir_all(&protected).unwrap();
        let important = protected.join("important.ts");
        fs::write(&important, "export const x = 42;\n").unwrap();

        #[cfg(windows)]
        {
            let junc = root_guard.path.join("tmp_junc");
            create_ntfs_junction(&junc, &protected);
            assert!(
                resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_junc/important.ts")
                    .is_err(),
                "intermediate NTFS junction component must be rejected by leaf_no_follow"
            );
            let leaf = resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_junc").unwrap();
            assert_eq!(leaf.file_name().and_then(|n| n.to_str()), Some("tmp_junc"));
            assert!(remove_unfollowed_entry(&leaf, true).unwrap());
            assert!(
                fs::symlink_metadata(&junc).is_err(),
                "junction must be removed"
            );
            assert!(
                important.is_file(),
                "target file inside protected_src must survive"
            );
        }

        let dir_link = root_guard.path.join("tmp_dir_link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&protected, &dir_link).expect("create dir symlink");
            let leaf = resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_dir_link").unwrap();
            assert_eq!(
                leaf.file_name().and_then(|n| n.to_str()),
                Some("tmp_dir_link")
            );
            assert!(remove_unfollowed_entry(&leaf, true).unwrap());
            assert!(fs::symlink_metadata(&dir_link).is_err());
            assert!(important.is_file());
        }
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_dir(&protected, &dir_link) {
                Ok(()) => {
                    let leaf =
                        resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_dir_link").unwrap();
                    assert_eq!(
                        leaf.file_name().and_then(|n| n.to_str()),
                        Some("tmp_dir_link")
                    );
                    assert!(remove_unfollowed_entry(&leaf, true).unwrap());
                    assert!(fs::symlink_metadata(&dir_link).is_err());
                    assert!(important.is_file());
                }
                Err(e) if e.raw_os_error() == Some(1314) => {}
                Err(e) => panic!("unexpected error creating symlink_dir: {}", e),
            }
        }

        let file_link = root_guard.path.join("tmp_file_link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&important, &file_link).expect("create file symlink");
            let leaf = resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_file_link").unwrap();
            assert_eq!(
                leaf.file_name().and_then(|n| n.to_str()),
                Some("tmp_file_link")
            );
            assert!(remove_unfollowed_entry(&leaf, false).unwrap());
            assert!(fs::symlink_metadata(&file_link).is_err());
            assert!(important.is_file());
        }
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_file(&important, &file_link) {
                Ok(()) => {
                    let leaf = resolve_sandboxed_leaf_no_follow(&root_guard.path, "tmp_file_link")
                        .unwrap();
                    assert_eq!(
                        leaf.file_name().and_then(|n| n.to_str()),
                        Some("tmp_file_link")
                    );
                    assert!(remove_unfollowed_entry(&leaf, false).unwrap());
                    assert!(fs::symlink_metadata(&file_link).is_err());
                    assert!(important.is_file());
                }
                Err(e) if e.raw_os_error() == Some(1314) => {}
                Err(e) => panic!("unexpected error creating symlink_file: {}", e),
            }
        }
    }

    #[test]
    fn resolve_sandboxed_leaf_no_follow_handles_missing_and_file_parents() {
        let root_guard = TempDirGuard::new("equaxis-leaf-missing");
        let root = &root_guard.path;
        let canon_root = canonical_path(root).unwrap();

        let missing = resolve_sandboxed_leaf_no_follow(root, "a/b/c.txt").unwrap();
        assert_eq!(missing, canon_root.join("a").join("b").join("c.txt"));

        fs::create_dir_all(root.join("existing")).unwrap();
        let partial =
            resolve_sandboxed_leaf_no_follow(root, "existing/missing_sub/leaf.txt").unwrap();
        assert_eq!(
            partial,
            canon_root
                .join("existing")
                .join("missing_sub")
                .join("leaf.txt")
        );

        // Regular file in an intermediate segment must trigger break and preserve the full relative path.
        fs::write(root.join("as_file"), "content").unwrap();
        let under_file = resolve_sandboxed_leaf_no_follow(root, "as_file/sub/leaf.txt").unwrap();
        assert_eq!(
            under_file,
            canon_root.join("as_file").join("sub").join("leaf.txt")
        );

        #[cfg(unix)]
        {
            let outside = TempDirGuard::new("equaxis-leaf-outside");
            let sym = root.join("sym_parent");
            std::os::unix::fs::symlink(&outside.path, &sym).unwrap();
            let err =
                resolve_sandboxed_leaf_no_follow(root, "sym_parent/sub/leaf.txt").unwrap_err();
            assert!(err.contains("symlink"), "unexpected error: {}", err);
        }
    }
}
