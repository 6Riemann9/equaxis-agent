import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-pi-rpc-transport-${process.pid}-`)
);

after(() => {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

await build({
  entryPoints: [
    "pi-rpc-transport.ts",
    "hub-daemon-client.ts",
    "acp-adapter.ts"
  ].map((file) => path.join(desktopRoot, "src", "main", file)),
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});

const loadBuilt = (name) =>
  import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);

const [{ ManagedPiRpcClient }, { HubDaemonClient }, { AcpAdapter }] = await Promise.all([
  loadBuilt("pi-rpc-transport"),
  loadBuilt("hub-daemon-client"),
  loadBuilt("acp-adapter")
]);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return dir;
}

test("ManagedPiRpcClient 注入 ELECTRON_RUN_AS_NODE=1 与 windowsHide:true，正确解析跨 chunk UTF-8 JSONL 与全协议方法", async (t) => {
  const spawnCalls = [];
  const killCalls = [];
  const writtenFrames = [];

  const fakeProc = new EventEmitter();
  fakeProc.pid = 51515;
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.stdout = new PassThrough();
  fakeProc.stderr = new PassThrough();
  fakeProc.kill = () => true;
  fakeProc.stdin = {
    writable: true,
    destroyed: false,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      writtenFrames.push(msg);

      // 自动响应每个请求
      queueMicrotask(() => {
        if (msg.type === "prompt") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\r\n"
          );
          return;
        }
        if (msg.type === "steer" || msg.type === "follow_up") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: msg.type,
              success: true,
              data: { disposition: "queued" }
            }) + "\n"
          );
          return;
        }
        if (msg.type === "get_state") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "get_state",
              success: true,
              data: {
                sessionId: "sess-1",
                isStreaming: false,
                thinkingLevel: "medium",
                model: { provider: "openai", id: "gpt-5" }
              }
            }) + "\n"
          );
          return;
        }
        if (msg.type === "get_available_models") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "get_available_models",
              success: true,
              data: { models: [{ provider: "openai", id: "gpt-5", contextWindow: 128000, reasoning: true }] }
            }) + "\n"
          );
          return;
        }
        if (msg.type === "get_commands") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "get_commands",
              success: true,
              data: { commands: [{ name: "compact", description: "Compact", source: "extension" }] }
            }) + "\n"
          );
          return;
        }
        if (msg.type === "set_model") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "set_model",
              success: true,
              data: { provider: msg.provider, id: msg.modelId }
            }) + "\n"
          );
          return;
        }
        if (msg.type === "compact") {
          fakeProc.stdout.write(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "compact",
              success: false,
              error: "Nothing to compact"
            }) + "\n"
          );
          return;
        }
        fakeProc.stdout.write(
          JSON.stringify({
            id: msg.id,
            type: "response",
            command: msg.type,
            success: true
          }) + "\n"
        );
      });
    },
    end: () => {},
    destroy: () => {}
  };

  const malformed = [];
  const client = new ManagedPiRpcClient({
    repoRoot,
    cliPath: "/mock/equaxis.mjs",
    cwd: repoRoot,
    provider: "openai",
    model: "gpt-5",
    args: ["--no-banner"],
    env: { CUSTOM_RPC: "yes" },
    startupSettleMs: 0,
    maxStderrBytes: 64,
    onMalformedLine: (line) => malformed.push(line),
    spawnImpl: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return fakeProc;
    },
    killProcessTreeImpl: async (pid) => {
      killCalls.push(pid);
      return { pid, killed: true, reason: null };
    }
  });
  t.after(() => client.stop());

  await client.start();

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, process.execPath);
  assert.deepEqual(spawnCalls[0].args, [
    "/mock/equaxis.mjs",
    "--mode",
    "rpc",
    "--provider",
    "openai",
    "--model",
    "gpt-5",
    "--no-banner"
  ]);
  assert.equal(spawnCalls[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(spawnCalls[0].opts.env.CUSTOM_RPC, "yes");
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.shell, false);

  const events = [];
  const unsub = client.onEvent((ev) => events.push(ev));

  // 注入非 JSON 噪声行 + 含 U+2028 与多字节中文跨 chunk 撕裂事件
  fakeProc.stdout.write("non-json-banner-line\n");
  const splitPayload = JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "中文边界🎉\u2028保留" }
  }) + "\n";
  const splitBuf = Buffer.from(splitPayload, "utf8");
  const idxOfZh = splitBuf.indexOf(Buffer.from("中文", "utf8"));
  fakeProc.stdout.write(splitBuf.subarray(0, idxOfZh + 2));
  fakeProc.stdout.write(splitBuf.subarray(idxOfZh + 2, idxOfZh + 5));
  fakeProc.stdout.write(splitBuf.subarray(idxOfZh + 5));

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(malformed, ["non-json-banner-line"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].assistantMessageEvent.delta, "中文边界🎉\u2028保留");
  assert.equal(events[0].assistantMessageEvent.delta.includes("\uFFFD"), false);
  unsub();

  // 测试全量 RPC 方法
  assert.equal(await client.prompt("hello", undefined, "steer"), "started");
  assert.equal(await client.steer("interrupt"), "queued");
  assert.equal(await client.followUp("next"), "queued");
  assert.deepEqual(await client.getState(), {
    sessionId: "sess-1",
    isStreaming: false,
    thinkingLevel: "medium",
    model: { provider: "openai", id: "gpt-5" }
  });
  assert.equal((await client.getAvailableModels())[0].id, "gpt-5");
  assert.equal((await client.getCommands())[0].name, "compact");
  assert.deepEqual(await client.setModel("anthropic", "claude-sonnet"), {
    provider: "anthropic",
    id: "claude-sonnet"
  });
  await client.setThinkingLevel("high");
  await client.abort();
  await assert.rejects(() => client.compact(), /Nothing to compact/);

  assert.equal(client.sendExtensionUiResponse("ui-1", { confirmed: true }), true);
  assert.deepEqual(writtenFrames.at(-1), {
    type: "extension_ui_response",
    id: "ui-1",
    confirmed: true
  });

  // stderr 跨 chunk UTF-8 与有界尾部裁剪
  const errText = "日志前缀-" + "甲".repeat(30);
  const errBuf = Buffer.from(errText, "utf8");
  fakeProc.stderr.write(errBuf.subarray(0, 8));
  fakeProc.stderr.write(errBuf.subarray(8));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(client.getStderr().includes("\uFFFD"), false);
  assert.ok(client.getStderr().length <= 64);

  await client.stop();
  assert.deepEqual(killCalls, [51515]);
});

test("ManagedPiRpcClient 驱动真实 stdio 子进程并能正确清理在途请求与进程树", async (t) => {
  const dir = makeTempDir(t, "equaxis-real-pi-rpc-");
  const cliPath = path.join(dir, "mock-pi-rpc.mjs");
  fs.writeFileSync(
    cliPath,
    `
