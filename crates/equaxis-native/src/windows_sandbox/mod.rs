mod types;

pub use types::*;

#[cfg(windows)]
mod acl;
#[cfg(windows)]
mod ffi;
#[cfg(windows)]
mod handles;
#[cfg(windows)]
mod job_object;
#[cfg(windows)]
mod policy;
#[cfg(windows)]
mod process;
#[cfg(windows)]
mod stdio;
#[cfg(windows)]
mod token;
#[cfg(windows)]
mod wfp;
#[cfg(windows)]
pub(crate) mod write_conditions;

#[cfg(windows)]
mod imp {
    use super::job_object::terminate_job_raw;
    use super::process::{
        aborted_exec_result, exec_app_container, exec_restricted_token, take_if_cancelled,
        RunRegistry,
    };
    use super::token::{lookup_local_account, probe_app_container_support};
    use super::types::{
        SandboxEventSink, SandboxExecParams, SandboxExecResult, SandboxKillParams,
        SandboxKillResult, SandboxProbeParams, SandboxProbeResult,
    };
    use super::wfp::evaluate_wfp_app_container_with_ac;
    use std::fs;
    use std::path::Path;
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;
    use std::time::Instant;
    use uuid::Uuid;

    pub use super::wfp::evaluate_wfp_app_container_support;

