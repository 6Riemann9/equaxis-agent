import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { computeMetricsSnapshot } from "#observability";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { createPrefixTracker, hashPrompt, longestCommonPrefixLength, stablePrefixStats } from "../src/prefix-stability.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("longestCommonPrefixLength computes byte-level stable prefix", () => {
  assert.equal(longestCommonPrefixLength("abc", "abc"), 3);
  assert.equal(longestCommonPrefixLength("abcde", "abxyz"), 2);
  assert.equal(longestCommonPrefixLength("", "abc"), 0);
  assert.equal(longestCommonPrefixLength("abc", ""), 0);
  assert.equal(longestCommonPrefixLength("abc", "abc"), 3);
  assert.equal(longestCommonPrefixLength("", ""), 0);
});

test("stablePrefixStats reports ratio of stable prefix to current prompt", () => {
  const stats = stablePrefixStats("FIXED PROMPT [dynamic-a]", "FIXED PROMPT [dynamic-b]");
  assert.equal(stats.commonPrefixLength, "FIXED PROMPT [dynamic-".length);
  assert.ok(stats.stableRatio > 0.5 && stats.stableRatio < 1);
  const identical = stablePrefixStats("same", "same");
  assert.equal(identical.stableRatio, 1);
  const unrelated = stablePrefixStats("aaaa", "bbbb");
  assert.equal(unrelated.commonPrefixLength, 0);
  assert.equal(unrelated.stableRatio, 0);
  const first = stablePrefixStats(null, "first-ever");
  assert.equal(first.commonPrefixLength, 0);
  assert.equal(first.stableRatio, 0);
});

test("prefix tracker excludes cold-start baseline from window and reports min/avg stability over warm turns", () => {
  const tracker = createPrefixTracker({ windowSize: 3 });
  const a = tracker.snapshot("FIXED [task-1]");
  const b = tracker.snapshot("FIXED [task-2]");
  const c = tracker.snapshot("FIXED [task-3]");
  assert.equal(a.isBaseline, true);
  assert.equal(a.stableRatio, null);
  assert.equal(a.minStableRatio, null);
  assert.equal(a.avgStableRatio, null);
  assert.equal(a.window, 0);
  assert.equal(b.isBaseline, false);
  assert.equal(b.window, 1);
  assert.equal(c.window, 2);
  assert.equal(tracker.history().length, 2);
  const d = tracker.snapshot("FIXED [task-3b]");
  assert.equal(d.window, 3);
  // window evicts oldest warm turn: 4th warm snapshot keeps size 3
  tracker.snapshot("COMPLETELY DIFFERENT PROMPT");
  assert.equal(tracker.history().length, 3);
  const e = tracker.snapshot("FIXED [task-4]");
  assert.equal(e.window, 3);
  assert.ok(e.minStableRatio !== null && e.avgStableRatio !== null);
  assert.ok(e.minStableRatio >= 0 && e.minStableRatio <= e.avgStableRatio);
});

test("tracker marks initial empty prompt as baseline and empty prompt after warm turn as zero-stability", () => {
  const tracker = createPrefixTracker();
  const coldEmpty = tracker.snapshot("");
  assert.equal(coldEmpty.currLength, 0);
  assert.equal(coldEmpty.isBaseline, true);
  assert.equal(coldEmpty.stableRatio, null);
  assert.equal(tracker.history().length, 0);

  const firstReal = tracker.snapshot("WARM_BASE");
  assert.equal(firstReal.isBaseline, true);
  assert.equal(firstReal.stableRatio, null);
  assert.equal(tracker.history().length, 0);

  const warmEmpty = tracker.snapshot("");
  assert.equal(warmEmpty.currLength, 0);
  assert.equal(warmEmpty.isBaseline, false);
  assert.equal(warmEmpty.stableRatio, 0);
  assert.equal(tracker.history().length, 1);
});

test("hashPrompt fingerprints prompts for cross-session comparison", () => {
  const a = hashPrompt("same prompt content");
  const b = hashPrompt("same prompt content");
  const c = hashPrompt("different prompt content");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.match(hashPrompt(""), /^[0-9a-f]{16}$/);
});

