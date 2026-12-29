import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import {
  applyEncryptedOfflineOps,
  buildEncryptedPersonalSnapshot,
  createPersonalTodo,
  generatePersonalSyncKey,
  listPersonalTodos
} from "../../src/personal/index.mjs";
import { desktopRoot } from "./load-main.mjs";

const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-pa-web-sync-"));
test.after(() => fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 4 }));

const outFile = path.join(tmpBuildDir, "pa-personal-sync-client.mjs");
await build({
  entryPoints: [path.join(desktopRoot, "src", "pa-web", "pa-personal-sync-client.ts")],
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022"
});

const { PaPersonalSyncClient } = await import(pathToFileURL(outFile).href);

test("WebCrypto PaPersonalSyncClient interoperates byte-for-byte with Node sync-crypto and blocks high-risk offline ops", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-pa-web-sync-home-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 4 }));

  const { keyB64, keyId } = generatePersonalSyncKey();
  const now = new Date("2026-12-29T05:00:00.000Z");
  await createPersonalTodo({ homeDir, now }, { title: "从主节点同步到手机 Web 的待办", priority: "high" });
  const nodeEnvelope = await buildEncryptedPersonalSnapshot({ homeDir, keyB64, keyId, now });

  const memStore = new Map();
  const storage = {
    getItem: (k) => memStore.get(k) ?? null,
    setItem: (k, v) => { memStore.set(k, String(v)); },
    removeItem: (k) => { memStore.delete(k); }
  };
  const sentFrames = [];
  const webClient = new PaPersonalSyncClient({
    storage,
    sendFrame: (frame) => {
      sentFrames.push(frame);
      return true;
    }
  });
  await webClient.setSyncKey(keyB64);

  // 1) WebCrypto 解密主节点（Node crypto）加密的快照
  await webClient.handleRelayPersonalFrame({
    type: "personal_snapshot_data",
    primaryNodeId: "home-pc",
    envelope: nodeEnvelope,
    storedAt: now.toISOString()
  });
  const state1 = webClient.getState();
  assert.equal(state1.hasKey, true);
  assert.equal(state1.primaryNodeId, "home-pc");
  assert.equal(state1.payload?.todos.length, 1);
  assert.equal(state1.payload?.todos[0].title, "从主节点同步到手机 Web 的待办");

  // 2) 高危审批在浏览器端直接被硬禁止入离线队列
  await assert.rejects(
    () => webClient.enqueueLowRiskOp("resolve_approval", { approvalId: "apr-1", decision: "approve" }),
    /forbidden/i
  );

  // 3) 浏览器端 WebCrypto 加密新建待办 -> 交由 Node 主节点真实解密落盘
  const queued = await webClient.enqueueLowRiskOp("todo_create", {
    title: "Web 端离线新增的待办",
    priority: "urgent"
  });
  const enqFrame = sentFrames.find((f) => f.type === "personal_offline_enqueue");
  assert.ok(enqFrame, "expected personal_offline_enqueue frame to be emitted");
  assert.equal(enqFrame.op.opId, queued.opId);

  const applied = await applyEncryptedOfflineOps({ homeDir, keyB64, now }, [enqFrame.op]);
  assert.deepEqual(applied.appliedOpIds, [queued.opId]);
  assert.equal(applied.rejected.length, 0);
  const todos = listPersonalTodos({ homeDir });
  assert.equal(todos.length, 2);
  assert.equal(todos.some((item) => item.title === "Web 端离线新增的待办"), true);
});
