mod checkpoint_engine;
mod content_search;
mod fs_conflict;
mod fs_engine;
mod git_diff_parser;
mod git_engine;
mod path_guard;
mod pty_engine;
mod windows_sandbox;

use content_search::{CancelGuard, CancelRegistry};
use pty_engine::{PtyEvent, PtyEventSink, PtyManager};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use windows_sandbox::{SandboxEvent, SandboxEventSink, SandboxManager};

#[derive(Debug, PartialEq, Eq)]
enum CliAction {
    Run {
        suppress_tty_notice: bool,
        oneshot: bool,
    },
    ShowHelp,
    ShowVersion,
    UnknownArg(String),
}

fn parse_cli_action(args: &[String]) -> CliAction {
    let mut suppress_tty_notice = false;
    let mut oneshot = false;
    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => return CliAction::ShowHelp,
            "-V" | "--version" => return CliAction::ShowVersion,
            "--stdio" => suppress_tty_notice = true,
            "--oneshot" => {
                oneshot = true;
                suppress_tty_notice = true;
            }
            other => return CliAction::UnknownArg(other.to_string()),
        }
    }
    CliAction::Run {
        suppress_tty_notice,
        oneshot,
    }
}

fn format_help_text() -> String {
    format!(
        "equaxis-native v{ver}\n\
Equaxis Desktop 无界面后台原生引擎（通过 stdin/stdout 收发 NDJSON-RPC 帧，并非图形界面客户端）。\n\
\n\
用法:\n\
  equaxis-native [--stdio] [--oneshot]   启动 NDJSON-RPC 循环（--oneshot 单线程直通零线程池开销）\n\
  equaxis-native --version               显示版本号\n\
  equaxis-native --help                  显示本帮助信息\n\
\n\
启动桌面图形界面:\n\
  请在 Equaxis 仓库根目录运行 `npm run desktop`（或安装 Equaxis Desktop 安装包）。\n\
\n\
手动测试示例:\n\
  输入 {{\"id\":1,\"method\":\"health.ping\"}} 回车即可返回 JSON 响应，关闭窗口或按 Ctrl+C 退出。\n",
        ver = env!("CARGO_PKG_VERSION")
    )
}

fn format_interactive_notice() -> String {
    format!(
        "[equaxis-native v{ver}] 这是无界面 Rust 原生引擎（NDJSON-RPC 后台服务，由 Equaxis Desktop 自动调用）。\n\
         若需打开图形桌面界面，请使用 Equaxis Desktop 客户端或运行 `npm run desktop`。\n\
         当前正在等待 stdin 的 NDJSON 请求 — 可输入 {{\"id\":1,\"method\":\"health.ping\"}} 回车测试，或按 Ctrl+C / 关闭窗口退出。",
        ver = env!("CARGO_PKG_VERSION")
    )
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    id: Value,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
struct RpcEventFrame<T: Serialize> {
    event: &'static str,
    payload: T,
}

#[derive(Clone)]
struct RpcWriter {
    out: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl RpcWriter {
    fn new() -> Self {
        Self {
            out: Arc::new(Mutex::new(Box::new(io::stdout()))),
        }
    }

    #[cfg(test)]
    fn from_writer<W: Write + Send + 'static>(writer: W) -> Self {
        Self {
            out: Arc::new(Mutex::new(Box::new(writer))),
        }
    }

    fn send<T: Serialize>(&self, payload: &T) {
        let Ok(line) = serde_json::to_string(payload) else {
            return;
        };
        if let Ok(mut out) = self.out.lock() {
            if out.write_all(line.as_bytes()).is_err() {
                return;
            }
            if out.write_all(b"\n").is_err() {
                return;
            }
            let _ = out.flush();
        }
    }

    fn send_response(&self, resp: RpcResponse) {
        self.send(&resp);
    }

    fn send_event<T: Serialize>(&self, event: &'static str, payload: T) {
        self.send(&RpcEventFrame { event, payload });
    }
}

fn decode_params<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, String> {
    let normalized = if params.is_null() {
        Value::Object(serde_json::Map::new())
    } else {
        params
    };
    serde_json::from_value(normalized).map_err(|e| format!("Invalid params: {}", e))
}

fn to_json<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("Serialization error: {}", e))
}

