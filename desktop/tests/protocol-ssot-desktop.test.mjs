import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias, withProtocolEsbuildOptions } from "../scripts/protocol-alias.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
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

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-proto-ssot-home-");
});
after(async () => {
  await suiteHome?.restore();
});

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
let builtPaths = null;

async function loadDesktopModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const teleportOut = path.join(tmpBuildDir, "teleport-service.mjs");
      const settingsOut = path.join(tmpBuildDir, "desktop-settings.mjs");
      builtPaths = { teleportOut, settingsOut };
      const protocolAlias = getProtocolEsbuildAlias(repoRoot);

      await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "teleport-service.ts")],
          outfile: teleportOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: protocolAlias,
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
          alias: protocolAlias,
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
  const tpDiag = getTeleportProtocolDiagnostics();
  assert.equal(tpDiag.loaded, true);
  assert.equal(tpDiag.source, "#protocol/teleport");
  assert.equal(
    tpDiag.modulePath,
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
  const hooksDiag = getHooksSchemaProtocolDiagnostics();
  assert.equal(hooksDiag.loaded, true);
  assert.equal(hooksDiag.source, "packages/protocol/hooks-schema.mjs");
  assert.equal(
    hooksDiag.modulePath,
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

test("脱离根仓（EQUAXIS_REPO_ROOT 指向不存在目录）仍直接执行构建期内联的 #protocol/* 单一事实源，无 fallback 状态", async (t) => {
  const { teleportMod, settingsMod } = await loadDesktopModules();
  const {
    TeleportService,
    TeleportServiceError,
    getTeleportProtocolDiagnostics,
    getTeleportProtocolSource,
    isTeleportProtocolLoaded,
    preloadTeleportProtocol
  } = teleportMod;
  const {
    getHooksSchemaProtocolDiagnostics,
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

  // 1. 脱离源码仓时，Hooks Schema 仍直接执行构建期内联打包的 packages/protocol/hooks-schema.mjs 单一事实源
  assert.equal(isHooksSchemaProtocolLoaded(), true);
  assert.equal(getHooksSchemaProtocolSource(), "packages/protocol/hooks-schema.mjs");
  assert.notEqual(getHooksSchemaProtocolSource(), "fallback");
  assert.equal(await preloadHooksSchemaProtocol(), true);
  const missingHooksDiag = getHooksSchemaProtocolDiagnostics();
  assert.equal(missingHooksDiag.loaded, true);
  assert.equal(missingHooksDiag.source, "packages/protocol/hooks-schema.mjs");
  assert.equal(missingHooksDiag.repoRoot, null);
  assert.equal(missingHooksDiag.modulePath, null);

  const validPayload = {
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
  };
  const packagedValid = validateHooksConfigDocument(validPayload);
  const cliValid = validateHooksConfig(validPayload, { locale: "en" });
  assert.equal(packagedValid.ok, true);
  assert.equal(packagedValid.hooks[0].timeoutMs, 500);
  assert.deepEqual(packagedValid.hooks, cliValid.config.hooks);

  const invalidPayload = {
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
  };
  const packagedBad = validateHooksConfigDocument(invalidPayload);
  const cliBad = validateHooksConfig(invalidPayload, { locale: "en" });
  assert.equal(packagedBad.ok, false);
  assert.deepEqual(packagedBad.errors, cliBad.errors);

  // 2. 脱离源码仓时，TeleportService 仍直接执行构建期内联的 #protocol/teleport，无降级状态
  assert.equal(isTeleportProtocolLoaded(), true);
  assert.equal(getTeleportProtocolSource(), "#protocol/teleport");
  assert.notEqual(getTeleportProtocolSource(), "fallback");
  assert.equal(await preloadTeleportProtocol(), true);
  const missingTpDiag = getTeleportProtocolDiagnostics();
  assert.equal(missingTpDiag.loaded, true);
  assert.equal(missingTpDiag.source, "#protocol/teleport");
  assert.equal(missingTpDiag.repoRoot, null);
  assert.equal(missingTpDiag.modulePath, null);

  const stateDir = makeTempDir(t, "equaxis-ssot-packaged-tp-");
  const packagedService = new TeleportService({ stateDir });
  const sid = "packaged-ssot-sess";

  const acq = await packagedService.acquireLock({ sessionId: sid, cwd: stateDir });
  assert.equal(acq.ok, true);
  assert.equal(acq.seq, 1);
  assert.equal(acq.lock.holder, "desktop");

  const handoff = await packagedService.transferLock({
    sessionId: sid,
    target: "cli",
    expectedSeq: 1
  });
  assert.equal(handoff.seq, 2);
  assert.equal(handoff.lock.holder, "cli");

  await assert.rejects(
    () => packagedService.transferLock({ sessionId: sid, target: "pwa", expectedSeq: 1 }),
    (err) =>
      err instanceof TeleportServiceError &&
      err.code === "TELEPORT_SEQ_CONFLICT" &&
      err.expectedSeq === 1 &&
      err.actualSeq === 2
  );

  const rel = await packagedService.releaseLock({ sessionId: sid, expectedSeq: 2, force: true });
  assert.equal(rel.released, true);
  assert.equal(rel.seq, 2);
});

test("静态断言 teleport-service.ts 与 settings/hooks.ts 彻底移除手工 fallback 副本与动态探测", async () => {
  await loadDesktopModules();

  const aliasMap = getProtocolEsbuildAlias(repoRoot);
  assert.equal(
    aliasMap["#protocol/teleport"],
    path.join(repoRoot, "packages", "protocol", "teleport.mjs")
  );
  assert.equal(
    aliasMap["#protocol/hooks-schema"],
    path.join(repoRoot, "packages", "protocol", "hooks-schema.mjs")
  );

  const mergedOpts = withProtocolEsbuildOptions(
    { bundle: true, alias: { "#custom/mod": "/tmp/custom.mjs" } },
    repoRoot
  );
  assert.equal(mergedOpts.alias["#protocol/teleport"], aliasMap["#protocol/teleport"]);
  assert.equal(mergedOpts.alias["#custom/mod"], "/tmp/custom.mjs");

  const teleportSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "teleport-service.ts"),
    "utf8"
  );
  const hooksSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "settings", "hooks.ts"),
    "utf8"
  );

  assert.match(teleportSrc, /from\s+["']#protocol\/teleport["']/);
  assert.match(hooksSrc, /from\s+["']#protocol\/hooks-schema["']/);

  const forbiddenTokens = [
    "FALLBACK_SECRET_RULES",
    "createRequire",
    "importRepoModule",
    "validateTeleportSessionIdFallback",
    "validateTeleportTargetFallback",
    "validateTeleportExpectedSeqFallback",
    "scrubTeleportTextFallback",
    "buildTeleportCommandFallback",
    "isPidAliveFallback",
    "validateHooksConfigDocumentFallback",
    "HOOK_EVENTS_SET",
    "HOOK_POLICIES_SET",
    '"fallback"'
  ];

  for (const token of forbiddenTokens) {
    assert.equal(
      teleportSrc.includes(token),
      false,
      `teleport-service.ts 不应再包含 ${token}`
    );
    assert.equal(
      hooksSrc.includes(token),
      false,
      `settings/hooks.ts 不应再包含 ${token}`
    );
  }

  // 验证构建期已将 packages/protocol/* 单一事实源内联进产物，不再包含运行期动态探测逻辑
  const teleportBundle = fs.readFileSync(builtPaths.teleportOut, "utf8");
  const settingsBundle = fs.readFileSync(builtPaths.settingsOut, "utf8");
  assert.match(teleportBundle, /TELEPORT_PROTOCOL_VERSION/);
  assert.equal(teleportBundle.includes("FALLBACK_SECRET_RULES"), false);
  assert.equal(teleportBundle.includes("importRepoModule"), false);
  assert.match(settingsBundle, /HOOKS_CONFIG_SCHEMA_VERSION/);
  assert.equal(settingsBundle.includes("validateHooksConfigDocumentFallback"), false);
});
