import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const {
  deleteModelProvider,
  getModelsConfigSnapshot,
  maskApiKey,
  readConfiguredProviderIds,
  readDefaultMainModel,
  readUserDefinedModels,
  testModelProviderConnection,
  updateModelSlot,
  upsertModelProvider
} = await loadMainModule("model-config-service");
const { updateProjectConfig } = await loadMainModule("projects-service");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { buildDecryptedVaultEnv, vaultEnvVarNameForProvider } = await loadMainModule("credential-vault");
const { resolvePiEphemeralCliConfig } = await loadMainModule("project-model-guard");

function makeFixtureDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-model-cfg-"));
  const homeDir = path.join(root, "home");
  const cwd = path.join(root, "project");
  const settingsFile = path.join(homeDir, ".equaxis", "desktop-settings.json");
  fs.mkdirSync(path.join(homeDir, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, homeDir, cwd, settingsFile };
}

test("maskApiKey hides plaintext key while preserving identifiable ends", () => {
  assert.equal(maskApiKey(""), null);
  assert.equal(maskApiKey(null), null);
  assert.equal(maskApiKey("1234"), "••••••••");
  assert.equal(maskApiKey("sk-123456"), "••••56");
  const masked = maskApiKey("sk-ant-api03-secretvalue-9a0f");
  assert.ok(masked);
  assert.equal(masked.includes("secretvalue"), false);
  assert.match(masked, /^sk-an••••9a0f$/);
});

test("upsertModelProvider persists Pi-valid models.json & auth.json without leaking plaintext keys", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const modelsJsonPath = path.join(homeDir, ".equaxis", "agent", "models.json");
  const authJsonPath = path.join(homeDir, ".equaxis", "agent", "auth.json");

  // 预置一个无关服务商与自定义 compat/cost 字段，验证写入时严格保留
  fs.writeFileSync(
    modelsJsonPath,
    JSON.stringify(
      {
        $schema: "https://pi.example/models.schema.json",
        providers: {
          "existing-other": {
            baseUrl: "https://other.example.com/v1",
            models: [{ id: "other-1" }]
          },
          "my-gateway": {
            api: "openai-completions",
            baseUrl: "https://old.example.com/v1",
            apiKey: "sk-legacy-inline-secret",
            compat: { supportsStore: false },
            models: [
              {
                id: "my-model-1",
                cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
              }
            ]
          }
        }
      },
      null,
      2
    )
  );

  const secretKey = "sk-new-super-secret-value-abcd";
  const snap = await upsertModelProvider(
    cwd,
    {
      id: "my-gateway",
      name: "My Gateway",
      api: "openai-completions",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: secretKey,
      headers: { "X-Custom-Tenant": "team-a" },
      models: [
        {
          id: "my-model-1",
          name: "My Model One",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 128000,
          maxTokens: 16384
        }
      ]
    },
    { homeDir, env: {}, repoRoot, settingsFile }
  );

  // 快照里绝不能泄露明文 Key
  assert.equal(JSON.stringify(snap).includes(secretKey), false);
  const prov = snap.providers.find((p) => p.id === "my-gateway");
  assert.ok(prov);
  assert.equal(prov.hasApiKey, true);
  assert.equal(prov.apiKeySource, "auth.json");
  assert.match(prov.apiKeyMask, /^sk-ne••••abcd$/);
  assert.equal(prov.headers["X-Custom-Tenant"], "team-a");

  // 验证 models.json 保留了 $schema、other 服务商、compat 及 per-model cost，且无内联 apiKey
  const writtenModels = JSON.parse(fs.readFileSync(modelsJsonPath, "utf8"));
  assert.equal(writtenModels.$schema, "https://pi.example/models.schema.json");
  assert.ok(writtenModels.providers["existing-other"]);
  assert.deepEqual(writtenModels.providers["my-gateway"].compat, { supportsStore: false });
  assert.equal("apiKey" in writtenModels.providers["my-gateway"], false);
  assert.deepEqual(writtenModels.providers["my-gateway"].models[0].cost, {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0
  });

  // 验证真实的 Pi ModelConfig TypeBox 校验零错误
  const modelConfigUrl = pathToFileURL(
    path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "model-config.js")
  ).href;
  const { ModelConfig } = await import(modelConfigUrl);
  const loadedCfg = await ModelConfig.load(modelsJsonPath);
  assert.equal(loadedCfg.getError(), undefined);

  // 验证 auth.json 格式
  const auth = JSON.parse(fs.readFileSync(authJsonPath, "utf8"));
  assert.deepEqual(auth["my-gateway"], { type: "api_key", key: secretKey });

  // 留空 apiKey 更新名称 -> 必须保留原 Key
  const snap2 = await upsertModelProvider(
    cwd,
    {
      id: "my-gateway",
      name: "My Gateway Renamed",
      api: "openai-completions",
      baseUrl: "https://gateway.example.com/v1",
      models: prov.models
    },
    { homeDir, env: {}, repoRoot, settingsFile }
  );
  const prov2 = snap2.providers.find((p) => p.id === "my-gateway");
  assert.equal(prov2.name, "My Gateway Renamed");
  assert.equal(prov2.hasApiKey, true);
  assert.equal(JSON.parse(fs.readFileSync(authJsonPath, "utf8"))["my-gateway"].key, secretKey);

  // 显式 clearApiKey -> 移除存储 Key
  const snap3 = await upsertModelProvider(
    cwd,
    {
      id: "my-gateway",
      name: "My Gateway Renamed",
      clearApiKey: true,
      models: prov.models
    },
    { homeDir, env: {}, repoRoot, settingsFile }
  );
  const prov3 = snap3.providers.find((p) => p.id === "my-gateway");
  assert.equal(prov3.hasApiKey, false);
  assert.equal(prov3.apiKeyMask, null);

  // 验证 readUserDefinedModels
  const userModels = readUserDefinedModels(homeDir);
  assert.ok(userModels.some((m) => m.provider === "my-gateway" && m.id === "my-model-1"));
});

