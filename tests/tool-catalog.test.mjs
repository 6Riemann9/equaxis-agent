import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createToolCatalog, defaultToolCatalog } from "../src/tool-catalog.mjs";

test("browser diagnostics can be found by UI intent in both languages", () => {
  for (const query of ["折叠区展开后界面排版", "css layout screenshot", "aria-expanded", "前端预览"]) {
    const [top] = defaultToolCatalog.search(query, { limit: 1 });
    assert.equal(top?.name, "browser_action", query);
    assert.equal(top.namespace, "browser");
  }
});

test("retrieves a small ranked candidate set instead of exposing the whole catalog", () => {
  const results = defaultToolCatalog.search("memory notes wiki", { limit: 2 });
  assert.ok(results.length >= 1);
  assert.equal(results[0].name, "memory");
  assert.ok(results[0].score > results[1].score);
});

test("namespace filtering removes unrelated candidates", () => {
  const results = defaultToolCatalog.search("search", { namespace: "memory", limit: 10 });
  assert.ok(results.length > 0);
  assert.ok(results.every((result) => result.namespace === "memory"));
});

test("empty query returns deterministic top candidates", () => {
  const catalog = createToolCatalog([
    { name: "z_tool", namespace: "z", summary: "z", keywords: [] },
    { name: "a_tool", namespace: "a", summary: "a", keywords: [] }
  ]);
  assert.deepEqual(catalog.search("", { limit: 2 }).map((item) => item.name), ["a_tool", "z_tool"]);
});

test("swarm namespace includes board collaboration tools (swarm_wait, read_board, post_message)", () => {
  const results = defaultToolCatalog.search("swarm_wait read_board post_message", {
    namespace: "swarm",
    limit: 10
  });
  const names = new Set(results.map((item) => item.name));
  assert.equal(names.has("swarm_wait"), true);
  assert.equal(names.has("read_board"), true);
  assert.equal(names.has("post_message"), true);
});

test("finds protocol advisor and memory product tools", () => {
  assert.equal(defaultToolCatalog.search("debug breakpoint stack", { limit: 1 })[0].name, "dap_probe");
  assert.equal(defaultToolCatalog.search("advisor risk recommendation", { limit: 1 })[0].name, "advisor_consult");
  assert.equal(defaultToolCatalog.search("notes wiki memory", { limit: 1 })[0].name, "memory");
});

test("contextPreview splits common full descriptions from a name-only tail", () => {
  const preview = defaultToolCatalog.contextPreview();
  assert.ok(preview.common.length > 0, "common tools have full descriptions");
  assert.ok(preview.common.some((tool) => tool.name === "read" && tool.summary.length > 0));
  assert.ok(preview.tail.includes("dap_probe"), "long-tail tools are name-only");
  assert.equal(preview.total, defaultToolCatalog.size);
  // common and tail are disjoint and cover everything
  const names = new Set([...preview.common.map((t) => t.name), ...preview.tail]);
  assert.equal(names.size, preview.total);
});

test("custom catalogs respect the common list", () => {
  const catalog = createToolCatalog([
    { name: "read", namespace: "x", summary: "r", keywords: [] },
    { name: "exotic", namespace: "y", summary: "e", keywords: [] }
  ]);
  const preview = catalog.contextPreview();
  assert.deepEqual(preview.common.map((t) => t.name), ["read"]);
  assert.deepEqual(preview.tail, ["exotic"]);
});

