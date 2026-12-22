import assert from "node:assert/strict";
import test from "node:test";
import { createLazyService, LAZY_SERVICE_STATES } from "../src/lazy-lifecycle.mjs";

test("D9: createLazyService enforces exponential backoff cooldown and recovers after cooldown expires", async () => {
  let clockMs = 1_000_000;
  let loadCalls = 0;
  let shouldFail = true;

  const service = createLazyService({
    name: "backoff-svc",
    retryBackoffMs: 5000,
    maxRetryBackoffMs: 60_000,
    maxAutoRetries: 5,
    now: () => clockMs,
    load: async () => {
      loadCalls += 1;
      if (shouldFail) {
        throw new Error(`connect failed #${loadCalls}`);
      }
      return { ok: true, attempt: loadCalls };
    }
  });

  // 第 1 次失败：进入 degraded，记录 consecutiveFailures=1, failedAt, nextRetryAt=clockMs+5000
  await assert.rejects(() => service.ensure(), /backoff-svc unavailable: connect failed #1/);
  assert.equal(loadCalls, 1);
  assert.equal(service.status, LAZY_SERVICE_STATES.DEGRADED);

  const snap1 = service.snapshot();
  assert.equal(snap1.consecutiveFailures, 1);
  assert.equal(snap1.failedAt, new Date(1_000_000).toISOString());
  assert.equal(snap1.nextRetryAt, 1_005_000);
  assert.equal(snap1.retryAfterMs, 5000);

  const hc1 = await service.healthCheck();
  assert.equal(hc1.ok, false);
  assert.equal(hc1.consecutiveFailures, 1);
  assert.equal(hc1.nextRetryAt, 1_005_000);
  assert.equal(hc1.retryAfterMs, 5000);
  assert.match(hc1.reason, /connect failed #1/);

  // 冷却期内（now < nextRetryAt）直接快速拒绝且不触发 load()
  clockMs += 2000; // 1_002_000 -> 剩余 3000ms
  await assert.rejects(
    () => service.ensure(),
    (err) => {
      assert.equal(err.code, "LAZY_SERVICE_DEGRADED");
      assert.match(err.message, /backoff-svc unavailable/);
      assert.match(err.message, /3000ms/);
      assert.equal(err.retryAfterMs, 3000);
      assert.equal(err.nextRetryAt, 1_005_000);
      assert.equal(err.consecutiveFailures, 1);
      return true;
    }
  );
  assert.equal(loadCalls, 1);

  // 冷却期到期（now >= nextRetryAt），第 1 次自动恢复尝试（仍然失败）-> 退避翻倍到 10_000ms
  clockMs = 1_005_000;
  await assert.rejects(() => service.ensure(), /connect failed #2/);
  assert.equal(loadCalls, 2);
  const snap2 = service.snapshot();
  assert.equal(snap2.consecutiveFailures, 2);
  assert.equal(snap2.nextRetryAt, 1_015_000);
  assert.equal(snap2.retryAfterMs, 10_000);

  // 推进 10_000ms 后修复故障并自动恢复为 READY，清空失败计数与冷却状态
  clockMs = 1_015_000;
  shouldFail = false;
  const instance = await service.ensure();
  assert.deepEqual(instance, { ok: true, attempt: 3 });
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);

  const snapReady = service.snapshot();
  assert.equal(snapReady.consecutiveFailures, 0);
  assert.equal(snapReady.nextRetryAt, null);
  assert.equal(snapReady.retryAfterMs, null);
  assert.equal(snapReady.failedAt, null);

  const hcReady = await service.healthCheck();
  assert.equal(hcReady.ok, true);
  assert.equal(hcReady.consecutiveFailures, 0);
  assert.equal(hcReady.nextRetryAt, null);
  assert.equal(hcReady.retryAfterMs, null);
});

test("D9: exponential backoff caps at maxRetryBackoffMs, stops after maxAutoRetries, and reset() clears cooldown immediately", async () => {
  let clockMs = 10_000;
  let loadCalls = 0;
  let shouldFail = true;

  const service = createLazyService({
    name: "cap-svc",
    retryBackoffMs: 5000,
    maxRetryBackoffMs: 60_000,
    maxAutoRetries: 5,
    now: () => clockMs,
    load: async () => {
      loadCalls += 1;
      if (shouldFail) throw new Error(`boom #${loadCalls}`);
      return { ready: true };
    }
  });

  // 初始失败 + 5 次自动重试：退避应为 5s, 10s, 20s, 40s, 60s(封顶)
  await assert.rejects(() => service.ensure(), /boom #1/);
  const expectedDelays = [5000, 10_000, 20_000, 40_000, 60_000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    const snap = service.snapshot();
    assert.equal(snap.consecutiveFailures, i + 1);
    assert.equal(snap.retryAfterMs, expectedDelays[i]);
    clockMs = snap.nextRetryAt;
    await assert.rejects(() => service.ensure(), new RegExp(`boom #${i + 2}`));
  }
  assert.equal(loadCalls, 6);

  // 达到 maxAutoRetries 上限后，即使推进极大时间也绝不自动重试，必须显式 reset()
  const exhaustedSnap = service.snapshot();
  assert.equal(exhaustedSnap.consecutiveFailures, 6);
  assert.equal(exhaustedSnap.nextRetryAt, null);
  assert.equal(exhaustedSnap.retryAfterMs, null);

  clockMs += 1_000_000;
  await assert.rejects(() => service.ensure(), /max auto-retries \(5\) exhausted/i);
  assert.equal(loadCalls, 6);

  // reset() 立即清空冷却与失败计数，可立刻重新尝试恢复
  shouldFail = false;
  await service.reset();
  assert.equal(service.status, LAZY_SERVICE_STATES.IDLE);
  assert.equal(service.snapshot().consecutiveFailures, 0);
  assert.equal(service.snapshot().nextRetryAt, null);

  const recovered = await service.ensure();
  assert.deepEqual(recovered, { ready: true });
  assert.equal(loadCalls, 7);
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);
});

test("D9: reset() clears active cooldown mid-window and healthCheck() failure enters backoff", async () => {
  let clockMs = 50_000;
  let healthy = true;
  let loadCalls = 0;

  const service = createLazyService({
    name: "health-backoff",
    retryBackoffMs: 5000,
    maxAutoRetries: 2,
    now: () => clockMs,
    load: async () => {
      loadCalls += 1;
      return { id: loadCalls };
    },
    healthCheck: async () => (healthy ? { ok: true } : { ok: false, reason: "socket hung up" })
  });

  const inst1 = await service.ensure();
  assert.deepEqual(inst1, { id: 1 });

  healthy = false;
  const bad = await service.healthCheck();
  assert.equal(bad.ok, false);
  assert.equal(bad.status, LAZY_SERVICE_STATES.DEGRADED);
  assert.equal(bad.consecutiveFailures, 1);
  assert.equal(bad.nextRetryAt, 55_000);
  assert.equal(bad.retryAfterMs, 5000);
  assert.match(bad.reason, /socket hung up/);

  // 仍在冷却期内
  clockMs += 1000;
  await assert.rejects(() => service.ensure(), /4000ms/);
  assert.equal(loadCalls, 1);

  // 显式 reset() 不必等待冷却期即可立刻重试
  healthy = true;
  await service.reset();
  const inst2 = await service.ensure();
  assert.deepEqual(inst2, { id: 2 });
  assert.equal(loadCalls, 2);
});

test("stale healthCheck resolving unhealthy or rejecting after reset() never degrades new instance", async () => {
  let loadCalls = 0;
  let resolveCheck;
  let rejectCheck;
  let checkIdx = 0;
  const disposed = [];
  const service = createLazyService({
    name: "gen-guard-svc",
    load: async () => ({ id: ++loadCalls }),
    dispose: async (inst) => { disposed.push(inst.id); },
    healthCheck: () => {
      checkIdx += 1;
      if (checkIdx === 1) return new Promise((resolve) => { resolveCheck = resolve; });
      return new Promise((_, reject) => { rejectCheck = reject; });
    }
  });

  // 1) Stale unhealthy resolution after reset
  assert.deepEqual(await service.ensure(), { id: 1 });
  const staleResPromise = service.healthCheck();
  await service.reset();
  assert.deepEqual(await service.ensure(), { id: 2 });
  resolveCheck({ ok: false, reason: "old socket closed" });
  const staleRes = await staleResPromise;
  assert.equal(staleRes.ok, false);
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);
  assert.deepEqual(disposed, [1]);

  // 2) Stale rejection after reset
  const staleErrPromise = service.healthCheck();
  await service.reset();
  assert.deepEqual(await service.ensure(), { id: 3 });
  rejectCheck(new Error("old boom"));
  const staleErr = await staleErrPromise;
  assert.equal(staleErr.ok, false);
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);
  assert.deepEqual(disposed, [1, 2]);
});
