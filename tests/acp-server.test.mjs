import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACP_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  createAcpServer,
  runAcpStdioServer,
  stopPiRpcProcessSafe
} from "../src/acp/acp-server.mjs";
import { shouldShowBanner } from "../src/cli-banner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("shouldShowBanner disables CLI banner for --acp and --mode acp variants", () => {
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--acp"] }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--acp=stdio"] }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--profile", "minimal", "--acp"] }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--mode", "acp"] }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--mode=acp"] }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--profile", "full"] }), true);
});

test("createAcpServer enforces JSON-RPC 2.0 framing, error codes, and initialize negotiation", async () => {
  const notifications = [];
  const server = createAcpServer({
    onNotification: (msg) => notifications.push(msg),
    runner: async () => ({ stopReason: "end_turn" })
  });

  // 空行忽略
  assert.equal(await server.handleRawLine("   \r\n"), null);

  // 非法 JSON 返回 -32700 Parse error
  const parseErr = await server.handleRawLine("{broken json");
  assert.deepEqual(parseErr, {
    jsonrpc: "2.0",
    id: null,
    error: { code: JSON_RPC_ERRORS.PARSE_ERROR, message: "Parse error: invalid JSON" }
  });

  // 非法 JSON-RPC 请求返回 -32600 Invalid Request
  const invalidReq = await server.handleRawLine(JSON.stringify({ id: 1, method: "initialize" }));
  assert.equal(invalidReq.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
  assert.equal(invalidReq.id, 1);

  // 未知请求返回 -32601 Method not found，未知通知静默忽略
  const unknownMethod = await server.handleRawLine(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "acp/does_not_exist" })
  );
  assert.equal(unknownMethod.error.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);
  assert.match(unknownMethod.error.message, /Method not found: acp\/does_not_exist/);

  const unknownNotif = await server.handleRawLine(
    JSON.stringify({ jsonrpc: "2.0", method: "acp/unknown_notification" })
  );
  assert.equal(unknownNotif, null);

  // initialize 版本协商边界校验
  const badInit = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "initialize",
    params: { protocolVersion: 0 }
  });
  assert.equal(badInit.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);

  const initRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "initialize",
    params: {
      protocolVersion: 99,
      clientInfo: { name: "test-client", version: "1.0.0" },
      clientCapabilities: { fs: { readTextFile: true } }
    }
  });
  assert.equal(initRes.id, 4);
  assert.equal(initRes.result.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.equal(initRes.result.agentInfo.name, "equaxis");
  assert.equal(initRes.result.agentCapabilities.promptCapabilities.image, true);
  assert.equal(server.initialized, true);

  // notifications/initialized 通知不返回响应
  assert.equal(
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
    null
  );
  assert.equal(notifications.length, 0);

  await server.dispose();
});

