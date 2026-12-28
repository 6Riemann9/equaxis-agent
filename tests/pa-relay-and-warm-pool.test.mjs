import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildPaPwaJs } from "../src/pa-relay/pwa-html.mjs";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { createManagedEventBuffer } from "../src/hub-daemon/event-buffer.mjs";
import { createManagedSessionRegistry } from "../src/hub-daemon/managed-sessions.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";
import { createWarmStandbyPool } from "../src/hub-daemon/warm-pool.mjs";
import { writePaNodeConfig, readPaNodeConfig, discoverLocalProjects } from "../src/pa-relay/config.mjs";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import {
  createEventCoalescer,
  generateRelayToken,
  normalizeNodeSnapshot,
  signApprovalAction,
  verifyApprovalAction
} from "../src/pa-relay/protocol.mjs";
import {
  assertSafeSessionFile,
  encodeSessionDirName,
  listDiskSessions,
  readDiskSessionHistory,
  resolveAuthorizedSessionRoots
} from "../src/pa-relay/session-store.mjs";
import { createNodeUplink } from "../src/pa-relay/uplink.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function createMockBackend({ onPrompt, onAbort, onResolveApproval, failNextStart = false } = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  let startedCount = 0;
  let stopped = false;

  const backend = {
    pid: Math.floor(50000 + Math.random() * 10000),
    isAlive: () => !stopped,
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onExit: (fn) => {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    emitEvent: (ev) => {
      for (const fn of [...eventListeners]) fn(ev);
    },
    start: async () => {
      if (failNextStart) throw new Error("mock start failed");
      startedCount += 1;
    },
    stop: async () => {
      stopped = true;
      for (const fn of [...exitListeners]) fn({ code: 0 });
    },
    setMode: async () => true,
    setModel: async () => true,
    setThinkingLevel: async (lvl) => lvl,
    prompt: async (params) => {
      if (onPrompt) return await onPrompt(params, backend);
      return { disposition: "started" };
    },
    abort: async () => {
      if (onAbort) await onAbort(backend);
      return true;
    },
    resolveApprovalDialog: async (params) => {
      if (onResolveApproval) return await onResolveApproval(params, backend);
      return true;
    },
    getStartedCount: () => startedCount
  };
  return backend;
}

test("Warm Standby 预热池：命中认领跳过二次启动、异步补热并严格过滤特殊启动参数", async () => {
  const created = [];
  const pool = createWarmStandbyPool({
    createBackend: () => {
      const b = createMockBackend();
      created.push(b);
      return b;
    }
  });

  const ok = await pool.prewarm({ cwd: repoRoot });
  assert.equal(ok, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].getStartedCount(), 1);
  assert.equal(pool.status().ready, true);

  // 特殊启动参数（如恢复特定历史会话或 SSH）不得误用热池
  assert.equal(pool.claim({ cwd: repoRoot, sessionFile: "hist.jsonl", autoRefill: false }), null);
  assert.equal(pool.claim({ cwd: repoRoot, sshHost: "gpu-box", autoRefill: false }), null);
  assert.equal(pool.status().misses, 2);

  // 匹配工作区瞬间命中，并且触发异步补热
  const hit = pool.claim({ cwd: repoRoot, autoRefill: true });
  assert.ok(hit);
  assert.equal(hit.backend, created[0]);
  assert.equal(pool.status().hits, 1);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pool.status().ready, true);
  assert.equal(created.length, 2, "认领后应自动后台补热第 2 个槽位");

  await pool.dispose();
  assert.equal(pool.status().ready, false);
});

test("PA 协议：HMAC 审批签名防篡改防过期与 80ms 流式事件合并", async () => {
  const secret = generateRelayToken();
  const exp = Date.now() + 60_000;
  const sig = signApprovalAction(secret, {
    nodeId: "win-1",
    sessionId: "sess-1",
    approvalId: "app-1",
    decision: "approve",
    exp
  });

  assert.equal(
    verifyApprovalAction(secret, {
      nodeId: "win-1",
      sessionId: "sess-1",
      approvalId: "app-1",
      decision: "approve",
      exp,
      sig
    }).ok,
    true
  );
  assert.equal(
    verifyApprovalAction(secret, {
      nodeId: "win-1",
      sessionId: "sess-1",
      approvalId: "app-1",
      decision: "deny",
      exp,
      sig
    }).ok,
    false,
    "篡改决策必须被 HMAC 拒绝"
  );
  assert.equal(
    verifyApprovalAction(
      secret,
      { nodeId: "win-1", sessionId: "sess-1", approvalId: "app-1", decision: "approve", exp: Date.now() - 10, sig },
      Date.now()
    ).reason,
    "expired"
  );

  // 80ms 合并相邻 text_delta，遇到审批请求立即刷新
  const batches = [];
  const coalescer = createEventCoalescer({
    flushMs: 40,
    onFlush: (events) => batches.push(events)
  });
  coalescer.push({ sessionId: "s1", type: "text_delta", delta: "你" });
  coalescer.push({ sessionId: "s1", type: "text_delta", delta: "好" });
  coalescer.push({ sessionId: "s1", type: "text_delta", delta: "！" });
  assert.equal(batches.length, 0);
  coalescer.push({ sessionId: "s1", type: "approval_requested", approval: { id: "a1" } });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);
  assert.equal(batches[0][0].delta, "你好！");
  coalescer.dispose();
});