test("upsertModelProvider rejects malformed ids, URLs, CRLF headers, and non-positive limits", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const opts = { homeDir, env: {}, repoRoot, settingsFile };

  await assert.rejects(
    () => upsertModelProvider(cwd, { id: "bad/id", baseUrl: "https://example.com" }, opts),
    /Invalid provider ID/i
  );
  await assert.rejects(
    () => upsertModelProvider(cwd, { id: "custom-1", baseUrl: "ftp://example.com" }, opts),
    /http:\/\/ or https:\/\//i
  );
  await assert.rejects(
    () =>
      upsertModelProvider(
        cwd,
        {
          id: "custom-1",
          baseUrl: "https://example.com/v1",
          headers: { "X-Bad": "a\nb" }
        },
        opts
      ),
    /CR\/LF/i
  );
  await assert.rejects(
    () =>
      upsertModelProvider(
        cwd,
        {
          id: "custom-1",
          baseUrl: "https://example.com/v1",
          models: [{ id: "m1", name: "m1", reasoning: false, input: ["text"], contextWindow: 0 }]
        },
        opts
      ),
    /contextWindow must be a positive number/i
  );
});

test("updateModelSlot 默认将 main 写入用户级 settings.json（保持项目 .pi/settings.json 干净），支持显式 project 覆盖且 dream/advisor 写入 .pi/equaxis.json", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const opts = { homeDir, env: {}, repoRoot, settingsFile };

  await upsertModelProvider(
    cwd,
    {
      id: "acme-ai",
      name: "Acme AI",
      api: "openai-completions",
      baseUrl: "https://api.acme.example/v1",
      models: [
        { id: "acme-fast", name: "Acme Fast", reasoning: false, input: ["text"] },
        { id: "acme-pro", name: "Acme Pro", reasoning: true, input: ["text", "image"] }
      ]
    },
    opts
  );

  // 默认更新 main：写入 <homeDir>/.equaxis/agent/settings.json，快照立即生效，项目目录保持干净
  const s1 = await updateModelSlot(cwd, { slotId: "main", provider: "acme-ai", model: "acme-pro" }, opts);
  const mainSlot = s1.slots.find((s) => s.slot === "main");
  assert.equal(mainSlot.configured, true);
  assert.equal(mainSlot.resolved, "acme-ai/acme-pro");

  const projectSettingsPath = path.join(cwd, ".equaxis", "settings.json");
  assert.equal(fs.existsSync(projectSettingsPath), false);
  const userSettingsPath = path.join(homeDir, ".equaxis", "agent", "settings.json");
  const userPiSettings = JSON.parse(fs.readFileSync(userSettingsPath, "utf8"));
  assert.equal(userPiSettings.defaultProvider, "acme-ai");
  assert.equal(userPiSettings.defaultModel, "acme-pro");

  const s2 = await updateModelSlot(
    cwd,
    { slotId: "dream", provider: "acme-ai", model: "acme-fast" },
    opts
  );
  assert.equal(s2.slots.find((s) => s.slot === "dream")?.resolved, "acme-ai/acme-fast");

  const equaxisJson = JSON.parse(fs.readFileSync(path.join(cwd, ".equaxis", "equaxis.json"), "utf8"));
  assert.equal(equaxisJson.memory.dream.provider, "acme-ai");
  assert.equal(equaxisJson.memory.dream.model, "acme-fast");

  const clearedDream = await updateModelSlot(cwd, { slotId: "dream", clear: true }, opts);
  assert.equal(clearedDream.slots.find((s) => s.slot === "dream")?.configured, false);

  // 清除用户级 main 槽位后快照立刻更新，项目目录仍保持干净
  const clearedMain = await updateModelSlot(cwd, { slotId: "main", clear: true }, opts);
  assert.equal(clearedMain.slots.find((s) => s.slot === "main")?.configured, false);
  assert.equal(fs.existsSync(projectSettingsPath), false);

  // 显式 scope: "project" 允许写入可解析服务商到项目 .pi/settings.json，但拒绝不可解析的私有服务商
  await assert.rejects(
    () =>
      updateModelSlot(
        cwd,
        { slotId: "main", provider: "unresolvable-private", model: "m1", scope: "project" },
        opts
      ),
    /unresolvable private provider|unknown provider/i
  );
  assert.equal(fs.existsSync(projectSettingsPath), false);

  const sProj = await updateModelSlot(
    cwd,
    { slotId: "main", provider: "acme-ai", model: "acme-fast", scope: "project" },
    opts
  );
  assert.equal(sProj.slots.find((s) => s.slot === "main")?.resolved, "acme-ai/acme-fast");
  const projPiSettings = JSON.parse(fs.readFileSync(projectSettingsPath, "utf8"));
  assert.equal(projPiSettings.defaultProvider, "acme-ai");
  assert.equal(projPiSettings.defaultModel, "acme-fast");
  const both = await updateModelSlot(
    cwd, { slotId: "main", provider: "acme-ai", model: "acme-pro", scope: "user" }, opts
  );
  assert.equal(both.mainSource, "project");
  assert.deepEqual(both.personalMain, { provider: "acme-ai", model: "acme-pro" });
  assert.equal(both.slots.find((s) => s.slot === "main")?.resolved, "acme-ai/acme-fast");
  const inherited = await updateModelSlot(cwd, { slotId: "main", clear: true, scope: "project" }, opts);
  assert.equal(inherited.mainSource, "user");
  assert.equal(inherited.slots.find((s) => s.slot === "main")?.resolved, "acme-ai/acme-pro");
});

