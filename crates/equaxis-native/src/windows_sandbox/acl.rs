use super::ffi::{
    AceHeader, AclSizeInformation, ByHandleFileInformation,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, CreateFileW, CreateMutexW, DeleteAce,
    EqualSid, ExplicitAccessW, GetAce, GetAclInformation, GetCurrentProcessId, GetExitCodeProcess,
    GetFileInformationByHandle, GetLastError, GetNamedSecurityInfoW, GetSecurityDescriptorSacl,
    GetSecurityInfo, InitializeSecurityDescriptor, IsValidSid, LocalFree, OpenProcess,
    ReleaseMutex, SetEntriesInAclW, SetKernelObjectSecurity, SetSecurityDescriptorDacl,
    SetSecurityDescriptorSacl, SetSecurityInfo, TrusteeW, WaitForSingleObject,
    ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, ACL_SIZE_INFORMATION_CLASS,
    DACL_SECURITY_INFORMATION, ERROR_ACCESS_DENIED, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, INHERITED_ACE, LABEL_SECURITY_INFORMATION, NO_MULTIPLE_TRUSTEE,
    OPEN_EXISTING, PROCESS_QUERY_LIMITED_INFORMATION, READ_CONTROL, SDDL_REVISION_1,
    SECURITY_DESCRIPTOR_REVISION, SE_FILE_OBJECT, STILL_ACTIVE, SYNCHRONIZE, TRUSTEE_IS_SID,
    TRUSTEE_IS_UNKNOWN, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT, WRITE_DAC, WRITE_OWNER,
};
use super::handles::{to_wide_z, AlignedSid, OwnedHandle};
use super::types::insert_unique_path;
pub(super) use super::types::normalize_win_path_key;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Mutex, OnceLock};

const DACL_LOCK_STRIPES: usize = 64;
const ACL_NAMED_MUTEX_TIMEOUT_MS: u32 = 30_000;
static DACL_STRIPES: OnceLock<Vec<Mutex<()>>> = OnceLock::new();
static LOW_IL_REFCOUNTS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();

/// 解析非重解析点（非符号链接/非 NTFS Junction）的 Windows 规范路径：
/// 展开 8.3 短路径（如 `RUNNER~1`）并消除 `.`/`..`，同时绝不穿透叶节点符号链接或 Junction。
/// 若叶路径已不存在（如退出清理时已被沙箱删除），仍对最深存在的非重解析点祖先进行规范化，保证加锁与清理键严格一致。
pub(super) fn canonicalize_non_reparse_path(path: &Path) -> PathBuf {
    let clean_in = crate::path_guard::strip_windows_verbatim(path);
    if let Ok(meta) = fs::symlink_metadata(&clean_in) {
        let is_reparse = meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if !is_reparse {
            if let Ok(canon) = crate::path_guard::canonical_path(&clean_in) {
                return canon;
            }
        } else if let (Some(parent), Some(name)) = (clean_in.parent(), clean_in.file_name()) {
            let canon_parent = canonicalize_non_reparse_path(parent);
            return canon_parent.join(name);
        }
        return clean_in;
    }

    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = clean_in.as_path();
    while let (Some(name), Some(parent)) = (cursor.file_name(), cursor.parent()) {
        missing_tail.push(name.to_os_string());
        if let Ok(meta) = fs::symlink_metadata(parent) {
            let is_reparse = meta.file_type().is_symlink()
                || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            if !is_reparse {
                if let Ok(mut canon) = crate::path_guard::canonical_path(parent) {
                    for part in missing_tail.into_iter().rev() {
                        canon.push(part);
                    }
                    return canon;
                }
            }
            break;
        }
        cursor = parent;
    }
    clean_in
}

pub(super) fn canonical_win_path_key(path: &Path) -> String {
    let canon = canonicalize_non_reparse_path(path);
    normalize_win_path_key(&canon)
}

fn dacl_stripe_lock_for_key(key: &str) -> &'static Mutex<()> {
    let stripes =
        DACL_STRIPES.get_or_init(|| (0..DACL_LOCK_STRIPES).map(|_| Mutex::new(())).collect());
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    &stripes[(hash as usize) % DACL_LOCK_STRIPES]
}

fn path_hash_hex(key: &str) -> String {
    let digest = crate::checkpoint_engine::sha256_hex(key.as_bytes());
    digest[..32].to_string()
}

