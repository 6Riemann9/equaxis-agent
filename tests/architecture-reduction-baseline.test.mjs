import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-arch-base-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extensionPaths, loadExtensionContractManifest } from "../src/extension-compat.mjs";
import { profileExtensionSelection } from "../src/runtime-profiles.mjs";
import {
  LAZY_SERVICE_STATES,
  createLazyService,
  disposeLazyServices,
  getLazyService,
  getLazyServices
} from "../src/lazy-lifecycle.mjs";
import {
  CONTRACT_PIPELINE_SYMBOL,
  createResultMiddleware,
  toolDescriptor,
  validateToolOutcome,
  wrapToolExecution
} from "../src/tool-contract.mjs";
import { executeToolPlan } from "../src/tool-scheduler.mjs";
import { createProtocolAdapterExecutor, protocolToolDescriptor } from "../src/protocol-adapters.mjs";
import {
  applyCostBrakeAtTurnEnd,
  checkCostBrakeBeforeCall,
  checkTurnToolLimits
} from "../src/harness/budget-guard.mjs";
import {
  checkRepeatedCallLimit,
  createLoopGuardState,
  validateAndTrackRepair
} from "../src/harness/loop-guard.mjs";
import { resolveExternalEditPolicy, requestToolApproval } from "../src/harness/approval-flow.mjs";
import { createMemoryTelemetrySink, redactSensitiveValue } from "#observability";
import * as facadeConfig from "../src/equaxis-config.mjs";
import { DEFAULT_EQUAXIS_CONFIG } from "../src/config/defaults.mjs";
import { mergeConfig, migrateEquaxisConfig } from "../src/config/merge.mjs";
import { validateEquaxisConfig } from "../src/config/validate.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeMockPi() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    getAllTools() { return []; },
    getActiveTools() { return []; },
    setActiveTools() {}
  };
  return { pi, tools, commands, handlers };
}

