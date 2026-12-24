import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ExtensionRunner,
  SessionManager,
  createExtensionRuntime,
  discoverAndLoadExtensions
} from "@earendil-works/pi-coding-agent";
import {
  appendProjectedCustomMessage,
  applySystemPromptOptionsPatch,
  buildBeforeAgentStartMessageResult,
  createBoundedAbortSignal,
  extractAgentEndLifecycle,
  extractBeforeAgentStartUserPrompt,
  extractTurnEndAnchors,
  findLatestBranchCustomEntry,
  normalizeCompactionFileOps,
  probePiKernelContract
} from "../src/pi-kernel-adapter.mjs";
import { createEquaxisDoctorRegistry, runDoctor } from "../src/runtime-doctor.mjs";
import contextHygieneExtension from "../.pi/extensions/context-hygiene.ts";
import equaxisGoalState from "../.pi/extensions/goal-state.ts";
import { createGoalStore } from "../src/goal-state.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-pi-adapter-home-");
});
test.after(async () => {
  await resetTelemetryHubs();
  await suiteHome?.restore();
});

function mkTempDir(t, prefix = "eq-pi-adapter-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return dir;
}

function writeFakePiKernel(root, overrides = {}) {
  const pkgDir = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  const version = overrides.version ?? "1.8.0";
  fs.mkdirSync(path.join(pkgDir, "dist", "core", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, "dist", "core", "compaction"), { recursive: true });

  if (overrides.packageJson !== null) {
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      typeof overrides.packageJson === "string"
        ? overrides.packageJson
        : JSON.stringify({
            name: overrides.name ?? "@earendil-works/pi-coding-agent",
            version
          }),
      "utf8"
    );
  }

  if (overrides.indexJs !== null) {
    fs.writeFileSync(
      path.join(pkgDir, "dist", "index.js"),
      overrides.indexJs ??
        "export { AgentSession, ExtensionRunner, discoverAndLoadExtensions, createAgentSession, SessionManager };\n",
      "utf8"
    );
  }

  if (overrides.agentSessionJs !== null) {
    fs.writeFileSync(
      path.join(pkgDir, "dist", "core", "agent-session.js"),
      overrides.agentSessionJs ??
        [
          "const messageEntryId = 'm1';",
          "const toolResultEntryIds = ['t1'];",
          "const willRetry = false;",
          "const b1 = 'agent_before_settle';",
          "const b2 = 'agent_settled';",
          "const opts = { systemPromptOptions: {} };"
        ].join("\n"),
      "utf8"
    );
  }

  if (overrides.runnerJs !== null) {
    fs.writeFileSync(
      path.join(pkgDir, "dist", "core", "extensions", "runner.js"),
      overrides.runnerJs ??
        "export function emitBeforeAgentStart(systemPromptOptions) { return { forceSystemPrompt: undefined }; } export function emitBoundary() {}\n",
      "utf8"
    );
  }

  if (overrides.compactionUtilsJs !== null) {
    fs.writeFileSync(
      path.join(pkgDir, "dist", "core", "compaction", "utils.js"),
      overrides.compactionUtilsJs ??
        "export function createFileOps() { return { read: new Set(), written: new Set(), edited: new Set() }; } export function computeFileLists() {}\n",
      "utf8"
    );
  }

  return pkgDir;
}

// ---------------------------------------------------------------------------
// 1. applySystemPromptOptionsPatch + 真实 Pi 1.8.0 ExtensionRunner KV-Cache 校验
// ---------------------------------------------------------------------------