test("prefix-stability extension includes active tool loadout digest and leaves no temp state files", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prefix-ext-"));
  const homeDir = path.join(root, ".equaxis-home");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(root);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "prefix-stability.ts")],
    root,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  let activeToolNames = ["read", "write"];
  const allTools = [
    { name: "read", description: "Read file", parameters: { type: "object" } },
    { name: "write", description: "Write file", parameters: { type: "object" } },
    { name: "bash", description: "Run shell", parameters: { type: "object" } }
  ];
  loaded.runtime.getAllTools = () => allTools;
  loaded.runtime.getActiveTools = () => activeToolNames;

  const prefixExt = loaded.extensions.find((e) => path.basename(e.path) === "prefix-stability.ts");
  assert.ok(prefixExt);

  const statusUpdates = [];
  const ctx = {
    cwd: root,
    hasUI: true,
    sessionManager: { getSessionId: () => "prefix-test-sess" },
    ui: {
      setStatus: (key, val) => { statusUpdates.push({ key, val }); },
      notify: () => {}
    }
  };

  const beforeStart = prefixExt.handlers.get("before_agent_start") ?? [];
  assert.equal(beforeStart.length, 1);

  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);
  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);

  // 动态变更工具清单，必须导致 toolManifestSha 变化及稳定比低于 1
  activeToolNames = ["read", "write", "bash"];
  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);

  const hub = getWorkspaceTelemetryHub(root);
  const events = hub.query({ source: "prefix-stability", event: "prefix_stability" });
  assert.equal(events.length, 3);
  // 第 0 轮冷启动基线：isBaseline=true, stableRatio=null，且不污染聚合均值与最小值
  assert.equal(events[0].data.isBaseline, true);
  assert.equal(events[0].data.stableRatio, null);
  assert.match(statusUpdates[0].val, /Prefix baseline/);
  assert.equal(events[1].data.isBaseline, false);
  assert.equal(events[1].data.stableRatio, 1);
  assert.equal(events[1].data.systemPromptStableRatio, 1);
  assert.equal(events[1].data.toolCount, 2);
  assert.equal(events[2].data.toolCount, 3);
  assert.notEqual(events[1].data.toolManifestSha, events[2].data.toolManifestSha);
  assert.ok(events[2].data.stableRatio < 1);
  assert.equal(events[2].data.systemPromptStableRatio, 1);

  // 聚合指标在冷启动（Turn 0）+ 1 轮稳定（Turn 1）下仅统计暖轮次，不被 Turn 0 虚低
  const warmMetrics = computeMetricsSnapshot(events.slice(0, 2));
  assert.equal(warmMetrics.prefixStability.samples, 1);
  assert.equal(warmMetrics.prefixStability.avgRatio, 1);
  assert.equal(warmMetrics.prefixStability.minRatio, 1);

  const stateFiles = fs.readdirSync(path.join(homeDir, ".equaxis", "projects")).flatMap((slug) =>
    fs.readdirSync(path.join(homeDir, ".equaxis", "projects", slug, "telemetry"))
  );
  assert.ok(stateFiles.includes("prefix-stability.json"));
  assert.equal(stateFiles.some((name) => name.includes(".tmp-")), false);
  for (const h of prefixExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});

