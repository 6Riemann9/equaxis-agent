import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-ext-compat-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  checkExtensionContracts,
  collectExtensionCapabilities,
  diffExtensionCapabilities,
  extensionCapabilitySnapshot,
  extensionPaths,
  inspectLoadedExtensions,
  satisfiesVersion,
  validateExtensionManifest
} from "../src/extension-compat.mjs";
import { profileExtensionSelection } from "../src/runtime-profiles.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";
import { loadPluginsState, togglePluginState } from "../src/tui/customize-center.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");

function writeExtensionRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-extension-contract-"));
  fs.mkdirSync(path.join(root, ".pi", "extensions"), { recursive: true });
  return root;
}

test("matches the supported Pi compatibility range", () => {
  assert.equal(satisfiesVersion("0.83.0", ">=0.83.0 <0.84.0"), true);
  assert.equal(satisfiesVersion("0.83.9", ">=0.83.0 <0.84.0"), true);
  assert.equal(satisfiesVersion("0.84.0", ">=0.83.0 <0.84.0"), false);
  assert.equal(satisfiesVersion("0.83.0", "^0.83.0"), true);
  assert.equal(satisfiesVersion("0.84.0", "^0.83.0"), false);
});

test("rejects missing dependencies and cycles in the extension graph", (t) => {
  const root = writeExtensionRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(root, ".pi", "extensions", name), "export default () => {};\n");

  const report = validateExtensionManifest({
    schemaVersion: 1,
    piRange: "*",
    extensions: [
      { id: "a", entry: "a.ts", contractVersion: 1, piRange: "*", failureMode: "fatal", requires: ["cap:b"], provides: ["cap:a"] },
      { id: "b", entry: "b.ts", contractVersion: 1, piRange: "*", failureMode: "fatal", requires: ["cap:a"], provides: ["cap:b"] }
    ]
  }, { projectRoot: root, piVersion: "0.83.0" });

  assert.equal(report.ok, false);
  assert.ok(report.errors.some((item) => item.message.includes("dependency cycle")));
});

test("reports optional extension load failure as degradation", () => {
  const result = inspectLoadedExtensions(
    {
      extensions: [],
      errors: [{ path: "/project/.pi/extensions/optional.ts", error: "factory failed" }],
      runtime: {}
    },
    {
      errors: [],
      warnings: [],
      contracts: [{
        id: "optional",
        entry: "optional.ts",
        contractVersion: 1,
        failureMode: "degrade",
        requires: [],
        provides: ["tool:optional"]
      }]
    }
  );

  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((item) => item.message.includes("factory failed")));
});

test("treats third-party Pi extensions (no contract) as notes, not warnings", () => {
  const thirdParty = {
    path: "/project/.pi/extensions/community.ts",
    tools: new Map(),
    commands: new Map(),
    flags: new Map(),
    handlers: new Map()
  };
  const result = inspectLoadedExtensions(
    {
      extensions: [thirdParty],
      errors: [{ path: "/project/.pi/extensions/broken-community.ts", error: "factory failed" }],
      runtime: {}
    },
    {
      errors: [],
      warnings: [],
      contracts: []
    }
  );

  // With no Equaxis contracts in play, the runtime stays healthy...
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  // ...and Pi-ecosystem extensions are reported as notes, never as warnings.
  assert.deepEqual(result.warnings, []);
  assert.ok(result.notes.some((item) => item.message.includes("has no Equaxis contract")));
  assert.ok(result.notes.some((item) => item.message.includes("uncontracted extension failed to load")));
});

test("detects a loaded extension that violates its declared capabilities", () => {
  const extension = {
    path: "/project/.pi/extensions/core.ts",
    tools: new Map(),
    commands: new Map(),
    flags: new Map(),
    handlers: new Map()
  };
  const result = inspectLoadedExtensions(
    { extensions: [extension], errors: [], runtime: {} },
    {
      errors: [],
      warnings: [],
      contracts: [{
        id: "core",
        entry: "core.ts",
        contractVersion: 1,
        failureMode: "fatal",
        requires: [],
        provides: ["tool:required_tool"]
      }]
    }
  );

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.message.includes("required_tool")));
});

