import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { createManagedEventBuffer } from "../src/hub-daemon/event-buffer.mjs";
import { createSessionSubscriberLockManager } from "../src/hub-daemon/subscriber-lock.mjs";
import {
  formatTeleportHelp,
  handoverSessionWriteLock,
  runTeleportCli
} from "../src/session-teleport.mjs";
import {
  applySyncBundleToTarget,
  createGitRepoSyncTarget,
  createHubDaemonSyncTarget,
  createS3CompatibleSyncTarget,
  packEncryptedSyncBundle,
  unpackEncryptedSyncBundle
} from "../src/sync-vault.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const equaxisCliScript = path.join(repoRoot, "scripts", "equaxis.mjs");

function makeTempDir(t, prefix = "equaxis-m18-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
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

function createFakeSessionBackendFactory() {
  return async (context) => {
    const listeners = new Set();
    let alive = false;
    let mode = context.permissionMode ?? "default";
    let model = context.model ?? { provider: "deepseek", modelId: "deepseek-chat" };
    let thinkingLevel = context.thinkingLevel ?? "medium";
    let promptSeq = 0;
    const approvalRules = [
      {
        id: "rule-m18-1",
        sessionId: context.sessionId,
        toolName: "bash",
        signature: "bash:echo ok",
        summary: "echo ok",
        createdAt: new Date().toISOString()
      }
    ];

    const emit = (ev) => {
      for (const cb of [...listeners]) cb({ sessionId: context.sessionId, ...ev });
    };

    return {
      async start() {
        alive = true;
      },
      async stop() {
        alive = false;
      },
      isAlive() {
        return alive;
      },
      onEvent(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async prompt(params) {
        promptSeq += 1;
        emit({ type: "status", isRunning: true });
        emit({ type: "message_start", messageId: `msg-${promptSeq}` });
        emit({ type: "text_delta", messageId: `msg-${promptSeq}`, delta: `echo:${params.message}` });
        emit({ type: "message_end", messageId: `msg-${promptSeq}` });
        emit({ type: "agent_end" });
        emit({ type: "status", isRunning: false });
        return { disposition: "started" };
      },
      async abort() {
        emit({ type: "status", isRunning: false });
      },
      async setMode(nextMode) {
        mode = nextMode;
      },
      async setModel(provider, modelId) {
        model = { provider, modelId };
        return model;
      },
      async setThinkingLevel(level) {
        thinkingLevel = level;
      },
      async compact(customInstructions) {
        return { compacted: true, customInstructions: customInstructions ?? null };
      },
      getPendingApprovals() {
        return [];
      },
      listSessionApprovalRules() {
        return [...approvalRules];
      },
      revokeSessionApprovalRule(idOrSignature) {
        if (!idOrSignature) {
          const count = approvalRules.length;
          approvalRules.length = 0;
          return count;
        }
        const before = approvalRules.length;
        for (let i = approvalRules.length - 1; i >= 0; i -= 1) {
          if (approvalRules[i].id === idOrSignature || approvalRules[i].signature === idOrSignature) {
            approvalRules.splice(i, 1);
          }
        }
        return before - approvalRules.length;
      },
      getState() {
        return { sessionId: context.sessionId, permissionMode: mode, model, thinkingLevel, isRunning: false };
      }
    };
  };
}

function runGitSync(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  }).trim();
}