test("applySystemPromptOptionsPatch mutates systemPromptOptions in place and blocks forceSystemPrompt / legacy return / invalid sections", async () => {
  // 1) 正常原地修改：保留对象引用、永不返回 systemPrompt 键
  const event = {
    type: "before_agent_start",
    systemPromptOptions: {
      appendSystemPrompt: "base",
      promptGuidelines: ["g1"],
      sections: { existing_sec: "ok" }
    }
  };
  const res = applySystemPromptOptionsPatch(event, (opts) => {
    opts.appendSystemPrompt = `${opts.appendSystemPrompt}\nextra`;
    opts.promptGuidelines.push("g2");
    opts.sections.equaxis_rules = "stay deterministic";
    // 故意返回旧版 { systemPrompt } 验证被拦截且不会透出
    return { systemPrompt: "SHOULD_BE_IGNORED" };
  });
  assert.equal(res.applied, true);
  assert.equal(res.reason, null);
  assert.equal(res.options, event.systemPromptOptions);
  assert.equal("systemPrompt" in res, false);
  assert.equal(res.blockedForceSystemPrompt, false);
  assert.equal(res.ignoredLegacyReturn, true);
  assert.deepEqual(res.droppedInvalidSections, []);
  assert.equal(event.systemPromptOptions.appendSystemPrompt, "base\nextra");
  assert.deepEqual(event.systemPromptOptions.promptGuidelines, ["g1", "g2"]);
  assert.equal(event.systemPromptOptions.sections.equaxis_rules, "stay deterministic");

  // 2) 拦截并回滚 forceSystemPrompt 与非法 section 键名（含 preamble / 大写 / 空格）
  const kvEvent = {
    type: "before_agent_start",
    systemPromptOptions: {
      sections: { valid_section: "keep" }
    }
  };
  const guarded = applySystemPromptOptionsPatch(kvEvent, (opts) => {
    opts.forceSystemPrompt = "KV_CACHE_BUSTER";
    opts.sections.preamble = "illegal overwrite";
    opts.sections["Bad Section"] = "illegal key";
    opts.sections.good_section = "kept";
  });
  assert.equal(guarded.applied, true);
  assert.equal(guarded.blockedForceSystemPrompt, true);
  assert.equal("forceSystemPrompt" in kvEvent.systemPromptOptions, false);
  assert.deepEqual(guarded.droppedInvalidSections.sort(), ["Bad Section", "preamble"]);
  assert.deepEqual(kvEvent.systemPromptOptions.sections, {
    valid_section: "keep",
    good_section: "kept"
  });

  // 3) mutateFn 抛错时仍必须回滚已写入的 forceSystemPrompt
  const throwEvent = { type: "before_agent_start", systemPromptOptions: {} };
  assert.throws(() => {
    applySystemPromptOptionsPatch(throwEvent, (opts) => {
      opts.forceSystemPrompt = "POISON";
      throw new Error("boom");
    });
  }, /boom/);
  assert.equal("forceSystemPrompt" in throwEvent.systemPromptOptions, false);

  // 4) 异常输入边界：null / 缺失 systemPromptOptions / 数组 / 冻结对象 / 非函数
  assert.equal(applySystemPromptOptionsPatch(null, () => {}).reason, "invalid_event");
  assert.equal(applySystemPromptOptionsPatch([], () => {}).reason, "invalid_event");
  assert.equal(applySystemPromptOptionsPatch({ systemPrompt: "x" }, () => {}).reason, "missing_system_prompt_options");
  assert.equal(applySystemPromptOptionsPatch({ systemPromptOptions: [] }, () => {}).reason, "missing_system_prompt_options");
  const frozenOpts = Object.freeze({ appendSystemPrompt: "" });
  assert.equal(applySystemPromptOptionsPatch({ systemPromptOptions: frozenOpts }, () => {}).reason, "frozen_system_prompt_options");
  assert.equal(applySystemPromptOptionsPatch({ systemPromptOptions: {} }, null).reason, "invalid_mutator");

  // 5) 真实 Pi 1.8.0 ExtensionRunner.emitBeforeAgentStart 端到端实测：就地修改绝不触发 forceSystemPrompt
  const runtime = createExtensionRuntime();
  const ext = {
    path: "<test-adapter>",
    resolvedPath: "<test-adapter>",
    handlers: new Map([
      [
        "before_agent_start",
        [
          async (ev) => {
            applySystemPromptOptionsPatch(ev, (opts) => {
              opts.sections.equaxis_adapter = "structured section without forceSystemPrompt";
            });
            return buildBeforeAgentStartMessageResult("equaxis-test", "dynamic turn note", { ok: true });
          }
        ]
      ]
    ]),
    tools: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
    messageRenderers: new Map()
  };
  const runner = new ExtensionRunner([ext], runtime, repoRoot, SessionManager.inMemory(repoRoot), {});
  const emitted = await runner.emitBeforeAgentStart(
    { messageType: "user", prompt: "hello" },
    { cwd: repoRoot, selectedTools: ["read", "bash"] }
  );
  assert.equal(emitted.systemPromptOptions.forceSystemPrompt, undefined);
  assert.equal(emitted.systemPromptOptions.sections.equaxis_adapter, "structured section without forceSystemPrompt");
  assert.equal(emitted.messages.length, 1);
  assert.equal(emitted.messages[0].customType, "equaxis-test");
});