struct NamedMutexGuard {
    handle: OwnedHandle,
    acquired: bool,
}

impl NamedMutexGuard {
    fn lock(path_hash: &str) -> Result<Self, String> {
        let name = format!(r"Local\EquaxisSandboxAcl-{}", path_hash);
        let wide = to_wide_z(&name);
        let raw = unsafe { CreateMutexW(ptr::null(), 0, wide.as_ptr()) };
        let handle = OwnedHandle(raw);
        if !handle.is_valid() {
            let err = unsafe { GetLastError() };
            return Err(format!("CreateMutexW({}) failed (win32={})", name, err));
        }
        let wait_res = unsafe { WaitForSingleObject(handle.raw(), ACL_NAMED_MUTEX_TIMEOUT_MS) };
        match wait_res {
            // Both WAIT_OBJECT_0 and WAIT_ABANDONED grant ownership of the mutex to this thread.
            WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self {
                handle,
                acquired: true,
            }),
            WAIT_TIMEOUT => Err(format!("Timed out waiting for ACL mutex {}", name)),
            other => Err(format!(
                "WaitForSingleObject({}) failed (status={}, win32={})",
                name,
                other,
                unsafe { GetLastError() }
            )),
        }
    }
}

impl Drop for NamedMutexGuard {
    fn drop(&mut self) {
        if self.acquired && self.handle.is_valid() {
            unsafe {
                ReleaseMutex(self.handle.raw());
            }
            self.acquired = false;
        }
    }
}

fn low_il_lease_dir(path_hash: &str) -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("equaxis")
        .join("sandbox-il-leases")
        .join(path_hash)
}

fn write_pid_lease(path_hash: &str) {
    let dir = low_il_lease_dir(path_hash);
    if let Err(err) = fs::create_dir_all(&dir) {
        eprintln!(
            "[windows_sandbox] warning: failed to create Low IL lease dir {}: {}",
            dir.display(),
            err
        );
        return;
    }
    let pid = unsafe { GetCurrentProcessId() };
    let lease_path = dir.join(format!("{}.lease", pid));
    if let Err(err) = fs::write(&lease_path, pid.to_string()) {
        eprintln!(
            "[windows_sandbox] warning: failed to write Low IL lease {}: {}",
            lease_path.display(),
            err
        );
    }
}

fn remove_pid_lease(path_hash: &str) {
    let dir = low_il_lease_dir(path_hash);
    let pid = unsafe { GetCurrentProcessId() };
    let lease_path = dir.join(format!("{}.lease", pid));
    match fs::remove_file(&lease_path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            eprintln!(
                "[windows_sandbox] warning: failed to remove Low IL lease {}: {}",
                lease_path.display(),
                err
            );
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == unsafe { GetCurrentProcessId() } {
        return true;
    }
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
    if raw.is_null() {
        return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
    }
    let proc_handle = OwnedHandle(raw);
    let wait_res = unsafe { WaitForSingleObject(proc_handle.raw(), 0) };
    if wait_res != WAIT_TIMEOUT {
        return false;
    }
    let mut exit_code: u32 = 0;
    if unsafe { GetExitCodeProcess(proc_handle.raw(), &mut exit_code) } == 0 {
        return true;
    }
    exit_code == STILL_ACTIVE
}

fn count_live_leases_and_prune(path_hash: &str) -> usize {
    let dir = low_il_lease_dir(path_hash);
    let entries = match fs::read_dir(&dir) {
        Ok(it) => it,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return 0,
        Err(_) => return 1,
    };
    let mut live_count = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let pid_opt = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|s| s.strip_suffix(".lease"))
            .and_then(|s| s.parse::<u32>().ok());
        match pid_opt {
            Some(pid) if is_pid_alive(pid) => {
                live_count += 1;
            }
            Some(_) => {
                let _ = fs::remove_file(&path);
            }
            None => {}
        }
    }
    if live_count == 0 {
        let _ = fs::remove_dir(&dir);
    }
    live_count
}

fn low_il_refcounts() -> &'static Mutex<HashMap<String, usize>> {
    LOW_IL_REFCOUNTS.get_or_init(|| Mutex::new(HashMap::new()))
}

const EXECUTABLE_EXTENSIONS: &[&str] = &["exe", "dll", "sys", "ocx", "pyd", "node", "com", "msi"];

