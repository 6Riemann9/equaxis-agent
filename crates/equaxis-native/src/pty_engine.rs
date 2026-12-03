use crate::path_guard;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnParams {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub shell: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnResult {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyWriteParams {
    pub id: String,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyResizeParams {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyKillParams {
    pub id: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyDataPayload {
    pub id: String,
    pub data_base64: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitPayload {
    pub id: String,
    pub code: Option<u32>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PtyOkResult {
    pub ok: bool,
}

#[derive(Debug, Clone)]
pub enum PtyEvent {
    Data(PtyDataPayload),
    Exit(PtyExitPayload),
}

pub type PtyEventSink = Arc<dyn Fn(PtyEvent) + Send + Sync>;

const PTY_WRITE_QUEUE_CAPACITY: usize = 256;
const PTY_DRAIN_IDLE_MS: u64 = 35;
const PTY_DRAIN_MAX_WAIT_MS: u64 = 250;

struct PtySession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    write_tx: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    killed: AtomicBool,
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<PtySession>>>>,
    sink: PtyEventSink,
}

fn command_exists_in_path(exe_name: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return true;
        }
    }
    false
}

fn resolve_shell(requested: Option<&str>) -> Result<String, String> {
    if let Some(raw) = requested {
        let trimmed = raw.trim();
        if trimmed.contains('\0') {
            return Err("Shell path contains invalid NUL byte".to_string());
        }
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    #[cfg(windows)]
    {
        if command_exists_in_path("pwsh.exe") {
            return Ok("pwsh.exe".to_string());
        }
        if command_exists_in_path("powershell.exe") {
            return Ok("powershell.exe".to_string());
        }
        if let Ok(comspec) = std::env::var("COMSPEC") {
            if !comspec.trim().is_empty() {
                return Ok(comspec);
            }
        }
        Ok("cmd.exe".to_string())
    }

    #[cfg(not(windows))]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            if !shell.trim().is_empty() {
                return Ok(shell);
            }
        }
        if std::path::Path::new("/bin/bash").exists() {
            Ok("/bin/bash".to_string())
        } else {
            Ok("/bin/sh".to_string())
        }
    }
}

impl PtyManager {
    pub fn new(sink: PtyEventSink) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            sink,
        }
    }

    /// Spawn a ConPTY / POSIX PTY session and start background stdout/exit streaming.
    pub fn spawn(&self, params: PtySpawnParams) -> Result<PtySpawnResult, String> {
        let canon_cwd = path_guard::validate_root_dir(&params.cwd)?;
        let shell = resolve_shell(params.shell.as_deref())?;
        let cols = params.cols.clamp(2, 1000);
        let rows = params.rows.clamp(2, 500);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.cwd(&canon_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell '{}': {}", shell, e))?;

        // Drop slave handle in parent immediately so EOF propagates when child exits.
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to acquire PTY writer: {}", e))?;

        let (write_tx, write_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_WRITE_QUEUE_CAPACITY);

        let id = Uuid::new_v4().to_string();
        let session = Arc::new(PtySession {
            master: Mutex::new(pair.master),
            write_tx: Mutex::new(Some(write_tx)),
            killer: Mutex::new(killer),
            killed: AtomicBool::new(false),
        });

        let id_writer = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-write-{}", &id_writer[..8]))
            .spawn(move || {
                while let Ok(bytes) = write_rx.recv() {
                    if writer.write_all(&bytes).is_err() {
                        break;
                    }
                    // 仅在队列暂空时 flush，避免连击/粘贴期间频繁阻塞
                    if writer.flush().is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn PTY writer thread: {}", e))?;

        {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard.insert(id.clone(), Arc::clone(&session));
        }

        let (exit_tx, exit_rx) = mpsc::sync_channel::<Option<u32>>(1);
        let chunk_seq = Arc::new(AtomicU64::new(0));
        let reader_done = Arc::new(AtomicBool::new(false));

        // 进程退出后先排空读侧剩余输出窗口再移除会话，防止 ConPTY 截断尾部字节并避免永久阻塞
        let sessions_waiter = Arc::clone(&self.sessions);
        let session_waiter = Arc::clone(&session);
        let chunk_seq_waiter = Arc::clone(&chunk_seq);
        let reader_done_waiter = Arc::clone(&reader_done);
        let id_waiter = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-wait-{}", &id_waiter[..8]))
            .spawn(move || {
                let code = child.wait().ok().map(|s| s.exit_code());
                if let Ok(mut tx_guard) = session_waiter.write_tx.lock() {
                    *tx_guard = None;
                }

                let drain_start = Instant::now();
                let mut last_seq = chunk_seq_waiter.load(Ordering::Acquire);
                let mut last_change = Instant::now();
                while drain_start.elapsed() < Duration::from_millis(PTY_DRAIN_MAX_WAIT_MS) {
                    if reader_done_waiter.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                    let cur_seq = chunk_seq_waiter.load(Ordering::Acquire);
                    if cur_seq != last_seq {
                        last_seq = cur_seq;
                        last_change = Instant::now();
                    } else if last_change.elapsed() >= Duration::from_millis(PTY_DRAIN_IDLE_MS) {
                        break;
                    }
                }

                drop(session_waiter);
                if let Ok(mut guard) = sessions_waiter.lock() {
                    guard.remove(&id_waiter);
                }
                let _ = exit_tx.send(code);
            })
            .map_err(|e| format!("Failed to spawn PTY waiter thread: {}", e))?;

        // 读线程：将 PTY 输出分片编码为 base64 `pty.data` 事件，EOF 后发送 `pty.exit`
        let sink_reader = Arc::clone(&self.sink);
        let chunk_seq_reader = Arc::clone(&chunk_seq);
        let reader_done_reader = Arc::clone(&reader_done);
        let id_reader = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-read-{}", &id_reader[..8]))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            chunk_seq_reader.fetch_add(1, Ordering::Release);
                            let encoded = STANDARD.encode(&buf[..n]);
                            (sink_reader)(PtyEvent::Data(PtyDataPayload {
                                id: id_reader.clone(),
                                data_base64: encoded,
                            }));
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                reader_done_reader.store(true, Ordering::Release);

                let code = exit_rx
                    .recv_timeout(Duration::from_secs(2))
                    .ok()
                    .flatten();
                (sink_reader)(PtyEvent::Exit(PtyExitPayload {
                    id: id_reader,
                    code,
                }));
            })
            .map_err(|e| format!("Failed to spawn PTY reader thread: {}", e))?;

        Ok(PtySpawnResult {
            id,
            shell,
            cwd: canon_cwd.to_string_lossy().into_owned(),
            cols,
            rows,
        })
    }

    /// 将 base64 数据入队写入活跃 PTY 的独立写通道，避免阻塞主 RPC 分发线程并施加有界背压。
    pub fn write(&self, params: PtyWriteParams) -> Result<PtyOkResult, String> {
        let bytes = STANDARD
            .decode(params.data_base64.as_bytes())
            .map_err(|e| format!("Invalid base64 data: {}", e))?;

        let session = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard
                .get(&params.id)
                .cloned()
                .ok_or_else(|| format!("PTY session not found: {}", params.id))?
        };

        let tx = {
            let guard = session
                .write_tx
                .lock()
                .map_err(|_| "PTY write queue lock poisoned".to_string())?;
            guard
                .clone()
                .ok_or_else(|| format!("PTY write channel closed for '{}'", params.id))?
        };

        match tx.try_send(bytes) {
            Ok(()) => Ok(PtyOkResult { ok: true }),
            Err(mpsc::TrySendError::Full(_)) => Err(format!(
                "PTY write backpressure limit exceeded for '{}'",
                params.id
            )),
            Err(mpsc::TrySendError::Disconnected(_)) => {
                Err(format!("Failed to write to PTY '{}': closed", params.id))
            }
        }
    }

    /// Resize an active PTY session.
    pub fn resize(&self, params: PtyResizeParams) -> Result<PtyOkResult, String> {
        let cols = params.cols.clamp(2, 1000);
        let rows = params.rows.clamp(2, 500);

        let session = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard
                .get(&params.id)
                .cloned()
                .ok_or_else(|| format!("PTY session not found: {}", params.id))?
        };

        let master = session
            .master
            .lock()
            .map_err(|_| "PTY master lock poisoned".to_string())?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize PTY '{}': {}", params.id, e))?;

        Ok(PtyOkResult { ok: true })
    }

    /// Kill an active PTY session.
    pub fn kill(&self, params: PtyKillParams) -> Result<PtyOkResult, String> {
        let session = {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "PTY session table poisoned".to_string())?;
            guard.remove(&params.id)
        };

        let Some(session) = session else {
            return Ok(PtyOkResult { ok: true });
        };

        if let Ok(mut tx_guard) = session.write_tx.lock() {
            *tx_guard = None;
        }
        if !session.killed.swap(true, Ordering::SeqCst) {
            if let Ok(mut killer) = session.killer.lock() {
                let _ = killer.kill();
            }
        }

        Ok(PtyOkResult { ok: true })
    }

    /// Terminate all active PTY sessions (invoked on stdin EOF to prevent orphan processes).
    pub fn kill_all(&self) {
        let drained: Vec<(String, Arc<PtySession>)> = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            guard.drain().collect()
        };

        for (_, session) in drained {
            if let Ok(mut tx_guard) = session.write_tx.lock() {
                *tx_guard = None;
            }
            if !session.killed.swap(true, Ordering::SeqCst) {
                if let Ok(mut killer) = session.killer.lock() {
                    let _ = killer.kill();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pty_loopback_write_resize_and_exit() {
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);

        let cwd = std::env::temp_dir();
        #[cfg(windows)]
        let shell = Some("cmd.exe".to_string());
        #[cfg(not(windows))]
        let shell = Some("/bin/sh".to_string());

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: cwd.to_string_lossy().into_owned(),
                cols: 80,
                rows: 24,
                shell,
            })
            .expect("spawn pty");

        let marker = "EQUAXIS_PTY_LOOPBACK_OK_9472";
        #[cfg(windows)]
        let cmd_text = format!("echo {}\r\nexit\r\n", marker);
        #[cfg(not(windows))]
        let cmd_text = format!("echo {}\nexit\n", marker);

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut collected = Vec::<u8>::new();
        let mut saw_exit = false;
        let mut sent_command = false;
        let mut replied_dsr = false;

        // On Windows ConPTY (PSEUDOCONSOLE_INHERIT_CURSOR), OpenConsole emits `\x1b[6n` on startup
        // and expects a Cursor Position Report (`\x1b[1;1R`) from the terminal emulator before
        // running shell input. Give ConPTY a short window to emit DSR, then send the test command.
        #[cfg(not(windows))]
        {
            manager
                .resize(PtyResizeParams {
                    id: spawned.id.clone(),
                    cols: 100,
                    rows: 30,
                })
                .expect("resize pty");
            manager
                .write(PtyWriteParams {
                    id: spawned.id.clone(),
                    data_base64: STANDARD.encode(cmd_text.as_bytes()),
                })
                .expect("write pty");
            sent_command = true;
        }

        let command_send_at = Instant::now() + Duration::from_millis(400);

        while Instant::now() < deadline {
            if !sent_command && (replied_dsr || Instant::now() >= command_send_at) {
                manager
                    .resize(PtyResizeParams {
                        id: spawned.id.clone(),
                        cols: 100,
                        rows: 30,
                    })
                    .expect("resize pty");
                manager
                    .write(PtyWriteParams {
                        id: spawned.id.clone(),
                        data_base64: STANDARD.encode(cmd_text.as_bytes()),
                    })
                    .expect("write pty");
                sent_command = true;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(PtyEvent::Data(payload)) => {
                    assert_eq!(payload.id, spawned.id);
                    let bytes = STANDARD.decode(payload.data_base64.as_bytes()).unwrap();
                    collected.extend_from_slice(&bytes);

                    if !replied_dsr && collected.windows(4).any(|w| w == b"\x1b[6n") {
                        replied_dsr = true;
                        let _ = manager.write(PtyWriteParams {
                            id: spawned.id.clone(),
                            data_base64: STANDARD.encode(b"\x1b[1;1R"),
                        });
                    }
                }
                Ok(PtyEvent::Exit(payload)) => {
                    assert_eq!(payload.id, spawned.id);
                    saw_exit = true;
                    break;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        let output_str = String::from_utf8_lossy(&collected);
        assert!(
            output_str.contains(marker),
            "expected marker '{}' in PTY output, got: {:?}",
            marker,
            output_str
        );
        assert!(saw_exit, "expected pty.exit event");
    }

    #[test]
    fn pty_kill_all_terminates_active_session_cleanly() {
        let (tx, rx) = mpsc::channel::<PtyEvent>();
        let sink: PtyEventSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        let manager = PtyManager::new(sink);

        #[cfg(windows)]
        let shell = Some("cmd.exe".to_string());
        #[cfg(not(windows))]
        let shell = Some("/bin/sh".to_string());

        let spawned = manager
            .spawn(PtySpawnParams {
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                cols: 80,
                rows: 24,
                shell,
            })
            .expect("spawn pty");

        manager.kill_all();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut saw_exit = false;
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(PtyEvent::Exit(payload)) if payload.id == spawned.id => {
                    saw_exit = true;
                    break;
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        assert!(saw_exit, "expected pty.exit after kill_all()");
    }

    #[test]
    fn pty_write_enforces_bounded_backpressure() {
        let sink: PtyEventSink = Arc::new(|_| {});
        let manager = PtyManager::new(sink);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");

        let mut cmd = CommandBuilder::new(resolve_shell(None).unwrap());
        cmd.cwd(std::env::temp_dir());
        let mut child = pair.slave.spawn_command(cmd).expect("spawn dummy child");
        let killer = child.clone_killer();
        let (tx, _rx_kept_unread) = mpsc::sync_channel::<Vec<u8>>(2);
        let id = "test-backpressure-pty".to_string();

        {
            let mut guard = manager.sessions.lock().unwrap();
            guard.insert(
                id.clone(),
                Arc::new(PtySession {
                    master: Mutex::new(pair.master),
                    write_tx: Mutex::new(Some(tx)),
                    killer: Mutex::new(killer),
                    killed: AtomicBool::new(false),
                }),
            );
        }

        let payload = STANDARD.encode(b"a");
        assert!(manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload.clone(),
            })
            .is_ok());
        assert!(manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload.clone(),
            })
            .is_ok());
        let err = manager
            .write(PtyWriteParams {
                id: id.clone(),
                data_base64: payload,
            })
            .expect_err("3rd enqueue into capacity-2 queue must return backpressure error");
        assert!(err.to_lowercase().contains("backpressure"));

        let _ = manager.kill(PtyKillParams { id });
        let _ = child.wait();
    }
}