// ---------------------------------------------------------------------------
// 2. extractTurnEndAnchors
// ---------------------------------------------------------------------------

test("extractTurnEndAnchors normalizes native turn_end anchors and usage without ever touching getLeafId", () => {
  const full = extractTurnEndAnchors({
    type: "turn_end",
    turnIndex: 3,
    messageEntryId: "  entry-msg-42  ",
    toolResultEntryIds: [" tr-1 ", "", "   ", 99, null, "tr-2", "tr-1"],
    toolResults: [{ role: "toolResult" }, { role: "toolResult" }],
    message: {
      role: "assistant",
      stopReason: " error ",
      errorMessage: "  429 rate limited  ",
      usage: { input: 120, output: 30, totalTokens: 150 }
    },
    // 故意混入伪造的 sessionManager.getLeafId，证明绝不会读取
    sessionManager: { getLeafId: () => "STALE_LEAF_OFF_BY_ONE" }
  });
  assert.equal(full.turnIndex, 3);
  assert.equal(full.messageEntryId, "entry-msg-42");
  assert.deepEqual(full.toolResultEntryIds, ["tr-1", "tr-2"]);
  assert.equal(full.stopReason, "error");
  assert.equal(full.errorMessage, "429 rate limited");
  assert.equal(full.outcome, "error");
  assert.equal(full.toolResultsCount, 2);
  assert.equal(full.hasToolResults, true);
  assert.equal(full.hasAnchors, true);
  assert.deepEqual(full.usage, { input: 120, output: 30, totalTokens: 150, turnTokens: 150 });

  // 缺失 messageEntryId 时绝不回退 getLeafId，且支持 input+output 用量回退
  const noAnchor = extractTurnEndAnchors({
    type: "turn_end",
    turnIndex: 0,
    message: { role: "assistant", stopReason: "stop", usage: { input: 40, output: 25 } },
    sessionManager: { getLeafId: () => "MUST_NOT_USE" }
  });
  assert.equal(noAnchor.messageEntryId, null);
  assert.deepEqual(noAnchor.toolResultEntryIds, []);
  assert.equal(noAnchor.hasAnchors, false);
  assert.equal(noAnchor.outcome, "completed");
  assert.equal(noAnchor.usage.turnTokens, 65);

  // errorMessage 超长截断 & 异常非对象/脏字段安全归一化
  const longErr = extractTurnEndAnchors(
    { message: { stopReason: "error", errorMessage: "E".repeat(500) } },
    { maxErrorChars: 120 }
  );
  assert.equal(longErr.errorMessage?.length, 120);

  for (const bad of [null, undefined, "str", 123, []]) {
    const res = extractTurnEndAnchors(bad);
    assert.equal(res.messageEntryId, null);
    assert.deepEqual(res.toolResultEntryIds, []);
    assert.equal(res.stopReason, null);
    assert.equal(res.errorMessage, null);
    assert.equal(res.usage.turnTokens, 0);
  }

  const dirty = extractTurnEndAnchors({
    turnIndex: -2,
    messageEntryId: 404,
    toolResultEntryIds: "not-an-array",
    message: { stopReason: 123, errorMessage: { nested: true }, usage: { totalTokens: -10, input: NaN, output: "bad" } }
  });
  assert.equal(dirty.turnIndex, null);
  assert.equal(dirty.messageEntryId, null);
  assert.deepEqual(dirty.toolResultEntryIds, []);
  assert.equal(dirty.stopReason, null);
  assert.equal(dirty.errorMessage, null);
  assert.equal(dirty.usage.turnTokens, 0);
});

