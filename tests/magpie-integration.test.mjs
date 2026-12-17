import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agent, connect } from "../integrations/magpie/equaxis.agent.js";
import {
  hasCredentials,
  loadUserCatalog,
  readEquaxisMagpieConfig,
  resolveDefaultMainModel,
  resolveEquaxisMagpieConfigPath
} from "../src/model-slots.mjs";

function makeTempDir(prefix = "equaxis-magpie-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

test("equaxis Magpie plugin exports valid metadata and converts connect() models accurately", () => {
  assert.equal(agent.id, "equaxis");
  assert.equal(agent.name, "Equaxis");
  assert.equal(agent.config, "~/.equaxis/magpie.json");
  assert.equal(agent.format, "json");
  assert.equal(agent.model, "defaultModel");
  assert.equal(agent.effort, true);
  assert.deepEqual(agent.library, {
    mcp: "~/.equaxis/mcp-servers.json",
    mcpFormat: "claude",
    skills: "~/.equaxis/skills"
  });
  assert.ok(agent.icon.startsWith("data:image/svg+xml;base64,"));

  const gateway = {
    url: "http://127.0.0.1:3425",
    v1: "http://127.0.0.1:3425/v1",
    key: "magpie-equaxis"
  };
  const models = [
    {
      id: "upstream-a/DeepSeek-V4.1-Flash",
      name: "DeepSeek V4.1 Flash",
      context: 1048576,
      output: 384000,
      images: true,
      efforts: ["low", "high", "max"],
      native_endpoints: ["/v1/chat/completions"],
      pricing: {
        prompt: "0.00000015",
        completion: "0.0000006",
        input_cache_read: "0.000000003"
      }
    },
    {
      id: "upstream-b/claude-opus-5-5",
      name: "Claude Opus 5.5",
      context: 200000,
      output: 64000,
      images: true,
      efforts: ["none", "medium", "high"],
      native_endpoints: ["/v1/messages"]
    },
    {
      id: "codex/gpt-6-luna",
      name: "GPT-6 Luna",
      context: 0,
      output: 0,
      images: false,
      efforts: [],
      native_endpoints: ["/v1/responses"]
    }
  ];

  const out = connect({ gateway, models });
  assert.equal(out.defaultProvider, "magpie");
  assert.equal(out.baseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(out.apiKey, "magpie-equaxis");
  assert.equal(out.api, "openai-completions");
  assert.equal(out.models.length, 3);

  const deepseek = out.models[0];
  assert.equal(deepseek.id, "upstream-a/DeepSeek-V4.1-Flash");
  assert.deepEqual(deepseek.input, ["text", "image"]);
  assert.equal(deepseek.reasoning, true);
  assert.equal(deepseek.contextWindow, 1048576);
  assert.equal(deepseek.maxTokens, 384000);
  assert.equal(deepseek.api, undefined);
  assert.equal(deepseek.baseUrl, undefined);
  assert.deepEqual(deepseek.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max"
  });
  assert.deepEqual(deepseek.cost, {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0
  });

  const claude = out.models[1];
  assert.equal(claude.api, "anthropic-messages");
  assert.equal(claude.baseUrl, "http://127.0.0.1:3425");
  assert.equal(claude.thinkingLevelMap.off, "none");
  assert.equal(claude.thinkingLevelMap.medium, "medium");

  const codex = out.models[2];
  assert.equal(codex.api, "openai-responses");
  assert.equal(codex.baseUrl, undefined);
  assert.deepEqual(codex.input, ["text"]);
  assert.equal(codex.reasoning, false);
  assert.equal(codex.contextWindow, 128000);
  assert.equal(codex.maxTokens, 16384);
  assert.equal(codex.thinkingLevelMap, undefined);
});

test("Equaxis model resolution isolates ~/.equaxis/magpie.json, respects priority, and handles Disconnect & PI_CODING_AGENT_DIR", (t) => {
  const home = makeTempDir();
  const project = makeTempDir("equaxis-proj-");
  const isolatedAgentDir = makeTempDir("equaxis-pi-isolated-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(isolatedAgentDir, { recursive: true, force: true });
  });

  writeJson(path.join(home, ".pi", "agent", "settings.json"), {
    defaultProvider: "deepseek",
    defaultModel: "deepseek-chat",
    defaultThinkingLevel: "medium"
  });
  writeJson(path.join(home, ".pi", "agent", "models.json"), {
    providers: {
      magpie: {
        baseUrl: "http://127.0.0.1:3425/v1",
        api: "openai-completions",
        models: [{ id: "legacy/old-pi-model", name: "Old Pi Model" }]
      }
    }
  });
  writeJson(path.join(home, ".equaxis", "magpie.json"), {
    defaultProvider: "magpie",
    defaultModel: "upstream-a/DeepSeek-V4.1-Flash",
    baseUrl: "http://127.0.0.1:3425/v1",
    apiKey: "magpie-equaxis",
    api: "openai-completions",
    models: [
      { id: "upstream-a/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", reasoning: true },
      { id: "upstream-b/claude-opus-5-5", name: "Claude Opus 5.5", api: "anthropic-messages" }
    ]
  });

  // 1. 激活态下优先采用 ~/.equaxis/magpie.json（高于 ~/.pi/agent/settings.json），并覆盖同 provider 目录
  const resolvedMagpie = resolveDefaultMainModel({ cwd: project, homeDir: home, env: {} });
  assert.equal(resolvedMagpie?.provider, "magpie");
  assert.equal(resolvedMagpie?.model, "upstream-a/DeepSeek-V4.1-Flash");
  assert.equal(resolvedMagpie?.scope, "magpie");

  const catalog = loadUserCatalog(home, {});
  assert.deepEqual([...catalog.get("magpie").keys()], [
    "upstream-a/DeepSeek-V4.1-Flash",
    "upstream-b/claude-opus-5-5"
  ]);
  assert.deepEqual(hasCredentials("magpie", home, {}), {
    ok: true,
    source: "equaxis/magpie.json"
  });

  // 2. 项目级 <cwd>/.pi/settings.json 优先级高于 ~/.equaxis/magpie.json
  writeJson(path.join(project, ".pi", "settings.json"), {
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-5"
  });
  const resolvedProject = resolveDefaultMainModel({ cwd: project, homeDir: home, env: {} });
  assert.equal(resolvedProject?.provider, "anthropic");
  assert.equal(resolvedProject?.model, "claude-sonnet-4-5");
  assert.equal(resolvedProject?.scope, "project");
  fs.rmSync(path.join(project, ".pi", "settings.json"));

  // 3. 当 PI_CODING_AGENT_DIR 指向非默认隔离目录时，不串读宿主 ~/.equaxis/magpie.json
  assert.equal(
    resolveEquaxisMagpieConfigPath(home, { PI_CODING_AGENT_DIR: isolatedAgentDir }),
    null
  );
  assert.equal(
    readEquaxisMagpieConfig(home, { PI_CODING_AGENT_DIR: isolatedAgentDir }),
    null
  );
  writeJson(path.join(isolatedAgentDir, "settings.json"), {
    defaultProvider: "openai",
    defaultModel: "gpt-4o"
  });
  const resolvedIsolated = resolveDefaultMainModel({
    cwd: project,
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: isolatedAgentDir }
  });
  assert.equal(resolvedIsolated?.provider, "openai");
  assert.equal(resolvedIsolated?.model, "gpt-4o");
  assert.equal(resolvedIsolated?.scope, "user");

  // 若 PI_CODING_AGENT_DIR 恰好指向默认 <home>/.pi/agent，则仍读取 <home>/.equaxis/magpie.json
  const resolvedDefaultAgentDir = resolveDefaultMainModel({
    cwd: project,
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent") }
  });
  assert.equal(resolvedDefaultAgentDir?.scope, "magpie");

  // 4. 模拟 Magpie Disconnect（清除 baseUrl/apiKey/defaultModel）后自动回退到 ~/.pi/agent/settings.json
  writeJson(path.join(home, ".equaxis", "magpie.json"), {});
  assert.equal(readEquaxisMagpieConfig(home, {}), null);
  const resolvedFallback = resolveDefaultMainModel({ cwd: project, homeDir: home, env: {} });
  assert.equal(resolvedFallback?.provider, "deepseek");
  assert.equal(resolvedFallback?.model, "deepseek-chat");
  assert.equal(resolvedFallback?.scope, "user");

  // 5. EQUAXIS_HOME / EQUAXIS_E2E_HOME 与仅传入 sibling .pi/agent 时的隔离识别
  const e2eHome = makeTempDir("equaxis-e2e-home-");
  t.after(() => fs.rmSync(e2eHome, { recursive: true, force: true }));
  writeJson(path.join(e2eHome, ".equaxis", "magpie.json"), {
    defaultProvider: "magpie",
    defaultModel: "auto/e2e-model",
    baseUrl: "http://127.0.0.1:4321/v1",
    apiKey: "e2e-key",
    api: "openai-completions",
    models: [{ id: "auto/e2e-model", name: "E2E Model" }]
  });
  assert.equal(
    resolveEquaxisMagpieConfigPath(undefined, { EQUAXIS_HOME: e2eHome }),
    path.join(e2eHome, ".equaxis", "magpie.json")
  );
  assert.equal(
    resolveEquaxisMagpieConfigPath(undefined, {
      EQUAXIS_E2E_HOME: e2eHome,
      PI_CODING_AGENT_DIR: path.join(e2eHome, ".pi", "agent")
    }),
    path.join(e2eHome, ".equaxis", "magpie.json")
  );
  assert.equal(
    resolveEquaxisMagpieConfigPath(undefined, {
      PI_CODING_AGENT_DIR: path.join(e2eHome, ".pi", "agent")
    }),
    path.join(e2eHome, ".equaxis", "magpie.json")
  );

  // provider.ts 在 EQUAXIS_E2E_HOME + PI_CODING_AGENT_DIR 下通过真实 Pi CLI (-e provider.ts) 注册 magpie 模型
  const piCli = path.resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  const providerExt = path.resolve(".pi/extensions/provider.ts");
  const listOut = execFileSync(
    process.execPath,
    [
      piCli,
      "--no-session",
      "--no-extensions",
      "-e",
      providerExt,
      "--no-mcp",
      "--no-tools",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      "--list-models",
      "magpie"
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        EQUAXIS_E2E_HOME: e2eHome,
        PI_CODING_AGENT_DIR: path.join(e2eHome, ".pi", "agent"),
        PI_SKIP_VERSION_CHECK: "1"
      }
    }
  );
  assert.match(listOut, /auto\/e2e-model/);
});