test("Issue #211: all defaultActive: false tools omit promptSnippet & promptGuidelines so tool_search keeps systemPrompt 100% byte-stable", async (t) => {
  const {
    SessionManager,
    SettingsManager,
    createAgentSessionFromServices,
    createAgentSessionServices
  } = await import("@earendil-works/pi-coding-agent");
  const { loadEquaxisConfigLayers } = await import("../src/equaxis-config.mjs");
  const { checkExtensionContracts, extensionPaths } = await import("../src/extension-compat.mjs");
  const { profileExtensionSelection } = await import("../src/runtime-profiles.mjs");
  const { buildEquaxisSystemPrompt } = await import("../src/harness/system-prompt.mjs");

  const agentSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prefix-deferred-"));
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(agentSandbox, "equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(agentSandbox, { recursive: true, force: true });
  });

  // Evaluate the bundled full profile, independent of local extension allowlists.
  const cfg = loadEquaxisConfigLayers(agentSandbox).effective;
  const contracts = checkExtensionContracts({
    projectRoot: repoRoot,
    manifestPath: path.resolve(repoRoot, cfg.extensions.manifest)
  });
  const sel = profileExtensionSelection("full", cfg.extensions);
  const extPaths = extensionPaths(repoRoot, contracts.manifest, sel);

  // 1) 静态扩展注册校验：全仓库所有 .pi/extensions/*.ts 中的 defaultActive: false 工具不得声明 promptSnippet / promptGuidelines
  const loaded = await discoverAndLoadExtensions(
    extPaths,
    repoRoot,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const offenders = [];
  let deferredCount = 0;
  for (const ext of loaded.extensions) {
    for (const [toolName, tool] of ext.tools.entries()) {
      const def = tool.definition;
      if (def.defaultActive === false) {
        deferredCount += 1;
        if (def.promptSnippet !== undefined || (Array.isArray(def.promptGuidelines) && def.promptGuidelines.length > 0)) {
          offenders.push(`${path.basename(ext.path)}:${toolName}`);
        }
      }
    }
  }
  assert.ok(deferredCount >= 20, `expected >= 20 deferred tools, got ${deferredCount}`);
  assert.deepEqual(offenders, [], `deferred tools must omit promptSnippet/promptGuidelines: ${offenders.join(", ")}`);

  // 2) 真实会话端到端校验：通过 tool_search 激活 companion_* / browser_action / code_graph_query 前后，systemPrompt 逐字节完全一致
  const sm = SettingsManager.inMemory({ quietStartup: true }, { projectTrusted: false });
  const services = await createAgentSessionServices({
    cwd: repoRoot,
    agentDir: agentSandbox,
    settingsManager: sm,
    modelRuntimeSignal: AbortSignal.timeout(5000),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalExtensionPaths: extPaths
    }
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(repoRoot)
  });
  try {
    await session.bindExtensions({ mode: "rpc" });
    const promptBefore = buildEquaxisSystemPrompt(session.systemPrompt, { includeControls: true });

    const loadedExts = services.resourceLoader.getExtensions().extensions;
    const catalogExt = loadedExts.find((ext) => path.basename(ext.path) === "tool-catalog.ts");
    const toolSearch = catalogExt?.tools.get("tool_search")?.definition;
    assert.ok(toolSearch);

    const r1 = await toolSearch.execute("prefix-c", { query: "companion teammate", limit: 5 });
    const r2 = await toolSearch.execute("prefix-b", { query: "browser_action", limit: 5 });
    const r3 = await toolSearch.execute("prefix-g", { query: "code_graph_query", limit: 5 });
    assert.ok([...r1.details.activated, ...r2.details.activated, ...r3.details.activated].length >= 3);

    const promptAfter = buildEquaxisSystemPrompt(session.systemPrompt, { includeControls: true });
    const stats = stablePrefixStats(promptBefore, promptAfter);
    assert.equal(stats.stableRatio, 1, "activating deferred tools must not alter systemPrompt bytes");
    assert.equal(promptAfter, promptBefore);

    // P0-6: before_agent_start 通过 structured systemPromptOptions 原地注入 Equaxis 提示词，绝不触发 forceSystemPrompt
    const beforeResult = await session._extensionRunner.emitBeforeAgentStart(
      { messageType: "user", prompt: "Inspect repo" },
      session._baseSystemPromptOptions
    );
    assert.equal(
      beforeResult.systemPromptOptions.forceSystemPrompt,
      undefined,
      "reliability-harness must not set forceSystemPrompt so incremental toolsAdded stay at transcript tail"
    );
    const { buildSystemPrompt } = await import(
      new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js", import.meta.url)
    );
    const rendered = buildSystemPrompt(beforeResult.systemPromptOptions);
    assert.ok(rendered.startsWith("You are Equaxis, a local AI agent"));
    assert.equal(rendered.includes("Pi documentation"), false);
    assert.equal(rendered.includes("<equaxis_controls>"), true);

    // 验证 transformContext 不会把尾部增量 system(toolsAdded) 拍扁抬升到 messages[0]
    session._runSystemPromptOptions = beforeResult.systemPromptOptions;
    const headSys = {
      role: "system",
      content: "",
      sections: { preamble: "You are Equaxis" },
      toolsAdded: [{ name: "read", description: "read", parameters: {} }],
      timestamp: 1
    };
    const userMsg = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2 };
    const tailToolsAdded = {
      role: "system",
      content: "",
      toolsAdded: [{ name: "companion_submit_task", description: "submit", parameters: {} }],
      timestamp: 3
    };
    const projected = await session.agent.transformContext([headSys, userMsg, tailToolsAdded]);
    assert.equal(projected.length, 3, "incremental tail system message must not be collapsed into messages[0]");
    assert.deepEqual(projected[0].toolsAdded.map((tool) => tool.name), ["read"]);
    assert.deepEqual(projected[2].toolsAdded.map((tool) => tool.name), ["companion_submit_task"]);
  } finally {
    await session.dispose();
    await services.modelRuntime.dispose?.();
  }
});

