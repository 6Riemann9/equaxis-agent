import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  STRUCTURAL_METADATA_KEYS,
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  computeMetricsSnapshot,
  createDiagnosticBundle,
  createDoctorRegistry,
  createOtlpHttpExporter,
  createRotatingJsonlStore,
  createTelemetryHub,
  openProjectTelemetryReadOnly,
  redactSensitiveValue,
  redactWithStats,
  resolveGitCommonRoot,
  resolveOtlpConfig,
  resolveTelemetryRoot,
  stripSourceBodyAndRedact
} from "#observability";
import {
  createExtensionRuntimeServices,
  getWorkspaceTelemetryHub,
  resetTelemetryHubs
} from "../src/extension-runtime-services.mjs";
import { createPiJsonExecutor } from "../src/subagent-executor.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("redactWithStats covers all 7 secret rules, structural whitelist, preview mode without double-redaction, and circular structures", () => {
  const openAiKey = ["sk", "proj", "abcdefghijklmnop123456"].join("-");
  const anthropicKey = ["sk", "ant", "api03_abcdefghijklmnop"].join("-");
  const ghKey = ["ghp", "1234567890abcdefghij"].join("_");
  const slackKey = ["xoxb", "1234567890", "abcdefghijkl"].join("-");
  const googleKey = ["AIza", "SyAbCdEfGhIjKlMnOpQrStUvWxYz12345678"].join("");
  const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const pem = ["-----BEGIN RSA PRIVATE KEY-----", "MIIBOgIBAAJBALeB", "-----END RSA PRIVATE KEY-----"].join("\n");
  const uri = "https://alice:s3cr3tPassw0rd@example.com/repo.git";
  const bearer = "Authorization: Bearer super_secret_bearer_token_999";
  const kv = `token=${openAiKey} password="my_plain_password"`;

  // full mode + circular ref
  const cyclic = { label: "root" };
  cyclic.self = cyclic;

  const full = redactWithStats(
    {
      pem,
      uri,
      awsKey,
      openAiKey,
      anthropicKey,
      ghKey,
      slackKey,
      googleKey,
      jwt,
      bearer,
      kv,
      traceId: "abcdef1234567890abcdef1234567890",
      promptSha: "token_abcdef_keep_structural",
      sessionUsage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 64, totalTokens: 214 },
      accessToken: "should-become-exact-redacted",
      apiKey: "should-become-exact-redacted",
      cyclic
    },
    { mode: "full" }
  );

  const json = JSON.stringify(full.value);
  assert.doesNotMatch(json, /s3cr3tPassw0rd/);
  assert.doesNotMatch(json, /IOSFODNN7EXAMPLE/);
  assert.doesNotMatch(json, /abcdefghijklmnop123456/);
  assert.doesNotMatch(json, /super_secret_bearer_token_999/);
  assert.doesNotMatch(json, /my_plain_password/);
  assert.doesNotMatch(json, /MIIBOgIBAAJBALeB/);
  assert.equal(full.value.apiKey, "[REDACTED]");
  assert.equal(full.value.accessToken, "[REDACTED]");
  assert.deepEqual(full.value.sessionUsage, { inputTokens: 120, outputTokens: 30, cacheReadTokens: 64, totalTokens: 214 });
  assert.equal(full.value.cyclic.self, "[CIRCULAR]");
  assert.equal(full.value.traceId, "abcdef1234567890abcdef1234567890");
  assert.equal(full.value.promptSha, "token_abcdef_keep_structural");
  assert.ok(STRUCTURAL_METADATA_KEYS.has("traceId"));
  assert.ok(full.stats.total >= 10);
  assert.ok(full.stats.byRule.private_key >= 1);
  assert.ok(full.stats.byRule.credential_uri >= 1);
  assert.ok(full.stats.byRule.aws_access_key >= 1);
  assert.ok(full.stats.byRule.provider_api_key >= 5);
  assert.ok(full.stats.byRule.jwt >= 1);
  assert.ok(full.stats.byRule.bearer >= 1);
  assert.ok(full.stats.byRule.key_value_secret >= 1);
  assert.equal(full.stats.byRule.sensitive_key, 2);

  // redactSensitiveValue legacy compatibility
  assert.equal(redactSensitiveValue({ token: "raw" }).token, "[REDACTED]");

  // preview mode: token=sk-proj-... must NOT double-redact or double-count
  const preview = redactWithStats({ line: `token=${openAiKey}` }, { mode: "preview" });
  assert.match(preview.value.line, /^token=sk-p…\[REDACTED:provider_api_key\]…56$/);
  assert.equal(preview.stats.total, 1);
  assert.deepEqual(preview.stats.byRule, { provider_api_key: 1 });

  // disabled mode: no redaction
  const disabled = redactWithStats({ apiKey: "keep-raw" }, { mode: "disabled" });
  assert.equal(disabled.value.apiKey, "keep-raw");
  assert.equal(disabled.stats.total, 0);
});

test("resolveTelemetryRoot shares directory across git worktrees and stays strictly read-only", (t) => {
  const base = makeTmpDir(t, "equaxis-paths-");
  const homeDir = path.join(base, "home");
  const mainRepo = path.join(base, "repo");
  const worktree = path.join(base, "repo-wt");
  fs.mkdirSync(path.join(mainRepo, ".git"), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });

  const execStub = (_cmd, _args, opts) => {
    if (path.resolve(opts.cwd) === path.resolve(mainRepo)) return ".git\n";
    if (path.resolve(opts.cwd) === path.resolve(worktree)) return `${path.join(mainRepo, ".git")}\n`;
    throw new Error("not a git repo");
  };

  assert.equal(resolveGitCommonRoot(worktree, { execFileSyncImpl: execStub }), fs.realpathSync.native(mainRepo));

  const mainRoot = resolveTelemetryRoot({
    cwd: mainRepo,
    homeDir,
    execFileSyncImpl: execStub
  });
  const wtRoot = resolveTelemetryRoot({
    cwd: worktree,
    homeDir,
    execFileSyncImpl: execStub
  });
  assert.equal(mainRoot, wtRoot);
  assert.ok(mainRoot.startsWith(homeDir));

  // storage: "workspace"
  const wsRoot = resolveTelemetryRoot({ cwd: mainRepo, storage: "workspace" });
  assert.equal(wsRoot, path.join(path.resolve(mainRepo), ".equaxis", "runtime", "telemetry"));

  // EQUAXIS_HOME override + read-only zero directory creation
  const roSnap = openProjectTelemetryReadOnly({
    cwd: worktree,
    env: { ...process.env, EQUAXIS_HOME: path.join(base, "env-home") }
  });
  assert.equal(roSnap.exists, false);
  assert.equal(roSnap.metrics.totalEvents, 0);
  assert.equal(fs.existsSync(path.join(base, "env-home")), false);
  assert.equal(fs.existsSync(mainRoot), false);
});