import { StringDecoder } from "node:string_decoder";

const decoder = new StringDecoder("utf8");
let buf = "";
process.stderr.write(Buffer.from("启动中文stderr🚀", "utf8").subarray(0, 4));
setTimeout(() => {
  process.stderr.write(Buffer.from("启动中文stderr🚀", "utf8").subarray(4));
}, 10);

process.stdin.on("data", (chunk) => {
  buf += decoder.write(chunk);
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: req.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
      const ev = Buffer.from(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "真实子进程中文🎉" } }) + "\\n", "utf8");
      process.stdout.write(ev.subarray(0, ev.length - 8));
      setTimeout(() => process.stdout.write(ev.subarray(ev.length - 8)), 10);
    } else if (req.type === "get_state") {
      process.stdout.write(JSON.stringify({ id: req.id, type: "response", command: "get_state", success: true, data: { sessionId: "real-1", isStreaming: false } }) + "\\n");
    } else if (req.type === "compact") {
      // 故意不回包以测试 stop() 时清理 pendingRequests
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, type: "response", command: req.type, success: true, data: {} }) + "\\n");
    }
  }
});
    `.trim(),
    "utf8"
  );

  const client = new ManagedPiRpcClient({ repoRoot, cliPath, cwd: dir });
  t.after(() => client.stop());

  const seenEvents = [];
  client.onEvent((ev) => seenEvents.push(ev));

  await client.start();
  assert.equal(await client.prompt("hi"), "started");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && seenEvents.length === 0) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(seenEvents.some((e) => e.assistantMessageEvent?.delta === "真实子进程中文🎉"), true);
  assert.equal((await client.getState()).sessionId, "real-1");
  assert.equal(client.getStderr(), "启动中文stderr🚀");

  const compactRejection = assert.rejects(() => client.compact(), /RPC client stopped/);
  await client.stop();
  await compactRejection;
});

test("HubDaemonClient 与 AcpAdapter 均注入 ELECTRON_RUN_AS_NODE=1 并通过 StringDecoder 避免跨 chunk 中文乱码", async (t) => {
  const dir = makeTempDir(t, "equaxis-w1-w3-desktop-");

  // 1. HubDaemonClient
  const hubSpawnCalls = [];
  const hubStateDir = path.join(dir, "hub-state");
  fs.mkdirSync(hubStateDir, { recursive: true });
  const hubClient = new HubDaemonClient({
    repoRoot,
    stateDir: hubStateDir,
    autoStart: true,
    spawnImpl: (cmd, args, opts) => {
      hubSpawnCalls.push({ cmd, args, opts });
      const fake = new EventEmitter();
      fake.stdout = new PassThrough();
      fake.stderr = new PassThrough();
      queueMicrotask(() => {
        const msgBuf = Buffer.from("Hub错误日志中文边界", "utf8");
        fake.stderr.write(msgBuf.subarray(0, 7));
        fake.stderr.end(msgBuf.subarray(7));
        fake.emit("exit", 1);
      });
      return fake;
    }
  });

  await assert.rejects(() => hubClient.status(), /Hub错误日志中文边界/);
  assert.equal(hubSpawnCalls.length, 1);
  assert.equal(hubSpawnCalls[0].cmd, process.execPath);
  assert.equal(hubSpawnCalls[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(hubSpawnCalls[0].opts.windowsHide, true);
  assert.equal(hubSpawnCalls[0].opts.shell, false);

  // 2. AcpAdapter
  const acpSpawnCalls = [];
  const acpClient = new AcpAdapter({
    repoRoot,
    command: "node",
    args: ["mock-acp.mjs"],
    spawnImpl: (cmd, args, opts) => {
      acpSpawnCalls.push({ cmd, args, opts });
      const child = new EventEmitter();
      child.pid = 62626;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = {
        writable: true,
        destroyed: false,
        on: () => {},
        end: () => {},
        destroy: () => {},
        write: (line) => {
          const req = JSON.parse(String(line).trim());
          queueMicrotask(() => {
            if (req.method === "initialize") {
              const initBuf = Buffer.from(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: "equaxis-中文代理", title: "中文🎉" },
                    agentCapabilities: {}
                  }
                }) + "\n",
                "utf8"
              );
              const splitIdx = initBuf.indexOf(Buffer.from("中文", "utf8")) + 2;
              child.stdout.write(initBuf.subarray(0, splitIdx));
              child.stdout.write(initBuf.subarray(splitIdx));
            } else if (req.method === "session/new") {
              child.stdout.write(
                JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-s1" } }) + "\n"
              );
            }
          });
        }
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        const errBuf = Buffer.from("ACP标准错误中文", "utf8");
        child.stderr.write(errBuf.subarray(0, 5));
        child.stderr.write(errBuf.subarray(5));
        child.emit("spawn");
      });
      return child;
    }
  });
  t.after(() => acpClient.stop());

  await acpClient.start({ sessionId: "acp-utf8-1", cwd: dir, permissionMode: "default" });
  assert.equal(acpSpawnCalls.length, 1);
  assert.equal(acpSpawnCalls[0].cmd, process.execPath);
  assert.equal(acpSpawnCalls[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(acpSpawnCalls[0].opts.windowsHide, true);
  assert.equal(acpSpawnCalls[0].opts.shell, false);
  assert.equal(acpClient.getNegotiatedInfo().agentInfo?.name, "equaxis-中文代理");
  assert.equal(acpClient.getNegotiatedInfo().agentInfo?.title, "中文🎉");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(acpClient.getStderr(), "ACP标准错误中文");
});
