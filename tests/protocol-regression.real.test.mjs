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

function waitForPort(port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error("adapter port never opened"));
        else setTimeout(attempt, 250);
      });
    };
    attempt();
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
  const port = 42000 + Math.floor(Math.random() * 10000);
  // debugpy.adapter is a TCP server, not a stdio process; the equaxis
  // protocol transport connects to it over a socket.
  const adapter = spawn(resolveDapPython(), ["-m", "debugpy.adapter", "--port", String(port), "--host", "127.0.0.1"], { stdio: "ignore", detached: true });
  let handle = null;
  t.after(() => {
    handle?.close();
    try { killProcessTree(adapter.pid); } catch { /* catch-ok: debugpy 子进程在异常路径下可能已提前退出 */ }
    // let the debuggee exit and release the directory before cleanup
    return new Promise((resolve) => setTimeout(() => {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* catch-ok: Windows 句柄延迟释放时忽略临时目录清理错误 */ }
      resolve();
    }, 500));
  });
  // 仅在内核尚未 listen 返回 ECONNREFUSED 时重试同一真实客户端连接，绝不发一次性探测连接以免 debugpy 误判重置会话
  async function connectWithRetry(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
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
        throw outcome.error;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  try {
    handle = await connectWithRetry();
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
    handle?.close();
    try { adapter.kill(); } catch { /* catch-ok: 适配器进程可能已在超时或握手失败前终止 */ }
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