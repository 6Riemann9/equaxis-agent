use super::acl::{
    apply_ace_for_cap_sid, apply_ace_for_cap_sid_with_inheritance, apply_low_mandatory_label,
    canonical_win_path_key, canonicalize_non_reparse_path, dacl_contains_sid,
    normalize_win_path_key, AclCleanupGuard,
};
use super::ffi::{
    DENY_ACCESS, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DENY_WRITE_RIGHTS, FILE_READ_ONLY_RIGHTS,
    FILE_TRAVERSE_ONLY_RIGHTS, FILE_WRITE_RIGHTS_RWX_DELETE, GRANT_ACCESS, NO_INHERITANCE,
};
use super::token::create_all_app_packages_sid;
use super::types::SandboxExecParams;
use std::collections::{HashSet, VecDeque};
use std::ffi::c_void;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

const MAX_ACL_WALK_ENTRIES: usize = 32_768;
const MAX_ACL_WALK_DEPTH: usize = 64;

const SKIP_WALK_DIRS: &[&str] = &["node_modules", ".git", ".venv", "venv", "__pycache__"];

/// 构建/输出目录：即使已存在也必须对目录本身授权（避免 `out/`、`dist/`、`build/` 内新建文件报 EPERM）；
/// 直接子项不多时一并遍历，大目录则仅授权目录本身以维持 O(1) 延迟。
const SHALLOW_OUTPUT_DIRS: &[&str] = &[
    "out", "dist", "build", "target", ".next", ".nuxt", ".cache", "coverage", ".turbo",
];
const MAX_SHALLOW_OUTPUT_ENTRIES: usize = 64;

/// 有限深度收集需要 O(1) ACL 授权的可写目标路径，严格跳过重型依赖/构建目录与受保护目标，避免遍历 8 万文件卡死。
fn collect_writable_targets(
    root: &Path,
    protected_keys: &HashSet<String>,
    max_entries: usize,
    max_depth: usize,
) -> Vec<PathBuf> {
    let mut results = Vec::new();
    let Ok(root_meta) = fs::symlink_metadata(root) else {
        return results;
    };
    if root_meta.file_type().is_symlink()
        || (root_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return results;
    }
    if protected_keys.contains(&normalize_win_path_key(root)) {
        return results;
    }
    results.push(root.to_path_buf());
    if !root_meta.is_dir() {
        return results;
    }

    let mut queue = VecDeque::new();
    queue.push_back((root.to_path_buf(), 0usize));

    while let Some((dir, depth)) = queue.pop_front() {
        if results.len() >= max_entries || depth >= max_depth {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if results.len() >= max_entries {
                break;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink()
                || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            {
                continue;
            }
            if protected_keys.contains(&normalize_win_path_key(&path)) {
                continue;
            }
            if meta.is_dir() {
                let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if SKIP_WALK_DIRS.iter().any(|skip| *skip == name_lower) {
                    continue;
                }
                results.push(path.clone());
                if SHALLOW_OUTPUT_DIRS.iter().any(|d| *d == name_lower) {
                    let is_small = fs::read_dir(&path)
                        .map(|it| {
                            it.take(MAX_SHALLOW_OUTPUT_ENTRIES + 1).count()
                                <= MAX_SHALLOW_OUTPUT_ENTRIES
                        })
                        .unwrap_or(false);
                    if is_small {
                        queue.push_back((path, depth + 1));
                    }
                    continue;
                }
                queue.push_back((path, depth + 1));
            } else {
                results.push(path);
            }
        }
    }
    results
}

fn is_windows_system_or_root_path(path: &Path) -> bool {
    let key = normalize_win_path_key(path);
    if key.len() <= 3 && key.as_bytes().get(1) == Some(&b':') {
        return true;
    }
    let sys_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let sys_key = normalize_win_path_key(Path::new(&sys_root));
    key == sys_key || key.starts_with(&format!("{}\\", sys_key))
}

/// 判断目录是否属于宿主机共享用户配置/系统临时/公共根目录（如 `%USERPROFILE%`、`%APPDATA%`、`%LOCALAPPDATA%`、`%TEMP%`、`C:\Users`）。
/// 绝不能在这些共享目录上写入单次运行的 AppContainer Package SID ACE，否则会与宿主机并发 Low IL / Restricted Token 进程冲突。
fn is_shared_windows_ancestor_boundary(path: &Path) -> bool {
    let key = normalize_win_path_key(path);
    let sys_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
    let users_key = normalize_win_path_key(Path::new(&format!(
        r"{}\Users",
        sys_drive.trim_end_matches('\\')
    )));
    if key == users_key {
        return true;
    }
    for env_key in [
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PUBLIC",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
    ] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = Path::new(trimmed);
                if key == canonical_win_path_key(p) {
                    return true;
                }
                if matches!(env_key, "APPDATA" | "LOCALAPPDATA") {
                    if let Some(parent) = p.parent() {
                        if key == canonical_win_path_key(parent) {
                            return true;
                        }
                    }
                }
                if env_key == "USERPROFILE" && key == canonical_win_path_key(&p.join("AppData")) {
                    return true;
                }
            }
        }
    }
    let temp_key = canonical_win_path_key(&std::env::temp_dir());
    key == temp_key
}

