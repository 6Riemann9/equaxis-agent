import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { startLocalPaRelay } from "../src/pa-relay/local-relay.mjs";
import { createNodeUplink } from "../src/pa-relay/uplink.mjs";
import { createPersonalTodo, listPersonalTodos } from "../src/personal/todo-store.mjs";
import { updatePersonalProfile } from "../src/personal/profile-store.mjs";
import {
  decryptPersonalEnvelope,
  encryptPersonalPayload
} from "../src/personal/sync-crypto.mjs";
import { getOrCreatePersonalSyncKey } from "../src/personal/sync-bridge.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function waitForFrame(ws, predicate, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS frame (${timeoutMs}ms)`));
    }, timeoutMs);
    const onMsg = (raw) => {
      try {
        const frame = JSON.parse(String(raw));
        if (predicate(frame)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(frame);
        }
      } catch {
        // ignore non-JSON
      }
    };
    ws.on("message", onMsg);
  });
}

test("M35-2 Real Uplink <-> Local Relay <-> Client E2E: primary auto-pushes AES-GCM personal snapshot & drains phone offline ops", async (t) => {
  const primaryHome = makeTempDir(t, "eqx-m35-primary-");
  const relayStateDir = makeTempDir(t, "eqx-m35-relay-");
  const fakeProjectDir = makeTempDir(t, "eqx-m35-proj-");

  // 预置主节点待办与 Vault 同步密钥（模拟主人电脑）
  await createPersonalTodo({ homeDir: primaryHome }, { title: "电脑端新建初始待办", priority: "high" });
  const syncKey = getOrCreatePersonalSyncKey({ homeDir: primaryHome });
  assert.ok(syncKey.keyB64 && syncKey.keyId);

  const relayToken = "m35-e2e-relay-master-token-999999";
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(relayStateDir, "relay-state.json")
  });
  t.after(async () => {
    await relay.close();
  });

  // 连接授权客户端（模拟手机/PA Web，使用 master token 默认拥有 full personal_sync 权限）
  const clientWsUrl = `${relay.baseUrl.replace(/^http/, "ws")}/ws/client?token=${encodeURIComponent(relayToken)}&clientId=phone-m35`;
  const clientWs = new WebSocket(clientWsUrl);
  await new Promise((resolve, reject) => {
    clientWs.once("open", resolve);
    clientWs.once("error", reject);
  });
  t.after(() => {
    try {
      clientWs.close();
    } catch {
      // ignore
    }
  });

  // 等待主节点连入后自动推送第一份加密个人快照
  const firstUpdatePromise = waitForFrame(clientWs, (f) => f.type === "personal_snapshot_update");

  const uplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "node-primary-pc",
    nodeName: "Owner PC",
    hubUrl: "http://127.0.0.1:1", // 无本地 Hub 进程也不应阻断个人同步上行
    hubToken: "unused",
    projects: [{ id: "p1", name: "demo", path: fakeProjectDir }],
    cwd: fakeProjectDir,
    personalHomeDir: primaryHome,
    personalSyncIntervalMs: 1000,
    wsFactory: (url) => new WebSocket(url)
  });
  uplink.start();
  t.after(async () => {
    await uplink.stop();
  });

  // 1) 手机端实时收到主节点加密快照并成功解密，且绝不泄露 Vault 密文或记忆原文
  const update1 = await firstUpdatePromise;
  assert.equal(update1.primaryNodeId, "node-primary-pc");
  assert.equal(update1.envelope.alg, "AES-256-GCM");
  assert.equal(update1.envelope.keyId, syncKey.keyId);
  const decrypted1 = decryptPersonalEnvelope(update1.envelope, { keyB64: syncKey.keyB64 });
  assert.equal(decrypted1.todos.length, 1);
  assert.equal(decrypted1.todos[0].title, "电脑端新建初始待办");

  // 2) 手机端发送一条加密离线待办 (personal_offline_enqueue) -> Relay 通知主节点 -> Uplink 自动 drain + 落盘 + ack + 回推新快照
  const opId = "op-mobile-todo-001";
  const opEnvelope = encryptPersonalPayload(
    { title: "手机离线速记：晚上买猫粮", priority: "urgent" },
    { keyB64: syncKey.keyB64, keyId: syncKey.keyId, rev: 1 }
  );

  const settledPromise = waitForFrame(
    clientWs,
    (f) => f.type === "personal_offline_settled" && Array.isArray(f.opIds) && f.opIds.includes(opId)
  );
  const update2Promise = waitForFrame(
    clientWs,
    (f) => f.type === "personal_snapshot_update" && Number(f.envelope?.rev ?? 0) > Number(update1.envelope.rev)
  );

  clientWs.send(
    JSON.stringify({
      type: "personal_offline_enqueue",
      op: {
        opId,
        opType: "todo_create",
        createdAt: new Date().toISOString(),
        envelope: opEnvelope
      }
    })
  );

  const settled = await settledPromise;
  assert.equal(settled.remaining, 0);

  const update2 = await update2Promise;
  const decrypted2 = decryptPersonalEnvelope(update2.envelope, { keyB64: syncKey.keyB64 });
  assert.equal(decrypted2.todos.length, 2);
  assert.ok(decrypted2.todos.some((item) => item.title === "手机离线速记：晚上买猫粮"));

  // 校验主节点磁盘持久化为唯一权威源
  const diskTodos = listPersonalTodos({ homeDir: primaryHome });
  assert.equal(diskTodos.length, 2);
  assert.ok(diskTodos.some((item) => item.title === "手机离线速记：晚上买猫粮"));

  // 3) 校验 executor 非主节点启动 Uplink 时绝不主动推送个人快照越权
  const execHome = makeTempDir(t, "eqx-m35-exec-");
  await updatePersonalProfile({ homeDir: execHome }, { nodeRole: "executor", memoryVisibility: "none" });
  const execUplink = createNodeUplink({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "node-office-exec",
    nodeName: "Office PC",
    hubUrl: "http://127.0.0.1:1",
    hubToken: "unused",
    projects: [{ id: "p2", name: "demo2", path: fakeProjectDir }],
    cwd: fakeProjectDir,
    personalHomeDir: execHome,
    wsFactory: (url) => new WebSocket(url)
  });
  execUplink.start();
  t.after(async () => {
    await execUplink.stop();
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(execUplink.getPersonalSyncStatus().active, false);
});
