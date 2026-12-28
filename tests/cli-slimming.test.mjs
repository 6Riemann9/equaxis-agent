import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadEquaxisConfigLayers } from "../src/equaxis-config.mjs";
import { checkExtensionContracts, extensionPaths } from "../src/extension-compat.mjs";
import { runDoctor, runDoctorAsync } from "../src/runtime-doctor.mjs";
import { KNOWN_SUBCOMMANDS } from "../src/cli-subcommands.mjs";
import { profileExtensionSelection } from "../src/runtime-profiles.mjs";
import { runStartupPreflight } from "../src/startup-preflight.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("CLI entry lazy-loads non-hotpath modules and supports fast --version / --help paths", (t) => {
  const cliSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-entry-"));
  t.after(() => fs.rmSync(cliSandbox, { recursive: true, force: true }));
  const entryPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const entrySrc = fs.readFileSync(entryPath, "utf8");
  const lines = entrySrc.split(/\r?\n/);
  assert.ok(lines.length <= 800, `scripts/equaxis.mjs 超过 800 行上限 (${lines.length})`);

  const topStaticImports = lines.filter((line) => line.startsWith("import "));
  assert.ok(topStaticImports.length <= 10, `顶层静态 import 应 <= 10，实际 ${topStaticImports.length}`);

  const topBlock = entrySrc.slice(0, entrySrc.indexOf("const packageRoot"));
  for (const forbiddenTopImport of [
    "#observability",
    "runtime-doctor.mjs",
    "setup.mjs",
    "protocol-regression.mjs",
    "version-store.mjs",
    "config-migration.mjs",
    "resource-provider-registry.mjs",
    "session-teleport.mjs",
    "cli-formatters.mjs",
    "equaxis-tui-plugins.mjs",
    "equaxis-tui-view.mjs",
    "startup-preflight.mjs",
    "model-slots.mjs",
    "cli-help.mjs",
    "cli-banner.mjs"
  ]) {
    assert.equal(topBlock.includes(forbiddenTopImport), false, `顶层不应静态导入 ${forbiddenTopImport}`);
  }

  const verRaw = execFileSync(process.execPath, [entryPath, "--version", "--json"], {
    cwd: repoRoot,
    env: { ...process.env, EQUAXIS_HOME: path.join(cliSandbox, ".equaxis-home") },
    encoding: "utf8",
    windowsHide: true
  });
  const verJson = JSON.parse(verRaw);
  assert.equal(verJson.name, "equaxis");
  assert.ok(verJson.version);

  const helpText = execFileSync(process.execPath, [entryPath, "--help"], {
    cwd: repoRoot,
    env: { ...process.env, EQUAXIS_HOME: path.join(cliSandbox, ".equaxis-home"), NO_COLOR: "1" },
    encoding: "utf8",
    windowsHide: true
  });
  assert.match(helpText, /Core & Health/);
  assert.match(helpText, /equaxis \[prompt\]/);
});