test("createAcpServer validates session/new cwd, isolates sessions, and enforces 6 Equaxis permission modes", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-cwd-"));
  const workspaceA = path.join(rootDir, "ws-a");
  const workspaceB = path.join(rootDir, "ws-b");
  const regularFile = path.join(rootDir, "not-a-dir.txt");
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-outside-"));
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  fs.writeFileSync(regularFile, "hello", "utf8");

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const notifications = [];
  const server = createAcpServer({
    allowedRoots: [rootDir],
    onNotification: (msg) => notifications.push(msg),
    runner: async () => ({ stopReason: "end_turn" })
  });
  t.after(() => server.dispose());

  // 拒绝缺失、相对、不存在、非目录、越界 cwd
  for (const badCwd of [
    undefined,
    "",
    "relative/path",
    path.join(rootDir, "missing-dir"),
    regularFile,
    outsideDir,
    `${workspaceA}\0evil`
  ]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: "bad-cwd",
      method: "session/new",
      params: { cwd: badCwd }
    });
    assert.equal(res.error.code, JSON_RPC_ERRORS.INVALID_PARAMS, `expected -32602 for cwd=${String(badCwd)}`);
  }

  // 创建两个隔离会话
  const sessA = await server.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "session/new",
    params: { cwd: workspaceA }
  });
  const sessB = await server.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "session/new",
    params: { cwd: workspaceB, modeId: "plan" }
  });
  assert.ok(sessA.result.sessionId);
  assert.ok(sessB.result.sessionId);
  assert.notEqual(sessA.result.sessionId, sessB.result.sessionId);
  assert.equal(sessA.result.modes.currentModeId, "default");
  assert.equal(sessB.result.modes.currentModeId, "plan");
  assert.deepEqual(
    sessA.result.modes.availableModes.map((m) => m.id),
    ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"]
  );

  // 校验全部 7 档权限模式切换且会话间相互隔离
  for (const mode of ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"]) {
    const modeRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: `mode-${mode}`,
      method: "session/set_mode",
      params: { sessionId: sessA.result.sessionId, modeId: mode }
    });
    assert.equal(modeRes.result.modeId, mode);
    assert.equal(server.getSession(sessA.result.sessionId).mode, mode);
  }
  assert.equal(server.getSession(sessB.result.sessionId).mode, "plan");

  // 拒绝非法权限模式与未知会话
  const invalidMode = await server.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "session/set_mode",
    params: { sessionId: sessA.result.sessionId, modeId: "yolo-mode" }
  });
  assert.equal(invalidMode.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);

  const unknownSession = await server.handleMessage({
    jsonrpc: "2.0",
    id: 13,
    method: "session/set_mode",
    params: { sessionId: "acp_missing", modeId: "plan" }
  });
  assert.equal(unknownSession.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);
  assert.ok(notifications.some((n) => n.method === "session/update" && n.params.update.sessionUpdate === "current_mode_update"));
});

test("createAcpServer streams session/update notifications and supports session/cancel for in-flight prompts", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-prompt-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const notifications = [];
  const receivedPrompts = [];
  let cancelCalled = false;
  let promptStartedResolve;
  const promptStarted = new Promise((resolve) => {
    promptStartedResolve = resolve;
  });

  const server = createAcpServer({
    onNotification: (msg) => notifications.push(msg),
    runner: {
      async runPrompt({ session, text, images, mode, signal, emit }) {
        receivedPrompts.push({ sessionId: session.id, text, images, mode });
        if (text.includes("slow-cancel")) {
          emit({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Working..." }
          });
          promptStartedResolve();
          return await new Promise((resolve) => {
            if (signal.aborted) {
              resolve({ stopReason: "cancelled" });
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                resolve({ stopReason: "cancelled" });
              },
              { once: true }
            );
          });
        }

        emit({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Inspecting workspace" }
        });
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "read",
          kind: "read",
          status: "in_progress",
          rawInput: { path: "README.md" },
          _meta: { toolName: "read" }
        });
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          rawOutput: "Equaxis README"
        });
        emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done!" }
        });
        return { stopReason: "end_turn" };
      },
      async cancel() {
        cancelCalled = true;
      }
    }
  });
  t.after(() => server.dispose());

  const { result: created } = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "session/new",
    params: { cwd: workspace }
  });
  const sessionId = created.sessionId;

  // 1. 正常 prompt + 流式 update + 多模态块
  const promptRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [
        { type: "text", text: "Check README" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" }
      ]
    }
  });
  assert.deepEqual(promptRes, { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.equal(receivedPrompts[0].text, "Check README");
  assert.equal(receivedPrompts[0].images.length, 1);
  assert.deepEqual(
    notifications.map((n) => n.params.update.sessionUpdate),
    ["agent_thought_chunk", "tool_call", "tool_call_update", "agent_message_chunk"]
  );

  // 2. 在途 prompt 取消（session/cancel 通知）
  const slowPromptPromise = server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text: "slow-cancel task" }]
    }
  });
  await promptStarted;

  // 验证并发重复 prompt 被拒绝
  const dupPrompt = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "concurrent" }] }
  });
  assert.equal(dupPrompt.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);

  const cancelRes = await server.handleMessage({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId }
  });
  assert.equal(cancelRes, null);
  const settledSlow = await slowPromptPromise;
  assert.deepEqual(settledSlow, { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
  assert.equal(cancelCalled, true);
});

