import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";
import { DapClient } from "../src/dap-client.mjs";
import { LspClient } from "../src/lsp-client.mjs";
import { spawnProtocolProcess, createStdioTransport, resolveProtocolCommand } from "../src/protocol-transport.mjs";

function frame(payload) {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

test("parses partial and concatenated Content-Length frames", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const transport = createStdioTransport({ input, output, error });
  const messages = [];
  transport.onMessage((message) => messages.push(message));

  const bytes = Buffer.from(frame({ id: 1, ok: true }) + frame({ id: 2, ok: "yes" }));
  output.write(bytes.subarray(0, 11));
  assert.deepEqual(messages, []);
  output.write(bytes.subarray(11, 29));
  assert.deepEqual(messages, []);
  output.write(bytes.subarray(29));

  assert.deepEqual(messages, [{ id: 1, ok: true }, { id: 2, ok: "yes" }]);
  assert.equal(transport.bufferedBytes, 0);
  transport.close();
});

test("reports malformed frames and stderr without throwing", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const transport = createStdioTransport({ input, output, error });
  const errors = [];
  transport.onError((value) => errors.push(value.message));

  output.write("Content-Length: nope\r\n\r\n{}");
  error.write("language server warning\n");

  assert.match(errors[0], /valid Content-Length/);
  assert.equal(errors[1], "language server warning");
  transport.close();
});

test("spawns a real stdio protocol process and closes it", async () => {
  const childScript = [
    "let data = Buffer.alloc(0);",
    "process.stdin.on('data', chunk => {",
    "  data = Buffer.concat([data, chunk]);",
    "  const marker = data.indexOf(Buffer.from('\\r\\n\\r\\n'));",
    "  if (marker < 0) return;",
    "  const headers = data.subarray(0, marker).toString();",
    "  const length = Number(headers.match(/Content-Length: (\\d+)/i)[1]);",
    "  const start = marker + 4;",
    "  if (data.length < start + length) return;",
    "  const request = JSON.parse(data.subarray(start, start + length).toString());",
    "  const body = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } });",
    "  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);",
    "  data = data.subarray(start + length);",
    "});"
  ].join("\n");
  const handle = spawnProtocolProcess(process.execPath, ["-e", childScript]);
  const response = new Promise((resolve, reject) => {
    handle.transport.onMessage(resolve);
    handle.transport.onError(reject);
  });

  handle.transport.send(frame({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }));
  const message = await Promise.race([
    response,
    new Promise((_, reject) => setTimeout(() => reject(new Error("protocol process timed out")), 5000))
  ]);
  assert.deepEqual(message, { jsonrpc: "2.0", id: 7, result: { ok: true } });
  handle.close();
  assert.equal(handle.process.killed, true);
});

