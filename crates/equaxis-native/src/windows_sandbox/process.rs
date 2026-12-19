use super::acl::AclCleanupGuard;
use super::ffi::{
    AssignProcessToJobObject, CreateProcessAsUserW, CreateProcessW, CreateRestrictedToken,
    GetCurrentProcess, GetExitCodeProcess, GetLastError, OpenProcessToken, ProcessInformation,
    ResumeThread, SecurityCapabilities, SidAndAttributes, StartupInfoExW, StartupInfoW,
    TerminateJobObject, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, DISABLE_MAX_PRIVILEGE, EXTENDED_STARTUPINFO_PRESENT, LUA_TOKEN,
    STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES,
    TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY, WAIT_TIMEOUT,
    WRITE_RESTRICTED,
};
use super::handles::{to_wide_z, AlignedSid, OwnedHandle};
use super::job_object::create_configured_job;
use super::policy::{apply_appcontainer_readonly_runtime_acls, apply_writable_and_protected_acls};
use super::stdio::{
    build_command_line, build_env_block, create_stdio_pipes, read_pipe_to_sink, ProcThreadAttrList,
    StdioPipes,
};
use super::token::{
    allocate_capability_sid, configure_restricted_token, create_world_sid_bytes,
    query_logon_sid_bytes, query_user_sid_bytes, AppContainerProfile, PrivateDesktop,
};
use super::types::{SandboxEventSink, SandboxExecParams, SandboxExecResult};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

const MAX_CANCELLED_RUN_HISTORY: usize = 1024;

#[derive(Default)]
pub(super) struct RunRegistry {
    pub(super) active_jobs: HashMap<String, (isize, Arc<AtomicBool>)>,
    pub(super) in_flight_runs: HashSet<String>,
    cancelled_runs: HashSet<String>,
    cancelled_order: VecDeque<String>,
}

impl RunRegistry {
    pub(super) fn mark_cancelled(&mut self, run_id: &str) {
        if self.cancelled_runs.insert(run_id.to_string()) {
            self.cancelled_order.push_back(run_id.to_string());
            while self.cancelled_order.len() > MAX_CANCELLED_RUN_HISTORY {
                if let Some(evicted) = self.cancelled_order.pop_front() {
                    self.cancelled_runs.remove(&evicted);
                }
            }
        }
    }

    pub(super) fn take_cancelled(&mut self, run_id: &str) -> bool {
        self.cancelled_runs.remove(run_id)
    }
}

pub(super) fn take_if_cancelled(registry: &Mutex<RunRegistry>, run_id: &str) -> bool {
    registry
        .lock()
        .map(|mut reg| reg.take_cancelled(run_id))
        .unwrap_or(false)
}

pub(super) fn aborted_exec_result(
    run_id: String,
    start: Instant,
    engine: &'static str,
    network_enforced_by_kernel: bool,
    network_isolation_mode: &'static str,
    acl_cleaned: bool,
) -> SandboxExecResult {
    SandboxExecResult {
        run_id,
        exit_code: 137,
        stdout: String::new(),
        stderr: String::new(),
        timed_out: false,
        aborted: true,
        duration_ms: start.elapsed().as_millis() as u64,
        engine,
        kernel_isolated: true,
        network_enforced_by_kernel,
        network_isolation_mode,
        acl_cleaned,
        fallback_reason: None,
    }
}

struct ActiveJobGuard<'a> {
    registry: &'a Mutex<RunRegistry>,
    run_id: String,
    active: bool,
}

impl<'a> ActiveJobGuard<'a> {
    fn new(registry: &'a Mutex<RunRegistry>, run_id: String) -> Self {
        Self {
            registry,
            run_id,
            active: true,
        }
    }

    fn release(&mut self) {
        if self.active {
            self.active = false;
            if let Ok(mut reg) = self.registry.lock() {
                reg.active_jobs.remove(&self.run_id);
            }
        }
    }
}

impl Drop for ActiveJobGuard<'_> {
    fn drop(&mut self) {
        self.release();
    }
}