test("runAcpStdioServer produces pure NDJSON without stdout pollution across PassThrough streams", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-stdio-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const stdoutLines = [];
  const stderrChunks = [];

  output.setEncoding("utf8");
  errorOutput.setEncoding("utf8");
  errorOutput.on("data", (d) => stderrChunks.push(d));

  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) stdoutLines.push(JSON.parse(line));
  });

  const controller = runAcpStdioServer({
    input,
    output,
    errorOutput,
    handleSignals: false,
    runner: {
      async runPrompt({ emit, signal }) {
        emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "streamed" } });
        if (signal.aborted) return { stopReason: "cancelled" };
        return { stopReason: "end_turn" };
      }
    }
  });
  t.after(async () => {
    rl.close();
    await controller.close();
  });

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: workspace } }) + "\n");

  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (stdoutLines.length >= 2) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });

  const sessionId = stdoutLines.find((m) => m.id === 2).result.sessionId;
  input.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hi" }] }
    }) + "\n"
  );

  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (stdoutLines.some((m) => m.id === 3)) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });

  assert.equal(stdoutLines.some((m) => m.method === "session/update"), true);
  assert.deepEqual(stdoutLines.find((m) => m.id === 3).result, { stopReason: "end_turn" });
  assert.equal(stderrChunks.join(""), "");
});

test("scripts/equaxis.mjs --acp boots with zero stdout pollution and handles JSON-RPC over real stdio", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-cli-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const child = spawn(process.execPath, [cliPath, "--acp", "--profile", "minimal"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const stdoutRawLines = [];
  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => stderrChunks.push(d));

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) stdoutRawLines.push(line);
  });

  t.after(() => {
    rl.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });

  const waitForCount = (count, timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const timer = setInterval(() => {
        if (stdoutRawLines.length >= count) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline || child.exitCode !== null) {
          clearInterval(timer);
          reject(
            new Error(
              `Timed out waiting for ${count} JSON-RPC lines (got ${stdoutRawLines.length}); stderr=${stderrChunks.join("")}`
            )
          );
        }
      }, 15);
    });

  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n"
  );
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: workspace } }) + "\n"
  );
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "unknown/probe" }) + "\n"
  );

  await waitForCount(3);

  // 所有 stdout 行必须严格为合法 JSON-RPC 2.0，不能混入 banner 或日志
  const parsed = stdoutRawLines.map((raw) => JSON.parse(raw));
  const byId = new Map(parsed.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
  assert.equal(byId.get(1).jsonrpc, "2.0");
  assert.equal(byId.get(1).result.agentInfo.name, "equaxis");
  assert.equal(byId.get(1).result.protocolVersion, 1);

  assert.ok(byId.get(2).result.sessionId.startsWith("acp_"));
  assert.equal(byId.get(3).error.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);

  const sessionId = byId.get(2).result.sessionId;
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_mode",
      params: { sessionId, modeId: "plan" }
    }) + "\n"
  );

  await waitForCount(5); // current_mode_update 通知 + set_mode 响应
  const allParsed = stdoutRawLines.map((l) => JSON.parse(l));
  const modeResp = allParsed.find((m) => m.id === 4);
  assert.equal(modeResp.result.modeId, "plan");
  assert.equal(
    allParsed.some(
      (m) =>
        m.method === "session/update" &&
        m.params?.sessionId === sessionId &&
        m.params?.update?.sessionUpdate === "current_mode_update" &&
        m.params?.update?.currentModeId === "plan"
    ),
    true
  );

  child.stdin.end();
  const exitCode = await new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 0);
});

test("runAcpStdioServer redirects console.log and stdout.write pollution to stderr when owning process.stdout", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-stdout-guard-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const acpServerUrl = new URL("../src/acp/acp-server.mjs", import.meta.url).href;
  const inlineScript = `
    import { runAcpStdioServer } from ${JSON.stringify(acpServerUrl)};
    const ctrl = runAcpStdioServer({
      runner: async ({ emit }) => {
        console.log("DIAG_STDOUT_SHOULD_GO_TO_STDERR");
        process.stdout.write("RAW_STDOUT_SHOULD_GO_TO_STDERR\\n");
        emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clean-ok" } });
        return { stopReason: "end_turn" };
      }
    });
    await ctrl.closed;
  `;

  const child = spawn(process.execPath, ["--input-type=module", "-e", inlineScript], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const stdoutLines = [];
  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => stderrChunks.push(d));
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) stdoutLines.push(line);
  });

  t.after(() => {
    rl.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: workspace } }) + "\n");
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (stdoutLines.length >= 1) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });
  const sessionId = JSON.parse(stdoutLines[0]).result.sessionId;
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "probe" }] }
    }) + "\n"
  );
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (stdoutLines.some((l) => JSON.parse(l).id === 2)) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });

  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));

  for (const line of stdoutLines) {
    const msg = JSON.parse(line);
    assert.equal(msg.jsonrpc, "2.0");
  }
  const stderrText = stderrChunks.join("");
  assert.match(stderrText, /DIAG_STDOUT_SHOULD_GO_TO_STDERR/);
  assert.match(stderrText, /RAW_STDOUT_SHOULD_GO_TO_STDERR/);
});