fn dispatch_request_with_cancel(
    method: &str,
    params: Value,
    pty: &PtyManager,
    sandbox: &SandboxManager,
    cancel_registry: &CancelRegistry,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> Result<Value, String> {
    match method {
        "health.ping" => Ok(serde_json::json!({
            "ok": true,
            "engine": "rust",
            "version": env!("CARGO_PKG_VERSION"),
        })),
        "rpc.cancel" => to_json(content_search::rpc_cancel(
            cancel_registry,
            decode_params(params)?,
        )),
        "fs.tree" => to_json(fs_engine::fs_tree(decode_params(params)?)?),
        "fs.search" => to_json(fs_engine::fs_search(decode_params(params)?)?),
        "fs.grep" => {
            let parsed = decode_params::<content_search::FsGrepParams>(params)?;
            let (flag, _guard) = if cancel_flag.is_some() {
                (cancel_flag, None)
            } else {
                cancel_registry.register(parsed.cancel_id.as_deref())
            };
            to_json(content_search::fs_grep_with_cancel(parsed, flag)?)
        }
        "fs.grepBatch" => {
            let parsed = decode_params::<content_search::FsGrepBatchParams>(params)?;
            let (flag, _guard) = if cancel_flag.is_some() {
                (cancel_flag, None)
            } else {
                cancel_registry.register(parsed.cancel_id.as_deref())
            };
            to_json(content_search::fs_grep_batch_with_cancel(parsed, flag)?)
        }
        "fs.read" => to_json(fs_engine::fs_read(decode_params(params)?)?),
        "fs.write" => to_json(fs_engine::fs_write(decode_params(params)?)?),
        "git.status" => to_json(git_engine::git_status(decode_params(params)?)?),
        "git.diff" => to_json(git_engine::git_diff(decode_params(params)?)?),
        "git.worktrees" => to_json(git_engine::git_worktrees(decode_params(params)?)?),
        "git.worktree.create" => to_json(git_engine::git_worktree_create(decode_params(params)?)?),
        "git.worktree.remove" => to_json(git_engine::git_worktree_remove(decode_params(params)?)?),
        "git.discard" => to_json(git_engine::git_discard(decode_params(params)?)?),
        "git.discardHunk" => to_json(git_engine::git_discard_hunk(decode_params(params)?)?),
        "git.stageHunk" => to_json(git_engine::git_stage_hunk(decode_params(params)?)?),
        "checkpoint.snapshot" => to_json(checkpoint_engine::checkpoint_snapshot(decode_params(
            params,
        )?)?),
        "checkpoint.list" => to_json(checkpoint_engine::checkpoint_list(decode_params(params)?)?),
        "checkpoint.diff" => to_json(checkpoint_engine::checkpoint_diff(decode_params(params)?)?),
        "checkpoint.restore" | "checkpoint.restoreVerified" => to_json(
            checkpoint_engine::checkpoint_restore(decode_params(params)?)?,
        ),
        "pty.spawn" => to_json(pty.spawn(decode_params(params)?)?),
        "pty.write" => to_json(pty.write(decode_params(params)?)?),
        "pty.resize" => to_json(pty.resize(decode_params(params)?)?),
        "pty.kill" => to_json(pty.kill(decode_params(params)?)?),
        "sandbox.probe" => to_json(sandbox.probe(decode_params(params)?)),
        #[cfg(windows)]
        "sandbox.writeConditions" => to_json(windows_sandbox::write_conditions::probe(
            decode_params(params)?,
        )),
        "sandbox.exec" => to_json(sandbox.exec(decode_params(params)?)?),
        "sandbox.kill" => to_json(sandbox.kill(decode_params(params)?)?),
        other => Err(format!("Unknown method: {}", other)),
    }
}

#[cfg(test)]
fn dispatch_request(
    method: &str,
    params: Value,
    pty: &PtyManager,
    sandbox: &SandboxManager,
) -> Result<Value, String> {
    dispatch_request_with_cancel(
        method,
        params,
        pty,
        sandbox,
        &CancelRegistry::default(),
        None,
    )
}

fn respond_with_result(writer: &RpcWriter, id: Value, res: Result<Value, String>) {
    match res {
        Ok(result) => writer.send_response(RpcResponse {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }),
        Err(err) => writer.send_response(RpcResponse {
            id,
            ok: false,
            result: None,
            error: Some(err),
        }),
    }
}

fn dispatch_safely(
    method: &str,
    params: Value,
    pty: &PtyManager,
    sandbox: &SandboxManager,
    cancel_registry: &CancelRegistry,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> Result<Value, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        dispatch_request_with_cancel(method, params, pty, sandbox, cancel_registry, cancel_flag)
    })) {
        Ok(res) => res,
        Err(payload) => {
            let detail = if let Some(s) = payload.downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "unexpected panic".to_string()
            };
            eprintln!("[equaxis-native] panic in RPC '{}': {}", method, detail);
            Err(format!(
                "Internal native RPC panic in '{}': {}",
                method, detail
            ))
        }
    }
}

const MAX_RPC_WORKERS: usize = 24;
const MAX_RPC_QUEUE: usize = 256;
const MAX_RPC_FRAME_BYTES: usize = 32 * 1024 * 1024;
const OVERSIZED_PREFIX_CAPTURE_BYTES: usize = 4096;
const RAW_BUF_SHRINK_THRESHOLD: usize = 64 * 1024;
const MALFORMED_LINE_PREVIEW_CHARS: usize = 160;

fn is_fast_path_method(method: &str) -> bool {
    matches!(
        method,
        "health.ping" | "rpc.cancel" | "pty.write" | "pty.resize" | "sandbox.kill"
    )
}

fn truncate_log_preview(raw: &str, max_chars: usize) -> String {
    let single_line: String = raw
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\t' => ' ',
            other => other,
        })
        .collect();
    let trimmed = single_line.trim();
    let mut out = String::new();
    for (count, ch) in trimmed.chars().enumerate() {
        if count >= max_chars {
            out.push_str("...");
            return out;
        }
        out.push(ch);
    }
    out
}

trait RpcJobSink {
    fn submit(&mut self, job: RpcJob) -> Result<(), (Value, &'static str)>;
}

impl RpcJobSink for &mpsc::SyncSender<RpcJob> {
    fn submit(&mut self, job: RpcJob) -> Result<(), (Value, &'static str)> {
        self.try_send(job).map_err(|err| match err {
            mpsc::TrySendError::Full(j) => (j.id, "Native RPC worker queue full (backpressure)"),
            mpsc::TrySendError::Disconnected(j) => (j.id, "Native RPC worker pool stopped"),
        })
    }
}

fn is_cancellable_long_running_method(method: &str) -> bool {
    matches!(method, "sandbox.exec" | "fs.grep" | "fs.grepBatch")
}

struct InlineOneshotSink {
    writer: RpcWriter,
    pty: Arc<PtyManager>,
    sandbox: Arc<SandboxManager>,
    cancel_registry: CancelRegistry,
    cancel_pool: Option<LazyRpcPool>,
}

impl InlineOneshotSink {
    fn new(
        writer: RpcWriter,
        pty: Arc<PtyManager>,
        sandbox: Arc<SandboxManager>,
        cancel_registry: CancelRegistry,
    ) -> Self {
        Self {
            writer,
            pty,
            sandbox,
            cancel_registry,
            cancel_pool: None,
        }
    }

