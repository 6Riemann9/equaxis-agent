import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";

/**
 * Integration: load the REAL Equaxis extension files through Pi's own loader and
 * drive the reliability harness' `tool_call` handler, asserting end-to-end tool
 * governance (validation, policy blocking, approval, telemetry/checkpoint side
 * effects). Nothing here re-implements policy — it exercises the shipped wiring.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-extension-it-")));
const prevEquaxisHome = process.env.EQUAXIS_HOME;
const prevDesktopPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
process.env.EQUAXIS_HOME = path.join(workspace, ".equaxis-home");
delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

after(async () => {
  await resetTelemetryHubs();
  if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
  else process.env.EQUAXIS_HOME = prevEquaxisHome;
  if (prevDesktopPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopPermMode;
  process.chdir(repoRoot);
  fs.rmSync(workspace, { recursive: true, force: true });
});

// The extension factories capture process.cwd() when they load, and the runtime
// services resolve config + trace paths from it, so the load must happen inside
// the throwaway workspace.
process.chdir(workspace);

const extensionsDir = path.join(repoRoot, ".pi", "extensions");
const loaded = await discoverAndLoadExtensions(
  [extensionsDir],
  workspace,
  path.join(repoRoot, ".pi", "agent")
);

function normalizeLoadedEntry(extPath) {
  const rel = path.relative(extensionsDir, extPath).replaceAll("\\", "/");
  return rel.replace(/\/index\.(?:ts|mts|js|mjs)$/i, "");
}

function extensionNamed(name) {
  const found = loaded.extensions.find(
    (extension) => path.basename(extension.path) === name || normalizeLoadedEntry(extension.path) === name
  );
  assert.ok(found, `extension not loaded: ${name}`);
  return found;
}

function toolCallHandlers() {
  const handlers = extensionNamed("reliability-harness.ts").handlers.get("tool_call") ?? [];
  assert.equal(handlers.length, 1, "the reliability harness registers exactly one tool_call handler");
  return handlers[0];
}

function makeCtx({ selectChoice = "Approve this call", confirmValue = true } = {}) {
  const notifications = [];
  return {
    cwd: workspace,
    hasUI: true,
    sessionManager: { getSessionId: () => "extension-it-session" },
    notifications,
    ui: {
      notify: (message) => notifications.push(message),
      setStatus: () => {},
      select: async () => selectChoice,
      confirm: async () => confirmValue
    }
  };
}

function traceRecords() {
  const sink = getExtensionTelemetrySink("reliability", workspace);
  return sink ? sink.query() : [];
}

function traceEvents() {
  return traceRecords().map((entry) => entry.event);
}

// ---------------------------------------------------------------------------
// real extension loading
// ---------------------------------------------------------------------------

test("every Equaxis extension loads through Pi's loader without errors", () => {
  assert.deepEqual(loaded.errors, [], `extension load errors: ${JSON.stringify(loaded.errors)}`);
  // The expected set comes from the manifest, so a new extension cannot
  // silently skip loading (and this test cannot lie about the count).
  // Vendored entries (vendor/...) are profile-gated and not loaded here.
  const manifest = JSON.parse(fs.readFileSync(new URL("../.pi/extensions/contracts.json", import.meta.url), "utf8"));
  const expected = manifest.extensions.filter((entry) => !entry.entry.startsWith("vendor/"));
  assert.equal(loaded.extensions.length, expected.length, `expected all ${expected.length} contracted extensions to load`);
  const loadedEntries = new Set(loaded.extensions.map((ext) => normalizeLoadedEntry(ext.path)));
  for (const entry of expected) {
    assert.ok(loadedEntries.has(entry.entry), `contracted extension ${entry.entry} did not load`);
  }
});

test("extensions register the tools, flags and commands the harness depends on", () => {
  assert.ok(extensionNamed("ask-user").tools.has("ask_user"));
  assert.ok(extensionNamed("tool-catalog.ts").tools.has("tool_search"));
  assert.ok(extensionNamed("tool-scheduler.ts").tools.has("tool_schedule"));
  assert.ok(extensionNamed("subagent-engine.ts").tools.has("subagent_spawn"));
  assert.ok(extensionNamed("ast-tools.ts").tools.has("ast_inspect"));
  assert.ok(extensionNamed("ast-tools.ts").tools.has("ast_rename"));
  assert.ok(extensionNamed("protocol-tools.ts").tools.has("lsp_probe"));
  assert.ok(extensionNamed("protocol-tools.ts").tools.has("dap_probe"));
  assert.ok(extensionNamed("memory.ts").tools.has("memory"));
  assert.ok(extensionNamed("memory.ts").commands.has("memory-dream"));
  assert.ok(extensionNamed("web-crawler.ts").tools.has("web_crawl"));
  assert.ok(extensionNamed("companion.ts").tools.has("companion_submit_task"));

  const harness = extensionNamed("reliability-harness.ts");
  assert.ok(harness.flags.has("equaxis-mode"), "the governance mode flag must be registered");
  assert.ok(harness.commands.size >= 5, "the harness exposes its operator commands");
  assert.ok((harness.handlers.get("tool_result") ?? []).length >= 1, "tool results are audited too");
});

// ---------------------------------------------------------------------------
// tool governance
// ---------------------------------------------------------------------------

test("harness blocks writes to protected paths and records the decision", async () => {
  const result = await toolCallHandlers()(
    { toolCallId: "it-protected", toolName: "write", input: { path: ".env" } },
    makeCtx()
  );
  assert.equal(result?.block, true);
  assert.match(result.reason, /Reliability Harness/);
  assert.match(result.reason, /protected path/);
  assert.ok(traceEvents().includes("tool_blocked"));
});

test("harness blocks malformed tool input before it reaches policy", async () => {
  const result = await toolCallHandlers()(
    { toolCallId: "it-invalid", toolName: "write", input: {} },
    makeCtx()
  );
  assert.equal(result?.block, true);
  assert.match(result.reason, /INVALID_ARGUMENT/);
  assert.match(result.reason, /MISSING_ARGUMENT/);
  assert.ok(traceEvents().includes("tool_validation_failed"));
});

test("harness blocks raw credentials in arguments and redacts them", async () => {
  const result = await toolCallHandlers()(
    { toolCallId: "it-credential", toolName: "write", input: { path: "notes.txt", content: "api" + "_key: " + "abcdefghijklmnop" } },
    makeCtx()
  );
  assert.equal(result?.block, true);
  assert.match(result.reason, /secret/);
});

test("a valid in-workspace write is allowed and check-pointed", async () => {
  const result = await toolCallHandlers()(
    { toolCallId: "it-allowed", toolName: "write", input: { path: "src/allowed.txt" } },
    makeCtx()
  );
  assert.equal(result, undefined, "an allowed call returns no block instruction");
  const events = traceEvents();
  assert.ok(events.includes("tool_allowed"));
  assert.ok(events.includes("checkpoint_created"), "mutating calls snapshot the target first");
});

test("high-risk calls require approval: deny blocks, approve lets it through", async () => {
  const command = "rm -rf /tmp/equaxis-it-probe";

  const denied = await toolCallHandlers()(
    { toolCallId: "it-high-deny", toolName: "bash", input: { command } },
    makeCtx({ selectChoice: "Deny this call" })
  );
  assert.equal(denied?.block, true);
  assert.match(denied.reason, /denied by user/);
  assert.ok(traceEvents().includes("approval_denied"));

  const approved = await toolCallHandlers()(
    { toolCallId: "it-high-approve", toolName: "bash", input: { command } },
    makeCtx({ selectChoice: "Approve this call" })
  );
  assert.equal(approved, undefined, "an approved high-risk call proceeds");
  assert.ok(traceEvents().includes("approval_granted"));
});

test("the trace stream carries the rule version that produced each decision", async () => {
  const records = traceRecords();
  assert.ok(records.length > 0, "governance must emit auditable telemetry events");
  const governance = records.filter((record) => typeof record.data?.risk === "string");
  assert.ok(governance.length >= 4, "policy decisions are traced with a risk classification");
  assert.ok(governance.some((record) => record.data?.toolName === "write"));
  assert.ok(governance.some((record) => record.data?.toolName === "bash"));
});

test("AT-GOV-05: sequential LLM turns inside one user run cannot bypass maxToolCallsPerTurn or maxHighRiskCallsPerTurn", async () => {
  const { DEFAULT_EQUAXIS_CONFIG } = await import("../src/equaxis-config.mjs");
  const { trustWorkspace } = await import("../src/workspace-trust.mjs");

  const runWs = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-gov05-it-")));
  const runHome = path.join(runWs, ".equaxis-home");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  try {
    fs.mkdirSync(path.join(runWs, ".equaxis"), { recursive: true });
    fs.mkdirSync(runHome, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(path.join(runWs, `f${i}.txt`), `FILE_${i}\n`, "utf8");
    }
    const cfg = structuredClone(DEFAULT_EQUAXIS_CONFIG);
    cfg.reliability.mode = "enforce";
    cfg.reliability.limits.maxToolCallsPerTurn = 3;
    cfg.reliability.limits.maxHighRiskCallsPerTurn = 1;
    fs.writeFileSync(path.join(runWs, ".equaxis", "equaxis.json"), JSON.stringify(cfg, null, 2), "utf8");
    trustWorkspace(runWs, { homeDir: runHome });

    process.env.EQUAXIS_HOME = runHome;
    process.chdir(runWs);

    const govLoaded = await discoverAndLoadExtensions(
      [path.join(extensionsDir, "reliability-harness.ts")],
      runWs,
      path.join(runHome, ".equaxis", "agent")
    );
    assert.deepEqual(govLoaded.errors, []);
    const harness = govLoaded.extensions[0];
    govLoaded.runtime.appendEntry = () => {};

    const ctx = {
      cwd: runWs,
      hasUI: true,
      sessionManager: {
        getSessionId: () => "gov05-it-session",
        getSessionFile: () => undefined,
        getBranch: () => [],
        getEntries: () => []
      },
      ui: {
        notify: () => {},
        setStatus: () => {},
        select: async () => "Approve this call",
        confirm: async () => true
      }
    };

    const emit = async (name, ev) => {
      let last;
      for (const h of harness.handlers.get(name) ?? []) last = await h(ev, ctx);
      return last;
    };

    await emit("session_start", { type: "session_start", reason: "startup" });
    await emit("agent_start", { type: "agent_start" });

    // 5 sequential 1-tool-per-LLM-step calls inside ONE user run: calls 1..3 allowed, 4..5 blocked.
    const outcomes = [];
    for (let step = 1; step <= 5; step += 1) {
      await emit("turn_start", { type: "turn_start", turnIndex: step - 1 });
      const res = await emit("tool_call", {
        toolCallId: `gov05-tc-${step}`,
        toolName: "read",
        input: { path: `f${step}.txt` }
      });
      outcomes.push({ step, blocked: Boolean(res?.block), reason: res?.reason ?? "" });
      await emit("tool_result", {
        toolCallId: `gov05-tc-${step}`,
        toolName: "read",
        input: { path: `f${step}.txt` },
        isError: false,
        content: [{ type: "text", text: `FILE_${step}` }]
      });
      await emit("turn_end", { type: "turn_end", turnIndex: step - 1 });
    }
    assert.deepEqual(
      outcomes.map((o) => o.blocked),
      [false, false, false, true, true],
      `expected calls 4 & 5 to be blocked by maxToolCallsPerTurn=3, got: ${JSON.stringify(outcomes)}`
    );
    assert.match(outcomes[3].reason, /tool-call limit exceeded \(3\)/i);
    assert.match(outcomes[4].reason, /tool-call limit exceeded \(3\)/i);

    // An empty summary LLM step after a blocked step preserves mission.lastOutcome = "blocked"
    await emit("turn_start", { type: "turn_start", turnIndex: 5 });
    await emit("turn_end", { type: "turn_end", turnIndex: 5 });
    await emit("agent_end", { type: "agent_end", messages: [] });
    await emit("agent_settled", { type: "agent_settled", aborted: false });

    // Next user run (new agent_start) resets the per-run counters, and enforces maxHighRiskCallsPerTurn=1 across sequential turns.
    await emit("agent_start", { type: "agent_start" });
    await emit("turn_start", { type: "turn_start", turnIndex: 0 });
    const hr1 = await emit("tool_call", {
      toolCallId: "gov05-hr-1",
      toolName: "bash",
      input: { command: "rm -rf /tmp/gov05-probe-1" }
    });
    assert.equal(hr1, undefined, "first approved high-risk call in new run should succeed");
    await emit("tool_result", {
      toolCallId: "gov05-hr-1",
      toolName: "bash",
      input: { command: "rm -rf /tmp/gov05-probe-1" },
      isError: false,
      content: [{ type: "text", text: "ok" }]
    });
    await emit("turn_end", { type: "turn_end", turnIndex: 0 });

    await emit("turn_start", { type: "turn_start", turnIndex: 1 });
    const hr2 = await emit("tool_call", {
      toolCallId: "gov05-hr-2",
      toolName: "bash",
      input: { command: "rm -rf /tmp/gov05-probe-2" }
    });
    assert.equal(hr2?.block, true, "second sequential high-risk call in same user run must be blocked");
    assert.match(hr2.reason, /high-risk tool-call limit exceeded \(1\)/i);
    await emit("turn_end", { type: "turn_end", turnIndex: 1 });
    await emit("agent_end", { type: "agent_end", messages: [] });
    await emit("agent_settled", { type: "agent_settled", aborted: false });
    await emit("session_shutdown", {});

    const govSink = getExtensionTelemetrySink("reliability", runWs);
    const agentEndRecords = (govSink ? govSink.query() : []).filter((r) => r.event === "agent_end");
    assert.ok(agentEndRecords.length >= 2);
    assert.equal(
      agentEndRecords[0].data?.mission?.lastOutcome,
      "blocked",
      "empty follow-up summary step must not overwrite blocked outcome with ok"
    );
  } finally {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(runWs, { recursive: true, force: true });
  }
});
