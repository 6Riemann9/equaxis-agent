import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  TELEPORT_TARGETS,
  TeleportError,
  acquireSessionTeleportLock,
  buildTeleportCommand,
  getSessionTeleportStatus,
  releaseSessionTeleportLock,
  resolveDefaultTeleportStateDir,
  transferSessionTeleport,
  validateSessionId
} from "../src/session-teleport.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliScript = path.join(repoRoot, "scripts", "equaxis.mjs");

function makeTempStateDir(t, prefix = "equaxis-teleport-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runCliTeleport(args, { stateDir, env = {} } = {}) {
  const res = spawnSync(process.execPath, [cliScript, "teleport", ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...(stateDir ? { EQUAXIS_TELEPORT_DIR: stateDir } : {}),
      ...env
    },
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? "")
  };
}

test("默认目录与 sessionId 安全校验：支持自定义 stateDir，严防路径穿越与参数注入", () => {
  const defaultDir = resolveDefaultTeleportStateDir("/home/demo-user", {});
  assert.equal(defaultDir, path.join(path.resolve("/home/demo-user"), ".equaxis", "teleport"));

  assert.deepEqual([...TELEPORT_TARGETS], ["cli", "companion", "pwa", "desktop"]);
  assert.equal(validateSessionId("sess-123_abc.main"), "sess-123_abc.main");
  assert.equal(
    validateSessionId("550e8400-e29b-41d4-a716-446655440000"),
    "550e8400-e29b-41d4-a716-446655440000"
  );

  const invalidIds = [
    "",
    "   ",
    "../secret",
    "..\\secret",
    "foo/bar",
    "foo\\bar",
    "a..b",
    ".hidden",
    "trailing.",
    "-leading-dash",
    "has space",
    "line\nbreak",
    "null\0byte",
    "CON",
    "nul.txt",
    "COM1",
    "sess$evil",
    "a".repeat(129)
  ];
  for (const bad of invalidIds) {
    assert.throws(() => validateSessionId(bad), (err) => err instanceof TeleportError);
  }
});

test("独占锁获取、并发互斥与跨端移交 seq 单调递增及 TELEPORT_SEQ_CONFLICT 防双写", async (t) => {
  const stateDir = makeTempStateDir(t);
  const sessionId = "sess-alpha-01";

  const initial = await getSessionTeleportStatus({ sessionId, stateDir });
  assert.equal(initial.locked, false);
  assert.equal(initial.holder, null);
  assert.equal(initial.seq, 0);

  // 1. CLI 独占获取锁（seq: 0 -> 1）
  const acq = await acquireSessionTeleportLock({
    sessionId,
    holder: "cli",
    holderId: "cli-term-1",
    cwd: repoRoot,
    stateDir
  });
  assert.equal(acq.ok, true);
  assert.equal(acq.seq, 1);
  assert.equal(acq.lock.locked, true);
  assert.equal(acq.lock.holder, "cli");

  // 2. 其他持有者在活跃锁期间直接 acquire 必须被拒绝
  await assert.rejects(
    () =>
      acquireSessionTeleportLock({
        sessionId,
        holder: "desktop",
        stateDir
      }),
    (err) => err instanceof TeleportError && err.code === "TELEPORT_LOCK_HELD"
  );

  // 3. 同一 holderId 显式 renew 允许续租且 seq 不回退
  const renewed = await acquireSessionTeleportLock({
    sessionId,
    holder: "cli",
    holderId: "cli-term-1",
    renew: true,
    stateDir
  });
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.seq, 1);

  // 4. 跨端连续接力移交：cli -> companion -> pwa -> desktop，seq 严格单调递增
  const t1 = await transferSessionTeleport({
    sessionId,
    to: "companion",
    expectedSeq: 1,
    cwd: repoRoot,
    stateDir
  });
  assert.equal(t1.seq, 2);
  assert.equal(t1.from, "cli");
  assert.equal(t1.lock.holder, "companion");

  const t2 = await transferSessionTeleport({
    sessionId,
    to: "pwa",
    expectedSeq: 2,
    stateDir
  });
  assert.equal(t2.seq, 3);
  assert.equal(t2.from, "companion");
  assert.equal(t2.lock.holder, "pwa");

  // 5. 并发双写竞争：携带相同 expectedSeq=3 并发发起 4 路接力，仅允许 1 路成功，其余全抛 TELEPORT_SEQ_CONFLICT
  const raceResults = await Promise.allSettled([
    transferSessionTeleport({ sessionId, to: "desktop", expectedSeq: 3, stateDir }),
    transferSessionTeleport({ sessionId, to: "cli", expectedSeq: 3, stateDir }),
    transferSessionTeleport({ sessionId, to: "companion", expectedSeq: 3, stateDir }),
    transferSessionTeleport({ sessionId, to: "pwa", expectedSeq: 3, stateDir })
  ]);
  const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
  const rejected = raceResults.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 3);
  assert.equal(fulfilled[0].value.seq, 4);
  for (const fail of rejected) {
    assert.equal(fail.reason.code, "TELEPORT_SEQ_CONFLICT");
    assert.match(fail.reason.message, /TELEPORT_SEQ_CONFLICT/);
  }

  // 6. 释放锁后保留单调 seq=4，再次获取从 seq=5 起步
  const rel = await releaseSessionTeleportLock({
    sessionId,
    expectedSeq: 4,
    force: true,
    stateDir
  });
  assert.equal(rel.released, true);
  assert.equal(rel.seq, 4);
  assert.equal(rel.lock.locked, false);

  const afterRelStatus = await getSessionTeleportStatus({ sessionId, stateDir });
  assert.equal(afterRelStatus.locked, false);
  assert.equal(afterRelStatus.seq, 4);

  const reAcq = await acquireSessionTeleportLock({
    sessionId,
    holder: "desktop",
    expectedSeq: 4,
    stateDir
  });
  assert.equal(reAcq.seq, 5);
});