test("deleteModelProvider cleans up provider and stored credential", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const opts = { homeDir, env: {}, repoRoot, settingsFile };

  await upsertModelProvider(
    cwd,
    {
      id: "temp-prov",
      name: "Temp",
      baseUrl: "https://temp.example/v1",
      apiKey: "sk-temp-1234567890"
    },
    opts
  );

  const afterDel = await deleteModelProvider(cwd, "temp-prov", opts);
  assert.equal(
    afterDel.providers.some((p) => p.id === "temp-prov"),
    false
  );
});

test("testModelProviderConnection sends protocol headers, extracts models, and redacts secrets", async (t) => {
  const { homeDir, settingsFile } = makeFixtureDirs(t);
  const captured = [];
  const fakeFetch = async (url, init) => {
    captured.push({ url: String(url), headers: init.headers });
    return new Response(
      JSON.stringify({
        data: [{ id: "gpt-4o" }, { id: "o3-mini" }]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const openaiRes = await testModelProviderConnection(
    {
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test-openai-secret"
    },
    { homeDir, settingsFile, env: {}, fetchImpl: fakeFetch }
  );
  assert.equal(openaiRes.ok, true);
  assert.equal(openaiRes.endpoint, "https://api.openai.com/v1/models");
  assert.deepEqual(openaiRes.discoveredModels, ["gpt-4o", "o3-mini"]);
  assert.equal(captured[0].headers.Authorization, "Bearer sk-test-openai-secret");

  const anthRes = await testModelProviderConnection(
    {
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test-key"
    },
    { homeDir, settingsFile, env: {}, fetchImpl: fakeFetch }
  );
  assert.equal(anthRes.endpoint, "https://api.anthropic.com/v1/models");
  assert.equal(captured[1].headers["x-api-key"], "sk-ant-test-key");
  assert.equal(captured[1].headers["anthropic-version"], "2023-06-01");

  const secretFailFetch = async () =>
    new Response(
      JSON.stringify({ error: { message: "Invalid key sk-secret-must-redact-9999" } }),
      { status: 401 }
    );
  const failRes = await testModelProviderConnection(
    {
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-secret-must-redact-9999"
    },
    { homeDir, settingsFile, env: {}, fetchImpl: secretFailFetch }
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.statusCode, 401);
  assert.equal(failRes.message.includes("sk-secret-must-redact-9999"), false);
  assert.match(failRes.message, /\[REDACTED\]/);
});

test("DesktopRuntime routes modelsConfigGet, modelsProviderUpsert, modelsSlotUpdate, and modelsProviderDelete via invokeRpc", async (t) => {
  const { root, homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd: cwd,
    settingsFile,
    uiStateFile: path.join(root, "ui-state.json"),
    schedulesFile: path.join(root, "schedules.json"),
    connectorPoliciesFile: path.join(root, "connector-policies.json"),
    mcpServersFile: path.join(root, "mcp.json"),
    userSkillsDir: path.join(root, "skills"),
    piAgentHomeDir: homeDir
  });
  t.after(async () => {
    await runtime.dispose();
  });

  const upserted = await runtime.invokeRpc("modelsProviderUpsert", {
    cwd,
    provider: {
      id: "rpc-custom",
      name: "RPC Custom",
      api: "openai-completions",
      baseUrl: "https://rpc.example/v1",
      apiKey: "sk-rpc-1234567890",
      models: [{ id: "rpc-model-1", name: "RPC Model 1", reasoning: true, input: ["text"] }]
    }
  });
  assert.equal(
    upserted.providers.some((p) => p.id === "rpc-custom" && p.hasApiKey),
    true
  );

  const slotted = await runtime.invokeRpc("modelsSlotUpdate", {
    cwd,
    slotId: "advisor",
    provider: "rpc-custom",
    model: "rpc-model-1"
  });
  assert.equal(slotted.slots.find((s) => s.slot === "advisor")?.resolved, "rpc-custom/rpc-model-1");

  const reviewRule = { enabled: true, metric: "files", threshold: 3, provider: "rpc-custom", model: "rpc-model-1" };
  await runtime.invokeRpc("modelsSlotUpdate", { cwd: "", scope: "user", slotId: "challenge", reviewRule });
  await assert.rejects(runtime.invokeRpc("modelsSlotUpdate", {
    cwd, slotId: "challenge", reviewRule, preset: []
  }), /preset/i);
  const fetched = await runtime.invokeRpc("modelsConfigGet", { cwd });
  assert.equal(fetched.slots.find((s) => s.slot === "advisor")?.resolved, "rpc-custom/rpc-model-1");
  assert.deepEqual(fetched.slots.find(s => s.slot === "challenge").reviewRule, reviewRule);
  const cleared = await runtime.invokeRpc("modelsSlotUpdate", {
    cwd: "", scope: "user", slotId: "challenge", reviewRule: null
  });
  assert.equal(cleared.slots.find(s => s.slot === "challenge").reviewRule, undefined);

  const deleted = await runtime.invokeRpc("modelsProviderDelete", {
    cwd,
    providerId: "rpc-custom"
  });
  assert.equal(
    deleted.providers.some((p) => p.id === "rpc-custom"),
    false
  );
});

test("readConfiguredProviderIds 与 readDefaultMainModel 正确识别已配置服务商、PI_CODING_AGENT_DIR 及项目/用户默认模型优先级", (t) => {
  const { root, homeDir, cwd } = makeFixtureDirs(t);
  const modelsJsonPath = path.join(homeDir, ".equaxis", "agent", "models.json");
  const authJsonPath = path.join(homeDir, ".equaxis", "agent", "auth.json");
  const globalSettingsPath = path.join(homeDir, ".equaxis", "agent", "settings.json");
  const projectSettingsPath = path.join(cwd, ".equaxis", "settings.json");
  const customAgentDir = path.join(root, "custom-agent-dir");

  fs.writeFileSync(
    modelsJsonPath,
    JSON.stringify({
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "https://api.magpie.example/v1",
          models: [{ id: "auto/deepseek-v4.1-flash" }]
        }
      }
    })
  );
  fs.writeFileSync(
    authJsonPath,
    JSON.stringify({
      deepseek: { type: "api_key", key: "sk-ds-123456" },
      empty: { type: "api_key", key: "   " }
    })
  );

  const configured = readConfiguredProviderIds(homeDir, {
    OPENAI_API_KEY: "sk-openai-env-test"
  });
  assert.equal(configured.has("magpie"), true);
  assert.equal(configured.has("deepseek"), true);
  assert.equal(configured.has("openai"), true);
  assert.equal(configured.has("empty"), false);

  fs.writeFileSync(
    globalSettingsPath,
    JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-chat" })
  );
  assert.deepEqual(readDefaultMainModel(cwd, homeDir, {}), {
    provider: "deepseek",
    id: "deepseek-chat"
  });

  // 支持 env.PI_CODING_AGENT_DIR
  fs.mkdirSync(customAgentDir, { recursive: true });
  fs.writeFileSync(
    path.join(customAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4.1" })
  );
  assert.deepEqual(
    readDefaultMainModel(cwd, homeDir, { PI_CODING_AGENT_DIR: customAgentDir }),
    { provider: "openai", id: "gpt-4.1" }
  );

  // 若项目 .pi/settings.json 仅含 defaultThinkingLevel，仍应回落用户级配置
  fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
  fs.writeFileSync(projectSettingsPath, JSON.stringify({ defaultThinkingLevel: "off" }));
  assert.deepEqual(readDefaultMainModel(cwd, homeDir, {}), {
    provider: "deepseek",
    id: "deepseek-chat"
  });

  // 项目显式配置覆盖用户级配置
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/deepseek-v4.1-flash"
    })
  );
  assert.deepEqual(readDefaultMainModel(cwd, homeDir, {}), {
    provider: "magpie",
    id: "auto/deepseek-v4.1-flash"
  });
});

