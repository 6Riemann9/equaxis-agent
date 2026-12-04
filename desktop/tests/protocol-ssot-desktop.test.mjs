import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  HOOK_LIFECYCLE_EVENTS,
  loadHooksConfig,
  saveHooksConfig,
  validateHooksConfig
} from "../../src/hooks-engine.mjs";
import {
  acquireSessionTeleportLock as cliAcquire,
  getSessionTeleportStatus as cliGetStatus,
  releaseSessionTeleportLock as cliRelease,
  transferSessionTeleport as cliTransfer
} from "../../src/session-teleport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-protocol-ssot-desktop-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时编译产物失败时静默忽略
  }
});

let modulesPromise = null;

async function loadDesktopModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const teleportOut = path.join(tmpBuildDir, "teleport-service.mjs");
      const settingsOut = path.join(tmpBuildDir, "desktop-settings.mjs");

      await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "teleport-service.ts")],
          outfile: teleportOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "desktop-settings.ts")],
          outfile: settingsOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [teleportMod, settingsMod] = await Promise.all([
        import(pathToFileURL(teleportOut).href),
        import(pathToFileURL(settingsOut).href)
      ]);
      return { teleportMod, settingsMod };
    })();
  }
  return await modulesPromise;
}

function makeTempDir(t, prefix = "equaxis-desktop-ssot-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

test("Desktop TeleportService 命中 #protocol/teleport 并与 CLI 共享 stateDir 互操作", async (t) => {
  const { teleportMod } = await loadDesktopModules();
  const {
    TeleportService,
    TeleportServiceError,
    buildTeleportCommand,
    getTeleportProtocolDiagnostics,
    getTeleportProtocolSource,
    isTeleportProtocolLoaded,
    preloadTeleportProtocol,
    scrubTeleportText,
    validateTeleportSessionId
  } = teleportMod;

  const preloaded = await preloadTeleportProtocol();
  assert.equal(preloaded, true);
  assert.equal(isTeleportProtocolLoaded(), true);
  assert.equal(getTeleportProtocolSource(), "#protocol/teleport");
  assert.equal(
    getTeleportProtocolDiagnostics().modulePath,
    path.join(repoRoot, "packages", "protocol", "teleport.mjs")
  );

  // 校验同步辅助函数同样命中协议实现且正确映射异常类型为 TeleportServiceError
  assert.equal(validateTeleportSessionId("desktop-cli-01"), "desktop-cli-01");
  assert.throws(
    () => validateTeleportSessionId("../escape"),
    (err) => err instanceof TeleportServiceError && err.code === "TELEPORT_INVALID_INPUT"
  );
  assert.equal(
    scrubTeleportText("token=sk-ant-api03-1234567890abcdef"),
    "token=[REDACTED]"
  );
  assert.match(
    buildTeleportCommand({ sessionId: "desktop-cli-01", to: "cli", expectedSeq: 2 }),
    /equaxis teleport desktop-cli-01 --to cli --expected-seq 2/
  );

  const stateDir = makeTempDir(t, "equaxis-ssot-tp-interop-");
  const service = new TeleportService({ stateDir });
  const sid = "ssot-desktop-cli-01";

  // 1. Desktop 独占获取锁（默认 holder=desktop, seq: 0 -> 1）
  const acq = await service.acquireLock({ sessionId: sid, cwd: repoRoot });
  assert.equal(acq.ok, true);
  assert.equal(acq.seq, 1);
  assert.equal(acq.lock.holder, "desktop");

  // 2. CLI 读取到相同状态，并以 expectedSeq=1 接管到 cli (seq: 1 -> 2)
  const cliView1 = await cliGetStatus({ sessionId: sid, stateDir });
  assert.equal(cliView1.locked, true);
  assert.equal(cliView1.holder, "desktop");
  assert.equal(cliView1.seq, 1);

  const cliHandoff = await cliTransfer({
    sessionId: sid,
    to: "cli",
    expectedSeq: 1,
    stateDir
  });
  assert.equal(cliHandoff.seq, 2);
  assert.equal(cliHandoff.lock.holder, "cli");

  // 3. Desktop 使用过期 expectedSeq=1 尝试 transferLock，必须映射为 TeleportServiceError 并保留结构字段
  await assert.rejects(
    () => service.transferLock({ sessionId: sid, target: "pwa", expectedSeq: 1 }),
    (err) =>
      err instanceof TeleportServiceError &&
      err.code === "TELEPORT_SEQ_CONFLICT" &&
      err.expectedSeq === 1 &&
      err.actualSeq === 2 &&
      err.lock?.holder === "cli"
  );

  // Desktop teleportSession 捕获冲突并返回结构化状态
  const conflictRpc = await service.teleportSession({
    sessionId: sid,
    target: "pwa",
    expectedSeq: 1
  });
  assert.equal(conflictRpc.ok, false);
  assert.equal(conflictRpc.code, "TELEPORT_SEQ_CONFLICT");
  assert.equal(conflictRpc.actualSeq, 2);
  assert.equal(conflictRpc.lock.holder, "cli");

  // 4. Desktop 使用正确 expectedSeq=2 接力到 pwa (seq: 2 -> 3)，随后由 CLI 释放
  const desktopHandoff = await service.transferLock({
    sessionId: sid,
    target: "pwa",
    expectedSeq: 2
  });
  assert.equal(desktopHandoff.ok, true);
  assert.equal(desktopHandoff.seq, 3);
  assert.equal(desktopHandoff.lock.holder, "pwa");

  const cliRel = await cliRelease({
    sessionId: sid,
    expectedSeq: 3,
    force: true,
    stateDir
  });
  assert.equal(cliRel.released, true);
  assert.equal(cliRel.seq, 3);

  const finalStatus = await service.getStatus(sid);
  assert.equal(finalStatus.locked, false);
  assert.equal(finalStatus.seq, 3);
  assert.equal(finalStatus.lastTarget, "pwa");

  // 5. CLI 加锁后，Desktop 直接 acquireLock 触发 TELEPORT_LOCK_HELD 映射
  await cliAcquire({ sessionId: sid, holder: "cli", expectedSeq: 3, stateDir });
  await assert.rejects(
    () => service.acquireLock({ sessionId: sid, holder: "desktop", expectedSeq: 4 }),
    (err) =>
      err instanceof TeleportServiceError &&
      err.code === "TELEPORT_LOCK_HELD" &&
      err.actualSeq === 4 &&
      err.lock?.holder === "cli"
  );
});

test("Desktop validateHooksConfigDocument 命中 packages/protocol/hooks-schema.mjs 且与 CLI 同源一致", async (t) => {
  const { settingsMod } = await loadDesktopModules();
  const {
    getHooksSchemaProtocolDiagnostics,
    getHooksSchemaProtocolSource,
    isHooksSchemaProtocolLoaded,
    preloadHooksSchemaProtocol,
    readDesktopHooksConfig,
    saveDesktopHooksConfig,
    validateHooksConfigDocument
  } = settingsMod;

  // 1. 同步校验函数无需预先 await 即应通过 createRequire 命中 packages/protocol/hooks-schema.mjs
  const validPayload = {
    version: 1,
    hooks: [
      {
        id: "pre-bash-ssot",
        name: "Pre Bash SSOT",
        event: "PreToolUse",
        matcher: "bash",
        command: "node",
        args: ["scripts/guard.mjs"],
        timeoutMs: 999_999,
        onFailure: "block",
        enabled: true
      },
      {
        id: "session-end-ssot",
        event: "SessionShutdown",
        command: "node",
        timeoutMs: 10
      }
    ]
  };

  const desktopValid = validateHooksConfigDocument(validPayload);
  assert.equal(isHooksSchemaProtocolLoaded(), true);
  assert.equal(getHooksSchemaProtocolSource(), "packages/protocol/hooks-schema.mjs");
  assert.equal(
    getHooksSchemaProtocolDiagnostics().modulePath,
    path.join(repoRoot, "packages", "protocol", "hooks-schema.mjs")
  );
  assert.equal(await preloadHooksSchemaProtocol(), true);

  // 2. 与 CLI validateHooksConfig(..., { locale: "en" }) 逐条对照一致性
  const cliValid = validateHooksConfig(validPayload, { locale: "en" });
  assert.equal(desktopValid.ok, cliValid.ok);
  assert.deepEqual(desktopValid.errors, cliValid.errors);
  assert.deepEqual(desktopValid.hooks, cliValid.config.hooks);

  const invalidCases = [
    null,
    { version: 2, hooks: [] },
    { version: 1, unknownRoot: true, hooks: [] },
    {
      version: 1,
      hooks: [
        {
          id: "bad..id",
          event: "UnknownEvent",
          matcher: "*evil",
          command: "node",
          shell: true
        }
      ]
    },
    {
      version: 1,
      hooks: [
        { id: "dup", event: "SessionStart", command: "node" },
        { id: "dup", event: "PostToolUse", command: "node" }
      ]
    }
  ];

  for (const invalid of invalidCases) {
    const dRes = validateHooksConfigDocument(invalid, { defaultScope: "project" });
    const cRes = validateHooksConfig(invalid, { defaultScope: "project", locale: "en" });
    assert.equal(dRes.ok, cRes.ok);
    assert.equal(dRes.ok, false);
    assert.deepEqual(dRes.errors, cRes.errors);
    assert.deepEqual(dRes.hooks, []);
  }

  assert.equal(HOOK_LIFECYCLE_EVENTS.length, 5);

  // 3. Desktop 保存配置 -> CLI 读取；CLI 保存配置 -> Desktop 读取，完全互操作
  const tempRoot = makeTempDir(t, "equaxis-ssot-hooks-rw-");
  const workspace = path.join(tempRoot, "workspace");
  const globalHooksFile = path.join(tempRoot, "global-hooks.json");
  fs.mkdirSync(workspace, { recursive: true });

  const savedByDesktop = saveDesktopHooksConfig(
    workspace,
    [
      {
        id: "desktop-rule",
        name: "Desktop Rule",
        event: "UserPromptSubmit",
        enabled: true,
        matcher: "*",
        command: "node",
        args: ["-e", "process.exit(0)"],
        timeoutMs: 2000,
        onFailure: "warn"
      }
    ],
    { scope: "global", globalHooksFile }
  );
  assert.equal(savedByDesktop.hooks.length, 1);

  const cliLoaded = loadHooksConfig(workspace, { globalConfigPath: globalHooksFile });
  assert.equal(cliLoaded.globalHooks.length, 1);
  assert.equal(cliLoaded.globalHooks[0].id, "desktop-rule");

  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "cli-project-rule",
          event: "PostToolUse",
          matcher: "write*",
          command: "node",
          args: ["-e", "process.exit(0)"],
          timeoutMs: 1200,
          onFailure: "ignore"
        }
      ]
    },
    { scope: "project" }
  );

  const desktopRead = readDesktopHooksConfig(workspace, { globalHooksFile });
  assert.equal(desktopRead.hooks.length, 1);
  assert.equal(desktopRead.projectHooks.length, 1);
  assert.equal(desktopRead.projectHooks[0].id, "cli-project-rule");
  assert.equal(desktopRead.projectHooks[0].scope, "project");
});