test("createRotatingJsonlStore lazily creates dir, rotates files by size, skips corrupt lines, and filters reads", (t) => {
  const base = makeTmpDir(t, "equaxis-store-");
  const dir = path.join(base, "telemetry");
  const store = createRotatingJsonlStore({
    dir,
    fileName: "events.jsonl",
    maxFileBytes: 4096,
    maxFiles: 3
  });

  // read before any append must not create dir
  assert.deepEqual(store.readEvents(), []);
  assert.equal(fs.existsSync(dir), false);

  const payload = "x".repeat(380);
  for (let i = 0; i < 20; i += 1) {
    const res = store.append({
      timestamp: `2026-12-03T00:00:${String(i).padStart(2, "0")}.000Z`,
      source: i % 2 === 0 ? "reliability" : "harness-panel",
      event: i === 19 ? "special" : "tick",
      level: "info",
      data: { i, payload }
    });
    assert.equal(res.ok, true);
  }

  assert.equal(fs.existsSync(store.filePath), true);
  assert.equal(fs.existsSync(path.join(dir, "events.1.jsonl")), true);

  // inject a corrupt line into active file
  fs.appendFileSync(store.filePath, "{corrupt json line\n", "utf8");
  const all = store.readEvents({ includeArchives: true });
  assert.equal(all.length, 20);
  assert.equal(store.stats().corruptLines, 1);

  const filtered = store.readEvents({ includeArchives: true, source: "harness-panel", event: "special" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].data.i, 19);
});

test("createTelemetryHub aggregates metrics accurately across extensions with deduplication and diagnostic counters", () => {
  const brokenStore = {
    append() {
      return { ok: false, error: "disk full" };
    }
  };
  const hub = createTelemetryHub({ maxEvents: 50, store: brokenStore });
  const reliability = hub.scoped("reliability");
  const panel = hub.scoped("harness-panel");
  const prefix = hub.scoped("prefix-stability");

  const received = [];
  hub.subscribe((ev) => received.push(`${ev.source}:${ev.event}`));
  hub.subscribe(() => {
    throw new Error("boom listener");
  });

  // tool_exec_end + tool_result sharing same toolCallId must be deduplicated
  panel.emit({
    event: "tool_exec_end",
    kind: "tool",
    status: "ok",
    sessionId: "s1",
    data: { toolCallId: "tc-1", toolName: "read", isError: false }
  });
  reliability.emit({
    event: "tool_result",
    kind: "tool",
    status: "ok",
    sessionId: "s1",
    durationMs: 20,
    data: { toolCallId: "tc-1", toolName: "read", isError: false, durationMs: 20 }
  });
  reliability.emit({
    event: "tool_result",
    kind: "tool",
    status: "error",
    sessionId: "s1",
    durationMs: 100,
    data: { toolCallId: "tc-2", toolName: "bash", isError: true, durationMs: 100 }
  });
  panel.emit({
    event: "provider_response",
    kind: "llm",
    sessionId: "s1",
    data: { provider: "openai", model: "gpt-4o", httpStatus: 200 }
  });

  // Same session cumulative turn_end values must NOT double-add across turns
  reliability.emit({
    event: "turn_end",
    kind: "llm",
    sessionId: "s1",
    data: {
      costUsd: 0.12,
      sessionUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 30, cacheCreationTokens: 10, totalTokens: 190 }
    }
  });
  reliability.emit({
    event: "turn_end",
    kind: "llm",
    sessionId: "s1",
    data: {
      costUsd: 0.25,
      sessionUsage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 90, cacheCreationTokens: 10, totalTokens: 380 }
    }
  });
  // Different session adds cleanly
  reliability.emit({
    event: "turn_end",
    kind: "llm",
    sessionId: "s2",
    data: {
      costUsd: 0.15,
      sessionUsage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 10, cacheCreationTokens: 0, totalTokens: 80 }
    }
  });

  prefix.emit({
    event: "prefix_stability",
    kind: "prefix",
    data: { stableRatio: 0.8 }
  });
  prefix.emit({
    event: "prefix_stability",
    kind: "prefix",
    data: { stableRatio: 1.0 }
  });

  const stats = hub.stats();
  assert.equal(stats.totalEmitted, 9);
  assert.equal(stats.writeErrors, 9);
  assert.equal(stats.subscriberErrors, 9);
  assert.equal(received.length, 9);

  const metrics = hub.metrics();
  assert.equal(metrics.toolCalls, 2);
  assert.equal(metrics.toolErrors, 1);
  assert.equal(metrics.toolSuccessRate, 0.5);
  assert.equal(metrics.avgToolLatencyMs, 60);
  assert.equal(metrics.p95ToolLatencyMs, 100);
  assert.equal(metrics.llmCalls, 1);
  assert.equal(metrics.costUsd, 0.4);
  assert.deepEqual(metrics.usage, {
    inputTokens: 250,
    outputTokens: 100,
    cacheReadTokens: 100,
    cacheCreationTokens: 10,
    totalTokens: 460
  });
  assert.deepEqual(metrics.prefixStability, {
    samples: 2,
    avgRatio: 0.9,
    minRatio: 0.8,
    lastRatio: 1
  });
  assert.equal(metrics.diagnostics.writeErrors, 9);
  assert.equal(metrics.diagnostics.subscriberErrors, 9);

  // Verify standalone computeMetricsSnapshot agrees
  assert.equal(computeMetricsSnapshot([]).toolSuccessRate, 1);
});