// ---------------------------------------------------------------------------
// 3. extractAgentEndLifecycle
// ---------------------------------------------------------------------------

test("extractAgentEndLifecycle distinguishes willRetry, aborted, error, completed, and dirty tail messages", () => {
  // 1) 自动重试：willRetry=true 绝不可判终态
  const retrying = extractAgentEndLifecycle({
    type: "agent_end",
    willRetry: true,
    messages: [
      { role: "user", content: "fix bug" },
      { role: "assistant", stopReason: "error", errorMessage: "503 Service Unavailable" }
    ]
  });
  assert.equal(retrying.willRetry, true);
  assert.equal(retrying.isTerminal, false);
  assert.equal(retrying.aborted, false);
  assert.equal(retrying.isError, true);
  assert.equal(retrying.outcome, "retrying");
  assert.equal(retrying.stopReason, "error");
  assert.equal(retrying.errorMessage, "503 Service Unavailable");
  assert.equal(retrying.tailMessage?.role, "assistant");

  // 2) 中止态：assistant stopReason="aborted" 后接 toolResult 仍识别为 aborted
  const abortedWithTool = extractAgentEndLifecycle({
    type: "agent_end",
    willRetry: false,
    messages: [
      { role: "user", content: "run" },
      { role: "assistant", stopReason: "aborted" },
      { role: "toolResult", toolCallId: "tc1", content: [] }
    ]
  });
  assert.equal(abortedWithTool.aborted, true);
  assert.equal(abortedWithTool.isTerminal, true);
  assert.equal(abortedWithTool.outcome, "aborted");
  assert.equal(abortedWithTool.tailMessage?.role, "toolResult");

  // 3) 历史前序轮次曾中止，但最新 assistant 已正常结束，或最新一轮仅有 user 消息：均不得跨轮误判 aborted
  const recovered = extractAgentEndLifecycle({
    type: "agent_end",
    messages: [
      { role: "assistant", stopReason: "aborted" },
      { role: "user", content: "try again" },
      { role: "assistant", stopReason: "stop" }
    ]
  });
  assert.equal(recovered.aborted, false);
  assert.equal(recovered.outcome, "completed");
  assert.equal(recovered.stopReason, "stop");

  const crossTurnBoundary = extractAgentEndLifecycle({
    type: "agent_end",
    messages: [
      { role: "assistant", stopReason: "aborted" },
      { role: "user", content: "fresh turn without assistant yet" }
    ]
  });
  assert.equal(crossTurnBoundary.aborted, false);
  assert.equal(crossTurnBoundary.tailMessage?.role, "user");

  // 4) agent_settled 形态
  assert.equal(extractAgentEndLifecycle({ type: "agent_settled", aborted: true }).aborted, true);
  assert.equal(extractAgentEndLifecycle({ type: "agent_settled", aborted: false }).outcome, "completed");

  // 5) 非布尔字符串/脏值防误判
  const dirty = extractAgentEndLifecycle({
    willRetry: "true",
    aborted: "yes",
    messages: [null, 42, "junk", { role: "assistant", stopReason: "stop" }]
  });
  assert.equal(dirty.willRetry, false);
  assert.equal(dirty.aborted, false);
  assert.equal(dirty.outcome, "completed");
  assert.equal(dirty.messageCount, 4);

  assert.equal(extractAgentEndLifecycle(null).outcome, "unknown");
  assert.equal(extractAgentEndLifecycle("invalid").outcome, "unknown");
});

// ---------------------------------------------------------------------------
// 4. normalizeCompactionFileOps
// ---------------------------------------------------------------------------