test("脱离根仓（EQUAXIS_REPO_ROOT 指向不存在目录）时安全兜底可用且不报错", async (t) => {
  const { teleportMod, settingsMod } = await loadDesktopModules();
  const {
    TeleportService,
    TeleportServiceError,
    getTeleportProtocolSource,
    isTeleportProtocolLoaded,
    preloadTeleportProtocol
  } = teleportMod;
  const {
    getHooksSchemaProtocolSource,
    isHooksSchemaProtocolLoaded,
    preloadHooksSchemaProtocol,
    validateHooksConfigDocument
  } = settingsMod;

  const originalRepoRoot = process.env.EQUAXIS_REPO_ROOT;
  const missingDir = path.join(os.tmpdir(), `equaxis-nonexistent-root-${Date.now()}`);
  t.after(() => {
    if (originalRepoRoot === undefined) {
      delete process.env.EQUAXIS_REPO_ROOT;
    } else {
      process.env.EQUAXIS_REPO_ROOT = originalRepoRoot;
    }
  });

  process.env.EQUAXIS_REPO_ROOT = missingDir;

  // 1. Hooks Schema 脱离根仓降级为安全兜底，且核心校验逻辑仍准确有效
  assert.equal(isHooksSchemaProtocolLoaded(), false);
  assert.equal(getHooksSchemaProtocolSource(), "fallback");
  assert.equal(await preloadHooksSchemaProtocol(), false);

  const fallbackValid = validateHooksConfigDocument({
    version: 1,
    hooks: [
      {
        id: "offline-hook",
        event: "PreToolUse",
        matcher: "bash",
        command: "node",
        timeoutMs: 10,
        onFailure: "block"
      }
    ]
  });
  assert.equal(fallbackValid.ok, true);
  assert.equal(fallbackValid.hooks[0].timeoutMs, 500);
  assert.equal(isHooksSchemaProtocolLoaded(), false);
  assert.equal(getHooksSchemaProtocolSource(), "fallback");

  const fallbackBad = validateHooksConfigDocument({
    version: 1,
    hooks: [
      {
        id: "bad..id",
        event: "UnknownEvent",
        matcher: "*evil",
        command: "node",
        shell: true
      }
    ]
  });
  assert.equal(fallbackBad.ok, false);
  assert.ok(fallbackBad.errors.some((e) => e.includes('unsupported field "shell"')));
  assert.ok(fallbackBad.errors.some((e) => e.includes("matcher is invalid")));

  // 2. TeleportService 脱离根仓降级为离线兜底，完整支持加锁/接力/seq 冲突检测/释放
  assert.equal(isTeleportProtocolLoaded(), false);
  assert.equal(getTeleportProtocolSource(), "fallback");
  assert.equal(await preloadTeleportProtocol(), false);

  const stateDir = makeTempDir(t, "equaxis-ssot-fallback-tp-");
  const offlineService = new TeleportService({ stateDir });
  const sid = "offline-fallback-sess";

  const acq = await offlineService.acquireLock({ sessionId: sid, cwd: stateDir });
  assert.equal(acq.ok, true);
  assert.equal(acq.seq, 1);
  assert.equal(acq.lock.holder, "desktop");
  assert.equal(isTeleportProtocolLoaded(), false);
  assert.equal(getTeleportProtocolSource(), "fallback");

  const handoff = await offlineService.transferLock({
    sessionId: sid,
    target: "cli",
    expectedSeq: 1
  });
  assert.equal(handoff.seq, 2);
  assert.equal(handoff.lock.holder, "cli");

  await assert.rejects(
    () => offlineService.transferLock({ sessionId: sid, target: "pwa", expectedSeq: 1 }),
    (err) =>
      err instanceof TeleportServiceError &&
      err.code === "TELEPORT_SEQ_CONFLICT" &&
      err.expectedSeq === 1 &&
      err.actualSeq === 2
  );

  const rel = await offlineService.releaseLock({ sessionId: sid, expectedSeq: 2, force: true });
  assert.equal(rel.released, true);
  assert.equal(rel.seq, 2);

  // 3. 恢复根仓后可重新命中单一事实源
  if (originalRepoRoot === undefined) {
    delete process.env.EQUAXIS_REPO_ROOT;
  } else {
    process.env.EQUAXIS_REPO_ROOT = originalRepoRoot;
  }
  assert.equal(await preloadHooksSchemaProtocol(), true);
  assert.equal(getHooksSchemaProtocolSource(), "packages/protocol/hooks-schema.mjs");
  assert.equal(await preloadTeleportProtocol(), true);
  assert.equal(getTeleportProtocolSource(), "#protocol/teleport");
});