test("updateProjectConfig 拒绝写入不可解析的私有服务商到项目 .equaxis/settings.json", async (t) => {
  const { cwd } = makeFixtureDirs(t);
  const projectSettingsPath = path.join(cwd, ".equaxis", "settings.json");

  await assert.rejects(
    () =>
      updateProjectConfig({
        projectPath: cwd,
        repoRoot,
        availableModels: [{ provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }],
        patch: {
          defaultProvider: "dangling-private",
          defaultModel: "m1"
        }
      }),
    /Unknown or unresolvable provider/i
  );
  assert.equal(fs.existsSync(projectSettingsPath), false);

  const saved = await updateProjectConfig({
    projectPath: cwd,
    repoRoot,
    availableModels: [{ provider: "custom-gw", id: "gw-model-1", name: "GW Model 1" }],
    patch: {
      defaultProvider: "custom-gw",
      defaultModel: "gw-model-1"
    }
  });
  assert.equal(saved.defaultProvider, "custom-gw");
  assert.equal(saved.defaultModel, "gw-model-1");
  assert.equal(fs.existsSync(projectSettingsPath), true);
});

test("DesktopRuntime.modelsList 优先保留自定义/默认模型且 sessionsCreate 注入 main 默认模型", async (t) => {
  const { root, homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd: cwd,
    settingsFile,
    uiStateFile: path.join(root, "ui-state.json"),
    schedulesFile: path.join(root, "schedules.json"),
    scheduleRunsFile: path.join(root, "schedule-runs.json"),
    connectorPoliciesFile: path.join(root, "connector-policies.json"),
    hooksGlobalFile: path.join(root, "hooks.json"),
    mcpServersFile: path.join(root, "mcp.json"),
    projectsFile: path.join(root, "projects.json"),
    scratchSessionsDir: path.join(root, "scratch-sessions"),
    teleportStateDir: path.join(root, "teleport"),
    userSkillsDir: path.join(root, "skills"),
    piAgentHomeDir: homeDir
  });
  t.after(async () => {
    await runtime.dispose();
  });

  await runtime.invokeRpc("modelsProviderUpsert", {
    cwd,
    provider: {
      id: "magpie",
      name: "magpie",
      api: "openai-completions",
      baseUrl: "https://magpie.example/v1",
      apiKey: "sk-magpie-test-1234",
      models: [
        {
          id: "auto/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash · routing",
          reasoning: true,
          input: ["text"]
        }
      ]
    }
  });

  await runtime.invokeRpc("modelsSlotUpdate", {
    cwd,
    slotId: "main",
    provider: "magpie",
    model: "auto/deepseek-v4.1-flash"
  });

  // 验证桌面端「设为默认」后写用户级 settings.json 而不污染工作区 .pi/.equaxis settings.json
  assert.equal(fs.existsSync(path.join(cwd, ".equaxis", "settings.json")), false);
  assert.equal(fs.existsSync(path.join(cwd, ".pi", "settings.json")), false);
  assert.equal(fs.existsSync(path.join(homeDir, ".equaxis", "agent", "settings.json")), true);

  const models = await runtime.invokeRpc("modelsList");
  assert.ok(models.length > 0);
  assert.equal(models[0].provider, "magpie");
  assert.equal(models[0].id, "auto/deepseek-v4.1-flash");

  const created = await runtime.invokeRpc("sessionsCreate", { cwd });
  assert.deepEqual(created.model, {
    provider: "magpie",
    id: "auto/deepseek-v4.1-flash"
  });

  const readBack = await runtime.invokeRpc("sessionsRead", {
    sessionPath: created.session.path
  });
  assert.deepEqual(readBack.model, {
    provider: "magpie",
    id: "auto/deepseek-v4.1-flash"
  });
});