test("OTLP/HTTP JSON exporter sends nested turn -> chat/tool GenAI spans, stays inactive by default, and handles collector errors", async (t) => {
  // Inactive by default
  const noop = createOtlpHttpExporter({ env: {} });
  assert.equal(noop.active, false);
  assert.equal(noop.enqueueSpan({ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "x" }), false);
  const idleFlush = await noop.flush();
  assert.deepEqual(idleFlush, { ok: true, active: false, exported: 0 });
  assert.equal(resolveOtlpConfig({}, {}).active, false);

  const requests = [];
  let responseCode = 200;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
      });
      res.writeHead(responseCode, { "content-type": "application/json" });
      res.end(responseCode === 200 ? "{}" : JSON.stringify({ error: "collector error" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const secret = ["sk", "proj", "collector_secret_token_9999"].join("-");
  const exporter = createOtlpHttpExporter({
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20otel-collector-token,x-org=equaxis",
      OTEL_SERVICE_NAME: "equaxis-test-svc"
    },
    flushIntervalMs: 60_000
  });
  t.after(async () => {
    await exporter.shutdown();
  });

  assert.equal(exporter.active, true);
  const hub = createTelemetryHub({ otlp: exporter });

  const turnSpan = hub.startSpan({
    name: "turn 1",
    kind: "INTERNAL",
    key: "active-turn",
    sessionId: "sess-otlp-1",
    attributes: { provider: "openai", model: "gpt-4o" }
  });
  const chatSpan = hub.startSpan({
    name: "chat gpt-4o",
    kind: "CLIENT",
    parentSpanId: turnSpan.spanId,
    sessionId: "sess-otlp-1",
    attributes: { provider: "openai", model: "gpt-4o", apiKey: secret }
  });
  chatSpan.end({ status: "ok", durationMs: 42 });

  const toolSpan = hub.startSpan({
    name: "execute_tool bash",
    kind: "INTERNAL",
    parentSpanId: turnSpan.spanId,
    sessionId: "sess-otlp-1",
    attributes: { toolCallId: "tc-otlp-1", toolName: "bash", risk: "medium", token: secret }
  });
  toolSpan.end({ status: "error", statusMessage: `failed with ${secret}`, durationMs: 15 });

  turnSpan.end({
    status: "ok",
    attributes: {
      costUsd: 0.015,
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 64, cacheCreationTokens: 0 }
    }
  });

  const flushed = await hub.flush();
  assert.equal(flushed.ok, true);
  assert.equal(flushed.exported, 3);
  assert.equal(requests.length, 1);

  const req = requests[0];
  assert.equal(req.url, "/v1/traces");
  assert.equal(req.headers.authorization, "Bearer otel-collector-token");
  assert.equal(req.headers["x-org"], "equaxis");

  const payloadText = JSON.stringify(req.body);
  assert.doesNotMatch(payloadText, /collector_secret_token_9999/);

  const resourceAttrs = Object.fromEntries(
    req.body.resourceSpans[0].resource.attributes.map((kv) => [kv.key, kv.value.stringValue])
  );
  assert.equal(resourceAttrs["service.name"], "equaxis-test-svc");

  const spans = req.body.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  assert.equal(byName["chat gpt-4o"].kind, 3); // CLIENT
  assert.equal(byName["chat gpt-4o"].parentSpanId, turnSpan.spanId);
  assert.equal(byName["execute_tool bash"].kind, 1); // INTERNAL
  assert.equal(byName["execute_tool bash"].parentSpanId, turnSpan.spanId);
  assert.equal(byName["execute_tool bash"].status.code, 2); // ERROR
  assert.match(byName["execute_tool bash"].status.message, /\[REDACTED\]/);

  const turnAttrs = Object.fromEntries(
    byName["turn 1"].attributes.map((kv) => [kv.key, kv.value.stringValue ?? kv.value.intValue ?? kv.value.doubleValue])
  );
  assert.equal(turnAttrs["gen_ai.system"], "openai");
  assert.equal(turnAttrs["gen_ai.request.model"], "gpt-4o");
  assert.equal(turnAttrs["gen_ai.usage.input_tokens"], "120");
  assert.equal(turnAttrs["gen_ai.usage.cache_read_input_tokens"], "64");
  assert.equal(turnAttrs["equaxis.cost.usd"], 0.015);

  // Error handling: 500 response increments errors & re-queues batch instead of dropping;
  // recovering collector succeeds on subsequent flush(), while exhausted retries drop cleanly.
  responseCode = 500;
  const errSpan = hub.startSpan({ name: "failing_span", kind: "INTERNAL" });
  errSpan.end({ status: "ok" });
  const errFlush = await hub.flush();
  assert.equal(errFlush.ok, false);
  assert.equal(hub.otlpStats().errors, 1);
  assert.equal(hub.otlpStats().queued, 1, "failed batch must be re-queued within retry cap");
  assert.equal(hub.otlpStats().dropped, 0);
  assert.match(hub.otlpStats().lastError ?? "", /OTLP HTTP 500/);

  responseCode = 200;
  const recoveredFlush = await hub.flush();
  assert.equal(recoveredFlush.ok, true);
  assert.equal(recoveredFlush.exported, 1);
  assert.equal(hub.otlpStats().queued, 0);
  assert.ok(
    requests.some((r) => r.body.resourceSpans[0].scopeSpans[0].spans.some((s) => s.name === "failing_span"))
  );
});

