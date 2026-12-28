use std::ffi::{c_char, c_void};

pub(super) const MAX_CAPTURE_BYTES: usize = 4 * 1024 * 1024;
pub(super) const CP_OEMCP: u32 = 1;
pub(super) const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
pub(super) const TOKEN_DUPLICATE: u32 = 0x0002;
pub(super) const TOKEN_QUERY: u32 = 0x0008;
pub(super) const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
pub(super) const TOKEN_ADJUST_DEFAULT: u32 = 0x0080;
pub(super) const TOKEN_ADJUST_SESSIONID: u32 = 0x0100;
pub(super) const TOKEN_USER_CLASS: u32 = 1;
pub(super) const TOKEN_GROUPS_CLASS: u32 = 2;
pub(super) const TOKEN_DEFAULT_DACL_CLASS: u32 = 6;
pub(super) const TOKEN_LINKED_TOKEN_CLASS: u32 = 19;
pub(super) const TOKEN_ELEVATION_CLASS: u32 = 20;
pub(super) const TOKEN_INTEGRITY_LEVEL_CLASS: u32 = 25;
pub(super) const SC_MANAGER_CONNECT: u32 = 0x0001;
pub(super) const SERVICE_QUERY_STATUS: u32 = 0x0004;
pub(super) const SC_STATUS_PROCESS_INFO: u32 = 0;
pub(super) const SERVICE_RUNNING: u32 = 4;
pub(super) const RPC_C_AUTHN_WINNT: u32 = 10;
pub(super) const FWPM_CONDITION_ALE_PACKAGE_ID_GUID: &str = "71bc78fa-f17c-4997-a602-6abb261f351c";
pub(super) const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;
pub(super) const SE_GROUP_INTEGRITY: u32 = 0x0000_0020;
pub(super) const SECURITY_MANDATORY_LOW_RID: u32 = 0x0000_1000;
pub(super) const SE_PRIVILEGE_ENABLED: u32 = 0x0000_0002;
pub(super) const GENERIC_ALL: u32 = 0x1000_0000;
pub(super) const DISABLE_MAX_PRIVILEGE: u32 = 0x1;
pub(super) const LUA_TOKEN: u32 = 0x4;
pub(super) const WRITE_RESTRICTED: u32 = 0x8;
pub(super) const WIN_WORLD_SID: i32 = 1;
pub(super) const SECURITY_NT_NON_UNIQUE: u32 = 21;
pub(super) const SE_FILE_OBJECT: u32 = 1;
pub(super) const SE_WINDOW_OBJECT: u32 = 7;
pub(super) const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;
pub(super) const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
pub(super) const LABEL_SECURITY_INFORMATION: u32 = 0x0000_0010;
pub(super) const SDDL_REVISION_1: u32 = 1;
pub(super) const SECURITY_DESCRIPTOR_REVISION: u32 = 1;
pub(super) const GRANT_ACCESS: u32 = 1;
pub(super) const DENY_ACCESS: u32 = 3;
pub(super) const NO_MULTIPLE_TRUSTEE: u32 = 0;
pub(super) const TRUSTEE_IS_SID: u32 = 0;
pub(super) const TRUSTEE_IS_UNKNOWN: u32 = 0;
pub(super) const NO_INHERITANCE: u32 = 0x0;
pub(super) const SUB_CONTAINERS_AND_OBJECTS_INHERIT: u32 = 0x3;
pub(super) const INHERITED_ACE: u8 = 0x10;
pub(super) const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
pub(super) const ACCESS_DENIED_ACE_TYPE: u8 = 1;
pub(super) const ACL_SIZE_INFORMATION_CLASS: u32 = 2;

