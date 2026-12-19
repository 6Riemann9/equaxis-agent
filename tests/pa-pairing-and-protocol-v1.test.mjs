import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import { createNodeUplink } from "../src/pa-relay/uplink.mjs";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import {
  MAX_PAIR_ATTEMPTS,
  PA_NODE_CAPABILITIES,
  PA_RELAY_CAPABILITIES,
  computeDispatchPayloadHash,
  computePairVerifyCode,
  createEventCoalescer,
  generateRelayToken,
  normalizeNodeHello,
  signApprovalAction,
  verifyApprovalAction
} from "../src/pa-relay/protocol.mjs";

function waitForMsg(list, predicate, label, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = list.find(predicate);
      if (hit) return resolve(hit);
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Timed out waiting for ${label}; got ${JSON.stringify(list.slice(-4))}`));
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

test("M1 协议：首段非空正文即时 flush（思考片段不消耗首段机会）与幂等载荷摘要", () => {
  const batches = [];
  const coalescer = createEventCoalescer({
    flushMs: 250,
    immediateFirstText: true,
    onFlush: (ev) => batches.push(ev)
  });

  // thinking_delta 不应触发首段正文机会，先保留在窗口队列等待
  coalescer.push({ sessionId: "s1", turnId: "t1", type: "thinking_delta", delta: "先思考..." });
  assert.equal(batches.length, 0);

  // 首段可见 text_delta 到达时，按原序把思考片段连同首段正文立刻一并推出
  coalescer.push({ sessionId: "s1", turnId: "t1", type: "text_delta", delta: "第一段" });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);
  assert.equal(batches[0][0].type, "thinking_delta");
  assert.equal(batches[0][1].delta, "第一段");

  // 同一轮后续 text_delta 恢复窗口合批，不每字立即刷
  coalescer.push({ sessionId: "s1", turnId: "t1", type: "text_delta", delta: "第" });
  coalescer.push({ sessionId: "s1", turnId: "t1", type: "text_delta", delta: "二段" });
  assert.equal(batches.length, 1);

  coalescer.push({ sessionId: "s1", turnId: "t1", type: "agent_end" });
  assert.equal(batches.length, 2);
  assert.equal(batches[1][0].delta, "第二段");
  coalescer.dispose();

  // 能力声明与稳定摘要
  const hello = normalizeNodeHello({ nodeId: "pc-1", capabilities: PA_NODE_CAPABILITIES });
  assert.deepEqual(hello.capabilities, PA_NODE_CAPABILITIES);
  const h1 = computeDispatchPayloadHash("dispatch_task", { cwd: "/a", prompt: "hi", meta: { b: 2, a: 1 } });
  const h2 = computeDispatchPayloadHash("dispatch_task", { prompt: "hi", meta: { a: 1, b: 2 }, cwd: "/a" });
  const h3 = computeDispatchPayloadHash("dispatch_task", { cwd: "/a", prompt: "hi2", meta: { a: 1, b: 2 } });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test("M1 配对与安全：6位配对码认领、防连错5次锁定、单次消费擦除与独立节点审批签名", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-m1-pair-"));
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tempDir, "relay-state.json")
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1) 创建配对票据（未授权禁止创建）
  const unauthCreate = await fetch(`${relay.baseUrl}/api/pair/create`, { method: "POST" });
  assert.equal(unauthCreate.status, 401);

  const createRes = await fetch(`${relay.baseUrl}/api/pair/create`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  const ticket = await createRes.json();
  assert.equal(createRes.status, 200);
  assert.match(ticket.pairCode, /^\d{6}$/);
  assert.equal(ticket.pairUrl, `#pair=${ticket.pairId}`);
  assert.equal(ticket.maxAttempts, MAX_PAIR_ATTEMPTS);

  // 2) 新手机认领，验证 4 位核对码一致且重复消费被拒绝
  const claimRes = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairCode: ticket.pairCode,
      deviceId: "phone-android-1",
      deviceName: "Pixel 9",
      role: "client",
      platform: "android"
    })
  });
  const claimed = await claimRes.json();
  assert.equal(claimRes.status, 200);
  assert.equal(claimed.status, "pending_approval");
  assert.equal(claimed.verifyCode, computePairVerifyCode(ticket.pairId, "phone-android-1"));

  const dupClaim = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairId: ticket.pairId,
      deviceId: "phone-attacker",
      deviceName: "Evil",
      role: "client"
    })
  });
  assert.equal(dupClaim.status, 409);

  // 3) 批准并一次性领取凭证，二次读取明文必须已擦除
  const appRes = await fetch(`${relay.baseUrl}/api/pair/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: ticket.pairId })
  });
  assert.equal(appRes.status, 200);

  const wrongDevStatus = await fetch(
    `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=other`,
    { headers: { "X-Equaxis-Claim-Secret": claimed.claimSecret } }
  );
  assert.equal(wrongDevStatus.status, 403);

  // 未携带或错误 claimSecret 即使知道 pairId+deviceId 也严禁抢夺明文凭证
  const missingSecretStatus = await fetch(
    `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=phone-android-1`
  );
  assert.equal(missingSecretStatus.status, 403);
  const wrongSecretStatus = await fetch(
    `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=phone-android-1`,
    { headers: { "X-Equaxis-Claim-Secret": "eqcs_forged" } }
  );
  assert.equal(wrongSecretStatus.status, 403);

  const okStatus = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=phone-android-1`,
      { headers: { "X-Equaxis-Claim-Secret": claimed.claimSecret } }
    )
  ).json();
  assert.equal(okStatus.status, "approved");
  assert.match(okStatus.deviceToken, /^eqdv_/);
  assert.deepEqual(okStatus.relayCapabilities, PA_RELAY_CAPABILITIES);

  const secondPoll = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=phone-android-1`,
      { headers: { "X-Equaxis-Claim-Secret": claimed.claimSecret } }
    )
  ).json();
  assert.equal(secondPoll.status, "consumed");
  assert.equal(secondPoll.deviceToken, undefined, "单次领取后服务端严禁继续吐出明文凭证");

  // 4) 新电脑再用另一张票据输错 5 次触发锁定作废
  const ticket2 = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    })
  ).json();
  for (let i = 1; i <= 5; i += 1) {
    const badRes = await fetch(`${relay.baseUrl}/api/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairCode: ticket2.pairCode === "000000" ? "111111" : "000000",
        deviceId: "pc-guess",
        deviceName: "Guess",
        role: "node"
      })
    });
    assert.equal(badRes.status, i === 5 ? 429 : 401);
  }
  const lockedRes = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairCode: ticket2.pairCode,
      deviceId: "pc-real",
      deviceName: "Real PC",
      role: "node"
    })
  });
  assert.notEqual(lockedRes.status, 200, "连错 5 次锁定的票据哪怕再用正确码也不能再认领");

  // 5) 配对第 2 台电脑为独立 node，验证独立审批签名 + device_revoke 不影响手机
  const ticket3 = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${okStatus.deviceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    })
  ).json();
  const claim3 = await (
    await fetch(`${relay.baseUrl}/api/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairCode: ticket3.pairCode,
        deviceId: "pc-home-2",
        deviceName: "家里主机",
        role: "node",
        platform: "win32"
      })
    })
  ).json();
  assert.ok(claim3.claimSecret, "claim 必须下发一次性 claimSecret");
  await fetch(`${relay.baseUrl}/api/pair/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${okStatus.deviceToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: ticket3.pairId })
  });
  const pcStatus = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket3.pairId)}&deviceId=pc-home-2`,
      { headers: { "X-Equaxis-Claim-Secret": claim3.claimSecret } }
    )
  ).json();
  assert.match(pcStatus.deviceToken, /^eqdv_/);
  assert.match(pcStatus.approvalSecret, /^eqdv_/);

  const phoneMsgs = [];
  const nodeMsgs = [];
  const otherClientMsgs = [];
  const wsPhone = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(okStatus.deviceToken)}`
  );
  const wsNode = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/node?nodeId=pc-home-2&token=${encodeURIComponent(pcStatus.deviceToken)}`
  );
  const wsOther = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(masterToken)}&deviceId=client-observer`
  );
  t.after(() => {
    try { wsPhone.close(); } catch { /* catch-ok: 测试清理 */ }
    try { wsNode.close(); } catch { /* catch-ok: 测试清理 */ }
    try { wsOther.close(); } catch { /* catch-ok: 测试清理 */ }
  });

  wsPhone.addEventListener("message", (e) => phoneMsgs.push(JSON.parse(String(e.data))));
  wsNode.addEventListener("message", (e) => nodeMsgs.push(JSON.parse(String(e.data))));
  wsOther.addEventListener("message", (e) => otherClientMsgs.push(JSON.parse(String(e.data))));

  await waitForMsg(
    phoneMsgs,
    (m) =>
      m.type === "fleet_state" &&
      Array.isArray(m.relayCapabilities) &&
      m.relayCapabilities.includes("pair_code_v1") &&
      m.nodes?.some((n) => n.nodeId === "pc-home-2" && n.online),
    "paired node online"
  );

  // 定向 rtc_signal：仅到达 targetDeviceId，第三台旁观客户端绝对收不到；过期帧立即拦截
  wsPhone.send(
    JSON.stringify({
      type: "rtc_signal",
      connGen: "g1",
      targetDeviceId: "pc-home-2",
      signalType: "offer",
      payload: { sdp: "v=0..." },
      expiresAt: Date.now() + 30_000
    })
  );
  const sig = await waitForMsg(nodeMsgs, (m) => m.type === "rtc_signal" && m.connGen === "g1", "rtc offer");
  assert.equal(sig.fromDeviceId, "phone-android-1");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(otherClientMsgs.some((m) => m.type === "rtc_signal"), false, "rtc_signal 严禁广播给第三方");

  wsPhone.send(
    JSON.stringify({
      type: "rtc_signal",
      connGen: "g-expired",
      targetDeviceId: "pc-home-2",
      signalType: "offer",
      payload: {},
      expiresAt: Date.now() - 10
    })
  );
  const sigErr = await waitForMsg(phoneMsgs, (m) => m.type === "rtc_signal_error" && m.connGen === "g-expired", "expired signal err");
  assert.equal(sigErr.reason, "expired");

  // 独立审批签名测试（节点仅凭自己的 approvalSecret 验签通过，用 masterToken 反而验不过）
  wsPhone.send(
    JSON.stringify({
      type: "approve_action",
      nodeId: "pc-home-2",
      sessionId: "s-1",
      approvalId: "ap-1",
      decision: "approve"
    })
  );
  const appCmd = await waitForMsg(nodeMsgs, (m) => m.type === "cmd_dispatch" && m.action === "resolve_approval", "resolve_approval");
  assert.equal(
    verifyApprovalAction(pcStatus.approvalSecret, {
      nodeId: "pc-home-2",
      sessionId: "s-1",
      approvalId: "ap-1",
      decision: "approve",
      exp: appCmd.payload.exp,
      sig: appCmd.payload.sig
    }).ok,
    true
  );
  assert.equal(
    verifyApprovalAction(masterToken, {
      nodeId: "pc-home-2",
      sessionId: "s-1",
      approvalId: "ap-1",
      decision: "approve",
      exp: appCmd.payload.exp,
      sig: appCmd.payload.sig
    }).ok,
    false
  );

  // 6) 单设备撤销：撤销 phone-android-1，其 WS 立即断开且不能再用旧凭证重连，但 pc-home-2 与 wsOther 继续在线
  let phoneClosedCode = 0;
  wsPhone.addEventListener("close", (e) => {
    phoneClosedCode = e.code;
  });
  const revRes = await fetch(`${relay.baseUrl}/api/devices/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "phone-android-1" })
  });
  assert.equal(revRes.status, 200);
  await waitForMsg([{ ok: phoneClosedCode }], () => phoneClosedCode === 1008, "revoked ws close", 2000);

  const revokedAuthRes = await fetch(`${relay.baseUrl}/api/devices`, {
    headers: { Authorization: `Bearer ${okStatus.deviceToken}` }
  });
  assert.equal(revokedAuthRes.status, 401);
  assert.equal(wsNode.readyState, 1, "同舰队其他未撤销设备必须保持在线");

  // 验证 signApprovalAction 的导出兼容性
  assert.ok(signApprovalAction("s", { nodeId: "n", sessionId: "s", approvalId: "a", decision: "deny", exp: Date.now() + 1000 }));
});

test("M2 uplink：dispatch_ack + turn_bound 提前发送、重复 cmdId 幂等、conflict 与 dispatch_status", async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-uplink-m2-"));
  const projDir = path.join(tempHome, "repo");
  fs.mkdirSync(projDir, { recursive: true });
  let promptCalls = 0;

  const hubManager = createHubDaemonManager({
    stateDir: path.join(tempHome, "hub"),
    port: 0,
    sessionBackendFactory: (ctx) => {
      const listeners = new Set();
      let alive = false;
      return {
        start: async () => { alive = true; },
        stop: async () => { alive = false; },
        isAlive: () => alive,
        onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        onExit: () => () => {},
        getSessionFile: () => ctx.sessionFile || path.join(tempHome, "up-m2.jsonl"),
        setMode: async () => true,
        setModel: async (p, m) => ({ provider: p, id: m }),
        setThinkingLevel: async (l) => l,
        prompt: async () => {
          promptCalls += 1;
          for (const fn of listeners) {
            fn({ type: "status", isRunning: true });
            fn({ type: "agent_end" });
            fn({ type: "status", isRunning: false });
          }
          return { disposition: "started" };
        },
        resolveApprovalDialog: async () => true,
        getPendingApprovals: () => []
      };
    }
  });
  const hub = await hubManager.startForeground({ inProcess: true, handleSignals: false });
  const hubToken = fs.readFileSync(hubManager.files.tokenFile, "utf8").trim();
  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({ host: "127.0.0.1", port: 0, token: relayToken });

  const uplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "uplink-m2-1",
    hubUrl: hub.url,
    hubToken,
    projects: [{ name: "repo", path: projDir }],
    cwd: projDir,
    coalesceMs: 15,
    eventPollMs: 30
  });
  uplink.start();

  const clientMsgs = [];
  const wsClient = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(relayToken)}`
  );
  wsClient.addEventListener("message", (e) => clientMsgs.push(JSON.parse(String(e.data))));

  t.after(async () => {
    try { wsClient.close(); } catch { /* catch-ok: 测试清理 */ }
    await uplink.stop();
    await relay.close();
    await hubManager.stop();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  await waitForMsg(
    clientMsgs,
    (m) =>
      m.type === "fleet_state" &&
      m.nodes?.some((n) => n.nodeId === "uplink-m2-1" && n.online && n.capabilities?.includes("dispatch_ack_v1")),
    "uplink online with capabilities"
  );

  wsClient.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "up-dedup-1",
      nodeId: "uplink-m2-1",
      action: "dispatch_task",
      payload: { prompt: "Uplink 幂等测试", cwd: projDir }
    })
  );

  await waitForMsg(clientMsgs, (m) => m.type === "dispatch_ack" && m.cmdId === "up-dedup-1" && m.stage === "received", "ack received");
  await waitForMsg(clientMsgs, (m) => m.type === "turn_bound" && m.cmdId === "up-dedup-1", "turn_bound");
  const ok1 = await waitForMsg(clientMsgs, (m) => m.type === "cmd_result" && m.cmdId === "up-dedup-1", "cmd_result 1");
  assert.equal(ok1.ok, true);
  assert.equal(promptCalls, 1);

  wsClient.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "up-dedup-1",
      nodeId: "uplink-m2-1",
      action: "dispatch_task",
      payload: { prompt: "Uplink 幂等测试", cwd: projDir }
    })
  );
  await waitForMsg(
    clientMsgs,
    () => clientMsgs.filter((m) => m.type === "cmd_result" && m.cmdId === "up-dedup-1").length === 2,
    "cmd_result dup"
  );
  assert.equal(promptCalls, 1);

  wsClient.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "up-dedup-status",
      nodeId: "uplink-m2-1",
      action: "dispatch_status",
      payload: { cmdId: "up-dedup-1" }
    })
  );
  const stRes = await waitForMsg(clientMsgs, (m) => m.type === "cmd_result" && m.cmdId === "up-dedup-status", "dispatch_status");
  assert.equal(stRes.ok, true);
  assert.equal(stRes.data.status, "completed");
});