test("createOtlpHttpExporter enforces redaction even when redactionMode=disabled is passed", async (t) => {
  const sentBodies = [];
  const secret = ["sk", "proj", "otlp_never_disable_redaction_8888"].join("-");
  const exporter = createOtlpHttpExporter({
    config: { enabled: true, endpoint: "http://127.0.0.1:19998" },
    redactionMode: "disabled",
    flushIntervalMs: 60_000,
    fetchImpl: async (_url, init) => {
      sentBodies.push(String(init?.body ?? ""));
      return { ok: true, status: 200 };
    }
  });
  t.after(async () => {
    await exporter.shutdown();
  });

  exporter.enqueueSpan({
    traceId: "c".repeat(32),
    spanId: "d".repeat(16),
    name: `task ${secret}`,
    statusMessage: `failed with ${secret}`,
    events: [{ timestampMs: Date.now(), name: `event ${secret}`, attributes: {} }],
    attributes: { apiKey: secret }
  });
  const res = await exporter.flush();
  assert.equal(res.ok, true);
  assert.equal(sentBodies.length, 1);
  assert.doesNotMatch(sentBodies[0], /otlp_never_disable_redaction_8888/);
  const parsedBody = JSON.parse(sentBodies[0]);
  const exportedSpan = parsedBody.resourceSpans[0].scopeSpans[0].spans[0];
  assert.match(exportedSpan.name, /\[REDACTED\]/);
  assert.doesNotMatch(exportedSpan.name, /otlp_never_disable_redaction_8888/);
  assert.match(exportedSpan.events[0].name, /\[REDACTED\]/);
  assert.doesNotMatch(exportedSpan.events[0].name, /otlp_never_disable_redaction_8888/);
});

test("harness-panel subscribes to shared TelemetryHub, keeps input metadata-only, and links chat/tool spans under turn span", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-panel-it-"));
  const workspace = path.join(base, "ws");
  const homeDir = path.join(base, "home");
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );

  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(workspace);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEquaxisHome;
    process.chdir(prevCwd);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [
      path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts"),
      path.join(repoRoot, ".pi", "extensions", "harness-panel.ts")
    ],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const reliabilityExt = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  const panelExt = loaded.extensions.find((e) => path.basename(e.path) === "harness-panel.ts");
  assert.ok(reliabilityExt && panelExt);

  const statuses = new Map();
  let lastWidget = null;
  const ctx = {
    cwd: workspace,
    hasUI: true,
    mode: "tui",
    model: { provider: "deepseek", id: "deepseek-chat" },
    sessionManager: {
      getSessionId: () => "panel-shared-sess",
      getBranch: () => []
    },
    ui: {
      theme: {
        fg: (_color, text) => String(text),
        bold: (text) => String(text)
      },
      notify: () => {},
      setStatus: (key, val) => statuses.set(key, val),
      setWidget: (_id, factory) => {
        if (typeof factory === "function") {
          lastWidget = factory({}, ctx.ui.theme).render(100);
        }
      }
    }
  };

  for (const h of reliabilityExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
  for (const h of panelExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
  assert.equal(lastWidget, null, "harness-panel defaults to hidden until /harness-panel show");
  await panelExt.commands.get("harness-panel")?.handler("show", ctx);

  const hub = getWorkspaceTelemetryHub(workspace);
  assert.ok(hub, "shared hub must be registered for workspace");

  const secretUserInput = "RAW_PROMPT_SECRET_DO_NOT_LOG sk-proj-userinputsecret123456";
  for (const h of panelExt.handlers.get("input") ?? []) {
    await h({ source: "interactive", text: secretUserInput }, ctx);
  }
  for (const h of reliabilityExt.handlers.get("turn_start") ?? []) {
    await h({ turnIndex: 1 }, ctx);
  }
  for (const h of panelExt.handlers.get("before_provider_request") ?? []) {
    await h({ payload: { model: "deepseek-chat", messages: [] } }, ctx);
  }
  for (const h of panelExt.handlers.get("after_provider_response") ?? []) {
    await h({ status: 200 }, ctx);
  }
  for (const h of reliabilityExt.handlers.get("tool_call") ?? []) {
    await h({ toolCallId: "tc-panel-1", toolName: "read", input: { path: "package.json" } }, ctx);
  }
  for (const h of reliabilityExt.handlers.get("tool_result") ?? []) {
    await h({ toolCallId: "tc-panel-1", toolName: "read", isError: false }, ctx);
  }
  for (const h of reliabilityExt.handlers.get("turn_end") ?? []) {
    await h({ turnIndex: 1 }, ctx);
  }

  // Verify shared hub collected both reliability & harness-panel events and spans nested under turn 1
  const allEvents = hub.query();
  assert.ok(allEvents.some((e) => e.source === "reliability" && e.event === "tool_allowed"));
  assert.ok(allEvents.some((e) => e.source === "harness-panel" && e.event === "provider_response"));

  const spans = hub.getRecentSpans(20);
  const turnSpan = spans.find((s) => s.name === "turn 1");
  const chatSpan = spans.find((s) => s.name === "chat deepseek-chat");
  const toolSpan = spans.find((s) => s.name === "execute_tool read");
  assert.ok(turnSpan && chatSpan && toolSpan);
  assert.equal(chatSpan.traceId, turnSpan.traceId);
  assert.equal(chatSpan.parentSpanId, turnSpan.spanId);
  assert.equal(toolSpan.traceId, turnSpan.traceId);
  assert.equal(toolSpan.parentSpanId, turnSpan.spanId);

  // Widget shows OTel badge and cross-extension events without leaking raw prompt
  assert.ok(Array.isArray(lastWidget) && lastWidget.some((line) => line.includes("[OTel: off]")));
  assert.equal(statuses.has("harness-flow"), true);

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "workspace" });
  assert.equal(ro.exists, true);
  const diskText = fs.readFileSync(ro.filePath, "utf8");
  assert.doesNotMatch(diskText, /RAW_PROMPT_SECRET_DO_NOT_LOG/);
  assert.doesNotMatch(diskText, /userinputsecret123456/);
  // debug 级 input 事件保留在内存环缓冲区供实时面板查询，默认 persistMinLevel=info 不写爆磁盘 JSONL
  const memInputEvent = allEvents.find((e) => e.source === "harness-panel" && e.event === "input");
  assert.equal(memInputEvent?.data?.chars, secretUserInput.length);
  assert.equal(ro.events.some((e) => e.source === "harness-panel" && e.event === "input"), false);
  assert.ok(ro.events.some((e) => e.source === "reliability" && e.event === "tool_allowed"));
});

