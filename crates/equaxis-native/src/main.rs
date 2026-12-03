mod fs_engine;
mod git_engine;
mod path_guard;
mod pty_engine;
mod windows_sandbox;

use pty_engine::{PtyEvent, PtyEventSink, PtyManager};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Stdout, Write};
use std::sync::{mpsc, Arc, Mutex};
use windows_sandbox::{SandboxEvent, SandboxEventSink, SandboxManager};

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
    stdout: Arc<Mutex<Stdout>>,
}

impl RpcWriter {
    fn new() -> Self {
        Self {
            stdout: Arc::new(Mutex::new(io::stdout())),
        }
    }

    fn send<T: Serialize>(&self, payload: &T) {
        let Ok(line) = serde_json::to_string(payload) else {
            return;
        };
        if let Ok(mut out) = self.stdout.lock() {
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

fn dispatch_request(
    method: &str,
    params: Value,
    pty: &PtyManager,
    sandbox: &SandboxManager,
) -> Result<Value, String> {
    match method {
        "health.ping" => Ok(serde_json::json!({
            "ok": true,
            "engine": "rust",
            "version": env!("CARGO_PKG_VERSION"),
        })),
        "fs.tree" => to_json(fs_engine::fs_tree(decode_params(params)?)?),
        "fs.search" => to_json(fs_engine::fs_search(decode_params(params)?)?),
        "fs.read" => to_json(fs_engine::fs_read(decode_params(params)?)?),
        "fs.write" => to_json(fs_engine::fs_write(decode_params(params)?)?),
        "git.status" => to_json(git_engine::git_status(decode_params(params)?)?),
        "git.diff" => to_json(git_engine::git_diff(decode_params(params)?)?),
        "git.worktrees" => to_json(git_engine::git_worktrees(decode_params(params)?)?),
        "git.worktree.create" => {
            to_json(git_engine::git_worktree_create(decode_params(params)?)?)
        }
        "git.worktree.remove" => {
            to_json(git_engine::git_worktree_remove(decode_params(params)?)?)
        }
        "git.discard" => to_json(git_engine::git_discard(decode_params(params)?)?),
        "pty.spawn" => to_json(pty.spawn(decode_params(params)?)?),
        "pty.write" => to_json(pty.write(decode_params(params)?)?),
        "pty.resize" => to_json(pty.resize(decode_params(params)?)?),
        "pty.kill" => to_json(pty.kill(decode_params(params)?)?),
        "sandbox.probe" => to_json(sandbox.probe(decode_params(params)?)),
        "sandbox.exec" => to_json(sandbox.exec(decode_params(params)?)?),
        "sandbox.kill" => to_json(sandbox.kill(decode_params(params)?)?),
        other => Err(format!("Unknown method: {}", other)),
    }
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

const MAX_RPC_WORKERS: usize = 24;
const MAX_RPC_QUEUE: usize = 256;

struct RpcJob {
    id: Value,
    method: String,
    params: Value,
}

fn spawn_rpc_worker_pool(
    writer: RpcWriter,
    pty: Arc<PtyManager>,
    sandbox: Arc<SandboxManager>,
) -> (
    mpsc::SyncSender<RpcJob>,
    Vec<std::thread::JoinHandle<()>>,
) {
    let (tx, rx) = mpsc::sync_channel::<RpcJob>(MAX_RPC_QUEUE);
    let shared_rx = Arc::new(Mutex::new(rx));
    let mut handles = Vec::with_capacity(MAX_RPC_WORKERS);

    for idx in 0..MAX_RPC_WORKERS {
        let rx_clone = Arc::clone(&shared_rx);
        let writer_clone = writer.clone();
        let pty_clone = Arc::clone(&pty);
        let sandbox_clone = Arc::clone(&sandbox);
        if let Ok(handle) = std::thread::Builder::new()
            .name(format!("rpc-worker-{}", idx))
            .spawn(move || loop {
                let job = {
                    let Ok(guard) = rx_clone.lock() else {
                        break;
                    };
                    match guard.recv() {
                        Ok(j) => j,
                        Err(_) => break,
                    }
                };
                let res = dispatch_request(&job.method, job.params, &pty_clone, &sandbox_clone);
                respond_with_result(&writer_clone, job.id, res);
            })
        {
            handles.push(handle);
        }
    }

    (tx, handles)
}

fn main() {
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

    let (job_tx, workers) =
        spawn_rpc_worker_pool(writer.clone(), Arc::clone(&pty), Arc::clone(&sandbox));

    let stdin = io::stdin();
    let reader = BufReader::new(stdin.lock());

    for line_res in reader.lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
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
                eprintln!("[equaxis-native] ignoring malformed NDJSON line: {}", parse_err);
                continue;
            }
        };

        // 仅将无阻塞快路径保留在主循环：health.ping、无阻塞有界入队的 pty.write、以及立即杀作业的 sandbox.kill；
        // 其余阻塞/重负载 RPC 全部进入有界线程池，既防止死锁也避免无上限创建线程。
        if matches!(req.method.as_str(), "health.ping" | "pty.write" | "sandbox.kill") {
            let res = dispatch_request(&req.method, req.params, &pty, &sandbox);
            respond_with_result(&writer, req.id, res);
            continue;
        }

        match job_tx.try_send(RpcJob {
            id: req.id,
            method: req.method,
            params: req.params,
        }) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(job)) => {
                respond_with_result(
                    &writer,
                    job.id,
                    Err("Native RPC worker queue full (backpressure)".to_string()),
                );
            }
            Err(mpsc::TrySendError::Disconnected(job)) => {
                respond_with_result(
                    &writer,
                    job.id,
                    Err("Native RPC worker pool stopped".to_string()),
                );
            }
        }
    }

    // 父进程关闭 stdin 时先终止在途 PTY 与沙箱作业，再退出并等待有限线程池排空。
    pty.kill_all();
    sandbox.kill_all();
    drop(job_tx);

    for handle in workers {
        let _ = handle.join();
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
        let val = dispatch_request("sandbox.probe", Value::Null, &pty, &sbx)
            .expect("sandbox.probe ok");
        assert_eq!(val["engine"].is_string(), true);
        assert_eq!(val["supported"], Value::Bool(cfg!(windows)));
        assert_eq!(val["kernelIsolated"], Value::Bool(cfg!(windows)));
    }

    #[test]
    fn unknown_method_and_bad_params_return_clean_errors() {
        let pty = test_pty();
        let sbx = test_sandbox();
        let err = dispatch_request("nope.method", Value::Null, &pty, &sbx).unwrap_err();
        assert!(err.contains("Unknown method"));

        let bad_params = dispatch_request("fs.read", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_params.contains("Invalid params"));

        let bad_write = dispatch_request("fs.write", serde_json::json!({}), &pty, &sbx).unwrap_err();
        assert!(bad_write.contains("Invalid params"));
    }
}
