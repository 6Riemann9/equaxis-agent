import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig, mergeConfig, validateEquaxisConfig } from "../src/equaxis-config.mjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-config-"));
  fs.mkdirSync(path.join(root, ".pi"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("merges nested reliability defaults before validation", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "reliability.json"), JSON.stringify({ limits: { maxToolCallsPerTurn: 7 } }));
  const config = loadConfig(root);
  assert.equal(config.limits.maxToolCallsPerTurn, 7);
  assert.equal(config.limits.maxHighRiskCallsPerTurn, 3);
  assert.equal(config.trace.maxFiles, 3);
});

test("rejects unsafe or nonsensical reliability settings", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "reliability.json"), JSON.stringify({ traceDir: "../outside" }));
  assert.throws(() => loadConfig(root), /must stay inside the workspace/);
  fs.writeFileSync(path.join(root, ".pi", "reliability.json"), JSON.stringify({ limits: { maxToolCallsPerTurn: -1 } }));
  assert.throws(() => loadConfig(root), /maxToolCallsPerTurn/);
});

test("rejects invalid memory bounds and external roots", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "memory.json"), JSON.stringify({ recallLimit: 0 }));
  assert.throws(() => loadEquaxisConfig(root), /recallLimit/);
  fs.writeFileSync(path.join(root, ".pi", "memory.json"), JSON.stringify({ rootDir: "../shared-memory" }));
  assert.throws(() => loadEquaxisConfig(root), /must stay inside the workspace/);
});

test("merges and validates memory governance configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    memory: { governance: { auditPath: ".pi/memory-audit.jsonl", retentionDays: { cold: 30 } } }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.memory.governance.enabled, true);
  assert.equal(config.memory.governance.auditPath, ".pi/memory-audit.jsonl");
  assert.deepEqual(config.memory.governance.retentionDays, { hot: 3650, warm: 365, cold: 30 });

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    memory: { governance: { auditPath: "../outside" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /memory\.governance\.auditPath.*workspace/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    memory: { governance: { retentionDays: { cold: 0 } } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /memory\.governance\.retentionDays\.cold/);
});

test("merges and validates runtime gate configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    runtime: { gates: { minBenchmarkPassRate: 0.9, maxLatencyMs: 45000 } }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.runtime.gates.enabled, true);
  assert.equal(config.runtime.gates.minBenchmarkPassRate, 0.9);
  assert.equal(config.runtime.gates.maxLatencyMs, 45000);
  assert.equal(config.runtime.gates.maxUnitCostUsd, 0.05);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    runtime: { gates: { minBenchmarkPassRate: 2 } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /runtime\.gates\.minBenchmarkPassRate/);
});

test("validates optional advisor configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    advisor: { enabled: true, provider: "openai", model: "reviewer", mode: "recommend", triggers: ["high_risk_tool"], complexPlanStepThreshold: 2 }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.advisor.enabled, true);
  assert.equal(config.advisor.model, "reviewer");
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1, advisor: { mode: "execute" } }));
  assert.throws(() => loadEquaxisConfig(root), /advisor.mode/);
});

test("migrates legacy unified config aliases before validation", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 0,
    runtimeProfile: "full",
    reliabilityTraceDir: ".pi/legacy-runtime",
    protocols: {
      typescript: { command: "typescript-language-server", args: ["--stdio"] },
      pythonDebug: { command: "python", args: ["-m", "debugpy.adapter"] }
    },
    evaluation: { eventDir: ".pi/legacy-eval", costRegressionLimit: 0.3, confidenceLevel: 2.58 },
    subagents: { timeoutMs: 45000, maxRetries: 2, stateDir: ".pi/legacy-subagents", isolationOutputRoot: ".pi/legacy-isolated" }
  }));
  const config = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(config.runtime.profile, "full");
  assert.equal(config.reliability.traceDir, ".pi/legacy-runtime");
  assert.equal(config.protocols.lsp.command, "typescript-language-server");
  assert.deepEqual(config.protocols.dap.args, ["-m", "debugpy.adapter"]);
  assert.equal(config.evaluation.rootDir, ".pi/legacy-eval");
  assert.equal(config.evaluation.maxCostRegression, 0.3);
  assert.equal(config.evaluation.confidenceZ, 2.58);
  assert.equal(config.subagents.budgets.timeoutMs, 45000);
  assert.equal(config.subagents.budgets.maxRetries, 2);
  assert.equal(config.subagents.persistence.rootDir, ".pi/legacy-subagents");
  assert.equal(config.subagents.isolation.outputRoot, ".pi/legacy-isolated");
});

test("rejects unsupported future unified config versions", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 99 }));
  assert.throws(() => loadEquaxisConfig(root), /schemaVersion.*unsupported/);
});