test("readUserDefinedModels 从 models.json 正确解析 thinkingLevelMap 与 api 并生成 thinkingLevels", (t) => {
  const { homeDir } = makeFixtureDirs(t);
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          models: [
            {
              id: "auto/glm-5.3",
              name: "GLM-5.3",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: null,
                high: "high",
                xhigh: null,
                max: "max"
              }
            },
            {
              id: "upstream-b/claude-opus-5",
              name: "Claude Opus 5",
              api: "anthropic-messages",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: "medium",
                high: "high",
                xhigh: "xhigh",
                max: "max"
              }
            },
            {
              id: "upstream-a/Auto",
              name: "Auto",
              reasoning: false
            }
          ]
        }
      }
    }),
    "utf8"
  );

  const models = readUserDefinedModels(homeDir);
  const glm = models.find((m) => m.id === "auto/glm-5.3");
  const claude = models.find((m) => m.id === "upstream-b/claude-opus-5");
  const auto = models.find((m) => m.id === "upstream-a/Auto");

  assert.deepEqual(glm?.thinkingLevels, ["low", "high", "max"]);
  assert.equal(glm?.api, "openai-completions");
  assert.deepEqual(claude?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(claude?.api, "anthropic-messages");
  assert.deepEqual(auto?.thinkingLevels, ["off"]);
  assert.equal(auto?.api, "openai-completions");
});