test("resolveProtocolCommand resolves local typescript-language-server and Windows PATHEXT .cmd shims", () => {
  const tsInv = resolveProtocolCommand("typescript-language-server", ["--stdio"], {
    platform: "win32",
    nodeExecPath: "C:\\Node\\node.exe"
  });
  assert.equal(tsInv.kind, "node-cli");
  assert.equal(tsInv.command, "C:\\Node\\node.exe");
  assert.match(tsInv.args[0], /typescript-language-server[\\/]lib[\\/]cli\.mjs$/);
  assert.equal(tsInv.args[1], "--stdio");
  assert.equal(tsInv.envPatch.ELECTRON_RUN_AS_NODE, "1");

  const fakeCmdPath = "C:\\fake-bin\\custom-lsp.cmd";
  const fakeShPath = "C:\\fake-bin\\custom-lsp";
  const cmdInv = resolveProtocolCommand("custom-lsp", ["--stdio"], {
    platform: "win32",
    resolveLocalTsLsp: false,
    env: {
      PATH: "C:\\fake-bin",
      PATHEXT: ".EXE;.CMD;.BAT",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe"
    },
    existsSyncImpl: (target) => target === fakeCmdPath || target === fakeShPath
  });
  assert.equal(cmdInv.kind, "cmd");
  assert.equal(cmdInv.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(cmdInv.windowsVerbatimArguments, true);
  assert.ok(cmdInv.args.some((a) => a.includes(fakeCmdPath)));
});

test("spawnProtocolProcess fails fast (< 1.5s) on ENOENT without waiting for 15s request timeout", async () => {
  const missingCmd = "equaxis-missing-protocol-adapter-xyz-999";

  const lspHandle = spawnProtocolProcess(missingCmd, ["--stdio"]);
  const lspClient = new LspClient(lspHandle.transport, { requestTimeoutMs: 15_000 });
  const t0 = Date.now();
  await assert.rejects(() => lspClient.initialize(), /LSP transport closed/);
  assert.ok(Date.now() - t0 < 1500, "LSP initialize must fail fast when process ENOENT");
  lspHandle.close();

  const dapHandle = spawnProtocolProcess(missingCmd, []);
  const dapClient = new DapClient(dapHandle.transport, { requestTimeoutMs: 15_000 });
  const t1 = Date.now();
  await assert.rejects(() => dapClient.initialize(), /DAP transport closed/);
  assert.ok(Date.now() - t1 < 1500, "DAP initialize must fail fast when process ENOENT");
  dapHandle.close();
});

test("frame parser handles mixed LF (\\n\\n) followed by CRLF (\\r\\n\\r\\n) frames and caps malformed headers", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const transport = createStdioTransport({ input, output, error });
  const messages = [];
  const errors = [];
  transport.onMessage((m) => messages.push(m));
  transport.onError((e) => errors.push(e.message));

  const body1 = JSON.stringify({ id: 1, style: "lf" });
  const body2 = JSON.stringify({ id: 2, style: "crlf" });
  const mixed =
    `Content-Length: ${Buffer.byteLength(body1, "utf8")}\n\n${body1}` +
    `Content-Length: ${Buffer.byteLength(body2, "utf8")}\r\n\r\n${body2}`;
  output.write(mixed);

  assert.deepEqual(messages, [{ id: 1, style: "lf" }, { id: 2, style: "crlf" }]);
  assert.equal(transport.bufferedBytes, 0);

  // Oversize stream without header delimiter emits error and clears buffer instead of leaking memory
  output.write("X".repeat(70 * 1024));
  assert.ok(errors.some((msg) => /header exceeds/i.test(msg)));
  assert.equal(transport.bufferedBytes, 0);

  // Oversize header terminated by \r\n\r\n in the same chunk also enforces MAX_HEADER_BYTES
  errors.length = 0;
  output.write("X".repeat(70 * 1024) + "\r\n\r\n{}");
  assert.ok(errors.some((msg) => /header exceeds/i.test(msg)));
  assert.equal(transport.bufferedBytes, 0);
  transport.close();
});

test("spawnProtocolProcess.close terminates grandchild process tree without leaving orphans", async () => {
  const spawnerScript = [
    "const { spawn } = require('node:child_process');",
    "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });",
    "const body = JSON.stringify({ grandchildPid: gc.pid });",
    "process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);",
    "setTimeout(() => {}, 30000);"
  ].join("\n");
  const handle = spawnProtocolProcess(process.execPath, ["-e", spawnerScript]);
  const msg = await Promise.race([
    new Promise((resolve, reject) => {
      handle.transport.onMessage(resolve);
      handle.transport.onError(reject);
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for grandchild pid")), 5000))
  ]);
  const gcPid = msg.grandchildPid;
  assert.ok(Number.isInteger(gcPid) && gcPid > 0);
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(isAlive(gcPid), true, "grandchild should be alive before close()");

  handle.close();
  assert.equal(handle.process.killed, true);

  // Allow OS a brief window to reap the process entry
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isAlive(gcPid)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const gcStillAlive = isAlive(gcPid);
  if (gcStillAlive) {
    try { process.kill(gcPid, "SIGKILL"); } catch { /* catch-ok: cleanup fallback */ }
  }
  assert.equal(gcStillAlive, false, "grandchild process must be terminated when protocol process closes");
});