test("selects extension paths from manifest and preserves fatal contracts", () => {
  const manifest = {
    extensions: [
      { id: "provider", entry: "provider.ts", failureMode: "fatal" },
      { id: "memory", entry: "memory.ts", failureMode: "degrade" },
      { id: "web", entry: "web.ts", failureMode: "degrade" }
    ]
  };
  const selected = extensionPaths("/project", manifest, { enabled: ["web"], disabled: ["memory"] })
    .map((item) => path.basename(item));
  assert.deepEqual(selected, ["provider.ts", "web.ts"]);
});

test("validates and loads the repository extension contracts against Pi", async (t) => {
  const report = checkExtensionContracts({ projectRoot });
  assert.equal(report.ok, true, report.errors.map((item) => item.message).join("; "));
  // The contracts accept a dual range (>=0.83 <0.84 || >=1.3 <2.0), so the
  // reported version is whatever Pi is installed — assert it satisfies the
  // manifest piRange rather than a hardcoded single version.
  assert.equal(
    satisfiesVersion(report.piVersion, report.manifest.piRange),
    true,
    `unexpected Pi version: ${report.piVersion} (expected ${report.manifest.piRange})`
  );

  const loaded = await discoverAndLoadExtensions(
    extensionPaths(projectRoot, report.manifest),
    projectRoot,
    path.join(os.tmpdir(), "equaxis-contract-agent-home")
  );
  t.after(() => fs.rmSync(path.join(os.tmpdir(), "equaxis-contract-agent-home"), { recursive: true, force: true }));

  const runtimeReport = inspectLoadedExtensions(loaded, report);
  assert.equal(loaded.errors.length, 0, loaded.errors.map((item) => item.error).join("; "));
  assert.equal(runtimeReport.ok, true, runtimeReport.errors.map((item) => item.message).join("; "));
  assert.ok(runtimeReport.capabilities.includes("tool:memory"));
  assert.ok(runtimeReport.capabilities.includes("command:memory-dream"));
  assert.ok(runtimeReport.capabilities.includes("tool:bash"));
  assert.ok(runtimeReport.capabilities.includes("command:sandbox"));
  assert.ok(runtimeReport.capabilities.includes("provider:openai-inprior"));
});

test("compares extension capability snapshots across upgrades", () => {
  const diff = diffExtensionCapabilities(
    { "example.ts": ["command:old", "tool:stable"] },
    { "example.ts": ["command:new", "tool:stable"], "new.ts": ["tool:added"] }
  );
  assert.deepEqual(diff.added, ["example.ts:command:new", "new.ts:tool:added"]);
  assert.deepEqual(diff.removed, ["example.ts:command:old"]);
  assert.equal(diff.compatible, false);
});

test("collects registered capabilities without exposing implementation details", () => {
  const capabilities = collectExtensionCapabilities({
    path: "/project/.pi/extensions/example.ts",
    tools: new Map([["example_tool", {}]]),
    commands: new Map([["example", {}]]),
    flags: new Map([["example-flag", {}]]),
    handlers: new Map([["session_start", []]])
  }, [{ name: "example-provider", extensionPath: "/project/.pi/extensions/example.ts" }]);

  assert.deepEqual(capabilities, [
    "command:example",
    "event:session_start",
    "flag:example-flag",
    "provider:example-provider",
    "tool:example_tool"
  ]);
  assert.deepEqual(extensionCapabilitySnapshot({ extensions: [{
    path: "/project/.pi/extensions/example.ts",
    tools: new Map([["example_tool", {}]]),
    commands: new Map([["example", {}]]),
    flags: new Map([["example-flag", {}]]),
    handlers: new Map([["session_start", []]])
  }], runtime: {} }, [{
    name: "example-provider",
    extensionPath: "/project/.pi/extensions/example.ts"
  }]), {
    "example.ts": capabilities
  });
});

