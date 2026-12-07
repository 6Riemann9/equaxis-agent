use super::acl::apply_sacl_sddl_to_object;
use super::ffi::{
    AdjustTokenPrivileges, AllocateAndInitializeSid, CloseDesktop, CopySid,
    CreateAppContainerProfile, CreateDesktopW, CreateWellKnownSid, DeleteAppContainerProfile,
    DeriveAppContainerSidFromAppContainerName, EqualSid, ExplicitAccessW, GetLastError,
    GetLengthSid, GetSecurityInfo, GetTokenInformation, IsValidSid, LocalFree, LookupAccountNameW,
    LookupPrivilegeValueW, Luid, LuidAndAttributes, SetEntriesInAclW, SetSecurityInfo,
    SetTokenInformation, SidAndAttributes, SidIdentifierAuthority, TokenDefaultDaclInfo,
    TokenMandatoryLabel, TokenPrivileges, TrusteeW, DACL_SECURITY_INFORMATION, DESKTOP_ALL_ACCESS,
    GENERIC_ALL, GRANT_ACCESS, HRESULT_ERROR_ALREADY_EXISTS, LABEL_SECURITY_INFORMATION,
    NO_MULTIPLE_TRUSTEE, SECURITY_MANDATORY_LOW_RID, SECURITY_NT_NON_UNIQUE, SE_GROUP_INTEGRITY,
    SE_GROUP_LOGON_ID, SE_PRIVILEGE_ENABLED, SE_WINDOW_OBJECT, TOKEN_DEFAULT_DACL_CLASS,
    TOKEN_GROUPS_CLASS, TOKEN_INTEGRITY_LEVEL_CLASS, TOKEN_LINKED_TOKEN_CLASS, TOKEN_USER_CLASS,
    TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, WIN_WORLD_SID,
};
use super::handles::{to_wide_z, OwnedHandle, OwnedSid};
use std::ffi::c_void;
use std::ptr;
use uuid::Uuid;

pub(super) struct PrivateDesktop {
    handle: *mut c_void,
    startup_name: Vec<u16>,
}

impl PrivateDesktop {
    pub(super) fn create(cap_sid: *mut c_void, logon_sid: Option<*mut c_void>) -> Option<Self> {
        let name = format!("EquaxisSandboxDesktop-{}", Uuid::new_v4().simple());
        let name_wide = to_wide_z(&name);
        let handle = unsafe {
            CreateDesktopW(
                name_wide.as_ptr(),
                ptr::null(),
                ptr::null_mut(),
                0,
                DESKTOP_ALL_ACCESS,
                ptr::null(),
            )
        };
        if handle.is_null() {
            return None;
        }

        let mut old_dacl: *mut c_void = ptr::null_mut();
        let mut sd: *mut c_void = ptr::null_mut();
        let get_err = unsafe {
            GetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut old_dacl,
                ptr::null_mut(),
                &mut sd,
            )
        };
        if get_err != 0 {
            unsafe {
                CloseDesktop(handle);
            }
            return None;
        }

        let mut entries = vec![ExplicitAccessW {
            grf_access_permissions: DESKTOP_ALL_ACCESS,
            grf_access_mode: GRANT_ACCESS,
            grf_inheritance: 0,
            trustee: TrusteeW {
                p_multiple_trustee: ptr::null_mut(),
                multiple_trustee_operation: NO_MULTIPLE_TRUSTEE,
                trustee_form: TRUSTEE_IS_SID,
                trustee_type: TRUSTEE_IS_UNKNOWN,
                ptstr_name: cap_sid as *mut u16,
            },
        }];
        if let Some(lsid) = logon_sid {
            entries.push(ExplicitAccessW {
                grf_access_permissions: DESKTOP_ALL_ACCESS,
                grf_access_mode: GRANT_ACCESS,
                grf_inheritance: 0,
                trustee: TrusteeW {
                    p_multiple_trustee: ptr::null_mut(),
                    multiple_trustee_operation: NO_MULTIPLE_TRUSTEE,
                    trustee_form: TRUSTEE_IS_SID,
                    trustee_type: TRUSTEE_IS_UNKNOWN,
                    ptstr_name: lsid as *mut u16,
                },
            });
        }

        let mut new_dacl: *mut c_void = ptr::null_mut();
        let acl_err = unsafe {
            SetEntriesInAclW(
                entries.len() as u32,
                entries.as_ptr(),
                old_dacl,
                &mut new_dacl,
            )
        };
        if !sd.is_null() {
            unsafe {
                LocalFree(sd);
            }
        }
        if acl_err != 0 {
            unsafe {
                CloseDesktop(handle);
            }
            return None;
        }