fn is_executable_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            let lower = ext.to_ascii_lowercase();
            EXECUTABLE_EXTENSIONS
                .iter()
                .any(|candidate| *candidate == lower)
        })
        .unwrap_or(false)
}

pub(super) fn open_non_reparse_security_handle(
    path: &Path,
    desired_access: u32,
) -> Result<Option<OwnedHandle>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "symlink_metadata({}) failed: {}",
                path.display(),
                err
            ));
        }
    };
    if meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return Err(format!(
            "Refusing to modify security descriptor on symlink/reparse point: {}",
            path.display()
        ));
    }

    let wide = to_wide_z(&path.to_string_lossy());
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            desired_access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    let handle = OwnedHandle(raw);
    if !handle.is_valid() {
        let err = unsafe { GetLastError() };
        return Err(format!(
            "CreateFileW({}) for security update failed (win32={})",
            path.display(),
            err
        ));
    }

    let mut info: ByHandleFileInformation = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle.raw(), &mut info) } == 0 {
        let err = unsafe { GetLastError() };
        return Err(format!(
            "GetFileInformationByHandle({}) failed (win32={})",
            path.display(),
            err
        ));
    }
    if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(format!(
            "Refusing to modify security descriptor on reparse point handle: {}",
            path.display()
        ));
    }

    Ok(Some(handle))
}

pub(super) fn apply_sacl_sddl_to_object(
    handle: *mut c_void,
    object_type: u32,
    sddl: &str,
    sec_info: u32,
) -> Result<(), String> {
    let wide_sddl = to_wide_z(sddl);
    let mut sd: *mut c_void = ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide_sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            ptr::null_mut(),
        )
    };
    if ok == 0 || sd.is_null() {
        return Err(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW failed (win32={})",
            unsafe { GetLastError() }
        ));
    }

    let mut sacl_present: i32 = 0;
    let mut sacl_defaulted: i32 = 0;
    let mut sacl: *mut c_void = ptr::null_mut();
    let got =
        unsafe { GetSecurityDescriptorSacl(sd, &mut sacl_present, &mut sacl, &mut sacl_defaulted) };
    if got == 0 {
        let err = unsafe { GetLastError() };
        unsafe {
            LocalFree(sd);
        }
        return Err(format!("GetSecurityDescriptorSacl failed (win32={})", err));
    }

    let sacl_arg = if sacl_present != 0 {
        sacl
    } else {
        ptr::null_mut()
    };
    let set_err = if object_type == SE_FILE_OBJECT {
        let mut abs_sd = [0u64; 8];
        let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
        if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } == 0
            || unsafe {
                SetSecurityDescriptorSacl(abs_ptr, i32::from(sacl_present != 0), sacl_arg, 0)
            } == 0
            || unsafe { SetKernelObjectSecurity(handle, sec_info, abs_ptr) } == 0
        {
            unsafe { GetLastError() }
        } else {
            0
        }
    } else {
        unsafe {
            SetSecurityInfo(
                handle,
                object_type,
                sec_info,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                sacl_arg,
            )
        }
    };
    unsafe {
        LocalFree(sd);
    }
    if set_err != 0 {
        return Err(format!(
            "SetKernelObjectSecurity/SetSecurityInfo(LABEL_SECURITY_INFORMATION) failed (win32={})",
            set_err
        ));
    }
    Ok(())
}

pub(super) fn apply_low_mandatory_label(path: &Path) -> Result<bool, String> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(false);
    };
    if !meta.is_dir() && is_executable_path(path) {
        return Ok(false);
    }
    let key = canonical_win_path_key(path);
    let path_hash = path_hash_hex(&key);
    let _dacl_guard = dacl_stripe_lock_for_key(&key)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _named_guard = NamedMutexGuard::lock(&path_hash)?;
    {
        let mut map = low_il_refcounts().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = map.get_mut(&key) {
            if *count > 0 {
                *count += 1;
                return Ok(true);
            }
        }
    }
    let Some(handle) = open_non_reparse_security_handle(path, READ_CONTROL | WRITE_OWNER)? else {
        return Ok(false);
    };
    // 对目录仅使用 CI（仅子目录继承），避免新建或已有可执行文件继承 Low Mandatory Level
    let sddl = if meta.is_dir() {
        "S:(ML;CI;NW;;;LW)"
    } else {
        "S:(ML;;NW;;;LW)"
    };
    apply_sacl_sddl_to_object(
        handle.raw(),
        SE_FILE_OBJECT,
        sddl,
        LABEL_SECURITY_INFORMATION,
    )?;
    {
        let mut map = low_il_refcounts().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(key, 1);
    }
    write_pid_lease(&path_hash);
    Ok(true)
}

