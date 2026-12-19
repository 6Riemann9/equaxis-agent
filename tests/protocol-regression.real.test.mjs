// Real adapter regression: talks to actual debugpy (DAP) and, when
// available, typescript-language-server (LSP) through the stdio transport.
// LSP is skipped (not failed) when the binary is not installed.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { killProcessTree } from "#sandbox/process-tree";
import { connectProtocolSocket, spawnProtocolProcess } from "../src/protocol-transport.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
/** Memoised: the probe spawns a process, so it runs once per suite. */
let cachedDapPython;

/** 向操作系统动态申请当前未被占用且不在 Windows ExcludedPortRange 内的 127.0.0.1 临时空闲端口 */
function reserveEphemeralPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function frame(payload) {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function nextSeq() { return ++seq; }
let seq = 0;

function request(transport, command, arguments_) {
  return new Promise((resolve, reject) => {
    const id = nextSeq();
    const timer = setTimeout(() => reject(new Error(`DAP ${command} timed out`)), 15000);
    const onMessage = (frame) => {
      if (frame.type === "response" && frame.request_seq === id) {
        clearTimeout(timer);
        transport.removeMessageListener?.(onMessage);
        resolve(frame);
      }
    };
    transport.onMessage(onMessage);
    transport.send(frame({ seq: id, type: "request", command, arguments: arguments_ ?? {} }));
  });
}

function lspRequest(transport, method, params) {
  return new Promise((resolve, reject) => {
    const id = nextSeq();
    const timer = setTimeout(() => reject(new Error(`LSP ${method} timed out`)), 15000);
    const onMessage = (frame) => {
      if (frame.id === id && (frame.result !== undefined || frame.error !== undefined)) {
        clearTimeout(timer);
        resolve(frame);
      }
    };
    transport.onMessage(onMessage);
    transport.send(frame({ jsonrpc: "2.0", id, method, params: params ?? null }));
  });
}

function dapAvailable() {
  // Import probe: `debugpy.adapter --version` is a usage error (exit 2) even
  // when installed, and spawnSync.error is only set when the process cannot
  // spawn — so a status-agnostic probe wrongly reports "available" when the
  // module is missing. Importing the module is the reliable check.
  return resolveDapPython() !== null;
}

/**
 * Find an interpreter that actually has debugpy, in the order the product
 * itself resolves it: the configured adapter command, the project venv, the
 * managed DAP venv, then the system python. Hardcoding "python" skipped this
 * real integration test on hosts where debugpy lives in a venv — the adapter
 * works there, the test just never looked.
 */
function resolveDapPython() {
  if (cachedDapPython !== undefined) return cachedDapPython;
  const candidates = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, ".pi", "equaxis.json"), "utf8"));
    const configured = cfg?.protocols?.dap?.command;
    if (configured) candidates.push(configured);
  } catch {
    // no project config: fall through to the well-known locations
  }
  candidates.push(
    path.join(projectRoot, ".venv", "bin", "python"),
    path.join(os.homedir(), ".equaxis", "venvs", "dap", "bin", "python"),
    "python"
  );
  for (const candidate of candidates) {
    if (candidate !== "python" && !fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "import debugpy.adapter"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (probe.status === 0) {
      cachedDapPython = candidate;
      return candidate;
    }
  }
  cachedDapPython = null;
  return null;
}