function makeMockCtx(cwd, { hasUI = false } = {}) {
  const notifications = [];
  const statuses = new Map();
  return {
    cwd,
    hasUI,
    sessionManager: {
      getSessionId: () => "arch-baseline-session",
      getBranch: () => []
    },
    notifications,
    statuses,
    ui: {
      notify: (message, level = "info") => notifications.push({ message, level }),
      setStatus: (key, value) => statuses.set(key, value)
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Profile 隔离验证
// ---------------------------------------------------------------------------

test("minimal profile excludes optional extensions and raw loads zero Equaxis extensions", () => {
  const manifest = loadExtensionContractManifest(repoRoot);
  const minimalSelection = profileExtensionSelection("minimal");
  for (const excluded of ["memory", "web-crawler", "tool-catalog", "tool-scheduler", "protocol-tools", "skills", "subagent-engine", "desktop-command"]) {
    assert.equal(minimalSelection.enabled.includes(excluded), false, `minimal must exclude ${excluded}`);
  }

  const minimalEntries = extensionPaths(repoRoot, manifest, minimalSelection).map((p) => path.basename(p));
  assert.deepEqual(minimalEntries.sort(), ["dashboard-command.ts", "harness-panel.ts", "provider.ts", "reliability-harness.ts"]);
  assert.equal(profileExtensionSelection("raw"), null);
});

// ---------------------------------------------------------------------------
// 2. createLazyService 状态机、并发单飞、降级与 reset/dispose 恢复
// ---------------------------------------------------------------------------

test("createLazyService enforces idle->initializing->ready, single-flight dedup, degraded fallback, and reset recovery", async () => {
  let loadCalls = 0;
  let disposedWith = null;
  let shouldFail = false;

  const service = createLazyService({
    name: "demo-lazy",
    load: async () => {
      loadCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFail) throw new Error("backend unreachable");
      return { client: `v${loadCalls}`, healthy: true };
    },
    dispose: async (inst) => {
      disposedWith = inst;
    },
    healthCheck: async (inst) => (inst.healthy ? { ok: true } : { ok: false, reason: "unhealthy probe" })
  });

  assert.equal(service.status, LAZY_SERVICE_STATES.IDLE);
  const idleHealth = await service.healthCheck();
  assert.equal(idleHealth.status, "idle");
  assert.equal(idleHealth.initialized, false);
  assert.equal(loadCalls, 0, "healthCheck on idle must not trigger initialization");

  // 并发单飞去重：3 个并发 ensure() 只执行 1 次 load()
  const [a, b, c] = await Promise.all([service.ensure(), service.ensure(), service.ensure()]);
  assert.equal(loadCalls, 1);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);

  // 健康检查失败转为 degraded 并释放实例
  a.healthy = false;
  const badHealth = await service.healthCheck();
  assert.equal(badHealth.ok, false);
  assert.equal(badHealth.status, LAZY_SERVICE_STATES.DEGRADED);
  assert.match(badHealth.reason, /unhealthy probe/);
  assert.equal(disposedWith, a);

  // degraded 状态下未 reset 前不会重复锤击 load()
  shouldFail = true;
  await assert.rejects(() => service.ensure(), /demo-lazy unavailable/);
  assert.equal(loadCalls, 1);

  // reset 后再次触发初始化，若仍然失败则再次进入 degraded
  await service.reset();
  assert.equal(service.status, LAZY_SERVICE_STATES.IDLE);
  const degradedAttempt = await service.tryEnsure();
  assert.equal(degradedAttempt.ok, false);
  assert.equal(degradedAttempt.status, LAZY_SERVICE_STATES.DEGRADED);
  assert.match(degradedAttempt.reason, /backend unreachable/);
  assert.equal(loadCalls, 2);

  // 修复故障并 reset 后恢复为 ready
  shouldFail = false;
  await service.reset();
  assert.equal(service.status, LAZY_SERVICE_STATES.IDLE);
  const recovered = await service.ensure();
  assert.equal(recovered.client, "v3");
  assert.equal(service.status, LAZY_SERVICE_STATES.READY);

  await service.dispose();
  assert.equal(service.status, LAZY_SERVICE_STATES.IDLE);
  assert.equal(disposedWith, recovered);
});

// ---------------------------------------------------------------------------
// 3. 4 个可选扩展：真实加载零副作用 + 失败降级不崩溃 + reset 恢复
// ---------------------------------------------------------------------------

test("four optional extensions load in subprocess with zero heavy imports and stay idle until invoked", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lazy-ext-sub-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const script = `
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    import { registerHooks } from "node:module";

    const loadedUrls = [];
    registerHooks({
      load(url, context, nextLoad) {
        loadedUrls.push(url);
        return nextLoad(url, context);
      }
    });

    const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
    const { getLazyServiceByName } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src/lazy-lifecycle.mjs")).href)});

    const repoRoot = ${JSON.stringify(repoRoot)};
    const workspace = ${JSON.stringify(workspace)};
    const extPaths = [
      path.join(repoRoot, ".pi/extensions/web-crawler.ts"),
      path.join(repoRoot, ".pi/extensions/tool-catalog.ts"),
      path.join(repoRoot, ".pi/extensions/tool-scheduler.ts"),
      path.join(repoRoot, ".pi/extensions/protocol-tools.ts")
    ];

    const loaded = await discoverAndLoadExtensions(extPaths, workspace, path.join(workspace, ".pi", "agent"));
    const serviceNames = [
      "web-crawler",
      "tool-catalog",
      "tool-scheduler",
      "protocol-advisor",
      "protocol-lsp",
      "protocol-dap",
      "protocol-mcp"
    ];

    const beforeSession = Object.fromEntries(serviceNames.map((n) => [n, getLazyServiceByName(n)?.snapshot()]));
    const loadedBeforeSession = [...loadedUrls];

    // 触发 protocol-tools 的 session_start，也必须保持所有协议服务 idle
    const protocolExt = loaded.extensions.find((e) => path.basename(e.path) === "protocol-tools.ts");
    const mockCtx = {
      cwd: workspace,
      hasUI: false,
      sessionManager: { getSessionId: () => "sub-sess" },
      ui: { notify: () => {}, setStatus: () => {} }
    };
    for (const handler of protocolExt.handlers.get("session_start") ?? []) {
      await handler({ reason: "startup" }, mockCtx);
    }

    const afterSession = Object.fromEntries(serviceNames.map((n) => [n, getLazyServiceByName(n)?.snapshot()]));
    const loadedAfterSession = [...loadedUrls];

    // 仅调用 tool_schedule 和 lsp_probe，验证只有对应服务激活为 ready，其余仍为 idle
    const schedulerExt = loaded.extensions.find((e) => path.basename(e.path) === "tool-scheduler.ts");
    const schedResult = await schedulerExt.tools.get("tool_schedule").definition.execute("tc-s1", {
      tasks: [{ id: "r1", toolName: "read", readOnly: true }]
    }, undefined, undefined, mockCtx);
    const lspResult = await protocolExt.tools.get("lsp_probe").definition.execute("tc-l1", { mode: "memory" }, undefined, undefined, mockCtx);

    const afterInvoke = Object.fromEntries(serviceNames.map((n) => [n, getLazyServiceByName(n)?.snapshot()]));
    console.log(JSON.stringify({
      errors: loaded.errors,
      beforeSession,
      afterSession,
      afterInvoke,
      loadedBeforeSession,
      loadedAfterSession,
      loadedAfterInvoke: loadedUrls,
      schedWaveCount: schedResult.details?.waveCount,
      lspInitialized: lspResult.details?.initialized
    }));
  `;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: { ...process.env, EQUAXIS_HOME: path.join(workspace, ".equaxis-home") },
    encoding: "utf8",
    timeout: 45_000
  });
  assert.equal(res.status, 0, `subprocess failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim().split("\n").pop());
  assert.deepEqual(parsed.errors, []);

  const heavyModules = [
    "src/web-crawler.mjs",
    "src/tool-catalog.mjs",
    "src/tool-scheduler.mjs",
    "src/lsp-client.mjs",
    "src/dap-client.mjs",
    "src/protocol-transport.mjs",
    "src/advisor.mjs",
    "src/mcp-result-adapter.mjs",
    "src/protocol-adapters.mjs"
  ];
  for (const mod of heavyModules) {
    assert.equal(
      parsed.loadedAfterSession.some((u) => u.includes(mod)),
      false,
      `${mod} must NOT be loaded during extension registration or session_start`
    );
  }

  for (const name of ["web-crawler", "tool-catalog", "tool-scheduler", "protocol-advisor", "protocol-lsp", "protocol-dap", "protocol-mcp"]) {
    assert.equal(parsed.beforeSession[name].status, "idle", `${name} must start idle`);
    assert.equal(parsed.beforeSession[name].loadAttempts, 0, `${name} must have 0 load attempts at registration`);
    assert.equal(parsed.afterSession[name].status, "idle", `${name} must stay idle after session_start`);
    assert.equal(parsed.afterSession[name].loadAttempts, 0);
  }

  assert.equal(parsed.schedWaveCount, 1);
  assert.equal(parsed.lspInitialized, true);
  assert.equal(parsed.afterInvoke["tool-scheduler"].status, "ready");
  assert.equal(parsed.afterInvoke["protocol-lsp"].status, "ready");
  assert.equal(parsed.afterInvoke["web-crawler"].status, "idle");
  assert.equal(parsed.afterInvoke["tool-catalog"].status, "idle");
  assert.equal(parsed.afterInvoke["protocol-dap"].status, "idle");
  assert.equal(parsed.afterInvoke["protocol-mcp"].status, "idle");
  assert.equal(parsed.loadedAfterInvoke.some((u) => u.includes("src/tool-scheduler.mjs")), true);
  assert.equal(parsed.loadedAfterInvoke.some((u) => u.includes("src/lsp-client.mjs")), true);
  assert.equal(parsed.loadedAfterInvoke.some((u) => u.includes("src/web-crawler.mjs")), false);
  assert.equal(parsed.loadedAfterInvoke.some((u) => u.includes("src/tool-catalog.mjs")), false);
  assert.equal(parsed.loadedAfterInvoke.some((u) => u.includes("src/dap-client.mjs")), false);
});

test("four optional extensions degrade cleanly on lazy-load failure without crashing and recover via reset()", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lazy-degrade-"));
  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(workspace, ".equaxis-home");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  t.after(async () => {
    await resetTelemetryHubs();
    if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEquaxisHome;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const [
    { default: webCrawlerExt },
    { default: toolCatalogExt },
    { default: toolSchedulerExt },
    { default: protocolToolsExt }
  ] = await Promise.all([
    import("../.pi/extensions/web-crawler.ts"),
    import("../.pi/extensions/tool-catalog.ts"),
    import("../.pi/extensions/tool-scheduler.ts"),
    import("../.pi/extensions/protocol-tools.ts")
  ]);

  // 1) web-crawler
  {
    let fail = true;
    const { pi, tools, commands } = makeMockPi();
    webCrawlerExt(pi, {
      loadCrawler: async () => {
        if (fail) throw new Error("crawler module offline");
        return {
          crawlWeb: async (p) => ({ url: p.url, pageCount: 1, pages: [{ url: p.url, ok: true, title: "OK", text: "hi" }], skipped: [] }),
          formatCrawlResult: (r) => `Title: ${r.pages[0].title}`
        };
      }
    });
    const svc = getLazyService(pi, "web-crawler");
    assert.equal(svc.status, "idle");

    const degraded = await tools.get("web_crawl").execute("t1", { url: "https://example.com" });
    assert.equal(svc.status, "degraded");
    assert.equal(degraded.details.degraded, true);
    assert.match(degraded.content[0].text, /crawler module offline/);

    const ctx = makeMockCtx(workspace, { hasUI: true });
    await commands.get("web-fetch").handler("https://example.com", ctx);
    assert.match(ctx.notifications[0].message, /unavailable/);

    fail = false;
    await svc.reset();
    assert.equal(svc.status, "idle");
    const recovered = await tools.get("web_crawl").execute("t2", { url: "https://example.com" });
    assert.equal(svc.status, "ready");
    assert.equal(recovered.details.pageCount, 1);
    await disposeLazyServices(pi);
  }

  // 2) tool-catalog
  {
    let fail = true;
    const { pi, tools } = makeMockPi();
    toolCatalogExt(pi, {
      loadCatalog: async () => {
        if (fail) throw new Error("catalog index unavailable");
        return { size: 1, search: () => [{ name: "read", namespace: "workspace", summary: "Read file", score: 5 }] };
      }
    });
    const svc = getLazyService(pi, "tool-catalog");
    assert.equal(svc.status, "idle");

    const degraded = await tools.get("tool_search").execute("t1", { query: "read" });
    assert.equal(svc.status, "degraded");
    assert.equal(degraded.details.degraded, true);
    assert.match(degraded.details.reason, /catalog index unavailable/);

    fail = false;
    await svc.reset();
    const recovered = await tools.get("tool_search").execute("t2", { query: "read" });
    assert.equal(svc.status, "ready");
    assert.equal(recovered.details.candidates[0].name, "read");
    await disposeLazyServices(pi);
  }

  // 3) tool-scheduler
  {
    let fail = true;
    const { pi, tools } = makeMockPi();
    toolSchedulerExt(pi, {
      loadScheduler: async () => {
        if (fail) throw new Error("scheduler init failed");
        return { scheduleTools: (tasks) => ({ waves: [{ wave: 0, tasks }], waveCount: 1, maxParallelism: tasks.length, estimatedCriticalPathMs: 0 }) };
      }
    });
    const svc = getLazyService(pi, "tool-scheduler");
    assert.equal(svc.status, "idle");

    const degraded = await tools.get("tool_schedule").execute("t1", { tasks: [{ id: "a", toolName: "read" }] });
    assert.equal(svc.status, "degraded");
    assert.equal(degraded.details.degraded, true);
    assert.match(degraded.content[0].text, /scheduler init failed/);

    fail = false;
    await svc.reset();
    const recovered = await tools.get("tool_schedule").execute("t2", { tasks: [{ id: "a", toolName: "read" }] });
    assert.equal(svc.status, "ready");
    assert.equal(recovered.details.waveCount, 1);
    await disposeLazyServices(pi);
  }

  // 4) protocol-tools (LSP / DAP / MCP / Advisor)
  {
    let failLsp = true;
    let failDap = true;
    const { pi, tools, handlers } = makeMockPi();
    protocolToolsExt(pi, {
      loadLsp: async () => {
        if (failLsp) throw new Error("lsp binary missing");
        return {
          ...(await import("../src/lsp-client.mjs")),
          ...(await import("../src/protocol-transport.mjs")),
          ...(await import("../src/protocol-adapters.mjs"))
        };
      },
      loadDap: async () => {
        if (failDap) throw new Error("dap adapter missing");
        return {
          ...(await import("../src/dap-client.mjs")),
          ...(await import("../src/protocol-transport.mjs")),
          ...(await import("../src/protocol-adapters.mjs"))
        };
      }
    });
    for (const s of getLazyServices(pi)) {
      assert.equal(s.status, "idle");
    }

    const ctx = makeMockCtx(workspace, { hasUI: false });
    for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
    for (const s of getLazyServices(pi)) {
      assert.equal(s.status, "idle", `${s.name} must stay idle after session_start`);
    }

    const lspDegraded = await tools.get("lsp_probe").execute("t-lsp-1", { mode: "memory" });
    assert.equal(getLazyService(pi, "protocol-lsp").status, "degraded");
    assert.equal(lspDegraded.details.degraded, true);
    assert.match(lspDegraded.content[0].text, /lsp binary missing/);

    const dapDegraded = await tools.get("dap_probe").execute("t-dap-1", { mode: "memory" });
    assert.equal(getLazyService(pi, "protocol-dap").status, "degraded");
    assert.equal(dapDegraded.details.degraded, true);
    assert.match(dapDegraded.content[0].text, /dap adapter missing/);

    failLsp = false;
    failDap = false;
    await getLazyService(pi, "protocol-lsp").reset();
    await getLazyService(pi, "protocol-dap").reset();

    const lspOk = await tools.get("lsp_probe").execute("t-lsp-2", { mode: "memory" });
    const dapOk = await tools.get("dap_probe").execute("t-dap-2", { mode: "memory" });
    assert.equal(getLazyService(pi, "protocol-lsp").status, "ready");
    assert.equal(getLazyService(pi, "protocol-dap").status, "ready");
    assert.equal(lspOk.details.initialized, true);
    assert.equal(dapOk.details.initialized, true);
    await disposeLazyServices(pi);
  }
});

// ---------------------------------------------------------------------------
// 4. 统一工具执行契约单一执行路径（P4 收官）
// ---------------------------------------------------------------------------

test("unified contract provides single-pass pipeline across tool-contract, result-middleware, tool-executor, and protocol-adapters", async () => {
  const stages = [];
  const descriptor = protocolToolDescriptor({
    name: "lsp_probe",
    kind: "lsp",
    mode: "memory",
    inputSchema: {
      type: "object",
      required: ["documentPath"],
      properties: { documentPath: { type: "string", minLength: 1 } }
    },
    resultContract: { required: ["ok", "data.uri"] }
  });
  assert.equal(descriptor.risk, "low");

  const adapterExec = createProtocolAdapterExecutor({
    descriptor,
    transport: async (req, ctx) => {
      stages.push(ctx[CONTRACT_PIPELINE_SYMBOL].singlePass);
      return { ok: true, data: { uri: `file://${req.documentPath}` } };
    }
  });

  const outcome = await adapterExec({ toolName: "lsp_probe", arguments: { documentPath: "src/index.mjs" } });
  assert.equal(outcome.ok, true);
  assert.deepEqual(stages, [true]);
  assert.equal(validateToolOutcome(outcome, descriptor).ok, true);

  // 同一调用不会经过两套结果校验
  const middleware = createResultMiddleware({ lsp_probe: { required: ["data.missingField"] } });
  const plan = await executeToolPlan(
    [{
      id: "n1",
      toolName: "lsp_probe",
      args: { documentPath: "a.js" },
      descriptor: toolDescriptor({ name: "lsp_probe", resultContract: { required: ["ok"] } })
    }],
    async () => ({ ok: true }),
    { resultMiddleware: middleware }
  );
  assert.equal(plan.status, "completed");
});