pub(super) fn release_low_mandatory_label(path: &Path, clear_on_zero: bool) -> bool {
    let key = canonical_win_path_key(path);
    let path_hash = path_hash_hex(&key);
    let _dacl_guard = dacl_stripe_lock_for_key(&key)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let Ok(_named_guard) = NamedMutexGuard::lock(&path_hash) else {
        return false;
    };
    let should_release = {
        let mut map = low_il_refcounts().lock().unwrap_or_else(|e| e.into_inner());
        match map.get_mut(&key) {
            Some(count) if *count > 1 => {
                *count -= 1;
                return true;
            }
            Some(_) => {
                map.remove(&key);
                true
            }
            None => false,
        }
    };
    if !should_release {
        return true;
    }
    remove_pid_lease(&path_hash);
    if !clear_on_zero {
        return true;
    }
    if count_live_leases_and_prune(&path_hash) > 0 {
        return true;
    }
    clear_mandatory_label(path)
}

pub(super) fn clear_mandatory_label(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return true;
    };
    let Ok(Some(handle)) = open_non_reparse_security_handle(path, READ_CONTROL | WRITE_OWNER)
    else {
        return !path.exists();
    };
    let mut abs_sd = [0u64; 8];
    let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
    if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } != 0
        && unsafe { SetSecurityDescriptorSacl(abs_ptr, 1, ptr::null_mut(), 0) } != 0
        && unsafe { SetKernelObjectSecurity(handle.raw(), LABEL_SECURITY_INFORMATION, abs_ptr) }
            != 0
    {
        return true;
    }
    let sddl = if meta.is_dir() {
        "S:(ML;CI;NW;;;ME)"
    } else {
        "S:(ML;;NW;;;ME)"
    };
    apply_sacl_sddl_to_object(
        handle.raw(),
        SE_FILE_OBJECT,
        sddl,
        LABEL_SECURITY_INFORMATION,
    )
    .is_ok()
}

pub(super) fn apply_ace_for_cap_sid(
    path: &Path,
    cap_sid: *mut c_void,
    access_mode: u32,
    access_mask: u32,
) -> Result<(), String> {
    use super::ffi::{NO_INHERITANCE, SUB_CONTAINERS_AND_OBJECTS_INHERIT};

    let is_dir = fs::symlink_metadata(path)
        .map(|m| m.is_dir())
        .unwrap_or(false);
    let grf_inheritance = if is_dir {
        SUB_CONTAINERS_AND_OBJECTS_INHERIT
    } else {
        NO_INHERITANCE
    };
    apply_ace_for_cap_sid_with_inheritance(path, cap_sid, access_mode, access_mask, grf_inheritance)
}