struct SpawnedProcessArgs<'a> {
    run_id: String,
    start: Instant,
    timeout_ms: Option<u64>,
    job: OwnedHandle,
    child_proc: OwnedHandle,
    child_thread: OwnedHandle,
    pipes: StdioPipes,
    private_desktop: Option<PrivateDesktop>,
    acl_guard: &'a mut AclCleanupGuard,
    engine: &'static str,
    network_enforced_by_kernel: bool,
    network_isolation_mode: &'static str,
}

fn run_spawned_process(
    sink: &SandboxEventSink,
    registry: &Mutex<RunRegistry>,
    args: SpawnedProcessArgs<'_>,
) -> Result<SandboxExecResult, String> {
    let SpawnedProcessArgs {
        run_id,
        start,
        timeout_ms,
        job,
        child_proc,
        child_thread,
        pipes,
        private_desktop,
        acl_guard,
        engine,
        network_enforced_by_kernel,
        network_isolation_mode,
    } = args;

    // 父端立刻关闭子端管道写句柄，防止 EOF 挂死
    drop(pipes.stdout_write);
    drop(pipes.stderr_write);
    drop(pipes.nul_handle);

    if unsafe { AssignProcessToJobObject(job.raw(), child_proc.raw()) } == 0 {
        let err = unsafe { GetLastError() };
        unsafe {
            TerminateProcess(child_proc.raw(), 1);
            TerminateJobObject(job.raw(), 1);
        }
        return Err(format!("AssignProcessToJobObject failed (win32={})", err));
    }

    let aborted_flag = Arc::new(AtomicBool::new(false));
    let mut active_job_guard = None;
    let pre_cancelled = if let Ok(mut reg) = registry.lock() {
        if reg.take_cancelled(&run_id) {
            true
        } else {
            reg.active_jobs.insert(
                run_id.clone(),
                (job.raw() as isize, Arc::clone(&aborted_flag)),
            );
            active_job_guard = Some(ActiveJobGuard::new(registry, run_id.clone()));
            false
        }
    } else {
        false
    };

    if pre_cancelled {
        unsafe {
            TerminateProcess(child_proc.raw(), 137);
            TerminateJobObject(job.raw(), 137);
        }
        drop(active_job_guard);
        drop(pipes.stdout_read);
        drop(pipes.stderr_read);
        drop(child_thread);
        drop(child_proc);
        drop(job);
        drop(private_desktop);
        let acl_cleaned = acl_guard.cleanup_now();
        return Ok(aborted_exec_result(
            run_id,
            start,
            engine,
            network_enforced_by_kernel,
            network_isolation_mode,
            acl_cleaned,
        ));
    }

    unsafe {
        ResumeThread(child_thread.raw());
    }

    let sink_out = Arc::clone(sink);
    let sink_err = Arc::clone(sink);
    let run_id_out = run_id.clone();
    let run_id_err = run_id.clone();
    let stdout_read = pipes.stdout_read;
    let stderr_read = pipes.stderr_read;
    let out_handle =
        std::thread::spawn(move || read_pipe_to_sink(stdout_read, run_id_out, "stdout", sink_out));
    let err_handle =
        std::thread::spawn(move || read_pipe_to_sink(stderr_read, run_id_err, "stderr", sink_err));

    let timeout_val = timeout_ms.unwrap_or(60_000).clamp(50, u32::MAX as u64 - 1) as u32;
    let wait_res = unsafe { WaitForSingleObject(child_proc.raw(), timeout_val) };
    let timed_out = wait_res == WAIT_TIMEOUT && !aborted_flag.load(Ordering::SeqCst);
    if timed_out {
        unsafe {
            TerminateJobObject(job.raw(), 124);
            WaitForSingleObject(child_proc.raw(), 3000);
        }
    }

    // 必须先从 active_jobs 移除并释放锁，再 drop(job) 关闭 Job Object 句柄，彻底消除 kill 并发 UAF
    if let Some(mut guard) = active_job_guard.take() {
        guard.release();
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
    let mut stderr = err_handle.join().unwrap_or_default();
    let acl_cleaned = acl_guard.cleanup_now();
    if exit_code_u32 != 0 && !aborted && !timed_out {
        if let Some(warning) = acl_guard.write_root_warning.take() {
            let lower = stderr.to_ascii_lowercase();
            if [
                "denied",
                "拒绝",
                "permissiondenied",
                "unauthorizedaccess",
                "eacces",
                "eperm",
            ]
            .iter()
            .any(|marker| lower.contains(marker))
            {
                stderr.push('\n');
                stderr.push_str(&warning);
            }
        }
    }

    Ok(SandboxExecResult {
        run_id,
        exit_code: if timed_out { 124 } else { exit_code_u32 as i32 },
        stdout,
        stderr,
        timed_out,
        aborted,
        duration_ms: start.elapsed().as_millis() as u64,
        engine,
        kernel_isolated: true,
        network_enforced_by_kernel,
        network_isolation_mode,
        acl_cleaned,
        fallback_reason: None,
    })
}

pub(super) fn exec_app_container(
    sink: &SandboxEventSink,
    registry: &Mutex<RunRegistry>,
    params: &SandboxExecParams,
    cwd_path: &Path,
    run_id: &str,
    start: Instant,
) -> Result<SandboxExecResult, String> {
    if take_if_cancelled(registry, run_id) {
        return Ok(aborted_exec_result(
            run_id.to_string(),
            start,
            "windows-appcontainer",
            true,
            "kernel-none",
            true,
        ));
    }
    let ac_profile = AppContainerProfile::create_unique("equaxis.sbx")?;
    let ac_sid_aligned = AlignedSid::from_raw(ac_profile.sid_raw())?;
    let cleanup_enabled = params.cleanup_acl_on_exit.unwrap_or(true);
    let mut acl_guard = AclCleanupGuard::new(ac_sid_aligned, cleanup_enabled);

    let mut proc_token_raw: *mut c_void = ptr::null_mut();
    let open_ok =
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut proc_token_raw) };
    let logon_bytes = if open_ok != 0 && !proc_token_raw.is_null() {
        let proc_token = OwnedHandle(proc_token_raw);
        query_logon_sid_bytes(proc_token.raw())
    } else {
        None
    };

    let (protected_keys, mut visited_keys) =
        apply_writable_and_protected_acls(params, &mut acl_guard)?;
    apply_appcontainer_readonly_runtime_acls(
        params,
        cwd_path,
        &protected_keys,
        &mut visited_keys,
        &mut acl_guard,
    )?;

    let job = create_configured_job(params.max_processes, params.max_memory_mb)?;
    let pipes = create_stdio_pipes()?;

    let mut logon_mut = logon_bytes;
    let mut private_desktop = PrivateDesktop::create(
        acl_guard.cap_sid(),
        logon_mut.as_mut().map(|v| v.as_mut_ptr() as *mut c_void),
    );
    let desktop_ptr = private_desktop
        .as_mut()
        .map(|d| d.startup_ptr())
        .unwrap_or(ptr::null_mut());

    let mut inherit_handles: Vec<*mut c_void> = Vec::new();
    if pipes.nul_handle.is_valid() {
        inherit_handles.push(pipes.nul_handle.raw());
    }
    inherit_handles.push(pipes.stdout_write.raw());
    inherit_handles.push(pipes.stderr_write.raw());

    // 零网络能力 AppContainer：CapabilityCount = 0, Capabilities = null（无 internetClient / privateNetworkClientServer）
    let sec_caps = SecurityCapabilities {
        app_container_sid: ac_profile.sid_raw(),
        capabilities: ptr::null_mut(),
        capability_count: 0,
        reserved: 0,
    };
    let mut attr_list = ProcThreadAttrList::new(&inherit_handles, Some(&sec_caps));
    if !attr_list.initialized {
        return Err("InitializeProcThreadAttributeList/SECURITY_CAPABILITIES failed".to_string());
    }

    let mut si_ex = StartupInfoExW {
        startup_info: StartupInfoW {
            cb: std::mem::size_of::<StartupInfoExW>() as u32,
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
            h_std_input: if pipes.nul_handle.is_valid() {
                pipes.nul_handle.raw()
            } else {
                ptr::null_mut()
            },
            h_std_output: pipes.stdout_write.raw(),
            h_std_error: pipes.stderr_write.raw(),
        },
        lp_attribute_list: attr_list.as_ptr(),
    };

    let mut pi = ProcessInformation {
        h_process: ptr::null_mut(),
        h_thread: ptr::null_mut(),
        dw_process_id: 0,
        dw_thread_id: 0,
    };

    let mut ac_env = params.env.clone();
    // Windows AppContainer CreateProcessW 需要关键系统路径变量（尤其是 LOCALAPPDATA / SystemDrive / USERPROFILE），否则内核返回 ERROR_ENVVAR_NOT_FOUND (203)
    for key in [
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "COMSPEC",
        "LOCALAPPDATA",
        "USERPROFILE",
        "APPDATA",
    ] {
        let has_key = ac_env.keys().any(|k| k.eq_ignore_ascii_case(key));
        if !has_key {
            if let Ok(val) = std::env::var(key) {
                ac_env.insert(key.to_string(), val);
            }
        }
    }
    if let Some(ref tmp_dir) = params.isolated_temp_dir {
        for tmp_key in ["TEMP", "TMP", "TMPDIR"] {
            if !ac_env.keys().any(|k| k.eq_ignore_ascii_case(tmp_key)) {
                ac_env.insert(tmp_key.to_string(), tmp_dir.clone());
            }
        }
    }
    let mut cmdline = build_command_line(&params.command, &params.args);
    let env_block = build_env_block(&ac_env);
    let cwd_wide = to_wide_z(&params.cwd);

    if take_if_cancelled(registry, run_id) {
        drop(attr_list);
        drop(pipes);
        drop(job);
        drop(private_desktop);
        let acl_cleaned = acl_guard.cleanup_now();
        return Ok(aborted_exec_result(
            run_id.to_string(),
            start,
            "windows-appcontainer",
            true,
            "kernel-none",
            acl_cleaned,
        ));
    }

    let creation_flags = CREATE_SUSPENDED
        | CREATE_NO_WINDOW
        | CREATE_UNICODE_ENVIRONMENT
        | EXTENDED_STARTUPINFO_PRESENT;

    let spawn_ok = unsafe {
        CreateProcessW(
            ptr::null(),
            cmdline.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            1,
            creation_flags,
            env_block.as_ptr() as *const c_void,
            cwd_wide.as_ptr(),
            &mut si_ex.startup_info as *mut StartupInfoW,
            &mut pi,
        )
    };
    drop(attr_list);
    if spawn_ok == 0 {
        return Err(format!(
            "CreateProcessW(AppContainer, {}) failed (win32={})",
            params.command,
            unsafe { GetLastError() }
        ));
    }

    let res = run_spawned_process(
        sink,
        registry,
        SpawnedProcessArgs {
            run_id: run_id.to_string(),
            start,
            timeout_ms: params.timeout_ms,
            job,
            child_proc: OwnedHandle(pi.h_process),
            child_thread: OwnedHandle(pi.h_thread),
            pipes,
            private_desktop,
            acl_guard: &mut acl_guard,
            engine: "windows-appcontainer",
            network_enforced_by_kernel: true,
            network_isolation_mode: "kernel-none",
        },
    );
    drop(acl_guard);
    drop(ac_profile);
    res
}

