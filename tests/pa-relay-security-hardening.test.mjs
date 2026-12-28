import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import { generateRelayToken, verifyApprovalAction } from "../src/pa-relay/protocol.mjs";
import { upgradeToWebSocket } from "../src/pa-relay/ws-server.mjs";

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

function buildClientWsFrame(opcode, payloadBuf, { fin = true, masked = true } = {}) {
  const len = payloadBuf.length;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.from([b0, maskBit | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) {
    return Buffer.concat([header, payloadBuf]);
  }
  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function sendRawUpgrade(port, reqPath) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(
        [
          `GET ${reqPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          ""
        ].join("\r\n")
      );
    });
    let headBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      const idx = headBuf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        socket.off("data", onData);
        const statusLine = headBuf.subarray(0, idx).toString("utf8").split("\r\n")[0];
        const statusCode = Number(statusLine.split(" ")[1] || 0);
        resolve({ statusCode, socket, rest: headBuf.subarray(idx + 4) });
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

test("PA Relay 安全加固：节点冒充拒连、node 角色禁调管理面、并发配对防全局锁死与响应头/healthz 去敏", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-sec-"));
  const masterToken = generateRelayToken();
  // 默认不传 host 必须仅监听 127.0.0.1
  const relay = await startLocalPaRelay({
    port: 0,
    token: masterToken,
    stateFile: path.join(tempDir, "relay-state.json")
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
  });

  assert.equal(relay.host, "127.0.0.1", "local relay must default to loopback 127.0.0.1");

  // 1) /healthz 去敏且带安全响应头；旧 PWA 带 legacy-deprecated 标示
  const healthRes = await fetch(`${relay.baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
  assert.equal(healthRes.headers.get("referrer-policy"), "no-referrer");
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal("nodesOnline" in health, false, "unauthenticated /healthz must not leak fleet topology");
  assert.equal("nodesTotal" in health, false);
  assert.equal("offlineQueued" in health, false);

  const pwaRes = await fetch(`${relay.baseUrl}/`);
  assert.equal(pwaRes.headers.get("x-equaxis-pwa"), "legacy-deprecated");

  // 2) 并发 2 张 open 票据：错码 5 次仅锁定猜码 deviceId，绝不连坐锁死无关票据
  const t1 = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    })
  ).json();
  const t2 = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    })
  ).json();
  const badCode = [t1.pairCode, t2.pairCode].includes("999999") ? "888888" : "999999";
  for (let i = 1; i <= 5; i += 1) {
    const r = await fetch(`${relay.baseUrl}/api/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairCode: badCode,
        deviceId: "attacker-bruteforce",
        deviceName: "Attacker",
        role: "client"
      })
    });
    assert.equal(r.status, i === 5 ? 429 : 401);
  }
  // 无关合法设备仍可用 t1 / t2 成功认领
  const legClaim1 = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairCode: t1.pairCode,
      deviceId: "node-legit-1",
      deviceName: "Legit Node 1",
      role: "node",
      platform: "win32"
    })
  });
  assert.equal(legClaim1.status, 200);
  const legData1 = await legClaim1.json();
  assert.ok(legData1.claimSecret);

  const legClaim2 = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairCode: t2.pairCode,
      deviceId: "node-legit-2",
      deviceName: "Legit Node 2",
      role: "node",
      platform: "linux"
    })
  });
  assert.equal(legClaim2.status, 200);

  // 批准 node-legit-1 拿到其单设备 node 凭据
  const appNode1 = await fetch(`${relay.baseUrl}/api/pair/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: t1.pairId })
  });
  assert.equal(appNode1.status, 200);
  const stNode1 = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(t1.pairId)}&deviceId=node-legit-1`,
      { headers: { "X-Equaxis-Claim-Secret": legData1.claimSecret } }
    )
  ).json();
  assert.equal(stNode1.status, "approved");
  const nodeToken = stNode1.deviceToken;

  // 3) node 角色凭据严禁调用 HTTP 管理面（pair_create / pair_approve / device_revoke）
  for (const [ep, payload] of [
    ["/api/pair/create", {}],
    ["/api/pair/approve", { pairId: t2.pairId }],
    ["/api/pair/reject", { pairId: t2.pairId }],
    ["/api/devices/revoke", { deviceId: "node-legit-1" }]
  ]) {
    const res = await fetch(`${relay.baseUrl}${ep}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    assert.equal(res.status, 403, `node role must be forbidden on ${ep}`);
  }

  // 4) /ws/node 强校验 nodeId === auth.deviceId（冒充 node-legit-2 必须 403 拒连）
  const spoofed = await sendRawUpgrade(
    relay.port,
    `/ws/node?nodeId=node-legit-2&token=${encodeURIComponent(nodeToken)}`
  );
  assert.equal(spoofed.statusCode, 403);
  spoofed.socket.destroy();

  // 使用自身正确 nodeId 可以建连，但在 WS 内尝试发 pair_create / device_revoke 控制帧必须返回 forbidden_node_role
  const nodeMsgs = [];
  const wsOwnNode = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/node?nodeId=node-legit-1&token=${encodeURIComponent(nodeToken)}`
  );
  t.after(() => {
    try { wsOwnNode.close(); } catch { /* catch-ok: 测试收尾 */ }
  });
  await new Promise((resolve, reject) => {
    wsOwnNode.addEventListener("open", resolve, { once: true });
    wsOwnNode.addEventListener("error", reject, { once: true });
  });
  wsOwnNode.addEventListener("message", (e) => nodeMsgs.push(JSON.parse(String(e.data))));
  wsOwnNode.send(JSON.stringify({ type: "pair_create", cmdId: "ctl-forbid-1" }));
  wsOwnNode.send(JSON.stringify({ type: "device_revoke", cmdId: "ctl-forbid-2", deviceId: "node-legit-1" }));
  const r1 = await waitForMsg(nodeMsgs, (m) => m.cmdId === "ctl-forbid-1", "forbidden pair_create");
  const r2 = await waitForMsg(nodeMsgs, (m) => m.cmdId === "ctl-forbid-2", "forbidden device_revoke");
  assert.equal(r1.ok, false);
  assert.equal(r1.error, "forbidden_node_role");
  assert.equal(r2.ok, false);
  assert.equal(r2.error, "forbidden_node_role");

  // 5) P0-3: role=node 严禁升级 /ws/client（403 forbidden_node_role，不得收到 fleet_state）
  const forbiddenClient = await sendRawUpgrade(
    relay.port,
    `/ws/client?token=${encodeURIComponent(nodeToken)}`
  );
  assert.equal(forbiddenClient.statusCode, 403);
  const bodyChunks = [forbiddenClient.rest];
  await new Promise((resolve) => {
    forbiddenClient.socket.on("data", (c) => bodyChunks.push(c));
    forbiddenClient.socket.once("end", resolve);
    forbiddenClient.socket.once("close", resolve);
    setTimeout(resolve, 300);
  });
  const bodyText = Buffer.concat(bodyChunks).toString("utf8");
  const errJson = JSON.parse(bodyText);
  assert.equal(errJson.ok, false);
  assert.equal(errJson.error, "forbidden_node_role");
  forbiddenClient.socket.destroy();

  // 6) P0-3 二次防御：node 角色在 /ws/node 上伪造发送 client_cmd / approve_action / flush/drop_offline_item 一律拒绝
  wsOwnNode.send(
    JSON.stringify({
      type: "approve_action",
      cmdId: "node-forbid-app",
      nodeId: "node-legit-1",
      sessionId: "s-1",
      approvalId: "a-1",
      decision: "approve"
    })
  );
  wsOwnNode.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "node-forbid-cmd",
      nodeId: "node-legit-1",
      action: "get_status",
      payload: {}
    })
  );
  wsOwnNode.send(JSON.stringify({ type: "flush_offline_item", cmdId: "node-forbid-flush", id: "q-1" }));
  wsOwnNode.send(JSON.stringify({ type: "drop_offline_item", cmdId: "node-forbid-drop", id: "q-1" }));

  for (const cid of ["node-forbid-app", "node-forbid-cmd", "node-forbid-flush", "node-forbid-drop"]) {
    const res = await waitForMsg(nodeMsgs, (m) => m.cmdId === cid, `forbidden ${cid}`);
    assert.equal(res.ok, false, `${cid} must fail`);
    assert.equal(res.error, "forbidden_node_role", `${cid} must report forbidden_node_role`);
  }
  assert.equal(
    nodeMsgs.some((m) => m.type === "cmd_dispatch"),
    false,
    "node role must never cause cmd_dispatch or HMAC approval signing"
  );
});

test("PA Relay P0-3 & P1-3/7：desktop 双通道配对、approve_action 透传 cmdId、64KiB 限流与离线队列上限", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-p1-"));
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    port: 0,
    token: masterToken,
    stateFile: path.join(tempDir, "relay-state.json")
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1) 超大 JSON 请求体（> 64 KiB）无论是否带 Content-Length 均返回 413 payload_too_large
  const hugeRes = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceId: "dev-huge",
      role: "client",
      pairCode: "123456",
      deviceName: "x".repeat(70 * 1024)
    })
  });
  assert.equal(hugeRes.status, 413);
  const hugeJson = await hugeRes.json();
  assert.equal(hugeJson.ok, false);
  assert.equal(hugeJson.error, "payload_too_large");

  // Chunked 流式超限（无 Content-Length）同样返回 413 payload_too_large
  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: relay.port,
        path: "/api/pair/claim",
        method: "POST",
        headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        });
      }
    );
    req.on("error", (err) => {
      // catch-ok: 若对端返回 413 后提前关闭写入端，仍以后续 response 为准
      if (!req.res) reject(err);
    });
    req.write('{"deviceId":"dev-chunk","role":"client","pairCode":"123456","deviceName":"');
    req.write("y".repeat(36 * 1024));
    req.write("y".repeat(36 * 1024));
    req.end('"}');
  });
  assert.equal(chunkedStatus.status, 413);
  assert.equal(chunkedStatus.body.error, "payload_too_large");

  // 2) desktop 角色配对：同时获得 deviceToken 与 approvalSecret，支持 /ws/node（仅本机）+ /ws/client + 设备管理
  const ticket = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    })
  ).json();
  const claim = await (
    await fetch(`${relay.baseUrl}/api/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairCode: ticket.pairCode,
        deviceId: "desk-host-1",
        deviceName: "Desktop Host 1",
        role: "desktop",
        platform: "win32"
      })
    })
  ).json();
  assert.equal(claim.ok, true);

  const approveRes = await fetch(`${relay.baseUrl}/api/pair/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: ticket.pairId })
  });
  assert.equal(approveRes.status, 200);

  const statusRes = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=desk-host-1`,
      { headers: { "X-Equaxis-Claim-Secret": claim.claimSecret } }
    )
  ).json();
  assert.equal(statusRes.status, "approved");
  assert.match(statusRes.deviceToken, /^eqdv_/);
  assert.match(statusRes.approvalSecret, /^eqdv_/);

  // desktop 仍不可在 /ws/node 冒充其他 nodeId
  const spoofDesktop = await sendRawUpgrade(
    relay.port,
    `/ws/node?nodeId=other-node&token=${encodeURIComponent(statusRes.deviceToken)}`
  );
  assert.equal(spoofDesktop.statusCode, 403);
  spoofDesktop.socket.destroy();

  // desktop 可同时连接本机 /ws/node 与 /ws/client，且可调用 /api/pair/create 管理面
  const deskPairCreate = await fetch(`${relay.baseUrl}/api/pair/create`, {
    method: "POST",
    headers: { Authorization: `Bearer ${statusRes.deviceToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  assert.equal(deskPairCreate.status, 200);

  const wsBase = relay.baseUrl.replace("http://", "ws://");
  const wsNode = new globalThis.WebSocket(
    `${wsBase}/ws/node?nodeId=desk-host-1&token=${encodeURIComponent(statusRes.deviceToken)}`
  );
  const wsClient = new globalThis.WebSocket(
    `${wsBase}/ws/client?token=${encodeURIComponent(statusRes.deviceToken)}`
  );
  t.after(() => {
    try { wsNode.close(); } catch { /* catch-ok: 测试收尾 */ }
    try { wsClient.close(); } catch { /* catch-ok: 测试收尾 */ }
  });
  await Promise.all([
    new Promise((resolve, reject) => {
      wsNode.addEventListener("open", resolve, { once: true });
      wsNode.addEventListener("error", reject, { once: true });
    }),
    new Promise((resolve, reject) => {
      wsClient.addEventListener("open", resolve, { once: true });
      wsClient.addEventListener("error", reject, { once: true });
    })
  ]);

  const nodeFrames = [];
  const clientFrames = [];
  wsNode.addEventListener("message", (e) => nodeFrames.push(JSON.parse(String(e.data))));
  wsClient.addEventListener("message", (e) => clientFrames.push(JSON.parse(String(e.data))));

  wsNode.send(JSON.stringify({ type: "node_hello", nodeId: "desk-host-1", name: "Desktop Host 1", projects: [] }));
  await waitForMsg(
    clientFrames,
    (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "desk-host-1" && n.online),
    "desktop fleet_state online"
  );

  // 3) P1-3: approve_action 原样透传客户端合法 cmdId，缺省时生成带随机后缀防碰撞 ID
  wsClient.send(
    JSON.stringify({
      type: "approve_action",
      cmdId: "pa_exact_approval_42",
      nodeId: "desk-host-1",
      sessionId: "sess-1",
      approvalId: "apr-42",
      decision: "approve"
    })
  );
  const dispExact = await waitForMsg(
    nodeFrames,
    (m) => m.type === "cmd_dispatch" && m.action === "resolve_approval" && m.cmdId === "pa_exact_approval_42",
    "exact cmdId approve_action dispatch"
  );
  assert.equal(dispExact.payload.approvalId, "apr-42");
  assert.ok(dispExact.payload.sig, "relay must sign approval action with node approvalSecret");
  assert.equal(
    verifyApprovalAction(statusRes.approvalSecret, {
      nodeId: "desk-host-1",
      sessionId: "sess-1",
      approvalId: "apr-42",
      decision: "approve",
      exp: dispExact.payload.exp,
      sig: dispExact.payload.sig
    }).ok,
    true,
    "relay signature must verify against paired desktop approvalSecret"
  );

  // 节点回传结果 -> 客户端按原 cmdId 收到 cmd_result
  wsNode.send(
    JSON.stringify({
      type: "cmd_result",
      cmdId: "pa_exact_approval_42",
      action: "resolve_approval",
      ok: true,
      data: { ok: true }
    })
  );
  const resExact = await waitForMsg(
    clientFrames,
    (m) => m.type === "cmd_result" && m.cmdId === "pa_exact_approval_42",
    "exact cmdId cmd_result"
  );
  assert.equal(resExact.ok, true);

  // 连续两次缺省 cmdId 审批应生成两个不同 app_* ID
  wsClient.send(
    JSON.stringify({
      type: "approve_action",
      nodeId: "desk-host-1",
      sessionId: "sess-1",
      approvalId: "apr-auto-1",
      decision: "approve"
    })
  );
  wsClient.send(
    JSON.stringify({
      type: "approve_action",
      nodeId: "desk-host-1",
      sessionId: "sess-1",
      approvalId: "apr-auto-2",
      decision: "reject"
    })
  );
  const dAuto1 = await waitForMsg(
    nodeFrames,
    (m) => m.type === "cmd_dispatch" && m.payload?.approvalId === "apr-auto-1",
    "auto cmdId 1"
  );
  const dAuto2 = await waitForMsg(
    nodeFrames,
    (m) => m.type === "cmd_dispatch" && m.payload?.approvalId === "apr-auto-2",
    "auto cmdId 2"
  );
  assert.match(dAuto1.cmdId, /^app_/);
  assert.match(dAuto2.cmdId, /^app_/);
  assert.notEqual(dAuto1.cmdId, dAuto2.cmdId, "fallback approval cmdIds must not collide");

  // 4) 离线入队校验：未注册节点拒绝，已注册离线节点超过单节点 50 条上限返回 offline_queue_full
  wsNode.close();
  await waitForMsg(
    clientFrames,
    (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "desk-host-1" && !n.online),
    "desk-host-1 offline"
  );

  wsClient.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-ghost-node",
      nodeId: "ghost-unregistered-node",
      action: "dispatch_task",
      payload: { prompt: "hi" }
    })
  );
  const ghostRes = await waitForMsg(clientFrames, (m) => m.cmdId === "cmd-ghost-node", "ghost node rejection");
  assert.equal(ghostRes.ok, false);
  assert.match(String(ghostRes.error ?? ""), /not registered/i);

  for (let i = 1; i <= 51; i += 1) {
    wsClient.send(
      JSON.stringify({
        type: "client_cmd",
        cmdId: `cmd-cap-${i}`,
        nodeId: "desk-host-1",
        action: "dispatch_task",
        payload: { prompt: `offline item ${i}` }
      })
    );
  }
  const ok50 = await waitForMsg(
    clientFrames,
    (m) => m.type === "cmd_result" && m.cmdId === "cmd-cap-50",
    "50th offline queued"
  );
  const reject51 = await waitForMsg(
    clientFrames,
    (m) => m.type === "cmd_result" && m.cmdId === "cmd-cap-51",
    "51st offline rejected"
  );
  assert.equal(ok50.ok, true);
  assert.equal(ok50.queuedOffline, true);
  assert.equal(reject51.ok, false);
  assert.equal(reject51.error, "offline_queue_full");
});

test("ws-server 严格执行 RFC 6455 掩码校验 (1002) 与分片消息总字节上限防 OOM (1009)", async (t) => {
  const srv = http.createServer();
  srv.on("upgrade", (req, socket, head) => {
    upgradeToWebSocket(req, socket, head, { maxMessageBytes: 2048 });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  t.after(() => new Promise((resolve) => srv.close(resolve)));

  // 1) 未掩码客户端帧必须收到 1002 关闭帧
  const c1 = await sendRawUpgrade(port, "/");
  assert.equal(c1.statusCode, 101);
  const closeCode1 = await new Promise((resolve) => {
    c1.socket.on("data", (buf) => {
      if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
        resolve(buf.readUInt16BE(2));
      }
    });
    c1.socket.write(buildClientWsFrame(0x1, Buffer.from("unmasked"), { fin: true, masked: false }));
  });
  assert.equal(closeCode1, 1002);
  c1.socket.destroy();

  // 2) 多分片总字节超过 maxMessageBytes (2048) 必须立即返回 1009 关闭防 OOM
  const c2 = await sendRawUpgrade(port, "/");
  assert.equal(c2.statusCode, 101);
  const closeCode2 = await new Promise((resolve) => {
    c2.socket.on("data", (buf) => {
      if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
        resolve(buf.readUInt16BE(2));
      }
    });
    c2.socket.write(buildClientWsFrame(0x1, Buffer.alloc(1200, 0x61), { fin: false, masked: true }));
    c2.socket.write(buildClientWsFrame(0x0, Buffer.alloc(1200, 0x62), { fin: false, masked: true }));
  });
  assert.equal(closeCode2, 1009);
  c2.socket.destroy();
});

test("PA Relay 安全加固回归：定向 RTC 信令、devices/list_devices 鉴权、pair_pending 过滤、CSP、离线队列按节点隔离与重连顶号顺序", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-wave2-"));
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    port: 0,
    token: masterToken,
    stateFile: path.join(tempDir, "relay-state.json")
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1) PWA HTML 响应包含严格 CSP
  const htmlRes = await fetch(`${relay.baseUrl}/`);
  const csp = htmlRes.headers.get("content-security-policy") || "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);

  // 2) 配对 node-a, node-b (role=node), desk-1 (role=desktop), client-1 (role=client)
  const pairDevice = async (deviceId, role) => {
    const tkt = await (
      await fetch(`${relay.baseUrl}/api/pair/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: "{}"
      })
    ).json();
    const clm = await (
      await fetch(`${relay.baseUrl}/api/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairCode: tkt.pairCode, deviceId, deviceName: deviceId, role, platform: "linux" })
      })
    ).json();
    await fetch(`${relay.baseUrl}/api/pair/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairId: tkt.pairId })
    });
    const st = await (
      await fetch(`${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(tkt.pairId)}&deviceId=${encodeURIComponent(deviceId)}`, {
        headers: { "X-Equaxis-Claim-Secret": clm.claimSecret }
      })
    ).json();
    return st.deviceToken;
  };

  const tokNodeA = await pairDevice("node-a", "node");
  const tokNodeB = await pairDevice("node-b", "node");
  const tokDesk = await pairDevice("desk-1", "desktop");
  const tokClient = await pairDevice("client-1", "client");

  // 3) GET /api/devices 对 role=node 返回 403 forbidden_node_role
  const nodeDevicesRes = await fetch(`${relay.baseUrl}/api/devices`, {
    headers: { Authorization: `Bearer ${tokNodeA}` }
  });
  assert.equal(nodeDevicesRes.status, 403);
  assert.deepEqual(await nodeDevicesRes.json(), { ok: false, error: "forbidden_node_role" });

  // 4) pair_not_found 计入 IP+deviceId 限流，第 5 次返回 429 pair_locked，不影响其他 deviceId
  for (let i = 1; i <= 5; i += 1) {
    const missRes = await fetch(`${relay.baseUrl}/api/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairId: "pr_missing_xyz", deviceId: "scanner-dev", role: "client" })
    });
    assert.equal(missRes.status, i === 5 ? 429 : 404);
  }
  const otherMiss = await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: "pr_missing_xyz", deviceId: "other-dev", role: "client" })
  });
  assert.equal(otherMiss.status, 404);

  const wsBase = relay.baseUrl.replace("http://", "ws://");
  const openWs = async (pathWithQuery) => {
    const ws = new globalThis.WebSocket(`${wsBase}${pathWithQuery}`);
    const msgs = [];
    ws.addEventListener("message", (e) => msgs.push(JSON.parse(String(e.data))));
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return { ws, msgs };
  };

  const nodeA = await openWs(`/ws/node?nodeId=node-a&token=${encodeURIComponent(tokNodeA)}`);
  const nodeB = await openWs(`/ws/node?nodeId=node-b&token=${encodeURIComponent(tokNodeB)}`);
  const deskNode = await openWs(`/ws/node?nodeId=desk-1&token=${encodeURIComponent(tokDesk)}`);
  const deskClient = await openWs(`/ws/client?token=${encodeURIComponent(tokDesk)}`);
  const phone = await openWs(`/ws/client?token=${encodeURIComponent(tokClient)}`);
  t.after(() => {
    for (const s of [nodeA, nodeB, deskNode, deskClient, phone]) {
      try { s.ws.close(); } catch { /* catch-ok: 测试清理 */ }
    }
  });

  // 5) WS list_devices 对 role=node 返回 forbidden_node_role
  nodeA.ws.send(JSON.stringify({ type: "list_devices", cmdId: "ld-node" }));
  const ldRes = await waitForMsg(nodeA.msgs, (m) => m.cmdId === "ld-node", "node list_devices forbidden");
  assert.equal(ldRes.ok, false);
  assert.equal(ldRes.error, "forbidden_node_role");

  // 6) pair_pending 仅广播给 client 与 master/desktop 节点，绝不泄露给 role=node
  const pendTkt = await (
    await fetch(`${relay.baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: "{}"
    })
  ).json();
  await fetch(`${relay.baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairCode: pendTkt.pairCode, deviceId: "new-phone", role: "client" })
  });
  await waitForMsg(deskNode.msgs, (m) => m.type === "pair_pending", "desktop node pair_pending");
  await waitForMsg(phone.msgs, (m) => m.type === "pair_pending", "client pair_pending");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(nodeA.msgs.some((m) => m.type === "pair_pending"), false);

  // 7) 定向 RTC 信令：禁 node 发 offer、禁 node 发给 node、禁 client 发 answer 或发给纯 client
  const futureExp = Date.now() + 30_000;
  nodeA.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "n-offer", targetDeviceId: "client-1", signalType: "offer", expiresAt: futureExp }));
  nodeA.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "n-to-n", targetDeviceId: "node-b", signalType: "answer", expiresAt: futureExp }));
  nodeA.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "n-to-nid", targetDeviceId: "desk-1", targetNodeId: "desk-1", signalType: "candidate", expiresAt: futureExp }));
  phone.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "c-ans", targetDeviceId: "node-a", signalType: "answer", expiresAt: futureExp }));
  phone.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "c-to-c", targetDeviceId: "desk-1", signalType: "offer", expiresAt: futureExp }));

  for (const [sock, gen] of [
    [nodeA, "n-offer"],
    [nodeA, "n-to-n"],
    [nodeA, "n-to-nid"],
    [phone, "c-ans"]
  ]) {
    const err = await waitForMsg(sock.msgs, (m) => m.type === "rtc_signal_error" && m.connGen === gen, gen);
    assert.equal(err.reason, "forbidden_node_role", `${gen} must fail forbidden_node_role`);
  }
  // client -> desktop 双通道发 offer 只应落到 deskNode，不得回流 deskClient
  await waitForMsg(deskNode.msgs, (m) => m.type === "rtc_signal" && m.connGen === "c-to-c", "deskNode receives offer");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deskClient.msgs.some((m) => m.type === "rtc_signal" && m.connGen === "c-to-c"), false);

  // node -> desktop 双通道发 answer 只应落到 deskClient，不得回流 deskNode
  nodeA.ws.send(JSON.stringify({ type: "rtc_signal", connGen: "n-to-dc", targetDeviceId: "desk-1", signalType: "answer", payload: {}, expiresAt: futureExp }));
  await waitForMsg(deskClient.msgs, (m) => m.type === "rtc_signal" && m.connGen === "n-to-dc", "deskClient receives answer");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deskNode.msgs.some((m) => m.type === "rtc_signal" && m.connGen === "n-to-dc"), false);

  // 8) 节点重连顶号：新 socket 先接管 nodeSockets，旧 socket 关闭不得把在线状态打为 false
  const nodeA2 = await openWs(`/ws/node?nodeId=node-a&token=${encodeURIComponent(tokNodeA)}`);
  t.after(() => { try { nodeA2.ws.close(); } catch { /* catch-ok: 测试清理 */ } });
  await new Promise((r) => setTimeout(r, 80));
  const afterReplace = relay.getFleetState().nodes.find((n) => n.nodeId === "node-a");
  assert.equal(afterReplace?.online, true, "replaced node socket must remain online");

  // 9) 离线队列按 nodeId 作用域隔离：cross-node cmdId 冲突拒收；其他节点 ACK 不得误删
  nodeA2.ws.close();
  await waitForMsg(phone.msgs, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "node-a" && !n.online), "node-a offline");
  phone.ws.send(JSON.stringify({ type: "client_cmd", cmdId: "shared-oq-1", nodeId: "node-a", action: "dispatch_task", payload: { prompt: "a1" } }));
  await waitForMsg(phone.msgs, (m) => m.type === "cmd_result" && m.cmdId === "shared-oq-1" && m.queuedOffline === true, "node-a queued");

  // node-b 上线后发送相同 cmdId 的 cmd_result，不得清除 node-a 的离线任务
  nodeB.ws.send(JSON.stringify({ type: "cmd_result", cmdId: "shared-oq-1", action: "dispatch_task", ok: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(relay.getFleetState().offlineQueue.some((x) => x.id === "shared-oq-1" && x.nodeId === "node-a"), true);

  // node-b 也离线后入队相同 cmdId 必须返回 cmd_id_conflict
  nodeB.ws.close();
  await waitForMsg(phone.msgs, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "node-b" && !n.online), "node-b offline");
  const conflictStartIdx = phone.msgs.length;
  phone.ws.send(JSON.stringify({ type: "client_cmd", cmdId: "shared-oq-1", nodeId: "node-b", action: "dispatch_task", payload: { prompt: "b1" } }));
  const conflict = await waitForMsg(
    phone.msgs,
    (m) => m.type === "cmd_result" && m.cmdId === "shared-oq-1" && m.nodeId === "node-b" && m.error === "cmd_id_conflict",
    "cross-node conflict"
  );
  assert.ok(conflictStartIdx <= phone.msgs.indexOf(conflict));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, "cmd_id_conflict");

  // 带错误 nodeId 的 drop_offline_item 不得误删 node-a 的队列项
  phone.ws.send(JSON.stringify({ type: "drop_offline_item", id: "shared-oq-1", nodeId: "node-b" }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(relay.getFleetState().offlineQueue.some((x) => x.id === "shared-oq-1" && x.nodeId === "node-a"), true);
});

test("ws-server 严格校验 RSV/保留操作码/控制帧/分片状态机与 UTF-8 安全 Close reason 截断", async (t) => {
  const srv = http.createServer();
  const sockets = [];
  srv.on("upgrade", (req, socket, head) => {
    const ws = upgradeToWebSocket(req, socket, head, { maxMessageBytes: 4096 });
    if (ws) sockets.push(ws);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  t.after(() => new Promise((resolve) => srv.close(resolve)));

  const expectCloseCode = async (frames) => {
    const conn = await sendRawUpgrade(port, "/");
    assert.equal(conn.statusCode, 101);
    const code = await new Promise((resolve) => {
      conn.socket.on("data", (buf) => {
        if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) resolve(buf.readUInt16BE(2));
      });
      for (const f of frames) conn.socket.write(f);
    });
    conn.socket.destroy();
    return code;
  };

  // RSV1 置位 -> 1002
  const rsvFrame = buildClientWsFrame(0x1, Buffer.from("hi"));
  rsvFrame[0] |= 0x40;
  assert.equal(await expectCloseCode([rsvFrame]), 1002);

  // 保留 opcode 0x3 -> 1002
  assert.equal(await expectCloseCode([buildClientWsFrame(0x3, Buffer.from("bad"))]), 1002);

  // 分片控制帧 ping -> 1002
  assert.equal(await expectCloseCode([buildClientWsFrame(0x9, Buffer.from("p"), { fin: false })]), 1002);

  // 超长控制帧 (>125B) -> 1002
  assert.equal(await expectCloseCode([buildClientWsFrame(0x9, Buffer.alloc(126, 0x61))]), 1002);

  // 孤立续传帧 -> 1002
  assert.equal(await expectCloseCode([buildClientWsFrame(0x0, Buffer.from("orphan"))]), 1002);

  // 分片中途插入新的数据帧 -> 1002
  assert.equal(
    await expectCloseCode([
      buildClientWsFrame(0x1, Buffer.from("part1"), { fin: false }),
      buildClientWsFrame(0x1, Buffer.from("part2"), { fin: true })
    ]),
    1002
  );

  // 正常分片结束后 fragOpcode 必须归零，随后发送单独文本帧仍能正常解析；超长中文 Close reason 安全截断 <=123B
  const cOk = await sendRawUpgrade(port, "/");
  const serverWs = sockets[sockets.length - 1];
  const received = [];
  serverWs.on("message", (msg) => received.push(msg));
  cOk.socket.write(buildClientWsFrame(0x1, Buffer.from("hel"), { fin: false }));
  cOk.socket.write(buildClientWsFrame(0x0, Buffer.from("lo"), { fin: true }));
  cOk.socket.write(buildClientWsFrame(0x1, Buffer.from("next"), { fin: true }));
  await waitForMsg(received, (m) => m === "next", "post-fragment text frame");
  assert.deepEqual(received, ["hello", "next"]);

  const closeBuf = await new Promise((resolve) => {
    cOk.socket.once("data", resolve);
    serverWs.close(1000, "中".repeat(60));
  });
  const reasonLen = closeBuf[1] & 0x7f;
  assert.ok(reasonLen <= 125, "close frame payload must be <= 125 bytes");
  const reasonBytes = closeBuf.subarray(4, 2 + reasonLen);
  assert.ok(reasonBytes.length <= 123);
  assert.equal(reasonBytes.toString("utf8").includes("\ufffd"), false, "UTF-8 close reason must not split characters");
  cOk.socket.destroy();
});

test("Local Relay 安全加固回归：已批准未消费票据超时/吊销清理、同节点离线 cmdId 载荷冲突拒收与 persist 失败仍踢断吊销连接", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-hardening-p2-"));
  const stateFile = path.join(tmpDir, "relay-state.json");
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile
  });
  t.after(async () => {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const createClaimApprove = async (deviceId, role) => {
    const tkt = await (
      await fetch(`${relay.baseUrl}/api/pair/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttlMs: 30_000 })
      })
    ).json();
    const clm = await (
      await fetch(`${relay.baseUrl}/api/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairCode: tkt.pairCode, deviceId, deviceName: deviceId, role, platform: "win32" })
      })
    ).json();
    const app = await (
      await fetch(`${relay.baseUrl}/api/pair/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pairId: tkt.pairId })
      })
    ).json();
    assert.equal(app.ok, true);
    return { pairId: tkt.pairId, claimSecret: clm.claimSecret };
  };

  // 1) 已批准但未消费票据在 expiresAt 后必须过期并清零 pendingDeviceToken/pendingApprovalSecret
  const expTicket = await createClaimApprove("exp-node-1", "node");
  const realNow = Date.now();
  const nowMock = t.mock.method(Date, "now", () => realNow + 120_000);
  const expStatus = await (
    await fetch(
      `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(expTicket.pairId)}&deviceId=exp-node-1`,
      { headers: { "X-Equaxis-Claim-Secret": expTicket.claimSecret } }
    )
  ).json();
  nowMock.mock.restore();
  assert.equal(expStatus.status, "expired", "approved ticket past expiresAt must expire");
  assert.equal(expStatus.deviceToken, undefined, "expired approved ticket must never dispense deviceToken");
  assert.equal(expStatus.approvalSecret, undefined, "expired approved ticket must never dispense approvalSecret");

  // 2) 设备在票据被消费前遭吊销，后续 /api/pair/status 不得继续下发凭据
  const revTicket = await createClaimApprove("rev-before-consume-node", "node");
  const revEarlyRes = await fetch(`${relay.baseUrl}/api/devices/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "rev-before-consume-node" })
  });
  assert.equal(revEarlyRes.status, 200);
  const afterRevStatusRes = await fetch(
    `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(revTicket.pairId)}&deviceId=rev-before-consume-node`,
    { headers: { "X-Equaxis-Claim-Secret": revTicket.claimSecret } }
  );
  const afterRevStatus = await afterRevStatusRes.json();
  assert.equal(afterRevStatus.deviceToken, undefined, "revoked device ticket must never dispense deviceToken");
  assert.equal(afterRevStatus.approvalSecret, undefined, "revoked device ticket must never dispense approvalSecret");
  assert.notEqual(afterRevStatus.status, "approved");

  // 3) 同节点离线队列重复 cmdId：载荷一致保持幂等，载荷冲突必须返回 cmd_id_conflict 且不丢弃首条任务
  const pairAndConsume = async (deviceId, role) => {
    const info = await createClaimApprove(deviceId, role);
    const st = await (
      await fetch(
        `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(info.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
        { headers: { "X-Equaxis-Claim-Secret": info.claimSecret } }
      )
    ).json();
    assert.ok(st.deviceToken);
    return st.deviceToken;
  };
  const tokNode = await pairAndConsume("oq-node-1", "node");
  const tokCli = await pairAndConsume("oq-cli-1", "client");
  const wsBase = relay.baseUrl.replace("http://", "ws://");
  const openWs = async (pathWithQuery) => {
    const ws = new globalThis.WebSocket(`${wsBase}${pathWithQuery}`);
    const msgs = [];
    const closed = new Promise((resolve) => {
      ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
    });
    ws.addEventListener("message", (e) => msgs.push(JSON.parse(String(e.data))));
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return { ws, msgs, closed };
  };

  const cli = await openWs(`/ws/client?token=${encodeURIComponent(tokCli)}`);
  const node = await openWs(`/ws/node?nodeId=oq-node-1&token=${encodeURIComponent(tokNode)}`);
  t.after(() => {
    for (const s of [cli, node]) {
      try { s.ws.close(); } catch { /* catch-ok: 测试清理 */ }
    }
  });

  // 让节点离线，触发离线队列
  node.ws.close();
  await waitForMsg(cli.msgs, (m) => m.type === "fleet_state" && m.nodes?.some((n) => n.nodeId === "oq-node-1" && !n.online), "oq-node-1 offline");

  cli.ws.send(JSON.stringify({
    type: "client_cmd",
    cmdId: "same-node-cmd-1",
    nodeId: "oq-node-1",
    action: "dispatch_task",
    payload: { prompt: "Task A", cwd: "/work/a" }
  }));
  const firstRes = await waitForMsg(cli.msgs, (m) => m.type === "cmd_result" && m.cmdId === "same-node-cmd-1", "first offline queue");
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.queuedOffline, true);

  // 相同载荷（不同键顺序）重发 -> 幂等成功
  const idxBeforeDup = cli.msgs.length;
  cli.ws.send(JSON.stringify({
    type: "client_cmd",
    cmdId: "same-node-cmd-1",
    nodeId: "oq-node-1",
    action: "dispatch_task",
    payload: { cwd: "/work/a", prompt: "Task A" }
  }));
  const dupRes = await waitForMsg(
    cli.msgs,
    (m) => cli.msgs.indexOf(m) >= idxBeforeDup && m.type === "cmd_result" && m.cmdId === "same-node-cmd-1",
    "idempotent offline queue"
  );
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.queuedOffline, true);

  // 同节点同 cmdId 不同载荷 -> 必须拒收 cmd_id_conflict 且不发 dispatch_ack
  const idxBeforeConflict = cli.msgs.length;
  cli.ws.send(JSON.stringify({
    type: "client_cmd",
    cmdId: "same-node-cmd-1",
    nodeId: "oq-node-1",
    action: "dispatch_task",
    payload: { prompt: "Task B DIFFERENT", cwd: "/work/a" }
  }));
  const conflictRes = await waitForMsg(
    cli.msgs,
    (m) => cli.msgs.indexOf(m) >= idxBeforeConflict && m.type === "cmd_result" && m.cmdId === "same-node-cmd-1",
    "same-node conflict"
  );
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.error, "cmd_id_conflict");
  assert.equal(
    cli.msgs.slice(idxBeforeConflict).some((m) => m.type === "dispatch_ack" && m.cmdId === "same-node-cmd-1"),
    false,
    "conflicting offline cmdId must not emit dispatch_ack"
  );
  const queuedItem = relay.getFleetState().offlineQueue.find((x) => x.id === "same-node-cmd-1");
  assert.equal(queuedItem?.payload?.prompt, "Task A");

  // 4) persist() 失败时吊销设备仍必须立即踢断该设备的活跃 WebSocket (1008)
  const tokVictim = await pairAndConsume("victim-cli-1", "client");
  const victim = await openWs(`/ws/client?token=${encodeURIComponent(tokVictim)}`);
  t.after(() => { try { victim.ws.close(); } catch { /* catch-ok: 测试清理 */ } });

  // 用同名目录占位 stateFile，确定性触发 fs.renameSync 失败
  fs.rmSync(stateFile, { force: true });
  fs.mkdirSync(stateFile, { recursive: true });

  const failPersistRevoke = await fetch(`${relay.baseUrl}/api/devices/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "victim-cli-1" })
  });
  assert.equal(failPersistRevoke.status, 500);
  const closeEvt = await Promise.race([
    victim.closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("victim socket stayed open after revoke")), 1500))
  ]);
  assert.equal(closeEvt.code, 1008, "revoked device active WS must still close 1008 even when persist fails");

  // 5) WS device_revoke 同样在 persist 失败时必须立即踢断活跃连接 (1008)
  const tokWsVictim = await pairAndConsume("victim-ws-cli-2", "client");
  const wsVictim = await openWs(`/ws/client?token=${encodeURIComponent(tokWsVictim)}`);
  t.after(() => { try { wsVictim.ws.close(); } catch { /* catch-ok: 测试清理 */ } });
  const masterWs = await openWs(`/ws/client?token=${encodeURIComponent(masterToken)}`);
  t.after(() => { try { masterWs.ws.close(); } catch { /* catch-ok: 测试清理 */ } });
  masterWs.ws.send(JSON.stringify({ type: "device_revoke", cmdId: "ws-rev-fail-1", deviceId: "victim-ws-cli-2" }));
  const wsRevRes = await waitForMsg(masterWs.msgs, (m) => m.cmdId === "ws-rev-fail-1", "ws revoke persist_failed");
  assert.equal(wsRevRes.ok, false);
  assert.equal(wsRevRes.error, "persist_failed");
  const wsCloseEvt = await Promise.race([
    wsVictim.closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("ws victim stayed open after ws revoke")), 1500))
  ]);
  assert.equal(wsCloseEvt.code, 1008);
});