// ---------------------------------------------------------------------------
// 5. Reliability Harness 拆分模块（observability / budget / loop / approval）
// ---------------------------------------------------------------------------

test("observability telemetry sink redacts secrets and never writes traces to disk", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-trace-redact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sink = createMemoryTelemetrySink();
  const secretToken = ["sk", "proj", "abcdefghijklmnop123456"].join("-");
  const writeBody = "const SECRET_PAYLOAD_SHOULD_NEVER_PERSIST = true;";

  const sanitized = redactSensitiveValue({
    toolName: "edit",
    apiKey: secretToken,
    command: `curl -H "Authorization: Bearer ${secretToken}" https://example.com`,
    nested: { authorization: `Bearer ${secretToken}` }
  });
  assert.equal(sanitized.apiKey, "[REDACTED]");
  assert.equal(sanitized.nested.authorization, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(sanitized), new RegExp(secretToken));

  const env = sink.emit({
    source: "reliability",
    event: "tool_allowed",
    data: {
      toolName: "write",
      path: "src/secret.mjs",
      note: `token=${secretToken}`,
      bodyPreviewLen: writeBody.length
    }
  });
  assert.equal(sink.query().length, 1);
  assert.doesNotMatch(JSON.stringify(env), new RegExp(secretToken));
  assert.equal(fs.existsSync(path.join(root, "traces.jsonl")), false);
});

