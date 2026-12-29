import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { WebSocket } from "ws";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import { generateRelayToken } from "../src/pa-relay/protocol.mjs";
import {
  PA_PERSONAL_ENVELOPE_ALG,
  PA_PERSONAL_ENVELOPE_VERSION,
  validateEncryptedPersonalEnvelope,
  validatePersonalOfflineOp
} from "#protocol/pa-personal-sync";

function makeEncryptedEnvelope(rev, label = "secret-cipher") {
  return {
    version: PA_PERSONAL_ENVELOPE_VERSION,
    alg: PA_PERSONAL_ENVELOPE_ALG,
    keyId: "key-primary-v1",
    ivB64: crypto.randomBytes(12).toString("base64"),
    tagB64: crypto.randomBytes(16).toString("base64"),
    ciphertextB64: Buffer.from(`enc:${label}:${rev}`, "utf8").toString("base64"),
    rev,
    updatedAt: "2026-12-29T03:00:00.000Z"
  };
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8"));
      messages.push(parsed);
      while (waiters.length > 0) {
        const w = waiters[0];
        if (w.pred(parsed)) {
          waiters.shift();
          clearTimeout(w.timer);
          w.resolve(parsed);
          break;
        }
        break;
      }
    });
    ws.once("open", () => {
      resolve({
        ws,
        messages,
        sendJson(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(pred, timeoutMs = 3000) {
          const hit = messages.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("Timed out waiting for WS frame")), timeoutMs);
            const onMsg = (raw) => {
              const parsed = JSON.parse(raw.toString("utf8"));
              if (pred(parsed)) {
                clearTimeout(timer);
                ws.off("message", onMsg);
                res(parsed);
              }
            };
            ws.on("message", onMsg);
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState >= 2) return res();
            ws.once("close", () => res());
            ws.close();
          });
        }
      });
    });
    ws.once("error", reject);
  });
}