test("tool_search 收紧低分长尾误激活并跳过被连接器策略 block 的工具", async (t) => {
  const prevDesktopPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  t.after(() => {
    if (prevDesktopPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopPermMode;
  });
  const extUrl = pathToFileURL(path.resolve(".pi/extensions/tool-catalog.ts")).href;
  const { default: toolCatalogExt } = await import(`${extUrl}?v=tight-activate`);

  let registeredTool = null;
  let activeTools = ["read", "bash", "tool_search", "memory", "task_list"];
  const setActiveCalls = [];
  const allTools = [
    { name: "read", exposure: "core" },
    { name: "bash", exposure: "core", description: "Run shell commands." },
    { name: "tool_search", exposure: "core" },
    { name: "memory", exposure: "core", description: "Memory files" },
    { name: "task_list", exposure: "core", description: "Query session task graph" },
    {
      name: "settings_panel",
      exposure: "deferred",
      description: "只读检视 Equaxis 设置与 connector network proxy allowlist 配置"
    },
    {
      name: "lsp_probe",
      exposure: "deferred",
      description: "Run an LSP probe with network policy language config"
    },
    {
      name: "workflow",
      exposure: "deferred",
      description: "Run multi-agent workflow"
    },
    {
      name: "skill_search",
      exposure: "deferred",
      description: "Search procedural skills (SKILL.md) matching a task or trigger keywords."
    },
    {
      name: "web_search",
      exposure: "deferred",
      description: "Search the web"
    },
    {
      name: "web_crawl",
      exposure: "deferred",
      description: "Fetch web URLs"
    }
  ];

  const mockPi = {
    getAllTools: () => allTools,
    getActiveTools: () => [...activeTools],
    setActiveTools: (next) => {
      activeTools = [...next];
      setActiveCalls.push([...next]);
    },
    registerTool: (def) => {
      registeredTool = def;
    },
    on: () => {}
  };

  toolCatalogExt(mockPi);
  assert.ok(registeredTool);

  // 1) 高分命中 settings_panel 时不得连带激活低分噪声 lsp_probe / workflow
  const resSettings = await registeredTool.execute("tc-1", {
    query: "settings panel change setting connector policy network allowlist",
    limit: 5
  });
  assert.deepEqual(resSettings.details.activated, ["settings_panel"]);
  assert.equal(activeTools.includes("lsp_probe"), false);
  assert.equal(activeTools.includes("workflow"), false);

  // 2) activate=false 仅返回候选，不改写活跃工具集合
  const prevCalls = setActiveCalls.length;
  const dryRes = await registeredTool.execute("tc-dry", {
    query: "web search github",
    limit: 5,
    activate: false
  });
  assert.ok(dryRes.details.candidates.some((c) => c.name === "web_search"));
  assert.deepEqual(dryRes.details.activated, []);
  assert.equal(setActiveCalls.length, prevCalls);

  // 3) connector block 时绝不激活 web_search/web_crawl，也绝不顺带激活低分 skill_search
  const prevPolicies = process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;
  process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES = JSON.stringify({ "web-crawler": "block" });
  try {
    const blockedRes = await registeredTool.execute("tc-blocked", {
      query: "web search github trending new projects",
      limit: 5
    });
    assert.deepEqual(blockedRes.details.activated, []);
    assert.equal(setActiveCalls.length, prevCalls);
    assert.ok(Array.isArray(blockedRes.details.blocked));
    assert.ok(blockedRes.details.blocked.some((b) => b.name === "web_search" && b.connector === "web-crawler"));
    assert.ok(blockedRes.details.blocked.some((b) => b.name === "web_crawl" && b.connector === "web-crawler"));
    assert.equal(activeTools.includes("skill_search"), false);
  } finally {
    if (prevPolicies === undefined) delete process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;
    else process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES = prevPolicies;
  }

  // 4) 跨 >=3 个命名空间且 >=8 个 token 的宽泛盘点查询默认不自动激活（保护 KV Cache），显式 activate=true 时激活
  const callsBeforeBroad = setActiveCalls.length;
  const broadQuery = "web search crawl workflow skill lsp settings panel list";
  const broadDefaultRes = await registeredTool.execute("tc-broad-default", {
    query: broadQuery,
    limit: 5
  });
  assert.ok(broadDefaultRes.details.candidates.length >= 3);
  assert.deepEqual(broadDefaultRes.details.activated, []);
  assert.equal(setActiveCalls.length, callsBeforeBroad);

  const broadExplicitRes = await registeredTool.execute("tc-broad-explicit", {
    query: broadQuery,
    limit: 5,
    activate: true
  });
  assert.ok(broadExplicitRes.details.activated.length >= 1);
  assert.equal(setActiveCalls.length, callsBeforeBroad + 1);
});

test("firecrawl-search 缺失 FIRECRAWL_API_KEY 时跳过注册；tool_search 尊重 toolRouting.maxCandidates", async (t) => {
  const fcUrl = pathToFileURL(
    path.resolve(".pi/extensions/vendor/my-pi-setup/extensions/firecrawl-search/index.ts")
  ).href;
  const { default: firecrawlTools, hasFirecrawlApiKey } = await import(`${fcUrl}?v=fc-gate`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-fc-gate-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const missingEnvFile = path.join(tmpRoot, "missing.env");

  assert.equal(hasFirecrawlApiKey({ env: {}, envFilePath: missingEnvFile }), false);
  const noKeyTools = [];
  firecrawlTools(
    { registerTool: (def) => noKeyTools.push(def.name) },
    { env: {}, envFilePath: missingEnvFile }
  );
  assert.deepEqual(noKeyTools, []);

  assert.equal(hasFirecrawlApiKey({ env: { FIRECRAWL_API_KEY: "fc-demo-key" }, envFilePath: missingEnvFile }), true);
  const withKeyTools = [];
  firecrawlTools(
    { registerTool: (def) => withKeyTools.push({ name: def.name, defaultActive: def.defaultActive }) },
    { env: { FIRECRAWL_API_KEY: "fc-demo-key" }, envFilePath: missingEnvFile }
  );
  assert.deepEqual(withKeyTools, [
    { name: "search", defaultActive: false },
    { name: "crawl", defaultActive: false },
    { name: "scrape", defaultActive: false }
  ]);

  // tool_search 在省略 limit 时读取工作区 reliability.toolRouting.maxCandidates
  const ws = path.join(tmpRoot, "ws");
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, reliability: { toolRouting: { enabled: true, maxCandidates: 2 } } }),
    "utf8"
  );
  const extUrl = pathToFileURL(path.resolve(".pi/extensions/tool-catalog.ts")).href;
  const { default: toolCatalogExt } = await import(`${extUrl}?v=max-candidates`);
  let toolSearchDef = null;
  const handlers = new Map();
  const extTools = Array.from({ length: 6 }, (_, idx) => ({
    name: `swarm_extra_${idx}`,
    exposure: "deferred",
    description: "swarm board helper tool"
  }));
  const mockPi = {
    getAllTools: () => extTools,
    getActiveTools: () => [],
    setActiveTools: () => {},
    registerTool: (def) => {
      toolSearchDef = def;
    },
    on: (ev, fn) => {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    }
  };
  toolCatalogExt(mockPi);
  for (const h of handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, { cwd: ws });
  }
  const capped = await toolSearchDef.execute("tc-cap", { query: "swarm" }, undefined, undefined, { cwd: ws });
  assert.equal(capped.details.candidates.length, 2);
});