test("全链路端到端实测：手机 WS 客户端 ↔ Local Relay ↔ Node Uplink ↔ Hub Daemon（含热池、流式、HMAC 审批与离线队列）", async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-e2e-"));
  const stateDir = path.join(tempHome, "hub");
  const projDir = path.join(tempHome, "demo-project");
  fs.mkdirSync(projDir, { recursive: true });
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 5 }));

  let lastBackend = null;
  let resolvedApprovalCount = 0;

  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => {
      lastBackend = createMockBackend({
        onPrompt: async (params, backend) => {
          backend.emitEvent({ type: "status", sessionId: "warm-legacy-id", isRunning: true });
          backend.emitEvent({ type: "text_delta", sessionId: "warm-legacy-id", delta: "正在" });
          backend.emitEvent({ type: "text_delta", sessionId: "warm-legacy-id", delta: `处理: ${params.message}` });
          if (params.message.includes("需要审批")) {
            backend.emitEvent({
              type: "approval_requested",
              sessionId: "warm-legacy-id",
              approval: {
                id: "ap-99",
                sessionId: "warm-legacy-id",
                toolName: "bash",
                risk: "high",
                summary: "npm run deploy"
              }
            });
          } else {
            backend.emitEvent({ type: "agent_end", sessionId: "warm-legacy-id" });
            backend.emitEvent({ type: "status", sessionId: "warm-legacy-id", isRunning: false });
          }
          return { disposition: "started" };
        },
        onResolveApproval: async (params, backend) => {
          resolvedApprovalCount += 1;
          backend.emitEvent({ type: "approval_resolved", id: params.id, decision: params.decision });
          backend.emitEvent({ type: "text_delta", delta: "审批通过继续完成" });
          backend.emitEvent({ type: "agent_end" });
          backend.emitEvent({ type: "status", isRunning: false });
          return true;
        }
      });
      return lastBackend;
    }
  });

  const startedHub = await manager.startForeground({ inProcess: true, handleSignals: false });
  const hubToken = fs.readFileSync(manager.files.tokenFile, "utf8").trim();

  let relay = null;
  let uplink = null;
  let clientWs = null;
  t.after(async () => {
    try {
      clientWs?.close?.();
    } catch {
      // catch-ok: 测试收尾忽略已关闭连接
    }
    if (uplink) await uplink.stop();
    if (relay) await relay.close();
    await manager.stop();
  });

  // 先预热当前项目槽位
  const warmRes = await fetch(`${startedHub.url}/warm-pool/prewarm`, {
    method: "POST",
    headers: { "X-Equaxis-Token": hubToken, "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projDir })
  });
  assert.equal(warmRes.status, 200);
  const warmJson = await warmRes.json();
  assert.equal(warmJson.warmPool.ready, true);

  const relayToken = generateRelayToken();
  relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(tempHome, "relay-state.json")
  });

  // 校验 PWA 页面与 manifest 可直接提供服务且体积轻量
  const [pwaRes, manifestRes, healthRes] = await Promise.all([
    fetch(`${relay.baseUrl}/`),
    fetch(`${relay.baseUrl}/manifest.webmanifest`),
    fetch(`${relay.baseUrl}/healthz`)
  ]);
  const pwaHtml = await pwaRes.text();
  assert.equal(pwaRes.status, 200);
  assert.ok(Buffer.byteLength(pwaHtml, "utf8") < 72 * 1024, "PWA 页面体积必须严格 < 72KB");
  assert.ok(pwaHtml.includes("Equaxis PA"));
  assert.equal(manifestRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  // 启动节点 Uplink 连入 Relay
  uplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "home-win",
    nodeName: "家用台式机",
    hubUrl: startedHub.url,
    hubToken,
    projects: [{ name: "demo-project", path: projDir }],
    cwd: projDir,
    coalesceMs: 30,
    snapshotIntervalMs: 3000,
    eventPollMs: 40
  });
  uplink.start();

  // 启动手机端 WebSocket 客户端
  const clientMessages = [];
  clientWs = new globalThis.WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${relayToken}`);

  clientWs.addEventListener("message", (evt) => {
    clientMessages.push(JSON.parse(String(evt.data)));
  });

  const waitFor = async (predicate, timeoutMs = 4000, label = "condition") => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = predicate();
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}; got ${JSON.stringify(clientMessages.slice(-5))}`);
  };

  // 1) 秒连拿到 node 在线 + warmPool.ready 影子状态
  await waitFor(
    () =>
      clientMessages.find(
        (m) =>
          m.type === "fleet_state" &&
          m.nodes?.some((n) => n.nodeId === "home-win" && n.online && n.warmPool?.ready)
      ),
    4000,
    "node online fleet_state"
  );

  // 2) 手机派活 -> 命中热池 -> 收到合并后的流式文本 -> 触发高危审批 -> 手机点允许完成
  clientWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-1",
      nodeId: "home-win",
      action: "dispatch_task",
      payload: { prompt: "请执行需要审批的部署", cwd: projDir }
    })
  );

  const cmdRes = await waitFor(
    () => clientMessages.find((m) => m.type === "cmd_result" && m.cmdId === "cmd-1"),
    4000,
    "dispatch_task cmd_result"
  );
  assert.equal(cmdRes.ok, true);
  assert.equal(cmdRes.data.warmHit, true, "远程派活必须毫秒级命中预热槽");

  await waitFor(
    () => {
      const joined = clientMessages
        .filter((m) => m.type === "node_events")
        .flatMap((m) => m.events || [])
        .filter((e) => e.type === "text_delta" && e.sessionId === cmdRes.data.sessionId)
        .map((e) => String(e.delta || ""))
        .join("");
      return joined.includes("正在处理: 请执行需要审批的部署");
    },
    4000,
    "coalesced text_delta with rewritten sessionId"
  );

  const pendingFleet = await waitFor(
    () =>
      clientMessages.find(
        (m) =>
          m.type === "fleet_state" &&
          m.nodes?.some((n) => n.nodeId === "home-win" && n.pendingApprovalCount === 1)
      ),
    4000,
    "pending approval in fleet_state"
  );
  const pendingNode = pendingFleet.nodes.find((n) => n.nodeId === "home-win");
  assert.equal(pendingNode.pendingApprovals[0].sessionId, cmdRes.data.sessionId);

  // 先测试：企图绕过 Relay、伪造/无 HMAC 签名直接调用 resolve_approval 必须被节点侧强拦截
  clientWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-forged-app",
      nodeId: "home-win",
      action: "resolve_approval",
      payload: { sessionId: cmdRes.data.sessionId, approvalId: "ap-99", decision: "approve", exp: Date.now() + 60_000, sig: "0".repeat(64) }
    })
  );
  const forgedRes = await waitFor(
    () => clientMessages.find((m) => m.type === "cmd_result" && m.cmdId === "cmd-forged-app"),
    4000,
    "forged approval rejection"
  );
  assert.equal(forgedRes.ok, false);
  assert.match(forgedRes.error, /Approval signature rejected/);
  assert.equal(resolvedApprovalCount, 0);

  clientWs.send(
    JSON.stringify({
      type: "approve_action",
      nodeId: "home-win",
      sessionId: cmdRes.data.sessionId,
      approvalId: "ap-99",
      decision: "approve"
    })
  );

  await waitFor(
    () =>
      clientMessages.find(
        (m) =>
          m.type === "node_events" &&
          m.events?.some((e) => e.type === "text_delta" && e.delta.includes("审批通过继续完成"))
      ),
    4000,
    "approval resume stream"
  );
  assert.equal(resolvedApprovalCount, 1);

  // 3) 模拟节点下线关机 -> 手机留离线任务队列 -> 重新上线可持久化追踪
  await uplink.stop();
  await waitFor(
    () =>
      clientMessages.find(
        (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "home-win" && !n.online)
      ),
    4000,
    "node offline state"
  );

  clientWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-offline-1",
      nodeId: "home-win",
      action: "dispatch_task",
      payload: { prompt: "开机后帮我跑全量测试", cwd: projDir }
    })
  );

  const offlineRes = await waitFor(
    () => clientMessages.find((m) => m.type === "cmd_result" && m.cmdId === "cmd-offline-1"),
    4000,
    "offline queue cmd_result"
  );
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.queuedOffline, true);
  assert.equal(relay.getFleetState().offlineQueue.length, 1);

  // 顺带验证配置文件持久化与 Cloudflare Workers 配置文件合规
  writePaNodeConfig({ nodeName: "home-win", relayUrl: relay.baseUrl, token: relayToken }, { EQUAXIS_HOME: tempHome });
  assert.equal(readPaNodeConfig({ EQUAXIS_HOME: tempHome }).nodeName, "home-win");
  assert.ok(discoverLocalProjects({ cwd: projDir, env: { EQUAXIS_HOME: tempHome } }).length >= 1);

  const wranglerCfg = fs.readFileSync(path.join(repoRoot, "relay", "wrangler.jsonc"), "utf8");
  const workerSrc = fs.readFileSync(path.join(repoRoot, "relay", "src", "index.ts"), "utf8");
  assert.match(wranglerCfg, /new_sqlite_classes/);
  assert.match(workerSrc, /locationHint:\s*"apac"/);
  assert.match(workerSrc, /acceptWebSocket/);
  assert.match(workerSrc, /client:\$\{clientId\}/);
  assert.match(workerSrc, /SAFE_NODE_ID_RE/);
  assert.match(workerSrc, /SHA-256/);
});

