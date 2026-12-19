use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct SandboxDataPayload {
    pub run_id: String,
    pub stream: String,
    pub data_base64: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WfpAppContainerEval {
    pub supported: bool,
    pub prerequisites_met: bool,
    pub requires_elevation: bool,
    pub token_elevated: bool,
    pub bfe_service_running: bool,
    pub wfp_api_available: bool,
    pub ale_package_id_supported: bool,
    pub app_container_supported: bool,
    pub wfp_rules_active: bool,
    pub condition_guid: &'static str,
    pub mode: &'static str,
    pub reason: String,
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
    pub app_container: bool,
    pub network_isolation: bool,
    pub wfp_app_container_eval: WfpAppContainerEval,
    pub elevated_user: String,
    pub elevated_user_ready: bool,
    pub detail: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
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
    pub read_only_paths: Vec<String>,
    #[serde(default)]
    pub protected_paths: Vec<String>,
    #[serde(default)]
    pub isolated_temp_dir: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub network_mode: Option<String>,
    #[serde(default)]
    pub windows_mode: Option<String>,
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
    pub network_enforced_by_kernel: bool,
    pub network_isolation_mode: &'static str,
    pub acl_cleaned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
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

/// 当捕获字节达到上限并发生切片截断时，若尾部刚好切断多字节 UTF-8 序列（末尾 1~3 字节为不完整的多字节头或孤立续字节），
/// 回退至上一个完整 UTF-8 字符边界，避免原本合法的 UTF-8 输出因尾部残片退化为 OEM 乱码；未发生截断或非 UTF-8 OEM 字节原样保留。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn truncate_utf8_boundary(bytes: &[u8], max_bytes: usize) -> &[u8] {
    if bytes.len() < max_bytes {
        return bytes;
    }
    let capped = &bytes[..max_bytes];
    match std::str::from_utf8(capped) {
        Ok(_) => capped,
        Err(err) => {
            let valid = err.valid_up_to();
            let tail_len = capped.len() - valid;
            if tail_len <= 3
                && (err.error_len().is_none()
                    || (valid > 0
                        && capped[valid..]
                            .iter()
                            .all(|b| (b & 0b1100_0000) == 0b1000_0000)))
            {
                &capped[..valid]
            } else {
                capped
            }
        }
    }
}