pub(super) fn exec_restricted_token(
    sink: &SandboxEventSink,
    registry: &Mutex<RunRegistry>,
    params: &SandboxExecParams,
    run_id: String,
    start: Instant,
) -> Result<SandboxExecResult, String> {
    if take_if_cancelled(registry, &run_id) {
        return Ok(aborted_exec_result(
            run_id,
            start,
            "windows-restricted-token",
            false,
            "unrestricted",
            true,
        ));
    }

    // 1. 生成单次运行 Capability SID 并构造 Restricted Token
    let cap_sid = allocate_capability_sid()?;
    let cap_sid_aligned = AlignedSid::from_raw(cap_sid.raw())?;
    let cleanup_enabled = params.cleanup_acl_on_exit.unwrap_or(true);
    let mut acl_guard = AclCleanupGuard::new(cap_sid_aligned, cleanup_enabled);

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
        return Err(format!("OpenProcessToken failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    let proc_token = OwnedHandle(proc_token_raw);

    let mut user_bytes = query_user_sid_bytes(proc_token.raw())?;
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
        // 包含当前 TokenUser SID：Windows NPFS 默认命名管道 DACL（CreateNamedPipeW 传空 SD）仅授予
        // SYSTEM/Administrators/TokenUser 写权限（Everyone 仅只读 FR），缺 TokenUser 会导致 Node/libuv
        // spawn 打开 \\?\pipe\uv\... 报 ERROR_ACCESS_DENIED (EPERM -4048)；越界写仍受 Low IL 与 DENY(cap_sid) 隔离。
        SidAndAttributes {
            sid: user_bytes.as_mut_ptr() as *mut c_void,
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
        return Err(format!("CreateRestrictedToken failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    let restricted_token = OwnedHandle(restricted_token_raw);
    let mut default_dacl_sids = Vec::with_capacity(2);
    if let Some(ref mut logon_sid) = logon_bytes {
        default_dacl_sids.push(logon_sid.as_mut_ptr() as *mut c_void);
    }
    default_dacl_sids.push(user_bytes.as_mut_ptr() as *mut c_void);
    configure_restricted_token(restricted_token.raw(), &default_dacl_sids)?;

    // 2-3. 授权可写目录并叠加 protected_paths DENY ACE
    let _ = apply_writable_and_protected_acls(params, &mut acl_guard)?;

    // 4-5. Job Object 与匿名管道
    let job = create_configured_job(params.max_processes, params.max_memory_mb)?;
    let pipes = create_stdio_pipes()?;

    let mut private_desktop = PrivateDesktop::create(
        acl_guard.cap_sid(),
        logon_bytes.as_mut().map(|v| v.as_mut_ptr() as *mut c_void),
    );
    let desktop_ptr = private_desktop
        .as_mut()
        .map(|d| d.startup_ptr())
        .unwrap_or(ptr::null_mut());

    let mut inherit_handles: Vec<*mut c_void> = Vec::new();
    if pipes.nul_handle.is_valid() {
        inherit_handles.push(pipes.nul_handle.raw());
    }
    inherit_handles.push(pipes.stdout_write.raw());
    inherit_handles.push(pipes.stderr_write.raw());

    let mut attr_list = ProcThreadAttrList::new(&inherit_handles, None);

    let mut si_ex = StartupInfoExW {
        startup_info: StartupInfoW {
            cb: if attr_list.initialized {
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
            h_std_input: if pipes.nul_handle.is_valid() {
                pipes.nul_handle.raw()
            } else {
                ptr::null_mut()
            },
            h_std_output: pipes.stdout_write.raw(),
            h_std_error: pipes.stderr_write.raw(),
        },
        lp_attribute_list: attr_list.as_ptr(),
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
        | if attr_list.initialized {
            EXTENDED_STARTUPINFO_PRESENT
        } else {
            0
        };
    let inherit_flag = if attr_list.initialized { 1 } else { 0 };

    let has_proxy_env = params.env.iter().any(|(k, v)| {
        !v.trim().is_empty()
            && (k.eq_ignore_ascii_case("HTTP_PROXY")
                || k.eq_ignore_ascii_case("HTTPS_PROXY")
                || k.eq_ignore_ascii_case("EQUAXIS_SANDBOX_PROXY"))
    });
    let rt_network_mode = if matches!(
        params.network_mode.as_deref(),
        Some("allowlist") | Some("loopback")
    ) && has_proxy_env
    {
        "proxy-env"
    } else {
        "unrestricted"
    };

    if take_if_cancelled(registry, &run_id) {
        drop(attr_list);
        drop(pipes);
        drop(job);
        drop(private_desktop);
        let acl_cleaned = acl_guard.cleanup_now();
        return Ok(aborted_exec_result(
            run_id,
            start,
            "windows-restricted-token",
            false,
            rt_network_mode,
            acl_cleaned,
        ));
    }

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
    drop(attr_list);
    if spawn_ok == 0 {
        return Err(format!(
            "CreateProcessAsUserW({}) failed (win32={})",
            params.command,
            unsafe { GetLastError() }
        ));
    }

    run_spawned_process(
        sink,
        registry,
        SpawnedProcessArgs {
            run_id,
            start,
            timeout_ms: params.timeout_ms,
            job,
            child_proc: OwnedHandle(pi.h_process),
            child_thread: OwnedHandle(pi.h_thread),
            pipes,
            private_desktop,
            acl_guard: &mut acl_guard,
            engine: "windows-restricted-token",
            network_enforced_by_kernel: false,
            network_isolation_mode: rt_network_mode,
        },
    )
}
