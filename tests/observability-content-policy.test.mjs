import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  buildOtlpTracesPayload,
  createOtlpHttpExporter,
  normalizeOtlpContentCapture,
  resolveOtlpConfig,
  spanToOtlpJson,
  stripSourceBodyAndRedact
} from "#observability/otlp";
import {
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  createOtlpTelemetryExporter,
  resolveExtendedOtlpConfig
} from "#observability/otlp-extended";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SECRET_OPENAI = ["sk", "proj", "policy_secret_key_9876543210"].join("-");
const SECRET_BEARER = "Bearer policy_super_secret_bearer_token_abc123";
const SECRET_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIBOgIBAAJBALeBPolicySecretKeyBody",
  "-----END RSA PRIVATE KEY-----"
].join("\n");
const SECRET_SOURCE = "export function proprietaryAlgo(x) {\n  const hiddenFactor = 42;\n  return x * hiddenFactor;\n}";

function makeTmpWorkspace(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function attrsToMap(otlpSpan) {
  return Object.fromEntries(
    (otlpSpan.attributes ?? []).map((kv) => [
      kv.key,
      kv.value?.stringValue ?? kv.value?.intValue ?? kv.value?.doubleValue ?? kv.value?.boolValue
    ])
  );
}

function makeRichSpan(overrides = {}) {
  return {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    name: "chat gpt-4o",
    kind: "CLIENT",
    source: "harness-panel",
    sessionId: "sess-policy-1",
    startedAtMs: 1_700_000_000_000,
    endedAtMs: 1_700_000_000_120,
    status: "error",
    statusMessage: `upstream failed with ${SECRET_OPENAI}`,
    attributes: {
      provider: "openai",
      model: "gpt-4o",
      toolName: "bash",
      filePath: "src/app.mjs",
      exitCode: 0,
      apiKey: SECRET_OPENAI,
      fileContent: SECRET_SOURCE,
      sourceCode: SECRET_SOURCE,
      prompt: `User prompt containing ${SECRET_OPENAI} and unique_prompt_marker`,
      response: `Assistant reply containing ${SECRET_BEARER} and unique_response_marker`,
      toolArguments: { command: `curl -H "Authorization: ${SECRET_BEARER}" https://api.example.com`, tag: "unique_tool_args_marker", apiKey: SECRET_OPENAI },
      toolResult: `Tool result containing ${SECRET_PEM} and unique_tool_result_marker`,
      thinking: `Internal reasoning containing ${SECRET_OPENAI} and unique_thinking_marker`,
      ...(overrides.attributes ?? {})
    },
    events: [
      {
        name: "provider_error",
        timestampMs: 1_700_000_000_050,
        attributes: {
          authorization: SECRET_BEARER,
          diff: SECRET_SOURCE,
          "gen_ai.input.messages": "unique_event_prompt_marker"
        }
      }
    ],
    ...overrides
  };
}

test("P0 security fix: OTLP path forces redactionMode=disabled -> full across all entrypoints", async () => {
  // 1) stripSourceBodyAndRedact
  const stripped = stripSourceBodyAndRedact(
    {
      apiKey: SECRET_OPENAI,
      authHeader: SECRET_BEARER,
      pem: SECRET_PEM,
      sourceCode: SECRET_SOURCE,
      filePath: "src/app.mjs"
    },
    { mode: "disabled" }
  );
  const strippedJson = JSON.stringify(stripped.value);
  assert.doesNotMatch(strippedJson, /policy_secret_key_9876543210/);
  assert.doesNotMatch(strippedJson, /policy_super_secret_bearer_token_abc123/);
  assert.doesNotMatch(strippedJson, /MIIBOgIBAAJBALeBPolicySecretKeyBody/);
  assert.doesNotMatch(strippedJson, /proprietaryAlgo/);
  assert.equal(stripped.value.apiKey, "[REDACTED]");
  assert.equal(stripped.value.sourceCode, "[STRIPPED_SOURCE_BODY]");
  assert.equal(stripped.value.filePath, "src/app.mjs");

  // 2) spanToOtlpJson & buildOtlpTracesPayload with disabled / DISABLED
  const span = makeRichSpan();
  for (const rawMode of ["disabled", "DISABLED", " disabled "]) {
    const otlpSpan = spanToOtlpJson(span, { redactionMode: rawMode });
    const spanJson = JSON.stringify(otlpSpan);
    assert.doesNotMatch(spanJson, /policy_secret_key_9876543210/);
    assert.doesNotMatch(spanJson, /policy_super_secret_bearer_token_abc123/);
    assert.doesNotMatch(spanJson, /MIIBOgIBAAJBALeBPolicySecretKeyBody/);
    assert.doesNotMatch(spanJson, /proprietaryAlgo/);
    assert.match(otlpSpan.status.message, /\[REDACTED\]/);

    const payload = buildOtlpTracesPayload([span], { redactionMode: rawMode });
    const payloadJson = JSON.stringify(payload);
    assert.doesNotMatch(payloadJson, /policy_secret_key_9876543210/);
    assert.doesNotMatch(payloadJson, /policy_super_secret_bearer_token_abc123/);
    assert.doesNotMatch(payloadJson, /proprietaryAlgo/);
  }

  // 3) createOtlpHttpExporter with redactionMode="disabled"
  const sentBodies = [];
  const exporter = createOtlpHttpExporter({
    config: { enabled: true, endpoint: "http://127.0.0.1:19431" },
    redactionMode: "disabled",
    flushIntervalMs: 60_000,
    fetchImpl: async (_url, init) => {
      sentBodies.push(String(init.body));
      return { ok: true, status: 200 };
    }
  });
  exporter.enqueueSpan(span);
  const flushed = await exporter.flush();
  await exporter.shutdown();
  assert.equal(flushed.ok, true);
  assert.equal(sentBodies.length, 1);
  assert.doesNotMatch(sentBodies[0], /policy_secret_key_9876543210/);
  assert.doesNotMatch(sentBodies[0], /policy_super_secret_bearer_token_abc123/);
  assert.doesNotMatch(sentBodies[0], /proprietaryAlgo/);
});

test("default OTLP export guarantees zero content leakage across both alias and canonical gen_ai.* attributes", () => {
  const span = makeRichSpan({
    attributes: {
      provider: "openai",
      model: "gpt-4o",
      toolName: "bash",
      filePath: "src/app.mjs",
      exitCode: 0,
      fileContent: SECRET_SOURCE,
      "gen_ai.input.messages": [{ role: "user", content: "canonical_prompt_leak_check" }],
      "gen_ai.output.messages": [{ role: "assistant", content: "canonical_response_leak_check" }],
      "gen_ai.tool.call.arguments": { cmd: "canonical_tool_args_leak_check" },
      "gen_ai.tool.call.result": "canonical_tool_result_leak_check",
      "gen_ai.output.reasoning": "canonical_thinking_leak_check",
      prompt: "alias_prompt_leak_check",
      response: "alias_response_leak_check",
      toolArguments: { cmd: "alias_tool_args_leak_check" },
      toolResult: "alias_tool_result_leak_check",
      thinking: "alias_thinking_leak_check"
    }
  });

  const otlpSpan = spanToOtlpJson(span);
  const attrs = attrsToMap(otlpSpan);
  const serialized = JSON.stringify(otlpSpan);

  for (const forbidden of [
    "canonical_prompt_leak_check",
    "canonical_response_leak_check",
    "canonical_tool_args_leak_check",
    "canonical_tool_result_leak_check",
    "canonical_thinking_leak_check",
    "alias_prompt_leak_check",
    "alias_response_leak_check",
    "alias_tool_args_leak_check",
    "alias_tool_result_leak_check",
    "alias_thinking_leak_check",
    "unique_event_prompt_marker",
    "proprietaryAlgo"
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden} by default`);
  }

  for (const otelKey of [
    "gen_ai.input.messages",
    "gen_ai.output.messages",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.result",
    "gen_ai.output.reasoning"
  ]) {
    assert.equal(attrs[otelKey], undefined, `${otelKey} must not be emitted when disabled`);
  }

  assert.equal(attrs["gen_ai.system"], "openai");
  assert.equal(attrs["gen_ai.request.model"], "gpt-4o");
  assert.equal(attrs["gen_ai.tool.name"], "bash");
  assert.equal(attrs.filePath, "src/app.mjs");
  assert.equal(attrs.fileContent, "[STRIPPED_SOURCE_BODY]");
});

test("four-dimensional opt-in isolation, mandatory full secret redaction, and UTF-8 byte truncation", () => {
  const span = makeRichSpan();

  // 1) capturePrompts only
  const onlyPrompts = spanToOtlpJson(span, {
    redactionMode: "disabled",
    contentCapture: { capturePrompts: true }
  });
  const promptAttrs = attrsToMap(onlyPrompts);
  assert.match(promptAttrs["gen_ai.input.messages"], /unique_prompt_marker/);
  assert.match(promptAttrs["gen_ai.input.messages"], /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /policy_secret_key_9876543210/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /unique_response_marker/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /unique_tool_args_marker/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /unique_tool_result_marker/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /unique_thinking_marker/);
  assert.doesNotMatch(JSON.stringify(onlyPrompts), /proprietaryAlgo/);
  assert.equal(promptAttrs["gen_ai.output.messages"], undefined);
  assert.equal(promptAttrs["gen_ai.tool.call.arguments"], undefined);
  assert.equal(promptAttrs["gen_ai.tool.call.result"], undefined);
  assert.equal(promptAttrs["gen_ai.output.reasoning"], undefined);

  // 2) captureResponses only
  const onlyResponses = spanToOtlpJson(span, {
    redactionMode: "preview",
    contentCapture: { captureResponses: true }
  });
  const respAttrs = attrsToMap(onlyResponses);
  assert.match(respAttrs["gen_ai.output.messages"], /unique_response_marker/);
  assert.match(respAttrs["gen_ai.output.messages"], /Bearer \[REDACTED\]/);
  // 即使 redactionMode=preview，内容采集维度仍强制 full 脱敏（不得泄露前后缀明文片段）
  assert.doesNotMatch(respAttrs["gen_ai.output.messages"], /poli…\[REDACTED/);
  assert.doesNotMatch(JSON.stringify(onlyResponses), /policy_super_secret_bearer_token_abc123/);
  assert.doesNotMatch(JSON.stringify(onlyResponses), /unique_prompt_marker/);
  assert.doesNotMatch(JSON.stringify(onlyResponses), /unique_tool_args_marker/);
  assert.doesNotMatch(JSON.stringify(onlyResponses), /unique_thinking_marker/);
  assert.equal(respAttrs["gen_ai.input.messages"], undefined);

  // 3) captureTools only
  const onlyTools = spanToOtlpJson(span, {
    contentCapture: { captureTools: true }
  });
  const toolAttrs = attrsToMap(onlyTools);
  assert.match(toolAttrs["gen_ai.tool.call.arguments"], /unique_tool_args_marker/);
  assert.match(toolAttrs["gen_ai.tool.call.arguments"], /"apiKey":"\[REDACTED\]"/);
  assert.match(toolAttrs["gen_ai.tool.call.result"], /unique_tool_result_marker/);
  assert.match(toolAttrs["gen_ai.tool.call.result"], /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /policy_secret_key_9876543210/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /policy_super_secret_bearer_token_abc123/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /MIIBOgIBAAJBALeBPolicySecretKeyBody/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /unique_prompt_marker/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /unique_response_marker/);
  assert.doesNotMatch(JSON.stringify(onlyTools), /unique_thinking_marker/);
  assert.equal(toolAttrs["gen_ai.input.messages"], undefined);
  assert.equal(toolAttrs["gen_ai.output.messages"], undefined);
  assert.equal(toolAttrs["gen_ai.output.reasoning"], undefined);

  // 4) captureThinking only
  const onlyThinking = spanToOtlpJson(span, {
    contentCapture: { captureThinking: true }
  });
  const thinkAttrs = attrsToMap(onlyThinking);
  assert.match(thinkAttrs["gen_ai.output.reasoning"], /unique_thinking_marker/);
  assert.match(thinkAttrs["gen_ai.output.reasoning"], /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(onlyThinking), /policy_secret_key_9876543210/);
  assert.doesNotMatch(JSON.stringify(onlyThinking), /unique_prompt_marker/);
  assert.doesNotMatch(JSON.stringify(onlyThinking), /unique_response_marker/);
  assert.doesNotMatch(JSON.stringify(onlyThinking), /unique_tool_args_marker/);
  assert.equal(thinkAttrs["gen_ai.input.messages"], undefined);

  // 5) UTF-8 byte truncation with multibyte CJK + emoji characters
  const longMultibyte = `中文安全脱敏截断测试🚀 ${SECRET_OPENAI} `.repeat(40);
  const truncatedSpan = spanToOtlpJson(
    makeRichSpan({
      attributes: {
        provider: "openai",
        model: "gpt-4o",
        prompt: longMultibyte,
        fileContent: SECRET_SOURCE
      }
    }),
    {
      contentCapture: { capturePrompts: true, maxContentBytes: 512 }
    }
  );
  const truncAttrs = attrsToMap(truncatedSpan);
  const capturedPrompt = truncAttrs["gen_ai.input.messages"];
  assert.equal(typeof capturedPrompt, "string");
  assert.ok(capturedPrompt.endsWith("... [TRUNCATED]"), `expected truncation marker, got: ${capturedPrompt.slice(-30)}`);
  assert.ok(Buffer.byteLength(capturedPrompt, "utf8") <= 512, `byte length exceeded 512: ${Buffer.byteLength(capturedPrompt, "utf8")}`);
  assert.equal(capturedPrompt.includes("\uFFFD"), false, "UTF-8 truncation must not produce broken replacement chars");
  assert.doesNotMatch(capturedPrompt, /policy_secret_key_9876543210/);
  assert.equal(truncAttrs.fileContent, "[STRIPPED_SOURCE_BODY]");
});

test("normalizeOtlpContentCapture, resolveExtendedOtlpConfig env overrides, and exporter propagation", async () => {
  // normalizeOtlpContentCapture defaults & clamping
  assert.deepEqual(normalizeOtlpContentCapture(undefined), {
    capturePrompts: false,
    captureResponses: false,
    captureTools: false,
    captureThinking: false,
    maxContentBytes: 16384
  });
  assert.deepEqual(
    normalizeOtlpContentCapture({
      capturePrompts: true,
      captureResponses: "true", // non-boolean must not silently enable
      captureTools: false,
      captureThinking: true,
      maxContentBytes: 128 // clamped to 512
    }),
    {
      capturePrompts: true,
      captureResponses: false,
      captureTools: false,
      captureThinking: true,
      maxContentBytes: 512
    }
  );
  assert.equal(normalizeOtlpContentCapture({ maxContentBytes: 999_999 }).maxContentBytes, 65536);
  assert.equal(normalizeOtlpContentCapture({ maxContentBytes: -5 }).maxContentBytes, 16384);
  assert.equal(normalizeOtlpContentCapture({ maxContentBytes: "invalid" }).maxContentBytes, 16384);

  // resolveOtlpConfig & resolveExtendedOtlpConfig: config + env precedence
  const fromConfig = resolveExtendedOtlpConfig(
    {
      enabled: true,
      endpoint: "http://127.0.0.1:4318",
      capturePrompts: true,
      captureTools: true,
      maxContentBytes: 4096
    },
    {}
  );
  assert.deepEqual(fromConfig.contentCapture, {
    capturePrompts: true,
    captureResponses: false,
    captureTools: true,
    captureThinking: false,
    maxContentBytes: 4096
  });

  // Master OTel env enables all 4, specific EQUAXIS_OTLP_CAPTURE_* overrides individual flags
  const fromMasterEnv = resolveExtendedOtlpConfig(
    { enabled: true, endpoint: "http://127.0.0.1:4318" },
    {
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true",
      EQUAXIS_OTLP_CAPTURE_THINKING: "false",
      EQUAXIS_OTLP_CONTENT_MAX_BYTES: "2048"
    }
  );
  assert.deepEqual(fromMasterEnv.contentCapture, {
    capturePrompts: true,
    captureResponses: true,
    captureTools: true,
    captureThinking: false,
    maxContentBytes: 2048
  });

  // Specific env overrides config=true to false, and enables responses/thinking independently
  const fromSpecificEnv = resolveOtlpConfig(
    { capturePrompts: true, maxContentBytes: 8192 },
    {
      EQUAXIS_OTLP_CAPTURE_PROMPTS: "0",
      EQUAXIS_OTLP_CAPTURE_RESPONSES: "1",
      EQUAXIS_OTLP_CAPTURE_TOOLS: "yes",
      EQUAXIS_OTLP_CAPTURE_THINKING: "on",
      EQUAXIS_OTLP_CONTENT_MAX_BYTES: "1024"
    }
  );
  assert.deepEqual(fromSpecificEnv.contentCapture, {
    capturePrompts: false,
    captureResponses: true,
    captureTools: true,
    captureThinking: true,
    maxContentBytes: 1024
  });

  // createOtlpTelemetryExporter forwards env contentCapture into traceExporter
  const posted = [];
  const telemetryExporter = createOtlpTelemetryExporter({
    config: { enabled: true, endpoint: "http://127.0.0.1:19432" },
    env: {
      EQUAXIS_OTLP_CAPTURE_PROMPTS: "true",
      EQUAXIS_OTLP_CONTENT_MAX_BYTES: "1024"
    },
    redactionMode: "disabled",
    flushIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      posted.push({ url, body: JSON.parse(String(init.body)) });
      return { ok: true, status: 200 };
    }
  });
  telemetryExporter.enqueueSpan(makeRichSpan());
  const flushRes = await telemetryExporter.flush();
  await telemetryExporter.shutdown();
  assert.equal(flushRes.ok, true);
  assert.equal(posted.length, 1);
  const exportedSpan = posted[0].body.resourceSpans[0].scopeSpans[0].spans[0];
  const exportedAttrs = attrsToMap(exportedSpan);
  assert.match(exportedAttrs["gen_ai.input.messages"], /unique_prompt_marker/);
  assert.equal(exportedAttrs["gen_ai.output.messages"], undefined);
  assert.doesNotMatch(JSON.stringify(posted[0].body), /policy_secret_key_9876543210/);
});

test("config defaults, merge, and validation cover persistMinLevel, localContentLink, and OTLP content capture fields", (t) => {
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.persistMinLevel, "info");
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.localContentLink, true);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.otlp.capturePrompts, false);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.otlp.captureResponses, false);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.otlp.captureTools, false);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.otlp.captureThinking, false);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.otlp.maxContentBytes, 16384);

  const root = makeTmpWorkspace(t, "equaxis-obs-policy-cfg-");
  const cfgPath = path.join(root, ".pi", "equaxis.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      observability: {
        persistMinLevel: "debug",
        localContentLink: false,
        otlp: {
          capturePrompts: true,
          captureResponses: false,
          captureTools: true,
          captureThinking: true,
          maxContentBytes: 4096
        }
      }
    }),
    "utf8"
  );
  const untrustedLoaded = loadEquaxisConfig(root, { trustProjectConfig: false });
  assert.equal(untrustedLoaded.observability.otlp.capturePrompts, false);
  const loaded = loadEquaxisConfig(root, { trustProjectConfig: true });
  assert.equal(loaded.observability.persistMinLevel, "debug");
  assert.equal(loaded.observability.localContentLink, false);
  assert.equal(loaded.observability.otlp.capturePrompts, true);
  assert.equal(loaded.observability.otlp.captureResponses, false);
  assert.equal(loaded.observability.otlp.captureTools, true);
  assert.equal(loaded.observability.otlp.captureThinking, true);
  assert.equal(loaded.observability.otlp.maxContentBytes, 4096);

  const invalidCases = [
    [{ persistMinLevel: "trace" }, /observability\.persistMinLevel/],
    [{ localContentLink: "yes" }, /observability\.localContentLink/],
    [{ otlp: { capturePrompts: "true" } }, /observability\.otlp\.capturePrompts/],
    [{ otlp: { captureResponses: 1 } }, /observability\.otlp\.captureResponses/],
    [{ otlp: { captureTools: null } }, /observability\.otlp\.captureTools/],
    [{ otlp: { captureThinking: "no" } }, /observability\.otlp\.captureThinking/],
    [{ otlp: { maxContentBytes: 511 } }, /observability\.otlp\.maxContentBytes/],
    [{ otlp: { maxContentBytes: 65537 } }, /observability\.otlp\.maxContentBytes/],
    [{ otlp: { maxContentBytes: 1024.5 } }, /observability\.otlp\.maxContentBytes/]
  ];

  for (const [obsOverride, pattern] of invalidCases) {
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, observability: obsOverride }), "utf8");
    assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), pattern, JSON.stringify(obsOverride));
  }
});

test("Phase 1 pointers: turn_end records messageEntryId/toolResultEntryIds, session_compact records compactionEntryId/firstKeptEntryId, and message_end/before_agent_start never call getLeafId", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-phase1-ptr-"));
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
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

  let leafIdCalls = 0;
  let currentLeafId = "leaf-compaction-fallback";
  const ctx = {
    cwd: workspace,
    hasUI: false,
    model: { provider: "openai", id: "gpt-4o" },
    sessionManager: {
      getSessionId: () => "phase1-pointer-sess",
      getBranch: () => [],
      getLeafId: () => {
        leafIdCalls += 1;
        return currentLeafId;
      }
    },
    ui: {
      theme: { fg: (_c, s) => String(s), bold: (s) => String(s) },
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {}
    }
  };

  for (const h of reliabilityExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
  for (const h of panelExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  // before_agent_start & message_end must NOT call getLeafId() (prevents Pi off-by-one bug)
  const callsBeforeStart = leafIdCalls;
  for (const h of reliabilityExt.handlers.get("before_agent_start") ?? []) {
    await h({ prompt: "Verify phase 1 pointers", messageType: "user", systemPrompt: "SYS" }, ctx);
  }
  for (const h of panelExt.handlers.get("before_agent_start") ?? []) {
    await h({ prompt: "DO_NOT_LOG_PANEL_PROMPT", messageType: "user", systemPrompt: "SYS" }, ctx);
  }
  for (const h of panelExt.handlers.get("message_end") ?? []) {
    await h({ message: { role: "assistant", content: [{ type: "text", text: "DO_NOT_LOG_ASSISTANT_BODY" }] } }, ctx);
  }
  assert.equal(leafIdCalls, callsBeforeStart, "before_agent_start and message_end must not call getLeafId()");

  // turn_end with native Pi messageEntryId + toolResultEntryIds (and body must NOT be written)
  for (const h of reliabilityExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 1 }, ctx);
  for (const h of reliabilityExt.handlers.get("turn_end") ?? []) {
    await h(
      {
        turnIndex: 1,
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "DO_NOT_LOG_TURN_BODY" }] },
        toolResults: [{ role: "toolResult", content: [{ type: "text", text: "DO_NOT_LOG_TOOL_BODY" }] }],
        messageEntryId: "entry-msg-001",
        toolResultEntryIds: ["entry-tool-001", "entry-tool-002", ""]
      },
      ctx
    );
  }

  // turn_end without pointers omits empty fields cleanly
  for (const h of reliabilityExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 2 }, ctx);
  for (const h of reliabilityExt.handlers.get("turn_end") ?? []) {
    await h({ turnIndex: 2, toolResults: [], messageEntryId: "  ", toolResultEntryIds: [] }, ctx);
  }

  // session_compact: (1) direct fields, (2) Pi native compactionEntry, (3) getLeafId fallback
  for (const h of panelExt.handlers.get("session_compact") ?? []) {
    await h({ reason: "manual", compactionEntryId: "cmp-direct-1", firstKeptEntryId: "kept-direct-1" }, ctx);
    await h(
      {
        reason: "threshold",
        compactionEntry: {
          id: "cmp-native-2",
          firstKeptEntryId: "kept-native-2",
          summary: "DO_NOT_LOG_COMPACTION_SUMMARY"
        }
      },
      ctx
    );
    await h({ reason: "overflow" }, ctx);
  }

  const hub = getWorkspaceTelemetryHub(workspace);
  const events = hub.query();
  const serialized = JSON.stringify(events);
  for (const forbidden of [
    "DO_NOT_LOG_PANEL_PROMPT",
    "DO_NOT_LOG_ASSISTANT_BODY",
    "DO_NOT_LOG_TURN_BODY",
    "DO_NOT_LOG_TOOL_BODY",
    "DO_NOT_LOG_COMPACTION_SUMMARY"
  ]) {
    assert.equal(serialized.includes(forbidden), false, `telemetry must remain metadata-only (leaked ${forbidden})`);
  }

  const turnEnds = events.filter((e) => e.event === "turn_end");
  assert.equal(turnEnds.length, 2);
  assert.equal(turnEnds[0].data.messageEntryId, "entry-msg-001");
  assert.deepEqual(turnEnds[0].data.toolResultEntryIds, ["entry-tool-001", "entry-tool-002"]);
  assert.equal(Object.hasOwn(turnEnds[1].data, "messageEntryId"), false);
  assert.equal(Object.hasOwn(turnEnds[1].data, "toolResultEntryIds"), false);

  const compacts = events.filter((e) => e.event === "session_compact");
  assert.equal(compacts.length, 3);
  assert.equal(compacts[0].data.compactionEntryId, "cmp-direct-1");
  assert.equal(compacts[0].data.firstKeptEntryId, "kept-direct-1");
  assert.equal(compacts[1].data.compactionEntryId, "cmp-native-2");
  assert.equal(compacts[1].data.firstKeptEntryId, "kept-native-2");
  assert.equal(compacts[2].data.compactionEntryId, "leaf-compaction-fallback");
  assert.equal(Object.hasOwn(compacts[2].data, "firstKeptEntryId"), false);

  for (const h of panelExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
  for (const h of reliabilityExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});

test("Campaign OBS-02: standard OpenTelemetry gen_ai.* prompt/completion/system_instructions keys never leak when contentCapture is OFF", () => {
  const sentinels = [
    "PRIVATE_USER_PROMPT_SENTINEL",
    "PRIVATE_MODEL_COMPLETION_SENTINEL",
    "PRIVATE_SYS_PROMPT_SENTINEL",
    "PRIVATE_CONTENT_PROMPT_SENTINEL",
    "PRIVATE_CONTENT_COMPLETION_SENTINEL",
    "PRIVATE_INDEXED_PROMPT_SENTINEL",
    "PRIVATE_INDEXED_COMPLETION_SENTINEL",
    "PRIVATE_USER_MSG_SENTINEL",
    "PRIVATE_ASSISTANT_MSG_SENTINEL",
    "PRIVATE_CONTENT_THINKING_SENTINEL",
    "PRIVATE_EVENT_PROMPT_SENTINEL"
  ];
  const rawAttrs = {
    "gen_ai.system": "openai",
    "gen_ai.request.model": "gpt-4o",
    "gen_ai.usage.input_tokens": 120,
    "gen_ai.usage.output_tokens": 45,
    "gen_ai.prompt": "PRIVATE_USER_PROMPT_SENTINEL",
    "gen_ai.completion": "PRIVATE_MODEL_COMPLETION_SENTINEL",
    "gen_ai.system_instructions": "PRIVATE_SYS_PROMPT_SENTINEL",
    "gen_ai.content.prompt": "PRIVATE_CONTENT_PROMPT_SENTINEL",
    "gen_ai.content.completion": "PRIVATE_CONTENT_COMPLETION_SENTINEL",
    "gen_ai.prompt.0.content": "PRIVATE_INDEXED_PROMPT_SENTINEL",
    "gen_ai.completion.0.content": "PRIVATE_INDEXED_COMPLETION_SENTINEL",
    "gen_ai.user.message": "PRIVATE_USER_MSG_SENTINEL",
    "gen_ai.assistant.message": "PRIVATE_ASSISTANT_MSG_SENTINEL",
    "gen_ai.content.thinking": "PRIVATE_CONTENT_THINKING_SENTINEL"
  };

  const span = {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    name: "chat",
    startedAtMs: 1_700_000_000_000,
    endedAtMs: 1_700_000_000_100,
    status: "ok",
    attributes: rawAttrs,
    events: [
      {
        name: "gen_ai.content.prompt",
        timestampMs: 1_700_000_000_050,
        attributes: {
          "gen_ai.prompt": "PRIVATE_EVENT_PROMPT_SENTINEL",
          "gen_ai.content.completion": "PRIVATE_CONTENT_COMPLETION_SENTINEL"
        }
      }
    ]
  };

  // 1) Traces / span events with default contentCapture OFF and redactionMode="disabled"
  const otlpSpan = spanToOtlpJson(span, { redactionMode: "disabled" });
  const traceJson = JSON.stringify(buildOtlpTracesPayload([span], { redactionMode: "disabled" }));
  const attrs = attrsToMap(otlpSpan);
  for (const s of sentinels) {
    assert.equal(traceJson.includes(s), false, `trace payload leaked ${s}`);
  }
  for (const droppedKey of [
    "gen_ai.prompt",
    "gen_ai.completion",
    "gen_ai.system_instructions",
    "gen_ai.content.prompt",
    "gen_ai.content.completion",
    "gen_ai.content.thinking"
  ]) {
    assert.equal(attrs[droppedKey], undefined, `${droppedKey} must be dropped when contentCapture is OFF`);
  }
  // Safe GenAI metadata remains intact
  assert.equal(attrs["gen_ai.system"], "openai");
  assert.equal(attrs["gen_ai.request.model"], "gpt-4o");
  assert.equal(attrs["gen_ai.usage.input_tokens"], "120");
  assert.equal(attrs["gen_ai.usage.output_tokens"], "45");

  // 2) Audit logs & metrics must also strip all gen_ai.* content keys
  const logsJson = JSON.stringify(
    buildOtlpAuditLogsPayload([{ event: "llm_audit", attributes: rawAttrs }], { redactionMode: "disabled" })
  );
  const metricsJson = JSON.stringify(
    buildOtlpMetricsPayload([{ name: "gen_ai.client.operation.duration", value: 10, attributes: rawAttrs }], { redactionMode: "disabled" })
  );
  for (const s of sentinels.slice(0, 10)) {
    assert.equal(logsJson.includes(s), false, `audit log payload leaked ${s}`);
    assert.equal(metricsJson.includes(s), false, `metrics payload leaked ${s}`);
  }

  // 3) Opt-in capturePrompts captures gen_ai.prompt with redaction without leaking completion
  const promptOnly = spanToOtlpJson(
    {
      ...span,
      attributes: {
        "gen_ai.prompt": `Prompt ${SECRET_OPENAI} PRIVATE_USER_PROMPT_SENTINEL`,
        "gen_ai.completion": "PRIVATE_MODEL_COMPLETION_SENTINEL"
      },
      events: []
    },
    { redactionMode: "disabled", contentCapture: { capturePrompts: true } }
  );
  const promptOnlyAttrs = attrsToMap(promptOnly);
  assert.match(promptOnlyAttrs["gen_ai.input.messages"], /PRIVATE_USER_PROMPT_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(promptOnly), /policy_secret_key_9876543210/);
  assert.doesNotMatch(JSON.stringify(promptOnly), /PRIVATE_MODEL_COMPLETION_SENTINEL/);

  // 4) Opt-in captureResponses captures gen_ai.completion with redaction without leaking prompt/system_instructions
  const respOnly = spanToOtlpJson(
    {
      ...span,
      attributes: {
        "gen_ai.system_instructions": "PRIVATE_SYS_PROMPT_SENTINEL",
        "gen_ai.content.completion": `Completion ${SECRET_BEARER} PRIVATE_CONTENT_COMPLETION_SENTINEL`
      },
      events: []
    },
    { redactionMode: "disabled", contentCapture: { captureResponses: true } }
  );
  const respOnlyAttrs = attrsToMap(respOnly);
  assert.match(respOnlyAttrs["gen_ai.output.messages"], /PRIVATE_CONTENT_COMPLETION_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(respOnly), /policy_super_secret_bearer_token_abc123/);
  assert.doesNotMatch(JSON.stringify(respOnly), /PRIVATE_SYS_PROMPT_SENTINEL/);
});