test("uses the unified config as the source of truth", (t) => {
  const root = workspace(t);
  const externalRoot = path.resolve(root, "..", "approved-external");
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    reliability: {
      approval: {
        externalEditPolicy: "auto",
        externalEditRoots: [externalRoot]
      }
    },
    memory: { enabled: false }
  }));
  const config = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.reliability.approval.externalEditPolicy, "auto");
  // The project layer is UNIONed with the built-in defaults, so an override can
  // never silently drop the default `<workspace>` root; the reported value is
  // the effective set, not a verbatim echo of the file.
  assert.deepEqual(config.reliability.approval.externalEditRoots, ["<workspace>", externalRoot]);
  assert.equal(config.memory.enabled, false);
  assert.equal(loadConfig(root).approval.externalEditPolicy, "auto");
});

test("requires explicit roots for automatic external approval", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    reliability: { approval: { externalEditPolicy: "auto", externalEditRoots: [] } }
  }));
  // An empty *project* list inherits the built-in `<workspace>` default through
  // the union, so this is a valid configuration rather than a hard error.
  const config = loadEquaxisConfig(root);
  assert.deepEqual(config.reliability.approval.externalEditRoots, ["<workspace>"]);
  assert.equal(config.reliability.approval.externalEditPolicy, "auto");

  // The guard itself is still enforced on the effective value, which is what
  // protects a config that genuinely ends up with nothing to auto-approve.
  const bare = workspace(t);
  fs.writeFileSync(path.join(bare, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }));
  const stripped = mergeConfig(DEFAULT_EQUAXIS_CONFIG, {});
  stripped.reliability.approval.externalEditPolicy = "auto";
  stripped.reliability.approval.externalEditRoots = [];
  assert.throws(() => validateEquaxisConfig(stripped, path.join(bare, ".pi", "equaxis.json")), /must not be empty/);
});

test("merges and validates evaluation configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    evaluation: { rootDir: ".pi/eval-state", minSamples: 12, minSuccessRateDelta: 0.05, maxLatencyRegression: 0.2, maxCostRegression: 0.25, confidenceZ: 2.58 }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.evaluation.enabled, true);
  assert.equal(config.evaluation.rootDir, ".pi/eval-state");
  assert.equal(config.evaluation.minSamples, 12);
  assert.equal(config.evaluation.minSuccessRateDelta, 0.05);
  assert.equal(config.evaluation.maxLatencyRegression, 0.2);
  assert.equal(config.evaluation.maxCostRegression, 0.25);
  assert.equal(config.evaluation.confidenceZ, 2.58);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    evaluation: { rootDir: "../outside" }
  }));
  assert.throws(() => loadEquaxisConfig(root), /evaluation\.rootDir.*workspace/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    evaluation: { minSuccessRateDelta: 2 }
  }));
  assert.throws(() => loadEquaxisConfig(root), /evaluation\.minSuccessRateDelta/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    evaluation: { maxCostRegression: -1 }
  }));
  assert.throws(() => loadEquaxisConfig(root), /evaluation\.maxCostRegression/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    evaluation: { confidenceZ: 11 }
  }));
  assert.throws(() => loadEquaxisConfig(root), /evaluation\.confidenceZ/);
});

test("merges and validates subagent runtime configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: {
      maxConcurrent: 4,
      budgets: { timeoutMs: 30000, maxRetries: 2 },
      persistence: { rootDir: ".pi/subagent-state" },
      isolation: { outputRoot: ".pi/agents" }
    }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.subagents.maxConcurrent, 4);
  assert.equal(config.subagents.budgets.timeoutMs, 30000);
  assert.equal(config.subagents.budgets.maxRetries, 2);
  assert.equal(config.subagents.persistence.enabled, true);
  assert.equal(config.subagents.persistence.rootDir, ".pi/subagent-state");
  assert.equal(config.subagents.isolation.enabled, true);
  assert.equal(config.subagents.isolation.scrubEnv, true);
  assert.equal(config.subagents.isolation.outputRoot, ".pi/agents");

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { isolation: { outputRoot: "../outside" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /subagents\.isolation\.outputRoot.*workspace/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { budgets: { timeoutMs: 50 } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /subagents\.budgets\.timeoutMs/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { budgets: { maxRetries: 9 } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /subagents\.budgets\.maxRetries/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { persistence: { rootDir: "../outside" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /subagents\.persistence\.rootDir.*workspace/);
});

test("merges and validates protocol adapter configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    protocols: { lsp: { command: "typescript-language-server", args: ["--stdio"], requestTimeoutMs: 30000 } }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.protocols.lsp.command, "typescript-language-server");
  assert.deepEqual(config.protocols.lsp.args, ["--stdio"]);
  assert.equal(config.protocols.lsp.requestTimeoutMs, 30000);
  assert.equal(config.protocols.lsp.allowCommandOverride, false);
  // The DAP adapter default is 30s here (the local line raised it from 15s:
  // debugpy's launch handshake can exceed 15s on a cold Python start).
  assert.equal(config.protocols.dap.requestTimeoutMs, 30000);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    protocols: { dap: { cwd: "../outside" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /protocols\.dap\.cwd.*workspace/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    protocols: { lsp: { requestTimeoutMs: 10 } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /protocols\.lsp\.requestTimeoutMs/);
});

test("rejects unknown keys in built-in config sections (DSH discipline)", (t) => {
  const root = workspace(t);
  const cases = [
    { schemaVersion: 1, reliability: { maxToolCallsPerTurnn: 5 } },
    { schemaVersion: 1, memory: { dream: { maxEntriez: 3 } } },
    { schemaVersion: 1, subagents: { budgetz: {} } },
    { schemaVersion: 1, skills: { autoInjct: true } }
  ];
  for (const raw of cases) {
    fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify(raw));
    assert.throws(() => loadConfig(root), /unknown key/, JSON.stringify(raw));
  }
});

test("known keys including recent additions still load and legacy reliability.eval is ignored cleanly", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { evidence: { enabled: false } },
    reliability: { eval: { cohort: "train", versionId: "v1" } },
    memory: { segmentation: { enabled: true, threshold: 0.7, maxSegmentChars: 2000 } }
  }));
  const config = loadConfig(root);
  assert.equal(config.unified.subagents.evidence.enabled, false);
  assert.equal(config.unified.reliability.eval, undefined);
  assert.equal(config.unified.memory.segmentation.threshold, 0.7);
});

