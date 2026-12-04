import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as protocolIndex from "#protocol";
import * as hooksSchemaProtocol from "#protocol/hooks-schema";
import * as teleportProtocol from "#protocol/teleport";
import { extractModuleSpecifiers } from "../scripts/check-arch-deps.mjs";
import {
  HOOKS_CONFIG_SCHEMA_VERSION,
  HOOK_FAILURE_POLICIES,
  HOOK_LIFECYCLE_EVENTS,
  clampHookTimeout,
  defaultHooksLogPath,
  globalHooksConfigPath,
  isValidHookMatcher,
  loadHooksConfig,
  matchHookPattern,
  projectHooksConfigPath,
  saveHooksConfig,
  validateHooksConfig
} from "../src/hooks-engine.mjs";
import {
  DEFAULT_TELEPORT_LEASE_MS,
  MAX_TELEPORT_LEASE_MS,
  TELEPORT_TARGETS,
  TeleportError,
  acquireSessionTeleportLock,
  buildTeleportCommand,
  getSessionTeleportStatus,
  releaseSessionTeleportLock,
  resolveDefaultTeleportStateDir,
  scrubTeleportText,
  transferSessionTeleport,
  validateSessionId
} from "../src/session-teleport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(t, prefix = "equaxis-ssot-interop-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("packages/protocol/teleport.mjs 与 hooks-schema.mjs 零内部依赖且支持 require(esm) 与 #protocol 聚合导出", () => {
  const protocolFiles = [
    path.join(repoRoot, "packages", "protocol", "teleport.mjs"),
    path.join(repoRoot, "packages", "protocol", "hooks-schema.mjs")
  ];

  for (const absFile of protocolFiles) {
    const code = fs.readFileSync(absFile, "utf8");
    const specs = extractModuleSpecifiers(code, absFile);
    assert.ok(specs.length > 0, `${path.basename(absFile)} 应仅导入 node:* 内建模块`);
    for (const item of specs) {
      assert.equal(
        item.specifier.startsWith("node:"),
        true,
        `${path.basename(absFile)}:${item.line} 禁止导入非 node:* 模块: ${item.specifier}`
      );
    }
  }

  // 验证无 Top-Level Await，可被 Node 原生 createRequire 同步加载
  const req = createRequire(import.meta.url);
  const reqTeleport = req(path.join(repoRoot, "packages", "protocol", "teleport.mjs"));
  const reqHooks = req(path.join(repoRoot, "packages", "protocol", "hooks-schema.mjs"));
  assert.equal(typeof reqTeleport.transferSessionTeleport, "function");
  assert.equal(typeof reqHooks.validateHooksConfig, "function");

  // 验证 #protocol 聚合入口与子路径导出一致
  assert.equal(protocolIndex.transferSessionTeleport, teleportProtocol.transferSessionTeleport);
  assert.equal(protocolIndex.TeleportError, teleportProtocol.TeleportError);
  assert.equal(protocolIndex.validateHooksConfig, hooksSchemaProtocol.validateHooksConfig);
  assert.equal(protocolIndex.HOOK_LIFECYCLE_EVENTS, hooksSchemaProtocol.HOOK_LIFECYCLE_EVENTS);
});

test("src/session-teleport.mjs 与 #protocol/teleport 共享同一实现及跨模块互操作", async (t) => {
  // 校验核心导出直接来自 #protocol/teleport 单一事实源
  assert.equal(TELEPORT_TARGETS, teleportProtocol.TELEPORT_TARGETS);
  assert.equal(DEFAULT_TELEPORT_LEASE_MS, teleportProtocol.DEFAULT_TELEPORT_LEASE_MS);
  assert.equal(MAX_TELEPORT_LEASE_MS, teleportProtocol.MAX_TELEPORT_LEASE_MS);
  assert.equal(TeleportError, teleportProtocol.TeleportError);
  assert.equal(acquireSessionTeleportLock, teleportProtocol.acquireSessionTeleportLock);
  assert.equal(transferSessionTeleport, teleportProtocol.transferSessionTeleport);
  assert.equal(releaseSessionTeleportLock, teleportProtocol.releaseSessionTeleportLock);
  assert.equal(getSessionTeleportStatus, teleportProtocol.getSessionTeleportStatus);
  assert.equal(buildTeleportCommand, teleportProtocol.buildTeleportCommand);
  assert.equal(scrubTeleportText, teleportProtocol.scrubTeleportText);
  assert.equal(validateSessionId, teleportProtocol.validateSessionId);
  assert.equal(resolveDefaultTeleportStateDir, teleportProtocol.resolveDefaultTeleportStateDir);

  const stateDir = makeTempDir(t, "equaxis-ssot-tp-");
  const sessionId = "ssot-interop-sess-01";

  // 1. 通过 #protocol/teleport 加锁 (seq: 0 -> 1)
  const locked = await teleportProtocol.acquireSessionTeleportLock({
    sessionId,
    holder: "cli",
    cwd: repoRoot,
    stateDir
  });
  assert.equal(locked.ok, true);
  assert.equal(locked.seq, 1);

  // 2. 通过 src/session-teleport.mjs 查询状态与接力移交 (seq: 1 -> 2)
  const statusFromCli = await getSessionTeleportStatus({ sessionId, stateDir });
  assert.equal(statusFromCli.locked, true);
  assert.equal(statusFromCli.holder, "cli");
  assert.equal(statusFromCli.seq, 1);

  const handedOff = await transferSessionTeleport({
    sessionId,
    to: "companion",
    expectedSeq: 1,
    stateDir
  });
  assert.equal(handedOff.seq, 2);
  assert.equal(handedOff.from, "cli");
  assert.equal(handedOff.lock.holder, "companion");

  // 3. 过期 seq 通过协议入口触发 TELEPORT_SEQ_CONFLICT，并严格为 TeleportError 实例
  await assert.rejects(
    () =>
      teleportProtocol.transferSessionTeleport({
        sessionId,
        to: "desktop",
        expectedSeq: 1,
        stateDir
      }),
    (err) =>
      err instanceof TeleportError &&
      err.code === "TELEPORT_SEQ_CONFLICT" &&
      err.expectedSeq === 1 &&
      err.actualSeq === 2
  );

  // 4. 通过 #protocol/teleport 释放锁，CLI 侧观测一致性
  const released = await teleportProtocol.releaseSessionTeleportLock({
    sessionId,
    expectedSeq: 2,
    force: true,
    stateDir
  });
  assert.equal(released.released, true);
  assert.equal(released.seq, 2);

  const finalStatus = await getSessionTeleportStatus({ sessionId, stateDir });
  assert.equal(finalStatus.locked, false);
  assert.equal(finalStatus.seq, 2);
});