test("僵死 PID 与过期租约 TTL 自动回收，且损坏锁文件可自愈恢复", async (t) => {
  const stateDir = makeTempStateDir(t);

  // 1. 僵死 PID 锁文件自动回收（直接写入外部遗留 .lock）
  const deadSession = "sess-dead-pid";
  const deadLockFile = path.join(stateDir, `${deadSession}.lock`);
  fs.writeFileSync(
    deadLockFile,
    JSON.stringify({
      version: 1,
      sessionId: deadSession,
      holder: "cli",
      holderId: "dead-cli",
      pid: 999_999_999,
      hostname: os.hostname(),
      seq: 7,
      leaseMs: 60_000,
      acquiredAt: new Date(Date.now() - 10_000).toISOString(),
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }),
    "utf8"
  );

  const deadStatus = await getSessionTeleportStatus({
    sessionId: deadSession,
    stateDir,
    isPidAliveImpl: () => false
  });
  assert.equal(deadStatus.locked, false);
  assert.equal(deadStatus.stale, true);
  assert.equal(deadStatus.staleReason, "dead_pid");
  assert.equal(deadStatus.seq, 7);

  const recoveredDead = await acquireSessionTeleportLock({
    sessionId: deadSession,
    holder: "desktop",
    expectedSeq: 7,
    stateDir,
    isPidAliveImpl: () => false
  });
  assert.equal(recoveredDead.staleRecovered, true);
  assert.equal(recoveredDead.seq, 8);
  assert.equal(recoveredDead.lock.holder, "desktop");

  // 2. 过期租约 TTL 自动回收（可控时钟）
  const ttlSession = "sess-ttl-expire";
  let currentTime = 1_760_000_000_000;
  await acquireSessionTeleportLock({
    sessionId: ttlSession,
    holder: "pwa",
    leaseMs: 5_000,
    now: () => currentTime,
    stateDir
  });
  currentTime += 6_000;
  const expiredStatus = await getSessionTeleportStatus({
    sessionId: ttlSession,
    now: () => currentTime,
    stateDir
  });
  assert.equal(expiredStatus.locked, false);
  assert.equal(expiredStatus.stale, true);
  assert.equal(expiredStatus.staleReason, "expired");

  const recoveredTtl = await transferSessionTeleport({
    sessionId: ttlSession,
    to: "cli",
    now: () => currentTime,
    stateDir
  });
  assert.equal(recoveredTtl.staleRecovered, true);
  assert.equal(recoveredTtl.seq, 2);

  // 3. 损坏锁文件自愈
  const corruptSession = "sess-corrupt";
  fs.writeFileSync(path.join(stateDir, `${corruptSession}.lock`), "{bad json", "utf8");
  const recoveredCorrupt = await acquireSessionTeleportLock({
    sessionId: corruptSession,
    holder: "cli",
    stateDir
  });
  assert.equal(recoveredCorrupt.staleRecovered, true);
  assert.equal(recoveredCorrupt.seq, 1);
});