test("startup-preflight matches doctor prefix checks and loadEquaxisConfigLayers cache invalidates cleanly", (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cfg-cache-"));
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(sandbox, ".equaxis-home");
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  const preflight = runStartupPreflight({ projectRoot: repoRoot, cwd: repoRoot });
  const doctor = runDoctor({ projectRoot: repoRoot, cwd: repoRoot });
  assert.equal(preflight.checks.length, 7);
  assert.deepEqual(
    preflight.checks.map((c) => c.id),
    doctor.checks.slice(0, 7).map((c) => c.id)
  );
  assert.equal(preflight.ok, true);

  const globalCfgPath = path.join(sandbox, "global-config.json");
  const projectCfgDir = path.join(sandbox, "proj", ".pi");
  const projectCfgPath = path.join(projectCfgDir, "equaxis.json");
  fs.mkdirSync(projectCfgDir, { recursive: true });
  fs.writeFileSync(projectCfgPath, JSON.stringify({ schemaVersion: 1, memory: { recallLimit: 5 } }), "utf8");

  const first = loadEquaxisConfigLayers(path.join(sandbox, "proj"), { globalConfigPath: globalCfgPath });
  assert.equal(first.effective.memory.recallLimit, 5);
  // 修改返回对象的内部字段不得污染缓存副本
  first.effective.memory.recallLimit = 999;

  const second = loadEquaxisConfigLayers(path.join(sandbox, "proj"), { globalConfigPath: globalCfgPath });
  assert.equal(second.effective.memory.recallLimit, 5);

  // 更新文件长度与时间戳，缓存必须自动失效
  fs.writeFileSync(
    projectCfgPath,
    JSON.stringify({ schemaVersion: 1, memory: { recallLimit: 11 }, ui: { theme: "obsidian" } }),
    "utf8"
  );
  const third = loadEquaxisConfigLayers(path.join(sandbox, "proj"), { globalConfigPath: globalCfgPath });
  assert.equal(third.effective.memory.recallLimit, 11);
  assert.equal(third.effective.ui.theme, "obsidian");
});

test("full profile loads all extensions with lazy defaultActive: false tools and slim initial schema", async (t) => {
  const {
    SessionManager,
    SettingsManager,
    createAgentSessionFromServices,
    createAgentSessionServices
  } = await import("@earendil-works/pi-coding-agent");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");

  const agentSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-slim-agent-"));
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(agentSandbox, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(agentSandbox, { recursive: true, force: true });
  });

  const cfg = loadEquaxisConfigLayers(repoRoot, {
    globalConfigPath: path.join(agentSandbox, "global-config.json")
  }).effective;
  assert.equal(cfg.runtime.profile, "full", "默认 profile 必须为 full");
  const contracts = checkExtensionContracts({
    projectRoot: repoRoot,
    manifestPath: path.resolve(repoRoot, cfg.extensions.manifest)
  });
  const sel = profileExtensionSelection("full", cfg.extensions);
  const extPaths = extensionPaths(repoRoot, contracts.manifest, sel);
  assert.equal(extPaths.length, contracts.manifest.extensions.length, "full profile 应加载 manifest 全部启用扩展");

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

    const allTools = session.getAllTools();
    const allToolNames = new Set(allTools.map((tool) => tool.name));
    const activeBefore = new Set(session.getActiveToolNames());

    // 验证极简首屏核心活跃工具（仅基础原语 + multi_edit + tool_search + ask_user），把其余工具收进按需池
    for (const activeTool of ["bash", "tool_search", "multi_edit", "ask_user"]) {
      assert.equal(activeBefore.has(activeTool), true, `极简核心工具 ${activeTool} 应默认保持活跃`);
    }

    // 验证全量模式下低频、按需与专科工具均已注册，默认未预注入模型上下文
    const deferredTools = [
      "todo_write",
      "task_update",
      "task_list",
      "memory",
      "web_search",
      "web_crawl",
      "settings_panel",
      "browser_action",
      "swarm",
      "post_message",
      "read_board",
      "swarm_wait",
      "subagent_spawn",
      "companion_submit_task",
      "skill_search",
      "skill_list",
      "skill_learn",
      "skill_install",
      "lsp_query",
      "wiki_search",
      "ast_inspect",
      "code_graph_query"
    ];
    for (const deferred of deferredTools) {
      assert.equal(allToolNames.has(deferred), true, `${deferred} 应存在于已注册工具池中`);
      assert.equal(activeBefore.has(deferred), false, `${deferred} 默认不应预注入模型上下文`);
    }

    for (const fcTool of ["search", "crawl", "scrape"]) {
      assert.equal(allToolNames.has(fcTool), false, `已移除 vendored firecrawl-search 后不得注册 ${fcTool}`);
    }

    // 量化校验：极简化后 full 模式初始活跃工具 Schema 字符数应严格控制在 7,000 chars 以内
    let activeSchemaChars = 0;
    for (const tool of allTools) {
      if (activeBefore.has(tool.name)) {
        activeSchemaChars += JSON.stringify({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters
        }).length;
      }
    }
    assert.ok(activeSchemaChars < 7_000, `活跃工具 Schema (${activeSchemaChars} chars) 应小于 7,000 chars`);

    // 实际调用 tool_search 验证延迟工具的按需自动激活闭环
    const loadedExts = services.resourceLoader.getExtensions().extensions;
    const catalogExt = loadedExts.find((ext) => path.basename(ext.path) === "tool-catalog.ts");
    const toolSearch = catalogExt?.tools.get("tool_search")?.definition;
    assert.ok(toolSearch, "已加载扩展中应包含 tool_search 工具定义");

    const webRes = await toolSearch.execute("slim-search-web", { query: "web_search", limit: 5 });
    assert.ok(webRes.details.activated.includes("web_search"));
    assert.equal(session.getActiveToolNames().includes("web_search"), true);

    const todoRes = await toolSearch.execute("slim-search-todo", { query: "todo_write", limit: 5 });
    assert.ok(todoRes.details.activated.includes("todo_write"));
    assert.equal(session.getActiveToolNames().includes("todo_write"), true);

    const memRes = await toolSearch.execute("slim-search-mem", { query: "memory", limit: 5 });
    assert.ok(memRes.details.activated.includes("memory"));
    assert.equal(session.getActiveToolNames().includes("memory"), true);

    const browserRes = await toolSearch.execute("slim-search-browser", { query: "browser_action", limit: 5 });
    assert.ok(browserRes.details.activated.includes("browser_action"));
    assert.equal(session.getActiveToolNames().includes("browser_action"), true);

    const swarmRes = await toolSearch.execute("slim-search-1", { query: "swarm board", limit: 5 });
    assert.ok(swarmRes.details.activated.includes("swarm"));
    assert.equal(session.getActiveToolNames().includes("swarm"), true);

    const lspRes = await toolSearch.execute("slim-search-2", { query: "lsp_query", limit: 5 });
    assert.ok(lspRes.details.activated.includes("lsp_query"));
    assert.equal(session.getActiveToolNames().includes("lsp_query"), true);
  } finally {
    await session.dispose();
    await services.modelRuntime.dispose?.();
  }
});