test("normalizeCompactionFileOps unifies Pi read/written/edited Sets and legacy modified fields without dropping edited", () => {
  // 1) Pi 1.8.0 原生 { read, written, edited } Set，不篡改原 Set
  const rawPi = {
    read: new Set(["src/a.ts", "src/b.ts"]),
    written: new Set(["src/new.ts"]),
    edited: new Set(["src/b.ts"])
  };
  const normPi = normalizeCompactionFileOps(rawPi);
  assert.deepEqual([...normPi.read].sort(), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual([...normPi.written].sort(), ["src/new.ts"]);
  assert.deepEqual([...normPi.edited].sort(), ["src/b.ts"]);
  assert.deepEqual([...normPi.modified].sort(), ["src/b.ts", "src/new.ts"]);
  assert.deepEqual([...normPi.readOnly].sort(), ["src/a.ts"]);
  normPi.edited.add("mutated-copy.ts");
  assert.equal(rawPi.edited.has("mutated-copy.ts"), false);

  // 2) 兼容旧字段 modified / readFiles / modifiedFiles 及数组输入，永不漏 edited
  const legacy = normalizeCompactionFileOps({
    readFiles: ["docs/readme.md", "src/legacy.ts"],
    modified: ["src/legacy.ts"],
    modifiedFiles: ["src/legacy2.ts"]
  });
  assert.deepEqual([...legacy.edited].sort(), ["src/legacy.ts", "src/legacy2.ts"]);
  assert.deepEqual([...legacy.modified].sort(), ["src/legacy.ts", "src/legacy2.ts"]);
  assert.deepEqual([...legacy.readOnly].sort(), ["docs/readme.md"]);

  // 3) 混合 written + edited + legacy modified：written 中已有新文件不重复塞进 edited，其余全部保留
  const mixed = normalizeCompactionFileOps({
    read: ["src/r.ts"],
    written: new Set(["src/created.ts"]),
    edited: new Set(["src/edited.ts"]),
    modified: new Set(["src/created.ts", "src/from-legacy.ts"])
  });
  assert.deepEqual([...mixed.written].sort(), ["src/created.ts"]);
  assert.deepEqual([...mixed.edited].sort(), ["src/edited.ts", "src/from-legacy.ts"]);
  assert.deepEqual([...mixed.modified].sort(), ["src/created.ts", "src/edited.ts", "src/from-legacy.ts"]);

  // 4) 异常输入防护：字符串绝不能按字符拆分遍历
  const badShape = normalizeCompactionFileOps({
    read: "src/should-not-split.ts",
    edited: [null, 123, "", "   ", " src/trimmed.ts "]
  });
  assert.equal(badShape.read.size, 0);
  assert.deepEqual([...badShape.edited], ["src/trimmed.ts"]);

  for (const invalid of [null, undefined, "src/a.ts", 42, []]) {
    const empty = normalizeCompactionFileOps(invalid);
    assert.equal(empty.read.size, 0);
    assert.equal(empty.written.size, 0);
    assert.equal(empty.edited.size, 0);
  }
});

// ---------------------------------------------------------------------------
// 5. createBoundedAbortSignal
// ---------------------------------------------------------------------------

test("createBoundedAbortSignal enforces bounded timeout when ctxSignal is undefined and links parent abort cleanly", async () => {
  // 1) ctxSignal === undefined（agent_before_settle 典型场景）超时中止并支持解构读取 isTimedOut()
  {
    const { signal, cleanup, isTimedOut } = createBoundedAbortSignal(undefined, 35);
    assert.equal(signal.aborted, false);
    assert.equal(isTimedOut(), false);
    await new Promise((resolve) => {
      signal.addEventListener("abort", resolve, { once: true });
    });
    assert.equal(signal.aborted, true);
    assert.equal(isTimedOut(), true);
    cleanup();
    cleanup(); // 幂等
  }

  // 2) cleanup() 提前释放定时器：不触发超时中止
  {
    const bounded = createBoundedAbortSignal(undefined, 30);
    bounded.cleanup();
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(bounded.signal.aborted, false);
    assert.equal(bounded.isTimedOut(), false);
  }

  // 3) 联动父级 ctxSignal 中止：立即中止且 isTimedOut() 为 false
  {
    const parent = new AbortController();
    const bounded = createBoundedAbortSignal(parent.signal, 5_000);
    parent.abort("parent_cancelled");
    assert.equal(bounded.signal.aborted, true);
    assert.equal(bounded.signal.reason, "parent_cancelled");
    assert.equal(bounded.isTimedOut(), false);
    bounded.cleanup();
  }

  // 4) 已中止的父级 ctxSignal：同步立即可见已中止，无悬空定时器
  {
    const parent = new AbortController();
    parent.abort("already_done");
    const bounded = createBoundedAbortSignal(parent.signal, 5_000);
    assert.equal(bounded.signal.aborted, true);
    assert.equal(bounded.signal.reason, "already_done");
    assert.equal(bounded.isTimedOut(), false);
    bounded.cleanup();
  }

  // 5) 手动 abort() 立即取消且不记为超时；非法超时参数自动回落有限默认上界
  {
    const bounded = createBoundedAbortSignal(null, -100);
    assert.ok(bounded.timeoutMs > 0 && Number.isFinite(bounded.timeoutMs));
    bounded.abort("user_input");
    assert.equal(bounded.signal.aborted, true);
    assert.equal(bounded.signal.reason, "user_input");
    assert.equal(bounded.isTimedOut(), false);
  }
});

// ---------------------------------------------------------------------------
// 6. probePiKernelContract 真实仓库实测 + 缺失/漂移/破损契约分支
// ---------------------------------------------------------------------------

test("probePiKernelContract verifies real installed node_modules/@earendil-works/pi-coding-agent and detects drift/breaks", (t) => {
  // 1) 真实仓库实测
  const realProbe = probePiKernelContract({ repoRoot });
  assert.equal(realProbe.ok, true, realProbe.summary);
  assert.equal(realProbe.status, "pass", realProbe.summary);
  assert.equal(realProbe.version, "1.8.0");
  assert.equal(realProbe.checks.length, 5);
  for (const check of realProbe.checks) {
    assert.equal(check.status, "pass", `check ${check.id} failed: ${check.detail}`);
    assert.equal(check.ok, true);
  }

  // 2) 缺失安装 -> fail
  const missingRoot = mkTempDir(t, "eq-pi-missing-");
  const missingProbe = probePiKernelContract({ repoRoot: missingRoot });
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.status, "fail");
  assert.equal(missingProbe.version, null);

  // 3) 版本漂移但全部锚点完好 -> warn (ok=true)
  const driftRoot = mkTempDir(t, "eq-pi-drift-");
  fs.writeFileSync(
    path.join(driftRoot, "package.json"),
    JSON.stringify({ dependencies: { "@earendil-works/pi-coding-agent": "1.8.0" } }),
    "utf8"
  );
  writeFakePiKernel(driftRoot, { version: "1.9.0" });
  const driftProbe = probePiKernelContract({ repoRoot: driftRoot });
  assert.equal(driftProbe.ok, true);
  assert.equal(driftProbe.status, "warn");
  assert.equal(driftProbe.version, "1.9.0");
  assert.equal(driftProbe.checks.find((c) => c.id === "package-json")?.status, "warn");

  // 4) 次级内部模块漂移（compaction/utils.js 丢 edited）-> warn (ok=true)
  const compactionDriftRoot = mkTempDir(t, "eq-pi-comp-drift-");
  writeFakePiKernel(compactionDriftRoot, {
    compactionUtilsJs: "export function createFileOps() { return { read: new Set(), written: new Set() }; } export function computeFileLists() {}\n"
  });
  const compDriftProbe = probePiKernelContract({ repoRoot: compactionDriftRoot, expectedVersion: "1.8.0" });
  assert.equal(compDriftProbe.ok, true);
  assert.equal(compDriftProbe.status, "warn");
  assert.deepEqual(compDriftProbe.checks.find((c) => c.id === "compaction-file-ops")?.missing, ["edited"]);

  // 5) agent-session.js 丢失关键事件锚点 -> fail (ok=false)
  const brokenAnchorRoot = mkTempDir(t, "eq-pi-broken-anchor-");
  writeFakePiKernel(brokenAnchorRoot, {
    agentSessionJs: "const agent_before_settle = true; const agent_settled = true; const systemPromptOptions = {};\n"
  });
  const brokenAnchorProbe = probePiKernelContract({ repoRoot: brokenAnchorRoot, expectedVersion: "1.8.0" });
  assert.equal(brokenAnchorProbe.ok, false);
  assert.equal(brokenAnchorProbe.status, "fail");
  const anchorCheck = brokenAnchorProbe.checks.find((c) => c.id === "agent-session-anchors");
  assert.equal(anchorCheck?.status, "fail");
  assert.deepEqual(anchorCheck?.missing?.sort(), ["messageEntryId", "toolResultEntryIds", "willRetry"]);

  // 6) dist/index.js 丢失公开导出 -> fail (ok=false)
  const brokenExportRoot = mkTempDir(t, "eq-pi-broken-export-");
  writeFakePiKernel(brokenExportRoot, {
    indexJs: "export { AgentSession };\n"
  });
  const brokenExportProbe = probePiKernelContract({ repoRoot: brokenExportRoot, expectedVersion: "1.8.0" });
  assert.equal(brokenExportProbe.ok, false);
  assert.equal(brokenExportProbe.status, "fail");
  assert.ok(brokenExportProbe.checks.find((c) => c.id === "public-exports")?.missing?.includes("ExtensionRunner"));
});