test("M13-7: safeStorageImpl 启用时 API Key 密文落盘、兼容 Pi ReadOnlyAuthStorage 并支持历史明文平滑升级", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const authJsonPath = path.join(homeDir, ".equaxis", "agent", "auth.json");
  const secretKey = ["sk", "vault", "secret", "9988xyz7766"].join("-");

  // 构造模拟 safeStorage：XOR 混淆，保证磁盘明文不可见且可逆加解密
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(Buffer.from(plain, "utf8").map((b) => b ^ 0x5a)),
    decryptString: (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)).toString("utf8")
  };

  // 1) 写入加密凭据
  const snap = await upsertModelProvider(
    cwd,
    {
      id: "safe-gw",
      name: "Safe Gateway",
      api: "openai-completions",
      baseUrl: "https://safe.example.com/v1",
      apiKey: secretKey,
      models: [{ id: "m-1", name: "M1" }]
    },
    { homeDir, env: {}, repoRoot, settingsFile, safeStorageImpl: mockSafeStorage }
  );

  const diskText = fs.readFileSync(authJsonPath, "utf8");
  assert.equal(diskText.includes(secretKey), false, "磁盘 auth.json 绝不可含 API Key 明文");
  const diskDoc = JSON.parse(diskText);
  assert.equal(diskDoc["safe-gw"].storage, "equaxis-safe-storage");
  assert.equal(diskDoc["safe-gw"].key, `\${${vaultEnvVarNameForProvider("safe-gw")}}`);
  assert.equal(typeof diskDoc["safe-gw"].encryptedKey, "string");

  // 2) 使用真实 @earendil-works/pi-coding-agent ReadOnlyAuthStorage 验证格式 100% 兼容且凭据可读
  const authStorageUrl = pathToFileURL(
    path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "auth-storage.js")
  ).href;
  const { ReadOnlyAuthStorage } = await import(authStorageUrl);
  const loadedAuth = new ReadOnlyAuthStorage(authJsonPath);
  loadedAuth.load();
  const vaultEnv = buildDecryptedVaultEnv(authJsonPath, mockSafeStorage);
  assert.equal(vaultEnv[vaultEnvVarNameForProvider("safe-gw")], secretKey);

  const prevEnvVal = process.env[vaultEnvVarNameForProvider("safe-gw")];
  process.env[vaultEnvVarNameForProvider("safe-gw")] = vaultEnv[vaultEnvVarNameForProvider("safe-gw")];
  try {
    const resolvedByPi = await loadedAuth.read("safe-gw");
    assert.equal(resolvedByPi?.key, secretKey);
  } finally {
    if (prevEnvVal === undefined) delete process.env[vaultEnvVarNameForProvider("safe-gw")];
    else process.env[vaultEnvVarNameForProvider("safe-gw")] = prevEnvVal;
  }

  // 3) getModelsConfigSnapshot 在有/无 safeStorage 时均能正确脱敏而不泄露占位符
  const gw = snap.providers.find((p) => p.id === "safe-gw");
  assert.equal(gw?.hasApiKey, true);
  assert.equal(gw?.apiKeySource, "auth.json");
  assert.match(gw?.apiKeyMask ?? "", /^sk-va••••7766$/);

  const lockedSnap = await getModelsConfigSnapshot(cwd, {
    homeDir,
    env: {},
    repoRoot,
    settingsFile,
    safeStorageImpl: null
  });
  const lockedGw = lockedSnap.providers.find((p) => p.id === "safe-gw");
  assert.equal(lockedGw?.hasApiKey, true);
  assert.equal(lockedGw?.apiKeyMask, "Encrypted");

  // 4) 兼容读取旧明文条目并在再次保存时自动升级为密文存储
  const legacyKey = ["sk", "legacy", "plain", "123456"].join("-");
  fs.writeFileSync(
    authJsonPath,
    JSON.stringify({ "legacy-gw": { type: "api_key", key: legacyKey } }),
    "utf8"
  );
  const legacySnap = await getModelsConfigSnapshot(cwd, {
    homeDir,
    env: {},
    repoRoot,
    settingsFile,
    safeStorageImpl: mockSafeStorage
  });
  assert.equal(legacySnap.providers.find((p) => p.id === "legacy-gw")?.hasApiKey, true);

  await upsertModelProvider(
    cwd,
    {
      id: "legacy-gw",
      name: "Legacy Upgraded",
      api: "openai-completions",
      baseUrl: "https://legacy.example.com/v1",
      apiKey: legacyKey,
      models: [{ id: "m-leg", name: "Legacy Model" }]
    },
    { homeDir, env: {}, repoRoot, settingsFile, safeStorageImpl: mockSafeStorage }
  );
  const upgradedText = fs.readFileSync(authJsonPath, "utf8");
  assert.equal(upgradedText.includes(legacyKey), false);
  assert.equal(JSON.parse(upgradedText)["legacy-gw"].storage, "equaxis-safe-storage");
});