test("PA 协议 v2：ask_user responseValue HMAC 签名防篡改与 normalizeNodeSnapshot 字段保留", () => {
  const secret = generateRelayToken();
  const exp = Date.now() + 60_000;
  const sigWithoutVal = signApprovalAction(secret, {
    nodeId: "n1",
    sessionId: "s1",
    approvalId: "ask-1",
    decision: "approve",
    exp
  });
  const sigWithVal = signApprovalAction(secret, {
    nodeId: "n1",
    sessionId: "s1",
    approvalId: "ask-1",
    decision: "approve",
    exp,
    responseValue: "Option A"
  });
  assert.notEqual(sigWithoutVal, sigWithVal);
  assert.equal(
    verifyApprovalAction(secret, {
      nodeId: "n1",
      sessionId: "s1",
      approvalId: "ask-1",
      decision: "approve",
      exp,
      responseValue: "Option A",
      sig: sigWithVal
    }).ok,
    true
  );
  assert.equal(
    verifyApprovalAction(secret, {
      nodeId: "n1",
      sessionId: "s1",
      approvalId: "ask-1",
      decision: "approve",
      exp,
      responseValue: "Option B",
      sig: sigWithVal
    }).reason,
    "signature_mismatch"
  );
  assert.equal(
    verifyApprovalAction(secret, {
      nodeId: "n1",
      sessionId: "s1",
      approvalId: "ask-1",
      decision: "approve",
      exp,
      sig: sigWithVal
    }).reason,
    "signature_mismatch"
  );

  const snap = normalizeNodeSnapshot({
    nodeId: "n1",
    sessions: [
      {
        sessionId: "s1",
        cwd: "/repo",
        status: "waiting_approval",
        isRunning: true,
        sessionFile: "/home/.equaxis/agent/sessions/s1.jsonl",
        permissionMode: "plan",
        modelLabel: "anthropic/claude-sonnet-4-6",
        thinkingLevel: "high"
      }
    ],
    pendingApprovals: [
      {
        id: "ask-1",
        sessionId: "s1",
        cwd: "/repo",
        toolName: "ask_user",
        risk: "low",
        summary: "Choose target",
        interactionKind: "ask_user",
        dialogMethod: "select",
        options: ["Option A", "Option B"],
        placeholder: "Type custom",
        reason: "Need user choice",
        timeoutMs: 30000
      }
    ]
  });
  assert.equal(snap.sessions[0].sessionFile, "/home/.equaxis/agent/sessions/s1.jsonl");
  assert.equal(snap.sessions[0].permissionMode, "plan");
  assert.equal(snap.sessions[0].modelLabel, "anthropic/claude-sonnet-4-6");
  assert.equal(snap.sessions[0].thinkingLevel, "high");
  assert.equal(snap.pendingApprovals[0].interactionKind, "ask_user");
  assert.equal(snap.pendingApprovals[0].dialogMethod, "select");
  assert.deepEqual(snap.pendingApprovals[0].options, ["Option A", "Option B"]);
  assert.equal(snap.pendingApprovals[0].placeholder, "Type custom");
  assert.equal(snap.pendingApprovals[0].reason, "Need user choice");
  assert.equal(snap.pendingApprovals[0].timeoutMs, 30000);
});

test("共享磁盘会话引擎 session-store：授权根解析、路径越界拦截、JSONL 分支、脱敏与字节预算截断", (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-store-"));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 5 }));

  const projDir = path.join(tempHome, "proj-alpha");
  fs.mkdirSync(projDir, { recursive: true });
  const envDefault = { EQUAXIS_HOME: tempHome };
  const rootsDefault = resolveAuthorizedSessionRoots(envDefault);
  assert.equal(rootsDefault.length, 2, "未覆盖 agent dir 时应含 .equaxis 与兼容只读 .pi");

  const customAgentDir = path.join(tempHome, "custom-agent");
  const rootsOverride = resolveAuthorizedSessionRoots({ EQUAXIS_AGENT_DIR: customAgentDir });
  assert.equal(rootsOverride.length, 1, "显式覆盖环境变量时不得回落 ~/.pi/agent/sessions");

  const sessSubDir = path.join(rootsDefault[0], encodeSessionDirName(projDir));
  fs.mkdirSync(sessSubDir, { recursive: true });

  const outsideFile = path.join(tempHome, "outside.jsonl");
  fs.writeFileSync(outsideFile, '{"type":"session","id":"evil","cwd":"/"}\n', "utf8");
  assert.throws(() => assertSafeSessionFile(outsideFile, envDefault), /outside authorized/);
  assert.throws(() => assertSafeSessionFile(path.join(sessSubDir, "note.txt"), envDefault), /non-jsonl/);
  assert.throws(() => assertSafeSessionFile(path.join(sessSubDir, "missing.jsonl"), envDefault), /does not exist/);

  const symlinkEscape = path.join(sessSubDir, "escape.jsonl");
  try {
    fs.symlinkSync(outsideFile, symlinkEscape);
    assert.throws(() => assertSafeSessionFile(symlinkEscape, envDefault), /outside authorized/);
  } catch {
    // catch-ok: 无 symlink 权限的受限 Windows 环境下跳过符号链接创建验证
  }

  const bigText = "X".repeat(20 * 1024);
  const sessFile = path.join(sessSubDir, "2026-01-01_s1.jsonl");
  const lines = [
    { type: "session", version: 3, id: "sess-tree-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: projDir },
    { type: "model_change", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", provider: "anthropic", modelId: "claude-sonnet-4-6" },
    { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02.000Z", thinkingLevel: "high" },
    { type: "message", id: "e3", parentId: "e2", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: "<equaxis_user_preferences>\npref\n</equaxis_user_preferences>\n\nCheck sk-ant-secretkey1234567890", timestamp: 1767225603000 } },
    { type: "message", id: "e4_dead", parentId: "e3", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "DEAD_BRANCH_MESSAGE" }], timestamp: 1767225604000 } },
    { type: "message", id: "e4_live", parentId: "e3", timestamp: "2026-01-01T00:00:05.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", content: [{ type: "thinking", thinking: "plan..." }, { type: "text", text: bigText }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo Bearer tok_supersecret12345" } }], timestamp: 1767225605000 } },
    { type: "message", id: "e5", parentId: "e4_live", timestamp: "2026-01-01T00:00:06.000Z", message: { role: "toolResult", toolCallId: "tc1", isError: false, content: [{ type: "text", text: `out:${"Y".repeat(20 * 1024)}` }], timestamp: 1767225606000 } }
  ];
  fs.writeFileSync(sessFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

  const listed = listDiskSessions({ cwd: projDir, env: envDefault });
  assert.equal(listed.total, 1);
  assert.equal(listed.sessions[0].sessionId, "sess-tree-1");
  assert.equal(listed.sessions[0].modelLabel, "anthropic/claude-sonnet-4-6");
  assert.ok(!listed.sessions[0].title.includes("sk-ant-secretkey1234567890"));

  const hist = readDiskSessionHistory({ sessionFile: sessFile, limit: 10, env: envDefault });
  assert.equal(hist.sessionId, "sess-tree-1");
  assert.equal(hist.total, 2);
  assert.equal(hist.hasMore, false);
  assert.equal(hist.thinkingLevel, "high");
  assert.deepEqual(hist.model, { provider: "anthropic", id: "claude-sonnet-4-6", modelId: "claude-sonnet-4-6" });
  assert.equal(hist.messages.some((m) => m.text.includes("DEAD_BRANCH_MESSAGE")), false);
  assert.ok(!hist.messages[0].text.includes("sk-ant-secretkey1234567890"));
  assert.ok(!hist.messages[0].text.includes("<equaxis_user_preferences>"));
  assert.equal(hist.messages[1].truncated, true);
  assert.ok(Buffer.byteLength(hist.messages[1].text, "utf8") <= 16 * 1024);
  assert.equal(hist.messages[1].tools[0].truncated, true);
  assert.ok(Buffer.byteLength(hist.messages[1].tools[0].output, "utf8") <= 16 * 1024);
  assert.ok(!hist.messages[1].tools[0].argsSummary.includes("tok_supersecret12345"));

  const paged = readDiskSessionHistory({ sessionFile: sessFile, limit: 1, beforeIndex: 2, env: envDefault });
  assert.equal(paged.messages.length, 1);
  assert.equal(paged.messages[0].role, "assistant");
  assert.equal(paged.hasMore, true);

  const budgeted = readDiskSessionHistory({ sessionFile: sessFile, limit: 10, maxBytes: 4096, env: envDefault });
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted), "utf8") <= 4096);
});