test("createAcpServer default Pi runner lazy-loads and bridges Pi --mode rpc events to ACP updates", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-pi-runner-"));
  const mockPiPath = path.join(tempDir, "mock-pi-rpc.mjs");
  const spawnLogPath = path.join(tempDir, "pi-spawn.jsonl");

  fs.writeFileSync(
    mockPiPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logPath = path.join(process.cwd(), "pi-spawn.jsonl");
fs.appendFileSync(
  logPath,
  JSON.stringify({ mode: process.env.EQUAXIS_DESKTOP_PERMISSION_MODE ?? null, argv: process.argv.slice(2) }) + "\\n",
  "utf8"
);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "from-pi-rpc" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "pi-tc-1",
      toolName: "read",
      args: { path: "README.md" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "pi-tc-1",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
      durationMs: 12
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const notifications = [];
  const server = createAcpServer({
    cliPath: mockPiPath,
    onNotification: (n) => notifications.push(n)
  });

  t.after(async () => {
    await server.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const sessRes = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tempDir } });
  const sessionId = sessRes.result.sessionId;

  // session/new 之前尚未懒加载或启动 Pi 子进程
  assert.equal(fs.existsSync(spawnLogPath), false);

  const promptRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "hello pi" }] }
  });

  assert.deepEqual(promptRes, { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
  assert.equal(fs.existsSync(spawnLogPath), true);
  assert.equal(
    notifications.some((n) => n.params?.update?.sessionUpdate === "agent_message_chunk" && n.params.update.content.text === "from-pi-rpc"),
    true
  );
  assert.equal(
    notifications.some((n) => n.params?.update?.sessionUpdate === "tool_call" && n.params.update.toolCallId === "pi-tc-1"),
    true
  );
  assert.equal(
    notifications.some((n) => n.params?.update?.sessionUpdate === "tool_call_update" && n.params.update.status === "completed"),
    true
  );
});

test("B-P1-1: extension_ui_request 必须回写带 id=reqId 的 extension_ui_response，不抛 ReferenceError 死锁", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-ui-req-"));
  const mockUiReqPiPath = path.join(tempDir, "mock-pi-ui-req.mjs");
  const uiReplyLogPath = path.join(tempDir, "ui-reply.jsonl");
  fs.writeFileSync(
    mockUiReqPiPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const replyLog = path.join(process.cwd(), "ui-reply.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "ui-req-confirm-1",
      method: "confirm",
      title: "Approve?",
      message: "Confirm tool"
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    fs.appendFileSync(replyLog, JSON.stringify(msg) + "\\n", "utf8");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );
  const uiServer = createAcpServer({
    cliPath: mockUiReqPiPath,
    onNotification: () => {}
  });
  t.after(async () => {
    await uiServer.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await uiServer.handleMessage({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: 1 } });
  const uiSess = await uiServer.handleMessage({ jsonrpc: "2.0", id: 11, method: "session/new", params: { cwd: tempDir } });
  await uiServer.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "session/set_mode",
    params: { sessionId: uiSess.result.sessionId, modeId: "auto" }
  });
  const uiPromptRes = await uiServer.handleMessage({
    jsonrpc: "2.0",
    id: 13,
    method: "session/prompt",
    params: { sessionId: uiSess.result.sessionId, prompt: [{ type: "text", text: "trigger ui" }] }
  });
  assert.deepEqual(uiPromptRes, { jsonrpc: "2.0", id: 13, result: { stopReason: "end_turn" } });
  const recordedUiReplies = fs
    .readFileSync(uiReplyLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(recordedUiReplies[0], {
    type: "extension_ui_response",
    id: "ui-req-confirm-1",
    cancelled: true
  });
});

