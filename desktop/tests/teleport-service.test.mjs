import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import {
  getSessionTeleportStatus as cliGetStatus,
  transferSessionTeleport as cliTransfer
} from "../../src/session-teleport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-teleport-service-test-${process.pid}-`)
);
process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

async function compileModules() {
  const teleportServiceOut = path.join(tmpBuildDir, "teleport-service.mjs");
  const runtimeOut = path.join(tmpBuildDir, "desktop-runtime.mjs");

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "teleport-service.ts")],
      outfile: teleportServiceOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "desktop-runtime.ts")],
      outfile: runtimeOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    })
  ]);

  const [teleportMod, runtimeMod] = await Promise.all([
    import(pathToFileURL(teleportServiceOut).href),
    import(pathToFileURL(runtimeOut).href)
  ]);
  return { teleportMod, runtimeMod };
}

const { teleportMod, runtimeMod } = await compileModules();
const { TeleportService, TeleportServiceError, resolveTeleportCliPrefix } = teleportMod;
const { DesktopRuntime } = runtimeMod;

function makeTempDir(t, prefix = "equaxis-desktop-teleport-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("TeleportService 跨端移交 seq 递增、expectedSeq 冲突拦截与僵死锁回收", async (t) => {
  const stateDir = makeTempDir(t);
  let nowMs = 1_760_000_000_000;
  let deadPids = new Set([777_777]);

  const service = new TeleportService({
    stateDir,
    leaseMs: 10_000,
    now: () => nowMs,
    isPidAliveImpl: (pid) => !deadPids.has(pid)
  });

  const sid = "desktop-sess-01";
  const s0 = await service.getStatus(sid);
  assert.equal(s0.locked, false);
  assert.equal(s0.seq, 0);

  // 1. Desktop -> CLI -> Companion -> PWA 接力移交
  const r1 = await service.teleportSession({
    sessionId: sid,
    target: "cli",
    cwd: repoRoot,
    expectedSeq: 0
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.seq, 1);
  assert.equal(r1.lock.holder, "cli");
  assert.match(
    r1.command,
    /^(?:equaxis|node\s+(?:"[^"]*scripts[\\/]equaxis\.mjs"|[^\s]*scripts[\\/]equaxis\.mjs)) teleport desktop-sess-01 --to cli --expected-seq 1/
  );

  const r2 = await service.teleportSession({
    sessionId: sid,
    target: "companion",
    expectedSeq: 1
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.seq, 2);
  assert.equal(r2.from, "cli");
  assert.equal(r2.lock.holder, "companion");

  // 2. expectedSeq 过期冲突拦截（teleportSession 返回 TELEPORT_SEQ_CONFLICT，transferLock 抛出）
  const conflict = await service.teleportSession({
    sessionId: sid,
    target: "pwa",
    expectedSeq: 1
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "TELEPORT_SEQ_CONFLICT");
  assert.equal(conflict.expectedSeq, 1);
  assert.equal(conflict.actualSeq, 2);
  assert.equal(conflict.lock.holder, "companion");

  await assert.rejects(
    () => service.transferLock({ sessionId: sid, target: "pwa", expectedSeq: 1 }),
    (err) => err instanceof TeleportServiceError && err.code === "TELEPORT_SEQ_CONFLICT"
  );

  // 3. 僵死 PID 锁回收
  const deadSid = "desktop-dead-pid-sess";
  fs.writeFileSync(
    path.join(stateDir, `${deadSid}.lock`),
    JSON.stringify({
      version: 1,
      sessionId: deadSid,
      holder: "cli",
      holderId: "cli-dead",
      pid: 777_777,
      hostname: os.hostname(),
      seq: 3,
      leaseMs: 60_000,
      acquiredAt: new Date(nowMs - 5_000).toISOString(),
      updatedAt: new Date(nowMs - 5_000).toISOString(),
      expiresAt: new Date(nowMs + 60_000).toISOString()
    }),
    "utf8"
  );
  const deadStatus = await service.getStatus(deadSid);
  assert.equal(deadStatus.locked, false);
  assert.equal(deadStatus.stale, true);
  assert.equal(deadStatus.staleReason, "dead_pid");

  const recoveredDead = await service.teleportSession({
    sessionId: deadSid,
    target: "desktop",
    expectedSeq: 3
  });
  assert.equal(recoveredDead.ok, true);
  assert.equal(recoveredDead.staleRecovered, true);
  assert.equal(recoveredDead.seq, 4);

  // 4. 租约 TTL 过期自动回收
  nowMs += 20_000;
  const expiredStatus = await service.getStatus(deadSid);
  assert.equal(expiredStatus.locked, false);
  assert.equal(expiredStatus.stale, true);
  assert.equal(expiredStatus.staleReason, "expired");

  const recoveredTtl = await service.teleportSession({
    sessionId: deadSid,
    target: "pwa"
  });
  assert.equal(recoveredTtl.ok, true);
  assert.equal(recoveredTtl.staleRecovered, true);
  assert.equal(recoveredTtl.seq, 5);

  // 5. 路径穿越与明文凭据拦截
  await assert.rejects(
    () => service.teleportSession({ sessionId: "../bad", target: "cli" }),
    /非法的 sessionId/
  );
  await assert.rejects(
    () =>
      service.teleportSession({
        sessionId: deadSid,
        target: "cli",
        cwd: "/tmp/sk-ant-api03-secretvalue1234567890"
      }),
    /明文凭据/
  );
});

test("CLI 与 Desktop 共享 ~/.equaxis/teleport 锁格式与 seq 互操作防双写", async (t) => {
  const stateDir = makeTempDir(t);
  const desktopService = new TeleportService({ stateDir });
  const sid = "interop-sess-01";

  // Desktop 移交至 PWA (seq=1)
  const d1 = await desktopService.teleportSession({
    sessionId: sid,
    target: "pwa",
    cwd: repoRoot
  });
  assert.equal(d1.ok, true);
  assert.equal(d1.seq, 1);

  // CLI 侧读取 Desktop 写入的锁状态完全兼容
  const cliView = await cliGetStatus({ sessionId: sid, stateDir });
  assert.equal(cliView.locked, true);
  assert.equal(cliView.holder, "pwa");
  assert.equal(cliView.seq, 1);

  // CLI 侧接管到 cli (seq: 1 -> 2)
  const c2 = await cliTransfer({ sessionId: sid, to: "cli", expectedSeq: 1, stateDir });
  assert.equal(c2.seq, 2);

  // Desktop 仍持旧 seq=1 尝试写入必须被 TELEPORT_SEQ_CONFLICT 拦截
  const staleDesktopAttempt = await desktopService.teleportSession({
    sessionId: sid,
    target: "companion",
    expectedSeq: 1
  });
  assert.equal(staleDesktopAttempt.ok, false);
  assert.equal(staleDesktopAttempt.code, "TELEPORT_SEQ_CONFLICT");
  assert.equal(staleDesktopAttempt.actualSeq, 2);
  assert.equal(staleDesktopAttempt.lock.holder, "cli");
});

test("DesktopRuntime.invokeRpc 集成 sessionTeleport / Status / Release 与 agentSend 锁守卫", async (t) => {
  const tempRoot = makeTempDir(t, "equaxis-rt-teleport-");
  const teleportDir = path.join(tempRoot, "teleport");
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempRoot, "ui-state.json"),
    schedulesFile: path.join(tempRoot, "schedules.json"),
    connectorPoliciesFile: path.join(tempRoot, "connector-policies.json"),
    settingsFile: path.join(tempRoot, "settings.json"),
    mcpServersFile: path.join(tempRoot, "mcp-servers.json"),
    userSkillsDir: path.join(tempRoot, "skills"),
    projectsFile: path.join(tempRoot, "projects.json"),
    scratchSessionsDir: path.join(tempRoot, "scratch-sessions"),
    teleportStateDir: teleportDir,
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
  });

  const sid = "rpc-sess-01";
  const st0 = await runtime.invokeRpc("sessionTeleportStatus", { sessionId: sid });
  assert.equal(st0.locked, false);
  assert.equal(st0.seq, 0);

  // 1. 通过 invokeRpc 接力到 CLI
  const tpCli = await runtime.invokeRpc("sessionTeleport", {
    sessionId: sid,
    target: "cli",
    cwd: repoRoot,
    expectedSeq: 0
  });
  assert.equal(tpCli.ok, true);
  assert.equal(tpCli.seq, 1);
  assert.equal(tpCli.lock.holder, "cli");

  // 2. 锁被 cli 持有时，Desktop agentSend 必须被 TELEPORT_LOCK_HELD 阻止双写
  await assert.rejects(
    () =>
      runtime.invokeRpc("agentSend", {
        sessionId: sid,
        cwd: repoRoot,
        message: "should be blocked while locked by cli",
        permissionMode: "default"
      }),
    /TELEPORT_LOCK_HELD/
  );

  // 3. 未授权工作区 cwd 必须拒绝
  await assert.rejects(
    () =>
      runtime.invokeRpc("sessionTeleport", {
        sessionId: sid,
        target: "pwa",
        cwd: path.resolve(tempRoot, "unauthorized-dir")
      }),
    /Unauthorized workspace cwd/
  );

  // 4. 过期 seq 冲突拦截
  const conflictRes = await runtime.invokeRpc("sessionTeleport", {
    sessionId: sid,
    target: "pwa",
    expectedSeq: 0
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.code, "TELEPORT_SEQ_CONFLICT");

  // 5. 释放锁（错误 seq 拦截 + 正确 seq 成功）
  const badRelease = await runtime.invokeRpc("sessionTeleportRelease", {
    sessionId: sid,
    expectedSeq: 0,
    force: true
  });
  assert.equal(badRelease.ok, false);
  assert.equal(badRelease.code, "TELEPORT_SEQ_CONFLICT");

  const okRelease = await runtime.invokeRpc("sessionTeleportRelease", {
    sessionId: sid,
    expectedSeq: 1,
    force: true
  });
  assert.equal(okRelease.ok, true);
  assert.equal(okRelease.released, true);
  assert.equal(okRelease.lock.locked, false);
  assert.equal(okRelease.seq, 1);
});

test("resolveTeleportCliPrefix 与 TeleportService 智能前缀探测及源码回退", async (t) => {
  // 1. 虚拟 PATH 中存在 equaxis.cmd (Windows) 或 equaxis (POSIX) 时返回 "equaxis"
  const winPrefixWithGlobal = resolveTeleportCliPrefix({
    platform: "win32",
    envPath: '"C:\\npm-bin";C:\\Windows\\System32',
    repoRoot: "D:\\repo\\equaxis-agent",
    existsSyncImpl: (target) => target === "C:\\npm-bin\\equaxis.cmd"
  });
  assert.equal(winPrefixWithGlobal, "equaxis");

  const posixPrefixWithGlobal = resolveTeleportCliPrefix({
    platform: "linux",
    envPath: "/usr/local/bin:/usr/bin",
    repoRoot: "/opt/equaxis-agent",
    existsSyncImpl: (target) => target === "/usr/local/bin/equaxis"
  });
  assert.equal(posixPrefixWithGlobal, "equaxis");

  // 2. 无全局 equaxis 但存在 scripts/equaxis.mjs 时回退为 node <scriptPath>
  const winFallback = resolveTeleportCliPrefix({
    platform: "win32",
    envPath: "",
    repoRoot: "D:\\repo\\equaxis-agent",
    existsSyncImpl: (target) => target === "D:\\repo\\equaxis-agent\\scripts\\equaxis.mjs"
  });
  assert.equal(winFallback, "node D:\\repo\\equaxis-agent\\scripts\\equaxis.mjs");

  // 3. 含空格的路径自动包裹双引号（Windows & POSIX）
  const winQuotedFallback = resolveTeleportCliPrefix({
    platform: "win32",
    envPath: "",
    repoRoot: "C:\\Users\\Demo User\\equaxis-agent",
    existsSyncImpl: (target) =>
      target === "C:\\Users\\Demo User\\equaxis-agent\\scripts\\equaxis.mjs"
  });
  assert.equal(
    winQuotedFallback,
    'node "C:\\Users\\Demo User\\equaxis-agent\\scripts\\equaxis.mjs"'
  );

  const posixQuotedFallback = resolveTeleportCliPrefix({
    platform: "linux",
    envPath: "",
    repoRoot: "/tmp/equaxis workspace",
    existsSyncImpl: (target) => target === "/tmp/equaxis workspace/scripts/equaxis.mjs"
  });
  assert.equal(posixQuotedFallback, 'node "/tmp/equaxis workspace/scripts/equaxis.mjs"');

  // 4. 既无全局 equaxis 又找不到 scripts/equaxis.mjs 时兜底返回 "equaxis"
  const missingBoth = resolveTeleportCliPrefix({
    platform: "linux",
    envPath: "",
    repoRoot: "/tmp/nonexistent-equaxis",
    existsSyncImpl: () => false
  });
  assert.equal(missingBoth, "equaxis");

  // 5. TeleportService 成功分支与冲突分支均保持前缀一致性
  const stateDirGlobal = makeTempDir(t, "equaxis-tp-global-");
  const serviceWithGlobal = new TeleportService({
    stateDir: stateDirGlobal,
    platform: "linux",
    envPath: "/usr/local/bin",
    repoRoot: "/opt/equaxis-agent",
    existsSyncImpl: (target) => target === "/usr/local/bin/equaxis"
  });

  const gOk = await serviceWithGlobal.teleportSession({
    sessionId: "prefix-global-01",
    target: "cli",
    expectedSeq: 0
  });
  assert.equal(gOk.ok, true);
  assert.match(gOk.command, /^equaxis teleport prefix-global-01 --to cli --expected-seq 1$/);
  assert.match(gOk.commands.cli, /^equaxis teleport /);
  assert.match(gOk.commands.pwa, /^equaxis teleport /);

  const gConflict = await serviceWithGlobal.teleportSession({
    sessionId: "prefix-global-01",
    target: "pwa",
    expectedSeq: 0
  });
  assert.equal(gConflict.ok, false);
  assert.equal(gConflict.code, "TELEPORT_SEQ_CONFLICT");
  assert.match(gConflict.command, /^equaxis teleport prefix-global-01 --to pwa --expected-seq 1$/);
  assert.match(gConflict.commands.cli, /^equaxis teleport /);

  const stateDirFallback = makeTempDir(t, "equaxis-tp-fallback-");
  const spaceRepoRoot = "/tmp/equaxis workspace";
  const expectedScript = "/tmp/equaxis workspace/scripts/equaxis.mjs";
  const serviceFallback = new TeleportService({
    stateDir: stateDirFallback,
    platform: "linux",
    envPath: "",
    repoRoot: spaceRepoRoot,
    existsSyncImpl: (target) => target === expectedScript
  });

  const fOk = await serviceFallback.teleportSession({
    sessionId: "prefix-fallback-01",
    target: "cli",
    expectedSeq: 0
  });
  assert.equal(fOk.ok, true);
  assert.equal(
    fOk.command,
    `node "${expectedScript}" teleport prefix-fallback-01 --to cli --expected-seq 1`
  );
  assert.match(fOk.commands.cli, new RegExp(`^node "${expectedScript}" teleport `));
  assert.match(fOk.commands.pwa, new RegExp(`^node "${expectedScript}" teleport `));

  const fConflict = await serviceFallback.teleportSession({
    sessionId: "prefix-fallback-01",
    target: "pwa",
    expectedSeq: 0
  });
  assert.equal(fConflict.ok, false);
  assert.equal(fConflict.code, "TELEPORT_SEQ_CONFLICT");
  assert.equal(
    fConflict.command,
    `node "${expectedScript}" teleport prefix-fallback-01 --to pwa --expected-seq 1`
  );
  assert.match(fConflict.commands.cli, new RegExp(`^node "${expectedScript}" teleport `));
  assert.match(fConflict.commands.pwa, new RegExp(`^node "${expectedScript}" teleport `));
});