test("real debugpy adapter (TCP) initializes and launches a fixture", { skip: dapAvailable() ? false : "debugpy not installed" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-dap-real-"));
  const program = path.join(root, "fixture.py");
  fs.writeFileSync(program, "print(42)\n", "utf8");

  let adapter = null;
  let handle = null;
  const cleanupAdapter = () => {
    handle?.close();
    handle = null;
    if (adapter?.pid) {
      try { killProcessTree(adapter.pid); } catch { /* catch-ok: debugpy 子进程在异常路径下可能已提前退出 */ }
    }
    adapter = null;
  };
  t.after(() => {
    cleanupAdapter();
    // let the debuggee exit and release the directory before cleanup
    return new Promise((resolve) => setTimeout(() => {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* catch-ok: Windows 句柄延迟释放时忽略临时目录清理错误 */ }
      resolve();
    }, 500));
  });

  // 仅在内核尚未 listen 返回 ECONNREFUSED 时重试同一真实客户端连接，绝不发一次性探测连接以免 debugpy 误判重置会话；
  // 同步监听子进程提前退出与 stderr，消除 Windows 随机端口冲突与 Defender 冷启动超时引发的假阴性。
  async function startAndConnectAdapter(maxAttempts = 2) {
    let lastError = null;
    const connectTimeoutMs = process.platform === "win32" ? 25_000 : 12_000;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const port = await reserveEphemeralPort();
      const stderrChunks = [];
      let exitedCode = null;
      let exitedSignal = null;
      let spawnErr = null;
      const proc = spawn(
        resolveDapPython(),
        ["-m", "debugpy.adapter", "--port", String(port), "--host", "127.0.0.1"],
        { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
      );
      adapter = proc;
      proc.stderr?.on("data", (chunk) => {
        if (stderrChunks.length < 32) stderrChunks.push(String(chunk));
      });
      proc.once("error", (err) => {
        spawnErr = err;
      });
      proc.once("exit", (code, signal) => {
        exitedCode = code;
        exitedSignal = signal;
      });

      const deadline = Date.now() + connectTimeoutMs;
      while (true) {
        if (spawnErr) {
          lastError = spawnErr;
          break;
        }
        if (exitedCode !== null || exitedSignal !== null) {
          const detail = stderrChunks.join("").trim().slice(0, 400);
          lastError = new Error(
            `debugpy.adapter exited early (code=${exitedCode}, signal=${exitedSignal}, port=${port})${detail ? `: ${detail}` : ""}`
          );
          break;
        }
        const candidate = connectProtocolSocket("127.0.0.1", port);
        const outcome = await new Promise((resolve) => {
          const onConnect = () => {
            candidate.socket.off("error", onError);
            resolve({ ok: true, candidate });
          };
          const onError = (err) => {
            candidate.socket.off("connect", onConnect);
            candidate.close();
            resolve({ ok: false, error: err });
          };
          candidate.socket.once("connect", onConnect);
          candidate.socket.once("error", onError);
        });
        if (outcome.ok) return outcome.candidate;
        if (outcome.error?.code !== "ECONNREFUSED" || Date.now() >= deadline) {
          const detail = stderrChunks.join("").trim().slice(0, 400);
          lastError = detail
            ? new Error(`${outcome.error?.message ?? outcome.error} (port=${port}, stderr=${detail})`)
            : outcome.error;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      cleanupAdapter();
    }
    throw lastError ?? new Error("Failed to connect to debugpy.adapter");
  }

  try {
    handle = await startAndConnectAdapter();
    const init = await request(handle.transport, "initialize", {
      adapterID: "python", clientID: "equaxis-test", clientName: "equaxis-test",
      pathFormat: "path", linesStartAt1: true, columnsStartAt1: true
    });
    assert.equal(init.success, true, "initialize should succeed");
    assert.ok(init.body?.supportsConfigurationDoneRequest !== undefined);
    const launch = await request(handle.transport, "launch", { program, cwd: root, console: "internalConsole", noDebug: true });
    assert.equal(launch.success, true, "launch should succeed for a runnable fixture");
    assert.equal(launch.command, "launch");
  } catch (error) {
    cleanupAdapter();
    throw error;
  }
});

import { fileURLToPath, pathToFileURL } from "node:url";
const lspCli = fileURLToPath(new URL("../node_modules/typescript-language-server/lib/cli.mjs", import.meta.url));
const lspProbe = spawnSync(process.execPath, [lspCli, "--version"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
const lspAvailable = lspProbe.error === undefined;

test("real typescript-language-server initializes and opens a document", { skip: lspAvailable ? false : "typescript-language-server not installed (npm i -g typescript-language-server)" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lsp-real-"));
  const file = path.join(root, "sample.ts");
  fs.writeFileSync(file, "export const value = 1;\n", "utf8");
  const handle = spawnProtocolProcess(process.execPath, [lspCli, "--stdio"], { cwd: root });
  t.after(() => {
    try { handle.close(); } catch { /* catch-ok: transport 在失败测试中可能尚未完全就绪或已关闭 */ }
    if (handle.process?.pid) { try { killProcessTree(handle.process.pid); } catch { /* catch-ok: LSP 进程树已退出时忽略 */ } }
    return new Promise((resolve) => setTimeout(() => {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* catch-ok: Windows 临时目录锁释放延迟时跳过 */ }
      resolve();
    }, 300));
  });

  const init = await lspRequest(handle.transport, "initialize", { rootUri: pathToFileURL(root).href, capabilities: {}, processId: null });
  assert.equal(init.error, undefined, "LSP initialize should succeed");
  assert.ok(init.result?.capabilities?.textDocumentSync !== undefined);
  handle.transport.send(frame({ jsonrpc: "2.0", method: "initialized", params: {} }));

  // didOpen is a notification; prove the server is alive by sending it and
  // then a real request (shutdown) that must be answered.
  handle.transport.send(frame({
    jsonrpc: "2.0", method: "textDocument/didOpen",
    params: { textDocument: { uri: pathToFileURL(file).href, languageId: "typescript", version: 1, text: fs.readFileSync(file, "utf8") } }
  }));
  const shutdown = await lspRequest(handle.transport, "shutdown", null);
  assert.equal(shutdown.error, undefined, "LSP shutdown should succeed after didOpen");
});