test("M18-3 multi-subscriber auth gates, 1 writer + 2 spectators streaming, 409 anti-dual-write, handover & monotonic seq", async (t) => {
  const stateDir = makeTempDir(t, "equaxis-m18-lock-");
  const workDir = path.join(stateDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: createFakeSessionBackendFactory()
  });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = manager.readToken();
  const baseHeaders = (clientId) => ({
    Host: `127.0.0.1:${started.port}`,
    "X-Equaxis-Token": token,
    "Content-Type": "application/json",
    ...(clientId ? { "X-Equaxis-Client-Id": clientId } : {})
  });

  // 1. Token 鉴权门禁覆盖所有新增多订阅/写锁与同步路由
  for (const [method, reqPath] of [
    ["GET", "/sessions/subscribers"],
    ["POST", "/sessions/subscribe"],
    ["POST", "/sessions/unsubscribe"],
    ["POST", "/sessions/lock/claim"],
    ["POST", "/sessions/lock/release"],
    ["POST", "/sessions/lock/handover"],
    ["GET", "/sync/bundle"],
    ["PUT", "/sync/bundle"]
  ]) {
    const noTok = await rawHttpRequest({
      port: started.port,
      method,
      reqPath,
      headers: { Host: `127.0.0.1:${started.port}`, ...(method !== "GET" ? { "Content-Type": "application/json" } : {}) },
      body: method !== "GET" ? "{}" : undefined
    });
    assert.equal(noTok.status, 401, `${method} ${reqPath} without token must return 401`);

    const qTok = await rawHttpRequest({
      port: started.port,
      method,
      reqPath: `${reqPath}?token=${token}`,
      headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token },
      body: method !== "GET" ? "{}" : undefined
    });
    assert.equal(qTok.status, 400, `${method} ${reqPath} with query token must return 400`);
  }

  // 2. 启动托管会话，并接入 1 writer (desktop) + 2 spectators (cli, companion)
  const sid = "sess-multisub-1";
  await manager.ensureSession({ sessionId: sid, cwd: workDir, permissionMode: "default" });

  const subWriter = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/subscribe",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "desk-1", clientType: "desktop", role: "writer" })
  });
  assert.equal(subWriter.status, 200);
  assert.equal(subWriter.json.lockEpoch, 1);
  assert.equal(subWriter.json.seq, 1);
  assert.equal(subWriter.json.holder.clientId, "desk-1");

  const subSpec1 = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/subscribe",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "cli-1", clientType: "cli", role: "spectator" })
  });
  assert.equal(subSpec1.status, 200);

  const subSpec2 = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/subscribe",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "comp-1", clientType: "companion" })
  });
  assert.equal(subSpec2.status, 200);

  const roster = await rawHttpRequest({
    port: started.port,
    method: "GET",
    reqPath: `/sessions/subscribers?sessionId=${sid}`,
    headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token }
  });
  assert.equal(roster.status, 200);
  assert.equal(roster.json.subscribers.length, 3);
  assert.equal(roster.json.subscribers.filter((s) => s.role === "writer").length, 1);
  assert.equal(roster.json.subscribers.filter((s) => s.role === "spectator").length, 2);
  assert.equal(roster.json.writeLock.holder.clientId, "desk-1");
  assert.equal(roster.json.lockEpoch, 1);

  // 3. Writer 正常发送消息，3 端并发拉流获取一致事件
  const writerPrompt = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/prompt",
    headers: baseHeaders("desk-1"),
    body: JSON.stringify({ sessionId: sid, message: "hello from writer" })
  });
  assert.equal(writerPrompt.status, 200);
  assert.equal(writerPrompt.json.accepted, true);

  const streamsBeforeHandover = await Promise.all([
    rawHttpRequest({ port: started.port, reqPath: `/sessions/events?sessionId=${sid}&since=0`, headers: { "X-Equaxis-Token": token } }),
    rawHttpRequest({ port: started.port, reqPath: `/sessions/events?sessionId=${sid}&since=0`, headers: { "X-Equaxis-Token": token } }),
    rawHttpRequest({ port: started.port, reqPath: `/sessions/events?sessionId=${sid}&since=0`, headers: { "X-Equaxis-Token": token } })
  ]);
  for (const res of streamsBeforeHandover) {
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.json.events.map((e) => e.cursor),
      streamsBeforeHandover[0].json.events.map((e) => e.cursor)
    );
    assert.equal(res.json.events.some((e) => e.type === "session.lock_transferred" && e.action === "claim" && e.seq === 1 && e.lockEpoch === 1), true);
    assert.equal(res.json.events.some((e) => e.type === "text_delta" && e.delta === "echo:hello from writer"), true);
  }

  // 4. 所有写路由严格拦截非持有者（409 WRITE_LOCK_HELD），涵盖 Header 与 Body clientId 两种形式
  const blockedRoutes = [
    ["/sessions/ensure", { sessionId: sid, cwd: workDir }],
    ["/sessions/prompt", { sessionId: sid, message: "hijack" }],
    ["/sessions/abort", { sessionId: sid }],
    ["/sessions/mode", { sessionId: sid, mode: "plan" }],
    ["/sessions/model", { sessionId: sid, provider: "openai", modelId: "gpt-4o" }],
    ["/sessions/thinking", { sessionId: sid, level: "high" }],
    ["/sessions/compact", { sessionId: sid }],
    ["/sessions/stop", { sessionId: sid }],
    ["/approvals/rules/revoke", { sessionId: sid, id: "rule-m18-1" }]
  ];
  for (const [routePath, payload] of blockedRoutes) {
    const viaHeader = await rawHttpRequest({
      port: started.port,
      method: "POST",
      reqPath: routePath,
      headers: baseHeaders("cli-1"),
      body: JSON.stringify(payload)
    });
    assert.equal(viaHeader.status, 409, `${routePath} header spectator must return 409`);
    assert.equal(viaHeader.json.code, "WRITE_LOCK_HELD");
    assert.equal(viaHeader.json.holder.clientId, "desk-1");
    assert.equal(viaHeader.json.lockEpoch, 1);

    const viaBody = await rawHttpRequest({
      port: started.port,
      method: "POST",
      reqPath: routePath,
      headers: baseHeaders(),
      body: JSON.stringify({ ...payload, clientId: "comp-1" })
    });
    assert.equal(viaBody.status, 409, `${routePath} body spectator must return 409`);
    assert.equal(viaBody.json.code, "WRITE_LOCK_HELD");
    assert.equal(viaBody.json.lockEpoch, 1);
  }

  // 活跃写锁存在期间，不附带 clientId 的匿名请求严禁走 legacyBypass，必须被 409 WRITE_LOCK_HELD 拒绝
  const anonBlockedMode = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/mode",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, mode: "acceptEdits" })
  });
  assert.equal(anonBlockedMode.status, 409);
  assert.equal(anonBlockedMode.json.code, "WRITE_LOCK_HELD");

  // 持锁期间既未传 fromClientId 也未传 expectedLockEpoch（且非 force）时拒绝强行 handover 抢锁
  const illegalBlindHandover = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/handover",
    headers: baseHeaders("cli-1"),
    body: JSON.stringify({ sessionId: sid, toClientId: "cli-1", toClientType: "cli" })
  });
  assert.equal(illegalBlindHandover.status, 409);
  assert.equal(illegalBlindHandover.json.code, "WRITE_LOCK_HELD");

  // 非持锁观战端直接 claim / release 亦被 409 拦截
  const illegalClaim = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/claim",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "cli-1" })
  });
  assert.equal(illegalClaim.status, 409);
  assert.equal(illegalClaim.json.code, "WRITE_LOCK_HELD");

  const illegalRelease = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/release",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "cli-1" })
  });
  assert.equal(illegalRelease.status, 409);
  assert.equal(illegalRelease.json.code, "WRITE_LOCK_HELD");

  // 外部调用禁止通过 force: true 强行抢锁/释放锁（返回 403 EFORBIDDEN）
  const forceReleaseDenied = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/release",
    headers: baseHeaders("cli-1"),
    body: JSON.stringify({ sessionId: sid, clientId: "cli-1", force: true })
  });
  assert.equal(forceReleaseDenied.status, 403);
  assert.equal(forceReleaseDenied.json.code, "EFORBIDDEN");

  const forceHandoverDenied = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/handover",
    headers: baseHeaders("cli-1"),
    body: JSON.stringify({
      sessionId: sid,
      fromClientId: "desk-1",
      toClientId: "cli-1",
      toClientType: "cli",
      force: true
    })
  });
  assert.equal(forceHandoverDenied.status, 403);
  assert.equal(forceHandoverDenied.json.code, "EFORBIDDEN");

  // 持有 writer 锁期间可通过 GET /approvals/rules 与 POST /approvals/rules/revoke 查询并吊销审批规则
  const rulesBefore = await rawHttpRequest({
    port: started.port,
    reqPath: `/approvals/rules?sessionId=${sid}`,
    headers: { Host: `127.0.0.1:${started.port}`, "X-Equaxis-Token": token }
  });
  assert.equal(rulesBefore.status, 200);
  assert.equal(rulesBefore.json.rules.length, 1);

  const revokeRuleRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/approvals/rules/revoke",
    headers: baseHeaders("desk-1"),
    body: JSON.stringify({ sessionId: sid, id: "rule-m18-1" })
  });
  assert.equal(revokeRuleRes.status, 200);
  assert.equal(revokeRuleRes.json.removed, 1);
  assert.equal(revokeRuleRes.json.rules.length, 0);

  // 5. 并发 handover 抢占仲裁：仅 1 路凭 expectedLockEpoch=1 成功升任 writer，其余返回 409 LOCK_EPOCH_CONFLICT
  const [raceA, raceB] = await Promise.all([
    rawHttpRequest({
      port: started.port,
      method: "POST",
      reqPath: "/sessions/lock/handover",
      headers: baseHeaders("cli-1"),
      body: JSON.stringify({ sessionId: sid, toClientId: "cli-1", toClientType: "cli", expectedLockEpoch: 1 })
    }),
    rawHttpRequest({
      port: started.port,
      method: "POST",
      reqPath: "/sessions/lock/handover",
      headers: baseHeaders("comp-1"),
      body: JSON.stringify({ sessionId: sid, toClientId: "comp-1", toClientType: "companion", expectedLockEpoch: 1 })
    })
  ]);
  const winners = [raceA, raceB].filter((r) => r.status === 200);
  const losers = [raceA, raceB].filter((r) => r.status === 409);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].json.code, "LOCK_EPOCH_CONFLICT");
  const winnerId = winners[0].json.toClientId;
  assert.equal(winners[0].json.lockEpoch, 2);
  assert.equal(winners[0].json.seq, 2);

  // 原 writer desk-1 已降级为 spectator，写操作立即被 409 拒绝；新 writer 可正常写入
  const oldWriterPrompt = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/prompt",
    headers: baseHeaders("desk-1"),
    body: JSON.stringify({ sessionId: sid, message: "stale writer" })
  });
  assert.equal(oldWriterPrompt.status, 409);
  assert.equal(oldWriterPrompt.json.code, "WRITE_LOCK_HELD");
  assert.equal(oldWriterPrompt.json.holder.clientId, winnerId);
  assert.equal(oldWriterPrompt.json.lockEpoch, 2);

  const newWriterPrompt = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/prompt",
    headers: baseHeaders(winnerId),
    body: JSON.stringify({ sessionId: sid, message: "new writer takes over" })
  });
  assert.equal(newWriterPrompt.status, 200);

  // 释放与再认领后校验所有事件 cursor & seq 严格单调递增、无重复、无乱序
  const relRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/release",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: winnerId })
  });
  assert.equal(relRes.status, 200);
  assert.equal(relRes.json.released, true);
  assert.equal(relRes.json.seq, 3);

  // 写锁释放处于无锁状态时，未附带 clientId 的单端兼容请求仍可正常放行
  const legacyUnlockedMode = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/mode",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, mode: "acceptEdits" })
  });
  assert.equal(legacyUnlockedMode.status, 200);

  const reClaim = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/lock/claim",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "comp-1", clientType: "companion" })
  });
  assert.equal(reClaim.status, 200);
  assert.equal(reClaim.json.lockEpoch, 3);
  assert.equal(reClaim.json.seq, 4);

  const unsubRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/unsubscribe",
    headers: baseHeaders(),
    body: JSON.stringify({ sessionId: sid, clientId: "comp-1" })
  });
  assert.equal(unsubRes.status, 200);
  assert.equal(unsubRes.json.unsubscribed, true);
  assert.equal(unsubRes.json.releasedLock, true);

  const finalEventsRes = await rawHttpRequest({
    port: started.port,
    reqPath: `/sessions/events?sessionId=${sid}&since=0`,
    headers: { "X-Equaxis-Token": token }
  });
  assert.equal(finalEventsRes.status, 200);
  const events = finalEventsRes.json.events;
  for (let i = 1; i < events.length; i += 1) {
    assert.ok(events[i].cursor > events[i - 1].cursor, "event cursor must strictly increase");
  }
  const lockEvents = events.filter((e) => e.type === "session.lock_transferred");
  assert.deepEqual(
    lockEvents.map((e) => e.seq),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(
    lockEvents.map((e) => e.action),
    ["claim", "handover", "release", "claim", "release"]
  );
  assert.deepEqual(
    lockEvents.map((e) => e.lockEpoch),
    [1, 2, 2, 3, 3]
  );
});