fn find_env_case_insensitive(env: &[(String, String)], target: &str) -> Option<String> {
    env.iter()
        .rev()
        .find(|(k, _)| k.eq_ignore_ascii_case(target))
        .map(|(_, v)| v.clone())
}

fn resolve_executable_path(command: &str, env: &[(String, String)], cwd: &Path) -> Option<PathBuf> {
    let trimmed = command.trim().trim_matches('"');
    if trimmed.is_empty() {
        return None;
    }
    let pathext_raw = find_env_case_insensitive(env, "PATHEXT")
        .or_else(|| std::env::var("PATHEXT").ok())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
    let exts: Vec<String> = pathext_raw
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let probe_candidate = |base: &Path| -> Option<PathBuf> {
        if base.is_file() {
            return Some(base.to_path_buf());
        }
        if base.extension().is_none() {
            let s = base.to_string_lossy();
            for ext in &exts {
                let with_ext = PathBuf::from(format!("{}{}", s, ext));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
        None
    };

    if trimmed.contains('\\') || trimmed.contains('/') {
        let p = Path::new(trimmed);
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        return probe_candidate(&joined);
    }

    let path_env = find_env_case_insensitive(env, "PATH")
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    for dir in std::env::split_paths(&path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(found) = probe_candidate(&dir.join(trimmed)) {
            return Some(found);
        }
    }
    None
}

pub(super) fn apply_writable_and_protected_acls(
    params: &SandboxExecParams,
    acl_guard: &mut AclCleanupGuard,
) -> Result<(HashSet<String>, HashSet<String>), String> {
    let protected_keys: HashSet<String> = params
        .protected_paths
        .iter()
        .map(|p| canonical_win_path_key(Path::new(p)))
        .collect();

    let mut allow_roots: Vec<String> = params.writable_paths.clone();
    if let Some(ref tmp_dir) = params.isolated_temp_dir {
        allow_roots.push(tmp_dir.clone());
    }
    let mut visited_keys = HashSet::new();
    for root_str in &allow_roots {
        let raw_root = Path::new(root_str);
        // 先检查重解析点再规范化，确保 8.3 短路径与 `.`/`..` 全部收敛为唯一规范根而不穿透符号链接或 Junction
        let Ok(root_meta) = fs::symlink_metadata(raw_root) else {
            continue;
        };
        if root_meta.file_type().is_symlink()
            || (root_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            continue;
        }
        let canon_root = canonicalize_non_reparse_path(raw_root);
        let targets = collect_writable_targets(
            &canon_root,
            &protected_keys,
            MAX_ACL_WALK_ENTRIES,
            MAX_ACL_WALK_DEPTH,
        );
        for p in targets {
            let key = normalize_win_path_key(&p);
            if !visited_keys.insert(key) {
                continue;
            }
            if let Err(err) = apply_ace_for_cap_sid(
                &p,
                acl_guard.cap_sid(),
                GRANT_ACCESS,
                FILE_WRITE_RIGHTS_RWX_DELETE,
            ) {
                if p == canon_root {
                    return Err(err);
                }
                continue;
            }
            acl_guard.track(&p);
            match apply_low_mandatory_label(&p) {
                Ok(true) => acl_guard.track_label(&p),
                Err(err) if p == canon_root && acl_guard.write_root_warning.is_none() => {
                    // A failed label keeps the stricter OS policy. Reads remain possible.
                    acl_guard.write_root_warning = Some(format!(
                        "[SANDBOX_WRITE_ROOT] Windows could not label {} for sandbox writes. Use a workspace owned and fully controlled by your account. {}",
                        p.display(), err
                    ));
                }
                // Individual read-only descendants should not block the rest of the workspace.
                _ => {}
            }
        }
    }

    for protected in &params.protected_paths {
        let raw_p = Path::new(protected);
        let Ok(meta) = fs::symlink_metadata(raw_p) else {
            continue;
        };
        if meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            continue;
        }
        let canon_p = canonicalize_non_reparse_path(raw_p);
        acl_guard.track(&canon_p);
        apply_ace_for_cap_sid(
            &canon_p,
            acl_guard.cap_sid(),
            DENY_ACCESS,
            FILE_DENY_WRITE_RIGHTS,
        )?;
    }

    Ok((protected_keys, visited_keys))
}

fn grant_read_only_path_for_appcontainer(
    path: &Path,
    ac_sid: *mut c_void,
    all_app_packages_sid: *mut c_void,
    acl_guard: &mut AclCleanupGuard,
    visited_keys: &mut HashSet<String>,
    required: bool,
) -> Result<(), String> {
    if is_windows_system_or_root_path(path) {
        return Ok(());
    }
    let key = normalize_win_path_key(path);
    if !visited_keys.insert(key) {
        return Ok(());
    }
    if dacl_contains_sid(path, all_app_packages_sid) {
        return Ok(());
    }
    match apply_ace_for_cap_sid(path, ac_sid, GRANT_ACCESS, FILE_READ_ONLY_RIGHTS) {
        Ok(()) => {
            acl_guard.track(path);
            Ok(())
        }
        Err(err) => {
            if required {
                Err(err)
            } else {
                Ok(())
            }
        }
    }
}

fn grant_ancestor_traverse_for_appcontainer(
    leaf_path: &Path,
    ac_sid: *mut c_void,
    all_app_packages_sid: *mut c_void,
    protected_keys: &HashSet<String>,
    visited_keys: &mut HashSet<String>,
    acl_guard: &mut AclCleanupGuard,
) {
    let Ok(leaf_meta) = fs::symlink_metadata(leaf_path) else {
        return;
    };
    if leaf_meta.file_type().is_symlink()
        || (leaf_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return;
    }
    let canon_leaf = canonicalize_non_reparse_path(leaf_path);
    let mut cursor = canon_leaf.parent();
    while let Some(anc) = cursor {
        if is_windows_system_or_root_path(anc) || is_shared_windows_ancestor_boundary(anc) {
            break;
        }
        let Ok(anc_meta) = fs::symlink_metadata(anc) else {
            cursor = anc.parent();
            continue;
        };
        if anc_meta.file_type().is_symlink()
            || (anc_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            cursor = anc.parent();
            continue;
        }
        let key = normalize_win_path_key(anc);
        if protected_keys.contains(&key) || !visited_keys.insert(key) {
            cursor = anc.parent();
            continue;
        }
        if dacl_contains_sid(anc, all_app_packages_sid) {
            cursor = anc.parent();
            continue;
        }
        if apply_ace_for_cap_sid_with_inheritance(
            anc,
            ac_sid,
            GRANT_ACCESS,
            FILE_TRAVERSE_ONLY_RIGHTS,
            NO_INHERITANCE,
        )
        .is_ok()
        {
            acl_guard.track(anc);
        }
        cursor = anc.parent();
    }
}

pub(super) fn apply_appcontainer_readonly_runtime_acls(
    params: &SandboxExecParams,
    cwd_path: &Path,
    protected_keys: &HashSet<String>,
    visited_keys: &mut HashSet<String>,
    acl_guard: &mut AclCleanupGuard,
) -> Result<(), String> {
    let all_app_packages = create_all_app_packages_sid()?;
    let ac_sid = acl_guard.cap_sid();

    // 1. 为未在 writablePaths 中的 cwd 及 readOnlyPaths 授予只读执行权限（RX），保持 Medium IL 防越权写
    for ro_str in params
        .read_only_paths
        .iter()
        .map(String::as_str)
        .chain(std::iter::once(params.cwd.as_str()))
    {
        let raw_ro = Path::new(ro_str);
        let Ok(ro_meta) = fs::symlink_metadata(raw_ro) else {
            continue;
        };
        if ro_meta.file_type().is_symlink()
            || (ro_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            continue;
        }
        let ro_path = canonicalize_non_reparse_path(raw_ro);
        if is_windows_system_or_root_path(&ro_path) {
            continue;
        }
        let targets = collect_writable_targets(
            &ro_path,
            protected_keys,
            MAX_ACL_WALK_ENTRIES,
            MAX_ACL_WALK_DEPTH,
        );
        for p in targets {
            let is_root = p == ro_path;
            grant_read_only_path_for_appcontainer(
                &p,
                ac_sid,
                all_app_packages.raw(),
                acl_guard,
                visited_keys,
                is_root,
            )?;
        }
    }

    // 2. 为非系统目录中的可执行文件及其同目录 DLL 依赖授予临时 RX（若无 WRITE_DAC 且缺少 ALL APPLICATION PACKAGES 则诚实报错以便安全回退）
    let resolved_exe_path = resolve_executable_path(&params.command, &params.env, cwd_path);
    if let Some(ref exe_path) = resolved_exe_path {
        if !is_windows_system_or_root_path(exe_path) {
            grant_read_only_path_for_appcontainer(
                exe_path,
                ac_sid,
                all_app_packages.raw(),
                acl_guard,
                visited_keys,
                true,
            )?;
            if let Some(parent) = exe_path.parent() {
                if !is_windows_system_or_root_path(parent) {
                    grant_read_only_path_for_appcontainer(
                        parent,
                        ac_sid,
                        all_app_packages.raw(),
                        acl_guard,
                        visited_keys,
                        true,
                    )?;
                    if let Ok(entries) = fs::read_dir(parent) {
                        for entry in entries.flatten().take(128) {
                            let sib = entry.path();
                            if sib.is_file()
                                && sib
                                    .extension()
                                    .and_then(|e| e.to_str())
                                    .map(|e| e.eq_ignore_ascii_case("dll"))
                                    .unwrap_or(false)
                            {
                                let _ = grant_read_only_path_for_appcontainer(
                                    &sib,
                                    ac_sid,
                                    all_app_packages.raw(),
                                    acl_guard,
                                    visited_keys,
                                    false,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. 为工作目录/可写/临时/只读/非系统可执行路径的严格祖先目录授予非继承的最小遍历权限（FILE_TRAVERSE | FILE_READ_ATTRIBUTES），
    //    确保 powershell.exe 等逐级校验路径段的进程不会在 AppContainer 中把 CWD 降级为 C:\ 且不会泄露祖先目录列举/读写权限。
    let mut traverse_roots: Vec<PathBuf> = vec![cwd_path.to_path_buf()];
    traverse_roots.extend(params.writable_paths.iter().map(PathBuf::from));
    if let Some(ref tmp_dir) = params.isolated_temp_dir {
        traverse_roots.push(PathBuf::from(tmp_dir));
    }
    traverse_roots.extend(params.read_only_paths.iter().map(PathBuf::from));
    if let Some(ref exe_path) = resolved_exe_path {
        if !is_windows_system_or_root_path(exe_path) {
            traverse_roots.push(exe_path.clone());
        }
    }
    for root in &traverse_roots {
        grant_ancestor_traverse_for_appcontainer(
            root,
            ac_sid,
            all_app_packages.raw(),
            protected_keys,
            visited_keys,
            acl_guard,
        );
    }

    Ok(())
}
