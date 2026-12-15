import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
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

test("tool-catalog indexes live extension tools, intent-gate avoids systemPrompt mutation, and child-session excludes subagent_schedule & companion_*", async (t) => {
  const [{ default: toolCatalogExt }, { default: intentGateExt }, { CHILD_EXCLUDED_TOOL_NAMES }, { resetTelemetryHubs }] = await Promise.all([
    import("../.pi/extensions/tool-catalog.ts"),
    import("../.pi/extensions/intent-gate.ts"),
    import("../.pi/extensions/vendor/my-pi-setup/extensions/shared/child-session.ts"),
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

  // 3) child-session exclusion list covers subagent_schedule & companion_*
  assert.ok(CHILD_EXCLUDED_TOOL_NAMES.includes("subagent_schedule"));
  assert.ok(CHILD_EXCLUDED_TOOL_NAMES.includes("companion_submit_task"));
  assert.ok(CHILD_EXCLUDED_TOOL_NAMES.includes("companion_create_teammate"));
});

test("removed redundant vendored extensions are absent and contracts.json entries all resolve on disk", () => {
  const vendorExtensionsDir = path.join(projectRoot, ".pi", "extensions", "vendor", "my-pi-setup", "extensions");
  for (const removed of [
    "subagents",
    "background-terminals",
    "file-search",
    "git-info",
    "copy-all",
    "firecrawl-search",
    "model-info",
    "summaries",
    "ui-customization",
    "workflows"
  ]) {
    assert.equal(fs.existsSync(path.join(vendorExtensionsDir, removed)), false, `redundant vendored extension ${removed} must be removed`);
  }
  for (const kept of ["ask-user", "shared"]) {
    assert.equal(fs.existsSync(path.join(vendorExtensionsDir, kept)), true, `active vendored directory ${kept} must remain`);
  }

  const vendorPkg = JSON.parse(fs.readFileSync(path.join(projectRoot, ".pi", "extensions", "vendor", "my-pi-setup", "package.json"), "utf8"));
  assert.equal(String(vendorPkg.scripts?.test ?? "").includes("file-search"), false, "vendor test script must not reference deleted file-search");

  const report = checkExtensionContracts({ projectRoot });
  assert.equal(report.ok, true, report.errors.map((e) => e.message).join("; "));
  const resolved = extensionPaths(projectRoot, report.manifest);
  assert.equal(resolved.length, report.manifest.extensions.length);
  for (const entryPath of resolved) {
    assert.equal(fs.existsSync(entryPath), true, `contract entry must exist on disk: ${entryPath}`);
  }
});