test("M18-3 write-lock lease expiry recovery and session-teleport handoverSessionWriteLock + CLI", async (t) => {
  // 1. 租约 TTL 自动回收验证
  let nowMs = 1_760_000_000_000;
  const eb = createManagedEventBuffer(50, () => "");
  const lockMgr = createSessionSubscriberLockManager({ eventBuffer: eb, now: () => nowMs });
  lockMgr.claimWriteLock({ sessionId: "s-ttl", clientId: "desk-1", clientType: "desktop", leaseMs: 1000 });
  assert.throws(
    () => lockMgr.assertWriteAllowed("s-ttl", "cli-1"),
    (err) => err.code === "WRITE_LOCK_HELD"
  );
  nowMs += 1500;
  const reclaimed = lockMgr.claimWriteLock({ sessionId: "s-ttl", clientId: "cli-1", clientType: "cli" });
  assert.equal(reclaimed.lockEpoch, 2);
  assert.equal(reclaimed.seq, 3);
  const ttlEvents = eb.query({ sessionId: "s-ttl", since: 0 }).events;
  assert.deepEqual(ttlEvents.map((e) => e.action), ["claim", "expired", "claim"]);
  assert.deepEqual(ttlEvents.map((e) => e.seq), [1, 2, 3]);

  // 2. handoverSessionWriteLock 与真实 CLI `equaxis teleport handover` 联调 Hub + Teleport 锁
  const hubStateDir = makeTempDir(t, "equaxis-m18-tp-hub-");
  const tpStateDir = makeTempDir(t, "equaxis-m18-tp-dir-");
  const manager = createHubDaemonManager({ stateDir: hubStateDir, port: 0 });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });
  await manager.startDetached({ inProcess: true });
  await manager.claimSessionWriteLock({ sessionId: "sess-tp-1", clientId: "desk-1", clientType: "desktop" });

  const handoverRes = await handoverSessionWriteLock({
    sessionId: "sess-tp-1",
    to: "cli",
    toClientId: "cli-handover-1",
    fromClientId: "desk-1",
    expectedLockEpoch: 1,
    hubStateDir,
    stateDir: tpStateDir
  });
  assert.equal(handoverRes.ok, true);
  assert.equal(handoverRes.lockEpoch, 2);
  assert.equal(handoverRes.holder.clientId, "cli-handover-1");
  assert.equal(handoverRes.teleport.lock.holder, "cli");
  assert.equal(handoverRes.teleportSeq, 1);

  const cliRun = await runTeleportCli(
    [
      "handover",
      "sess-tp-1",
      "--to",
      "companion",
      "--to-client-id",
      "comp-handover-2",
      "--expected-epoch",
      "2",
      "--expected-seq",
      "1",
      "--hub-state-dir",
      hubStateDir,
      "--state-dir",
      tpStateDir,
      "--json"
    ],
    { stateDir: tpStateDir }
  );
  assert.equal(cliRun.ok, true);
  assert.equal(cliRun.payload.lockEpoch, 3);
  assert.equal(cliRun.payload.holder.clientId, "comp-handover-2");
  assert.equal(cliRun.payload.teleportSeq, 2);

  // 验证真实 scripts/equaxis.mjs teleport handover 入口（隔离 EQUAXIS_HOME，避免撞宿主机活跃 Hub Daemon）
  const isolatedHome = path.join(tpStateDir, "isolated-home");
  const realCli = spawnSync(
    process.execPath,
    [equaxisCliScript, "teleport", "handover", "sess-tp-cli", "--to", "desktop", "--json"],
    {
      cwd: repoRoot,
      env: { ...process.env, EQUAXIS_TELEPORT_DIR: tpStateDir, EQUAXIS_HOME: isolatedHome },
      encoding: "utf8",
      windowsHide: true
    }
  );
  assert.equal(realCli.status, 0, realCli.stderr);
  const realParsed = JSON.parse(realCli.stdout);
  assert.equal(realParsed.ok, true);
  assert.equal(realParsed.action, "handover");
  assert.equal(realParsed.to, "desktop");
  assert.match(formatTeleportHelp(), /teleport handover/);
});