async function pairDevice(baseUrl, masterToken, { deviceId, deviceName, role }) {
  const createRes = await fetch(`${baseUrl}/api/pair/create`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  const ticket = await createRes.json();
  const claimRes = await fetch(`${baseUrl}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairId: ticket.pairId,
      pairCode: ticket.pairCode,
      deviceId,
      deviceName,
      role,
      platform: "test"
    })
  });
  const claimed = await claimRes.json();
  await fetch(`${baseUrl}/api/pair/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pairId: ticket.pairId })
  });
  const pollRes = await fetch(
    `${baseUrl}/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
    { headers: { "X-Equaxis-Claim-Secret": claimed.claimSecret } }
  );
  const poll = await pollRes.json();
  assert.equal(poll.status, "approved");
  return poll.deviceToken;
}

test("personal_sync protocol rejects plaintext fields and forbids high-risk offline approvals", () => {
  const plainRejected = validateEncryptedPersonalEnvelope({
    ...makeEncryptedEnvelope(1),
    todos: [{ title: "leak" }]
  });
  assert.equal(plainRejected.ok, false);
  assert.equal(plainRejected.error, "plaintext_personal_data_forbidden");

  const highRiskOp = validatePersonalOfflineOp({
    opId: "op-bad-1",
    opType: "resolve_approval",
    envelope: makeEncryptedEnvelope(1)
  });
  assert.equal(highRiskOp.ok, false);
  assert.equal(highRiskOp.error, "forbidden_high_risk_offline_op");

  const validOp = validatePersonalOfflineOp({
    opId: "op-good-1",
    opType: "todo_create",
    envelope: makeEncryptedEnvelope(1)
  });
  assert.equal(validOp.ok, true);
});

test("LocalPaRelay isolates encrypted personal_sync from fleet_state broadcast and unauthorized dev clients", async (t) => {
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({ host: "127.0.0.1", port: 0, token: masterToken });
  t.after(() => relay.close());
  const wsBase = relay.baseUrl.replace("http://", "ws://");

  // 配对三台独立设备：主节点（primary-pc）、受权个人手机（phone-personal）、未授个人权的开发机客户端（dev-laptop）
  const primaryNodeTok = await pairDevice(relay.baseUrl, masterToken, {
    deviceId: "primary-pc",
    deviceName: "Home PC",
    role: "desktop"
  });
  const executorNodeTok = await pairDevice(relay.baseUrl, masterToken, {
    deviceId: "work-pc",
    deviceName: "Office PC",
    role: "node"
  });
  const phoneTok = await pairDevice(relay.baseUrl, masterToken, {
    deviceId: "phone-personal",
    deviceName: "My Android",
    role: "client"
  });
  const devClientTok = await pairDevice(relay.baseUrl, masterToken, {
    deviceId: "dev-client",
    deviceName: "Work Dev Console",
    role: "client"
  });

  // 仅授予 phone-personal full 个人同步权限，明确指定 primary-pc 为唯一主节点；dev-client 保持默认 none
  const accessRes = await fetch(`${relay.baseUrl}/api/personal/access`, {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ primaryNodeId: "primary-pc", deviceId: "phone-personal", level: "full" })
  });
  assert.equal(accessRes.status, 200);

  const primaryWs = await connectWs(`${wsBase}/ws/node?nodeId=primary-pc&token=${encodeURIComponent(primaryNodeTok)}`);
  const executorWs = await connectWs(`${wsBase}/ws/node?nodeId=work-pc&token=${encodeURIComponent(executorNodeTok)}`);
  const phoneWs = await connectWs(`${wsBase}/ws/client?token=${encodeURIComponent(phoneTok)}`);
  const devWs = await connectWs(`${wsBase}/ws/client?token=${encodeURIComponent(devClientTok)}`);
  t.after(async () => {
    await Promise.all([primaryWs.close(), executorWs.close(), phoneWs.close(), devWs.close()]);
  });

  // 等待双方初始 fleet_state 到位
  const devFleet = await devWs.waitFor((m) => m.type === "fleet_state");
  assert.equal("personalSnapshot" in devFleet, false);
  assert.equal("personalSync" in devFleet, false);
  assert.equal(devFleet.relayCapabilities.includes("pa_personal_sync_v1"), true);

  // 1) 非主节点（work-pc）严禁篡改或推送个人快照
  executorWs.sendJson({ type: "personal_snapshot_push", envelope: makeEncryptedEnvelope(99, "spoof") });
  const spoofAck = await executorWs.waitFor((m) => m.type === "personal_sync_ack" && m.action === "snapshot_push");
  assert.equal(spoofAck.ok, false);
  assert.equal(spoofAck.error, "not_primary_personal_node");

  // 2) 主节点推送加密个人快照 -> 仅 phone-personal 收到，dev-client 收到 0 条个人帧！
  const env1 = makeEncryptedEnvelope(1, "todos-v1");
  primaryWs.sendJson({ type: "personal_snapshot_push", envelope: env1 });
  const pushAck = await primaryWs.waitFor((m) => m.type === "personal_sync_ack" && m.action === "snapshot_push");
  assert.equal(pushAck.ok, true);
  assert.equal(pushAck.rev, 1);

  const phoneUpdate = await phoneWs.waitFor((m) => m.type === "personal_snapshot_update");
  assert.equal(phoneUpdate.primaryNodeId, "primary-pc");
  assert.equal(phoneUpdate.envelope.ciphertextB64, env1.ciphertextB64);

  // 给事件循环留余量并验证 dev-client 零泄漏且主动拉取被 403 拒绝
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(devWs.messages.some((m) => String(m.type).startsWith("personal_")), false);

  devWs.sendJson({ type: "personal_snapshot_fetch" });
  const devErr = await devWs.waitFor((m) => m.type === "personal_sync_error");
  assert.equal(devErr.code, "personal_access_denied");

  // 3) 手机尝试往离线队列塞高危审批 -> 硬拒绝；提交低风险待办 -> 幂等入队且主节点可拉取确认
  phoneWs.sendJson({
    type: "personal_offline_enqueue",
    op: { opId: "op-approval-1", opType: "resolve_approval", envelope: makeEncryptedEnvelope(2) }
  });
  const badOpAck = await phoneWs.waitFor((m) => m.type === "personal_offline_ack_client" && m.opId === "op-approval-1");
  assert.equal(badOpAck.ok, false);
  assert.equal(badOpAck.error, "forbidden_high_risk_offline_op");

  // 主节点断开模拟休眠，手机离线提交低风险待办并重试同一 opId 验证幂等
  await primaryWs.close();
  const offlineEnv = makeEncryptedEnvelope(2, "add-todo-offline");
  phoneWs.sendJson({
    type: "personal_offline_enqueue",
    op: { opId: "op-todo-1", opType: "todo_create", envelope: offlineEnv }
  });
  const opAck1 = await phoneWs.waitFor((m) => m.type === "personal_offline_ack_client" && m.opId === "op-todo-1");
  assert.equal(opAck1.ok, true);
  assert.equal(opAck1.deduplicated, false);

  phoneWs.sendJson({
    type: "personal_offline_enqueue",
    op: { opId: "op-todo-1", opType: "todo_create", envelope: offlineEnv }
  });
  const opAckDup = await phoneWs.waitFor(
    (m) => m.type === "personal_offline_ack_client" && m.opId === "op-todo-1" && m.deduplicated === true
  );
  assert.equal(opAckDup.ok, true);

  // 主节点重新上线，拉取离线队列并确认消化
  const primaryReconnected = await connectWs(`${wsBase}/ws/node?nodeId=primary-pc&token=${encodeURIComponent(primaryNodeTok)}`);
  t.after(() => primaryReconnected.close());

  primaryReconnected.sendJson({ type: "personal_offline_drain" });
  const batch = await primaryReconnected.waitFor((m) => m.type === "personal_offline_batch");
  assert.equal(batch.ok, true);
  assert.equal(batch.ops.length, 1);
  assert.equal(batch.ops[0].opId, "op-todo-1");

  primaryReconnected.sendJson({ type: "personal_offline_ack", opIds: ["op-todo-1"] });
  const settleNode = await primaryReconnected.waitFor((m) => m.type === "personal_sync_ack" && m.action === "offline_ack");
  assert.equal(settleNode.ok, true);
  assert.equal(settleNode.removed, 1);
  assert.equal(settleNode.remaining, 0);

  const phoneSettled = await phoneWs.waitFor((m) => m.type === "personal_offline_settled");
  assert.deepEqual(phoneSettled.opIds, ["op-todo-1"]);
  // 再次确认 dev-client 全程未收到任何个人同步帧
  assert.equal(
    devWs.messages.filter((m) => m.type !== "personal_sync_error").some((m) => String(m.type).startsWith("personal_")),
    false
  );
});