test("CLI --mode json 真实子进程透传 stdout 并在 stopReason=error / top-level error / aborted 返回非零退出码", (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-json-exit-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const entryPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const stubPi = path.join(sandbox, "stub-pi.mjs");
  const baseEnv = {
    ...process.env,
    EQUAXIS_HOME: path.join(sandbox, ".equaxis-home"),
    EQUAXIS_AGENT_DIR: path.join(sandbox, ".equaxis-home", "agent"),
    EQUAXIS_HUB_PORT: "0",
    EQUAXIS_PI_ENTRY: stubPi,
    ELECTRON_RUN_AS_NODE: "1",
    NO_COLOR: "1"
  };
  delete baseEnv.PI_CODING_AGENT_DIR;

  const runStub = (mode, expectedExit) => {
    const res = spawnSync(
      process.execPath,
      [entryPath, "--no-banner", "--mode", "json", "--profile", "raw", "--print", "hi"],
      {
        cwd: sandbox,
        env: { ...baseEnv, STUB_CASE: mode },
        encoding: "utf8",
        windowsHide: true
      }
    );
    assert.equal(res.status, expectedExit, `case=${mode} expected exit ${expectedExit}, got ${res.status}, stderr=${res.stderr}`);
    return res;
  };

  fs.writeFileSync(
    stubPi,
    `
const mode = process.env.STUB_CASE;
if (mode === "error_stop") {
  process.stdout.write(JSON.stringify({ type: "session", id: "s1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "401 fail", content: [] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", content: [] }] }) + "\\n");
  process.exit(0);
}
if (mode === "retry_recover") {
  process.stdout.write(JSON.stringify({ type: "error", message: "transient 429" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "retrying", content: [] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }) + "\\n");
  process.exit(0);
}
if (mode === "top_level_error") {
  process.stdout.write(JSON.stringify({ type: "error", message: "boom" }) + "\\n");
  process.exit(0);
}
if (mode === "aborted") {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }) + "\\n");
  process.exit(0);
}
if (mode === "split_utf8_no_nl") {
  const line = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "中文多字节拆分测试完成" }] } });
  const buf = Buffer.from(line, "utf8");
  const splitIdx = buf.indexOf(Buffer.from("中")) + 1;
  process.stdout.write(buf.subarray(0, splitIdx));
  setTimeout(() => {
    process.stdout.write(buf.subarray(splitIdx));
    process.exit(0);
  }, 20);
}
if (mode === "non_pi_stub") {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
  process.exit(0);
}
`,
    "utf8"
  );

  const errRes = runStub("error_stop", 1);
  assert.match(errRes.stdout, /"stopReason":"error"/);

  runStub("retry_recover", 0);
  runStub("top_level_error", 1);
  runStub("aborted", 130);

  const utf8Res = runStub("split_utf8_no_nl", 0);
  assert.match(utf8Res.stdout, /中文多字节拆分测试完成/);

  const nonPiRes = runStub("non_pi_stub", 0);
  assert.match(nonPiRes.stdout, /"argv":\[/);
});

test("runDoctorAsync 与同步 runDoctor 探针契约完全一致，且 CLI 入口子命令集合与 KNOWN_SUBCOMMANDS 零漂移", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-doctor-async-"));
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(sandbox, ".equaxis-home");
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  const cfg = loadEquaxisConfigLayers(repoRoot, {
    globalConfigPath: path.join(sandbox, "global.json")
  }).effective;

  const syncDoc = runDoctor({ projectRoot: repoRoot, cwd: repoRoot, unifiedConfig: cfg });
  const asyncDoc = await runDoctorAsync({ projectRoot: repoRoot, cwd: repoRoot, unifiedConfig: cfg });

  assert.equal(asyncDoc.ok, syncDoc.ok);
  assert.deepEqual(
    asyncDoc.checks.map((c) => ({ id: c.id, ok: c.ok, warning: Boolean(c.warning), detail: c.detail })),
    syncDoc.checks.map((c) => ({ id: c.id, ok: c.ok, warning: Boolean(c.warning), detail: c.detail }))
  );

  // 校验 scripts/equaxis.mjs 内联的 KNOWN_SUBCOMMAND_SET 与 cli-subcommands.mjs 的 KNOWN_SUBCOMMANDS 完全一致
  const entrySrc = fs.readFileSync(path.join(repoRoot, "scripts", "equaxis.mjs"), "utf8");
  const match = entrySrc.match(/const KNOWN_SUBCOMMAND_SET = new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, "scripts/equaxis.mjs 应声明 KNOWN_SUBCOMMAND_SET");
  const inlineList = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(inlineList, [...KNOWN_SUBCOMMANDS]);

  // 验证 CLI --version 文本与 JSON 路径均与原契约完全一致
  const env = { ...process.env, EQUAXIS_HOME: path.join(sandbox, ".equaxis-home"), NO_COLOR: "1" };
  const plainVer = execFileSync(process.execPath, [path.join(repoRoot, "scripts", "equaxis.mjs"), "--no-banner", "--version"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    windowsHide: true
  });
  assert.match(plainVer, /equaxis v\d+\.\d+\.\d+/);
  assert.match(plainVer, /node v\d+\.\d+\.\d+/);

  const doctorJson = JSON.parse(
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "equaxis.mjs"), "--no-banner", "--doctor", "--json"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      windowsHide: true
    })
  );
  assert.equal(doctorJson.ok, true);
  assert.ok(Array.isArray(doctorJson.checks) && doctorJson.checks.length >= 10);
});