    fn shutdown(mut self) {
        if let Some(pool) = self.cancel_pool.take() {
            pool.shutdown();
        }
    }
}

impl RpcJobSink for &mut InlineOneshotSink {
    fn submit(&mut self, job: RpcJob) -> Result<(), (Value, &'static str)> {
        if is_cancellable_long_running_method(&job.method) {
            let pool = self.cancel_pool.get_or_insert_with(|| {
                LazyRpcPool::new(
                    self.writer.clone(),
                    Arc::clone(&self.pty),
                    Arc::clone(&self.sandbox),
                    self.cancel_registry.clone(),
                    1,
                )
            });
            return (&mut *pool).submit(job);
        }
        let res = dispatch_safely(
            &job.method,
            job.params,
            &self.pty,
            &self.sandbox,
            &self.cancel_registry,
            job.cancel_flag,
        );
        respond_with_result(&self.writer, job.id, res);
        Ok(())
    }
}

enum BoundedLineRead {
    Eof,
    Line,
    Oversized { total_bytes: usize },
}

fn read_bounded_ndjson_line<R: BufRead>(
    reader: &mut R,
    raw_buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<BoundedLineRead> {
    raw_buf.clear();
    let mut total_bytes: usize = 0;
    let mut oversized = false;
    let prefix_cap = max_bytes.min(OVERSIZED_PREFIX_CAPTURE_BYTES);

    loop {
        let available = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if available.is_empty() {
            if total_bytes == 0 {
                return Ok(BoundedLineRead::Eof);
            }
            return Ok(if oversized {
                BoundedLineRead::Oversized { total_bytes }
            } else {
                BoundedLineRead::Line
            });
        }

        let (take, found_nl) = match available.iter().position(|&b| b == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (available.len(), false),
        };
        let next_total = total_bytes.saturating_add(take);

        if !oversized && next_total <= max_bytes {
            raw_buf.extend_from_slice(&available[..take]);
        } else {
            if !oversized {
                oversized = true;
                if raw_buf.len() < prefix_cap {
                    let room = prefix_cap - raw_buf.len();
                    let copy_len = take.min(room);
                    raw_buf.extend_from_slice(&available[..copy_len]);
                } else {
                    raw_buf.truncate(prefix_cap);
                }
                if raw_buf.capacity() > RAW_BUF_SHRINK_THRESHOLD {
                    raw_buf.shrink_to(prefix_cap);
                }
            } else if raw_buf.len() < prefix_cap {
                let room = prefix_cap - raw_buf.len();
                let copy_len = take.min(room);
                raw_buf.extend_from_slice(&available[..copy_len]);
            }
        }

        total_bytes = next_total;
        reader.consume(take);
        if found_nl {
            return Ok(if oversized {
                BoundedLineRead::Oversized { total_bytes }
            } else {
                BoundedLineRead::Line
            });
        }
    }
}

/// 从被截断的超大 JSON 对象前缀中提取顶层 `"id"`（仅匹配深度为 1 的字符串/数值 id，绝不误取嵌套字段）。
fn extract_top_level_id_from_prefix(prefix: &str) -> Option<Value> {
    let bytes = prefix
        .trim_start_matches('\u{feff}')
        .trim_start()
        .as_bytes();
    if bytes.first().copied() != Some(b'{') {
        return None;
    }
    let mut i = 1usize;
    let mut depth = 1usize;
    let mut expecting_key = true;

    let skip_ws = |idx: &mut usize| {
        while *idx < bytes.len() && bytes[*idx].is_ascii_whitespace() {
            *idx += 1;
        }
    };

    let parse_json_string = |idx: &mut usize| -> Option<String> {
        if *idx >= bytes.len() || bytes[*idx] != b'"' {
            return None;
        }
        let start = *idx;
        *idx += 1;
        let mut escaped = false;
        while *idx < bytes.len() {
            let b = bytes[*idx];
            *idx += 1;
            if escaped {
                escaped = false;
                continue;
            }
            if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                return serde_json::from_slice::<String>(&bytes[start..*idx]).ok();
            }
        }
        None
    };

    while i < bytes.len() {
        skip_ws(&mut i);
        if i >= bytes.len() {
            break;
        }
        if depth == 1 && expecting_key {
            if bytes[i] == b'}' {
                break;
            }
            let key = parse_json_string(&mut i)?;
            skip_ws(&mut i);
            if i >= bytes.len() || bytes[i] != b':' {
                return None;
            }
            i += 1;
            skip_ws(&mut i);
            if i >= bytes.len() {
                return None;
            }
            if key == "id" {
                if bytes[i] == b'"' {
                    let s = parse_json_string(&mut i)?;
                    return Some(Value::String(s));
                }
                let val_start = i;
                while i < bytes.len()
                    && !matches!(bytes[i], b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    i += 1;
                }
                if i < bytes.len() && matches!(bytes[i], b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    if let Ok(val) = serde_json::from_slice::<Value>(&bytes[val_start..i]) {
                        if val.is_number() {
                            return Some(val);
                        }
                    }
                }
                return None;
            }
            expecting_key = false;
            continue;
        }

        match bytes[i] {
            b'"' => {
                parse_json_string(&mut i)?;
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                if depth <= 1 {
                    break;
                }
                depth -= 1;
                i += 1;
            }
            b',' if depth == 1 => {
                expecting_key = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

fn run_ndjson_loop<R: BufRead, S: RpcJobSink>(
    reader: R,
    writer: &RpcWriter,
    job_sink: S,
    pty: &PtyManager,
    sandbox: &SandboxManager,
    cancel_registry: &CancelRegistry,
) {
    run_ndjson_loop_with_max_frame_bytes(
        reader,
        writer,
        job_sink,
        pty,
        sandbox,
        cancel_registry,
        MAX_RPC_FRAME_BYTES,
    );
}

fn run_ndjson_loop_with_max_frame_bytes<R: BufRead, S: RpcJobSink>(
    mut reader: R,
    writer: &RpcWriter,
    mut job_sink: S,
    pty: &PtyManager,
    sandbox: &SandboxManager,
    cancel_registry: &CancelRegistry,
    max_frame_bytes: usize,
) {
    let mut raw_buf = Vec::<u8>::with_capacity(1024);

    loop {
        if raw_buf.capacity() > RAW_BUF_SHRINK_THRESHOLD {
            raw_buf = Vec::with_capacity(1024);
        }
        match read_bounded_ndjson_line(&mut reader, &mut raw_buf, max_frame_bytes) {
            Ok(BoundedLineRead::Eof) => break, // 父进程关闭 stdin，正常退出清理
            Ok(BoundedLineRead::Line) => {}
            Ok(BoundedLineRead::Oversized { total_bytes }) => {
                let prefix = String::from_utf8_lossy(&raw_buf);
                let err_msg = format!(
                    "Native RPC frame exceeded {} bytes limit (received {} bytes)",
                    max_frame_bytes, total_bytes
                );
                if let Some(id) = extract_top_level_id_from_prefix(&prefix) {
                    writer.send_response(RpcResponse {
                        id,
                        ok: false,
                        result: None,
                        error: Some(err_msg),
                    });
                } else {
                    eprintln!(
                        "[equaxis-native] ignoring oversized NDJSON line ({} > {} bytes): {}",
                        total_bytes,
                        max_frame_bytes,
                        truncate_log_preview(&prefix, MALFORMED_LINE_PREVIEW_CHARS)
                    );
                }
                continue;
            }
            Err(err) => {
                eprintln!("[equaxis-native] stdin read error: {}", err);
                break;
            }
        }

        let line = match std::str::from_utf8(&raw_buf) {
            Ok(s) => s,
            Err(utf8_err) => {
                let preview = truncate_log_preview(
                    &String::from_utf8_lossy(&raw_buf),
                    MALFORMED_LINE_PREVIEW_CHARS,
                );
                eprintln!(
                    "[equaxis-native] ignoring malformed NDJSON line (invalid UTF-8: {}): {}",
                    utf8_err, preview
                );
                continue;
            }
        };

        let trimmed = line.trim().trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(parse_err) => {
                if let Ok(raw_val) = serde_json::from_str::<Value>(trimmed) {
                    if let Some(id) = raw_val.get("id").cloned() {
                        writer.send_response(RpcResponse {
                            id,
                            ok: false,
                            result: None,
                            error: Some(format!("Malformed RPC request: {}", parse_err)),
                        });
                        continue;
                    }
                }
                eprintln!(
                    "[equaxis-native] ignoring malformed NDJSON line ({}): {}",
                    parse_err,
                    truncate_log_preview(trimmed, MALFORMED_LINE_PREVIEW_CHARS)
                );
                continue;
            }
        };

        // 仅将无阻塞/需要严格串行保序的快路径保留在主循环：
        // health.ping、rpc.cancel、无阻塞有界入队的 pty.write、连续 pty.resize（避免线程池乱序）、以及立即杀作业的 sandbox.kill；
        // 其余阻塞/重负载 RPC 全部进入有界线程池，既防止死锁也避免无上限创建线程。
        if is_fast_path_method(req.method.as_str()) {
            let res = dispatch_safely(&req.method, req.params, pty, sandbox, cancel_registry, None);
            respond_with_result(writer, req.id, res);
            continue;
        }

        // 在主循环入队前立即预注册 cancelId，消除快路径 rpc.cancel 早于 Worker 取队时的竞态
        let (cancel_flag, _cancel_guard) =
            if matches!(req.method.as_str(), "fs.grep" | "fs.grepBatch") {
                let cancel_id = req.params.get("cancelId").and_then(|v| v.as_str());
                cancel_registry.register(cancel_id)
            } else {
                (None, None)
            };

        if let Err((job_id, err_msg)) = job_sink.submit(RpcJob {
            id: req.id,
            method: req.method,
            params: req.params,
            cancel_flag,
            _cancel_guard,
        }) {
            respond_with_result(writer, job_id, Err(err_msg.to_string()));
        }
    }
}

struct RpcJob {
    id: Value,
    method: String,
    params: Value,
    cancel_flag: Option<Arc<AtomicBool>>,
    _cancel_guard: Option<CancelGuard>,
}

/// 按需惰性 RPC 线程池：启动时 0 额外 OS 线程，仅在收到慢路径请求且无空闲 worker 时按需扩容至 `max_workers`。
struct LazyRpcPool {
    tx: Option<mpsc::SyncSender<RpcJob>>,
    shared_rx: Arc<Mutex<mpsc::Receiver<RpcJob>>>,
    writer: RpcWriter,
    pty: Arc<PtyManager>,
    sandbox: Arc<SandboxManager>,
    cancel_registry: CancelRegistry,
    idle_workers: Arc<AtomicUsize>,
    shutting_down: Arc<AtomicBool>,
    spawned_workers: usize,
    max_workers: usize,
    handles: Vec<std::thread::JoinHandle<()>>,
}

impl LazyRpcPool {
    fn new(
        writer: RpcWriter,
        pty: Arc<PtyManager>,
        sandbox: Arc<SandboxManager>,
        cancel_registry: CancelRegistry,
        max_workers: usize,
    ) -> Self {
        let (tx, rx) = mpsc::sync_channel::<RpcJob>(MAX_RPC_QUEUE);
        Self {
            tx: Some(tx),
            shared_rx: Arc::new(Mutex::new(rx)),
            writer,
            pty,
            sandbox,
            cancel_registry,
            idle_workers: Arc::new(AtomicUsize::new(0)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            spawned_workers: 0,
            max_workers: max_workers.max(1),
            handles: Vec::new(),
        }
    }

    fn ensure_worker_for_job(&mut self) {
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        if self.spawned_workers >= self.max_workers {
            return;
        }
        if self.idle_workers.load(Ordering::Acquire) > 0 {
            return;
        }
        let idx = self.spawned_workers;
        let rx_clone = Arc::clone(&self.shared_rx);
        let writer_clone = self.writer.clone();
        let pty_clone = Arc::clone(&self.pty);
        let sandbox_clone = Arc::clone(&self.sandbox);
        let cancel_clone = self.cancel_registry.clone();
        let idle_clone = Arc::clone(&self.idle_workers);
        let shutting_down_clone = Arc::clone(&self.shutting_down);
        if let Ok(handle) = std::thread::Builder::new()
            .name(format!("rpc-worker-{}", idx))
            .spawn(move || loop {
                idle_clone.fetch_add(1, Ordering::AcqRel);
                let job = {
                    let Ok(guard) = rx_clone.lock() else {
                        idle_clone.fetch_sub(1, Ordering::AcqRel);
                        break;
                    };
                    match guard.recv() {
                        Ok(j) => {
                            idle_clone.fetch_sub(1, Ordering::AcqRel);
                            if shutting_down_clone.load(Ordering::Acquire) {
                                drop(j);
                                break;
                            }
                            j
                        }
                        Err(_) => {
                            idle_clone.fetch_sub(1, Ordering::AcqRel);
                            break;
                        }
                    }
                };
                if shutting_down_clone.load(Ordering::Acquire) {
                    drop(job);
                    break;
                }
                let res = dispatch_safely(
                    &job.method,
                    job.params,
                    &pty_clone,
                    &sandbox_clone,
                    &cancel_clone,
                    job.cancel_flag,
                );
                respond_with_result(&writer_clone, job.id, res);
            })
        {
            self.spawned_workers += 1;
            self.handles.push(handle);
        }
    }

    fn shutdown(mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.cancel_registry.cancel_all();
        self.tx.take();
        for handle in self.handles {
            let _ = handle.join();
        }
    }
}

impl RpcJobSink for &mut LazyRpcPool {
    fn submit(&mut self, job: RpcJob) -> Result<(), (Value, &'static str)> {
        if self.shutting_down.load(Ordering::Acquire) {
            return Err((job.id, "Native RPC worker pool stopped"));
        }
        self.ensure_worker_for_job();
        match self.tx.as_ref() {
            Some(tx) => tx.try_send(job).map_err(|err| match err {
                mpsc::TrySendError::Full(j) => {
                    (j.id, "Native RPC worker queue full (backpressure)")
                }
                mpsc::TrySendError::Disconnected(j) => (j.id, "Native RPC worker pool stopped"),
            }),
            None => Err((job.id, "Native RPC worker pool stopped")),
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (suppress_tty_notice, oneshot) = match parse_cli_action(&args) {
        CliAction::ShowHelp => {
            print!("{}", format_help_text());
            return;
        }
        CliAction::ShowVersion => {
            println!("equaxis-native {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        CliAction::UnknownArg(flag) => {
            eprintln!(
                "equaxis-native: 未知参数 `{}`，请使用 `--help` 查看用法。",
                flag
            );
            std::process::exit(2);
        }
        CliAction::Run {
            suppress_tty_notice,
            oneshot,
        } => (suppress_tty_notice, oneshot),
    };

    if !suppress_tty_notice && io::stdin().is_terminal() && io::stdout().is_terminal() {
        // 仅在直接交互式终端（如双击 .exe 打开黑窗）时向 stderr 打印引导提示，管道通信保持完全静默。
        eprintln!("{}", format_interactive_notice());
    }

    let writer = RpcWriter::new();
    let event_writer = writer.clone();
    let sink: PtyEventSink = Arc::new(move |ev| match ev {
        PtyEvent::Data(payload) => event_writer.send_event("pty.data", payload),
        PtyEvent::Exit(payload) => event_writer.send_event("pty.exit", payload),
    });
    let pty = Arc::new(PtyManager::new(sink));

    let sbx_writer = writer.clone();
    let sbx_sink: SandboxEventSink = Arc::new(move |ev| match ev {
        SandboxEvent::Data(payload) => sbx_writer.send_event("sandbox.data", payload),
    });
    let sandbox = Arc::new(SandboxManager::new(sbx_sink));

    let cancel_registry = CancelRegistry::default();
    let stdin = io::stdin();
    let reader = BufReader::new(stdin.lock());

    if oneshot {
        // 短命单次调用模式：快路径与非取消 RPC 主线程同步直通，可取消长耗时 RPC 懒派生单工作线程以免阻塞 cancel/kill。
        let mut inline_sink = InlineOneshotSink::new(
            writer.clone(),
            Arc::clone(&pty),
            Arc::clone(&sandbox),
            cancel_registry.clone(),
        );
        run_ndjson_loop(
            reader,
            &writer,
            &mut inline_sink,
            &pty,
            &sandbox,
            &cancel_registry,
        );
        cancel_registry.cancel_all();
        pty.kill_all();
        sandbox.kill_all();
        inline_sink.shutdown();
        pty.kill_all();
        sandbox.kill_all();
    } else {
        let mut pool = LazyRpcPool::new(
            writer.clone(),
            Arc::clone(&pty),
            Arc::clone(&sandbox),
            cancel_registry.clone(),
            MAX_RPC_WORKERS,
        );
        run_ndjson_loop(reader, &writer, &mut pool, &pty, &sandbox, &cancel_registry);
        // 父进程关闭 stdin 时先终止在途 PTY 与沙箱作业并取消在途检索，再等待线程池排空；排空后补杀一次封闭启动竞态。
        cancel_registry.cancel_all();
        pty.kill_all();
        sandbox.kill_all();
        pool.shutdown();
        pty.kill_all();
        sandbox.kill_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_pty() -> PtyManager {
        let sink: PtyEventSink = Arc::new(|_| {});
        PtyManager::new(sink)
    }

    fn test_sandbox() -> SandboxManager {
        let sink: SandboxEventSink = Arc::new(|_| {});
        SandboxManager::new(sink)
    }

    #[test]
    fn health_ping_matches_protocol_shape() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let val = dispatch_request("health.ping", Value::Null, &pty, &sbx).expect("health.ping ok");
        assert_eq!(val["ok"], Value::Bool(true));
        assert_eq!(val["engine"], Value::String("rust".to_string()));
        assert_eq!(
            val["version"],
            Value::String(env!("CARGO_PKG_VERSION").to_string())
        );
    }

    #[test]
    fn sandbox_probe_matches_protocol_shape() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let val =
            dispatch_request("sandbox.probe", Value::Null, &pty, &sbx).expect("sandbox.probe ok");
        assert!(val["engine"].is_string());
        assert_eq!(val["supported"], Value::Bool(cfg!(windows)));
        assert_eq!(val["kernelIsolated"], Value::Bool(cfg!(windows)));
    }

    #[test]
    #[cfg(windows)]
    fn sandbox_write_conditions_are_read_only_and_scoped_to_local_directories() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let root =
            std::env::temp_dir().join(format!("equaxis-conditions-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let check = |path: &std::path::Path| {
            dispatch_request(
                "sandbox.writeConditions",
                serde_json::json!({ "cwd": path }),
                &pty,
                &sbx,
            )
            .expect("write conditions probe")
        };
        assert_eq!(check(&root.join("missing")), "unknown");
        assert_eq!(check(std::path::Path::new(".")), "unknown");
        assert_eq!(
            check(std::path::Path::new(r"\\example.invalid\test")),
            "unknown"
        );
        let file = root.join("note.txt");
        std::fs::write(&file, "preserve me").unwrap();
        assert_eq!(check(&file), "unknown");
        let before = std::fs::metadata(&root).unwrap().modified().unwrap();
        let outcome = check(&root);
        assert!(outcome == "ready" || outcome == "limited");
        assert_eq!(check(&root), outcome);
        assert_eq!(
            std::fs::metadata(&root).unwrap().modified().unwrap(),
            before
        );
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "preserve me");
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn unknown_method_and_bad_params_return_clean_errors() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let err = dispatch_request("nope.method", Value::Null, &pty, &sbx).unwrap_err();
        assert!(err.contains("Unknown method"));

        let bad_params =
            dispatch_request("fs.read", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_params.contains("Invalid params"));

        let bad_write =
            dispatch_request("fs.write", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_write.contains("Invalid params"));
    }

    #[test]
    fn checkpoint_rpc_validates_params_and_routes_cleanly() {
        let pty = test_pty();
        let sbx = test_sandbox();

        for method in [
            "checkpoint.snapshot",
            "checkpoint.list",
            "checkpoint.diff",
            "checkpoint.restore",
            "checkpoint.restoreVerified",
        ] {
            let err = dispatch_request(method, serde_json::json!({}), &pty, &sbx).unwrap_err();
            assert!(
                err.contains("Invalid params"),
                "expected Invalid params for {}, got: {}",
                method,
                err
            );
        }

        let tmp = std::env::temp_dir().join(format!("equaxis-main-chk-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create temp ws");
        struct MainChkCleanup(std::path::PathBuf);
        impl Drop for MainChkCleanup {
            fn drop(&mut self) {
                if let Ok(canon) = crate::path_guard::canonical_path(&self.0) {
                    let project_data_dir =
                        crate::checkpoint_engine::resolve_equaxis_project_data_dir(&canon);
                    let _ = std::fs::remove_dir_all(&project_data_dir);
                }
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = MainChkCleanup(tmp.clone());
        std::fs::write(tmp.join("hello.txt"), "v1\n").expect("write sample");
        let cwd = tmp.to_string_lossy().into_owned();

        // 校验必填字段与路径穿越拒绝
        let missing_from = dispatch_request(
            "checkpoint.diff",
            serde_json::json!({ "cwd": cwd }),
            &pty,
            &sbx,
        )
        .unwrap_err();
        assert!(missing_from.contains("Invalid params"));

        let missing_id = dispatch_request(
            "checkpoint.restore",
            serde_json::json!({ "cwd": cwd }),
            &pty,
            &sbx,
        )
        .unwrap_err();
        assert!(missing_id.contains("Invalid params"));

        let bad_shadow = dispatch_request(
            "checkpoint.snapshot",
            serde_json::json!({ "cwd": cwd, "shadowDir": "../outside.git" }),
            &pty,
            &sbx,
        )
        .unwrap_err();
        assert!(bad_shadow.contains("Parent traversal"));

        let bad_limit = dispatch_request(
            "checkpoint.list",
            serde_json::json!({ "cwd": cwd, "limit": 0 }),
            &pty,
            &sbx,
        )
        .unwrap_err();
        assert!(bad_limit.contains("limit must be > 0"));

        // 正常调度闭环校验
        let snap = dispatch_request(
            "checkpoint.snapshot",
            serde_json::json!({ "cwd": cwd, "label": "rpc-ok" }),
            &pty,
            &sbx,
        )
        .expect("checkpoint.snapshot ok");
        assert_eq!(snap["fileCount"], Value::from(1));
        assert_eq!(snap["label"], Value::String("rpc-ok".to_string()));

        let listed = dispatch_request(
            "checkpoint.list",
            serde_json::json!({ "cwd": cwd }),
            &pty,
            &sbx,
        )
        .expect("checkpoint.list ok");
        assert_eq!(listed["checkpoints"].as_array().map(|a| a.len()), Some(1));

        std::fs::write(tmp.join("hello.txt"), "after\n").unwrap();
        let dry = dispatch_request(
            "checkpoint.restore",
            serde_json::json!({ "cwd": cwd, "id": snap["id"], "dryRun": true }),
            &pty,
            &sbx,
        )
        .unwrap();
        assert!(dry["previewHash"]
            .as_str()
            .unwrap()
            .starts_with("shadow-v1:"));
        let verified =
            serde_json::json!({ "cwd": cwd, "id": snap["id"], "previewHash": dry["previewHash"] });
        std::fs::write(tmp.join("personal.txt"), "mine").unwrap();
        let error =
            dispatch_request("checkpoint.restoreVerified", verified, &pty, &sbx).unwrap_err();
        assert_eq!(error, "CHECKPOINT_PREVIEW_CHANGED");
        assert_eq!(
            std::fs::read_to_string(tmp.join("personal.txt")).unwrap(),
            "mine"
        );
        assert_eq!(
            std::fs::read_to_string(tmp.join("hello.txt")).unwrap(),
            "after\n"
        );
    }

    #[test]
    fn cli_action_and_tty_notice_behave_as_expected() {
        assert_eq!(
            parse_cli_action(&[]),
            CliAction::Run {
                suppress_tty_notice: false,
                oneshot: false,
            }
        );
        assert_eq!(
            parse_cli_action(&["--stdio".to_string()]),
            CliAction::Run {
                suppress_tty_notice: true,
                oneshot: false,
            }
        );
        assert_eq!(
            parse_cli_action(&["--oneshot".to_string()]),
            CliAction::Run {
                suppress_tty_notice: true,
                oneshot: true,
            }
        );
        assert_eq!(
            parse_cli_action(&["--stdio".to_string(), "--oneshot".to_string()]),
            CliAction::Run {
                suppress_tty_notice: true,
                oneshot: true,
            }
        );
        assert_eq!(parse_cli_action(&["-h".to_string()]), CliAction::ShowHelp);
        assert_eq!(
            parse_cli_action(&["--help".to_string()]),
            CliAction::ShowHelp
        );
        assert_eq!(
            parse_cli_action(&["-V".to_string()]),
            CliAction::ShowVersion
        );
        assert_eq!(
            parse_cli_action(&["--version".to_string()]),
            CliAction::ShowVersion
        );
        assert_eq!(
            parse_cli_action(&["--bogus".to_string()]),
            CliAction::UnknownArg("--bogus".to_string())
        );

        let help = format_help_text();
        assert!(help.contains("Equaxis Desktop"));
        assert!(help.contains("health.ping"));
        let notice = format_interactive_notice();
        assert!(notice.contains("Equaxis Desktop"));
        assert!(notice.contains("health.ping"));
    }

    #[test]
    fn fast_path_includes_pty_resize_and_loop_tolerates_eintr_and_malformed_lines() {
        assert!(is_fast_path_method("health.ping"));
        assert!(is_fast_path_method("rpc.cancel"));
        assert!(is_fast_path_method("pty.write"));
        assert!(is_fast_path_method("pty.resize"));
        assert!(is_fast_path_method("sandbox.kill"));
        assert!(!is_fast_path_method("fs.search"));
        assert!(!is_fast_path_method("fs.grep"));
        assert!(!is_fast_path_method("fs.grepBatch"));

        let long_text = "x".repeat(200);
        let preview = truncate_log_preview(&long_text, 32);
        assert_eq!(preview.len(), 35);
        assert!(preview.ends_with("..."));

        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        enum Step {
            Err(io::ErrorKind),
            Bytes(&'static [u8]),
        }
        struct ScriptedReader {
            steps: std::collections::VecDeque<Step>,
        }
        impl io::Read for ScriptedReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                match self.steps.pop_front() {
                    Some(Step::Err(kind)) => Err(io::Error::new(kind, "injected error")),
                    Some(Step::Bytes(data)) => {
                        let n = data.len().min(buf.len());
                        buf[..n].copy_from_slice(&data[..n]);
                        Ok(n)
                    }
                    None => Ok(0),
                }
            }
        }

        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_bytes)));
        let pty = test_pty();
        let sbx = test_sandbox();
        let reg = CancelRegistry::default();
        let (job_tx, _rx) = mpsc::sync_channel::<RpcJob>(8);

        let reader = BufReader::new(ScriptedReader {
            steps: std::collections::VecDeque::from([
                Step::Err(io::ErrorKind::Interrupted),
                Step::Bytes(b"not-json-at-all\n"),
                Step::Bytes(b"\xff\xfe\xfd\n"),
                Step::Bytes(b"\xef\xbb\xbf{\"id\":42,\"method\":\"health.ping\"}\n"),
                Step::Bytes(b"{\"id\":43}\n"),
            ]),
        });

        run_ndjson_loop(reader, &writer, &job_tx, &pty, &sbx, &reg);

        let output = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let lines: Vec<Value> = output
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid JSON response"))
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["id"], Value::from(42));
        assert_eq!(lines[0]["ok"], Value::Bool(true));
        assert_eq!(lines[1]["id"], Value::from(43));
        assert_eq!(lines[1]["ok"], Value::Bool(false));

        // 遇到真实读取错误时应退出循环不再继续处理后续输入
        let out_err = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_err = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_err)));
        let err_reader = BufReader::new(ScriptedReader {
            steps: std::collections::VecDeque::from([
                Step::Err(io::ErrorKind::BrokenPipe),
                Step::Bytes(b"{\"id\":99,\"method\":\"health.ping\"}\n"),
            ]),
        });
        run_ndjson_loop(err_reader, &writer_err, &job_tx, &pty, &sbx, &reg);
        assert!(out_err.lock().unwrap().is_empty());
    }

    #[test]
    fn grep_rpc_routes_and_preregisters_cancel_before_worker_dequeues() {
        let pty = test_pty();
        let sbx = test_sandbox();

        // 参数校验
        let bad_grep = dispatch_request("fs.grep", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_grep.contains("Invalid params"));
        let bad_batch =
            dispatch_request("fs.grepBatch", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_batch.contains("Invalid params"));
        let bad_cancel =
            dispatch_request("rpc.cancel", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_cancel.contains("Invalid params"));

        let tmp = std::env::temp_dir().join(format!("equaxis-main-grep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join("sample.ts"),
            "export const alpha = 1;\nexport const beta = alpha;\n",
        )
        .unwrap();
        let cwd = tmp.to_string_lossy().into_owned();

        let single = dispatch_request(
            "fs.grep",
            serde_json::json!({ "root": cwd, "pattern": "alpha", "literal": true }),
            &pty,
            &sbx,
        )
        .expect("fs.grep ok");
        assert_eq!(single["ok"], Value::Bool(true));
        assert_eq!(single["matchCount"], Value::from(2));
        assert_eq!(single["engine"], Value::String("rust-native".to_string()));

        // 验证排队期间主循环预注册 cancelId：入队 fs.grepBatch 后立即跟入快路径 rpc.cancel，Worker 尚未取队即已标记取消
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_bytes)));
        let reg = CancelRegistry::default();
        let (job_tx, job_rx) = mpsc::sync_channel::<RpcJob>(8);