test("createAcpServer default Pi runner rejects on unexpected exit, clears stale lastErrorMessage, and rejects active prompt on setMode", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-reg-"));
  const mockPiPath = path.join(tempDir, "mock-pi-reg.mjs");
  fs.writeFileSync(
    mockPiPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    const promptText = String(msg.message ?? msg.prompt ?? msg.text ?? "");
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    if (promptText.includes("crash")) {
      setTimeout(() => process.exit(2), 30);
    } else if (promptText.includes("recover")) {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "transient boom" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    } else if (promptText.includes("hang")) {
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hanging" } }) + "\\n");
    }
    // "hang" intentionally never settles until setMode kills the process
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );
  let resolveHangStarted;
  const hangStarted = new Promise((resolve) => {
    resolveHangStarted = resolve;
  });
  const server = createAcpServer({
    cliPath: mockPiPath,
    onNotification: (note) => {
      if (note?.params?.update?.content?.text === "hanging") {
        resolveHangStarted();
      }
    }
  });
  t.after(async () => {
    await server.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const s1 = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tempDir } });
  const sid1 = s1.result.sessionId;

  // 1) Transient error followed by succeeding assistant message_end must resolve end_turn
  const recRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId: sid1, prompt: [{ type: "text", text: "recover" }] }
  });
  assert.deepEqual(recRes, { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

  // 2) Unexpected child exit rejects prompt promptly
  const crashRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "session/prompt",
    params: { sessionId: sid1, prompt: [{ type: "text", text: "crash" }] }
  });
  assert.ok(crashRes.error, "unexpected child exit must return RPC error");
  assert.match(crashRes.error.message, /exited/i);

  // 3) setMode rejects active hanging prompt before killing child
  const s2 = await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/new", params: { cwd: tempDir } });
  const sid2 = s2.result.sessionId;
  const hangP = server.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "session/prompt",
    params: { sessionId: sid2, prompt: [{ type: "text", text: "hang" }] }
  });
  await hangStarted;
  const modeRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "session/set_mode",
    params: { sessionId: sid2, modeId: "plan" }
  });
  assert.equal(modeRes.result.modeId, "plan");
  const hangRes = await hangP;
  assert.ok(hangRes.error, "active prompt must reject when setMode kills runner");
  assert.match(hangRes.error.message, /mode changed/i);
});

