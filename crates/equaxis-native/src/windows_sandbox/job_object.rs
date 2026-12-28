use super::ffi::{
    CreateJobObjectW, GetLastError, JobobjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_JOB_MEMORY,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use super::handles::OwnedHandle;
use std::ffi::c_void;
use std::ptr;

pub(super) fn create_configured_job(
    max_processes: Option<u32>,
    max_memory_mb: Option<u64>,
) -> Result<OwnedHandle, String> {
    let job_raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if job_raw.is_null() {
        return Err(format!("CreateJobObjectW failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    let job = OwnedHandle(job_raw);
    let mut ext_limits = JobobjectExtendedLimitInformation::default();
    let mut flags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if let Some(max_procs) = max_processes {
        if max_procs > 0 {
            flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            ext_limits.basic_limit_information.active_process_limit = max_procs;
        }
    }
    if let Some(max_mem_mb) = max_memory_mb {
        if max_mem_mb > 0 {
            let bytes = usize::try_from(max_mem_mb)
                .ok()
                .and_then(|mb| mb.checked_mul(1024 * 1024))
                .ok_or_else(|| {
                    format!(
                        "Invalid maxMemoryMb ({}): exceeds addressable memory limit",
                        max_mem_mb
                    )
                })?;
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            ext_limits.job_memory_limit = bytes;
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
    Ok(job)
}

pub(super) fn terminate_job_raw(job_isize: isize, exit_code: u32) {
    unsafe {
        TerminateJobObject(job_isize as *mut c_void, exit_code);
    }
}