test("src/hooks-engine.mjs 与 #protocol/hooks-schema 校验契约及落盘互操作完全一致", (t) => {
  // 校验核心导出直接引用 #protocol/hooks-schema 单一事实源
  assert.equal(HOOK_LIFECYCLE_EVENTS, hooksSchemaProtocol.HOOK_LIFECYCLE_EVENTS);
  assert.equal(HOOK_FAILURE_POLICIES, hooksSchemaProtocol.HOOK_FAILURE_POLICIES);
  assert.equal(HOOKS_CONFIG_SCHEMA_VERSION, hooksSchemaProtocol.HOOKS_CONFIG_SCHEMA_VERSION);
  assert.equal(clampHookTimeout, hooksSchemaProtocol.clampHookTimeout);
  assert.equal(isValidHookMatcher, hooksSchemaProtocol.isValidHookMatcher);
  assert.equal(matchHookPattern, hooksSchemaProtocol.matchHookPattern);
  assert.equal(validateHooksConfig, hooksSchemaProtocol.validateHooksConfig);
  assert.equal(projectHooksConfigPath, hooksSchemaProtocol.projectHooksConfigPath);
  assert.equal(globalHooksConfigPath, hooksSchemaProtocol.globalHooksConfigPath);
  assert.equal(defaultHooksLogPath, hooksSchemaProtocol.defaultHooksLogPath);

  const sampleConfigs = [
    {
      version: 1,
      hooks: [
        {
          id: "pre-bash",
          event: "PreToolUse",
          matcher: "bash",
          command: "node",
          args: ["scripts/guard.mjs"],
          timeoutMs: 120,
          onFailure: "block"
        },
        {
          id: "post-mcp",
          name: "Post MCP",
          event: "PostToolUse",
          matcher: "mcp__*",
          command: "node",
          timeoutMs: 120_000,
          onFailure: "warn",
          enabled: false
        }
      ]
    },
    {
      version: 1,
      extraRoot: true,
      hooks: [{ id: "bad..id", event: "InvalidEvent", matcher: "*evil", command: "", shell: true }]
    },
    {
      version: 1,
      hooks: [
        { id: "dup", event: "SessionStart", command: "node" },
        { id: "dup", event: "SessionShutdown", command: "node" }
      ]
    }
  ];

  for (const cfg of sampleConfigs) {
    for (const locale of ["zh", "en"]) {
      const fromProto = hooksSchemaProtocol.validateHooksConfig(cfg, { locale });
      const fromEngine = validateHooksConfig(cfg, { locale });
      assert.deepEqual(fromEngine, fromProto);
    }
  }

  // 落盘与回读交叉校验
  const root = makeTempDir(t, "equaxis-ssot-hooks-");
  const homeDir = path.join(root, "home");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const saved = saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "ssot-hook",
          name: "SSOT Hook",
          event: "UserPromptSubmit",
          matcher: "*",
          command: "node",
          args: ["-e", "process.exit(0)"],
          timeoutMs: 3000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );
  assert.equal(saved.ok, true);

  const rawDisk = JSON.parse(fs.readFileSync(projectHooksConfigPath(workspace), "utf8"));
  const protoCheck = hooksSchemaProtocol.validateHooksConfig(rawDisk, { defaultScope: "project" });
  const loaded = loadHooksConfig(workspace, { homeDir });
  assert.equal(protoCheck.ok, true);
  assert.deepEqual(loaded.projectHooks, protoCheck.config.hooks);
});