test("Hub sessionFile 回填与 canReuse 防误复用（PiRpcSessionBackend + ManagedSessionRegistry）", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-hub-sf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  const cliPath = path.join(dir, "mock-cli.mjs");
  const realSessFile = path.join(dir, "session-a.jsonl");
  const otherSessFile = path.join(dir, "session-b.jsonl");
  fs.writeFileSync(realSessFile, '{"type":"session","id":"s-a","cwd":"."}\n', "utf8");
  fs.writeFileSync(otherSessFile, '{"type":"session","id":"s-b","cwd":"."}\n', "utf8");

  fs.writeFileSync(
    cliPath,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    id: cmd.id,
    type: "response",
    command: cmd.type,
    success: true,
    data: cmd.type === "get_state" ? { sessionId: "s-a", sessionFile: ${JSON.stringify(realSessFile)}, thinkingLevel: "medium" } : {}
  }) + "\\n");
});
`,
    "utf8"
  );

  const backend = createDefaultPiRpcSessionBackend({ cliPath });
  t.after(() => backend.stop().catch(() => null));
  await backend.start({ sessionId: "s-a", cwd: dir });
  assert.equal(backend.getSessionFile(), realSessFile);
  await backend.stop();

  let seq = 0;
  const registry = createManagedSessionRegistry({
    sessionBackendFactory: async (ctx) => {
      seq += 1;
      const sf = ctx.sessionFile || path.join(dir, `backfilled-${seq}.jsonl`);
      let alive = false;
      return {
        start: async () => { alive = true; },
        stop: async () => { alive = false; },
        isAlive: () => alive,
        onEvent: () => () => {},
        onExit: () => () => {},
        getSessionFile: () => sf,
        getPendingApprovals: () => []
      };
    },
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "tok",
    isSandboxed: () => false
  });
  t.after(() => registry.stopAllManagedSessions());

  // 1) 热池命中应回填 entry.sessionFile
  await registry.prewarmSession({ cwd: dir });
  const warmRes = await registry.ensureManagedSession({ sessionId: "sess-warm", cwd: dir });
  assert.equal(warmRes.warmHit, true);
  assert.ok(warmRes.session.sessionFile, "热池命中必须回填 entry.sessionFile");

  // 2) 冷启动也应回填 entry.sessionFile
  const coldRes = await registry.ensureManagedSession({ sessionId: "sess-cold", cwd: dir });
  assert.equal(coldRes.warmHit, false);
  assert.ok(coldRes.session.sessionFile, "冷启动必须回填 entry.sessionFile");

  // 3) 显式传入不同 sessionFile 不得误复用
  const switchRes = await registry.ensureManagedSession({
    sessionId: "sess-cold",
    cwd: dir,
    sessionFile: otherSessFile
  });
  assert.equal(switchRes.reused, false);
  assert.equal(switchRes.created, true);
  assert.equal(switchRes.session.sessionFile, otherSessFile);

  // 4) 相同 sessionFile 允许复用
  const sameRes = await registry.ensureManagedSession({
    sessionId: "sess-cold",
    cwd: dir,
    sessionFile: otherSessFile
  });
  assert.equal(sameRes.reused, true);
});

test("PA v2 端到端：多客户端单播隔离、list_sessions/history、get_diff/file、get_models、模式模型切换、ask_user 与 cwd 越界拦截", async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-v2-"));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 5 }));

  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = tempHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const projDir = path.join(tempHome, "repo-proj");
  const subDir = path.join(projDir, "src");
  const outsideDir = path.join(tempHome, "outside-dir");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // 初始化真实 git 仓库以测 get_diff / get_diff_file
  const trackedFile = path.join(subDir, "app.ts");
  fs.writeFileSync(trackedFile, "export const v = 1;\n", "utf8");
  execFileSync("git", ["init"], { cwd: projDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: projDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: projDir, windowsHide: true });
  execFileSync("git", ["add", "."], { cwd: projDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: projDir, windowsHide: true });
  fs.writeFileSync(trackedFile, "export const v = 2;\nexport const key = 'sk-ant-leakedsecret1234567';\n", "utf8");
  fs.writeFileSync(path.join(projDir, "large.txt"), `${"L".repeat(420 * 1024)}\n`, "utf8");

  // 创建授权会话文件与自定义模型配置
  const agentDir = path.join(tempHome, ".equaxis", "agent");
  const sessDir = path.join(agentDir, "sessions", encodeSessionDirName(projDir));
  fs.mkdirSync(sessDir, { recursive: true });
  const histFile = path.join(sessDir, "hist-1.jsonl");
  fs.writeFileSync(
    histFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "hist-sess-1", timestamp: "2026-02-01T00:00:00.000Z", cwd: projDir }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-02-01T00:00:01.000Z", message: { role: "user", content: "检查代码", timestamp: 1769904001000 } }),
      JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-02-01T00:00:02.000Z", message: { role: "assistant", provider: "customp", model: "m-1", content: [{ type: "text", text: "好的" }], timestamp: 1769904002000 } })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        customp: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9999/v1",
          apiKey: "test-key",
          models: [{ id: "m-1", name: "Model One", reasoning: true, contextWindow: 128000 }]
        }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "customp", defaultModel: "m-1" }),
    "utf8"
  );

  const capturedResolves = [];
  const capturedEnsureOpts = [];
  const manager = createHubDaemonManager({
    stateDir: path.join(tempHome, "hub"),
    port: 0,
    sessionBackendFactory: (ctx) => {
      capturedEnsureOpts.push(ctx);
      let alive = false;
      const evListeners = new Set();
      return {
        start: async (opts) => {
          alive = true;
          capturedEnsureOpts.push(opts);
        },
        stop: async () => { alive = false; },
        isAlive: () => alive,
        onEvent: (fn) => { evListeners.add(fn); return () => evListeners.delete(fn); },
        onExit: () => () => {},
        getSessionFile: () => ctx.sessionFile || histFile,
        setMode: async () => true,
        setModel: async (p, m) => ({ provider: p, id: m }),
        setThinkingLevel: async (l) => l,
        prompt: async (p) => {
          for (const fn of evListeners) {
            fn({ type: "status", isRunning: true });
            if (p.message.includes("ask")) {
              fn({
                type: "approval_requested",
                approval: {
                  id: "ask-99",
                  toolName: "ask_user",
                  risk: "low",
                  summary: "Pick one",
                  interactionKind: "ask_user",
                  dialogMethod: "select",
                  options: ["A", "B"]
                }
              });
            } else {
              fn({ type: "agent_end" });
              fn({ type: "status", isRunning: false });
            }
          }
          return { disposition: "started" };
        },
        resolveApprovalDialog: async (id, decision, responseValue) => {
          capturedResolves.push({ id, decision, responseValue });
          for (const fn of evListeners) {
            fn({ type: "approval_resolved", id, decision });
            fn({ type: "agent_end" });
            fn({ type: "status", isRunning: false });
          }
          return true;
        },
        getPendingApprovals: () => []
      };
    }
  });
  const hub = await manager.startForeground({ inProcess: true, handleSignals: false });
  const hubToken = fs.readFileSync(manager.files.tokenFile, "utf8").trim();
  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({ host: "127.0.0.1", port: 0, token: relayToken });
  const uplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "node-v2",
    hubUrl: hub.url,
    hubToken,
    projects: [{ name: "repo-proj", path: projDir }],
    cwd: projDir,
    coalesceMs: 20,
    eventPollMs: 30
  });
  uplink.start();

  const msgsA = [];
  const msgsB = [];
  const wsA = new globalThis.WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${relayToken}`);
  const wsB = new globalThis.WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${relayToken}`);
  wsA.addEventListener("message", (e) => msgsA.push(JSON.parse(String(e.data))));
  wsB.addEventListener("message", (e) => msgsB.push(JSON.parse(String(e.data))));
  t.after(async () => {
    try { wsA.close(); } catch { /* catch-ok: 测试收尾忽略已关闭连接 */ }
    try { wsB.close(); } catch { /* catch-ok: 测试收尾忽略已关闭连接 */ }
    await uplink.stop();
    await relay.close();
    await manager.stop();
  });

  const waitFor = async (arr, pred, label) => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      const hit = arr.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timeout waiting for ${label}`);
  };
  await waitFor(msgsA, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "node-v2" && n.online), "online A");
  await waitFor(msgsB, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "node-v2" && n.online), "online B");

  const sendA = async (action, payload, cmdId = `a_${Math.random().toString(36).slice(2, 7)}`) => {
    wsA.send(JSON.stringify({ type: "client_cmd", cmdId, nodeId: "node-v2", action, payload, requestClientId: "spoofed-b" }));
    return await waitFor(msgsA, (m) => m.type === "cmd_result" && m.cmdId === cmdId, action);
  };

  // 1) 单播隔离：A 发起的查询结果仅到达 A，B 绝对收不到
  const listRes = await sendA("list_sessions", { cwd: projDir }, "unicast-list");
  assert.equal(listRes.ok, true);
  assert.equal(listRes.data.total, 1);
  assert.equal(listRes.data.sessions[0].sessionId, "hist-sess-1");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(msgsB.some((m) => m.type === "cmd_result" && m.cmdId === "unicast-list"), false);

  // 2) get_session_history 与越界拒绝
  const histRes = await sendA("get_session_history", { sessionFile: histFile });
  assert.equal(histRes.ok, true);
  assert.equal(histRes.data.messages.length, 2);
  const badHistRes = await sendA("get_session_history", { sessionFile: path.join(outsideDir, "evil.jsonl") });
  assert.equal(badHistRes.ok, false);
  assert.match(badHistRes.error, /outside authorized|does not exist/);

  // 3) get_models
  const modelsRes = await sendA("get_models", { cwd: projDir });
  assert.equal(modelsRes.ok, true);
  assert.equal(modelsRes.data.defaultProvider, "customp");
  assert.equal(modelsRes.data.defaultModel, "m-1");
  const customModel = modelsRes.data.models.find((m) => m.provider === "customp" && m.id === "m-1");
  assert.ok(customModel);
  assert.equal(customModel.configured, true);
  assert.equal(customModel.contextWindow, 128000);

  // 4) get_diff / get_diff_file 与路径穿越防线
  const diffRes = await sendA("get_diff", { cwd: projDir });
  assert.equal(diffRes.ok, true);
  assert.ok(diffRes.data.files.some((f) => f.path === "src/app.ts" && f.added >= 1));
  const diffFileRes = await sendA("get_diff_file", { cwd: projDir, filePath: "src/app.ts" });
  assert.equal(diffFileRes.ok, true);
  assert.ok(!diffFileRes.data.patch.includes("sk-ant-leakedsecret1234567"));
  const bigUntrackedRes = await sendA("get_diff_file", { cwd: projDir, filePath: "large.txt" });
  assert.equal(bigUntrackedRes.ok, true);
  assert.equal(bigUntrackedRes.data.truncated, true);
  assert.ok(Buffer.byteLength(bigUntrackedRes.data.patch, "utf8") <= 384 * 1024);
  const escapeDiffRes = await sendA("get_diff_file", { cwd: projDir, filePath: "../outside-dir/x.txt" });
  assert.equal(escapeDiffRes.ok, false);
  assert.match(escapeDiffRes.error, /escapes/);

  // 5) cwd 白名单校验（子目录放行，越界拒绝）
  const badCwdRes = await sendA("get_diff", { cwd: outsideDir });
  assert.equal(badCwdRes.ok, false);
  assert.match(badCwdRes.error, /outside authorized projects/);
  const subCwdRes = await sendA("get_diff", { cwd: subDir });
  assert.equal(subCwdRes.ok, true);

  // 6) dispatch_task 携带 sessionFile + set_mode + set_model + set_thinking + ask_user responseValue
  const badDispatchFile = await sendA("dispatch_task", { prompt: "hi", cwd: projDir, sessionFile: path.join(outsideDir, "x.jsonl") });
  assert.equal(badDispatchFile.ok, false);

  const dispRes = await sendA("dispatch_task", {
    prompt: "please ask user",
    cwd: projDir,
    sessionFile: histFile,
    permissionMode: "plan",
    thinkingLevel: "high"
  });
  assert.equal(dispRes.ok, true);
  assert.equal(fs.realpathSync.native(dispRes.data.sessionFile), fs.realpathSync.native(histFile));

  const modeRes = await sendA("set_mode", { sessionId: dispRes.data.sessionId, permissionMode: "acceptEdits" });
  assert.equal(modeRes.ok, true);
  assert.equal(modeRes.data.permissionMode, "acceptEdits");
  const setModelRes = await sendA("set_model", { sessionId: dispRes.data.sessionId, provider: "customp", modelId: "m-1" });
  assert.equal(setModelRes.ok, true);
  const thinkRes = await sendA("set_thinking", { sessionId: dispRes.data.sessionId, thinkingLevel: "xhigh" });
  assert.equal(thinkRes.ok, true);
  assert.equal(thinkRes.data.thinkingLevel, "xhigh");

  await waitFor(msgsA, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "node-v2" && n.pendingApprovalCount === 1), "ask_user pending");
  wsA.send(JSON.stringify({
    type: "approve_action",
    nodeId: "node-v2",
    sessionId: dispRes.data.sessionId,
    approvalId: "ask-99",
    decision: "approve",
    responseValue: "Option B"
  }));
  await waitFor(msgsA, (m) => m.type === "node_events" && m.events?.some((e) => e.type === "approval_resolved"), "ask_user resolved");
  assert.equal(capturedResolves[0].responseValue, "Option B");
});