test("inspectLoadedExtensions matches directory entries (index.ts) and logical capabilities without false positives", () => {
  const emptyMaps = () => ({ tools: new Map(), commands: new Map(), flags: new Map(), handlers: new Map() });
  const loaded = {
    extensions: [
      { ...emptyMaps(), path: "/repo/.pi/extensions/vendor/my-pi-setup/extensions/ask-user/index.ts", tools: new Map([["ask_user", {}]]) },
      { ...emptyMaps(), path: "/repo/.pi/extensions/vendor/my-pi-setup/extensions/workflows/index.ts", tools: new Map([["workflow", {}]]) },
      { ...emptyMaps(), path: "/repo/.pi/extensions/code-graph.ts", tools: new Map([["code_graph_query", {}]]) }
    ],
    errors: [],
    runtime: {}
  };
  const report = inspectLoadedExtensions(loaded, {
    errors: [],
    warnings: [],
    contracts: [
      { id: "ask-user", entry: "vendor/my-pi-setup/extensions/ask-user", contractVersion: 1, failureMode: "degrade", requires: [], provides: ["tool:ask_user"] },
      { id: "workflows", entry: "vendor/my-pi-setup/extensions/workflows", contractVersion: 1, failureMode: "degrade", requires: [], provides: ["tool:workflow"] },
      { id: "code-graph", entry: "code-graph.ts", contractVersion: 1, failureMode: "degrade", requires: [], provides: ["tool:code_graph_query", "code-graph:index"] }
    ]
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.notes, []);
  assert.ok(report.capabilities.includes("code-graph:index"));
});

test("ast-tools, code-graph, doc-wiki, and settings-panel stay lazy and idle until invoked", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lazy-domain-"));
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
    const { getLazyServiceByName } = await import(${JSON.stringify(pathToFileURL(path.join(projectRoot, "src/lazy-lifecycle.mjs")).href)});

    const repoRoot = ${JSON.stringify(projectRoot)};
    const workspace = ${JSON.stringify(workspace)};
    const extPaths = [
      path.join(repoRoot, ".pi/extensions/ast-tools.ts"),
      path.join(repoRoot, ".pi/extensions/code-graph.ts"),
      path.join(repoRoot, ".pi/extensions/doc-wiki.ts"),
      path.join(repoRoot, ".pi/extensions/settings-panel.ts")
    ];

    const loaded = await discoverAndLoadExtensions(extPaths, workspace, path.join(workspace, ".pi", "agent"));
    const mockCtx = {
      cwd: workspace,
      hasUI: false,
      sessionManager: { getSessionId: () => "lazy-sess" },
      ui: { notify: () => {}, setStatus: () => {} }
    };
    for (const ext of loaded.extensions) {
      for (const h of ext.handlers.get("session_start") ?? []) {
        await h({ reason: "startup" }, mockCtx);
      }
    }
    const serviceStates = Object.fromEntries(["ast-tools", "code-graph", "doc-wiki", "settings-panel"].map((n) => [n, getLazyServiceByName(n)?.snapshot()]));
    console.log(JSON.stringify({ errors: loaded.errors, loadedUrls, serviceStates }));
  `;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: projectRoot,
    env: { ...process.env, EQUAXIS_HOME: path.join(workspace, ".equaxis-home") },
    encoding: "utf8",
    timeout: 45_000
  });
  assert.equal(res.status, 0, `subprocess failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim().split("\n").pop());
  assert.deepEqual(parsed.errors, []);
  for (const mod of ["node_modules/typescript/", "src/ast-tools.mjs", "src/code-index.mjs", "src/doc-index.mjs", "src/config-sections.mjs"]) {
    assert.equal(parsed.loadedUrls.some((u) => u.includes(mod)), false, `${mod} must stay unloaded during registration and session_start`);
  }
  for (const svc of ["ast-tools", "code-graph", "doc-wiki", "settings-panel"]) {
    assert.equal(parsed.serviceStates[svc].status, "idle", `${svc} must stay idle until first execution`);
  }
});