test("merges and validates sandbox section and blocks unsafe ssh host", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    sandbox: {
      defaultTier: "os-sandbox",
      network: { policy: "allowlist", allowedHosts: ["registry.npmjs.org"] },
      windows: { maxMemoryMb: 1024 }
    }
  }));
  const config = loadEquaxisConfig(root);
  assert.equal(config.sandbox.enabled, true);
  assert.equal(config.sandbox.defaultTier, "os-sandbox");
  assert.deepEqual(config.sandbox.network.allowedHosts, ["registry.npmjs.org"]);
  assert.equal(config.sandbox.windows.maxMemoryMb, 1024);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    sandbox: { ssh: { host: "-oProxyCommand=evil" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /sandbox\.ssh\.host/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    sandbox: { unknownOption: true }
  }));
  assert.throws(() => loadEquaxisConfig(root), /unknown key/);
});

test("merges and validates observability and otlp configuration", (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    observability: {
      storage: "workspace",
      redactionMode: "preview",
      otlp: {
        enabled: true,
        endpoint: "http://127.0.0.1:4318",
        serviceName: "equaxis-demo",
        flushIntervalMs: 2500,
        maxBatchSize: 16
      }
    }
  }));
  const untrustedConfig = loadEquaxisConfig(root);
  assert.equal(untrustedConfig.observability.redactionMode, "full");
  assert.equal(untrustedConfig.observability.otlp.enabled, false);

  const config = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(config.observability.enabled, true);
  assert.equal(config.observability.persist, true);
  assert.equal(config.observability.storage, "workspace");
  assert.equal(config.observability.redactionMode, "preview");
  assert.equal(config.observability.otlp.enabled, true);
  assert.equal(config.observability.otlp.endpoint, "http://127.0.0.1:4318");
  assert.equal(config.observability.otlp.serviceName, "equaxis-demo");
  assert.equal(config.observability.otlp.flushIntervalMs, 2500);
  assert.equal(config.observability.otlp.maxBatchSize, 16);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    observability: { otlp: { endpoint: "ftp://invalid-collector" } }
  }));
  assert.throws(() => loadEquaxisConfig(root), /observability\.otlp\.endpoint/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    observability: { redactionMode: "unsafe" }
  }));
  assert.throws(() => loadEquaxisConfig(root), /observability\.redactionMode/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    observability: { unknownObsKey: 1 }
  }));
  assert.throws(() => loadEquaxisConfig(root), /unknown key/);
});