test("M18-8 sync-vault: scrypt/pbkdf2 + AES-256-GCM AAD, wrong passphrase fails, deep secret stripping & cross-device restore", async (t) => {
  const secretSk = "sk-ant-api03-verySecretKey1234567890";
  const secretProj = "sk-proj-secretProjectKey9876543210";
  const secretEq = "eqc1_companionSecretToken123456";
  const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345678";
  const secretPass = "mySuperProxyPassword99";

  const deviceAPayload = {
    sourceDevice: { deviceId: "dev-A", platform: "win32" },
    auth: { accessToken: "top-secret-access", refreshToken: "top-secret-refresh" },
    settings: {
      appearance: { theme: "dark", locale: "zh", accentColor: "teal" },
      providers: {
        anthropic: { apiKey: secretSk, model: "claude-sonnet-4-5" },
        openai: { apiKey: secretProj, model: "gpt-4o" }
      },
      system: {
        proxyUrl: `http://alice:${secretPass}@proxy.example.com:8080`
      },
      notifications: {
        channels: { telegramBotToken: "123456:ABC-bot-secret", webhookUrl: "https://hooks.example.com/ok?token=webhookSecret99" }
      }
    },
    preferences: {
      locale: "zh",
      outputStyle: "concise",
      token: "pref-secret-token-xyz",
      authHeader: `Bearer ${secretJwt}`
    },
    shortcuts: {
      commandPalette: "Mod+K",
      toggleTerminal: "Mod+J",
      secret: "shortcut-secret-value"
    },
    sessionSummaries: [
      {
        sessionId: "sess-sync-1",
        title: `Deploy auth=${secretPass}`,
        summary: `Used ${secretSk} and ${secretEq} with Bearer ${secretJwt}`,
        cwd: "/workspace/demo",
        model: "claude-sonnet-4-5",
        inputTokens: 1200,
        outputTokens: 450,
        apiKey: secretSk,
        token: secretEq,
        updatedAt: "2026-12-07T06:00:00.000Z"
      }
    ]
  };

  // 1. 默认 scrypt + pbkdf2 双 KDF 加密验证
  const envScrypt1 = packEncryptedSyncBundle(deviceAPayload, { passphrase: "correct-horse-battery", deviceId: "dev-A" });
  const envScrypt2 = packEncryptedSyncBundle(deviceAPayload, { passphrase: "correct-horse-battery", deviceId: "dev-A" });
  assert.equal(envScrypt1.format, "equaxis-sync-vault");
  assert.equal(envScrypt1.kdf, "scrypt");
  assert.equal(envScrypt1.cipher, "aes-256-gcm");
  assert.equal(envScrypt1.aadVersion, 1);
  assert.notEqual(envScrypt1.salt, envScrypt2.salt);
  assert.notEqual(envScrypt1.iv, envScrypt2.iv);

  const envPbkdf2 = packEncryptedSyncBundle(deviceAPayload, {
    passphrase: "pbkdf2-passphrase-2026",
    kdf: "pbkdf2",
    kdfParams: { iterations: 12_000, digest: "sha256" }
  });
  assert.equal(envPbkdf2.kdf, "pbkdf2");

  // 密文外层与密文中绝无明文密钥或明文配置
  const rawEnvelopeText = JSON.stringify(envScrypt1);
  for (const forbidden of [secretSk, secretProj, secretEq, secretPass, "sig12345678", "webhookSecret99", "top-secret-access", "concise"]) {
    assert.equal(rawEnvelopeText.includes(forbidden), false, `encrypted envelope must not contain ${forbidden}`);
  }

  // 2. 错误口令解密与 AAD/密文篡改均必须失败
  assert.throws(
    () => unpackEncryptedSyncBundle(envScrypt1, { passphrase: "wrong-passphrase" }),
    (err) => err.code === "ESYNCDECRYPT"
  );
  assert.throws(
    () => unpackEncryptedSyncBundle(envPbkdf2, { passphrase: "wrong-passphrase" }),
    (err) => err.code === "ESYNCDECRYPT"
  );
  const tamperedAad = { ...envScrypt1, version: 2 };
  assert.throws(() => unpackEncryptedSyncBundle(tamperedAad, { passphrase: "correct-horse-battery" }));
  const tamperedKdf = { ...envScrypt1, kdfParams: { ...envScrypt1.kdfParams, r: 9 } };
  assert.throws(() => unpackEncryptedSyncBundle(tamperedKdf, { passphrase: "correct-horse-battery" }));

  // 3. 正确口令解密并校验 0 明文密钥 + 偏好/快捷指令/脱敏摘要完整恢复
  const unpacked = unpackEncryptedSyncBundle(envScrypt1, { passphrase: "correct-horse-battery" });
  const unpackedPbkdf2 = unpackEncryptedSyncBundle(envPbkdf2, { passphrase: "pbkdf2-passphrase-2026" });
  assert.deepEqual(unpacked.preferences, unpackedPbkdf2.preferences);
  assert.equal(unpacked.preferences.locale, "zh");
  assert.equal(unpacked.preferences.outputStyle, "concise");
  assert.equal("token" in unpacked.preferences, false);
  assert.equal("authHeader" in unpacked.preferences, false);
  assert.equal("auth" in unpacked, false);
  assert.equal("apiKey" in unpacked.settings.providers.anthropic, false);
  assert.equal("telegramBotToken" in unpacked.settings.notifications.channels, false);
  assert.equal(unpacked.shortcuts.commandPalette, "Mod+K");
  assert.equal(unpacked.shortcuts.toggleTerminal, "Mod+J");
  assert.equal("secret" in unpacked.shortcuts, false);
  assert.equal(unpacked.sessionSummaries[0].inputTokens, 1200);
  assert.equal(unpacked.sessionSummaries[0].outputTokens, 450);
  assert.equal("apiKey" in unpacked.sessionSummaries[0], false);
  assert.equal("token" in unpacked.sessionSummaries[0], false);

  const unpackedStr = JSON.stringify(unpacked);
  for (const forbidden of [secretSk, secretProj, secretEq, secretPass, "sig12345678", "webhookSecret99", "top-secret-access", "123456:ABC-bot-secret", "shortcut-secret-value"]) {
    assert.equal(unpackedStr.includes(forbidden), false, `unpacked bundle must not contain ${forbidden}`);
  }

  // 4. applySyncBundleToTarget 恢复到设备 B 目录，且保留设备 B 本地既有密钥
  const deviceBDir = makeTempDir(t, "equaxis-m18-devB-");
  fs.writeFileSync(
    path.join(deviceBDir, "settings.json"),
    JSON.stringify({ providers: { openai: { apiKey: "deviceB-local-openai-key" } }, appearance: { theme: "light" } }),
    "utf8"
  );
  const applied = await applySyncBundleToTarget(envScrypt1, { passphrase: "correct-horse-battery", targetDir: deviceBDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.settingsApplied, true);
  assert.equal(applied.preferencesApplied, true);
  assert.equal(applied.shortcutsApplied, true);
  assert.equal(applied.sessionSummaryCount, 1);

  const devBSettings = JSON.parse(fs.readFileSync(path.join(deviceBDir, "settings.json"), "utf8"));
  assert.equal(devBSettings.appearance.theme, "dark");
  assert.equal(devBSettings.providers.openai.apiKey, "deviceB-local-openai-key");
  assert.equal(devBSettings.shortcuts.commandPalette, "Mod+K");
  const devBPrefs = JSON.parse(fs.readFileSync(path.join(deviceBDir, "preferences.json"), "utf8"));
  assert.equal(devBPrefs.outputStyle, "concise");
  const devBSummaries = JSON.parse(fs.readFileSync(path.join(deviceBDir, "session-summaries.json"), "utf8"));
  assert.equal(devBSummaries[0].sessionId, "sess-sync-1");
});

test("M18-8 sync targets: real Git remote, S3 mock fetch + SSRF guards, and Hub Daemon /sync/bundle + size cap", async (t) => {
  const passphrase = "cross-machine-sync-passphrase";
  const encrypted = packEncryptedSyncBundle(
    {
      settings: { appearance: { theme: "dark" }, providers: { openai: { apiKey: "sk-must-not-sync-12345678", model: "gpt-4o" } } },
      preferences: { locale: "zh", fontSize: 14 },
      shortcuts: { commandPalette: "Mod+K", openSettings: "Mod+," },
      sessionSummaries: [{ sessionId: "s-git-1", title: "Refactor auth", summary: "Clean", updatedAt: "2026-12-07T06:10:00.000Z" }]
    },
    { passphrase }
  );

  // 1. Git Repo Sync Target（真实 bare remote + 双克隆工作区跨机同步）
  const gitRoot = makeTempDir(t, "equaxis-m18-git-sync-");
  const bareRepo = path.join(gitRoot, "remote.git");
  const cloneA = path.join(gitRoot, "device-a");
  const cloneB = path.join(gitRoot, "device-b");
  fs.mkdirSync(bareRepo, { recursive: true });
  runGitSync(bareRepo, ["init", "--bare", "-b", "main"]);
  runGitSync(gitRoot, ["clone", bareRepo, cloneA]);
  runGitSync(cloneA, ["checkout", "-b", "main"]);
  fs.writeFileSync(path.join(cloneA, "README.md"), "# sync\n", "utf8");
  runGitSync(cloneA, ["add", "README.md"]);
  runGitSync(cloneA, ["-c", "user.name=Init", "-c", "user.email=init@equaxis.local", "commit", "-m", "init"]);
  runGitSync(cloneA, ["push", "-u", "origin", "main"]);
  runGitSync(gitRoot, ["clone", "-b", "main", bareRepo, cloneB]);

  const gitTargetA = createGitRepoSyncTarget({ repoDir: cloneA, remote: "origin", branch: "main" });
  const gitTargetB = createGitRepoSyncTarget({ repoDir: cloneB, remote: "origin", branch: "main" });
  const gitPushRes = await gitTargetA.push(encrypted);
  assert.equal(gitPushRes.ok, true);
  assert.equal(gitPushRes.committed, true);
  assert.equal(gitPushRes.pushed, true);

  const gitPulled = await gitTargetB.pull();
  assert.ok(gitPulled);
  assert.equal(gitPulled.bundleId, encrypted.bundleId);
  const gitRestored = unpackEncryptedSyncBundle(gitPulled, { passphrase });
  assert.equal(gitRestored.shortcuts.openSettings, "Mod+,");
  assert.equal("apiKey" in gitRestored.settings.providers.openai, false);

  // 2. S3-Compatible Sync Target（SSRF 防护 + 注入 fetch Mock）
  for (const dangerousUrl of [
    "http://127.0.0.1:9000/sync",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost:9000/sync",
    "http://[::1]:9000/sync",
    "http://10.0.0.1/sync",
    "http://192.168.1.5/sync",
    "http://0x7f000001/sync",
    "http://2130706433/sync",
    "file:///etc/passwd",
    "https://user:pass@s3.example.com/bucket"
  ]) {
    assert.throws(() => createS3CompatibleSyncTarget({ endpoint: dangerousUrl, fetch: async () => new Response() }), /SSRF blocked/i);
  }

  // DNS Rebinding 防护：域名解析到内网 IP 时必须被拦截
  const rebindTarget = createS3CompatibleSyncTarget({
    endpoint: "https://rebind.example.com",
    bucket: "equaxis-sync",
    resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    fetch: async () => new Response("{}", { status: 200 })
  });
  await assert.rejects(() => rebindTarget.pull(), /Blocked private or reserved/i);

  // 重定向 SSRF 防护
  const redirectTarget = createS3CompatibleSyncTarget({
    endpoint: "https://s3.example.com",
    bucket: "equaxis-sync",
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async () => ({ status: 302, ok: false, async text() { return ""; } })
  });
  await assert.rejects(() => redirectTarget.pull(), /redirect/i);

  // 正常 S3 Mock 往返
  const s3Store = new Map();
  const s3Target = createS3CompatibleSyncTarget({
    endpoint: "https://s3.example.com",
    bucket: "equaxis-sync",
    key: "vault.enc.json",
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async (url, init = {}) => {
      assert.equal(init.redirect, "error");
      if (init.method === "PUT") {
        s3Store.set(url, init.body);
        return { status: 200, ok: true, async text() { return ""; } };
      }
      if (!s3Store.has(url)) return { status: 404, ok: false, async text() { return ""; } };
      return { status: 200, ok: true, async text() { return s3Store.get(url); } };
    }
  });
  assert.equal(await s3Target.pull(), null);
  await s3Target.push(encrypted);
  const s3Pulled = await s3Target.pull();
  assert.equal(s3Pulled.bundleId, encrypted.bundleId);
  assert.equal(unpackEncryptedSyncBundle(s3Pulled, { passphrase }).preferences.fontSize, 14);

  // 3. Hub Daemon Sync Target（Token 鉴权、大小上限 413、原子落盘与跨端拉取恢复）
  const hubStateDir = makeTempDir(t, "equaxis-m18-hub-sync-");
  const hubMgr = createHubDaemonManager({ stateDir: hubStateDir, port: 0, maxSyncBundleBytes: 8192 });
  t.after(async () => {
    await hubMgr.stop().catch(() => {});
  });
  const hubStarted = await hubMgr.startDetached({ inProcess: true });
  const hubToken = hubMgr.readToken();

  // 未加密明文包必须被 PUT /sync/bundle 拒绝 (400)
  const plainRejected = await rawHttpRequest({
    port: hubStarted.port,
    method: "PUT",
    reqPath: "/sync/bundle",
    headers: { Host: `127.0.0.1:${hubStarted.port}`, "X-Equaxis-Token": hubToken, "Content-Type": "application/json" },
    body: JSON.stringify({ bundle: { settings: { apiKey: "sk-plain" } } })
  });
  assert.equal(plainRejected.status, 400);

  // 超限大小必须返回 413
  const oversizedRejected = await rawHttpRequest({
    port: hubStarted.port,
    method: "PUT",
    reqPath: "/sync/bundle",
    headers: { Host: `127.0.0.1:${hubStarted.port}`, "X-Equaxis-Token": hubToken, "Content-Type": "application/json" },
    body: JSON.stringify({ bundle: { ...encrypted, ciphertext: "A".repeat(12000) } })
  });
  assert.equal(oversizedRejected.status, 413);

  const hubTargetA = createHubDaemonSyncTarget({ stateDir: hubStateDir });
  assert.equal(await hubTargetA.pull(), null);
  const hubPush = await hubTargetA.push(encrypted);
  assert.equal(hubPush.ok, true);
  assert.equal(hubPush.stored, true);

  const syncFileDisk = fs.readFileSync(path.join(hubStateDir, "sync-bundle.json"), "utf8");
  assert.equal(syncFileDisk.includes("sk-must-not-sync-12345678"), false);

  const hubTargetB = createHubDaemonSyncTarget({
    baseUrl: `http://127.0.0.1:${hubStarted.port}`,
    token: hubToken
  });
  const hubPulled = await hubTargetB.pull();
  assert.equal(hubPulled.bundleId, encrypted.bundleId);

  const restoredDevC = makeTempDir(t, "equaxis-m18-devC-");
  const appliedC = await applySyncBundleToTarget(hubPulled, { passphrase, targetDir: restoredDevC });
  assert.equal(appliedC.restored.sessionSummaries[0].sessionId, "s-git-1");
  assert.equal(appliedC.restored.shortcuts.commandPalette, "Mod+K");
});

test("Wave1 regression: sanitizeSyncValue keeps shared non-circular refs and S3 pull enforces streaming byte cap & redirect check", async () => {
  const { sanitizeSyncValue } = await import("../src/sync-vault.mjs");
  const shared = { theme: "obsidian", token: "sk-proj-should-be-stripped-123456" };
  const cleaned = sanitizeSyncValue({ primary: shared, mirror: shared });
  assert.deepEqual(cleaned, { primary: { theme: "obsidian" }, mirror: { theme: "obsidian" } });

  // S3 streaming response exceeding maxBytes cancels and throws
  let cancelled = false;
  const bigStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(64).fill(65));
    },
    cancel() {
      cancelled = true;
    }
  });
  const s3Capped = createS3CompatibleSyncTarget({
    endpoint: "https://s3.example.com",
    bucket: "equaxis-sync",
    maxBytes: 100,
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async () => new Response(bigStream, { status: 200 })
  });
  await assert.rejects(() => s3Capped.pull(), /exceeds maxBytes/);
  assert.equal(cancelled, true);

  // Default pinnedFetch path blocks DNS rebinding to private IP
  const s3DefaultPinned = createS3CompatibleSyncTarget({
    endpoint: "https://rebind-default.example.com",
    bucket: "equaxis-sync",
    resolveHost: async () => [{ address: "10.0.0.5", family: 4 }]
  });
  await assert.rejects(() => s3DefaultPinned.pull(), /Blocked private or reserved/);
});