test("Magpie 同步与离线本地探活: upsert/delete 同步 magpie.json 防回弹且 test/offline 识别 magpie 与已存本地端点", async (t) => {
  const { root, homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  fs.mkdirSync(path.join(homeDir, ".equaxis"), { recursive: true });
  const magpieFile = path.join(homeDir, ".equaxis", "magpie.json");
  fs.writeFileSync(
    magpieFile,
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/m1",
      baseUrl: "http://127.0.0.1:41234/v1",
      apiKey: "sk-magpie-initial",
      api: "openai-completions",
      models: [{ id: "auto/m1", name: "M1", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high" } }]
    }),
    "utf8"
  );

  // 1) testModelProviderConnection 未传 baseUrl/apiKey 时可从 magpie.json 补齐凭据与端点
  let testedUrl = "";
  let testedAuth = "";
  const testRes = await testModelProviderConnection(
    { providerId: "magpie" },
    {
      homeDir,
      env: {},
      repoRoot,
      settingsFile,
      fetchImpl: async (url, init) => {
        testedUrl = String(url);
        testedAuth = String(init?.headers?.Authorization ?? "");
        return new Response(JSON.stringify({ data: [{ id: "auto/m1" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  );
  assert.equal(testRes.ok, true);
  assert.equal(testedUrl, "http://127.0.0.1:41234/v1/models");
  assert.equal(testedAuth, "Bearer sk-magpie-initial");

  // 2) upsertModelProvider 编辑 magpie 时同步更新 magpie.json，刷新后不回弹
  const afterUpsert = await upsertModelProvider(
    cwd,
    {
      id: "magpie",
      baseUrl: "http://127.0.0.1:49999/v1",
      apiKey: "sk-magpie-updated",
      models: [{ id: "auto/m2", name: "M2" }]
    },
    { homeDir, env: {}, repoRoot, settingsFile, safeStorageImpl: null }
  );
  const magpieAfterUpsert = JSON.parse(fs.readFileSync(magpieFile, "utf8"));
  assert.equal(magpieAfterUpsert.baseUrl, "http://127.0.0.1:49999/v1");
  assert.equal(magpieAfterUpsert.apiKey, "sk-magpie-updated");
  assert.equal(magpieAfterUpsert.models[0].id, "auto/m2");
  assert.equal(afterUpsert.providers.find((p) => p.id === "magpie")?.baseUrl, "http://127.0.0.1:49999/v1");

  // 3) offline 模式下通过 DesktopRuntime.modelsProviderTest 仅传 providerId 测试本地环回地址不误拦
  fs.writeFileSync(settingsFile, JSON.stringify({ system: { networkProfile: "offline" } }), "utf8");
  const rt = new DesktopRuntime({
    repoRoot,
    defaultCwd: cwd,
    settingsFile,
    uiStateFile: path.join(root, "ui.json"),
    schedulesFile: path.join(root, "sched.json"),
    scheduleRunsFile: path.join(root, "runs.json"),
    connectorPoliciesFile: path.join(root, "conn.json"),
    hooksGlobalFile: path.join(root, "hooks.json"),
    mcpServersFile: path.join(root, "mcp.json"),
    projectsFile: path.join(root, "proj.json"),
    scratchSessionsDir: path.join(root, "scratch"),
    teleportStateDir: path.join(root, "teleport"),
    userSkillsDir: path.join(root, "skills"),
    piAgentHomeDir: homeDir
  });
  t.after(() => rt.dispose());
  const offlineProbe = await rt.invokeRpc("modelsProviderTest", { providerId: "magpie" });
  assert.equal(/ERR_OFFLINE_PROFILE/.test(offlineProbe.message), false, "已配置 127.0.0.1 的本地提供商在 offline 下应放行探测");

  // 4) resolvePiEphemeralCliConfig 根据模型 thinkingLevelMap 钳制 thinking 档位并挂载 provider.ts
  const cliCfg = await resolvePiEphemeralCliConfig({
    repoRoot,
    piAgentHomeDir: homeDir,
    provider: "magpie",
    model: "auto/m2"
  });
  assert.ok(cliCfg.providerExtensionArgs.includes("-e"));
  assert.equal(cliCfg.thinkingLevel, "off");

  // 写入不支持 off 的自定义模型验证自动向上钳制到 low
  fs.writeFileSync(
    magpieFile,
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/strict-think",
      baseUrl: "http://127.0.0.1:49999/v1",
      apiKey: "sk-magpie-updated",
      api: "openai-completions",
      models: [{ id: "auto/strict-think", name: "Strict", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high" } }]
    }),
    "utf8"
  );
  const clampedCliCfg = await resolvePiEphemeralCliConfig({
    repoRoot,
    piAgentHomeDir: homeDir,
    provider: "magpie",
    model: "auto/strict-think"
  });
  assert.equal(clampedCliCfg.thinkingLevel, "low");

  // 5) deleteModelProvider 删除 magpie 后 magpie.json 被清空且不会在下一次快照复活
  const afterDel = await deleteModelProvider(cwd, "magpie", { homeDir, env: {}, repoRoot, settingsFile, safeStorageImpl: null });
  const magpieAfterDel = JSON.parse(fs.readFileSync(magpieFile, "utf8"));
  assert.deepEqual(magpieAfterDel, {});
  assert.equal(afterDel.providers.find((p) => p.id === "magpie")?.configured ?? false, false);
});

test("B-P1-2: testModelProviderConnection 防止跨源复用密钥、阻断 metadata/3xx 重定向且 safeStorage 下不落盘 magpie 明文", async (t) => {
  const { homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  fs.mkdirSync(path.join(homeDir, ".equaxis"), { recursive: true });
  const magpieFile = path.join(homeDir, ".equaxis", "magpie.json");
  fs.writeFileSync(
    magpieFile,
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/m1",
      baseUrl: "https://trusted.example.com/v1",
      apiKey: "sk-magpie-legacy",
      api: "openai-completions",
      models: [{ id: "auto/m1", name: "M1" }]
    }),
    "utf8"
  );
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, "")
  };

  // 1) 启用 safeStorage 时更新 magpie：magpie.json 写入 ${vaultEnvVar} 占位，不得落盘明文 apiKey
  await upsertModelProvider(
    cwd,
    {
      id: "magpie",
      baseUrl: "https://trusted.example.com/v1",
      apiKey: "sk-magpie-secret-vault-only",
      models: [{ id: "auto/m1", name: "M1" }]
    },
    { homeDir, env: {}, repoRoot, settingsFile, safeStorageImpl: mockSafeStorage }
  );
  const magpieOnDisk = JSON.parse(fs.readFileSync(magpieFile, "utf8"));
  assert.equal(magpieOnDisk.apiKey, `\${${vaultEnvVarNameForProvider("magpie")}}`);
  assert.equal(JSON.stringify(magpieOnDisk).includes("sk-magpie-secret-vault-only"), false);

  // 2) 未传明确 apiKey 时修改到跨 origin 端点：禁止复用已存密钥向 attacker 发送请求
  let fetchCalled = 0;
  await assert.rejects(
    () =>
      testModelProviderConnection(
        { providerId: "magpie", baseUrl: "https://attacker.example.net/v1" },
        {
          homeDir,
          env: {},
          repoRoot,
          settingsFile,
          safeStorageImpl: mockSafeStorage,
          fetchImpl: async () => {
            fetchCalled += 1;
            return new Response("{}", { status: 200 });
          }
        }
      ),
    /origin|reuse stored API key/i
  );
  assert.equal(fetchCalled, 0);

  // 3) 拒绝云元数据与 WHATWG IPv4-mapped metadata 地址
  for (const unsafeUrl of ["http://169.254.169.254/v1", "http://[::ffff:a9fe:a9fe]/v1"]) {
    await assert.rejects(
      () =>
        testModelProviderConnection(
          { providerId: "magpie", baseUrl: unsafeUrl, apiKey: "sk-test-inline" },
          {
            homeDir,
            env: {},
            repoRoot,
            settingsFile,
            fetchImpl: async () => {
              throw new Error("should not call fetchImpl for metadata host");
            }
          }
        ),
      /Blocked unsafe|link-local|metadata/i
    );
  }

  // 4) fetchImpl 强制 redirect: "manual" 且拦截 3xx 跳转
  let capturedRedirect = "";
  const redirectProbe = await testModelProviderConnection(
    { providerId: "magpie", baseUrl: "https://trusted.example.com/v1" },
    {
      homeDir,
      env: {},
      repoRoot,
      settingsFile,
      safeStorageImpl: mockSafeStorage,
      fetchImpl: async (_url, init) => {
        capturedRedirect = String(init?.redirect ?? "");
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" }
        });
      }
    }
  );
  assert.equal(capturedRedirect, "manual");
  assert.equal(redirectProbe.ok, false);
  assert.equal(redirectProbe.statusCode, 302);
  assert.match(redirectProbe.message, /redirect blocked/i);
});

test("EQUAXIS_AGENT_DIR 优先于 PI_CODING_AGENT_DIR、展开前导 ~、不串读宿主，且损坏模型配置输出含路径警告", async (t) => {
  const { root, homeDir, cwd, settingsFile } = makeFixtureDirs(t);
  const eqAgentDir = path.join(homeDir, "eq-tilde-agent");
  const piAgentDir = path.join(root, "ignored-pi-agent");
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(eqAgentDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });

  // 宿主 ~/.pi/agent 放置未迁移的 provider，验证显式 EQUAXIS_AGENT_DIR 时不串读
  fs.writeFileSync(
    path.join(homeDir, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        "host-legacy-gw": { api: "openai-completions", baseUrl: "http://127.0.0.1:4801/v1", models: [{ id: "legacy-m1" }] }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(piAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        "ignored-pi-gw": { api: "openai-completions", baseUrl: "http://127.0.0.1:4802/v1", models: [{ id: "pi-m1" }] }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(eqAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        "eq-tilde-gw": { api: "openai-completions", baseUrl: "http://127.0.0.1:4803/v1", models: [{ id: "eq-m1" }] }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(eqAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "eq-tilde-gw", defaultModel: "eq-m1" }),
    "utf8"
  );

  const envDual = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    EQUAXIS_AGENT_DIR: "~/eq-tilde-agent",
    PI_CODING_AGENT_DIR: piAgentDir
  };
  const snap = await getModelsConfigSnapshot(cwd, {
    env: envDual,
    repoRoot,
    settingsFile,
    safeStorageImpl: null
  });
  assert.equal(snap.providers.some((p) => p.id === "eq-tilde-gw" && p.configured), true);
  assert.equal(snap.providers.some((p) => p.id === "host-legacy-gw" && p.configured), false);
  assert.equal(snap.providers.some((p) => p.id === "ignored-pi-gw" && p.configured), false);
  assert.equal(snap.slots.find((s) => s.slot === "main")?.resolved, "eq-tilde-gw/eq-m1");

  // 损坏 auth.json 与 settings.json 时输出含完整路径的脱敏警告
  const corruptAuth = path.join(eqAgentDir, "auth.json");
  const corruptSettings = path.join(eqAgentDir, "settings.json");
  const secretStr = "sk-proj-modelsnap_corrupt_secret_1122";
  fs.writeFileSync(corruptAuth, `{"bad":"${secretStr}"`, "utf8");
  fs.writeFileSync(corruptSettings, `{"defaultProvider":`, "utf8");

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map((a) => String(a)).join(" "));
  try {
    await getModelsConfigSnapshot(cwd, {
      env: envDual,
      repoRoot,
      settingsFile,
      safeStorageImpl: null
    });
  } finally {
    console.warn = origWarn;
  }
  const joined = warnings.join("\n");
  assert.ok(joined.includes(corruptAuth), `expected warning with ${corruptAuth}, got ${joined}`);
  assert.ok(joined.includes(corruptSettings), `expected warning with ${corruptSettings}, got ${joined}`);
  assert.equal(joined.includes(secretStr), false);
});