test("P0-6: prefix-stability does not overwrite lastSessionSample within the same session and rotates only on session switch", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prefix-cross-"));
  const homeDir = path.join(root, ".equaxis-home");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(root);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "prefix-stability.ts")],
    root,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((e) => path.basename(e.path) === "prefix-stability.ts");
  const beforeStart = ext.handlers.get("before_agent_start")[0];
  const sessionStart = ext.handlers.get("session_start")[0];

  let currentSessionId = "session-A";
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: { getSessionId: () => currentSessionId },
    ui: { setStatus: () => {}, notify: () => {} }
  };

  // Session A: no previous session exists -> crossSessionRatio must stay null across ALL turns of Session A
  await sessionStart({ reason: "startup" }, ctx);
  await beforeStart({ systemPrompt: "SESSION_A_PROMPT_V1" }, ctx);
  await beforeStart({ systemPrompt: "SESSION_A_PROMPT_V1" }, ctx);

  // Switch to Session B: baseline becomes Session A's sample and stays anchored to Session A across Session B turns
  currentSessionId = "session-B";
  await sessionStart({ reason: "new" }, ctx);
  await beforeStart({ systemPrompt: "SESSION_A_PROMPT_V1" }, ctx);
  await beforeStart({ systemPrompt: "COMPLETELY_DIFFERENT_B2" }, ctx);
  await beforeStart({ systemPrompt: "COMPLETELY_DIFFERENT_B2" }, ctx);

  const hub = getWorkspaceTelemetryHub(root);
  const events = hub.query({ source: "prefix-stability", event: "prefix_stability" });
  assert.equal(events.length, 5);
  assert.equal(events[0].data.crossSessionRatio, null);
  assert.equal(events[1].data.crossSessionRatio, null, "Turn 1 of first session must not compare against its own Turn 0");
  assert.equal(events[2].data.isBaseline, true);
  assert.equal(events[2].data.crossSessionRatio, 1, "Turn 0 of Session B should compare against Session A");
  assert.equal(events[3].data.crossSessionRatio, 0, "Turn 1 of Session B compares against Session A");
  assert.equal(events[4].data.stableRatio, 1, "Turn 2 intra-session matches Turn 1");
  assert.equal(events[4].data.crossSessionRatio, 0, "Turn 2 crossSessionRatio must remain anchored to Session A, not overwritten by Turn 1");

  for (const h of ext.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});