test("M3 PWA 版本化静态资源与 Service Worker：三主题、#pair= 自动换领、turn_bound/outbox/IME 与安全排除边界", async (t) => {
  const { PA_PWA_ASSET_VERSION } = await import("../src/pa-relay/pwa-html.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-pwa-m3-"));
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: generateRelayToken(),
    stateFile: path.join(tmpDir, "relay.json")
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const verQ = encodeURIComponent(PA_PWA_ASSET_VERSION);
  const [htmlRes, cssRes, jsRes, swRes] = await Promise.all([
    fetch(`${relay.baseUrl}/`),
    fetch(`${relay.baseUrl}/app.css?v=${verQ}`),
    fetch(`${relay.baseUrl}/app.js?v=${verQ}`),
    fetch(`${relay.baseUrl}/sw.js`)
  ]);
  const [html, css, js, sw] = await Promise.all([
    htmlRes.text(),
    cssRes.text(),
    jsRes.text(),
    swRes.text()
  ]);

  assert.equal(htmlRes.status, 200);
  assert.ok(Buffer.byteLength(html, "utf8") < 72 * 1024);
  assert.ok(html.includes(`/app.css?v=${verQ}`));
  assert.ok(html.includes(`/app.js?v=${verQ}`));
  assert.ok(html.includes('id="btnPairCode"'));
  assert.ok(html.includes('id="advAuthDetails"'));
  assert.ok(html.includes('data-theme="obsidian"'));

  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("cache-control") || "", /immutable/);
  assert.ok(css.includes('[data-theme="obsidian"]'));
  assert.ok(css.includes("#7BD1BE"));
  assert.ok(css.includes('[data-theme="celadon"]'));
  assert.ok(css.includes("#286383"));
  assert.ok(css.includes('[data-theme="atelier"]'));
  assert.ok(css.includes("#F7F5EF"));
  assert.ok(css.includes("#9D4219"));

  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("cache-control") || "", /immutable/);
  assert.doesNotThrow(() => new Function(js));
  for (const needle of [
    "turn_bound",
    "dispatch_ack",
    "eq.pa.outbox",
    "resume_session",
    "dispatch_status",
    "compositionstart",
    "isComposing",
    "229",
    "/api/pair/claim",
    "/api/devices/revoke",
    "serviceWorker.register(\"/sw.js\")",
    "RTCPeerConnection",
    "rtc_signal",
    "2500",
    "直连"
  ]) {
    assert.ok(js.includes(needle), `PWA 脚本缺少关键能力片段: ${needle}`);
  }

  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get("cache-control") || "", /no-cache/);
  assert.doesNotThrow(() => new Function(sw));
  for (const excluded of ["/ws/", "/api/", "/healthz", "/sw.js"]) {
    assert.ok(sw.includes(excluded), `Service Worker 必须显式排除: ${excluded}`);
  }
});