test("tool-catalog indexes live extension tools and intent-gate avoids systemPrompt mutation", async (t) => {
  const [{ default: toolCatalogExt }, { default: intentGateExt }, { resetTelemetryHubs }] = await Promise.all([
    import("../.pi/extensions/tool-catalog.ts"),
    import("../.pi/extensions/intent-gate.ts"),
    import("../src/extension-runtime-services.mjs")
  ]);
  t.after(async () => { await resetTelemetryHubs(); });

  // 1) tool-catalog indexes live extension tools via getAllTools()
  const catalogTools = new Map();
  toolCatalogExt({
    registerTool(def) { catalogTools.set(def.name, def); },
    on() {},
    getAllTools() {
      return [
        { name: "ast_inspect", description: "Inspect TypeScript AST symbol" },
        { name: "companion_submit_task", description: "Submit persistent teammate task" },
        { name: "swarm_wait", description: "Park until swarm board message arrives" },
        { name: "read_board", description: "Read swarm message board entries" },
        { name: "post_message", description: "Post a message onto shared swarm board" }
      ];
    }
  });
  const searchRes = await catalogTools.get("tool_search").execute("tc-ext", { query: "companion teammate", limit: 5 });
  assert.ok(searchRes.details.candidates.some((c) => c.name === "companion_submit_task"));
  const swarmSearchRes = await catalogTools.get("tool_search").execute("tc-swarm", {
    query: "swarm_wait read_board",
    namespace: "swarm",
    limit: 10
  });
  assert.ok(swarmSearchRes.details.candidates.some((c) => c.name === "swarm_wait" && c.namespace === "swarm"));
  assert.ok(swarmSearchRes.details.candidates.some((c) => c.name === "read_board" && c.namespace === "swarm"));

  // 2) intent-gate injects dynamic message without rewriting systemPrompt
  const gateHandlers = new Map();
  intentGateExt({
    on(ev, fn) {
      if (!gateHandlers.has(ev)) gateHandlers.set(ev, []);
      gateHandlers.get(ev).push(fn);
    }
  });
  const gateRes = await gateHandlers.get("before_agent_start")[0](
    { systemPrompt: "STATIC_PREFIX", messageType: "user", prompt: "Please do a quick fix" },
    { cwd: projectRoot, sessionManager: { getSessionId: () => "gate-s1" } }
  );
  assert.equal(gateRes.systemPrompt, undefined, "intent-gate must preserve stable systemPrompt prefix");
  assert.equal(gateRes.message?.customType, "equaxis-intent-gate");
  assert.match(gateRes.message?.content, /QUICK/);
});

test("legacy vendor/my-pi-setup tree is removed, first-party ask-user exists, and contracts.json entries all resolve on disk", () => {
  assert.equal(
    fs.existsSync(path.join(projectRoot, ".pi", "extensions", "vendor", "my-pi-setup")),
    false,
    "legacy vendored my-pi-setup directory must be completely removed"
  );
  assert.equal(
    fs.existsSync(path.join(projectRoot, ".pi", "extensions", "ask-user", "index.ts")),
    true,
    "first-party .pi/extensions/ask-user/index.ts must exist"
  );
  assert.equal(
    fs.existsSync(path.join(projectRoot, ".pi", "extensions", "ask-user", "prompt.ts")),
    true,
    "first-party .pi/extensions/ask-user/prompt.ts must exist"
  );

  const report = checkExtensionContracts({ projectRoot });
  assert.equal(report.ok, true, report.errors.map((e) => e.message).join("; "));
  const resolved = extensionPaths(projectRoot, report.manifest);
  assert.equal(resolved.length, report.manifest.extensions.length);
  for (const entryPath of resolved) {
    assert.equal(fs.existsSync(entryPath), true, `contract entry must exist on disk: ${entryPath}`);
  }
  const byId = new Map(report.manifest.extensions.map((ext) => [ext.id, ext]));
  assert.equal(byId.get("ask-user")?.entry, "ask-user");
  assert.equal(byId.get("memory")?.promptImpact?.tools, 2);
  assert.equal(byId.get("context-hygiene")?.promptImpact?.tools, 1);
});

