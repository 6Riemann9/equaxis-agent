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