test("Campaign P1: handoverSessionWriteLock prevents Hub/Teleport split-brain on expectedSeq conflict and rolls back Hub handover on concurrent local conflict", async (t) => {
  const { acquireSessionTeleportLock } = await import("../src/session-teleport.mjs");
  const hubStateDir = makeTempDir(t, "equaxis-m18-split-hub-");
  const tpStateDir = makeTempDir(t, "equaxis-m18-split-tp-");
  const manager = createHubDaemonManager({ stateDir: hubStateDir, port: 0 });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });
  await manager.startDetached({ inProcess: true });
  await manager.claimSessionWriteLock({ sessionId: "sess-split-1", clientId: "desk-1", clientType: "desktop" });
  await acquireSessionTeleportLock({ sessionId: "sess-split-1", holder: "desktop", holderId: "desk-1", stateDir: tpStateDir });

  // 1) Stale expectedSeq=0 (actual local seq=1) must fail BEFORE mutating Hub write lock
  await assert.rejects(
    () =>
      handoverSessionWriteLock({
        sessionId: "sess-split-1",
        to: "cli",
        toClientId: "cli-attacker",
        fromClientId: "desk-1",
        expectedLockEpoch: 1,
        expectedSeq: 0,
        hubStateDir,
        stateDir: tpStateDir
      }),
    (err) => err?.code === "TELEPORT_SEQ_CONFLICT"
  );
  const lockAfterPrecheck = await manager.listSessionSubscribers("sess-split-1");
  assert.equal(lockAfterPrecheck.writeLock?.holder?.clientId, "desk-1", "Hub write lock must remain unchanged after pre-check seq conflict");
  assert.equal(lockAfterPrecheck.writeLock?.lockEpoch, 1, "Hub lockEpoch must not advance on rejected handover");

  // 2) Concurrent race: local teleport seq advances WHILE Hub handover runs -> Hub must roll back to previousHolder
  const handoverCalls = [];
  const racingHubManager = {
    async handoverSessionWriteLock(params) {
      handoverCalls.push(params);
      if (handoverCalls.length === 1) {
        // Simulate concurrent local teleport transfer advancing seq from 1 -> 2 before local transfer runs
        const { transferSessionTeleport } = await import("../src/session-teleport.mjs");
        await transferSessionTeleport({ sessionId: "sess-split-1", to: "pwa", expectedSeq: 1, stateDir: tpStateDir });
        return {
          ok: true,
          lockEpoch: 2,
          seq: 2,
          holder: { clientId: params.toClientId, clientType: params.toClientType },
          previousHolder: { clientId: "desk-1", clientType: "desktop" }
        };
      }
      return { ok: true, lockEpoch: 3, seq: 3, holder: { clientId: params.toClientId, clientType: params.toClientType } };
    }
  };
  await assert.rejects(
    () =>
      handoverSessionWriteLock({
        sessionId: "sess-split-1",
        to: "cli",
        toClientId: "cli-racer",
        fromClientId: "desk-1",
        expectedLockEpoch: 1,
        expectedSeq: 1,
        hubManager: racingHubManager,
        stateDir: tpStateDir
      }),
    (err) => err?.code === "TELEPORT_SEQ_CONFLICT"
  );
  assert.equal(handoverCalls.length, 2, "Hub handover must be rolled back when local teleport transfer fails concurrently");
  assert.equal(handoverCalls[1].toClientId, "desk-1");
  assert.equal(handoverCalls[1].fromClientId, "cli-racer");
  assert.equal(handoverCalls[1].expectedLockEpoch, 2);
});