test("buildTeleportCommand 与锁/状态持久化绝不写入明文凭据", async (t) => {
  const stateDir = makeTempStateDir(t);
  const sessionId = "sess-secret-guard";
  const secretSk = "sk-ant-api03-1234567890abcdef1234567890";
  const secretEq = "eqc1_supersecretcompaniontoken123456";
  const secretBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345678";

  // 含凭据路径直接拒绝
  assert.throws(
    () =>
      buildTeleportCommand({
        sessionId,
        to: "cli",
        cwd: `/tmp/${secretSk}`
      }),
    /明文凭据/
  );

  // 额外凭据属性忽略 + note/holderId 中潜在密钥脱敏
  const res = await transferSessionTeleport({
    sessionId,
    to: "companion",
    cwd: "/tmp/equaxis workspace/demo",
    holderId: `holder-${secretEq}`,
    note: `auth=${secretBearer} key=${secretSk}`,
    apiKey: secretSk,
    token: secretEq,
    secret: "top-secret-password",
    stateDir
  });

  assert.equal(
    res.command,
    'equaxis teleport sess-secret-guard --to companion --expected-seq 1 --cwd "/tmp/equaxis workspace/demo"'
  );

  const lockText = fs.readFileSync(path.join(stateDir, `${sessionId}.lock`), "utf8");
  const stateText = fs.readFileSync(path.join(stateDir, `${sessionId}.state.json`), "utf8");
  for (const text of [res.command, lockText, stateText]) {
    assert.equal(text.includes(secretSk), false);
    assert.equal(text.includes(secretEq), false);
    assert.equal(text.includes("sig12345678"), false);
    assert.equal(text.includes("top-secret-password"), false);
  }
});

test("真实 CLI scripts/equaxis.mjs teleport 完整支持 --to/--status/--release/--expected-seq/--cwd/--json", (t) => {
  const stateDir = makeTempStateDir(t);
  const sid = "cli-real-sess-01";

  const step1 = runCliTeleport(
    [sid, "--to", "pwa", "--cwd", repoRoot, "--json"],
    { stateDir }
  );
  assert.equal(step1.status, 0, step1.stderr);
  const j1 = JSON.parse(step1.stdout);
  assert.equal(j1.ok, true);
  assert.equal(j1.action, "transfer");
  assert.equal(j1.seq, 1);
  assert.equal(j1.lock.holder, "pwa");

  const st1 = runCliTeleport([sid, "--status", "--json"], { stateDir });
  assert.equal(st1.status, 0, st1.stderr);
  const sj1 = JSON.parse(st1.stdout);
  assert.equal(sj1.locked, true);
  assert.equal(sj1.holder, "pwa");
  assert.equal(sj1.seq, 1);

  const step2 = runCliTeleport(
    [sid, "--to", "desktop", "--expected-seq", "1", "--json"],
    { stateDir }
  );
  assert.equal(step2.status, 0, step2.stderr);
  const j2 = JSON.parse(step2.stdout);
  assert.equal(j2.seq, 2);
  assert.equal(j2.lock.holder, "desktop");

  // 过期 expected-seq 必须拦截并返回非零退出码 + TELEPORT_SEQ_CONFLICT
  const conflict = runCliTeleport(
    [sid, "--to", "cli", "--expected-seq", "1", "--json"],
    { stateDir }
  );
  assert.notEqual(conflict.status, 0);
  const cj = JSON.parse(conflict.stdout);
  assert.equal(cj.ok, false);
  assert.equal(cj.code, "TELEPORT_SEQ_CONFLICT");
  assert.equal(cj.expectedSeq, 1);
  assert.equal(cj.actualSeq, 2);

  // 释放锁
  const rel = runCliTeleport(
    [sid, "--release", "--expected-seq", "2", "--json"],
    { stateDir }
  );
  assert.equal(rel.status, 0, rel.stderr);
  const rj = JSON.parse(rel.stdout);
  assert.equal(rj.ok, true);
  assert.equal(rj.released, true);
  assert.equal(rj.seq, 2);

  // 非法参数与路径穿越拦截
  const badTarget = runCliTeleport([sid, "--to", "invalid-target"], { stateDir });
  assert.notEqual(badTarget.status, 0);
  const badSession = runCliTeleport(["../escape", "--status"], { stateDir });
  assert.notEqual(badSession.status, 0);
});