test("Wave 2 回归：uplink 能力收敛、assertAuthorizedCwd 根与软链拦截、eventTimer 后置及 1008 停止重连", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-uplink-w2-"));
  const projDir = path.join(tmpDir, "proj");
  const outsideDir = path.join(tmpDir, "outside");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const escapeLink = path.join(projDir, "escape-link");
  fs.symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

  const hubCalls = [];
  const hubServer = http.createServer((req, res) => {
    hubCalls.push({ url: req.url, at: Date.now() });
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/events?since=0&limit=1")) {
      // 延迟返回初始 cursor，确认 eventTimer 不会在此之前抢跑轮询
      setTimeout(() => res.end(JSON.stringify({ ok: true, latestCursor: 42, events: [] })), 120);
      return;
    }
    if (req.url?.startsWith("/events?since=")) {
      res.end(JSON.stringify({ ok: true, latestCursor: 42, events: [] }));
      return;
    }
    if (req.url === "/status") {
      res.end(JSON.stringify({ ok: true, managedSessions: [], warmPool: { ready: false, warming: false, hits: 0, misses: 0 } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, approvals: [] }));
  });
  await new Promise((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubPort = hubServer.address().port;

  const createdSockets = [];
  const wsFactory = (url) => {
    const listeners = new Map();
    const sock = {
      url,
      readyState: 0,
      sent: [],
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      send(raw) {
        sock.sent.push(JSON.parse(String(raw)));
      },
      close(code = 1000, reason = "") {
        sock.readyState = 3;
        for (const fn of listeners.get("close") ?? []) fn({ code, reason });
      },
      emit(type, evt = {}) {
        if (type === "open") sock.readyState = 1;
        if (type === "close") sock.readyState = 3;
        for (const fn of listeners.get(type) ?? []) fn(evt);
      }
    };
    createdSockets.push(sock);
    return sock;
  };

  const uplink = createNodeUplink({
    relayUrl: "http://127.0.0.1:19999",
    token: "tok-test",
    nodeId: "uplink-w2",
    hubUrl: `http://127.0.0.1:${hubPort}`,
    hubToken: "hub-tok",
    cwd: projDir,
    projects: [{ name: "proj", path: projDir }],
    eventPollMs: 40,
    wsFactory
  });
  t.after(async () => {
    await uplink.stop();
    await new Promise((resolve) => hubServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  uplink.start();
  const s1 = createdSockets[0];
  s1.emit("open");
  // 在初始 cursor 返回前，pollHubEvents 不得提前请求 since=0&limit=100
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hubCalls.some((c) => c.url?.includes("limit=100")), false, "eventTimer must wait for initial cursor");

  await new Promise((r) => setTimeout(r, 150));
  const hello = s1.sent.find((f) => f.type === "node_hello");
  assert.ok(hello, "node_hello must be sent after initial cursor sync");
  assert.equal(hello.capabilities.includes("rtc_signal_v1"), false);
  assert.equal(hello.capabilities.includes("stream_seq_v1"), false);
  assert.equal(hello.capabilities.includes("desktop_prewarm_v1"), false);

  // 根路径与逃逸软链必须被 assertAuthorizedCwd 拒绝
  s1.emit("message", { data: JSON.stringify({ type: "cmd_dispatch", cmdId: "c-root", action: "get_diff", payload: { cwd: path.parse(projDir).root } }) });
  s1.emit("message", { data: JSON.stringify({ type: "cmd_dispatch", cmdId: "c-sym", action: "get_diff", payload: { cwd: escapeLink } }) });
  await new Promise((r) => setTimeout(r, 80));
  const rootRes = s1.sent.find((f) => f.cmdId === "c-root");
  const symRes = s1.sent.find((f) => f.cmdId === "c-sym");
  assert.equal(rootRes?.ok, false);
  assert.equal(symRes?.ok, false);

  // 收到 1008 吊销关闭码后必须永久停止重连
  s1.emit("close", { code: 1008, reason: "Revoked" });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(createdSockets.length, 1, "uplink must not reconnect after close code 1008");
});

test("Wave 2 回归：PWA 脚本 dStat 强转、streamId 轮换重置、willRetry、busyA 防锁死、retryCmd nodeId 与 rDiff po.err", () => {
  const js = buildPaPwaJs();
  assert.ok(js.includes("Number.isFinite(na)&&na>0?Math.trunc(na):0"));
  assert.ok(js.includes("if(th.streamId!==nextStreamId){th.streamId=nextStreamId;th.lastSeq=ev.seq;}"));
  assert.ok(js.includes('if(tp==="agent_end"){if(ev.willRetry===true)return;'));
  assert.ok(js.includes('if(po.err){$("diffPatch").innerHTML='));
  assert.ok(js.includes("25000,ob.nodeId"));
  assert.ok(js.includes('if(!ws||ws.readyState!==1){toast("WebSocket 未就绪，请重连后重试");return;}'));
  assert.ok(js.includes('if(ac==="resolve_approval")'));
});

test("CLI uplink 出站全通道脱敏：node_events、node_snapshot 审批摘要与 cmd_result 错误零明文凭据泄露", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-uplink-scrub-"));
  const projDir = path.join(tmpDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const nodeToken = "eqdv_node_secret_token_999999";
  const approvalSecret = "eqdv_approval_secret_888888";
  const hubToken = "hub_internal_token_777777";
  const apiKeyA = "sk-ant-api03-1234567890abcdefghijklmnop1234567890";
  const apiKeyB = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
  const bearerJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.sig123456789";

  let cursorPolls = 0;
  const hubServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/events?since=0&limit=1")) {
      res.end(JSON.stringify({ ok: true, latestCursor: 10, events: [] }));
      return;
    }
    if (req.url?.startsWith("/events?since=")) {
      cursorPolls += 1;
      if (cursorPolls === 1) {
        res.end(
          JSON.stringify({
            ok: true,
            latestCursor: 12,
            events: [
              {
                cursor: 11,
                event: {
                  type: "text_delta",
                  sessionId: "s-scrub-1",
                  delta: `Leaked: ${apiKeyA} Bearer ${bearerJwt} tok=${nodeToken} hub=${hubToken}`
                }
              },
              {
                cursor: 12,
                event: {
                  type: "approval_requested",
                  sessionId: "s-scrub-1",
                  approval: {
                    id: "ap-scrub-1",
                    sessionId: "s-scrub-1",
                    toolName: "bash",
                    risk: "high",
                    summary: `curl -H "Authorization: Bearer ${bearerJwt}" ${apiKeyB} ${approvalSecret}`,
                    apiKey: apiKeyA
                  }
                }
              },
              {
                cursor: 13,
                event: {
                  type: "tool_end",
                  sessionId: "s-scrub-1",
                  toolCallId: "tc-deep-1",
                  // 嵌套 10 层超过 depth 8，验证不会 fail-open 泄漏明文密钥
                  result: { l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { l10: `deep=${apiKeyA} tok=${nodeToken}` } } } } } } } } } }
                }
              }
            ]
          })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, latestCursor: 12, events: [] }));
      return;
    }
    if (req.url === "/status") {
      res.end(JSON.stringify({ ok: true, managedSessions: [], warmPool: { ready: false, warming: false, hits: 0, misses: 0 } }));
      return;
    }
    if (req.url === "/approvals") {
      res.end(
        JSON.stringify({
          ok: true,
          approvals: [
            {
              id: "ap-snap-1",
              sessionId: "s-scrub-1",
              cwd: projDir,
              toolName: "bash",
              risk: "high",
              summary: `export ANTHROPIC_API_KEY=${apiKeyA} && echo ${nodeToken} ${approvalSecret}`,
              createdAt: new Date().toISOString()
            }
          ]
        })
      );
      return;
    }
    if (req.url === "/sessions/ensure") {
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          ok: false,
          error: `Upstream failed with ${apiKeyB}, token=${nodeToken}, hub=${hubToken}, secret=${approvalSecret}`
        })
      );
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubPort = hubServer.address().port;

  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: nodeToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const uplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: nodeToken,
    approvalSecret,
    nodeId: "uplink-scrub-node",
    hubUrl: `http://127.0.0.1:${hubPort}`,
    hubToken,
    cwd: projDir,
    projects: [{ name: "proj", path: projDir }],
    eventPollMs: 30,
    coalesceMs: 10
  });

  const clientWs = new WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(nodeToken)}`);
  const clientMsgs = [];
  clientWs.addEventListener("message", (evt) => clientMsgs.push(JSON.parse(String(evt.data))));
  await new Promise((resolve, reject) => {
    clientWs.addEventListener("open", resolve, { once: true });
    clientWs.addEventListener("error", reject, { once: true });
  });

  t.after(async () => {
    try { clientWs.close(); } catch { /* catch-ok: 测试清理 */ }
    await uplink.stop();
    await relay.close();
    await new Promise((resolve) => hubServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  uplink.start();

  // 等待流式事件与快照均送达真实客户端
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const tmr = setInterval(() => {
      const hasEv = clientMsgs.some((m) => m.type === "node_events" && m.events?.some((e) => e.type === "text_delta"));
      const hasSnap = clientMsgs.some((m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "uplink-scrub-node" && n.pendingApprovals?.length > 0));
      if (hasEv && hasSnap) {
        clearInterval(tmr);
        resolve();
      } else if (Date.now() - start > 4000) {
        clearInterval(tmr);
        reject(new Error("Timed out waiting for node_events and node_snapshot"));
      }
    }, 25);
  });

  // 触发一条会返回带密钥报错的 dispatch_task
  clientWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-err-scrub-1",
      nodeId: "uplink-scrub-node",
      action: "dispatch_task",
      payload: { prompt: "trigger error", cwd: projDir }
    })
  );
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const tmr = setInterval(() => {
      if (clientMsgs.some((m) => m.type === "cmd_result" && m.cmdId === "cmd-err-scrub-1")) {
        clearInterval(tmr);
        resolve();
      } else if (Date.now() - start > 4000) {
        clearInterval(tmr);
        reject(new Error("Timed out waiting for cmd_result"));
      }
    }, 25);
  });

  // 校验整个客户端收到的所有帧中不得出现任何明文敏感值
  const serializedAll = JSON.stringify(clientMsgs);
  for (const secret of [nodeToken, approvalSecret, hubToken, apiKeyA, apiKeyB, bearerJwt]) {
    assert.equal(serializedAll.includes(secret), false, `Outbound relay frame leaked secret: ${secret.slice(0, 12)}...`);
  }
});

test("Legacy PWA 真实脚本运行态回归（PA-02 身份隔离/迟到 cmd_result 拒收、PA-05 待发队列不静默丢弃、deviceId 传参、agent_end 收敛工具与离线队列 nodeId）", async () => {
  const vm = await import("node:vm");
  const js = buildPaPwaJs({ defaultRelayUrl: "http://127.0.0.1:18787" });

  // 构造最小真实 DOM + localStorage + WebSocket 运行沙箱执行完整 PWA 脚本
  const lsMap = new Map([["eq.pa.token", "tok_identity_A"]]);
  const localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k)
  };
  const elements = new Map();
  const makeEl = (id = "") => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      id,
      value: "",
      innerHTML: "",
      textContent: "",
      placeholder: "",
      className: "",
      open: false,
      style: {},
      dataset: {},
      options: [],
      scrollHeight: 100,
      scrollTop: 0,
      clientHeight: 100,
      firstElementChild: { classList: { toggle() {} } },
      classList: {
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(t, fn) {
        const list = listeners.get(t) ?? [];
        list.push(fn);
        listeners.set(t, list);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      closest: () => null,
      focus() {},
      onclick: null,
      onchange: null,
      oninput: null,
      onkeydown: null,
      onscroll: null,
      onsubmit: null
    };
    return el;
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const docListeners = new Map();
  const createdSockets = [];
  const createdDataChannels = [];
  class FakeRtcPc {
    createDataChannel() {
      const dc = {
        readyState: "open",
        closed: false,
        sent: [],
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send(raw) { this.sent.push(JSON.parse(String(raw))); },
        close() { this.readyState = "closed"; this.closed = true; }
      };
      createdDataChannels.push(dc);
      return dc;
    }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async setLocalDescription() {}
    close() {}
  }
  class FakeBrowserWs {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      createdSockets.push(this);
    }
    send(raw) { this.sent.push(JSON.parse(String(raw))); }
    close(code = 1000, reason = "") {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    emit(frame) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    Event: class FakeEvent { constructor(type) { this.type = type; } preventDefault() {} },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
    clearInterval,
    localStorage,
    WebSocket: FakeBrowserWs,
    RTCPeerConnection: FakeRtcPc,
    navigator: { platform: "TestPlatform" },
    location: { origin: "http://127.0.0.1:18787", pathname: "/", search: "", hash: "" },
    history: { replaceState() {} },
    document: {
      visibilityState: "visible",
      documentElement: { dataset: {} },
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(t, fn) {
        const list = docListeners.get(t) ?? [];
        list.push(fn);
        docListeners.set(t, list);
      },
      createElement: () => makeEl()
    },
    window: null
  };
  sandbox.window = {
    __EQ_PA_CFG__: { defaultRelayUrl: "http://127.0.0.1:18787" },
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    SpeechRecognition: undefined,
    webkitSpeechRecognition: undefined
  };

  vm.runInNewContext(js, sandbox);
  const wsA = createdSockets[0];
  assert.ok(wsA, "PWA should open WebSocket for identity A");

  // 1) wsUrl 必须携带 deviceId 参数
  const parsedWsUrl = new URL(wsA.url);
  assert.ok(parsedWsUrl.searchParams.get("deviceId"), "PWA wsUrl must include deviceId query param");

  wsA.open();
  wsA.emit({
    type: "fleet_state",
    nodes: [{ nodeId: "node-1", deviceId: "node-1", name: "PC1", platform: "win32", online: true, capabilities: ["rtc_signal_v1"], projects: [{ name: "p", path: "/p" }], sessions: [], pendingApprovals: [] }],
    offlineQueue: [{ id: "oq-1", nodeId: "node-1", payload: { prompt: "hi" }, status: "queued" }]
  });
  await new Promise((r) => setTimeout(r, 20));
  const dcA = createdDataChannels[0];
  assert.ok(dcA, "identity A should initiate WebRTC DataChannel");
  dcA.onopen?.();

  // 2) PA-05: 连续离线排队 32 条消息，第 1 条不得被静默挤掉 (slice(-30) 缺陷)
  wsA.readyState = 3; // 模拟未联网
  for (let i = 1; i <= 32; i += 1) {
    getEl("promptBox").value = `offline-msg-${i}`;
    getEl("composer").onsubmit({ preventDefault() {} });
  }
  const storedOutboxKey = [...lsMap.keys()].find((k) => k === "eq.pa.outbox" || k.startsWith("eq.pa.outbox:"));
  assert.ok(storedOutboxKey, "outbox should be persisted in localStorage");
  const savedOutboxA = JSON.parse(lsMap.get(storedOutboxKey));
  assert.equal(savedOutboxA.length, 32, "PA-05: queueing 32 items must not silently evict items 1-2");
  assert.equal(savedOutboxA[0].prompt, "offline-msg-1");
  assert.equal(savedOutboxA[31].prompt, "offline-msg-32");

  // 3) 离线队列点击操作 (data-qdel) 必须携带 nodeId
  wsA.readyState = 1;
  const clickHandlers = docListeners.get("click") ?? [];
  const qdelBtn = makeEl("qdel");
  qdelBtn.dataset = { qdel: "oq-1", qnid: "node-1" };
  for (const fn of clickHandlers) {
    await fn({ target: { closest: () => qdelBtn } });
  }
  const dropFrame = wsA.sent.find((f) => f.type === "drop_offline_item");
  assert.equal(dropFrame?.id, "oq-1");
  assert.equal(dropFrame?.nodeId, "node-1", "PWA drop_offline_item must include nodeId");

  // 4) agent_end (willRetry !== true) 必须清理运行中工具卡片且退出 running 状态
  wsA.emit({
    type: "node_events",
    nodeId: "node-1",
    events: [
      { type: "status", sessionId: "s-tool-1", isRunning: true },
      { type: "tool_start", sessionId: "s-tool-1", toolCallId: "tc-1", toolName: "bash", args: { command: "ls" } },
      { type: "agent_end", sessionId: "s-tool-1", willRetry: false }
    ]
  });
  // 打开该会话确认渲染不含“执行中”运行态
  const sessBtn = makeEl("sess");
  sessBtn.dataset = { sid: "s-tool-1", sfile: "", scwd: "/p" };
  for (const fn of clickHandlers) {
    await fn({ target: { closest: () => sessBtn } });
  }
  assert.equal(getEl("messagesList").innerHTML.includes("is-running"), false, "agent_end must settle running tool cards");

  // 4b) agent_settled 也必须收敛 running 工具卡片，且 fleet_state isRunning=false 同样收敛
  wsA.emit({
    type: "node_events",
    nodeId: "node-1",
    events: [
      { type: "status", sessionId: "s-settled-1", isRunning: true },
      { type: "tool_start", sessionId: "s-settled-1", toolCallId: "tc-set-1", toolName: "bash", args: { command: "pwd" } },
      { type: "agent_end", sessionId: "s-settled-1", willRetry: true },
      { type: "agent_settled", sessionId: "s-settled-1" }
    ]
  });
  const settledBtn = makeEl("settledSess");
  settledBtn.dataset = { sid: "s-settled-1", sfile: "", scwd: "/p" };
  for (const fn of clickHandlers) {
    await fn({ target: { closest: () => settledBtn } });
  }
  assert.equal(getEl("messagesList").innerHTML.includes("is-running"), false, "agent_settled must settle running tool cards");

  // 5) PA-02: 直接通过 btnConnect 切换身份 B（不经 btnLogout）必须关闭旧 RTC DataChannel 并拦截旧 DC 迟到消息
  getEl("tokenInput").value = "tok_identity_B";
  getEl("btnConnect").onclick();
  assert.equal(dcA.closed, true, "identity switch via btnConnect must close previous identity WebRTC DataChannel");
  const wsB = createdSockets[createdSockets.length - 1];
  wsB.open();
  wsB.emit({
    type: "fleet_state",
    nodes: [{ nodeId: "node-1", name: "PC1", platform: "win32", online: true, projects: [{ name: "p", path: "/p" }], sessions: [], pendingApprovals: [] }],
    offlineQueue: []
  });
  assert.equal(getEl("messagesList").innerHTML.includes("offline-msg-1"), false, "PA-02: identity B must not see identity A outbox");

  // 模拟旧身份 A 的过期 DataChannel 延迟投递 node_events -> 必须被 rtc!==slot 拦截
  dcA.onmessage?.({
    data: JSON.stringify({
      type: "node_events",
      nodeId: "node-1",
      events: [{ type: "text_delta", sessionId: "s-dc-leak", delta: "OLD_RTC_IDENTITY_A_LEAK" }]
    })
  });
  const dcLeakBtn = makeEl("dcLeakSess");
  dcLeakBtn.dataset = { sid: "s-dc-leak", sfile: "", scwd: "/p" };
  for (const fn of clickHandlers) {
    await fn({ target: { closest: () => dcLeakBtn } });
  }
  assert.equal(getEl("messagesList").innerHTML.includes("OLD_RTC_IDENTITY_A_LEAK"), false, "stale RTC DataChannel message must be dropped after identity switch");

  // 向身份 B 注入未在 pCmds 登记的迟到 get_session_history cmd_result -> 必须被丢弃
  wsB.emit({
    type: "cmd_result",
    cmdId: "stale_identity_A_cmd_999",
    nodeId: "node-1",
    action: "get_session_history",
    ok: true,
    data: {
      sessionId: "s-secret-A",
      messages: [{ id: "m-secret", role: "assistant", text: "IDENTITY_A_PRIVATE_SECRET" }]
    }
  });
  const secretSessBtn = makeEl("secretSess");
  secretSessBtn.dataset = { sid: "s-secret-A", sfile: "", scwd: "/p" };
  for (const fn of clickHandlers) {
    await fn({ target: { closest: () => secretSessBtn } });
  }
  assert.equal(getEl("messagesList").innerHTML.includes("IDENTITY_A_PRIVATE_SECRET"), false, "stale cmd_result must be rejected");

  // 重新登录身份 A 后，其隔离落盘的 32 条未发待办仍可找回 (PA-02)
  getEl("btnLogout").onclick();
  getEl("tokenInput").value = "tok_identity_A";
  getEl("btnConnect").onclick();
  const wsA2 = createdSockets[createdSockets.length - 1];
  wsA2.open();
  wsA2.emit({
    type: "fleet_state",
    nodes: [{ nodeId: "node-1", name: "PC1", platform: "win32", online: true, projects: [{ name: "p", path: "/p" }], sessions: [], pendingApprovals: [] }],
    offlineQueue: []
  });
  assert.equal(getEl("messagesList").innerHTML.includes("offline-msg-1"), true, "PA-02: identity A recovers its own unsent outbox on re-auth");
});