test("prefix-stability resets tracker on workspace switch, honors empty activeTools=[], keeps warm state after empty prompt, and avoids lone UTF-16 surrogates", async (t) => {
  // 1) Pure tracker: after a warm turn and an empty turn, the next non-empty turn must NOT reset to isBaseline=true
  const tracker = createPrefixTracker({ windowSize: 5 });
  const t0 = tracker.snapshot("WARM_BASE");
  assert.equal(t0.isBaseline, true);
  const t1 = tracker.snapshot("");
  assert.equal(t1.isBaseline, false);
  assert.equal(t1.stableRatio, 0);
  const t2 = tracker.snapshot("WARM_BASE");
  assert.equal(t2.isBaseline, false, "warm turn after empty prompt must not silently reset baseline");
  assert.equal(t2.stableRatio, 0);
  assert.equal(tracker.history().length, 2);

  // Surrogate pair boundary in longestCommonPrefixLength must not split a shared high surrogate
  assert.equal(longestCommonPrefixLength("😀", "😁"), 0);
  assert.equal(longestCommonPrefixLength("ok😀", "ok😁"), 2);

  // 2) Real extension: workspace switch resets tracker, empty activeTools=[] reports toolCount=0, Windows drive case stays same workspace
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prefix-ws-switch-"));
  const wsA = path.join(root, "wsA");
  const wsB = path.join(root, "wsB");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const homeDir = path.join(root, ".equaxis-home");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(wsA);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "prefix-stability.ts")],
    wsA,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  loaded.runtime.getAllTools = () => [
    { name: "read", description: "Read file", parameters: { type: "object" } },
    { name: "bash", description: "Run shell", parameters: { type: "object" } }
  ];
  loaded.runtime.getActiveTools = () => [];

  const ext = loaded.extensions.find((e) => path.basename(e.path) === "prefix-stability.ts");
  const beforeStart = ext.handlers.get("before_agent_start")[0];

  const ctxA = {
    cwd: wsA,
    hasUI: false,
    sessionManager: { getSessionId: () => "sess-ws-A" },
    ui: { setStatus: () => {}, notify: () => {} }
  };
  await beforeStart({ systemPrompt: "PROMPT_A_".padEnd(119999, "x") + "🚀TAIL" }, ctxA);
  const eventsA1 = getWorkspaceTelemetryHub(wsA).query({ source: "prefix-stability", event: "prefix_stability" });
  assert.equal(eventsA1.length, 1);
  assert.equal(eventsA1[0].data.toolCount, 0, "empty activeTools=[] must report toolCount=0 instead of falling back to allTools");
  assert.equal(eventsA1[0].data.isBaseline, true);

  // Verify persisted prefix-stability.json sample slice contains no lone UTF-16 surrogates
  const projectDirs = fs.readdirSync(path.join(homeDir, ".equaxis", "projects"));
  const stateJsonPath = projectDirs
    .map((slug) => path.join(homeDir, ".equaxis", "projects", slug, "telemetry", "prefix-stability.json"))
    .find((p) => fs.existsSync(p));
  assert.ok(stateJsonPath);
  const savedSample = JSON.parse(fs.readFileSync(stateJsonPath, "utf8")).sample;
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(savedSample),
    false,
    "persisted prefix-stability.json sample must not split UTF-16 surrogate pairs"
  );

  // On Windows, same workspace with toggled drive-letter casing must NOT reset tracker
  if (process.platform === "win32" && /^[A-Za-z]:/.test(wsA)) {
    const toggledDrive = (wsA[0] === wsA[0].toUpperCase() ? wsA[0].toLowerCase() : wsA[0].toUpperCase()) + wsA.slice(1);
    const ctxAToggled = { ...ctxA, cwd: toggledDrive };
    await beforeStart({ systemPrompt: "PROMPT_A_".padEnd(119999, "x") + "🚀TAIL" }, ctxAToggled);
    const eventsA2 = getWorkspaceTelemetryHub(wsA).query({ source: "prefix-stability", event: "prefix_stability" });
    assert.equal(eventsA2.length, 2);
    assert.equal(eventsA2[1].data.isBaseline, false, "drive-letter case change on same Windows workspace must not reset baseline");
    assert.equal(eventsA2[1].data.stableRatio, 1);
  }

  // Switch to a different workspace wsB -> tracker MUST reset so wsB Turn 0 is a clean baseline
  const ctxB = {
    cwd: wsB,
    hasUI: false,
    sessionManager: { getSessionId: () => "sess-ws-B" },
    ui: { setStatus: () => {}, notify: () => {} }
  };
  await beforeStart({ systemPrompt: "COMPLETELY_DIFFERENT_WORKSPACE_B_PROMPT" }, ctxB);
  const eventsB = getWorkspaceTelemetryHub(wsB).query({ source: "prefix-stability", event: "prefix_stability" });
  assert.equal(eventsB.length, 1);
  assert.equal(eventsB[0].data.isBaseline, true, "first turn after switching workspace must be baseline");
  assert.equal(eventsB[0].data.stableRatio, null, "workspace switch Turn 0 must not inherit previous workspace tracker");

  for (const h of ext.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctxB);
});