    struct InFlightRunGuard<'a> {
        registry: &'a Mutex<RunRegistry>,
        run_id: String,
    }

    impl<'a> InFlightRunGuard<'a> {
        fn enter(registry: &'a Mutex<RunRegistry>, run_id: &str) -> (Self, bool) {
            let already_cancelled = if let Ok(mut reg) = registry.lock() {
                reg.in_flight_runs.insert(run_id.to_string());
                reg.take_cancelled(run_id)
            } else {
                false
            };
            (
                Self {
                    registry,
                    run_id: run_id.to_string(),
                },
                already_cancelled,
            )
        }
    }

    impl Drop for InFlightRunGuard<'_> {
        fn drop(&mut self) {
            if let Ok(mut reg) = self.registry.lock() {
                reg.in_flight_runs.remove(&self.run_id);
                reg.take_cancelled(&self.run_id);
            }
        }
    }

    pub struct SandboxManager {
        sink: SandboxEventSink,
        registry: Mutex<RunRegistry>,
    }

    impl SandboxManager {
        pub fn new(sink: SandboxEventSink) -> Self {
            Self {
                sink,
                registry: Mutex::new(RunRegistry::default()),
            }
        }

        pub fn probe(&self, params: SandboxProbeParams) -> SandboxProbeResult {
            let user = params
                .elevated_user
                .unwrap_or_else(|| "equaxis-sandbox".to_string());
            let elevated_ready = lookup_local_account(&user);
            let app_container = probe_app_container_support();
            let network_isolation = app_container;
            let wfp_app_container_eval = evaluate_wfp_app_container_with_ac(app_container);
            let detail = match (app_container, elevated_ready) {
                (true, true) => format!(
                    "Windows Restricted Token + AppContainer (network=none) + NTFS ACL + Job Object ready (elevated user '{}' configured)",
                    user
                ),
                (true, false) => {
                    "Windows Restricted Token + AppContainer (network=none) + NTFS ACL + Job Object ready".to_string()
                }
                (false, true) => format!(
                    "Windows Restricted Token + NTFS ACL + Job Object ready (AppContainer unavailable; elevated user '{}' configured)",
                    user
                ),
                (false, false) => {
                    "Windows Restricted Token + NTFS ACL + Job Object ready (AppContainer unavailable)".to_string()
                }
            };
            SandboxProbeResult {
                supported: true,
                platform: "win32",
                engine: "windows-restricted-token",
                kernel_isolated: true,
                restricted_token: true,
                acl_isolation: true,
                job_object: true,
                app_container,
                network_isolation,
                wfp_app_container_eval,
                elevated_user: user,
                elevated_user_ready: elevated_ready,
                detail,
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

            let (_in_flight_guard, pre_cancelled) =
                InFlightRunGuard::enter(&self.registry, &run_id);
            if pre_cancelled {
                return Ok(aborted_exec_result(
                    run_id,
                    start,
                    "windows-restricted-token",
                    false,
                    "unrestricted",
                    true,
                ));
            }

            if let Some(ref tmp_dir) = params.isolated_temp_dir {
                fs::create_dir_all(tmp_dir)
                    .map_err(|e| format!("Failed creating isolatedTempDir {}: {}", tmp_dir, e))?;
            }

            let want_app_container = params.network_mode.as_deref() == Some("none")
                && params.windows_mode.as_deref() != Some("restricted-token");
            let mut app_container_fallback_reason: Option<String> = None;
            if want_app_container {
                match exec_app_container(
                    &self.sink,
                    &self.registry,
                    &params,
                    cwd_path,
                    &run_id,
                    start,
                ) {
                    Ok(result) => return Ok(result),
                    Err(err) => {
                        eprintln!("[windows_sandbox] AppContainer fallback reason: {}", err);
                        if take_if_cancelled(&self.registry, &run_id) {
                            return Ok(aborted_exec_result(
                                run_id,
                                start,
                                "windows-appcontainer",
                                true,
                                "kernel-none",
                                true,
                            ));
                        }
                        app_container_fallback_reason = Some(err);
                    }
                }
                // AppContainer 因环境策略或可执行 ACL 不可用时，安全回退原有 Restricted Token 路径并诚实上报无内核断网与失败原因
            }

            let mut res =
                exec_restricted_token(&self.sink, &self.registry, &params, run_id, start)?;
            if app_container_fallback_reason.is_some() {
                res.fallback_reason = app_container_fallback_reason;
            }
            Ok(res)
        }

        pub fn kill(&self, params: SandboxKillParams) -> Result<SandboxKillResult, String> {
            let ok = {
                let mut reg = self.registry.lock().map_err(|e| e.to_string())?;
                if let Some((job_isize, flag)) = reg.active_jobs.get(&params.run_id) {
                    flag.store(true, Ordering::SeqCst);
                    // 在持有 registry 锁期间执行 TerminateJobObject，避免释放锁后 worker 线程 CloseHandle 引发 HANDLE 复用误杀
                    terminate_job_raw(*job_isize, 137);
                    true
                } else {
                    let in_flight = reg.in_flight_runs.contains(&params.run_id);
                    // 即便尚未进入 active_jobs（或在排队等待 worker），也先记入 cancelled_runs 封闭竞态窗口
                    reg.mark_cancelled(&params.run_id);
                    in_flight
                }
            };
            Ok(SandboxKillResult {
                ok,
                run_id: params.run_id,
            })
        }

        pub fn kill_all(&self) {
            if let Ok(mut reg) = self.registry.lock() {
                let in_flight: Vec<String> = reg.in_flight_runs.iter().cloned().collect();
                for id in in_flight {
                    reg.mark_cancelled(&id);
                }
                for (_, (job_isize, flag)) in reg.active_jobs.drain() {
                    flag.store(true, Ordering::SeqCst);
                    terminate_job_raw(job_isize, 137);
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::types::{
        SandboxEventSink, SandboxExecParams, SandboxExecResult, SandboxKillParams,
        SandboxKillResult, SandboxProbeParams, SandboxProbeResult, WfpAppContainerEval,
    };

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn evaluate_wfp_app_container_support() -> WfpAppContainerEval {
        WfpAppContainerEval {
            supported: false,
            prerequisites_met: false,
            requires_elevation: false,
            token_elevated: false,
            bfe_service_running: false,
            wfp_api_available: false,
            ale_package_id_supported: false,
            app_container_supported: false,
            wfp_rules_active: false,
            condition_guid: "71bc78fa-f17c-4997-a602-6abb261f351c",
            mode: "unrestricted",
            reason: "Windows WFP AppContainer SID filtering is only available on Windows"
                .to_string(),
        }
    }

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
                app_container: false,
                network_isolation: false,
                wfp_app_container_eval: evaluate_wfp_app_container_support(),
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

#[allow(unused_imports)]
pub use imp::{evaluate_wfp_app_container_support, SandboxManager};

#[cfg(test)]
mod tests;