test("createDiagnosticBundle enforces redaction even when redactionMode=disabled is passed", (t) => {
  const root = makeTmpDir(t, "equaxis-diag-");
  const rawSecret = ["sk", "ant", "diag_bundle_secret_12345"].join("-");
  const bundle = createDiagnosticBundle({
    projectRoot: root,
    config: { providers: { openai: { apiKey: rawSecret } } },
    events: [{ event: "err", level: "error", data: { note: `Authorization: Bearer ${rawSecret}` } }],
    spans: [{
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      name: "span",
      attributes: { token: rawSecret }
    }],
    redactionMode: "disabled"
  });

  const text = JSON.stringify(bundle);
  assert.equal(bundle.schemaVersion, 1);
  assert.doesNotMatch(text, /diag_bundle_secret_12345/);
  assert.ok(bundle.redactions.total >= 3);
  assert.equal(bundle.recentSpans.length, 1);
});

test("createPiJsonExecutor propagates EQUAXIS_TRACE_ID / EQUAXIS_PARENT_SPAN_ID / EQUAXIS_SESSION_ID through scrubbed isolated env", async (t) => {
  const { withIsolatedHome } = await import("./helpers/isolated-home.mjs");
  withIsolatedHome(t, "equaxis-trace-prop-home-");
  const root = makeTmpDir(t, "equaxis-trace-prop-");
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    calls.push({ command, args, options, child });
    return child;
  };

  const traceId = "0123456789abcdef0123456789abcdef";
  const parentSpanId = "89abcdef01234567";
  const executor = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    projectRoot: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin",
      SECRET_SHOULD_BE_SCRUBBED: "top-secret-value",
      RANDOM_UNSAFE_VAR: "nope"
    },
    traceContext: () => ({
      traceId,
      parentSpanId,
      sessionId: "parent-sess-99"
    }),
    isolation: { enabled: true, scrubEnv: true },
    spawnImpl
  });

  const run = executor({ id: "sub-1", label: "sub-1", prompt: "analyze" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 1);
  const childEnv = calls[0].options.env;
  assert.equal(childEnv.EQUAXIS_ISOLATED_RUN, "1");
  assert.equal(childEnv.EQUAXIS_TRACE_ID, traceId);
  assert.equal(childEnv.EQUAXIS_PARENT_SPAN_ID, parentSpanId);
  assert.equal(childEnv.EQUAXIS_SESSION_ID, "parent-sess-99");
  assert.equal(childEnv.SECRET_SHOULD_BE_SCRUBBED, undefined);
  assert.equal(childEnv.RANDOM_UNSAFE_VAR, undefined);

  calls[0].child.emit("close", 0);
  await run;

  // Extension runtime service inheriting trace env in child process binds same defaultTraceId
  const childServices = createExtensionRuntimeServices({
    cwd: root,
    extensionId: "child-ext",
    homeDir: path.join(root, ".home"),
    env: childEnv,
    persist: false
  });
  t.after(async () => {
    await resetTelemetryHubs();
  });
  assert.equal(childServices.telemetry.defaultTraceId, traceId);
  const childSpan = childServices.telemetry.startSpan({ name: "child_op" });
  assert.equal(childSpan.traceId, traceId);
  assert.equal(childSpan.parentSpanId, parentSpanId);
});

