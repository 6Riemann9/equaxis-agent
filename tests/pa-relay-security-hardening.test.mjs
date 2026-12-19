import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import { generateRelayToken } from "../src/pa-relay/protocol.mjs";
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
