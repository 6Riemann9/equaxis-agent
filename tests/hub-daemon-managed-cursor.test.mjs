import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_EVENT_BUFFER_SIZE,
  createHubDaemonManager,
  isPidAlive
} from "../src/hub-daemon.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hubModuleUrl = pathToFileURL(path.join(repoRoot, "src", "hub-daemon.mjs")).href;

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function removeDirWithRetry(dirPath) {
  if (!dirPath) return;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(err?.code) || attempt === 11) return;
      await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
    }
  }
}

function makeTempDir(t, prefix = "equaxis-hub-managed-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

function rawHttpRequest({
  host = "127.0.0.1",
  port,
  method = "GET",
  reqPath = "/",
  headers = {},
  body
}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function createFakeSessionBackendFactory(tracker = { creates: 0, stops: 0, instances: [] }) {
  return async (context) => {
    tracker.creates += 1;
    const listeners = new Set();
    let alive = false;
    let mode = context.permissionMode ?? "default";
    const pendingApprovals = new Map();
    const record = {
      sessionId: context.sessionId,
      cwd: context.cwd,
      prompts: [],
      aborts: 0,
      modeChanges: [],
      stops: 0,
      approvalsResolved: []
    };

    const emit = (ev) => {
      for (const cb of [...listeners]) {
        cb({ sessionId: context.sessionId, ...ev });
      }
    };

    const backend = {
      async start() {
        alive = true;
      },
      async stop() {
        alive = false;
        record.stops += 1;
        tracker.stops += 1;
      },
      isAlive() {
        return alive;
      },
      onEvent(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async prompt(params) {
        record.prompts.push(params);
        emit({ type: "status", isRunning: true });
        emit({ type: "message_start", messageId: `m-${record.prompts.length}` });
        if (String(params.message).includes("[secret-leak]")) {
          emit({
            type: "text_delta",
            messageId: `m-${record.prompts.length}`,
            delta: "Key sk-ant-secretkey1234567890 and Bearer mySecretBearerToken999"
          });
        } else {
          emit({
            type: "text_delta",
            messageId: `m-${record.prompts.length}`,
            delta: `reply:${params.message}`
          });
        }

        if (String(params.message).includes("[needs-approval]")) {
          const aid = `appr-${context.sessionId}-${record.prompts.length}`;
          const item = {
            id: aid,
            toolName: "bash",
            summary: "Run deployment script",
            risk: "high",
            createdAt: new Date().toISOString(),
            status: "pending"
          };
          pendingApprovals.set(aid, item);
          emit({ type: "approval_requested", approval: item });
          return { disposition: "started" };
        }

        if (!String(params.message).includes("[stay-running]")) {
          emit({ type: "message_end", messageId: `m-${record.prompts.length}` });
          emit({ type: "agent_end" });
          emit({ type: "status", isRunning: false });
        }
        return { disposition: "started" };
      },
      async abort() {
        record.aborts += 1;
        pendingApprovals.clear();
        emit({ type: "status", isRunning: false });
      },
      async setMode(nextMode) {
        mode = nextMode;
        record.modeChanges.push(nextMode);
      },
      getPendingApprovals() {
        return [...pendingApprovals.values()];
      },
      resolveApprovalDialog(approvalId, decision, responseValue) {
        if (!pendingApprovals.has(approvalId)) return false;
        pendingApprovals.delete(approvalId);
        record.approvalsResolved.push({ approvalId, decision, responseValue });
        emit({ type: "approval_resolved", id: approvalId, decision });
        emit({ type: "agent_end" });
        emit({ type: "status", isRunning: false });
        return true;
      },
      getState() {
        return { sessionId: context.sessionId, permissionMode: mode, isRunning: false };
      },
      emitCustom(ev) {
        emit(ev);
      }
    };

    record.backend = backend;
    tracker.instances.push(record);
    return backend;
  };
}

function writeMockPiRpcScript(scriptPath) {
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "mock-rpc-responses.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({
      id: cmd.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_start",
      message: { role: "assistant", provider: "deepseek", model: "deepseek-chat" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Working on managed task..." }
    }) + "\\n");

    if (String(cmd.message).includes("[rpc-approval]")) {
      process.stdout.write(JSON.stringify({
        type: "extension_ui_request",
        id: "rpc-ui-1",
        method: "confirm",
        title: "[sandbox-escalation] [approval:appr-rpc-1] Sandbox Escalation",
        message: "Allow network access to api.example.com?"
      }) + "\\n");
      return;
    }

    if (!String(cmd.message).includes("[keep-open]")) {
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
    return;
  }

  if (cmd.type === "extension_ui_response") {
    fs.appendFileSync(outFile, JSON.stringify(cmd) + "\\n", "utf8");
    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: cmd.confirmed ? "Approved!" : "Denied!" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  if (cmd.type === "abort") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "abort", success: true }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );
}

