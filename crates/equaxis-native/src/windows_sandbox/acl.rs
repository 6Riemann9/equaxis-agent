use super::ffi::{
    AceHeader, AclSizeInformation, ByHandleFileInformation,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, CreateFileW, DeleteAce, EqualSid,
    ExplicitAccessW, GetAce, GetAclInformation, GetFileInformationByHandle, GetLastError,
    GetNamedSecurityInfoW, GetSecurityDescriptorSacl, GetSecurityInfo,
    InitializeSecurityDescriptor, IsValidSid, LocalFree, SetEntriesInAclW, SetKernelObjectSecurity,
    SetSecurityDescriptorDacl, SetSecurityDescriptorSacl, SetSecurityInfo, TrusteeW,
    ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, ACL_SIZE_INFORMATION_CLASS,
    DACL_SECURITY_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    INHERITED_ACE, LABEL_SECURITY_INFORMATION, NO_MULTIPLE_TRUSTEE, OPEN_EXISTING, READ_CONTROL,
    SDDL_REVISION_1, SECURITY_DESCRIPTOR_REVISION, SE_FILE_OBJECT, TRUSTEE_IS_SID,
    TRUSTEE_IS_UNKNOWN, WRITE_DAC, WRITE_OWNER,
};
use super::handles::{to_wide_z, AlignedSid, OwnedHandle};
use std::ffi::c_void;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::ptr;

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

pub(super) fn normalize_win_path_key(path: &Path) -> String {
    let mut text = path.to_string_lossy().replace('/', "\\");
    if let Some(stripped) = text.strip_prefix(r"\\?\") {
        text = stripped.to_string();
    }
    while text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    text.to_ascii_lowercase()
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
    Ok(true)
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
    use super::ffi::SUB_CONTAINERS_AND_OBJECTS_INHERIT;

    let is_dir = fs::symlink_metadata(path)
        .map(|m| m.is_dir())
        .unwrap_or(false);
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
        grf_inheritance: if is_dir {
            SUB_CONTAINERS_AND_OBJECTS_INHERIT
        } else {
            0
        },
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
    labeled_paths: Vec<PathBuf>,
    cleanup_enabled: bool,
    cleaned: bool,
}

impl AclCleanupGuard {
    pub(super) fn new(cap_sid: AlignedSid, cleanup_enabled: bool) -> Self {
        Self {
            cap_sid,
            touched_paths: Vec::new(),
            labeled_paths: Vec::new(),
            cleanup_enabled,
            cleaned: false,
        }
    }

    pub(super) fn cap_sid(&self) -> *mut c_void {
        self.cap_sid.as_ptr()
    }

    pub(super) fn track(&mut self, path: &Path) {
        if !self.touched_paths.iter().any(|p| p == path) {
            self.touched_paths.push(path.to_path_buf());
        }
    }

    pub(super) fn track_label(&mut self, path: &Path) {
        if !self.labeled_paths.iter().any(|p| p == path) {
            self.labeled_paths.push(path.to_path_buf());
        }
    }

    pub(super) fn cleanup_now(&mut self) -> bool {
        if self.cleaned || !self.cleanup_enabled {
            return self.cleaned;
        }
        let mut all_ok = true;
        for path in self.touched_paths.iter().rev() {
            if !revoke_cap_sid_from_path(path, self.cap_sid.as_ptr()) {
                all_ok = false;
            }
        }
        for path in self.labeled_paths.iter().rev() {
            if !clear_mandatory_label(path) {
                all_ok = false;
            }
        }
        self.cleaned = all_ok;
        all_ok
    }
}

impl Drop for AclCleanupGuard {
    fn drop(&mut self) {
        let _ = self.cleanup_now();
    }
}