test("reverse tail readEvents handles >64KB active files with multibyte UTF-8 and OTLP drops only after maxRetries", async (t) => {
  const base = makeTmpDir(t, "equaxis-tail-otlp-");
  const store = createRotatingJsonlStore({
    dir: path.join(base, "telemetry"),
    fileName: "events.jsonl",
    maxFileBytes: 1024 * 1024,
    maxFiles: 2
  });

  // 写入超过 64KB 块边界的含中文多字节事件（确保逆向读取不损坏 UTF-8 且严格顺序输出尾部 limit 条）
  const chineseFiller = "中文可观测前缀稳定性测试数据".repeat(35);
  for (let i = 0; i < 160; i += 1) {
    const res = store.append({
      timestamp: `2026-12-03T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      source: "tail-test",
      event: "chunk",
      level: "info",
      data: { i, chineseFiller }
    });
    assert.equal(res.ok, true);
  }
  assert.ok(store.stats().sizeBytes > 100 * 1024);

  const lastFive = store.readEvents({ limit: 5 });
  assert.equal(lastFive.length, 5);
  assert.deepEqual(lastFive.map((e) => e.data.i), [155, 156, 157, 158, 159]);
  assert.equal(lastFive[4].data.chineseFiller, chineseFiller);
  assert.equal(store.stats().corruptLines, 0);

  // OTLP 超过 maxRetries 后才永久丢弃，避免无限死循环重试
  const exporter = createOtlpHttpExporter({
    config: { enabled: true, endpoint: "http://127.0.0.1:19999" },
    maxRetries: 1,
    flushIntervalMs: 60_000,
    fetchImpl: async () => ({ ok: false, status: 503 })
  });
  t.after(async () => {
    await exporter.shutdown();
  });
  exporter.enqueueSpan({ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "drop-after-retry" });
  const firstFail = await exporter.flush();
  assert.equal(firstFail.ok, false);
  assert.equal(exporter.stats().queued, 1);
  assert.equal(exporter.stats().dropped, 0);

  const exhaustedFail = await exporter.flush();
  assert.equal(exhaustedFail.ok, false);
  assert.equal(exporter.stats().queued, 0);
  assert.equal(exporter.stats().dropped, 1);
});

test("memory extension protects systemPrompt KV prefix via message injection, filters non-user runs, and deduplicates alreadyLoaded", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mem-ext-it-"));
  const workspace = path.join(base, "ws");
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      memory: { enabled: true, storage: "workspace", rootDir: ".equaxis/memory", autoRecall: true },
      observability: { storage: "workspace" }
    }),
    "utf8"
  );

  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = path.join(base, "home");
  process.chdir(workspace);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEquaxisHome;
    process.chdir(prevCwd);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [
      path.join(repoRoot, ".pi", "extensions", "memory.ts"),
      path.join(repoRoot, ".pi", "extensions", "harness-panel.ts")
    ],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  const memExt = loaded.extensions.find((e) => path.basename(e.path) === "memory.ts");
  const panelExt = loaded.extensions.find((e) => path.basename(e.path) === "harness-panel.ts");
  assert.ok(memExt && panelExt);

  const statuses = new Map();
  let widgetRenderCalls = 0;
  const ctx = {
    cwd: workspace,
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => "mem-ext-sess", getBranch: () => [] },
    ui: {
      theme: { fg: (_c, s) => String(s), bold: (s) => String(s) },
      notify: () => {},
      setStatus: (k, v) => statuses.set(k, v),
      setWidget: () => {
        widgetRenderCalls += 1;
      }
    }
  };

  for (const h of memExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
  for (const h of panelExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  // 通过 memory 工具创建一条笔记并核验状态栏实时刷新
  const memTool = memExt.tools.get("memory").definition;
  const created = await memTool.execute(
    "tc-mem-1",
    {
      command: "create",
      path: "notes/kvflow-rule.md",
      file_text: "---\nname: KVFlow Rule\ndescription: Keep prefix immutable\ntype: project\n---\nkvflow_unique_anchor"
    },
    undefined,
    undefined,
    ctx
  );
  assert.equal(created.details.ok, true);
  assert.equal(statuses.get("equaxis-memory"), "1 notes · 0 wiki");

  // 1. custom 非用户轮次应被过滤：不注入记忆，且 agent_end 不污染 transcripts/
  const beforeHandlers = memExt.handlers.get("before_agent_start") ?? [];
  const endHandlers = memExt.handlers.get("agent_end") ?? [];
  const customRes = await beforeHandlers[0](
    { messageType: "custom", message: { content: "kvflow_unique_anchor" }, systemPrompt: "FIXED_SYS_PROMPT" },
    ctx
  );
  assert.equal(customRes, undefined);
  await endHandlers[0]({ messages: [{ role: "assistant", content: "auto wake" }] }, ctx);
  assert.equal(fs.existsSync(path.join(workspace, ".equaxis", "memory", "transcripts", "mem-ext-sess.jsonl")), false);

  // 2. 用户首轮运行：通过 message 注入而非篡改 systemPrompt，并把已加载笔记加入 alreadyLoaded
  const userTurn1 = await beforeHandlers[0](
    { messageType: "user", prompt: "kvflow_unique_anchor", systemPrompt: "FIXED_SYS_PROMPT" },
    ctx
  );
  assert.ok(userTurn1?.message, "expected custom message injection instead of mutating systemPrompt");
  assert.equal(userTurn1.systemPrompt, undefined);
  assert.equal(userTurn1.message.customType, "equaxis-memory");
  assert.match(String(userTurn1.message.content), /kvflow_unique_anchor/);

  // 3. 同一会话第二轮命中同一笔记时应受 alreadyLoaded 过滤不再重复塞入该正文
  const userTurn2 = await beforeHandlers[0](
    { messageType: "user", prompt: "kvflow_unique_anchor", systemPrompt: "FIXED_SYS_PROMPT" },
    ctx
  );
  assert.equal(String(userTurn2?.message?.content ?? "").includes("kvflow_unique_anchor"), false);

  // 4. harness-panel 100ms 节流与 project_trust 入总线核验
  for (const h of panelExt.handlers.get("project_trust") ?? []) await h({ cwd: workspace }, ctx);
  const beforeBurstWidgets = widgetRenderCalls;
  const hub = getWorkspaceTelemetryHub(workspace);
  for (let i = 0; i < 10; i += 1) {
    hub.emit({ source: "burst", event: "tick", data: { i } });
  }
  assert.ok(widgetRenderCalls - beforeBurstWidgets <= 2, "burst telemetry events must coalesce TUI renders");
  assert.ok(hub.query({ source: "harness-panel", event: "project_trust" }).length >= 1);

  for (const h of panelExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
  for (const h of memExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});

test("redactWithStats preserves DAG shared references without false [CIRCULAR] while catching real cycles", () => {
  const sharedLeaf = { path: "src/app.ts", token: ["sk", "shared_secret_987654321"].join("-") };
  const sharedArr = ["alpha", "beta"];
  const dagPayload = {
    first: sharedLeaf,
    second: sharedLeaf,
    tagsA: sharedArr,
    tagsB: sharedArr
  };

  const { value: safeDag, stats: dagStats } = redactWithStats(dagPayload, { mode: "full" });
  assert.equal(safeDag.first.path, "src/app.ts");
  assert.equal(safeDag.second.path, "src/app.ts");
  assert.equal(safeDag.first.token, "[REDACTED]");
  assert.equal(safeDag.second.token, "[REDACTED]");
  assert.deepEqual(safeDag.tagsA, ["alpha", "beta"]);
  assert.deepEqual(safeDag.tagsB, ["alpha", "beta"]);
  assert.doesNotMatch(JSON.stringify(safeDag), /\[CIRCULAR\]/);
  assert.equal(dagStats.total, 2);

  // 真实循环引用仍必须拦截并标为 "[CIRCULAR]"
  const cyclic = { name: "root" };
  cyclic.self = cyclic;
  const { value: safeCyclic } = redactWithStats(cyclic, { mode: "full" });
  assert.equal(safeCyclic.name, "root");
  assert.equal(safeCyclic.self, "[CIRCULAR]");
});

test("isolated-home aligns EQUAXIS_HOME/EQUAXIS_E2E_HOME with resolveEquaxisHomeDir and startup status banners emit at debug", async (t) => {
  const isolated = (await import("./helpers/isolated-home.mjs")).withIsolatedHome(t, "equaxis-p01-p12-");
  const { resolveEquaxisHomeDir } = await import("#protocol/equaxis-paths");
  assert.equal(process.env.EQUAXIS_HOME, isolated.homeDir);
  assert.equal(process.env.EQUAXIS_E2E_HOME, isolated.homeDir);
  assert.equal(resolveEquaxisHomeDir(), isolated.equaxisDir);
  assert.equal(
    resolveTelemetryRoot({ cwd: isolated.root }),
    path.join(isolated.equaxisDir, "projects", path.basename(path.dirname(resolveTelemetryRoot({ cwd: isolated.root }))), "telemetry")
  );

  const ws = makeTmpDir(t, "equaxis-startup-noise-");
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );
  const loaded = await discoverAndLoadExtensions(
    [
      path.join(repoRoot, ".pi", "extensions", "memory.ts"),
      path.join(repoRoot, ".pi", "extensions", "task-todos.ts"),
      path.join(repoRoot, ".pi", "extensions", "code-graph.ts"),
      path.join(repoRoot, ".pi", "extensions", "ast-tools.ts"),
      path.join(repoRoot, ".pi", "extensions", "goal-state.ts"),
      path.join(repoRoot, ".pi", "extensions", "doc-wiki.ts"),
      path.join(repoRoot, ".pi", "extensions", "protocol-tools.ts")
    ],
    ws,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: { getSessionId: () => "sess-noise-check", getBranch: () => [] },
    ui: { notify: () => {}, setStatus: () => {} }
  };
  for (const ext of loaded.extensions) {
    for (const h of ext.handlers.get("session_start") ?? []) {
      await h({ reason: "startup" }, ctx);
    }
  }

  const hub = getWorkspaceTelemetryHub(ws);
  const memEvents = hub.query();
  const statusNames = [
    "memory_status",
    "task_store_loaded",
    "code_graph_status",
    "ast_tools_started",
    "goal_state_loaded",
    "wiki_status",
    "protocol_tools_started"
  ];
  for (const name of statusNames) {
    const matched = memEvents.find((e) => e.event === name);
    assert.ok(matched, `expected startup status event ${name} in memory hub`);
    assert.equal(matched.level, "debug", `${name} must be downgraded to debug`);
  }

  const ro = openProjectTelemetryReadOnly({ cwd: ws, storage: "workspace" });
  for (const name of statusNames) {
    assert.equal(
      ro.events.some((e) => e.event === name),
      false,
      `${name} should not pollute disk events.jsonl at default info persistMinLevel`
    );
  }
  for (const ext of loaded.extensions) {
    for (const h of ext.handlers.get("session_shutdown") ?? []) {
      await h({ reason: "quit" }, ctx);
    }
  }
  await resetTelemetryHubs();
});

test("OTLP real HTTP export redacts and strips equaxis.source and equaxis.session.id", async (t) => {
  const receivedPayloads = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      receivedPayloads.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const exporter = createOtlpHttpExporter({
    config: {
      enabled: true,
      tracesEndpoint: `http://127.0.0.1:${addr.port}/v1/traces`,
      serviceName: "equaxis-http-redaction-test"
    },
    env: {},
    maxRetries: 0
  });

  const secretSrc = "sk-source-secret-9988776655443322";
  const secretSess = "sk-session-secret-1122334455667788";
  exporter.enqueueSpan({
    traceId: "e".repeat(32),
    spanId: "f".repeat(16),
    name: "equaxis.task",
    source: `agent-src ${secretSrc}`,
    sessionId: `export const leak = () => {\n  return "${secretSess}";\n};`,
    startedAtMs: Date.now() - 20,
    endedAtMs: Date.now(),
    status: "ok",
    attributes: { event: "turn_end" }
  });

  const flushRes = await exporter.shutdown();
  assert.equal(flushRes.ok, true);
  assert.equal(receivedPayloads.length, 1);

  const rawBody = receivedPayloads[0];
  assert.equal(rawBody.includes(secretSrc), false, "HTTP OTLP payload must redact secret in equaxis.source");
  assert.equal(rawBody.includes(secretSess), false, "HTTP OTLP payload must redact secret in equaxis.session.id");

  const parsed = JSON.parse(rawBody);
  const spanAttrs = parsed.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const sourceAttr = spanAttrs.find((a) => a.key === "equaxis.source")?.value?.stringValue ?? "";
  const sessAttr = spanAttrs.find((a) => a.key === "equaxis.session.id")?.value?.stringValue ?? "";
  assert.match(sourceAttr, /\[REDACTED/);
  assert.equal(sessAttr, "[STRIPPED_SOURCE_BODY]");
});

test("observability regression: redact offset/fullText, otlp flush race & DAG preservation, doctor runAll async safety, bus emit defaults, and Windows extended prefix", async (t) => {
  // 1) redactWithStats forwards offset/fullText so benign KV context matches protocol/secrets.mjs
  const { redactSecretText } = await import("#protocol/secrets");
  const sampleKv = 'const x = { token = "demo" }; // password = example_placeholder_val\nconst real = "api_key=sk_live_9876543210abcdef"';
  const expectedText = redactSecretText(sampleKv, { mode: "full" });
  const actualKv = redactWithStats(sampleKv, { mode: "full" });
  assert.equal(actualKv.value, expectedText);

  // Verify direct offset/fullText behavior with a KV match preceded by word/context checked by isBenignKvSecretMatch
  const benignText = "password = process.env.MY_DB_PASSWORD";
  assert.equal(redactWithStats(benignText, { mode: "full" }).value, redactSecretText(benignText, { mode: "full" }));
  assert.equal(redactWithStats(benignText, { mode: "full" }).value, benignText);

  // 2) stripSourceBodyAndRedact preserves DAG shared object references while breaking true cycles
  const sharedLeaf = { role: "meta", label: "ok" };
  const cyclic = { label: "cycle" };
  cyclic.self = cyclic;
  const dagResult = stripSourceBodyAndRedact({ first: sharedLeaf, second: sharedLeaf, cyclic }, { mode: "full" });
  assert.deepEqual(dagResult.value.first, sharedLeaf);
  assert.deepEqual(dagResult.value.second, sharedLeaf);
  assert.equal(dagResult.value.cyclic.self, "[CIRCULAR]");

  // 3) otlp flush() waits for in-flight HTTP export even after queue is drained
  let releaseResponse;
  let serverReceived = false;
  let firstRequestFinished = false;
  const slowServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      serverReceived = true;
      releaseResponse = () => {
        firstRequestFinished = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      };
    });
  });
  await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  const slowAddr = slowServer.address();
  assert.ok(slowAddr && typeof slowAddr === "object");
  t.after(() => new Promise((resolve) => slowServer.close(resolve)));

  const exporter = createOtlpHttpExporter({
    config: { enabled: true, tracesEndpoint: `http://127.0.0.1:${slowAddr.port}/v1/traces`, serviceName: "flush-race" },
    env: {},
    maxRetries: 0
  });
  exporter.enqueueSpan({
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    name: "inflight",
    startedAtMs: Date.now() - 10,
    endedAtMs: Date.now(),
    status: "ok",
    attributes: {}
  });
  const firstFlush = exporter.flush();
  while (!serverReceived) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(exporter.stats().queued, 0);
  let secondResolved = false;
  const secondFlush = exporter.flush().then((r) => {
    secondResolved = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(secondResolved, false, "second flush() must await in-flight flush even when queue is empty");
  releaseResponse();
  const [f1, f2] = await Promise.all([firstFlush, secondFlush]);
  assert.equal(firstRequestFinished, true);
  assert.equal(f1.ok, true);
  assert.equal(f2.ok, true);

  // 4) doctor.runAll() attaches catch to rejecting async probe (zero unhandledRejection)
  let unhandled = null;
  const onUnhandled = (reason) => {
    unhandled = reason;
  };
  process.once("unhandledRejection", onUnhandled);
  try {
    const doctor = createDoctorRegistry();
    doctor.register("async-boom", "Async Boom", async () => {
      throw new Error("boom");
    });
    const report = doctor.runAll({ projectRoot: repoRoot });
    assert.equal(report.ok, false);
    assert.match(report.checks[0].detail, /runAllAsync/);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled, null);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }

  // 5) bus.emit spreads rawEnvelope before defaulting traceId / parentSpanId / sessionId
  const hub = createTelemetryHub({
    defaultTraceId: "a".repeat(32),
    defaultParentSpanId: "b".repeat(16),
    defaultSessionId: "sess-default"
  });
  const emitted = hub.emit({
    event: "custom_default_check",
    traceId: undefined,
    parentSpanId: undefined,
    sessionId: undefined
  });
  assert.equal(emitted.traceId, "a".repeat(32));
  assert.equal(emitted.parentSpanId, "b".repeat(16));
  assert.equal(emitted.sessionId, "sess-default");

  // 6) observability resolveGitCommonRoot strips Windows \\?\ extended prefix
  const tmpWs = makeTmpDir(t, "equaxis-obs-winprefix-");
  const origRealpathNative = fs.realpathSync.native;
  fs.realpathSync.native = () => `\\\\?\\${tmpWs}`;
  try {
    assert.equal(resolveGitCommonRoot(tmpWs, { execFileSyncImpl: () => { throw new Error("no git"); } }), tmpWs);
  } finally {
    fs.realpathSync.native = origRealpathNative;
  }
});