test("managed sessions: idempotent ensure, JSON-body controls, detach preserves processes, and security gates", async (t) => {
  const stateDir = makeTempDir(t, "equaxis-hub-sess-");
  const workDir = path.join(stateDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const tracker = { creates: 0, stops: 0, instances: [] };
  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: createFakeSessionBackendFactory(tracker)
  });

  t.after(async () => {
    await manager.stop().catch(() => {});
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = manager.readToken();
  assert.ok(token && started.port > 0);

  // 1. 并发与重复 /sessions/ensure 保持严格幂等，绝不重复拉起后端
  const [e1, e2] = await Promise.all([
    manager.ensureSession({
      sessionId: "sess:idempotent/1",
      cwd: workDir,
      permissionMode: "default",
      model: { provider: "deepseek", modelId: "deepseek-chat" },
      thinkingLevel: "medium"
    }),
    manager.ensureSession({
      sessionId: "sess:idempotent/1",
      cwd: workDir,
      permissionMode: "default"
    })
  ]);
  assert.equal(tracker.creates, 1);
  assert.equal(e1.created || e2.created, true);
  assert.equal(e1.reused || e2.reused, true);

  const e3 = await manager.ensureSession({
    sessionId: "sess:idempotent/1",
    cwd: workDir,
    permissionMode: "acceptEdits"
  });
  assert.equal(e3.reused, true);
  assert.equal(tracker.creates, 1);
  assert.deepEqual(tracker.instances[0].modeChanges, ["acceptEdits"]);

  // 2. 通过 JSON body 控制 /sessions/mode、/sessions/prompt、/sessions/abort
  await manager.setSessionMode("sess:idempotent/1", "plan");
  assert.deepEqual(tracker.instances[0].modeChanges, ["acceptEdits", "plan"]);

  const promptRes = await manager.promptSession({
    sessionId: "sess:idempotent/1",
    message: "Stay running [stay-running]"
  });
  assert.equal(promptRes.ok, true);
  assert.equal(promptRes.accepted, true);

  const list1 = await manager.listSessions();
  assert.equal(list1.sessions.length, 1);
  const s1 = list1.sessions[0];
  assert.equal(s1.sessionId, "sess:idempotent/1");
  assert.equal(s1.cwd, workDir);
  assert.equal(s1.status, "running");
  assert.equal(s1.isRunning, true);
  assert.equal(typeof s1.startedAt, "string");
  assert.equal(typeof s1.elapsedMs, "number");
  assert.ok(s1.elapsedMs >= 0);
  assert.ok(s1.lastCursor >= 1);
  assert.deepEqual(s1.pendingApprovals, []);
  assert.equal(s1.pendingApprovalCount, 0);
  assert.equal(s1.detached, false);

  // 3. POST /detach 仅标记 detached=true，绝不终止托管后端进程
  await manager.attach({ clientId: "desk-1", clientType: "desktop" });
  const detachRes = await manager.detach("desk-1", [{ sessionId: "sess:idempotent/1" }]);
  assert.equal(detachRes.ok, true);
  assert.equal(tracker.stops, 0, "detach 绝不可停止托管会话");

  const listDetached = await manager.listSessions();
  assert.equal(listDetached.sessions[0].detached, true);
  assert.equal(listDetached.sessions[0].isRunning, true);
  assert.equal(tracker.instances[0].backend.isAlive(), true);

  // 4. reattach 后恢复 detached=false，abort 与 stop 正常工作
  await manager.attach({ clientId: "desk-2", clientType: "desktop" });
  const listReattached = await manager.listSessions();
  assert.equal(listReattached.sessions[0].detached, false);

  await manager.abortSession("sess:idempotent/1");
  const listAborted = await manager.listSessions();
  assert.equal(listAborted.sessions[0].isRunning, false);

  const stoppedSess = await manager.stopSession("sess:idempotent/1");
  assert.equal(stoppedSess.stopped, true);
  assert.equal(tracker.stops, 1);

  // 5. 安全边界：所有新路由均要求 X-Equaxis-Token、Loopback Host、禁止 query token
  for (const [method, reqPath] of [
    ["GET", "/sessions"],
    ["GET", "/sessions/events"],
    ["GET", "/events"],
    ["GET", "/approvals"],
    ["POST", "/sessions/ensure"],
    ["POST", "/sessions/prompt"],
    ["POST", "/sessions/abort"],
    ["POST", "/sessions/mode"],
    ["POST", "/sessions/stop"],
    ["POST", "/approvals/resolve"]
  ]) {
    const unauth = await rawHttpRequest({
      port: started.port,
      method,
      reqPath,
      headers: {
        Host: `127.0.0.1:${started.port}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      body: method === "POST" ? "{}" : undefined
    });
    assert.equal(unauth.status, 401, `${method} ${reqPath} must reject missing token`);

    const queryTok = await rawHttpRequest({
      port: started.port,
      method,
      reqPath: `${reqPath}?token=${token}`,
      headers: {
        Host: `127.0.0.1:${started.port}`,
        "X-Equaxis-Token": token,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      body: method === "POST" ? "{}" : undefined
    });
    assert.equal(queryTok.status, 400, `${method} ${reqPath} must reject URL query token`);

    const evilHost = await rawHttpRequest({
      port: started.port,
      method,
      reqPath,
      headers: {
        Host: `evil.attacker:${started.port}`,
        "X-Equaxis-Token": token,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      body: method === "POST" ? "{}" : undefined
    });
    assert.equal(evilHost.status, 403, `${method} ${reqPath} must reject non-loopback Host`);
  }

  const badSince = await rawHttpRequest({
    port: started.port,
    reqPath: "/sessions/events?since=-5",
    headers: {
      Host: `127.0.0.1:${started.port}`,
      "X-Equaxis-Token": token
    }
  });
  assert.equal(badSince.status, 400);
});

test("monotonic cursor buffer: 1-based cursor, bounded eviction, gap detection, alias /events, and payload redaction", async (t) => {
  assert.equal(DEFAULT_MAX_EVENT_BUFFER_SIZE, 2000);
  const stateDir = makeTempDir(t, "equaxis-hub-cursor-");
  const workDir = path.join(stateDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const tracker = { creates: 0, stops: 0, instances: [] };
  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    maxEventBufferSize: 5,
    sessionBackendFactory: createFakeSessionBackendFactory(tracker)
  });

  t.after(async () => {
    await manager.stop().catch(() => {});
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = manager.readToken();

  await manager.ensureSession({ sessionId: "s-cur-1", cwd: workDir });
  await manager.ensureSession({ sessionId: "s-cur-2", cwd: workDir });

  // s-cur-1 发送含敏感凭据的提示词（产生 6 条事件，分区容量 5 -> 保留 2..6、淘汰 1）
  await manager.promptSession({ sessionId: "s-cur-1", message: "test [secret-leak]" });
  // s-cur-2 再产生 6 条事件（s-cur-2 分区保留最新 5 条：8..12、淘汰 7，且不挤占 s-cur-1）
  await manager.promptSession({ sessionId: "s-cur-2", message: "hello" });

  // 通过 HTTP 验证跨会话 /sessions/events 与单会话分区隔离一致性
  const fullRes = await rawHttpRequest({
    port: started.port,
    reqPath: "/sessions/events?since=0",
    headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token }
  });
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.json.ok, true);
  assert.equal(fullRes.json.gap, false);
  assert.equal(fullRes.json.oldestCursor, 2);
  assert.equal(fullRes.json.latestCursor, 12);
  assert.deepEqual(
    fullRes.json.events.map((e) => e.cursor),
    [2, 3, 4, 5, 6, 8, 9, 10, 11, 12]
  );

  // 单会话 s-cur-2 视图精确返回自身最新 5 条 (8..12)
  const s2Res = await rawHttpRequest({
    port: started.port,
    reqPath: "/sessions/events?sessionId=s-cur-2&since=0",
    headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token }
  });
  assert.equal(s2Res.status, 200);
  assert.equal(s2Res.json.oldestCursor, 8);
  assert.equal(s2Res.json.latestCursor, 12);
  assert.deepEqual(
    s2Res.json.events.map((e) => e.cursor),
    [8, 9, 10, 11, 12]
  );

  // 单会话 since === 7（仅淘汰 cursor=7）未漏后续事件 -> gap: false
  const exactBoundary = await manager.getEvents({ sessionId: "s-cur-2", since: 7 });
  assert.equal(exactBoundary.gap, false);
  assert.deepEqual(
    exactBoundary.events.map((e) => e.cursor),
    [8, 9, 10, 11, 12]
  );

  // 单会话 since < 7 -> gap: true 提示快照兜底
  const s2Gapped = await manager.getEvents({ sessionId: "s-cur-2", since: 6 });
  assert.equal(s2Gapped.gap, true);
  assert.equal(s2Gapped.oldestCursor, 8);
  assert.equal(s2Gapped.latestCursor, 12);

  // 全局 since < globalEvictedMaxCursor (7) -> gap: true
  const gapped = await manager.getEvents({ since: 5 });
  assert.equal(gapped.gap, true);
  assert.equal(gapped.oldestCursor, 2);
  assert.equal(gapped.latestCursor, 12);

  // 别名 /events + sessionId 过滤 + limit 分页
  const aliasRes = await rawHttpRequest({
    port: started.port,
    reqPath: "/events?sessionId=s-cur-2&since=8&limit=2",
    headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token }
  });
  assert.equal(aliasRes.status, 200);
  assert.equal(aliasRes.json.gap, false);
  assert.equal(aliasRes.json.hasMore, true);
  assert.deepEqual(
    aliasRes.json.events.map((e) => e.cursor),
    [9, 10]
  );

  // 凭据脱敏校验（向 s-cur-1 主动发射含 active token 与 apiKey 的自定义事件）
  tracker.instances[0].backend.emitCustom({
    type: "text_delta",
    messageId: "m-sec",
    delta: `leak token=${token} sk-ant-secretkey1234567890`,
    apiKey: "super-secret-api-key"
  });
  const afterSecret = await manager.getEvents({ sessionId: "s-cur-1", since: 12 });
  assert.equal(afterSecret.events.length, 1);
  const serialized = JSON.stringify(afterSecret.events[0]);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes("sk-ant-secretkey1234567890"), false);
  assert.equal(serialized.includes("super-secret-api-key"), false);
  assert.equal(afterSecret.events[0].apiKey, "[REDACTED]");
});

test("real Pi RPC subprocess lifecycle: headless approval resolution via /approvals/resolve & process-tree cleanup on /stop", async (t) => {
  const tempDir = makeTempDir(t, "equaxis-hub-real-rpc-");
  const stateDir = path.join(tempDir, "hub-state");
  const workDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const mockCliPath = path.join(tempDir, "mock-pi-rpc.mjs");
  writeMockPiRpcScript(mockCliPath);

  // 拉起独立后台 Hub 进程，注入 mockCliPath 测试真实子进程树与 /stop 清理
  const bootstrapScript = path.join(tempDir, "run-hub.mjs");
  fs.writeFileSync(
    bootstrapScript,
    `
import { createHubDaemonManager } from ${JSON.stringify(hubModuleUrl)};
const manager = createHubDaemonManager({
  stateDir: ${JSON.stringify(stateDir)},
  port: 0,
  cliPath: ${JSON.stringify(mockCliPath)}
});
await manager.startForeground({ handleSignals: true });
    `.trim(),
    "utf8"
  );

  const daemonProc = spawn(process.execPath, [bootstrapScript], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"]
  });
  let daemonStderr = "";
  daemonProc.stderr?.on("data", (d) => {
    daemonStderr += String(d);
  });

  const clientMgr = createHubDaemonManager({ stateDir });
  let spawnedRpcPid = null;

  t.after(async () => {
    await clientMgr.stop().catch(() => {});
    if (spawnedRpcPid && isPidAlive(spawnedRpcPid)) {
      try {
        process.kill(spawnedRpcPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    if (daemonProc.pid && isPidAlive(daemonProc.pid)) {
      try {
        process.kill(daemonProc.pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  const readyStatus = await waitForCondition(async () => {
    const st = await clientMgr.status().catch(() => null);
    return st?.running && st?.reachable ? st : null;
  });
  assert.ok(readyStatus, `Hub daemon failed to become ready. stderr=${daemonStderr}`);

  // 1. 创建真实 Pi RPC 子进程托管会话并触发需要人工审批的沙箱提权请求
  const ensured = await clientMgr.ensureSession({
    sessionId: "sess-real-rpc-1",
    cwd: workDir,
    permissionMode: "auto"
  });
  assert.equal(ensured.created, true);
  spawnedRpcPid = ensured.session.pid;
  assert.ok(Number.isInteger(spawnedRpcPid) && isPidAlive(spawnedRpcPid));

  await clientMgr.promptSession({
    sessionId: "sess-real-rpc-1",
    message: "trigger [rpc-approval]"
  });

  // 2. 不打开桌面窗口，直接通过 /approvals 与 /sessions 查询待审批项
  const pendingList = await waitForCondition(async () => {
    const res = await clientMgr.listApprovals();
    return res.approvals.length > 0 ? res.approvals : null;
  });
  assert.ok(pendingList, "expected pending approval in /approvals");
  assert.equal(pendingList[0].id, "appr-rpc-1");
  assert.equal(pendingList[0].sessionId, "sess-real-rpc-1");

  const sessBeforeDetach = await clientMgr.listSessions();
  assert.equal(sessBeforeDetach.sessions[0].pendingApprovalCount, 1);
  assert.equal(sessBeforeDetach.sessions[0].status, "waiting_approval");

  // 3. detach 后，Hub 与子进程 Pi RPC 均保持存活
  await clientMgr.attach({ clientId: "headless-cli", clientType: "cli" });
  await clientMgr.detach("headless-cli", [{ sessionId: "sess-real-rpc-1" }]);
  assert.equal(isPidAlive(readyStatus.pid), true);
  assert.equal(isPidAlive(spawnedRpcPid), true);

  // 4. 在无任何桌面客户端接入的情况下，通过 /approvals/resolve 批准请求
  const resolved = await clientMgr.resolveApproval({
    approvalId: "appr-rpc-1",
    decision: "approve",
    sessionId: "sess-real-rpc-1"
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.decision, "approve");

  const settledSession = await waitForCondition(async () => {
    const res = await clientMgr.listSessions({ sessionId: "sess-real-rpc-1" });
    const s = res.sessions[0];
    return s && !s.isRunning && s.pendingApprovalCount === 0 ? s : null;
  });
  assert.ok(settledSession, "expected session to finish turn after /approvals/resolve");

  const rpcResponsesPath = path.join(workDir, "mock-rpc-responses.jsonl");
  const respRows = fs
    .readFileSync(rpcResponsesPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.deepEqual(respRows[0], {
    type: "extension_ui_response",
    id: "rpc-ui-1",
    confirmed: true
  });

  // 5. 再拉起一个长期运行的子进程并执行 Hub /stop，验证 killProcessTree 彻底清理所有托管子进程
  const ensured2 = await clientMgr.ensureSession({
    sessionId: "sess-real-rpc-2",
    cwd: workDir,
    permissionMode: "default"
  });
  const rpcPid2 = ensured2.session.pid;
  assert.ok(Number.isInteger(rpcPid2) && isPidAlive(rpcPid2));

  const stopRes = await clientMgr.stop();
  assert.equal(stopRes.stopped, true);
  assert.equal(isPidAlive(readyStatus.pid), false);

  const childrenDead = await waitForCondition(
    () => !isPidAlive(spawnedRpcPid) && !isPidAlive(rpcPid2),
    4000
  );
  assert.equal(childrenDead, true, "Hub /stop must terminate all managed session process trees");
});

test("sendPromptRpcWithAutoSteer 在运行中自动补充 steer 重试，且 requestJson 支持 AbortSignal 立即中断长请求", async (t) => {
  const { sendPromptRpcWithAutoSteer } = await import("../src/hub-daemon/rpc-helpers.mjs");
  const { requestJson } = await import("../src/hub-daemon/http-utils.mjs");

  // 1. 当 isCurrentlyRunning=false 但底层返回 already processing 错误时自动以 steer 重试一次
  const sentPayloads = [];
  const resAutoRetry = await sendPromptRpcWithAutoSteer(
    async (payload) => {
      sentPayloads.push(payload);
      if (!payload.streamingBehavior) {
        return {
          success: false,
          error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."
        };
      }
      return { success: true, data: { disposition: "steered" } };
    },
    { message: "请补充异常处理" },
    false
  );
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[0].streamingBehavior, undefined);
  assert.equal(sentPayloads[1].streamingBehavior, "steer");
  assert.equal(resAutoRetry.streamingBehavior, "steer");
  assert.equal(resAutoRetry.resp.success, true);

  // 2. 已知运行中时首包即直接附带 steer
  const runningPayloads = [];
  await sendPromptRpcWithAutoSteer(
    async (payload) => {
      runningPayloads.push(payload);
      return { success: true, data: { disposition: "steered" } };
    },
    { message: "继续" },
    true
  );
  assert.equal(runningPayloads.length, 1);
  assert.equal(runningPayloads[0].streamingBehavior, "steer");

  // 3. requestJson 在阻塞响应期间触发 AbortSignal 应立即以 AbortError 退出
  const server = http.createServer((_req, _res) => {
    // 模拟 swarm_wait 阻塞长连接不立即返回
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);

  await assert.rejects(
    () =>
      requestJson({
        host: "127.0.0.1",
        port: addr.port,
        method: "POST",
        reqPath: "/swarms/wait",
        body: { since: 1 },
        timeoutMs: 30_000,
        signal: ac.signal
      }),
    (err) => err?.name === "AbortError"
  );
});

test("stopSession emits approval_resolved, session restart advances startCursor past prior events, and resolveApproval forwards responseValue", async (t) => {
  const root = makeTempDir(t, "equaxis-hub-zombie-ask-");
  const stateDir = path.join(root, "hub-state");
  const workDir = path.join(root, "ws");
  fs.mkdirSync(workDir, { recursive: true });

  const tracker = { creates: 0, stops: 0, instances: [] };
  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: createFakeSessionBackendFactory(tracker)
  });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });
  await manager.startDetached({ inProcess: true });

  // 1) stopSession 必须为残留 pendingApprovals 写入 approval_resolved 封口
  await manager.ensureSession({
    sessionId: "sess-zombie-ask",
    cwd: workDir,
    permissionMode: "default"
  });
  await manager.promptSession({
    sessionId: "sess-zombie-ask",
    message: "Ask question [needs-approval]"
  });
  await manager.stopSession("sess-zombie-ask");

  const stoppedPage = await manager.getEvents({ sessionId: "sess-zombie-ask", since: 0 });
  assert.ok(
    stoppedPage.events.some(
      (e) =>
        e.type === "approval_resolved" &&
        e.id === "appr-sess-zombie-ask-1" &&
        e.decision === "deny" &&
        e.outcome === "cancelled"
    ),
    "stopSession must push approval_resolved for unresolved pending approvals"
  );

  // 2) 同 sessionId 变更环境触发停旧建新时 ensureSession 返回 startCursor，且 since=startCursor 不回放上一轮僵尸审批
  const workDir2 = path.join(root, "ws2");
  fs.mkdirSync(workDir2, { recursive: true });
  await manager.ensureSession({
    sessionId: "sess-mode-switch",
    cwd: workDir,
    permissionMode: "default"
  });
  await manager.promptSession({
    sessionId: "sess-mode-switch",
    message: "Wait [needs-approval]"
  });

  const restarted = await manager.ensureSession({
    sessionId: "sess-mode-switch",
    cwd: workDir2,
    permissionMode: "zen"
  });
  assert.equal(restarted.created, true);
  assert.equal(typeof restarted.startCursor, "number");
  assert.ok(restarted.startCursor > 0);

  const afterRestartEvents = await manager.getEvents({
    sessionId: "sess-mode-switch",
    since: restarted.startCursor
  });
  assert.equal(
    afterRestartEvents.events.some((e) => e.type === "approval_requested"),
    false,
    "restarted session must not replay stopped run's approval_requested past startCursor"
  );

  // 3) HubDaemonManager.resolveApproval 完整透传 responseValue
  await manager.promptSession({
    sessionId: "sess-mode-switch",
    message: "Answer [needs-approval]"
  });
  await manager.resolveApproval({
    approvalId: "appr-sess-mode-switch-1",
    decision: "approve",
    sessionId: "sess-mode-switch",
    responseValue: "custom-user-answer"
  });
  assert.equal(
    tracker.instances.at(-1).approvalsResolved[0]?.responseValue,
    "custom-user-answer"
  );
});
