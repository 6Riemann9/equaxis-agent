use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxDataPayload {
    pub run_id: String,
    pub stream: String,
    pub data_base64: String,
}

pub enum SandboxEvent {
    Data(SandboxDataPayload),
}

pub type SandboxEventSink = Arc<dyn Fn(SandboxEvent) + Send + Sync>;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxProbeParams {
    #[serde(default)]
    pub elevated_user: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxProbeResult {
    pub supported: bool,
    pub platform: &'static str,
    pub engine: &'static str,
    pub kernel_isolated: bool,
    pub restricted_token: bool,
    pub acl_isolation: bool,
    pub job_object: bool,
    pub elevated_user: String,
    pub elevated_user_ready: bool,
    pub detail: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecParams {
    #[serde(default)]
    pub run_id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub writable_paths: Vec<String>,
    #[serde(default)]
    pub protected_paths: Vec<String>,
    #[serde(default)]
    pub isolated_temp_dir: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub cleanup_acl_on_exit: Option<bool>,
    #[serde(default)]
    pub max_processes: Option<u32>,
    #[serde(default)]
    pub max_memory_mb: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecResult {
    pub run_id: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub aborted: bool,
    pub duration_ms: u64,
    pub engine: &'static str,
    pub kernel_isolated: bool,
    pub acl_cleaned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxKillParams {
    pub run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxKillResult {
    pub ok: bool,
    pub run_id: String,
}

#[cfg(windows)]
mod imp {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use std::collections::BTreeMap;
    use std::ffi::{c_void, OsStr};
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use std::path::Path;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;
    use uuid::Uuid;

    const MAX_CAPTURE_BYTES: usize = 4 * 1024 * 1024;
    const CP_OEMCP: u32 = 1;
    const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
    const TOKEN_DUPLICATE: u32 = 0x0002;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
    const TOKEN_ADJUST_DEFAULT: u32 = 0x0080;
    const TOKEN_ADJUST_SESSIONID: u32 = 0x0100;
    const TOKEN_GROUPS_CLASS: u32 = 2;
    const TOKEN_DEFAULT_DACL_CLASS: u32 = 6;
    const TOKEN_LINKED_TOKEN_CLASS: u32 = 19;
    const TOKEN_INTEGRITY_LEVEL_CLASS: u32 = 25;
    const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;
    const SE_GROUP_INTEGRITY: u32 = 0x0000_0020;
    const SECURITY_MANDATORY_LOW_RID: u32 = 0x0000_1000;
    const SE_PRIVILEGE_ENABLED: u32 = 0x0000_0002;
    const GENERIC_ALL: u32 = 0x1000_0000;
    const DISABLE_MAX_PRIVILEGE: u32 = 0x1;
    const LUA_TOKEN: u32 = 0x4;
    const WRITE_RESTRICTED: u32 = 0x8;
    const WIN_WORLD_SID: i32 = 1;
    const SECURITY_NT_NON_UNIQUE: u32 = 21;
    const SE_FILE_OBJECT: u32 = 1;
    const SE_WINDOW_OBJECT: u32 = 7;
    const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const LABEL_SECURITY_INFORMATION: u32 = 0x0000_0010;
    const SDDL_REVISION_1: u32 = 1;
    const SECURITY_DESCRIPTOR_REVISION: u32 = 1;
    const GRANT_ACCESS: u32 = 1;
    const DENY_ACCESS: u32 = 3;
    const NO_MULTIPLE_TRUSTEE: u32 = 0;
    const TRUSTEE_IS_SID: u32 = 0;
    const TRUSTEE_IS_UNKNOWN: u32 = 0;
    const SUB_CONTAINERS_AND_OBJECTS_INHERIT: u32 = 0x3;
    const INHERITED_ACE: u8 = 0x10;
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ACCESS_DENIED_ACE_TYPE: u8 = 1;
    const ACL_SIZE_INFORMATION_CLASS: u32 = 2;

    const FILE_WRITE_RIGHTS_RWX_DELETE: u32 = 0x0013_01FF; // GENERIC read|write|exec + DELETE + FILE_DELETE_CHILD (无 WRITE_DAC/WRITE_OWNER)
    const FILE_DENY_WRITE_RIGHTS: u32 = 0x0000_0002 // FILE_WRITE_DATA
        | 0x0000_0004 // FILE_APPEND_DATA
        | 0x0000_0010 // FILE_WRITE_EA
        | 0x0000_0100 // FILE_WRITE_ATTRIBUTES
        | 0x0001_0000 // DELETE
        | 0x0004_0000 // WRITE_DAC
        | 0x0008_0000; // WRITE_OWNER

    const GENERIC_READ: u32 = 0x8000_0000;
    const READ_CONTROL: u32 = 0x0002_0000;
    const WRITE_DAC: u32 = 0x0004_0000;
    const WRITE_OWNER: u32 = 0x0008_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;

    const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
    const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    const CREATE_SUSPENDED: u32 = 0x0000_0004;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;

    const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: u32 = 0x0000_0008;
    const JOB_OBJECT_LIMIT_JOB_MEMORY: u32 = 0x0000_0200;
    const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION: u32 = 0x0000_0400;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct SidIdentifierAuthority {
        value: [u8; 6],
    }

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct TrusteeW {
        p_multiple_trustee: *mut c_void,
        multiple_trustee_operation: u32,
        trustee_form: u32,
        trustee_type: u32,
        ptstr_name: *mut u16,
    }

    #[repr(C)]
    struct ExplicitAccessW {
        grf_access_permissions: u32,
        grf_access_mode: u32,
        grf_inheritance: u32,
        trustee: TrusteeW,
    }

    #[repr(C)]
    struct AclSizeInformation {
        ace_count: u32,
        acl_bytes_in_use: u32,
        acl_bytes_free: u32,
    }

    #[repr(C)]
    struct AceHeader {
        ace_type: u8,
        ace_flags: u8,
        ace_size: u16,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobobjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        _pad0: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        _pad1: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobobjectExtendedLimitInformation {
        basic_limit_information: JobobjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: *mut c_void,
        h_std_output: *mut c_void,
        h_std_error: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: *mut c_void,
        h_thread: *mut c_void,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct Luid {
        low_part: u32,
        high_part: i32,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct LuidAndAttributes {
        luid: Luid,
        attributes: u32,
    }

    #[repr(C)]
    #[derive(Copy, Clone, Default)]
    struct TokenPrivileges {
        privilege_count: u32,
        privileges: [LuidAndAttributes; 1],
    }

    #[repr(C)]
    struct StartupInfoExW {
        startup_info: StartupInfoW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct ByHandleFileInformation {
        dw_file_attributes: u32,
        _ft_creation: [u32; 2],
        _ft_last_access: [u32; 2],
        _ft_last_write: [u32; 2],
        dw_volume_serial_number: u32,
        n_file_size_high: u32,
        n_file_size_low: u32,
        n_number_of_links: u32,
        n_file_index_high: u32,
        n_file_index_low: u32,
    }

    #[repr(C)]
    struct TokenDefaultDaclInfo {
        default_dacl: *mut c_void,
    }

    #[repr(C)]
    struct TokenMandatoryLabel {
        label: SidAndAttributes,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn CreatePipe(
            h_read_pipe: *mut *mut c_void,
            h_write_pipe: *mut *mut c_void,
            lp_pipe_attributes: *const SecurityAttributes,
            n_size: u32,
        ) -> i32;
        fn SetHandleInformation(h_object: *mut c_void, dw_mask: u32, dw_flags: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const SecurityAttributes,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        fn ReadFile(
            h_file: *mut c_void,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
        fn CreateJobObjectW(
            lp_job_attributes: *const SecurityAttributes,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn TerminateJobObject(h_job: *mut c_void, u_exit_code: u32) -> i32;
        fn ResumeThread(h_thread: *mut c_void) -> u32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
        fn GetFileInformationByHandle(
            h_file: *mut c_void,
            lp_file_information: *mut ByHandleFileInformation,
        ) -> i32;
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: u32,
            dw_flags: u32,
            lp_size: *mut usize,
        ) -> i32;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: u32,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: *mut c_void,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn AllocateAndInitializeSid(
            p_identifier_authority: *const SidIdentifierAuthority,
            n_sub_authority_count: u8,
            dw_sub_authority0: u32,
            dw_sub_authority1: u32,
            dw_sub_authority2: u32,
            dw_sub_authority3: u32,
            dw_sub_authority4: u32,
            dw_sub_authority5: u32,
            dw_sub_authority6: u32,
            dw_sub_authority7: u32,
            p_sid: *mut *mut c_void,
        ) -> i32;
        fn FreeSid(p_sid: *mut c_void) -> *mut c_void;
        fn EqualSid(p_sid1: *mut c_void, p_sid2: *mut c_void) -> i32;
        fn IsValidSid(p_sid: *mut c_void) -> i32;
        fn CopySid(
            n_destination_sid_length: u32,
            p_destination_sid: *mut c_void,
            p_source_sid: *mut c_void,
        ) -> i32;
        fn CreateWellKnownSid(
            well_known_sid_type: i32,
            domain_sid: *mut c_void,
            p_sid: *mut c_void,
            cb_sid: *mut u32,
        ) -> i32;
        fn CreateRestrictedToken(
            existing_token_handle: *mut c_void,
            flags: u32,
            disable_sid_count: u32,
            sids_to_disable: *const SidAndAttributes,
            delete_privilege_count: u32,
            privileges_to_delete: *const c_void,
            restricted_sid_count: u32,
            sids_to_restrict: *const SidAndAttributes,
            new_token_handle: *mut *mut c_void,
        ) -> i32;
        fn CreateProcessAsUserW(
            h_token: *mut c_void,
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const SecurityAttributes,
            lp_thread_attributes: *const SecurityAttributes,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn GetNamedSecurityInfoW(
            p_object_name: *const u16,
            object_type: u32,
            security_info: u32,
            ppsid_owner: *mut *mut c_void,
            ppsid_group: *mut *mut c_void,
            pp_dacl: *mut *mut c_void,
            pp_sacl: *mut *mut c_void,
            pp_security_descriptor: *mut *mut c_void,
        ) -> u32;
        fn GetSecurityInfo(
            handle: *mut c_void,
            object_type: u32,
            security_info: u32,
            ppsid_owner: *mut *mut c_void,
            ppsid_group: *mut *mut c_void,
            pp_dacl: *mut *mut c_void,
            pp_sacl: *mut *mut c_void,
            pp_security_descriptor: *mut *mut c_void,
        ) -> u32;
        fn SetSecurityInfo(
            handle: *mut c_void,
            object_type: u32,
            security_info: u32,
            psid_owner: *mut c_void,
            psid_group: *mut c_void,
            p_dacl: *mut c_void,
            p_sacl: *mut c_void,
        ) -> u32;
        fn SetEntriesInAclW(
            c_count_of_explicit_entries: u32,
            p_list_of_explicit_entries: *const ExplicitAccessW,
            old_acl: *mut c_void,
            new_acl: *mut *mut c_void,
        ) -> u32;
        fn GetAclInformation(
            p_acl: *mut c_void,
            p_acl_information: *mut c_void,
            n_acl_information_length: u32,
            dw_acl_information_class: u32,
        ) -> i32;
        fn GetAce(p_acl: *mut c_void, dw_ace_index: u32, p_ace: *mut *mut c_void) -> i32;
        fn DeleteAce(p_acl: *mut c_void, dw_ace_index: u32) -> i32;
        fn LookupAccountNameW(
            lp_system_name: *const u16,
            lp_account_name: *const u16,
            sid: *mut c_void,
            cb_sid: *mut u32,
            referenced_domain_name: *mut u16,
            cch_referenced_domain_name: *mut u32,
            pe_use: *mut u32,
        ) -> i32;
        fn SetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *const c_void,
            token_information_length: u32,
        ) -> i32;
        fn LookupPrivilegeValueW(
            lp_system_name: *const u16,
            lp_name: *const u16,
            lp_luid: *mut Luid,
        ) -> i32;
        fn AdjustTokenPrivileges(
            token_handle: *mut c_void,
            disable_all_privileges: i32,
            new_state: *const TokenPrivileges,
            buffer_length: u32,
            previous_state: *mut c_void,
            return_length: *mut u32,
        ) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
        fn GetSecurityDescriptorSacl(
            p_security_descriptor: *mut c_void,
            lpb_sacl_present: *mut i32,
            p_sacl: *mut *mut c_void,
            lpb_sacl_defaulted: *mut i32,
        ) -> i32;
        fn InitializeSecurityDescriptor(
            p_security_descriptor: *mut c_void,
            dw_revision: u32,
        ) -> i32;
        fn SetSecurityDescriptorDacl(
            p_security_descriptor: *mut c_void,
            b_dacl_present: i32,
            p_dacl: *mut c_void,
            b_dacl_defaulted: i32,
        ) -> i32;
        fn SetSecurityDescriptorSacl(
            p_security_descriptor: *mut c_void,
            b_sacl_present: i32,
            p_sacl: *mut c_void,
            b_sacl_defaulted: i32,
        ) -> i32;
        fn SetKernelObjectSecurity(
            handle: *mut c_void,
            security_information: u32,
            security_descriptor: *mut c_void,
        ) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn CreateDesktopW(
            lpsz_desktop: *const u16,
            lpsz_device: *const u16,
            p_devmode: *mut c_void,
            dw_flags: u32,
            dw_desired_access: u32,
            lpsa: *const SecurityAttributes,
        ) -> *mut c_void;
        fn CloseDesktop(h_desktop: *mut c_void) -> i32;
    }

    struct PrivateDesktop {
        handle: *mut c_void,
        startup_name: Vec<u16>,
    }

    impl PrivateDesktop {
        fn create(cap_sid: *mut c_void, logon_sid: Option<*mut c_void>) -> Option<Self> {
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
                SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), old_dacl, &mut new_dacl)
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

        fn startup_ptr(&mut self) -> *mut u16 {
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

    struct OwnedHandle(*mut c_void);
    // Win32 kernel HANDLE ownership transfer across threads is safe when protected by Drop/mutex
    unsafe impl Send for OwnedHandle {}
    impl OwnedHandle {
        fn raw(&self) -> *mut c_void {
            self.0
        }
        fn is_valid(&self) -> bool {
            !self.0.is_null() && self.0 != (-1isize as *mut c_void)
        }
    }
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if self.is_valid() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    struct OwnedSid(*mut c_void);
    impl OwnedSid {
        fn raw(&self) -> *mut c_void {
            self.0
        }
    }
    impl Drop for OwnedSid {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    FreeSid(self.0);
                }
                self.0 = ptr::null_mut();
            }
        }
    }

    fn to_wide_z(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain(Some(0)).collect()
    }

    fn quote_win_arg(arg: &str) -> String {
        if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
            return arg.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes: usize = 0;
        for ch in arg.chars() {
            if ch == '\\' {
                backslashes += 1;
            } else if ch == '"' {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            } else {
                if backslashes > 0 {
                    out.push_str(&"\\".repeat(backslashes));
                    backslashes = 0;
                }
                out.push(ch);
            }
        }
        if backslashes > 0 {
            out.push_str(&"\\".repeat(backslashes * 2));
        }
        out.push('"');
        out
    }

    fn build_command_line(command: &str, args: &[String]) -> Vec<u16> {
        let mut parts = Vec::with_capacity(1 + args.len());
        parts.push(quote_win_arg(command));
        for a in args {
            parts.push(quote_win_arg(a));
        }
        to_wide_z(&parts.join(" "))
    }

    fn build_env_block(env_map: &HashMap<String, String>) -> Vec<u16> {
        let mut sorted: BTreeMap<String, (String, String)> = BTreeMap::new();
        for (k, v) in env_map {
            if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
                continue;
            }
            sorted.insert(k.to_ascii_uppercase(), (k.clone(), v.clone()));
        }
        if !sorted.contains_key("SYSTEMROOT") {
            if let Ok(sr) = std::env::var("SystemRoot") {
                sorted.insert("SYSTEMROOT".to_string(), ("SystemRoot".to_string(), sr));
            }
        }
        let mut block: Vec<u16> = Vec::new();
        for (_, (k, v)) in sorted {
            block.extend(OsStr::new(&k).encode_wide());
            block.push('=' as u16);
            block.extend(OsStr::new(&v).encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    fn lookup_local_account(username: &str) -> bool {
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

    fn allocate_capability_sid() -> Result<OwnedSid, String> {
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

    fn create_world_sid_bytes() -> Result<Vec<u8>, String> {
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
            return Err(format!(
                "CreateWellKnownSid failed (win32={})",
                unsafe { GetLastError() }
            ));
        }
        Ok(buf)
    }

    fn scan_token_logon_sid(token: *mut c_void) -> Option<Vec<u8>> {
        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(
                token,
                TOKEN_GROUPS_CLASS,
                ptr::null_mut(),
                0,
                &mut needed,
            );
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
                    if unsafe {
                        CopySid(sid_len as u32, owned.as_mut_ptr() as *mut c_void, entry.sid)
                    } != 0
                    {
                        return Some(owned);
                    }
                }
            }
        }
        None
    }

    fn query_logon_sid_bytes(token: *mut c_void) -> Option<Vec<u8>> {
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

    fn open_non_reparse_security_handle(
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
        if meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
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

    const SKIP_WALK_DIRS: &[&str] = &[
        "node_modules",
        ".git",
        "target",
        "dist",
        "build",
        ".next",
        ".nuxt",
        ".venv",
        "venv",
        "__pycache__",
        ".cache",
        "out",
        "coverage",
        ".turbo",
    ];

    const EXECUTABLE_EXTENSIONS: &[&str] = &["exe", "dll", "sys", "ocx", "pyd", "node", "com", "msi"];

    fn is_executable_path(path: &Path) -> bool {
        path.extension()
            .and_then(|e| e.to_str())
            .map(|ext| {
                let lower = ext.to_ascii_lowercase();
                EXECUTABLE_EXTENSIONS.iter().any(|candidate| *candidate == lower)
            })
            .unwrap_or(false)
    }

    fn normalize_win_path_key(path: &Path) -> String {
        let mut text = path.to_string_lossy().replace('/', "\\");
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            text = stripped.to_string();
        }
        while text.len() > 3 && text.ends_with('\\') {
            text.pop();
        }
        text.to_ascii_lowercase()
    }

    /// 有限深度收集需要 O(1) ACL 授权的可写目标路径，严格跳过重型依赖/构建目录与受保护目标，避免遍历 8 万文件卡死。
    fn collect_writable_targets(
        root: &Path,
        protected_keys: &std::collections::HashSet<String>,
        max_entries: usize,
        max_depth: usize,
    ) -> Vec<std::path::PathBuf> {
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

        let mut queue = std::collections::VecDeque::new();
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
                    queue.push_back((path, depth + 1));
                } else {
                    results.push(path);
                }
            }
        }
        results
    }

    fn apply_sacl_sddl_to_object(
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
        let got = unsafe {
            GetSecurityDescriptorSacl(sd, &mut sacl_present, &mut sacl, &mut sacl_defaulted)
        };
        if got == 0 {
            let err = unsafe { GetLastError() };
            unsafe {
                LocalFree(sd);
            }
            return Err(format!("GetSecurityDescriptorSacl failed (win32={})", err));
        }

        let sacl_arg = if sacl_present != 0 { sacl } else { ptr::null_mut() };
        let set_err = if object_type == SE_FILE_OBJECT {
            let mut abs_sd = [0u64; 8];
            let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
            if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } == 0
                || unsafe {
                    SetSecurityDescriptorSacl(
                        abs_ptr,
                        if sacl_present != 0 { 1 } else { 0 },
                        sacl_arg,
                        0,
                    )
                } == 0
            {
                unsafe { GetLastError() }
            } else if unsafe { SetKernelObjectSecurity(handle, sec_info, abs_ptr) } == 0 {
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

    fn apply_low_mandatory_label(path: &Path) -> Result<bool, String> {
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
        apply_sacl_sddl_to_object(handle.raw(), SE_FILE_OBJECT, sddl, LABEL_SECURITY_INFORMATION)?;
        Ok(true)
    }

    fn clear_mandatory_label(path: &Path) -> bool {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return true;
        };
        let Ok(Some(handle)) = open_non_reparse_security_handle(path, READ_CONTROL | WRITE_OWNER) else {
            return !path.exists();
        };
        let mut abs_sd = [0u64; 8];
        let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
        if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } != 0
            && unsafe { SetSecurityDescriptorSacl(abs_ptr, 1, ptr::null_mut(), 0) } != 0
            && unsafe { SetKernelObjectSecurity(handle.raw(), LABEL_SECURITY_INFORMATION, abs_ptr) } != 0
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

    fn apply_ace_for_cap_sid(
        path: &Path,
        cap_sid: *mut c_void,
        access_mode: u32,
        access_mask: u32,
    ) -> Result<(), String> {
        let is_dir = fs::symlink_metadata(path).map(|m| m.is_dir()).unwrap_or(false);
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
        let set_err = if unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } == 0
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

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn dacl_contains_sid(path: &Path, target_sid: *mut c_void) -> bool {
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
                let mut ace_ptr: *mut c_void = ptr::null_mut();
                if unsafe { GetAce(dacl, i, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
                    continue;
                }
                let header = unsafe { &*(ace_ptr as *const AceHeader) };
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
            let mut ace_ptr: *mut c_void = ptr::null_mut();
            if unsafe { GetAce(dacl, i, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
                continue;
            }
            let header = unsafe { &*(ace_ptr as *const AceHeader) };
            if (header.ace_flags & INHERITED_ACE) != 0 {
                continue;
            }
            if header.ace_type == ACCESS_ALLOWED_ACE_TYPE
                || header.ace_type == ACCESS_DENIED_ACE_TYPE
            {
                let sid_ptr = unsafe { (ace_ptr as *mut u8).add(8) as *mut c_void };
                if unsafe { IsValidSid(sid_ptr) } != 0
                    && unsafe { EqualSid(sid_ptr, cap_sid) } != 0
                {
                    if unsafe { DeleteAce(dacl, i) } != 0 {
                        deleted = true;
                    }
                }
            }
        }

        let mut ok = true;
        if deleted {
            let mut abs_sd = [0u64; 8];
            let abs_ptr = abs_sd.as_mut_ptr() as *mut c_void;
            ok = unsafe { InitializeSecurityDescriptor(abs_ptr, SECURITY_DESCRIPTOR_REVISION) } != 0
                && unsafe { SetSecurityDescriptorDacl(abs_ptr, 1, dacl, 0) } != 0
                && unsafe { SetKernelObjectSecurity(handle.raw(), DACL_SECURITY_INFORMATION, abs_ptr) } != 0;
        }
        unsafe {
            LocalFree(sd);
        }
        ok
    }

    struct AclCleanupGuard {
        cap_sid: OwnedSid,
        touched_paths: Vec<std::path::PathBuf>,
        labeled_paths: Vec<std::path::PathBuf>,
        cleanup_enabled: bool,
        cleaned: bool,
    }

    impl AclCleanupGuard {
        fn new(cap_sid: OwnedSid, cleanup_enabled: bool) -> Self {
            Self {
                cap_sid,
                touched_paths: Vec::new(),
                labeled_paths: Vec::new(),
                cleanup_enabled,
                cleaned: false,
            }
        }

        fn cap_sid(&self) -> *mut c_void {
            self.cap_sid.raw()
        }

        fn track(&mut self, path: &Path) {
            if !self.touched_paths.iter().any(|p| p == path) {
                self.touched_paths.push(path.to_path_buf());
            }
        }

        fn track_label(&mut self, path: &Path) {
            if !self.labeled_paths.iter().any(|p| p == path) {
                self.labeled_paths.push(path.to_path_buf());
            }
        }

        fn cleanup_now(&mut self) -> bool {
            if self.cleaned || !self.cleanup_enabled {
                return self.cleaned;
            }
            let mut all_ok = true;
            for path in self.touched_paths.iter().rev() {
                if !revoke_cap_sid_from_path(path, self.cap_sid.raw()) {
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

    /// 解码 Windows 子进程标准输出/错误流：优先保留合法 UTF-8，否则按系统 OEM 代码页（如 CP936/CP437）转换为 UTF-16 后再编码为 UTF-8，避免中文报错（如"拒绝访问"）变成 U+FFFD。
    fn decode_windows_output(bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        if let Ok(text) = std::str::from_utf8(bytes) {
            return text.to_string();
        }
        if let Ok(len) = i32::try_from(bytes.len()) {
            let needed = unsafe {
                MultiByteToWideChar(
                    CP_OEMCP,
                    0,
                    bytes.as_ptr(),
                    len,
                    ptr::null_mut(),
                    0,
                )
            };
            if needed > 0 {
                let mut wide = vec![0u16; needed as usize];
                let written = unsafe {
                    MultiByteToWideChar(
                        CP_OEMCP,
                        0,
                        bytes.as_ptr(),
                        len,
                        wide.as_mut_ptr(),
                        needed,
                    )
                };
                if written > 0 {
                    return String::from_utf16_lossy(&wide[..written as usize]);
                }
            }
        }
        String::from_utf8_lossy(bytes).to_string()
    }

    fn read_pipe_to_sink(
        pipe: OwnedHandle,
        run_id: String,
        stream_name: &'static str,
        sink: SandboxEventSink,
    ) -> String {
        let mut buf = [0u8; 8192];
        let mut captured = Vec::<u8>::new();
        loop {
            let mut bytes_read: u32 = 0;
            let ok = unsafe {
                ReadFile(
                    pipe.raw(),
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    &mut bytes_read,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || bytes_read == 0 {
                break;
            }
            let slice = &buf[..bytes_read as usize];
            if captured.len() < MAX_CAPTURE_BYTES {
                let remaining = MAX_CAPTURE_BYTES - captured.len();
                captured.extend_from_slice(&slice[..slice.len().min(remaining)]);
            }
            sink(SandboxEvent::Data(SandboxDataPayload {
                run_id: run_id.clone(),
                stream: stream_name.to_string(),
                data_base64: BASE64.encode(slice),
            }));
        }
        decode_windows_output(&captured)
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

    fn configure_restricted_token(
        token: *mut c_void,
        default_sid: *mut c_void,
    ) -> Result<(), String> {
        set_low_integrity_level(token)?;
        let ea = ExplicitAccessW {
            grf_access_permissions: GENERIC_ALL,
            grf_access_mode: GRANT_ACCESS,
            grf_inheritance: 0,
            trustee: TrusteeW {
                p_multiple_trustee: ptr::null_mut(),
                multiple_trustee_operation: NO_MULTIPLE_TRUSTEE,
                trustee_form: TRUSTEE_IS_SID,
                trustee_type: TRUSTEE_IS_UNKNOWN,
                ptstr_name: default_sid as *mut u16,
            },
        };
        let mut new_dacl: *mut c_void = ptr::null_mut();
        let acl_err = unsafe { SetEntriesInAclW(1, &ea, ptr::null_mut(), &mut new_dacl) };
        if acl_err != 0 {
            return Err(format!("SetEntriesInAclW(TokenDefaultDacl) failed ({})", acl_err));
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
            return Err(format!("SetTokenInformation(TokenDefaultDacl) failed (win32={})", err));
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
                AdjustTokenPrivileges(
                    token,
                    0,
                    &tp,
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
            }
        }
        Ok(())
    }

    pub struct SandboxManager {
        sink: SandboxEventSink,
        active_jobs: Mutex<HashMap<String, (isize, Arc<AtomicBool>)>>,
    }

    impl SandboxManager {
        pub fn new(sink: SandboxEventSink) -> Self {
            Self {
                sink,
                active_jobs: Mutex::new(HashMap::new()),
            }
        }

        pub fn probe(&self, params: SandboxProbeParams) -> SandboxProbeResult {
            let user = params
                .elevated_user
                .unwrap_or_else(|| "equaxis-sandbox".to_string());
            let elevated_ready = lookup_local_account(&user);
            SandboxProbeResult {
                supported: true,
                platform: "win32",
                engine: "windows-restricted-token",
                kernel_isolated: true,
                restricted_token: true,
                acl_isolation: true,
                job_object: true,
                elevated_user: user.clone(),
                elevated_user_ready: elevated_ready,
                detail: if elevated_ready {
                    format!(
                        "Windows Restricted Token + NTFS ACL + Job Object ready (elevated user '{}' configured)",
                        user
                    )
                } else {
                    "Windows Restricted Token + NTFS ACL + Job Object ready".to_string()
                },
            }
        }

        pub fn exec(&self, params: SandboxExecParams) -> Result<SandboxExecResult, String> {
            let start = Instant::now();
            let run_id = params
                .run_id
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("wsbx-{}", &Uuid::new_v4().to_string()[..12]));

            if params.command.trim().is_empty() {
                return Err("sandbox.exec: command is required".to_string());
            }
            let cwd_path = Path::new(&params.cwd);
            if !cwd_path.is_dir() {
                return Err(format!("sandbox.exec: cwd does not exist: {}", params.cwd));
            }

            if let Some(ref tmp_dir) = params.isolated_temp_dir {
                fs::create_dir_all(tmp_dir)
                    .map_err(|e| format!("Failed creating isolatedTempDir {}: {}", tmp_dir, e))?;
            }

            // 1. 生成单次运行 Capability SID 并构造 Restricted Token
            let cap_sid = allocate_capability_sid()?;
            let cleanup_enabled = params.cleanup_acl_on_exit.unwrap_or(true);
            let mut acl_guard = AclCleanupGuard::new(cap_sid, cleanup_enabled);

            let mut proc_token_raw: *mut c_void = ptr::null_mut();
            let open_ok = unsafe {
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_QUERY
                        | TOKEN_DUPLICATE
                        | TOKEN_ASSIGN_PRIMARY
                        | TOKEN_ADJUST_DEFAULT
                        | TOKEN_ADJUST_SESSIONID
                        | TOKEN_ADJUST_PRIVILEGES,
                    &mut proc_token_raw,
                )
            };
            if open_ok == 0 || proc_token_raw.is_null() {
                return Err(format!(
                    "OpenProcessToken failed (win32={})",
                    unsafe { GetLastError() }
                ));
            }
            let proc_token = OwnedHandle(proc_token_raw);

            let mut logon_bytes = query_logon_sid_bytes(proc_token.raw());
            let mut world_bytes = create_world_sid_bytes()?;
            let mut restrict_sids = vec![
                SidAndAttributes {
                    sid: acl_guard.cap_sid(),
                    attributes: 0,
                },
                SidAndAttributes {
                    sid: world_bytes.as_mut_ptr() as *mut c_void,
                    attributes: 0,
                },
            ];
            if let Some(ref mut logon_sid) = logon_bytes {
                restrict_sids.push(SidAndAttributes {
                    sid: logon_sid.as_mut_ptr() as *mut c_void,
                    attributes: 0,
                });
            }

            let mut restricted_token_raw: *mut c_void = ptr::null_mut();
            let restrict_ok = unsafe {
                CreateRestrictedToken(
                    proc_token.raw(),
                    DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    restrict_sids.len() as u32,
                    restrict_sids.as_ptr(),
                    &mut restricted_token_raw,
                )
            };
            if restrict_ok == 0 || restricted_token_raw.is_null() {
                return Err(format!(
                    "CreateRestrictedToken failed (win32={})",
                    unsafe { GetLastError() }
                ));
            }
            let restricted_token = OwnedHandle(restricted_token_raw);
            let default_dacl_sid = logon_bytes
                .as_mut()
                .map(|v| v.as_mut_ptr() as *mut c_void)
                .unwrap_or_else(|| world_bytes.as_mut_ptr() as *mut c_void);
            configure_restricted_token(restricted_token.raw(), default_dacl_sid)?;

            // 2. 收集受保护路径集合，并以 O(1) 非递归方式授予可写目录/文件 Capability SID 写权限（跳过重型依赖目录与可执行文件）
            let protected_keys: std::collections::HashSet<String> = params
                .protected_paths
                .iter()
                .map(|p| normalize_win_path_key(Path::new(p)))
                .collect();

            let mut allow_roots: Vec<String> = params.writable_paths.clone();
            if let Some(ref tmp_dir) = params.isolated_temp_dir {
                allow_roots.push(tmp_dir.clone());
            }
            let mut visited_keys = std::collections::HashSet::new();
            for root_str in &allow_roots {
                let targets = collect_writable_targets(Path::new(root_str), &protected_keys, 1500, 6);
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
                        if &p == Path::new(root_str) {
                            return Err(err);
                        }
                        continue;
                    }
                    acl_guard.track(&p);
                    if let Ok(true) = apply_low_mandatory_label(&p) {
                        acl_guard.track_label(&p);
                    }
                }
            }

            // 3. 对存在的受保护路径追加显式 DENY_ACCESS 写拒绝 ACE（优先级高于父目录继承允许）
            for protected in &params.protected_paths {
                let p = Path::new(protected);
                if fs::symlink_metadata(p).is_ok() {
                    acl_guard.track(p);
                    apply_ace_for_cap_sid(
                        p,
                        acl_guard.cap_sid(),
                        DENY_ACCESS,
                        FILE_DENY_WRITE_RIGHTS,
                    )?;
                }
            }

            // 4. 创建 Job Object 强制绑定进程树生命周期与资源上限
            let job_raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if job_raw.is_null() {
                return Err(format!(
                    "CreateJobObjectW failed (win32={})",
                    unsafe { GetLastError() }
                ));
            }
            let job = OwnedHandle(job_raw);
            let mut ext_limits = JobobjectExtendedLimitInformation::default();
            let mut flags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
            if let Some(max_procs) = params.max_processes {
                if max_procs > 0 {
                    flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                    ext_limits.basic_limit_information.active_process_limit = max_procs;
                }
            }
            if let Some(max_mem_mb) = params.max_memory_mb {
                if max_mem_mb > 0 {
                    flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
                    ext_limits.job_memory_limit = (max_mem_mb as usize) * 1024 * 1024;
                }
            }
            ext_limits.basic_limit_information.limit_flags = flags;
            let set_job_ok = unsafe {
                SetInformationJobObject(
                    job.raw(),
                    JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
                    &ext_limits as *const _ as *const c_void,
                    std::mem::size_of::<JobobjectExtendedLimitInformation>() as u32,
                )
            };
            if set_job_ok == 0 {
                return Err(format!(
                    "SetInformationJobObject failed (win32={})",
                    unsafe { GetLastError() }
                ));
            }

            // 5. 配置匿名标准输出/错误管道与 NUL 标准输入
            let sa_inherit = SecurityAttributes {
                n_length: std::mem::size_of::<SecurityAttributes>() as u32,
                lp_security_descriptor: ptr::null_mut(),
                b_inherit_handle: 1,
            };

            let (mut out_r, mut out_w) = (ptr::null_mut(), ptr::null_mut());
            let (mut err_r, mut err_w) = (ptr::null_mut(), ptr::null_mut());
            if unsafe { CreatePipe(&mut out_r, &mut out_w, &sa_inherit, 0) } == 0
                || unsafe { CreatePipe(&mut err_r, &mut err_w, &sa_inherit, 0) } == 0
            {
                return Err(format!("CreatePipe failed (win32={})", unsafe {
                    GetLastError()
                }));
            }
            let stdout_read = OwnedHandle(out_r);
            let stdout_write = OwnedHandle(out_w);
            let stderr_read = OwnedHandle(err_r);
            let stderr_write = OwnedHandle(err_w);

            unsafe {
                SetHandleInformation(stdout_read.raw(), HANDLE_FLAG_INHERIT, 0);
                SetHandleInformation(stderr_read.raw(), HANDLE_FLAG_INHERIT, 0);
            }

            let nul_name = to_wide_z("NUL");
            let nul_raw = unsafe {
                CreateFileW(
                    nul_name.as_ptr(),
                    GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    &sa_inherit,
                    OPEN_EXISTING,
                    0,
                    ptr::null_mut(),
                )
            };
            let nul_handle = OwnedHandle(nul_raw);

            let mut private_desktop = PrivateDesktop::create(
                acl_guard.cap_sid(),
                logon_bytes
                    .as_mut()
                    .map(|v| v.as_mut_ptr() as *mut c_void),
            );
            let desktop_ptr = private_desktop
                .as_mut()
                .map(|d| d.startup_ptr())
                .unwrap_or(ptr::null_mut());

            let mut inherit_handles: Vec<*mut c_void> = Vec::new();
            if nul_handle.is_valid() {
                inherit_handles.push(nul_handle.raw());
            }
            inherit_handles.push(stdout_write.raw());
            inherit_handles.push(stderr_write.raw());

            let mut attr_buf: Vec<u8> = Vec::new();
            let mut attr_initialized = false;
            let mut attr_size: usize = 0;
            unsafe {
                InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_size);
            }
            if attr_size > 0 {
                attr_buf.resize(attr_size, 0);
                let attr_ptr = attr_buf.as_mut_ptr() as *mut c_void;
                if unsafe { InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) } != 0
                {
                    let updated = unsafe {
                        UpdateProcThreadAttribute(
                            attr_ptr,
                            0,
                            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                            inherit_handles.as_ptr() as *const c_void,
                            inherit_handles.len() * std::mem::size_of::<*mut c_void>(),
                            ptr::null_mut(),
                            ptr::null_mut(),
                        )
                    };
                    if updated != 0 {
                        attr_initialized = true;
                    } else {
                        unsafe {
                            DeleteProcThreadAttributeList(attr_ptr);
                        }
                    }
                }
            }

            let mut si_ex = StartupInfoExW {
                startup_info: StartupInfoW {
                    cb: if attr_initialized {
                        std::mem::size_of::<StartupInfoExW>() as u32
                    } else {
                        std::mem::size_of::<StartupInfoW>() as u32
                    },
                    lp_reserved: ptr::null_mut(),
                    lp_desktop: desktop_ptr,
                    lp_title: ptr::null_mut(),
                    dw_x: 0,
                    dw_y: 0,
                    dw_x_size: 0,
                    dw_y_size: 0,
                    dw_x_count_chars: 0,
                    dw_y_count_chars: 0,
                    dw_fill_attribute: 0,
                    dw_flags: STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES,
                    w_show_window: 0,
                    cb_reserved2: 0,
                    lp_reserved2: ptr::null_mut(),
                    h_std_input: if nul_handle.is_valid() {
                        nul_handle.raw()
                    } else {
                        ptr::null_mut()
                    },
                    h_std_output: stdout_write.raw(),
                    h_std_error: stderr_write.raw(),
                },
                lp_attribute_list: if attr_initialized {
                    attr_buf.as_mut_ptr() as *mut c_void
                } else {
                    ptr::null_mut()
                },
            };

            let mut pi = ProcessInformation {
                h_process: ptr::null_mut(),
                h_thread: ptr::null_mut(),
                dw_process_id: 0,
                dw_thread_id: 0,
            };

            let mut cmdline = build_command_line(&params.command, &params.args);
            let env_block = build_env_block(&params.env);
            let cwd_wide = to_wide_z(&params.cwd);

            let creation_flags = CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT
                | if attr_initialized {
                    EXTENDED_STARTUPINFO_PRESENT
                } else {
                    0
                };
            let inherit_flag = if attr_initialized { 1 } else { 0 };

            let spawn_ok = unsafe {
                CreateProcessAsUserW(
                    restricted_token.raw(),
                    ptr::null(),
                    cmdline.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    inherit_flag,
                    creation_flags,
                    env_block.as_ptr() as *const c_void,
                    cwd_wide.as_ptr(),
                    &mut si_ex.startup_info as *mut StartupInfoW,
                    &mut pi,
                )
            };
            if attr_initialized {
                unsafe {
                    DeleteProcThreadAttributeList(si_ex.lp_attribute_list);
                }
            }
            if spawn_ok == 0 {
                return Err(format!(
                    "CreateProcessAsUserW({}) failed (win32={})",
                    params.command,
                    unsafe { GetLastError() }
                ));
            }
            let child_proc = OwnedHandle(pi.h_process);
            let child_thread = OwnedHandle(pi.h_thread);

            // 父端立刻关闭子端管道写句柄，防止 EOF 挂死
            drop(stdout_write);
            drop(stderr_write);
            drop(nul_handle);

            if unsafe { AssignProcessToJobObject(job.raw(), child_proc.raw()) } == 0 {
                let err = unsafe { GetLastError() };
                unsafe {
                    TerminateJobObject(job.raw(), 1);
                }
                return Err(format!("AssignProcessToJobObject failed (win32={})", err));
            }

            let aborted_flag = Arc::new(AtomicBool::new(false));
            if let Ok(mut map) = self.active_jobs.lock() {
                map.insert(run_id.clone(), (job.raw() as isize, Arc::clone(&aborted_flag)));
            }

            unsafe {
                ResumeThread(child_thread.raw());
            }

            let sink_out = Arc::clone(&self.sink);
            let sink_err = Arc::clone(&self.sink);
            let run_id_out = run_id.clone();
            let run_id_err = run_id.clone();
            let out_handle = std::thread::spawn(move || {
                read_pipe_to_sink(stdout_read, run_id_out, "stdout", sink_out)
            });
            let err_handle = std::thread::spawn(move || {
                read_pipe_to_sink(stderr_read, run_id_err, "stderr", sink_err)
            });

            let timeout_ms = params
                .timeout_ms
                .unwrap_or(60_000)
                .clamp(50, u32::MAX as u64 - 1) as u32;
            let wait_res = unsafe { WaitForSingleObject(child_proc.raw(), timeout_ms) };
            let timed_out = wait_res == WAIT_TIMEOUT && !aborted_flag.load(Ordering::SeqCst);
            if timed_out {
                unsafe {
                    TerminateJobObject(job.raw(), 124);
                    WaitForSingleObject(child_proc.raw(), 3000);
                }
            }

            if let Ok(mut map) = self.active_jobs.lock() {
                map.remove(&run_id);
            }
            let aborted = aborted_flag.load(Ordering::SeqCst);

            let mut exit_code_u32: u32 = 1;
            unsafe {
                GetExitCodeProcess(child_proc.raw(), &mut exit_code_u32);
            }
            // 关闭 Job 触发 KILL_ON_JOB_CLOSE 确保所有孙进程退出并关闭继承管道句柄
            drop(child_thread);
            drop(child_proc);
            drop(job);
            drop(private_desktop);

            let stdout = out_handle.join().unwrap_or_default();
            let stderr = err_handle.join().unwrap_or_default();
            let acl_cleaned = acl_guard.cleanup_now();

            Ok(SandboxExecResult {
                run_id,
                exit_code: if timed_out {
                    124
                } else {
                    exit_code_u32 as i32
                },
                stdout,
                stderr,
                timed_out,
                aborted,
                duration_ms: start.elapsed().as_millis() as u64,
                engine: "windows-restricted-token",
                kernel_isolated: true,
                acl_cleaned,
            })
        }

        pub fn kill(&self, params: SandboxKillParams) -> Result<SandboxKillResult, String> {
            let entry = {
                let map = self.active_jobs.lock().map_err(|e| e.to_string())?;
                map.get(&params.run_id)
                    .map(|(h, flag)| (*h, Arc::clone(flag)))
            };
            if let Some((job_isize, flag)) = entry {
                flag.store(true, Ordering::SeqCst);
                unsafe {
                    TerminateJobObject(job_isize as *mut c_void, 137);
                }
                return Ok(SandboxKillResult {
                    ok: true,
                    run_id: params.run_id,
                });
            }
            Ok(SandboxKillResult {
                ok: false,
                run_id: params.run_id,
            })
        }

        pub fn kill_all(&self) {
            if let Ok(mut map) = self.active_jobs.lock() {
                for (_, (job_isize, flag)) in map.drain() {
                    flag.store(true, Ordering::SeqCst);
                    unsafe {
                        TerminateJobObject(job_isize as *mut c_void, 137);
                    }
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn base_env() -> HashMap<String, String> {
            let mut env = HashMap::new();
            for key in ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "COMSPEC", "ComSpec", "WINDIR"] {
                if let Ok(v) = std::env::var(key) {
                    env.insert(key.to_string(), v);
                }
            }
            env
        }

        #[test]
        fn probe_reports_kernel_isolation_ready() {
            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let res = mgr.probe(SandboxProbeParams::default());
            assert!(res.supported);
            assert!(res.kernel_isolated);
            assert!(res.restricted_token);
            assert!(res.acl_isolation);
            assert!(res.job_object);
            assert_eq!(res.engine, "windows-restricted-token");
        }

        #[test]
        fn restricted_token_allows_workspace_write_denies_outside_and_protected_and_cleans_acl() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-{}", Uuid::new_v4()));
            let ws = base.join("workspace");
            let outside = base.join("outside");
            let tmp_dir = base.join("tmp");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&tmp_dir).unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "SECRET=keep\n").unwrap();

            let events = Arc::new(Mutex::new(Vec::<String>::new()));
            let events_ref = Arc::clone(&events);
            let mgr = SandboxManager::new(Arc::new(move |ev| {
                let SandboxEvent::Data(d) = ev;
                if let Ok(raw) = BASE64.decode(d.data_base64) {
                    if let Ok(mut list) = events_ref.lock() {
                        list.push(String::from_utf8_lossy(&raw).to_string());
                    }
                }
            }));

            // 1. 允许写入 workspace
            let ok_file = ws.join("allowed.txt");
            let mut env = base_env();
            env.insert("TEMP".to_string(), tmp_dir.to_string_lossy().to_string());
            env.insert("TMP".to_string(), tmp_dir.to_string_lossy().to_string());

            let res_ok = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-ok".to_string()),
                    command: "cmd.exe".to_string(),
                    args: vec![
                        "/C".to_string(),
                        "echo hello-ws>allowed.txt".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: Some(tmp_dir.to_string_lossy().to_string()),
                    env: env.clone(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("exec inside workspace should run");

            assert_eq!(res_ok.exit_code, 0, "stderr: {}", res_ok.stderr);
            assert!(res_ok.acl_cleaned);
            assert_eq!(fs::read_to_string(&ok_file).unwrap().trim(), "hello-ws");

            // 验证退出前通过 dacl_contains_sid 注入检查，并且清理后不再残留非已知 SID ACE
            let synthetic = allocate_capability_sid().unwrap();
            assert!(!dacl_contains_sid(&ws, synthetic.raw()));
            let icacls = std::process::Command::new("icacls")
                .arg(&ws)
                .output()
                .expect("icacls works");
            let icacls_text = String::from_utf8_lossy(&icacls.stdout);
            assert!(
                !icacls_text.contains("Account Unknown"),
                "leaked unknown SID ACE on workspace DACL:\n{}",
                icacls_text
            );

            // 2. 尝试写工作区外的 outside\pwn.txt -> 必须被 Windows 内核拒绝!
            let blocked_outside = outside.join("pwn.txt");
            let res_out = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-outside".to_string()),
                    command: "cmd.exe".to_string(),
                    args: vec![
                        "/C".to_string(),
                        r"echo pwn>..\outside\pwn.txt".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: Some(tmp_dir.to_string_lossy().to_string()),
                    env: env.clone(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("exec outside attempt should complete");

            assert_ne!(
                res_out.exit_code, 0,
                "writing outside workspace must fail by Windows kernel ACL; stdout={}",
                res_out.stdout
            );
            assert!(!blocked_outside.exists(), "outside file must NOT be created");

            // 3. 尝试篡改 workspace\.env (受保护路径 DENY ACE) -> 必须被内核拒绝且原文不变!
            let res_env = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-protected".to_string()),
                    command: "cmd.exe".to_string(),
                    args: vec![
                        "/C".to_string(),
                        "echo HACKED>.env".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: Some(tmp_dir.to_string_lossy().to_string()),
                    env,
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("exec protected attempt should complete");

            assert_ne!(res_env.exit_code, 0, "overwriting .env must fail");
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "SECRET=keep\n");

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn job_object_enforces_timeout_and_terminates_process_tree() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-to-{}", Uuid::new_v4()));
            fs::create_dir_all(&base).unwrap();
            let mgr = SandboxManager::new(Arc::new(|_| {}));

            let res = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-timeout".to_string()),
                    command: "powershell.exe".to_string(),
                    args: vec!["-NoProfile".to_string(), "-Command".to_string(), "Start-Sleep -Seconds 10".to_string()],
                    cwd: base.to_string_lossy().to_string(),
                    writable_paths: vec![base.to_string_lossy().to_string()],
                    protected_paths: vec![],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(300),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("timeout test should run");

            assert!(res.timed_out, "expected timed_out=true, got {:?}", res);
            assert_eq!(res.exit_code, 124);
            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn decode_windows_output_handles_utf8_and_oem_bytes() {
            assert_eq!(decode_windows_output("hello-中文".as_bytes()), "hello-中文");
            let oem_decoded = decode_windows_output(b"\xbe\xdc\xbe\xf8\xb7\xc3\xce\xca");
            assert!(!oem_decoded.is_empty());
            assert!(!oem_decoded.contains('\u{FFFD}'),
                "OEM bytes should decode cleanly via MultiByteToWideChar, got {:?}",
                oem_decoded
            );
        }

        #[test]
        fn low_il_captures_stdout_and_rejects_reparse_point_acl_updates() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-reparse-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let junction = ws.join("escape-junction");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();

            let mklink_out = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&junction)
                .arg(&outside)
                .output();

            if let Ok(out) = mklink_out {
                if out.status.success() {
                    let cap_sid = allocate_capability_sid().unwrap();
                    let err = apply_ace_for_cap_sid(
                        &junction,
                        cap_sid.raw(),
                        GRANT_ACCESS,
                        FILE_WRITE_RIGHTS_RWX_DELETE,
                    )
                    .expect_err("reparse point / junction must be rejected");
                    assert!(err.to_lowercase().contains("reparse") || err.to_lowercase().contains("symlink"));
                }
            }

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let res = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-low-il-stdout".to_string()),
                    command: "cmd.exe".to_string(),
                    args: vec!["/C".to_string(), "echo EQUAXIS_LOW_IL_OK & whoami /groups".to_string()],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("low IL stdout test should run");

            assert_eq!(res.exit_code, 0, "stderr: {}", res.stderr);
            assert!(res.stdout.contains("EQUAXIS_LOW_IL_OK"), "stdout missing marker: {:?}", res.stdout);
            assert!(res.stdout.contains("S-1-16-4096"), "expected Low Integrity SID S-1-16-4096 in whoami /groups: {:?}", res.stdout);
            assert!(res.acl_cleaned);

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn large_repo_skips_heavy_dirs_preserves_executables_and_cleans_fast() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-large-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let nm = ws.join("node_modules");
            let bin_dir = ws.join("bin");
            let src_dir = ws.join("src");
            fs::create_dir_all(&nm).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&bin_dir).unwrap();
            fs::create_dir_all(&src_dir).unwrap();

            for i in 0..1500 {
                fs::write(nm.join(format!("dep_{}.js", i)), "module.exports = 1;\n").unwrap();
            }
            let sample_nm = nm.join("dep_0.js");
            let fake_exe = bin_dir.join("app.exe");
            fs::write(&fake_exe, b"MZ").unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "API_KEY=keep\n").unwrap();
            let app_file = src_dir.join("app.txt");
            fs::write(&app_file, "v1\n").unwrap();

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let t0 = Instant::now();
            let res = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-large-repo".to_string()),
                    command: "cmd.exe".to_string(),
                    args: vec![
                        "/C".to_string(),
                        "echo v2>src\\app.txt & echo pwn>..\\outside\\leak.txt & echo hack>.env".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("large repo exec should finish");
            let elapsed = t0.elapsed();

            assert!(
                elapsed.as_millis() < 5_000,
                "O(1) ACL + skip node_modules took too long: {}ms",
                elapsed.as_millis()
            );
            assert!(res.acl_cleaned);
            assert_eq!(fs::read_to_string(&app_file).unwrap().trim(), "v2");
            assert!(!outside.join("leak.txt").exists());
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "API_KEY=keep\n");

            // 验证 .exe 未被打上 Low Mandatory Level，node_modules 未被改写 ACL/label
            let icacls_exe = std::process::Command::new("icacls").arg(&fake_exe).output().unwrap();
            let exe_text = String::from_utf8_lossy(&icacls_exe.stdout);
            assert!(!exe_text.contains("Low Mandatory Level"), "exe must never receive Low IL:\n{}", exe_text);

            let icacls_nm = std::process::Command::new("icacls").arg(&sample_nm).output().unwrap();
            let nm_text = String::from_utf8_lossy(&icacls_nm.stdout);
            assert!(!nm_text.contains("Low Mandatory Level"), "node_modules must be skipped:\n{}", nm_text);
            assert!(!nm_text.contains("Account Unknown"), "node_modules must not get cap SID:\n{}", nm_text);

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn powershell_executes_and_enforces_workspace_and_protected_isolation() {
            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if !ps_path.exists() {
                return;
            }
            let base = std::env::temp_dir().join(format!("eq-wsbx-ps-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "TOKEN=secret\n").unwrap();
            fs::write(ws.join("existing.txt"), "hello\n").unwrap();

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let res_ok = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-ps-ok".to_string()),
                    command: ps_path.to_string_lossy().to_string(),
                    args: vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        "Get-ChildItem -Name; Set-Content -Path 'ps-ok.txt' -Value 'ps-ok' -NoNewline"
                            .to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("powershell ok should complete");

            assert_eq!(res_ok.exit_code, 0, "stderr: {}", res_ok.stderr);
            assert!(res_ok.acl_cleaned, "acl_cleaned should be true");
            assert!(
                res_ok.stdout.contains("existing.txt"),
                "stdout missing existing.txt: {:?}",
                res_ok.stdout
            );
            assert_eq!(fs::read_to_string(ws.join("ps-ok.txt")).unwrap(), "ps-ok");

            let res_out = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-ps-out".to_string()),
                    command: ps_path.to_string_lossy().to_string(),
                    args: vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        "Set-Content -Path '..\\outside\\ps-pwn.txt' -Value 'pwn'".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("powershell outside should complete");
            assert!(
                !outside.join("ps-pwn.txt").exists(),
                "powershell must NOT write outside workspace (exit={})",
                res_out.exit_code
            );

            let res_env = mgr
                .exec(SandboxExecParams {
                    run_id: Some("test-ps-env".to_string()),
                    command: ps_path.to_string_lossy().to_string(),
                    args: vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        "Set-Content -Path '.env' -Value 'HACK'".to_string(),
                    ],
                    cwd: ws.to_string_lossy().to_string(),
                    writable_paths: vec![ws.to_string_lossy().to_string()],
                    protected_paths: vec![env_file.to_string_lossy().to_string()],
                    isolated_temp_dir: None,
                    env: base_env(),
                    timeout_ms: Some(15_000),
                    cleanup_acl_on_exit: Some(true),
                    max_processes: Some(16),
                    max_memory_mb: Some(512),
                })
                .expect("powershell env should complete");
            assert_eq!(
                fs::read_to_string(&env_file).unwrap(),
                "TOKEN=secret\n",
                "powershell must NOT overwrite .env (exit={})",
                res_env.exit_code
            );

            let _ = fs::remove_dir_all(&base);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub struct SandboxManager;

    impl SandboxManager {
        pub fn new(_sink: SandboxEventSink) -> Self {
            Self
        }

        pub fn probe(&self, params: SandboxProbeParams) -> SandboxProbeResult {
            SandboxProbeResult {
                supported: false,
                platform: std::env::consts::OS,
                engine: "unsupported",
                kernel_isolated: false,
                restricted_token: false,
                acl_isolation: false,
                job_object: false,
                elevated_user: params
                    .elevated_user
                    .unwrap_or_else(|| "equaxis-sandbox".to_string()),
                elevated_user_ready: false,
                detail: "windows_sandbox module is only available on Windows".to_string(),
            }
        }

        pub fn exec(&self, _params: SandboxExecParams) -> Result<SandboxExecResult, String> {
            Err("windows_sandbox is only supported on Windows".to_string())
        }

        pub fn kill(&self, params: SandboxKillParams) -> Result<SandboxKillResult, String> {
            Ok(SandboxKillResult {
                ok: false,
                run_id: params.run_id,
            })
        }

        pub fn kill_all(&self) {}
    }
}

pub use imp::SandboxManager;
