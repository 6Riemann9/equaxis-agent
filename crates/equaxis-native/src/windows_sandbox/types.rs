use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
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

fn deserialize_ordered_env<'de, D>(deserializer: D) -> Result<Vec<(String, String)>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct OrderedEnvVisitor;

    impl<'de> serde::de::Visitor<'de> for OrderedEnvVisitor {
        type Value = Vec<(String, String)>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a map of environment variable names to string values")
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: serde::de::MapAccess<'de>,
        {
            let mut entries = Vec::with_capacity(map.size_hint().unwrap_or(0));
            while let Some((key, value)) = map.next_entry::<String, String>()? {
                entries.push((key, value));
            }
            Ok(entries)
        }
    }

    deserializer.deserialize_map(OrderedEnvVisitor)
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
    #[serde(default, deserialize_with = "deserialize_ordered_env")]
    pub env: Vec<(String, String)>,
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

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn normalize_win_path_key(path: &Path) -> String {
    let mut text = path.to_string_lossy().replace('/', "\\");
    if let Some(stripped) = text.strip_prefix(r"\\?\UNC\") {
        text = format!(r"\\{}", stripped);
    } else if let Some(stripped) = text.strip_prefix(r"\\?\unc\") {
        text = format!(r"\\{}", stripped);
    } else if let Some(stripped) = text.strip_prefix(r"\\?\") {
        text = stripped.to_string();
    }
    let bytes = text.as_bytes();
    let (prefix, rest) = if let Some(stripped) = text.strip_prefix(r"\\") {
        (r"\\".to_string(), stripped)
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (
            format!("{}:", (bytes[0] as char).to_ascii_lowercase()),
            &text[2..],
        )
    } else {
        (String::new(), text.as_str())
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in rest.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if prefix.is_empty() {
                parts.push("..");
            }
            continue;
        }
        parts.push(seg);
    }
    let joined = if !prefix.is_empty() && prefix != r"\\" {
        if parts.is_empty() {
            format!(r"{}\", prefix)
        } else {
            format!(r"{}\{}", prefix, parts.join(r"\"))
        }
    } else if prefix == r"\\" {
        format!(r"\\{}", parts.join(r"\"))
    } else {
        parts.join(r"\")
    };
    joined.to_ascii_lowercase()
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn insert_unique_path(
    paths: &mut Vec<PathBuf>,
    keys: &mut HashSet<String>,
    path: &Path,
) -> bool {
    let key = normalize_win_path_key(path);
    if keys.insert(key) {
        paths.push(path.to_path_buf());
        true
    } else {
        false
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn apply_isolated_temp_env(
    env: &mut Vec<(String, String)>,
    isolated_temp_dir: Option<&str>,
) {
    let Some(tmp_dir) = isolated_temp_dir else {
        return;
    };
    env.retain(|(k, _)| {
        !k.eq_ignore_ascii_case("TEMP")
            && !k.eq_ignore_ascii_case("TMP")
            && !k.eq_ignore_ascii_case("TMPDIR")
    });
    for tmp_key in ["TEMP", "TMP", "TMPDIR"] {
        env.push((tmp_key.to_string(), tmp_dir.to_string()));
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn merge_env_entries_ordered(
    env_entries: &[(String, String)],
    isolated_temp_dir: Option<&str>,
    fallback_system_root: Option<&str>,
) -> BTreeMap<String, (String, String)> {
    let mut effective: Vec<(String, String)> = env_entries.to_vec();
    apply_isolated_temp_env(&mut effective, isolated_temp_dir);
    let mut sorted: BTreeMap<String, (String, String)> = BTreeMap::new();
    for (k, v) in effective {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        sorted.insert(k.to_ascii_uppercase(), (k, v));
    }
    if !sorted.contains_key("SYSTEMROOT") {
        if let Some(sr) = fallback_system_root {
            sorted.insert(
                "SYSTEMROOT".to_string(),
                ("SystemRoot".to_string(), sr.to_string()),
            );
        }
    }
    sorted
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn normalize_sandbox_exit_code(
    timed_out: bool,
    aborted: bool,
    exit_code_u32: u32,
) -> i32 {
    if aborted && exit_code_u32 == 259 {
        137
    } else if timed_out {
        124
    } else {
        exit_code_u32 as i32
    }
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