        let set_err = unsafe {
            SetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                new_dacl,
                ptr::null_mut(),
            )
        };
        if !new_dacl.is_null() {
            unsafe {
                LocalFree(new_dacl);
            }
        }
        if set_err != 0 {
            unsafe {
                CloseDesktop(handle);
            }
            return None;
        }

        let _ = apply_sacl_sddl_to_object(
            handle,
            SE_WINDOW_OBJECT,
            "S:(ML;;NW;;;LW)",
            LABEL_SECURITY_INFORMATION,
        );

        let startup_name = to_wide_z(&format!("Winsta0\\{}", name));
        Some(Self {
            handle,
            startup_name,
        })
    }

    pub(super) fn startup_ptr(&mut self) -> *mut u16 {
        self.startup_name.as_mut_ptr()
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseDesktop(self.handle);
            }
            self.handle = ptr::null_mut();
        }
    }
}

pub(super) fn lookup_local_account(username: &str) -> bool {
    let wide = to_wide_z(username);
    let mut cb_sid: u32 = 0;
    let mut cch_domain: u32 = 0;
    let mut use_type: u32 = 0;
    unsafe {
        LookupAccountNameW(
            ptr::null(),
            wide.as_ptr(),
            ptr::null_mut(),
            &mut cb_sid,
            ptr::null_mut(),
            &mut cch_domain,
            &mut use_type,
        );
    }
    cb_sid > 0
}