// GENERIC read|write|exec + DELETE + FILE_DELETE_CHILD (无 WRITE_DAC/WRITE_OWNER)
pub(super) const FILE_WRITE_RIGHTS_RWX_DELETE: u32 = 0x0013_01FF;
// FILE_GENERIC_READ | FILE_GENERIC_EXECUTE（只读与遍历执行权限）
pub(super) const FILE_READ_ONLY_RIGHTS: u32 = 0x0012_00A9;
// 仅祖先目录路径遍历与属性读取权限（FILE_TRAVERSE | FILE_READ_ATTRIBUTES），绝不含列目录/读写权限
pub(super) const FILE_TRAVERSE_ONLY_RIGHTS: u32 = 0x0000_0020 | 0x0000_0080;
pub(super) const FILE_DENY_WRITE_RIGHTS: u32 = 0x0000_0002 // FILE_WRITE_DATA
    | 0x0000_0004 // FILE_APPEND_DATA
    | 0x0000_0010 // FILE_WRITE_EA
    | 0x0000_0100 // FILE_WRITE_ATTRIBUTES
    | 0x0001_0000 // DELETE
    | 0x0004_0000 // WRITE_DAC
    | 0x0008_0000; // WRITE_OWNER

pub(super) const GENERIC_READ: u32 = 0x8000_0000;
pub(super) const READ_CONTROL: u32 = 0x0002_0000;
pub(super) const WRITE_DAC: u32 = 0x0004_0000;
pub(super) const WRITE_OWNER: u32 = 0x0008_0000;
pub(super) const FILE_SHARE_READ: u32 = 0x0000_0001;
pub(super) const FILE_SHARE_WRITE: u32 = 0x0000_0002;
pub(super) const FILE_SHARE_DELETE: u32 = 0x0000_0004;
pub(super) const OPEN_EXISTING: u32 = 3;
pub(super) const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
pub(super) const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
pub(super) const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
pub(super) const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;

pub(super) const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
pub(super) const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
pub(super) const CREATE_SUSPENDED: u32 = 0x0000_0004;
pub(super) const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
pub(super) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(super) const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
pub(super) const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
pub(super) const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
pub(super) const HRESULT_ERROR_ALREADY_EXISTS: i32 = 0x8007_00B7u32 as i32;
pub(super) const WAIT_OBJECT_0: u32 = 0x0000_0000;
pub(super) const WAIT_ABANDONED: u32 = 0x0000_0080;
pub(super) const WAIT_TIMEOUT: u32 = 0x0000_0102;
pub(super) const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
pub(super) const SYNCHRONIZE: u32 = 0x0010_0000;
pub(super) const STILL_ACTIVE: u32 = 259;
pub(super) const ERROR_ACCESS_DENIED: u32 = 5;

pub(super) const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS: u32 = 9;
pub(super) const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: u32 = 0x0000_0008;
pub(super) const JOB_OBJECT_LIMIT_JOB_MEMORY: u32 = 0x0000_0200;
pub(super) const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION: u32 = 0x0000_0400;
pub(super) const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

