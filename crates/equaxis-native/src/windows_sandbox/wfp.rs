use super::ffi::{
    CloseServiceHandle, FreeLibrary, GetCurrentProcess, GetModuleHandleW, GetProcAddress,
    GetTokenInformation, LoadLibraryW, OpenProcessToken, OpenSCManagerW, OpenServiceW,
    OsVersionInfoW, QueryServiceStatusEx, ServiceStatusProcess, TokenElevation,
    FWPM_CONDITION_ALE_PACKAGE_ID_GUID, RPC_C_AUTHN_WINNT, SC_MANAGER_CONNECT,
    SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_RUNNING, TOKEN_ELEVATION_CLASS,
    TOKEN_QUERY,
};
use super::handles::{to_wide_z, OwnedHandle};
use super::token::probe_app_container_support;
use super::types::WfpAppContainerEval;
use std::ffi::c_void;
use std::ptr;

struct OwnedScHandle(*mut c_void);

impl Drop for OwnedScHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseServiceHandle(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

struct OwnedModule(*mut c_void);

impl Drop for OwnedModule {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                FreeLibrary(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

fn is_process_token_elevated() -> bool {
    let mut proc_token_raw: *mut c_void = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut proc_token_raw) } == 0
        || proc_token_raw.is_null()
    {
        return false;
    }
    let proc_token = OwnedHandle(proc_token_raw);
    let mut elevation = TokenElevation::default();
    let mut needed: u32 = 0;
    let ok = unsafe {
        GetTokenInformation(
            proc_token.raw(),
            TOKEN_ELEVATION_CLASS,
            &mut elevation as *mut _ as *mut c_void,
            std::mem::size_of::<TokenElevation>() as u32,
            &mut needed,
        )
    };
    ok != 0 && elevation.token_is_elevated != 0
}

fn is_bfe_service_running() -> bool {
    let scm_raw = unsafe { OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT) };
    if scm_raw.is_null() {
        return false;
    }
    let scm = OwnedScHandle(scm_raw);
    let bfe_name = to_wide_z("BFE");
    let svc_raw = unsafe { OpenServiceW(scm.0, bfe_name.as_ptr(), SERVICE_QUERY_STATUS) };
    if svc_raw.is_null() {
        return false;
    }
    let svc = OwnedScHandle(svc_raw);
    let mut status = ServiceStatusProcess::default();
    let mut needed: u32 = 0;
    let ok = unsafe {
        QueryServiceStatusEx(
            svc.0,
            SC_STATUS_PROCESS_INFO,
            &mut status as *mut _ as *mut u8,
            std::mem::size_of::<ServiceStatusProcess>() as u32,
            &mut needed,
        )
    };
    ok != 0 && status.dw_current_state == SERVICE_RUNNING
}

fn is_windows_8_or_newer() -> bool {
    let ntdll_wide = to_wide_z("ntdll.dll");
    let ntdll = unsafe { GetModuleHandleW(ntdll_wide.as_ptr()) };
    if ntdll.is_null() {
        return false;
    }
    let proc = unsafe { GetProcAddress(ntdll, c"RtlGetVersion".as_ptr()) };
    if proc.is_null() {
        return false;
    }
    let rtl_get_version: unsafe extern "system" fn(*mut OsVersionInfoW) -> i32 =
        unsafe { std::mem::transmute(proc) };
    let mut info = OsVersionInfoW {
        dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
        dw_major_version: 0,
        dw_minor_version: 0,
        dw_build_number: 0,
        dw_platform_id: 0,
        sz_csd_version: [0; 128],
    };
    let status = unsafe { rtl_get_version(&mut info) };
    status == 0
        && (info.dw_major_version > 6 || (info.dw_major_version == 6 && info.dw_minor_version >= 2))
}