pub(super) fn allocate_capability_sid() -> Result<OwnedSid, String> {
    let u = Uuid::new_v4();
    let bytes = u.as_bytes();
    let d0 = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let d1 = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let d2 = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let d3 = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    // 使用 SECURITY_NT_AUTHORITY (S-1-5-21-...) 域风格合成 SID（CreateRestrictedToken 要求合法非 AppPackage SID）
    let auth = SidIdentifierAuthority {
        value: [0, 0, 0, 0, 0, 5],
    };
    let mut psid: *mut c_void = ptr::null_mut();
    let ok = unsafe {
        AllocateAndInitializeSid(
            &auth,
            5,
            SECURITY_NT_NON_UNIQUE,
            d0,
            d1,
            d2,
            d3,
            0,
            0,
            0,
            &mut psid,
        )
    };
    if ok == 0 || psid.is_null() {
        return Err(format!(
            "AllocateAndInitializeSid failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    Ok(OwnedSid(psid))
}

pub(super) fn create_world_sid_bytes() -> Result<Vec<u8>, String> {
    let mut size: u32 = 0;
    unsafe {
        CreateWellKnownSid(WIN_WORLD_SID, ptr::null_mut(), ptr::null_mut(), &mut size);
    }
    if size == 0 {
        return Err(format!(
            "CreateWellKnownSid size query failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    let mut buf = vec![0u8; size as usize];
    let ok = unsafe {
        CreateWellKnownSid(
            WIN_WORLD_SID,
            ptr::null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut size,
        )
    };
    if ok == 0 {
        return Err(format!("CreateWellKnownSid failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    Ok(buf)
}

fn scan_token_logon_sid(token: *mut c_void) -> Option<Vec<u8>> {
    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token, TOKEN_GROUPS_CLASS, ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TOKEN_GROUPS_CLASS,
            buf.as_mut_ptr() as *mut c_void,
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return None;
    }
    let count = unsafe { ptr::read_unaligned(buf.as_ptr() as *const u32) } as usize;
    let groups_offset = std::mem::size_of::<usize>();
    let elem_size = std::mem::size_of::<SidAndAttributes>();
    if buf.len() < groups_offset + count.saturating_mul(elem_size) {
        return None;
    }
    for i in 0..count {
        let entry = unsafe {
            ptr::read_unaligned(
                buf.as_ptr().add(groups_offset + i * elem_size) as *const SidAndAttributes
            )
        };
        if (entry.attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID
            && !entry.sid.is_null()
            && unsafe { IsValidSid(entry.sid) } != 0
        {
            let sub_count = unsafe { *((entry.sid as *const u8).add(1)) } as usize;
            let sid_len = 8 + sub_count * 4;
            if sid_len <= 68 {
                let mut owned = vec![0u8; sid_len];
                if unsafe { CopySid(sid_len as u32, owned.as_mut_ptr() as *mut c_void, entry.sid) }
                    != 0
                {
                    return Some(owned);
                }
            }
        }
    }
    None
}

pub(super) fn query_user_sid_bytes(token: *mut c_void) -> Result<Vec<u8>, String> {
    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token, TOKEN_USER_CLASS, ptr::null_mut(), 0, &mut needed);
    }
    if needed < std::mem::size_of::<SidAndAttributes>() as u32 {
        return Err(format!(
            "GetTokenInformation(TokenUser) size query failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr() as *mut c_void,
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err(format!(
            "GetTokenInformation(TokenUser) failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    let entry = unsafe { ptr::read_unaligned(buf.as_ptr() as *const SidAndAttributes) };
    if entry.sid.is_null() || unsafe { IsValidSid(entry.sid) } == 0 {
        return Err("TokenUser returned invalid SID".to_string());
    }
    let sid_len = unsafe { GetLengthSid(entry.sid) } as usize;
    if sid_len == 0 || sid_len > 68 {
        return Err(format!(
            "TokenUser returned unexpected SID length {}",
            sid_len
        ));
    }
    let mut owned = vec![0u8; sid_len];
    if unsafe { CopySid(sid_len as u32, owned.as_mut_ptr() as *mut c_void, entry.sid) } == 0 {
        return Err(format!("CopySid(TokenUser) failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    Ok(owned)
}

pub(super) fn query_logon_sid_bytes(token: *mut c_void) -> Option<Vec<u8>> {
    if let Some(sid) = scan_token_logon_sid(token) {
        return Some(sid);
    }
    let mut ln_needed: u32 = 0;
    unsafe {
        GetTokenInformation(
            token,
            TOKEN_LINKED_TOKEN_CLASS,
            ptr::null_mut(),
            0,
            &mut ln_needed,
        );
    }
    if ln_needed as usize >= std::mem::size_of::<*mut c_void>() {
        let mut linked: *mut c_void = ptr::null_mut();
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_LINKED_TOKEN_CLASS,
                &mut linked as *mut _ as *mut c_void,
                std::mem::size_of::<*mut c_void>() as u32,
                &mut ln_needed,
            )
        };
        if ok != 0 && !linked.is_null() {
            let _guard = OwnedHandle(linked);
            return scan_token_logon_sid(linked);
        }
    }
    None
}

pub(super) struct AppContainerProfile {
    name_wide: Vec<u16>,
    sid: OwnedSid,
}

impl AppContainerProfile {
    pub(super) fn create_unique(prefix: &str) -> Result<Self, String> {
        let name = format!("{}.{}", prefix, Uuid::new_v4().simple());
        let name_wide = to_wide_z(&name);
        let display_wide = to_wide_z("Equaxis Sandbox AppContainer");
        let desc_wide = to_wide_z("Ephemeral zero-network sandbox profile");
        let mut sid_raw: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            CreateAppContainerProfile(
                name_wide.as_ptr(),
                display_wide.as_ptr(),
                desc_wide.as_ptr(),
                ptr::null(),
                0,
                &mut sid_raw,
            )
        };
        if hr == HRESULT_ERROR_ALREADY_EXISTS {
            let hr_derive = unsafe {
                DeriveAppContainerSidFromAppContainerName(name_wide.as_ptr(), &mut sid_raw)
            };
            if hr_derive < 0 || sid_raw.is_null() {
                return Err(format!(
                    "DeriveAppContainerSidFromAppContainerName failed (hr=0x{:08x})",
                    hr_derive as u32
                ));
            }
            return Ok(Self {
                name_wide,
                sid: OwnedSid(sid_raw),
            });
        }
        if hr < 0 || sid_raw.is_null() {
            return Err(format!(
                "CreateAppContainerProfile failed (hr=0x{:08x})",
                hr as u32
            ));
        }
        Ok(Self {
            name_wide,
            sid: OwnedSid(sid_raw),
        })
    }

    pub(super) fn sid_raw(&self) -> *mut c_void {
        self.sid.raw()
    }
}

impl Drop for AppContainerProfile {
    fn drop(&mut self) {
        if !self.name_wide.is_empty() {
            unsafe {
                DeleteAppContainerProfile(self.name_wide.as_ptr());
            }
        }
    }
}

pub(super) fn create_all_app_packages_sid() -> Result<OwnedSid, String> {
    let auth = SidIdentifierAuthority {
        value: [0, 0, 0, 0, 0, 15],
    };
    let mut psid: *mut c_void = ptr::null_mut();
    let ok = unsafe { AllocateAndInitializeSid(&auth, 2, 2, 1, 0, 0, 0, 0, 0, 0, &mut psid) };
    if ok == 0 || psid.is_null() {
        return Err(format!(
            "AllocateAndInitializeSid(ALL APPLICATION PACKAGES) failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    Ok(OwnedSid(psid))
}

pub(super) fn probe_app_container_support() -> bool {
    let Ok(profile) = AppContainerProfile::create_unique("equaxis.probe") else {
        return false;
    };
    let mut derived_raw: *mut c_void = ptr::null_mut();
    let hr = unsafe {
        DeriveAppContainerSidFromAppContainerName(profile.name_wide.as_ptr(), &mut derived_raw)
    };
    if hr < 0 || derived_raw.is_null() {
        return false;
    }
    let derived = OwnedSid(derived_raw);
    unsafe { EqualSid(profile.sid_raw(), derived.raw()) != 0 }
}

fn set_low_integrity_level(token: *mut c_void) -> Result<(), String> {
    let auth = SidIdentifierAuthority {
        value: [0, 0, 0, 0, 0, 16],
    };
    let mut low_sid_raw: *mut c_void = ptr::null_mut();
    let init_ok = unsafe {
        AllocateAndInitializeSid(
            &auth,
            1,
            SECURITY_MANDATORY_LOW_RID,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            &mut low_sid_raw,
        )
    };
    if init_ok == 0 || low_sid_raw.is_null() {
        return Err(format!(
            "AllocateAndInitializeSid(LowIL) failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    let low_sid = OwnedSid(low_sid_raw);
    let label = TokenMandatoryLabel {
        label: SidAndAttributes {
            sid: low_sid.raw(),
            attributes: SE_GROUP_INTEGRITY,
        },
    };
    let ok = unsafe {
        SetTokenInformation(
            token,
            TOKEN_INTEGRITY_LEVEL_CLASS,
            &label as *const _ as *const c_void,
            std::mem::size_of::<TokenMandatoryLabel>() as u32,
        )
    };
    if ok == 0 {
        return Err(format!(
            "SetTokenInformation(TokenIntegrityLevel=Low) failed (win32={})",
            unsafe { GetLastError() }
        ));
    }
    Ok(())
}

pub(super) fn configure_restricted_token(
    token: *mut c_void,
    default_sids: &[*mut c_void],
) -> Result<(), String> {
    set_low_integrity_level(token)?;
    let entries: Vec<ExplicitAccessW> = default_sids
        .iter()
        .copied()
        .filter(|sid| !sid.is_null())
        .map(|sid| ExplicitAccessW {
            grf_access_permissions: GENERIC_ALL,
            grf_access_mode: GRANT_ACCESS,
            grf_inheritance: 0,
            trustee: TrusteeW {
                p_multiple_trustee: ptr::null_mut(),
                multiple_trustee_operation: NO_MULTIPLE_TRUSTEE,
                trustee_form: TRUSTEE_IS_SID,
                trustee_type: TRUSTEE_IS_UNKNOWN,
                ptstr_name: sid as *mut u16,
            },
        })
        .collect();
    if !entries.is_empty() {
        let mut new_dacl: *mut c_void = ptr::null_mut();
        let acl_err = unsafe {
            SetEntriesInAclW(
                entries.len() as u32,
                entries.as_ptr(),
                ptr::null_mut(),
                &mut new_dacl,
            )
        };
        if acl_err != 0 {
            return Err(format!(
                "SetEntriesInAclW(TokenDefaultDacl) failed ({})",
                acl_err
            ));
        }

        let info = TokenDefaultDaclInfo {
            default_dacl: new_dacl,
        };
        let ok = unsafe {
            SetTokenInformation(
                token,
                TOKEN_DEFAULT_DACL_CLASS,
                &info as *const _ as *const c_void,
                std::mem::size_of::<TokenDefaultDaclInfo>() as u32,
            )
        };
        let err = if ok == 0 {
            unsafe { GetLastError() }
        } else {
            0
        };
        if !new_dacl.is_null() {
            unsafe {
                LocalFree(new_dacl);
            }
        }
        if ok == 0 {
            return Err(format!(
                "SetTokenInformation(TokenDefaultDacl) failed (win32={})",
                err
            ));
        }
    }

    // 确保 SeChangeNotifyPrivilege 处于启用状态以便遍历父目录到达被授权工作区
    let priv_name = to_wide_z("SeChangeNotifyPrivilege");
    let mut luid = Luid::default();
    if unsafe { LookupPrivilegeValueW(ptr::null(), priv_name.as_ptr(), &mut luid) } != 0 {
        let tp = TokenPrivileges {
            privilege_count: 1,
            privileges: [LuidAndAttributes {
                luid,
                attributes: SE_PRIVILEGE_ENABLED,
            }],
        };
        unsafe {
            AdjustTokenPrivileges(token, 0, &tp, 0, ptr::null_mut(), ptr::null_mut());
        }
    }
    Ok(())
}