test("extensionPaths supports full with stale enabled, honors disabled, and force-loads required & fatal extensions", () => {
  const manifest = {
    extensions: [
      { id: "provider", entry: "provider.ts", failureMode: "fatal" },
      { id: "harness-panel", entry: "harness-panel.ts", failureMode: "degrade" },
      { id: "memory", entry: "memory.ts", failureMode: "degrade" },
      { id: "web", entry: "web.ts", failureMode: "degrade" },
      { id: "swarm", entry: "swarm.ts", failureMode: "degrade" }
    ]
  };

  // full 模式即使配置了非空 enabled，仍加载除 disabled 外的全部扩展
  const fullSelection = profileExtensionSelection("full", {
    enabled: ["memory"],
    disabled: ["web", "provider"]
  });
  const fullLoaded = extensionPaths("/project", manifest, fullSelection).map((item) => path.basename(item));
  assert.deepEqual(fullLoaded, ["provider.ts", "harness-panel.ts", "memory.ts", "swarm.ts"]);

  // minimal 模式且误在 disabled 中禁用 swarm，传入 required: ["swarm"] 时仍强制加载 swarm
  const minimalSelection = profileExtensionSelection("minimal", { disabled: ["swarm"] });
  const minimalWorkerLoaded = extensionPaths("/project", manifest, {
    ...minimalSelection,
    required: ["swarm"]
  }).map((item) => path.basename(item));
  assert.deepEqual(minimalWorkerLoaded, ["provider.ts", "harness-panel.ts", "swarm.ts"]);
});