test("createAcpServer drains trailing agent_settled after session/cancel so follow-up prompt is not swallowed", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-cancel-drain-"));
  const mockPiPath = path.join(tempDir, "mock-pi-cancel-drain.mjs");
  fs.writeFileSync(
    mockPiPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "abort") {
    emit({ type: "response", id: cmd.id, command: "abort", success: true, data: {} });
    // Delay the trailing agent_settled from the cancelled turn to simulate real Pi RPC shutdown
    setTimeout(() => emit({ type: "agent_settled", aborted: true }), 120);
    return;
  }
  if (cmd.type === "prompt") {
    emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
    if (cmd.message === "slow") {
      emit({ type: "agent_start" });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "started" } });
      return;
    }
    if (cmd.message === "followup") {
      setTimeout(() => {
        emit({ type: "agent_start" });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "FOLLOWUP_OK" } });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
        emit({ type: "agent_settled", aborted: false });
      }, 40);
    }
    return;
  }
  emit({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
});
`,
    "utf8"
  );

  let resolveStarted;
  const slowStarted = new Promise((r) => { resolveStarted = r; });
  const chunks = [];
  const server = createAcpServer({
    cliPath: mockPiPath,
    onNotification: (note) => {
      const txt = note?.params?.update?.content?.text;
      if (txt === "started") resolveStarted();
      if (txt) chunks.push(txt);
    }
  });
  t.after(async () => {
    await server.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const s = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tempDir } });
  const sid = s.result.sessionId;

  const slowP = server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "slow" }] }
  });
  await slowStarted;
  await server.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
  const cancelRes = await slowP;
  assert.deepEqual(cancelRes, { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });

  // Immediately fire follow-up prompt before the delayed agent_settled(aborted:true) arrives
  const followRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "session/prompt",
    params: { sessionId: sid, prompt: [{ type: "text", text: "followup" }] }
  });
  assert.deepEqual(followRes, { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
  assert.ok(chunks.includes("FOLLOWUP_OK"), `Follow-up response was swallowed: ${JSON.stringify(chunks)}`);
});

test("Campaign P0: ACP extension_ui_request enforces risk tier, escalation, workspace trust, ask_user separation, and bypass sandbox gate", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-perm-guard-"));
  const mockPiPath = path.join(tempDir, "mock-pi-perm.mjs");
  const replyLogPath = path.join(tempDir, "replies.jsonl");

  fs.writeFileSync(
    mockPiPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const replyLog = path.join(process.cwd(), "replies.jsonl");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

let queue = [];
const nextStep = () => {
  if (queue.length === 0) {
    emit({ type: "agent_end" });
    emit({ type: "agent_settled" });
    return;
  }
  const step = queue.shift();
  for (const pre of step.before ?? []) emit(pre);
  emit(step.req);
};

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    emit({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    const text = String(msg.message ?? "");
    if (text === "suite-auto") {
      queue = [
        {
          before: [{
            type: "extension_ui_request", id: "st-high", method: "setStatus", statusKey: "equaxis.event",
            statusText: "equaxis.event:v1:" + JSON.stringify({ kind: "approval.request", approvalId: "ap-high", toolName: "bash", risk: "high", summary: "rm -rf /tmp/x" })
          }],
          req: { type: "extension_ui_request", id: "ui-high-confirm", method: "confirm", title: "[approval:ap-high] High-risk bash action", message: "Run rm -rf /tmp/x?" }
        },
        {
          before: [{
            type: "extension_ui_request", id: "st-med", method: "setStatus", statusKey: "equaxis.event",
            statusText: "equaxis.event:v1:" + JSON.stringify({ kind: "approval.request", approvalId: "ap-med", toolName: "write", risk: "medium", summary: "write foo.txt" })
          }],
          req: { type: "extension_ui_request", id: "ui-med-confirm", method: "confirm", title: "[approval:ap-med] Medium-risk write action", message: "Write foo.txt?" }
        },
        {
          before: [{
            type: "extension_ui_request", id: "st-esc", method: "setStatus", statusKey: "equaxis.event",
            statusText: "equaxis.event:v1:" + JSON.stringify({ kind: "sandbox.escalation", approvalId: "ap-esc", toolName: "bash", risk: "medium", summary: "network evil.example" })
          }],
          req: { type: "extension_ui_request", id: "ui-esc-confirm", method: "confirm", title: "[sandbox-escalation] [approval:ap-esc] Sandbox escalation", message: "Allow evil.example?" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-trust-confirm", method: "confirm", title: "Equaxis 工作区信任确认", message: "是否信任此工作区？" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-ask-select", method: "select", title: "Choose region", options: ["us-east-1", "eu-west-1"] }
        },
        {
          before: [{
            type: "extension_ui_request", id: "st-high-sel", method: "setStatus", statusKey: "equaxis.event",
            statusText: "equaxis.event:v1:" + JSON.stringify({ kind: "approval.request", approvalId: "ap-high-sel", toolName: "bash", risk: "high", summary: "git push --force" })
          }],
          req: { type: "extension_ui_request", id: "ui-high-select", method: "select", title: "[approval:ap-high-sel] High-risk bash action", options: ["Approve this call", "Deny"] }
        },
        {
          req: { type: "extension_ui_request", id: "ui-untagged-confirm", method: "confirm", title: "Delete database?", message: "Drop production tables" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-zh-high-confirm", method: "confirm", title: "高风险操作审批", message: "确认执行危险命令？" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-zh-esc-select", method: "select", title: "沙箱提权", options: ["Approve this call", "Deny"] }
        },
        {
          req: { type: "extension_ui_request", id: "ui-zh-esc-mixed", method: "confirm", title: "Low-risk 沙箱升级", message: "请求在宿主机执行命令" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-zh-blocked-confirm", method: "confirm", title: "操作被拦截", message: "检测到危险写入" }
        }
      ];
    } else {
      queue = [
        {
          before: [{
            type: "extension_ui_request", id: "st-high-2", method: "setStatus", statusKey: "equaxis.event",
            statusText: "equaxis.event:v1:" + JSON.stringify({ kind: "approval.request", approvalId: "ap-high-2", toolName: "bash", risk: "high", summary: "rm -rf /tmp/y" })
          }],
          req: { type: "extension_ui_request", id: "ui-high-2", method: "confirm", title: "[approval:ap-high-2] High-risk bash action", message: "Run rm -rf?" }
        },
        {
          req: { type: "extension_ui_request", id: "ui-ask-2", method: "select", title: "Pick color", options: ["red", "blue"] }
        }
      ];
    }
    nextStep();
  } else if (msg.type === "extension_ui_response") {
    fs.appendFileSync(replyLog, JSON.stringify(msg) + "\\n", "utf8");
    nextStep();
  } else {
    emit({ id: msg.id, type: "response", command: msg.type, success: true, data: {} });
  }
});
`.trim(),
    "utf8"
  );

  let hostServer = null;
  let sbxServer = null;
  t.after(async () => {
    await hostServer?.dispose().catch(() => {});
    await sbxServer?.dispose().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const readReplies = () => {
    const lines = fs.readFileSync(replyLogPath, "utf8").trim().split("\n").filter(Boolean);
    fs.rmSync(replyLogPath, { force: true });
    return Object.fromEntries(lines.map((l) => {
      const parsed = JSON.parse(l);
      return [parsed.id, parsed];
    }));
  };

  // 1) auto 模式：高风险 confirm/select、沙箱提权、工作区信任与 ask_user 一律拒批取消，仅放行中风险普通审批
  hostServer = createAcpServer({
    cliPath: mockPiPath,
    isSandboxed: () => false,
    onNotification: () => {}
  });
  await hostServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const sAuto = await hostServer.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tempDir, modeId: "auto" } });
  await hostServer.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sAuto.result.sessionId, prompt: [{ type: "text", text: "suite-auto" }] } });
  const autoReplies = readReplies();
  assert.equal(autoReplies["ui-high-confirm"].cancelled, true, "auto must NOT auto-approve HIGH-risk confirm");
  assert.equal(autoReplies["ui-med-confirm"].confirmed, true, "auto should allow non-escalation MEDIUM-risk confirm");
  assert.equal(autoReplies["ui-esc-confirm"].cancelled, true, "auto must NOT auto-approve sandbox escalation");
  assert.equal(autoReplies["ui-trust-confirm"].cancelled, true, "auto must NOT auto-approve workspace trust");
  assert.equal(autoReplies["ui-ask-select"].cancelled, true, "auto must NOT auto-pick ask_user select option");
  assert.equal(autoReplies["ui-high-select"].cancelled, true, "auto must NOT auto-approve HIGH-risk select");
  assert.equal(autoReplies["ui-untagged-confirm"].cancelled, true, "auto must fail-closed on untagged unknown-risk confirm");
  assert.equal(autoReplies["ui-zh-high-confirm"].cancelled, true, "auto must fail-closed on Chinese high-risk confirm");
  assert.equal(autoReplies["ui-zh-esc-select"].cancelled, true, "auto must fail-closed on Chinese escalation select");
  assert.equal(autoReplies["ui-zh-esc-mixed"].cancelled, true, "auto must fail-closed on mixed-language Chinese sandbox escalation confirm");
  assert.equal(autoReplies["ui-zh-blocked-confirm"].cancelled, true, "auto must fail-closed on Chinese blocked confirm");

  // 2) bypass 模式在宿主机（isSandboxed=false）必须拒批高风险弹窗
  const sBypassHost = await hostServer.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/new", params: { cwd: tempDir, modeId: "bypass" } });
  await hostServer.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sBypassHost.result.sessionId, prompt: [{ type: "text", text: "suite-mode" }] } });
  const bypassHostReplies = readReplies();
  assert.equal(bypassHostReplies["ui-high-2"].cancelled, true, "bypass on host must NOT auto-approve");
  assert.equal(bypassHostReplies["ui-ask-2"].cancelled, true, "bypass on host must NOT auto-pick ask_user");

  // 3) bypass 模式在隔离沙箱内（isSandboxed=true）放行高风险审批，但仍不得静默代答 ask_user
  sbxServer = createAcpServer({
    cliPath: mockPiPath,
    isSandboxed: () => true,
    onNotification: () => {}
  });
  await sbxServer.handleMessage({ jsonrpc: "2.0", id: 6, method: "initialize", params: { protocolVersion: 1 } });
  const sBypassSbx = await sbxServer.handleMessage({ jsonrpc: "2.0", id: 7, method: "session/new", params: { cwd: tempDir, modeId: "bypass" } });
  await sbxServer.handleMessage({ jsonrpc: "2.0", id: 8, method: "session/prompt", params: { sessionId: sBypassSbx.result.sessionId, prompt: [{ type: "text", text: "suite-mode" }] } });
  const bypassSbxReplies = readReplies();
  assert.equal(bypassSbxReplies["ui-high-2"].confirmed, true, "bypass inside sandbox should approve");
  assert.equal(bypassSbxReplies["ui-ask-2"].cancelled, true, "bypass inside sandbox must still cancel ask_user");

  // 4) zen 模式放行高风险审批，但仍不得静默代答 ask_user
  const sZen = await hostServer.handleMessage({ jsonrpc: "2.0", id: 9, method: "session/new", params: { cwd: tempDir, modeId: "zen" } });
  await hostServer.handleMessage({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: sZen.result.sessionId, prompt: [{ type: "text", text: "suite-mode" }] } });
  const zenReplies = readReplies();
  assert.equal(zenReplies["ui-high-2"].confirmed, true, "zen should approve high-risk confirm");
  assert.equal(zenReplies["ui-ask-2"].cancelled, true, "zen must still cancel ask_user");
});