test("Campaign P1: buildOtlpTraces/Metrics/AuditLogs payloads redact secrets in name/description/unit/serviceName/serviceVersion/scope.version even when redactionMode=disabled/DISABLED", () => {
  const secret = ["sk", "proj", "otlp_ext_secret_leak_77777"].join("-");
  const versionSecret = ["sk", "ant", "api03", "1234567890abcdefghijklmnop1234567890abcdef"].join("-");
  const bearer = "Bearer super_secret_otlp_bearer_9999";

  for (const mode of ["disabled", "DISABLED", "none", "full"]) {
    const tracesPayload = buildOtlpTracesPayload(
      [
        {
          traceId: "a".repeat(32),
          spanId: "b".repeat(16),
          name: `span ${secret}`,
          attributes: { detail: secret }
        }
      ],
      { serviceName: `svc-${secret}`, serviceVersion: `1.0.0 ${versionSecret}`, redactionMode: mode }
    );
    const tracesJson = JSON.stringify(tracesPayload);
    assert.doesNotMatch(tracesJson, /otlp_ext_secret_leak_77777/, `traces leaked secret under mode=${mode}`);
    assert.doesNotMatch(tracesJson, /1234567890abcdefghijklmnop/, `traces leaked serviceVersion/scope.version under mode=${mode}`);
    assert.doesNotMatch(tracesPayload.resourceSpans[0].scopeSpans[0].scope.version, /1234567890abcdefghijklmnop/);

    const metricsPayload = buildOtlpMetricsPayload(
      [
        {
          name: `custom.metric.${secret}`,
          description: `desc ${bearer}`,
          unit: secret,
          value: 42,
          attributes: { detail: secret }
        }
      ],
      { serviceName: `svc-${secret}`, serviceVersion: `1.0.0 ${versionSecret}`, redactionMode: mode }
    );
    const metricsJson = JSON.stringify(metricsPayload);
    assert.doesNotMatch(metricsJson, /otlp_ext_secret_leak_77777/, `metrics leaked secret under mode=${mode}`);
    assert.doesNotMatch(metricsJson, /1234567890abcdefghijklmnop/, `metrics leaked serviceVersion/scope.version under mode=${mode}`);
    assert.doesNotMatch(metricsPayload.resourceMetrics[0].scopeMetrics[0].scope.version, /1234567890abcdefghijklmnop/);
    assert.doesNotMatch(metricsJson, /super_secret_otlp_bearer_9999/, `metrics leaked bearer under mode=${mode}`);

    const logsPayload = buildOtlpAuditLogsPayload(
      [
        {
          event: "audit",
          severity: "info",
          message: `saw ${secret} and ${bearer}`,
          attributes: { token: secret }
        }
      ],
      { serviceName: `svc-${secret}`, serviceVersion: `1.0.0 ${versionSecret}`, redactionMode: mode }
    );
    const logsJson = JSON.stringify(logsPayload);
    assert.doesNotMatch(logsJson, /otlp_ext_secret_leak_77777/, `logs leaked secret under mode=${mode}`);
    assert.doesNotMatch(logsJson, /1234567890abcdefghijklmnop/, `logs leaked serviceVersion/scope.version under mode=${mode}`);
    assert.doesNotMatch(logsPayload.resourceLogs[0].scopeLogs[0].scope.version, /1234567890abcdefghijklmnop/);
    assert.doesNotMatch(logsJson, /super_secret_otlp_bearer_9999/, `logs leaked bearer under mode=${mode}`);
  }
});