test("Swarm worker env injects EQUAXIS_REQUIRED_EXTENSIONS=swarm and equaxis CLI loads swarm even in minimal+disabled", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-swarm-req-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const sessions = {
    ensureCalls: [],
    async ensureManagedSession(opts) {
      this.ensureCalls.push(opts);
      return { sessionId: opts.sessionId, status: "running", isRunning: false };
    },
    async promptManagedSession() {
      return { ok: true, disposition: "started" };
    },
    async stopManagedSession() {},
    listManagedSessions() {
      return [];
    }
  };
  const mgr = createSwarmManager({ projectRoot: sandbox, sessions });
  await mgr.add({ name: "worker-a", brief: "verify required swarm extension" });
  assert.equal(sessions.ensureCalls[0].env.EQUAXIS_SWARM_AGENT, "worker-a");
  assert.equal(sessions.ensureCalls[0].env.EQUAXIS_REQUIRED_EXTENSIONS, "swarm");

  const eqHome = path.join(sandbox, ".equaxis-home");
  fs.mkdirSync(eqHome, { recursive: true });
  fs.writeFileSync(
    path.join(eqHome, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "minimal" },
      extensions: { enabled: [], disabled: ["swarm"] }
    }),
    "utf8"
  );
  const mockPi = path.join(sandbox, "mock-pi-argv.mjs");
  const argvOut = path.join(sandbox, "argv.json");
  fs.writeFileSync(
    mockPi,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify(process.argv.slice(2)), "utf8");\n`,
    "utf8"
  );

  const runCliWithEnv = (extraEnv) => {
    const res = spawnSync(process.execPath, [path.join(projectRoot, "scripts", "equaxis.mjs"), "--mode", "json"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: sandbox,
        USERPROFILE: sandbox,
        EQUAXIS_HOME: eqHome,
        PI_CODING_AGENT_DIR: path.join(sandbox, "agent"),
        EQUAXIS_PI_ENTRY: mockPi,
        ELECTRON_RUN_AS_NODE: "1",
        ...extraEnv
      },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(fs.readFileSync(argvOut, "utf8"));
  };

  const minimalWorkerArgv = runCliWithEnv({
    EQUAXIS_SWARM_AGENT: "worker-a",
    EQUAXIS_REQUIRED_EXTENSIONS: "swarm"
  });
  assert.equal(
    minimalWorkerArgv.some((arg) => arg.endsWith(`${path.sep}swarm.ts`) || arg.endsWith("/swarm.ts")),
    true,
    `minimal + disabled=["swarm"] 下 Swarm Worker 必须强制加载 swarm.ts: ${JSON.stringify(minimalWorkerArgv)}`
  );

  const rawWorkerArgv = runCliWithEnv({
    EQUAXIS_PROFILE: "raw",
    EQUAXIS_SWARM_AGENT: "worker-a",
    EQUAXIS_REQUIRED_EXTENSIONS: "swarm"
  });
  assert.equal(rawWorkerArgv.includes("--extension"), false, "raw profile 仍保持 0 Equaxis 扩展");

  // customize-center 在 full 模式下即使配置了历史 enabled，也展示除 disabled 外的全部扩展，且开启扩展不再写入 enabled
  const customWs = path.join(sandbox, "custom-ws");
  const customGlobal = path.join(sandbox, "custom-global.json");
  fs.mkdirSync(path.join(customWs, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    customGlobal,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { enabled: ["memory"], disabled: ["ast-tools"] }
    }),
    "utf8"
  );
  const pluginSnap = loadPluginsState({ cwd: customWs, globalConfigPath: customGlobal });
  assert.equal(pluginSnap.plugins.find((p) => p.id === "swarm")?.enabled, true);
  assert.equal(pluginSnap.plugins.find((p) => p.id === "ast-tools")?.enabled, false);
  togglePluginState({ cwd: customWs, globalConfigPath: customGlobal, pluginId: "ast-tools", enabled: true, scope: "global" });
  const savedGlobal = JSON.parse(fs.readFileSync(customGlobal, "utf8"));
  assert.equal(savedGlobal.extensions.disabled.includes("ast-tools"), false);
  assert.equal(savedGlobal.extensions.enabled.includes("ast-tools"), false);
});

test("provider.ts expands ~ in agent dir env vars and avoids bare !node under packaged Electron", async (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-provider-tilde-"));
  const agentDir = path.join(fakeHome, "custom-agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({ providers: { "local-ollama": { baseUrl: "http://127.0.0.1:11434/v1" } } }),
    "utf8"
  );
  const prevEnv = {
    HOME: process.env.HOME,
    EQUAXIS_HOME: process.env.EQUAXIS_HOME,
    EQUAXIS_E2E_HOME: process.env.EQUAXIS_E2E_HOME,
    EQUAXIS_AGENT_DIR: process.env.EQUAXIS_AGENT_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY
  };
  const origElectronDesc = Object.getOwnPropertyDescriptor(process.versions, "electron");
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (origElectronDesc) Object.defineProperty(process.versions, "electron", origElectronDesc);
    else delete process.versions.electron;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  process.env.HOME = fakeHome;
  delete process.env.EQUAXIS_HOME;
  delete process.env.EQUAXIS_E2E_HOME;
  process.env.EQUAXIS_AGENT_DIR = "~/custom-agent";
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.OPENAI_API_KEY;
  Object.defineProperty(process.versions, "electron", { value: "35.0.0", configurable: true });

  const { default: providerExt } = await import(`../.pi/extensions/provider.ts?v=${Date.now()}`);
  const registered = new Map();
  providerExt({ registerProvider: (id, cfg) => registered.set(id, cfg) });

  assert.equal(registered.get("local-ollama")?.apiKey, "local", "tilde EQUAXIS_AGENT_DIR must expand against home dir");
  const inpriorKey = registered.get("openai-inprior")?.apiKey ?? "";
  assert.equal(inpriorKey.startsWith("!node "), false, `packaged Electron must not emit bare !node command: ${inpriorKey}`);
  if (process.platform !== "win32") {
    assert.match(inpriorKey, /^!ELECTRON_RUN_AS_NODE=1 /);
  }
});

test("AT-CLI-05 回归：缺失或抛错的 degrade 扩展优雅降级启动，fatal 扩展仍 fail-closed 阻断", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-degrade-cli05-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const isoHome = path.join(sandbox, "home");
  fs.mkdirSync(path.join(isoHome, ".equaxis", "agent"), { recursive: true });
  const env = {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    EQUAXIS_HOME: isoHome,
    EQUAXIS_E2E_HOME: isoHome,
    EQUAXIS_AGENT_DIR: path.join(isoHome, ".equaxis", "agent"),
    PI_CODING_AGENT_DIR: path.join(isoHome, ".equaxis", "agent"),
    NO_COLOR: "1",
    OPENAI_API_KEY: "sk-test-degrade-placeholder"
  };

  function makeRepoFixture(name, { removeDegrade = false, throwDegrade = false, throwFatal = false, removeFatal = false } = {}) {
    const repo = path.join(sandbox, name);
    const extDir = path.join(repo, ".pi", "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".pi", "equaxis.json"),
      JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { manifest: ".pi/extensions/contracts.json" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(extDir, "contracts.json"),
      JSON.stringify({
        schemaVersion: 1,
        manifestVersion: 1,
        piRange: ">=1.3.0 <2.0.0",
        extensions: [
          { id: "provider", entry: "provider.ts", contractVersion: 1, piRange: ">=1.3.0 <2.0.0", failureMode: "fatal", requires: [], provides: [] },
          { id: "reliability", entry: "reliability-harness.ts", contractVersion: 1, piRange: ">=1.3.0 <2.0.0", failureMode: "fatal", requires: [], provides: [] },
          { id: "optional-ext", entry: "optional-ext.ts", contractVersion: 1, piRange: ">=1.3.0 <2.0.0", failureMode: "degrade", requires: [], provides: [] }
        ]
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(extDir, "provider.ts"), "export default function () {}\n", "utf8");
    if (!removeFatal) {
      fs.writeFileSync(
        path.join(extDir, "reliability-harness.ts"),
        throwFatal ? 'export default function () { throw new Error("QA_INJECTED_FATAL_THROW"); }\n' : "export default function () {}\n",
        "utf8"
      );
    }
    if (!removeDegrade) {
      fs.writeFileSync(
        path.join(extDir, "optional-ext.ts"),
        throwDegrade ? 'export default function () { throw new Error("QA_INJECTED_DEGRADE_FAULT"); }\n' : "export default function () {}\n",
        "utf8"
      );
    }
    trustWorkspace(repo, { homeDir: isoHome });
    return repo;
  }

  // 1) extensionPaths 在真实扩展目录存在时跳过缺失的 degrade 扩展，但绝不跳过 fatal 扩展
  const missingDegradeRepo = makeRepoFixture("missing-degrade", { removeDegrade: true });
  const missingReport = checkExtensionContracts({ projectRoot: missingDegradeRepo, packageRoot: projectRoot });
  assert.equal(missingReport.ok, true);
  assert.ok(missingReport.warnings.some((w) => w.message.includes("optional-ext.ts")));
  const resolvedMissing = extensionPaths(missingDegradeRepo, missingReport.manifest);
  assert.deepEqual(resolvedMissing.map((p) => path.basename(p)), ["provider.ts", "reliability-harness.ts"]);

  // 2) 真实 Pi 1.8.0 CLI RPC 启动：缺失 degrade 扩展 -> 退出 0 且正常响应 get_state，stderr 输出降级告警
  const cliPath = path.join(projectRoot, "scripts", "equaxis.mjs");
  const runRpcGetState = (cwd) =>
    spawnSync(process.execPath, [cliPath, "--no-banner", "--mode", "rpc", "--no-session", "--offline"], {
      cwd,
      env,
      input: `${JSON.stringify({ id: "state-1", type: "get_state" })}\n`,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true
    });

  const missingRun = runRpcGetState(missingDegradeRepo);
  assert.equal(missingRun.status, 0, `missing degrade must degrade cleanly, stderr=${missingRun.stderr}`);
  assert.match(missingRun.stdout, /"id":"state-1"/);
  assert.match(missingRun.stderr, /degraded optional extension "optional-ext"/i);

  // 3) 真实 Pi 1.8.0 CLI RPC 启动：抛错 degrade 扩展 -> 退出 0 且正常响应 get_state，stderr 输出降级告警
  const throwDegradeRepo = makeRepoFixture("throw-degrade", { throwDegrade: true });
  const throwDegradeRun = runRpcGetState(throwDegradeRepo);
  assert.equal(throwDegradeRun.status, 0, `throwing degrade must degrade cleanly, stderr=${throwDegradeRun.stderr}`);
  assert.match(throwDegradeRun.stdout, /"id":"state-1"/);
  assert.match(throwDegradeRun.stderr, /QA_INJECTED_DEGRADE_FAULT/);

  // 4) 真实 Pi 1.8.0 CLI 启动：缺失或抛错 fatal 扩展 -> 必须 fail-closed 退出 1
  const missingFatalRepo = makeRepoFixture("missing-fatal", { removeFatal: true });
  const missingFatalRun = runRpcGetState(missingFatalRepo);
  assert.equal(missingFatalRun.status, 1, "missing fatal extension must exit 1");

  const throwFatalRepo = makeRepoFixture("throw-fatal", { throwFatal: true });
  const throwFatalRun = runRpcGetState(throwFatalRepo);
  assert.equal(throwFatalRun.status, 1, "throwing fatal extension must exit 1");
  assert.match(throwFatalRun.stderr, /QA_INJECTED_FATAL_THROW/);
});