test("Campaign P1: ACP dispose kills full Windows process tree (including detached grandchildren) before parent exits", { skip: process.platform !== "win32" }, async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-tree-kill-"));
  const gcPidFile = path.join(tempDir, "gc.pid");
  const mockPiPath = path.join(tempDir, "mock-pi-tree.mjs");
  fs.writeFileSync(
    mockPiPath,
    `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: true });
gc.unref();
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
`.trim(),
    "utf8"
  );

  let gcPid = null;
  const isAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const server = createAcpServer({ cliPath: mockPiPath, onNotification: () => {} });
  t.after(async () => {
    await server.dispose().catch(() => {});
    if (gcPid && isAlive(gcPid)) {
      try { process.kill(gcPid, "SIGKILL"); } catch { /* catch-ok: cleanup fallback */ }
    }
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const s = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tempDir } });
  await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: s.result.sessionId, prompt: [{ type: "text", text: "spawn-gc" }] } });

  for (let i = 0; i < 40 && !fs.existsSync(gcPidFile); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
  assert.equal(isAlive(gcPid), true, "grandchild should be alive before dispose");

  await server.dispose();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(isAlive(gcPid), false, "ACP dispose must kill detached grandchild via killProcessTree before parent exits");

  // Direct verification of stopPiRpcProcessSafe cleanup when killProcessTree terminates proc before rpc.stop()
  const directChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "pipe", windowsHide: true });
  let stopReadingCalled = false;
  let stopCalled = false;
  const pending = new Map([["req-1", { reject: () => {} }]]);
  const fakeRpc = {
    process: directChild,
    pendingRequests: pending,
    stopReadingStdout: () => { stopReadingCalled = true; },
    stop: async () => { stopCalled = true; }
  };
  await stopPiRpcProcessSafe(fakeRpc);
  assert.equal(stopReadingCalled, true, "stopReadingStdout must be invoked");
  assert.equal(fakeRpc.stopReadingStdout, null, "stopPiRpcProcessSafe must clear stopReadingStdout even when proc already exited");
  assert.equal(fakeRpc.process, null, "stopPiRpcProcessSafe must clear process even when proc already exited");
  assert.equal(fakeRpc.pendingRequests.size, 0, "stopPiRpcProcessSafe must clear pendingRequests");
  assert.equal(stopCalled, false, "stopPiRpcProcessSafe should skip 1s rpc.stop() wait when killProcessTree already terminated proc");
});