fn probe_wfp_api_and_engine() -> (bool, Option<u32>) {
    let dll_wide = to_wide_z("fwpuclnt.dll");
    let module_raw = unsafe { LoadLibraryW(dll_wide.as_ptr()) };
    if module_raw.is_null() {
        return (false, None);
    }
    let module = OwnedModule(module_raw);
    let open_ptr = unsafe { GetProcAddress(module.0, c"FwpmEngineOpen0".as_ptr()) };
    let close_ptr = unsafe { GetProcAddress(module.0, c"FwpmEngineClose0".as_ptr()) };
    let filter_add_ptr = unsafe { GetProcAddress(module.0, c"FwpmFilterAdd0".as_ptr()) };
    if open_ptr.is_null() || close_ptr.is_null() || filter_add_ptr.is_null() {
        return (false, None);
    }
    type FwpmEngineOpenFn = unsafe extern "system" fn(
        *const u16,
        u32,
        *const c_void,
        *const c_void,
        *mut *mut c_void,
    ) -> u32;
    type FwpmEngineCloseFn = unsafe extern "system" fn(*mut c_void) -> u32;
    let open_fn: FwpmEngineOpenFn = unsafe { std::mem::transmute(open_ptr) };
    let close_fn: FwpmEngineCloseFn = unsafe { std::mem::transmute(close_ptr) };
    let mut engine_handle: *mut c_void = ptr::null_mut();
    let status = unsafe {
        open_fn(
            ptr::null(),
            RPC_C_AUTHN_WINNT,
            ptr::null(),
            ptr::null(),
            &mut engine_handle,
        )
    };
    if status == 0 && !engine_handle.is_null() {
        unsafe {
            let _ = close_fn(engine_handle);
        }
    }
    (true, Some(status))
}

pub(super) fn evaluate_wfp_app_container_with_ac(
    app_container_supported: bool,
) -> WfpAppContainerEval {
    let token_elevated = is_process_token_elevated();
    let bfe_service_running = is_bfe_service_running();
    let (wfp_api_available, wfp_open_status) = probe_wfp_api_and_engine();
    let ale_package_id_supported = app_container_supported
        && bfe_service_running
        && wfp_api_available
        && is_windows_8_or_newer();
    let prerequisites_met = app_container_supported
        && bfe_service_running
        && wfp_api_available
        && ale_package_id_supported;
    let requires_elevation = !token_elevated;
    // 当前版本仅执行只读 WFP 先决条件探测，不写入动态 WFP 过滤规则，因此 allowlist/loopback 绝不虚标内核强制
    let wfp_rules_active = false;
    let supported = false;
    let mode = "proxy-env";
    let open_desc = wfp_open_status
        .map(|code| format!("0x{:08x}", code))
        .unwrap_or_else(|| "unavailable".to_string());

    let reason = if !app_container_supported {
        "Windows AppContainer profile creation unavailable; using soft proxy-env".to_string()
    } else if !bfe_service_running {
        "Base Filtering Engine (BFE) service is not running; WFP AppContainer SID filtering unavailable (using soft proxy-env)".to_string()
    } else if !wfp_api_available {
        "Windows Filtering Platform (fwpuclnt.dll) APIs unavailable; using soft proxy-env"
            .to_string()
    } else if !ale_package_id_supported {
        "WFP FWPM_CONDITION_ALE_PACKAGE_ID prerequisite unsupported on this OS build; using soft proxy-env".to_string()
    } else if !token_elevated {
        format!(
            "Process lacks Administrator elevation (TokenElevation=0, wfpOpen={}); WFP FWPM_CONDITION_ALE_PACKAGE_ID rules inactive, using soft proxy-env",
            open_desc
        )
    } else {
        format!(
            "WFP prerequisites verified (TokenElevation=1, BFE running, FWPM_CONDITION_ALE_PACKAGE_ID ready, wfpOpen={}), read-only probe with no active WFP rules; using soft proxy-env",
            open_desc
        )
    };

    WfpAppContainerEval {
        supported,
        prerequisites_met,
        requires_elevation,
        token_elevated,
        bfe_service_running,
        wfp_api_available,
        ale_package_id_supported,
        app_container_supported,
        wfp_rules_active,
        condition_guid: FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
        mode,
        reason,
    }
}

/// 只读探测当前 Windows 宿主环境对基于 AppContainer SID 的 WFP（FWPM_CONDITION_ALE_PACKAGE_ID）过滤能力。
#[cfg_attr(not(test), allow(dead_code))]
pub fn evaluate_wfp_app_container_support() -> WfpAppContainerEval {
    evaluate_wfp_app_container_with_ac(probe_app_container_support())
}