test("budget-guard, loop-guard, and approval-flow enforce limits, cost brake, loop stop, and externalEditPolicy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-harness-guards-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // budget-guard
  const state = {
    mode: "enforce",
    phase: "planning",
    toolCallsThisTurn: 0,
    highRiskCallsThisTurn: 0,
    costBrakeTriggered: false,
    costWarned: false,
    blockedCalls: 0,
    approvedCalls: 0,
    batchApprovedTurn: false
  };
  const cfg = {
    traceDir: ".pi/runtime",
    limits: { maxToolCallsPerTurn: 2, maxHighRiskCallsPerTurn: 1, maxRepairAttemptsPerError: 1, maxRepeatedCalls: 2 },
    costBrake: { enabled: true, maxSessionCostUsd: 1.0, warnAtFraction: 0.8 },
    approval: { externalEditPolicy: "deny", externalEditRoots: [], writesOutsideWorkspace: true, webQueue: { enabled: false, timeoutMs: 1000 }, denyRephrase: true, batchPerTurn: true }
  };
  assert.equal(checkTurnToolLimits(state, cfg, { risk: "low" }), null);
  assert.equal(checkTurnToolLimits(state, cfg, { risk: "high" }), null);
  assert.match(checkTurnToolLimits(state, cfg, { risk: "low" }), /tool-call limit exceeded/);

  const costlyCtx = {
    hasUI: false,
    sessionManager: {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 1.25 } } } }]
    }
  };
  const traceEvents = [];
  applyCostBrakeAtTurnEnd({ state, config: cfg, ctx: costlyCtx, trace: (_c, ev) => traceEvents.push(ev) });
  assert.equal(state.costBrakeTriggered, true);
  assert.ok(traceEvents.includes("cost_brake_triggered"));
  const brakeCheck = checkCostBrakeBeforeCall({ state, config: cfg, ctx: costlyCtx, classification: { risk: "high" } });
  assert.equal(brakeCheck.blocked, true);

  // loop-guard
  const loopState = createLoopGuardState();
  const r1 = checkRepeatedCallLimit(loopState, { toolName: "bash", input: { command: "ls" }, maxRepeatedCalls: 2, mode: "enforce" });
  const r2 = checkRepeatedCallLimit(loopState, { toolName: "bash", input: { command: "ls" }, maxRepeatedCalls: 2, mode: "enforce" });
  assert.equal(r1.stopped, false);
  assert.equal(r2.stopped, true);

  const v1 = validateAndTrackRepair(loopState, { toolName: "write", input: {}, cwd: root, maxRepairAttemptsPerError: 1 });
  const v2 = validateAndTrackRepair(loopState, { toolName: "write", input: {}, cwd: root, maxRepairAttemptsPerError: 1 });
  assert.equal(v1.repair.allowed, true);
  assert.equal(v2.repair.allowed, false);
  assert.match(v2.reason, /REPAIR_EXHAUSTED/);

  // approval-flow: externalEditPolicy + fail-closed headless without webQueue
  const deniedExternal = resolveExternalEditPolicy(path.resolve(root, "..", "outside.txt"), cfg, root);
  assert.equal(deniedExternal.risk, "blocked");
  const headlessResult = await requestToolApproval({
    event: { toolCallId: "tc-headless", toolName: "bash", input: { command: "rm -rf /tmp/x" } },
    ctx: makeMockCtx(root, { hasUI: false }),
    state,
    config: cfg,
    projectRoot: root,
    classification: { risk: "high", reason: "recursive deletion", approval: true },
    decision: { toolName: "bash" },
    trace: () => {},
    updateStatus: () => {}
  });
  assert.equal(headlessResult.approved, false);
  assert.equal(headlessResult.block.block, true);
});

// ---------------------------------------------------------------------------
// 6. 巨石文件拆分规模与配置门面兼容校验
// ---------------------------------------------------------------------------

test("reliability-harness core entry is <= 350 lines and equaxis-config facade matches split modules", () => {
  const harnessLines = fs.readFileSync(path.join(repoRoot, ".pi/extensions/reliability-harness.ts"), "utf8").split(/\r?\n/).length;
  assert.ok(harnessLines <= 350, `expected reliability-harness.ts <= 350 lines, got ${harnessLines}`);

  assert.equal(facadeConfig.DEFAULT_EQUAXIS_CONFIG, DEFAULT_EQUAXIS_CONFIG);
  assert.equal(facadeConfig.mergeConfig, mergeConfig);
  assert.equal(facadeConfig.migrateEquaxisConfig, migrateEquaxisConfig);
  assert.equal(facadeConfig.validateEquaxisConfig, validateEquaxisConfig);
});