// ---------------------------------------------------------------------------
// 7. runtime-doctor.mjs 集成：真实仓 PASS，漂移/缺失仅发 WARN 不阻断
// ---------------------------------------------------------------------------

test("runtime-doctor integrates pi-kernel-contract probe: PASS on repo, non-blocking WARN on drift/missing", (t) => {
  const realReport = runDoctor({ projectRoot: repoRoot, cwd: repoRoot });
  assert.equal(realReport.ok, true);
  const realCheck = realReport.checks.find((c) => c.id === "pi-kernel-contract");
  assert.ok(realCheck, "doctor must register pi-kernel-contract check");
  assert.equal(realCheck.ok, true);
  assert.equal(realCheck.warning, undefined);
  assert.match(realCheck.detail, /pi@1\.8\.0 contract verified/);
  assert.equal(realReport.piKernelContract?.status, "pass");

  // 隔离验证漂移工作区：仅发 WARN，ok 仍为 true
  const driftedWs = mkTempDir(t, "eq-doctor-pi-drift-");
  writeFakePiKernel(driftedWs, {
    version: "1.9.0",
    agentSessionJs: "const onlyPartial = true;\n"
  });
  const { registry, ctx } = createEquaxisDoctorRegistry({
    projectRoot: driftedWs,
    cwd: driftedWs,
    runtimeRoot: driftedWs,
    allowPackageFallback: false,
    expectedPiVersion: "1.8.0"
  });
  for (const { id } of registry.list()) {
    if (id !== "pi-kernel-contract") registry.unregister(id);
  }
  const isolated = registry.runAll(ctx);
  assert.equal(isolated.ok, true);
  assert.equal(isolated.checks.length, 1);
  assert.equal(isolated.checks[0].id, "pi-kernel-contract");
  assert.equal(isolated.checks[0].ok, true);
  assert.equal(isolated.checks[0].warning, true);
  assert.match(isolated.checks[0].detail, /contract mismatch/);
});