test("supports custom absolute memory.rootDir, desktop config, and repo equaxis.json matches schema", (t) => {
  const root = workspace(t);
  const absMemory = path.join(os.tmpdir(), "equaxis-custom-mem");
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    memory: { rootDir: absMemory },
    desktop: { home: path.join(os.tmpdir(), "equaxis-desktop-home") }
  }));
  const config = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(config.memory.rootDir, absMemory);
  assert.ok(config.desktop.home.includes("equaxis-desktop-home"));

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    unknownTopSection: true
  }));
  assert.throws(() => loadEquaxisConfig(root), /unknown key/);

  // 仓内 .pi/equaxis.json 必须满足 .pi/equaxis.schema.json 校验（无未知字段、无缺失必填项、memory.backend 不含 native）
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const repoConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "equaxis.json"), "utf8"));
  const repoSchema = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "equaxis.schema.json"), "utf8"));
  for (const reqKey of repoSchema.required ?? []) {
    assert.ok(reqKey in repoConfig, `missing required top-level key ${reqKey} in .pi/equaxis.json`);
  }
  for (const key of Object.keys(repoConfig)) {
    assert.ok(key in repoSchema.properties, `unknown top-level key ${key} in .pi/equaxis.json`);
  }
  assert.equal("desktop" in repoSchema.properties, true);
  assert.deepEqual(repoSchema.properties.memory.properties.backend.enum, ["file", "unconfigured"]);

  // compaction.contextHygiene 局部覆写深度合并与合法性校验
  const customRoot = workspace(t);
  fs.writeFileSync(path.join(customRoot, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    compaction: { enabled: true, strategy: "snapcompact", contextHygiene: { spillByteLimit: 16384 } }
  }));
  const mergedHygiene = loadEquaxisConfig(customRoot);
  assert.deepEqual(mergedHygiene.compaction.contextHygiene, {
    maxPins: 8, maxPinTotalBytes: 4096, maxPinItemBytes: 1024, maxDiscardedBranches: 16,
    spillByteLimit: 16384,
    spillLineLimit: 300,
    headLines: 60,
    tailLines: 40
  });

  fs.writeFileSync(path.join(customRoot, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    compaction: { enabled: true, strategy: "snapcompact", contextHygiene: { spillByteLimit: 100 } }
  }));
  assert.throws(() => loadEquaxisConfig(customRoot), /compaction\.contextHygiene\.spillByteLimit/);

  fs.writeFileSync(path.join(customRoot, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    compaction: { enabled: true, strategy: "snapcompact", contextHygiene: { extraFlag: true } }
  }));
  assert.throws(() => loadEquaxisConfig(customRoot), /unknown key/);
});

test("Wave1 regression: validates compaction numeric/boolean fields, intentGate.patterns[], and syncs schema with DEFAULT_EQUAXIS_CONFIG", (t) => {
  assert.equal(DEFAULT_EQUAXIS_CONFIG.subagents.isolation.tier, undefined);
  const root = workspace(t);
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    subagents: { isolation: { tier: "os-sandbox" } }
  }));
  assert.equal(loadEquaxisConfig(root, { trustProjectConfig: true }).subagents.isolation.tier, "os-sandbox");

  // Invalid compaction fields
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    compaction: { enabled: true, strategy: "snapcompact", thresholdPercent: 150 }
  }));
  assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), /compaction\.thresholdPercent/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    compaction: { enabled: true, strategy: "snapcompact", midTurnEnabled: "yes" }
  }));
  assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), /compaction\.midTurnEnabled/);

  // Invalid intentGate.patterns entries
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    intentGate: { enabled: true, patterns: [{ regex: "[unclosed", inject: "hi" }] }
  }));
  assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), /intentGate\.patterns\[0\]\.regex/);

  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    intentGate: { enabled: true, patterns: [{ regex: "ok", inject: "hi", extra: true }] }
  }));
  assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), /intentGate\.patterns\[0\]\.extra/);

  // Valid intentGate pattern passes for trusted project
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    intentGate: { enabled: true, patterns: [{ regex: "\\bship\\b", inject: "ship carefully", description: "release" }] }
  }));
  const loaded = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(loaded.intentGate.patterns.length, 1);

  // .pi/equaxis.schema.json removes deprecated "standard" profile and accepts DEFAULT_EQUAXIS_CONFIG keys
  const schemaPath = path.resolve(process.cwd(), ".pi", "equaxis.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  assert.deepEqual(schema.properties.runtime.properties.profile.enum, ["raw", "minimal", "full"]);
  const validateNode = (val, sch, loc = "$") => {
    if (sch.const !== undefined) assert.equal(val, sch.const, loc);
    if (sch.oneOf) {
      assert.ok(sch.oneOf.some((sub) => {
        try { validateNode(val, sub, loc); return true; } catch { return false; }
      }), `${loc} failed oneOf`);
      return;
    }
    if (sch.enum) assert.ok(sch.enum.includes(val), `${loc}: ${val} not in ${sch.enum}`);
    if (val && typeof val === "object" && !Array.isArray(val) && sch.properties) {
      for (const req of sch.required ?? []) assert.ok(req in val, `${loc} missing required ${req}`);
      for (const [k, v] of Object.entries(val)) {
        assert.ok(k in sch.properties || sch.additionalProperties !== false, `${loc} unexpected key ${k}`);
        if (k in sch.properties) validateNode(v, sch.properties[k], `${loc}.${k}`);
      }
    }
  };
  validateNode(DEFAULT_EQUAXIS_CONFIG, schema);
});