pub(super) fn apply_ace_for_cap_sid_with_inheritance(
    path: &Path,
    cap_sid: *mut c_void,
    access_mode: u32,
    access_mask: u32,
    grf_inheritance: u32,
) -> Result<(), String> {
    let key = canonical_win_path_key(path);
    let path_hash = path_hash_hex(&key);
    let _dacl_guard = dacl_stripe_lock_for_key(&key)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _named_guard = NamedMutexGuard::lock(&path_hash)?;
    let Some(handle) = open_non_reparse_security_handle(path, READ_CONTROL | WRITE_DAC)? else {
        return Ok(());
    };
    let mut old_dacl: *mut c_void = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    let err = unsafe {
        GetSecurityInfo(
            handle.raw(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut old_dacl,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != 0 {
        return Err(format!(
            "GetSecurityInfo({}) failed (win32={})",
            path.display(),
            err
        ));
    }

    let ea = ExplicitAccessW {
        grf_access_permissions: access_mask,
        grf_access_mode: access_mode,
        grf_inheritance,
        trustee: TrusteeW {
            p_multiple_trustee: ptr::null_mut(),
            multiple_trustee_operation: NO_MULTIPLE_TRUSTEE,
            trustee_form: TRUSTEE_IS_SID,
            trustee_type: TRUSTEE_IS_UNKNOWN,
            ptstr_name: cap_sid as *mut u16,
        },
    };

    let mut new_dacl: *mut c_void = ptr::null_mut();
    let acl_err = unsafe { SetEntriesInAclW(1, &ea, old_dacl, &mut new_dacl) };
    if acl_err != 0 {
        if !sd.is_null() {
            unsafe {
                LocalFree(sd);
            }
        }
        return Err(format!(
            "SetEntriesInAclW({}) failed (win32={})",
            path.display(),
            acl_err
        ));
    }

    let mut abs_sd = [0u64; 8];
    let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
    let set_err = if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) }
        == 0
        || unsafe { SetSecurityDescriptorDacl(abs_ptr, 1, new_dacl, 0) } == 0
        || unsafe { SetKernelObjectSecurity(handle.raw(), DACL_SECURITY_INFORMATION, abs_ptr) } == 0
    {
        unsafe { GetLastError() }
    } else {
        0
    };

    if !new_dacl.is_null() {
        unsafe {
            LocalFree(new_dacl);
        }
    }
    if !sd.is_null() {
        unsafe {
            LocalFree(sd);
        }
    }

    if set_err != 0 {
        return Err(format!(
            "SetKernelObjectSecurity({}) failed (win32={})",
            path.display(),
            set_err
        ));
    }
    Ok(())
}

pub(super) fn dacl_contains_sid(path: &Path, target_sid: *mut c_void) -> bool {
    if !path.exists() {
        return false;
    }
    let wide = to_wide_z(&path.to_string_lossy());
    let mut dacl: *mut c_void = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    let err = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != 0 || dacl.is_null() {
        if !sd.is_null() {
            unsafe {
                LocalFree(sd);
            }
        }
        return false;
    }
    let mut found = false;
    let mut info = AclSizeInformation {
        ace_count: 0,
        acl_bytes_in_use: 0,
        acl_bytes_free: 0,
    };
    let got_info = unsafe {
        GetAclInformation(
            dacl,
            &mut info as *mut _ as *mut c_void,
            std::mem::size_of::<AclSizeInformation>() as u32,
            ACL_SIZE_INFORMATION_CLASS,
        )
    };
    if got_info != 0 {
        for i in 0..info.ace_count {
            let mut ace_slot = std::mem::MaybeUninit::<*mut c_void>::uninit();
            if unsafe { GetAce(dacl, i, ace_slot.as_mut_ptr()) } == 0 {
                continue;
            }
            let ace_ptr = unsafe { ace_slot.assume_init() };
            let Some(header_ptr) = ptr::NonNull::new(ace_ptr as *mut AceHeader) else {
                continue;
            };
            let header = unsafe { ptr::read_unaligned(header_ptr.as_ptr()) };
            if header.ace_type == ACCESS_ALLOWED_ACE_TYPE
                || header.ace_type == ACCESS_DENIED_ACE_TYPE
            {
                let sid_ptr = unsafe { (ace_ptr as *mut u8).add(8) as *mut c_void };
                if unsafe { IsValidSid(sid_ptr) } != 0
                    && unsafe { EqualSid(sid_ptr, target_sid) } != 0
                {
                    found = true;
                    break;
                }
            }
        }
    }
    unsafe {
        LocalFree(sd);
    }
    found
}

fn revoke_cap_sid_from_path(path: &Path, cap_sid: *mut c_void) -> bool {
    let key = canonical_win_path_key(path);
    let path_hash = path_hash_hex(&key);
    let _dacl_guard = dacl_stripe_lock_for_key(&key)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let Ok(_named_guard) = NamedMutexGuard::lock(&path_hash) else {
        return false;
    };
    let Ok(Some(handle)) = open_non_reparse_security_handle(path, READ_CONTROL | WRITE_DAC) else {
        return fs::symlink_metadata(path).is_err();
    };
    let mut dacl: *mut c_void = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    let err = unsafe {
        GetSecurityInfo(
            handle.raw(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != 0 || dacl.is_null() {
        if !sd.is_null() {
            unsafe {
                LocalFree(sd);
            }
        }
        return err == 0;
    }

    let mut info = AclSizeInformation {
        ace_count: 0,
        acl_bytes_in_use: 0,
        acl_bytes_free: 0,
    };
    let got_info = unsafe {
        GetAclInformation(
            dacl,
            &mut info as *mut _ as *mut c_void,
            std::mem::size_of::<AclSizeInformation>() as u32,
            ACL_SIZE_INFORMATION_CLASS,
        )
    };
    if got_info == 0 {
        unsafe {
            LocalFree(sd);
        }
        return false;
    }

    let mut deleted = false;
    for i in (0..info.ace_count).rev() {
        let mut ace_slot = std::mem::MaybeUninit::<*mut c_void>::uninit();
        if unsafe { GetAce(dacl, i, ace_slot.as_mut_ptr()) } == 0 {
            continue;
        }
        let ace_ptr = unsafe { ace_slot.assume_init() };
        let Some(header_ptr) = ptr::NonNull::new(ace_ptr as *mut AceHeader) else {
            continue;
        };
        let header = unsafe { ptr::read_unaligned(header_ptr.as_ptr()) };
        if (header.ace_flags & INHERITED_ACE) != 0 {
            continue;
        }
        if header.ace_type == ACCESS_ALLOWED_ACE_TYPE || header.ace_type == ACCESS_DENIED_ACE_TYPE {
            let sid_ptr = unsafe { (ace_ptr as *mut u8).add(8) as *mut c_void };
            if unsafe { IsValidSid(sid_ptr) } != 0
                && unsafe { EqualSid(sid_ptr, cap_sid) } != 0
                && unsafe { DeleteAce(dacl, i) } != 0
            {
                deleted = true;
            }
        }
    }

    let mut ok = true;
    if deleted {
        let mut abs_sd = [0u64; 8];
        let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
        ok = unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } != 0
            && unsafe { SetSecurityDescriptorDacl(abs_ptr, 1, dacl, 0) } != 0
            && unsafe { SetKernelObjectSecurity(handle.raw(), DACL_SECURITY_INFORMATION, abs_ptr) }
                != 0;
    }
    unsafe {
        LocalFree(sd);
    }
    ok
}

pub(super) struct AclCleanupGuard {
    cap_sid: AlignedSid,
    touched_paths: Vec<PathBuf>,
    touched_keys: HashSet<String>,
    labeled_paths: Vec<PathBuf>,
    labeled_keys: HashSet<String>,
    pub(super) write_root_warning: Option<String>,
    cleanup_enabled: bool,
    cleaned: bool,
}

impl AclCleanupGuard {
    pub(super) fn new(cap_sid: AlignedSid, cleanup_enabled: bool) -> Self {
        Self {
            cap_sid,
            touched_paths: Vec::new(),
            touched_keys: HashSet::new(),
            labeled_paths: Vec::new(),
            labeled_keys: HashSet::new(),
            write_root_warning: None,
            cleanup_enabled,
            cleaned: false,
        }
    }

    pub(super) fn cap_sid(&self) -> *mut c_void {
        self.cap_sid.as_ptr()
    }

    pub(super) fn track(&mut self, path: &Path) {
        let _ = insert_unique_path(&mut self.touched_paths, &mut self.touched_keys, path);
    }

    pub(super) fn track_label(&mut self, path: &Path) {
        let _ = insert_unique_path(&mut self.labeled_paths, &mut self.labeled_keys, path);
    }

    pub(super) fn cleanup_now(&mut self) -> bool {
        if self.cleaned || !self.cleanup_enabled {
            return self.cleaned;
        }
        let mut all_ok = true;
        let touched = std::mem::take(&mut self.touched_paths);
        self.touched_keys.clear();
        for path in touched.into_iter().rev() {
            if !revoke_cap_sid_from_path(&path, self.cap_sid.as_ptr()) {
                all_ok = false;
            }
        }
        let labeled = std::mem::take(&mut self.labeled_paths);
        self.labeled_keys.clear();
        for path in labeled.into_iter().rev() {
            if !release_low_mandatory_label(&path, true) {
                all_ok = false;
            }
        }
        self.cleaned = all_ok;
        all_ok
    }
}

impl Drop for AclCleanupGuard {
    fn drop(&mut self) {
        if self.cleanup_enabled {
            let _ = self.cleanup_now();
        } else {
            let labeled = std::mem::take(&mut self.labeled_paths);
            self.labeled_keys.clear();
            for path in labeled.into_iter().rev() {
                let _ = release_low_mandatory_label(&path, false);
            }
        }
    }
}