        let batch_req = serde_json::json!({
            "id": 101,
            "method": "fs.grepBatch",
            "params": {
                "root": cwd,
                "cancelId": "race-cancel-1",
                "queries": [{ "id": "q1", "pattern": "alpha", "literal": true }]
            }
        });
        let cancel_req = serde_json::json!({
            "id": 102,
            "method": "rpc.cancel",
            "params": { "cancelId": "race-cancel-1" }
        });
        let payload = format!("{}\n{}\n", batch_req, cancel_req);
        let reader = BufReader::new(std::io::Cursor::new(payload.into_bytes()));
        run_ndjson_loop(reader, &writer, &job_tx, &pty, &sbx, &reg);

        // 快路径 rpc.cancel 必须已立刻返回 cancelled=true
        let fast_out = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let fast_resp: Value = serde_json::from_str(fast_out.trim()).unwrap();
        assert_eq!(fast_resp["id"], Value::from(102));
        assert_eq!(fast_resp["ok"], Value::Bool(true));
        assert_eq!(fast_resp["result"]["cancelled"], Value::Bool(true));

        // 随后消费队列里的 job 101，必须立刻看到预置的取消信号并收敛为 cancelled=true
        let queued_job = job_rx.recv().expect("queued batch job");
        let job_res = dispatch_request_with_cancel(
            &queued_job.method,
            queued_job.params,
            &pty,
            &sbx,
            &reg,
            queued_job.cancel_flag,
        )
        .expect("cancelled job returns structured result");
        assert_eq!(job_res["cancelled"], Value::Bool(true));
        assert_eq!(job_res["results"][0]["ok"], Value::Bool(false));
        assert_eq!(job_res["results"][0]["cancelled"], Value::Bool(true));
        drop(queued_job._cancel_guard);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn lazy_pool_starts_with_zero_threads_and_oneshot_executes_inline() {
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        // 1) LazyRpcPool 构造后不预派生任何 OS 线程；仅在收到慢路径请求时按需派生
        let out_lazy = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_lazy = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_lazy)));
        let pty = Arc::new(test_pty());
        let sbx = Arc::new(test_sandbox());
        let reg = CancelRegistry::default();
        let mut pool = LazyRpcPool::new(
            writer_lazy.clone(),
            Arc::clone(&pty),
            Arc::clone(&sbx),
            reg.clone(),
            MAX_RPC_WORKERS,
        );
        assert_eq!(pool.spawned_workers, 0);

        let req_payload =
            b"{\"id\":1,\"method\":\"health.ping\"}\n{\"id\":2,\"method\":\"sandbox.probe\"}\n";
        run_ndjson_loop(
            BufReader::new(std::io::Cursor::new(&req_payload[..])),
            &writer_lazy,
            &mut pool,
            &pty,
            &sbx,
            &reg,
        );
        assert!(
            pool.spawned_workers >= 1 && pool.spawned_workers <= 2,
            "expected on-demand worker count 1..=2, got {}",
            pool.spawned_workers
        );
        let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < wait_deadline {
            let count = String::from_utf8_lossy(&out_lazy.lock().unwrap())
                .lines()
                .count();
            if count >= 2 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        pool.shutdown();
        let lazy_lines: Vec<Value> = String::from_utf8(out_lazy.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lazy_lines.len(), 2);
        assert!(lazy_lines.iter().all(|v| v["ok"] == Value::Bool(true)));

        // 2) InlineOneshotSink 同步在当前线程执行非取消请求（零额外线程）
        let out_one = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_one = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_one)));
        let mut inline_sink = InlineOneshotSink::new(
            writer_one.clone(),
            Arc::clone(&pty),
            Arc::clone(&sbx),
            reg.clone(),
        );
        run_ndjson_loop(
            BufReader::new(std::io::Cursor::new(&req_payload[..])),
            &writer_one,
            &mut inline_sink,
            &pty,
            &sbx,
            &reg,
        );
        assert!(inline_sink.cancel_pool.is_none());
        inline_sink.shutdown();
        let one_lines: Vec<Value> = String::from_utf8(out_one.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(one_lines.len(), 2);
        assert_eq!(one_lines[0]["id"], Value::from(1));
        assert_eq!(one_lines[1]["id"], Value::from(2));
        assert_eq!(one_lines[1]["ok"], Value::Bool(true));
    }

    #[test]
    fn oneshot_dispatches_cancellable_rpc_off_stdin_and_shutdown_skips_queued_jobs() {
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let tmp =
            std::env::temp_dir().join(format!("equaxis-oneshot-cxl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("a.txt"), "needle\n").unwrap();
        let cwd = tmp.to_string_lossy().into_owned();

        let pty = Arc::new(test_pty());
        let sbx = Arc::new(test_sandbox());
        let reg = CancelRegistry::default();
        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_bytes)));
        let mut inline_sink = InlineOneshotSink::new(
            writer.clone(),
            Arc::clone(&pty),
            Arc::clone(&sbx),
            reg.clone(),
        );

        let batch_req = serde_json::json!({
            "id": 10,
            "method": "fs.grepBatch",
            "params": {
                "root": cwd,
                "cancelId": "oneshot-cxl-1",
                "queries": [{ "id": "q1", "pattern": "needle", "literal": true }]
            }
        });
        let cancel_req = serde_json::json!({
            "id": 11,
            "method": "rpc.cancel",
            "params": { "cancelId": "oneshot-cxl-1" }
        });
        let payload = format!("{}\n{}\n", batch_req, cancel_req);
        run_ndjson_loop(
            BufReader::new(std::io::Cursor::new(payload.into_bytes())),
            &writer,
            &mut inline_sink,
            &pty,
            &sbx,
            &reg,
        );
        let spawned = inline_sink
            .cancel_pool
            .as_ref()
            .map(|p| p.spawned_workers)
            .unwrap_or(0);
        assert_eq!(
            spawned, 1,
            "oneshot must lazily spawn exactly 1 worker for cancellable RPC"
        );
        let cancel_out = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let responses: Vec<Value> = cancel_out
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert!(
            responses
                .iter()
                .any(|v| v["id"] == 11 && v["ok"] == Value::Bool(true)),
            "fast-path rpc.cancel must respond on stdin immediately, got: {:?}",
            responses
        );
        inline_sink.shutdown();

        // Now verify queued-job skipping when shutting_down is set before worker dequeues.
        let out_skip = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_skip = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_skip)));
        let reg_skip = CancelRegistry::default();
        let (cxl_flag, _cxl_guard) = reg_skip.register(Some("shutdown-cxl"));
        let mut pool = LazyRpcPool::new(
            writer_skip,
            Arc::clone(&pty),
            Arc::clone(&sbx),
            reg_skip.clone(),
            1,
        );
        {
            let rx_clone = Arc::clone(&pool.shared_rx);
            let rx_guard = rx_clone.lock().unwrap();
            let job1 = RpcJob {
                id: Value::from(201),
                method: "health.ping".to_string(),
                params: Value::Null,
                cancel_flag: None,
                _cancel_guard: None,
            };
            let job2 = RpcJob {
                id: Value::from(202),
                method: "sandbox.probe".to_string(),
                params: Value::Null,
                cancel_flag: None,
                _cancel_guard: None,
            };
            (&mut pool).submit(job1).expect("enqueue job1");
            (&mut pool).submit(job2).expect("enqueue job2");
            assert_eq!(pool.spawned_workers, 1);

            pool.shutting_down.store(true, Ordering::SeqCst);
            reg_skip.cancel_all();
            assert!(cxl_flag.unwrap().load(Ordering::SeqCst));
            pool.tx.take();
            drop(rx_guard);
        }
        pool.shutdown();
        assert!(
            out_skip.lock().unwrap().is_empty(),
            "queued jobs must be skipped during shutdown, got: {}",
            String::from_utf8_lossy(&out_skip.lock().unwrap())
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn git_stage_hunk_rpc_validates_params() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let err = dispatch_request("git.stageHunk", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(err.contains("Invalid params"));
    }

    #[test]
    fn oversized_ndjson_frame_is_rejected_without_corrupting_subsequent_frames() {
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = RpcWriter::from_writer(SharedBuf(Arc::clone(&out_bytes)));
        let pty = test_pty();
        let sbx = test_sandbox();
        let reg = CancelRegistry::default();
        let (job_tx, _rx) = mpsc::sync_channel::<RpcJob>(8);

        let oversized_with_id = format!(
            "{{\"id\":\"big-1\",\"method\":\"fs.write\",\"params\":{{\"content\":\"{}\"}}}}\n",
            "x".repeat(512)
        );
        let oversized_nested_id = format!(
            "{{\"params\":{{\"id\":999,\"blob\":\"{}\"}}}}\n",
            "y".repeat(512)
        );
        let oversized_garbage = format!("{}\n", "Z".repeat(512));
        let valid_after = "{\"id\":42,\"method\":\"health.ping\"}\n";
        let stream = format!(
            "{}{}{}{}",
            oversized_with_id, oversized_nested_id, oversized_garbage, valid_after
        );

        run_ndjson_loop_with_max_frame_bytes(
            BufReader::new(std::io::Cursor::new(stream.into_bytes())),
            &writer,
            &job_tx,
            &pty,
            &sbx,
            &reg,
            128,
        );

        let output = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let responses: Vec<Value> = output
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid JSON response"))
            .collect();
        assert_eq!(responses.len(), 2, "got responses: {:?}", responses);
        assert_eq!(responses[0]["id"], Value::String("big-1".to_string()));
        assert_eq!(responses[0]["ok"], Value::Bool(false));
        assert!(
            responses[0]["error"]
                .as_str()
                .unwrap_or("")
                .contains("exceeded 128 bytes limit"),
            "got error: {:?}",
            responses[0]["error"]
        );
        assert_eq!(responses[1]["id"], Value::from(42));
        assert_eq!(responses[1]["ok"], Value::Bool(true));
    }
}