// ---------------------------------------------------------------------------
// 8. 扩展接入与辅助原语回归（intent-gate / goal-state / context-hygiene）
// ---------------------------------------------------------------------------

test("adapter helpers and wired extensions preserve contracts, turn_end token accounting, fileOps sync, and <=800 lines", async (t) => {
  // 辅助原语单测
  assert.deepEqual(
    extractBeforeAgentStartUserPrompt({ messageType: "custom", message: { content: "ignored" } }),
    { isUserRun: false, text: "" }
  );
  assert.deepEqual(
    extractBeforeAgentStartUserPrompt(
      { messageType: "user", prompt: "<equaxis_tag>x</equaxis_tag>\nUser request:\nhello world" },
      { maxChars: 5 }
    ),
    { isUserRun: true, text: "hello" }
  );
  assert.equal(buildBeforeAgentStartMessageResult("", "x"), undefined);
  assert.equal(buildBeforeAgentStartMessageResult("t", ""), undefined);

  const origMsgs = [{ role: "user", content: "hi" }];
  const projected = appendProjectedCustomMessage(origMsgs, "eq-custom", "note");
  assert.equal(projected?.length, 2);
  assert.equal(origMsgs.length, 1);
  assert.equal(appendProjectedCustomMessage(projected, "eq-custom", "note"), projected);

  const branch = [
    { type: "custom", customType: "equaxis-staged", data: { enabled: true } },
    { type: "custom", customType: "equaxis-staged", data: { enabled: false } }
  ];
  assert.equal(findLatestBranchCustomEntry({ sessionManager: { getBranch: () => branch } }, "equaxis-staged")?.data?.enabled, false);

  // goal-state turn_end 经 extractTurnEndAnchors 正常记账 + 脏值回落 getSessionUsage
  const ws = mkTempDir(t, "eq-ext-wire-");
  const store = createGoalStore({ projectRoot: ws });
  store.activateGoal({ id: "g-wire", objective: "Verify adapter wiring" });
  const goalHandlers = new Map();
  equaxisGoalState({
    on(ev, fn) {
      if (!goalHandlers.has(ev)) goalHandlers.set(ev, []);
      goalHandlers.get(ev).push(fn);
    },
    registerTool() {},
    registerCommand() {},
    events: { on: () => () => {} }
  });
  let sessionTotalTokens = 0;
  const goalCtx = {
    cwd: ws,
    sessionManager: { getSessionId: () => "s-wire" },
    getSessionUsage: () => ({ totalTokens: sessionTotalTokens }),
    ui: { setStatus() {}, notify() {} }
  };
  await goalHandlers.get("session_start")[0]({}, goalCtx);
  await goalHandlers.get("turn_end")[0](
    { messageEntryId: "m1", message: { role: "assistant", stopReason: "stop", usage: { input: 30, output: 20 } } },
    goalCtx
  );
  assert.equal(createGoalStore({ projectRoot: ws }).status().active?.quota.spent, 50);

  // 脏 usage（负值/NaN）回落至 getSessionUsage delta
  sessionTotalTokens = 120;
  await goalHandlers.get("turn_end")[0](
    { message: { role: "assistant", usage: { totalTokens: -5 } } },
    goalCtx
  );
  assert.equal(createGoalStore({ projectRoot: ws }).status().active?.quota.spent, 170);

  // context-hygiene session_before_compact 经 normalizeCompactionFileOps 回补 legacy modified 到 edited Set
  const chHandlers = new Map();
  contextHygieneExtension({
    on(ev, fn) {
      if (!chHandlers.has(ev)) chHandlers.set(ev, []);
      chHandlers.get(ev).push(fn);
    },
    registerTool() {},
    registerCommand() {},
    appendEntry() {},
    getActiveTools: () => []
  });
  const chCtx = {
    cwd: ws,
    sessionManager: { getSessionId: () => "s-ch", getBranch: () => [] },
    ui: { setStatus() {}, notify() {} }
  };
  await chHandlers.get("session_start")[0]({}, chCtx);
  const prep = {
    messagesToSummarize: [{ role: "user", content: "hi" }],
    turnPrefixMessages: [],
    fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(), modified: ["legacy-edited.ts"] }
  };
  await chHandlers.get("session_before_compact")[0]({ preparation: prep, branchEntries: [] }, chCtx);
  assert.equal(prep.fileOps.edited.has("legacy-edited.ts"), true);

  // 核验 3 个改动扩展文件均 <= 800 行且真实 Pi discoverAndLoadExtensions 加载零报错
  const modifiedExts = [
    ".pi/extensions/intent-gate.ts",
    ".pi/extensions/goal-state.ts",
    ".pi/extensions/context-hygiene.ts"
  ];
  for (const rel of modifiedExts) {
    const lineCount = fs.readFileSync(path.join(repoRoot, rel), "utf8").split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `${rel} exceeded 800 lines (${lineCount})`);
  }
  const loaded = await discoverAndLoadExtensions(
    modifiedExts.map((rel) => path.join(repoRoot, rel)),
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 3);
});