#[repr(C)]
#[derive(Copy, Clone)]
pub(super) struct SidIdentifierAuthority {
    pub(super) value: [u8; 6],
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(super) struct SidAndAttributes {
    pub(super) sid: *mut c_void,
    pub(super) attributes: u32,
}

#[repr(C)]
pub(super) struct SecurityAttributes {
    pub(super) n_length: u32,
    pub(super) lp_security_descriptor: *mut c_void,
    pub(super) b_inherit_handle: i32,
}

#[repr(C)]
pub(super) struct TrusteeW {
    pub(super) p_multiple_trustee: *mut c_void,
    pub(super) multiple_trustee_operation: u32,
    pub(super) trustee_form: u32,
    pub(super) trustee_type: u32,
    pub(super) ptstr_name: *mut u16,
}

#[repr(C)]
pub(super) struct ExplicitAccessW {
    pub(super) grf_access_permissions: u32,
    pub(super) grf_access_mode: u32,
    pub(super) grf_inheritance: u32,
    pub(super) trustee: TrusteeW,
}

#[repr(C)]
pub(super) struct AclSizeInformation {
    pub(super) ace_count: u32,
    pub(super) acl_bytes_in_use: u32,
    pub(super) acl_bytes_free: u32,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(super) struct AceHeader {
    pub(super) ace_type: u8,
    pub(super) ace_flags: u8,
    pub(super) ace_size: u16,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct IoCounters {
    pub(super) read_operation_count: u64,
    pub(super) write_operation_count: u64,
    pub(super) other_operation_count: u64,
    pub(super) read_transfer_count: u64,
    pub(super) write_transfer_count: u64,
    pub(super) other_transfer_count: u64,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct JobobjectBasicLimitInformation {
    pub(super) per_process_user_time_limit: i64,
    pub(super) per_job_user_time_limit: i64,
    pub(super) limit_flags: u32,
    pub(super) _pad0: u32,
    pub(super) minimum_working_set_size: usize,
    pub(super) maximum_working_set_size: usize,
    pub(super) active_process_limit: u32,
    pub(super) _pad1: u32,
    pub(super) affinity: usize,
    pub(super) priority_class: u32,
    pub(super) scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct JobobjectExtendedLimitInformation {
    pub(super) basic_limit_information: JobobjectBasicLimitInformation,
    pub(super) io_info: IoCounters,
    pub(super) process_memory_limit: usize,
    pub(super) job_memory_limit: usize,
    pub(super) peak_process_memory_used: usize,
    pub(super) peak_job_memory_used: usize,
}

#[repr(C)]
pub(super) struct StartupInfoW {
    pub(super) cb: u32,
    pub(super) lp_reserved: *mut u16,
    pub(super) lp_desktop: *mut u16,
    pub(super) lp_title: *mut u16,
    pub(super) dw_x: u32,
    pub(super) dw_y: u32,
    pub(super) dw_x_size: u32,
    pub(super) dw_y_size: u32,
    pub(super) dw_x_count_chars: u32,
    pub(super) dw_y_count_chars: u32,
    pub(super) dw_fill_attribute: u32,
    pub(super) dw_flags: u32,
    pub(super) w_show_window: u16,
    pub(super) cb_reserved2: u16,
    pub(super) lp_reserved2: *mut u8,
    pub(super) h_std_input: *mut c_void,
    pub(super) h_std_output: *mut c_void,
    pub(super) h_std_error: *mut c_void,
}

#[repr(C)]
pub(super) struct ProcessInformation {
    pub(super) h_process: *mut c_void,
    pub(super) h_thread: *mut c_void,
    pub(super) dw_process_id: u32,
    pub(super) dw_thread_id: u32,
}

#[repr(C)]
#[derive(Copy, Clone, Default)]
pub(super) struct Luid {
    pub(super) low_part: u32,
    pub(super) high_part: i32,
}

#[repr(C)]
#[derive(Copy, Clone, Default)]
pub(super) struct LuidAndAttributes {
    pub(super) luid: Luid,
    pub(super) attributes: u32,
}

#[repr(C)]
#[derive(Copy, Clone, Default)]
pub(super) struct TokenPrivileges {
    pub(super) privilege_count: u32,
    pub(super) privileges: [LuidAndAttributes; 1],
}

#[repr(C)]
pub(super) struct StartupInfoExW {
    pub(super) startup_info: StartupInfoW,
    pub(super) lp_attribute_list: *mut c_void,
}

#[repr(C)]
pub(super) struct ByHandleFileInformation {
    pub(super) dw_file_attributes: u32,
    pub(super) _ft_creation: [u32; 2],
    pub(super) _ft_last_access: [u32; 2],
    pub(super) _ft_last_write: [u32; 2],
    pub(super) dw_volume_serial_number: u32,
    pub(super) n_file_size_high: u32,
    pub(super) n_file_size_low: u32,
    pub(super) n_number_of_links: u32,
    pub(super) n_file_index_high: u32,
    pub(super) n_file_index_low: u32,
}

#[repr(C)]
pub(super) struct TokenDefaultDaclInfo {
    pub(super) default_dacl: *mut c_void,
}

#[repr(C)]
pub(super) struct TokenMandatoryLabel {
    pub(super) label: SidAndAttributes,
}

#[repr(C)]
pub(super) struct SecurityCapabilities {
    pub(super) app_container_sid: *mut c_void,
    pub(super) capabilities: *mut SidAndAttributes,
    pub(super) capability_count: u32,
    pub(super) reserved: u32,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct TokenElevation {
    pub(super) token_is_elevated: u32,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct ServiceStatusProcess {
    pub(super) dw_service_type: u32,
    pub(super) dw_current_state: u32,
    pub(super) dw_controls_accepted: u32,
    pub(super) dw_win32_exit_code: u32,
    pub(super) dw_service_specific_exit_code: u32,
    pub(super) dw_check_point: u32,
    pub(super) dw_wait_hint: u32,
    pub(super) dw_process_id: u32,
    pub(super) dw_service_flags: u32,
}

#[repr(C)]
pub(super) struct OsVersionInfoW {
    pub(super) dw_os_version_info_size: u32,
    pub(super) dw_major_version: u32,
    pub(super) dw_minor_version: u32,
    pub(super) dw_build_number: u32,
    pub(super) dw_platform_id: u32,
    pub(super) sz_csd_version: [u16; 128],
}

#[link(name = "kernel32")]
extern "system" {
    pub(super) fn GetCurrentProcess() -> *mut c_void;
    pub(super) fn GetLastError() -> u32;
    pub(super) fn CloseHandle(h_object: *mut c_void) -> i32;
    pub(super) fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    pub(super) fn LoadLibraryW(lp_lib_file_name: *const u16) -> *mut c_void;
    pub(super) fn FreeLibrary(h_lib_module: *mut c_void) -> i32;
    pub(super) fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    pub(super) fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const c_char)
        -> *mut c_void;
    pub(super) fn CreatePipe(
        h_read_pipe: *mut *mut c_void,
        h_write_pipe: *mut *mut c_void,
        lp_pipe_attributes: *const SecurityAttributes,
        n_size: u32,
    ) -> i32;
    pub(super) fn SetHandleInformation(h_object: *mut c_void, dw_mask: u32, dw_flags: u32) -> i32;
    pub(super) fn CreateFileW(
        lp_file_name: *const u16,
        dw_desired_access: u32,
        dw_share_mode: u32,
        lp_security_attributes: *const SecurityAttributes,
        dw_creation_disposition: u32,
        dw_flags_and_attributes: u32,
        h_template_file: *mut c_void,
    ) -> *mut c_void;
    pub(super) fn ReadFile(
        h_file: *mut c_void,
        lp_buffer: *mut u8,
        n_number_of_bytes_to_read: u32,
        lp_number_of_bytes_read: *mut u32,
        lp_overlapped: *mut c_void,
    ) -> i32;
    pub(super) fn MultiByteToWideChar(
        code_page: u32,
        dw_flags: u32,
        lp_multi_byte_str: *const u8,
        cb_multi_byte: i32,
        lp_wide_char_str: *mut u16,
        cch_wide_char: i32,
    ) -> i32;
    pub(super) fn IsDBCSLeadByteEx(code_page: u32, test_char: u8) -> i32;
    pub(super) fn CreateJobObjectW(
        lp_job_attributes: *const SecurityAttributes,
        lp_name: *const u16,
    ) -> *mut c_void;
    pub(super) fn SetInformationJobObject(
        h_job: *mut c_void,
        job_object_information_class: u32,
        lp_job_object_information: *const c_void,
        cb_job_object_information_length: u32,
    ) -> i32;
    pub(super) fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
    pub(super) fn TerminateJobObject(h_job: *mut c_void, u_exit_code: u32) -> i32;
    pub(super) fn TerminateProcess(h_process: *mut c_void, u_exit_code: u32) -> i32;
    pub(super) fn CreateProcessW(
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
    pub(super) fn ResumeThread(h_thread: *mut c_void) -> u32;
    pub(super) fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
    pub(super) fn CreateMutexW(
        lp_mutex_attributes: *const SecurityAttributes,
        b_initial_owner: i32,
        lp_name: *const u16,
    ) -> *mut c_void;
    pub(super) fn ReleaseMutex(h_mutex: *mut c_void) -> i32;
    pub(super) fn OpenProcess(
        dw_desired_access: u32,
        b_inherit_handle: i32,
        dw_process_id: u32,
    ) -> *mut c_void;
    pub(super) fn GetCurrentProcessId() -> u32;
    pub(super) fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
    pub(super) fn GetFileInformationByHandle(
        h_file: *mut c_void,
        lp_file_information: *mut ByHandleFileInformation,
    ) -> i32;
    pub(super) fn InitializeProcThreadAttributeList(
        lp_attribute_list: *mut c_void,
        dw_attribute_count: u32,
        dw_flags: u32,
        lp_size: *mut usize,
    ) -> i32;
    pub(super) fn UpdateProcThreadAttribute(
        lp_attribute_list: *mut c_void,
        dw_flags: u32,
        attribute: usize,
        lp_value: *const c_void,
        cb_size: usize,
        lp_previous_value: *mut c_void,
        lp_return_size: *mut usize,
    ) -> i32;
    pub(super) fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
}

#[link(name = "advapi32")]
extern "system" {
    pub(super) fn OpenProcessToken(
        process_handle: *mut c_void,
        desired_access: u32,
        token_handle: *mut *mut c_void,
    ) -> i32;
    pub(super) fn GetTokenInformation(
        token_handle: *mut c_void,
        token_information_class: u32,
        token_information: *mut c_void,
        token_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
    pub(super) fn AllocateAndInitializeSid(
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
    pub(super) fn FreeSid(p_sid: *mut c_void) -> *mut c_void;
    pub(super) fn EqualSid(p_sid1: *mut c_void, p_sid2: *mut c_void) -> i32;
    pub(super) fn IsValidSid(p_sid: *mut c_void) -> i32;
    pub(super) fn GetLengthSid(p_sid: *mut c_void) -> u32;
    pub(super) fn CopySid(
        n_destination_sid_length: u32,
        p_destination_sid: *mut c_void,
        p_source_sid: *mut c_void,
    ) -> i32;
    pub(super) fn CreateWellKnownSid(
        well_known_sid_type: i32,
        domain_sid: *mut c_void,
        p_sid: *mut c_void,
        cb_sid: *mut u32,
    ) -> i32;
    pub(super) fn CreateRestrictedToken(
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
    pub(super) fn CreateProcessAsUserW(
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
    pub(super) fn GetNamedSecurityInfoW(
        p_object_name: *const u16,
        object_type: u32,
        security_info: u32,
        ppsid_owner: *mut *mut c_void,
        ppsid_group: *mut *mut c_void,
        pp_dacl: *mut *mut c_void,
        pp_sacl: *mut *mut c_void,
        pp_security_descriptor: *mut *mut c_void,
    ) -> u32;
    pub(super) fn GetSecurityInfo(
        handle: *mut c_void,
        object_type: u32,
        security_info: u32,
        ppsid_owner: *mut *mut c_void,
        ppsid_group: *mut *mut c_void,
        pp_dacl: *mut *mut c_void,
        pp_sacl: *mut *mut c_void,
        pp_security_descriptor: *mut *mut c_void,
    ) -> u32;
    pub(super) fn SetSecurityInfo(
        handle: *mut c_void,
        object_type: u32,
        security_info: u32,
        psid_owner: *mut c_void,
        psid_group: *mut c_void,
        p_dacl: *mut c_void,
        p_sacl: *mut c_void,
    ) -> u32;
    pub(super) fn SetEntriesInAclW(
        c_count_of_explicit_entries: u32,
        p_list_of_explicit_entries: *const ExplicitAccessW,
        old_acl: *mut c_void,
        new_acl: *mut *mut c_void,
    ) -> u32;
    pub(super) fn GetAclInformation(
        p_acl: *mut c_void,
        p_acl_information: *mut c_void,
        n_acl_information_length: u32,
        dw_acl_information_class: u32,
    ) -> i32;
    pub(super) fn GetAce(p_acl: *mut c_void, dw_ace_index: u32, p_ace: *mut *mut c_void) -> i32;
    pub(super) fn DeleteAce(p_acl: *mut c_void, dw_ace_index: u32) -> i32;
    pub(super) fn LookupAccountNameW(
        lp_system_name: *const u16,
        lp_account_name: *const u16,
        sid: *mut c_void,
        cb_sid: *mut u32,
        referenced_domain_name: *mut u16,
        cch_referenced_domain_name: *mut u32,
        pe_use: *mut u32,
    ) -> i32;
    pub(super) fn SetTokenInformation(
        token_handle: *mut c_void,
        token_information_class: u32,
        token_information: *const c_void,
        token_information_length: u32,
    ) -> i32;
    pub(super) fn LookupPrivilegeValueW(
        lp_system_name: *const u16,
        lp_name: *const u16,
        lp_luid: *mut Luid,
    ) -> i32;
    pub(super) fn AdjustTokenPrivileges(
        token_handle: *mut c_void,
        disable_all_privileges: i32,
        new_state: *const TokenPrivileges,
        buffer_length: u32,
        previous_state: *mut c_void,
        return_length: *mut u32,
    ) -> i32;
    pub(super) fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_security_descriptor: *const u16,
        string_sd_revision: u32,
        security_descriptor: *mut *mut c_void,
        security_descriptor_size: *mut u32,
    ) -> i32;
    pub(super) fn GetSecurityDescriptorSacl(
        p_security_descriptor: *mut c_void,
        lpb_sacl_present: *mut i32,
        p_sacl: *mut *mut c_void,
        lpb_sacl_defaulted: *mut i32,
    ) -> i32;
    pub(super) fn InitializeSecurityDescriptor(
        p_security_descriptor: *mut c_void,
        dw_revision: u32,
    ) -> i32;
    pub(super) fn SetSecurityDescriptorDacl(
        p_security_descriptor: *mut c_void,
        b_dacl_present: i32,
        p_dacl: *mut c_void,
        b_dacl_defaulted: i32,
    ) -> i32;
    pub(super) fn SetSecurityDescriptorSacl(
        p_security_descriptor: *mut c_void,
        b_sacl_present: i32,
        p_sacl: *mut c_void,
        b_sacl_defaulted: i32,
    ) -> i32;
    pub(super) fn SetKernelObjectSecurity(
        handle: *mut c_void,
        security_information: u32,
        security_descriptor: *mut c_void,
    ) -> i32;
    pub(super) fn OpenSCManagerW(
        lp_machine_name: *const u16,
        lp_database_name: *const u16,
        dw_desired_access: u32,
    ) -> *mut c_void;
    pub(super) fn OpenServiceW(
        h_sc_manager: *mut c_void,
        lp_service_name: *const u16,
        dw_desired_access: u32,
    ) -> *mut c_void;
    pub(super) fn QueryServiceStatusEx(
        h_service: *mut c_void,
        info_level: u32,
        lp_buffer: *mut u8,
        cb_buf_size: u32,
        pcb_bytes_needed: *mut u32,
    ) -> i32;
    pub(super) fn CloseServiceHandle(h_sc_object: *mut c_void) -> i32;
}

#[link(name = "user32")]
extern "system" {
    pub(super) fn CreateDesktopW(
        lpsz_desktop: *const u16,
        lpsz_device: *const u16,
        p_devmode: *mut c_void,
        dw_flags: u32,
        dw_desired_access: u32,
        lpsa: *const SecurityAttributes,
    ) -> *mut c_void;
    pub(super) fn CloseDesktop(h_desktop: *mut c_void) -> i32;
}

#[link(name = "userenv")]
extern "system" {
    pub(super) fn CreateAppContainerProfile(
        psz_app_container_name: *const u16,
        psz_display_name: *const u16,
        psz_description: *const u16,
        p_capabilities: *const SidAndAttributes,
        dw_capability_count: u32,
        pp_sid_app_container_sid: *mut *mut c_void,
    ) -> i32;
    pub(super) fn DeriveAppContainerSidFromAppContainerName(
        psz_app_container_name: *const u16,
        pp_sid_app_container_sid: *mut *mut c_void,
    ) -> i32;
    pub(super) fn DeleteAppContainerProfile(psz_app_container_name: *const u16) -> i32;
}
