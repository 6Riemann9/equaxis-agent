import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadMainModule, loadSharedModule, loadRendererLibModule, repoRoot } from "./load-main.mjs";

const models = await loadMainModule("model-config-service");
const { getPrivacyOverview, getUsageSummary } = await loadMainModule("desktop-settings");
const { EquaxisServices } = await loadMainModule("equaxis-services");

function workspace(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-model-selection-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cwd = path.join(homeDir, "project");
  const agent = path.join(homeDir, ".equaxis", "agent");
  const sessions = path.join(agent, "sessions");
  for (const dir of [path.join(cwd, ".equaxis"), sessions]) fs.mkdirSync(dir, { recursive: true });
  const write = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc));
  return { homeDir, cwd, agent, sessions, write, services: new EquaxisServices({repoRoot}),
    opts: { homeDir, repoRoot, env: {}, settingsFile: path.join(homeDir, ".equaxis", "desktop-settings.json") } };
}

test("provider tests respect explicit header removal, origin and message privacy", async () => {
  const policy = await loadMainModule("provider-request-policy");
  const headers = { "X-Token": "opaque-header" };
  assert.equal(policy.sameProviderOrigin("https://example.com/v1", "https://example.com/v2"), true);
  assert.equal(policy.sameProviderOrigin("http://127.0.0.1:3425", "http://127.0.0.1:3435"), false);
  assert.deepEqual(policy.selectRequestHeaders(headers, undefined, true), headers);
  assert.deepEqual(policy.selectRequestHeaders(headers, {}, true), {});
  assert.deepEqual(policy.selectRequestHeaders(headers, undefined, false), {});
  assert.throws(() => policy.selectRequestHeaders(headers, { "x-token": "opaque-header" }, false));
  assert.equal(policy.redactProbeMessage("bad opaque-header or example-key", "example-key", headers),
    "bad [REDACTED] or [REDACTED]");
});

test("main model updates preserve malformed personal, project and legacy settings byte-for-byte", async t => {
  for (const scope of ["user", "project", "legacy"]) {
    const { agent, cwd, opts } = workspace(t);
    const dir = scope === "user" ? agent : path.join(cwd, scope === "legacy" ? ".pi" : ".equaxis");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "settings.json");
    for (const bad of ['{"unfinished":', "null", "[]", ""]) {
      fs.writeFileSync(file, bad);
      await assert.rejects(models.updateModelSlot(cwd, {
        slotId: "main", scope: scope === "user" ? "user" : "project", clear: true
      }, opts), /settings\.json/);
      assert.equal(fs.readFileSync(file, "utf8"), bad);
      if (scope === "legacy") assert.equal(fs.existsSync(path.join(cwd, ".equaxis", "settings.json")), false);
    }
  }
});

test("editing a provider refuses corrupt files and keeps other settings and credential references", async t => {
  const { agent, cwd, opts, write } = workspace(t);
  const file = path.join(agent, "models.json"), auth = path.join(agent, "auth.json");
  const provider = { id: "local", baseUrl: "http://127.0.0.1:11434/v1" };
  for (const data of ["[", "null", '{"providers":[]}', '{"providers":{"keep":4}}']) {
    fs.writeFileSync(file, data);
    await assert.rejects(models.upsertModelProvider(cwd, provider, opts), /models\.json/);
    assert.equal(fs.readFileSync(file, "utf8"), data);
  }
  write(file, { defaults: { label: "keep" }, providers: { local: { ...provider, apiKey: "LOCAL_MODEL_KEY" } } });
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(auth, "[]");
  await assert.rejects(models.deleteModelProvider(cwd, "local", opts), /auth\.json/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  write(auth, {});
  await models.upsertModelProvider(cwd, { ...provider, name: "New label" }, opts);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.defaults.label, "keep");
  assert.equal(saved.providers.local.apiKey, "LOCAL_MODEL_KEY");
});

test("changing a provider origin requires a fresh credential and discards inherited custom headers", async t => {
  const { agent, cwd, opts, write } = workspace(t);
  const file = path.join(agent, "models.json");
  const id = "local", baseUrl = "http://127.0.0.1:11434/v1";
  const original = { baseUrl: "http://127.0.0.1:11435/v1", apiKey: "LOCAL_KEY",
    headers: { "X-Token": "LOCAL_HEADER" } };
  write(file, { providers: { local: original } });
  await assert.rejects(models.upsertModelProvider(cwd, { id, baseUrl }, opts), /origin/);
  await assert.rejects(models.upsertModelProvider(cwd, {
    id, baseUrl, clearApiKey: true, headers: { "x-token": "LOCAL_HEADER" }
  }, opts), /header/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).providers.local, original);
  await models.upsertModelProvider(cwd, { id, baseUrl, clearApiKey: true }, opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).providers.local, { baseUrl });
});

test("provider changes preflight the complete document set and never rebind an environment key", async t => {
  const { homeDir, agent, cwd, opts, write } = workspace(t);
  const original = path.join(agent, "models.json"), auth = path.join(agent, "auth.json");
  const id = "magpie", baseUrl = "http://127.0.0.1:3425/v1";
  write(original, { providers: { magpie: { baseUrl, models: [{id: "local"}] } } });
  write(auth, { magpie: { type: "api_key", key: "LOCAL_KEY" } });
  const files = [original, auth];
  const content = () => files.map(name => fs.readFileSync(name, "utf8"));
  const before = content();
  fs.writeFileSync(path.join(homeDir, ".equaxis", "magpie.json"), "[");
  await assert.rejects(models.upsertModelProvider(cwd, {
    id, baseUrl: "http://127.0.0.1:3426/v1", apiKey: "NEW_LOCAL_KEY"
  }, opts), /magpie\.json/);
  assert.deepEqual(content(), before);
  for (const clearApiKey of [true, false]) {
    await assert.rejects(models.upsertModelProvider(cwd, {
      id: "openai", baseUrl, clearApiKey
    }, { ...opts, env: { OPENAI_API_KEY: "ENV_REFERENCE" } }), /origin/);
  }
  assert.deepEqual(content(), before);
});

test("concurrent config edits stop a multi-file save and restore earlier bytes", async t => {
  const { saveModelDocuments } = await loadMainModule("model-config-batch");
  const { agent } = workspace(t);
  const first = path.join(agent, "settings.json"), second = path.join(agent, "models.json");
  const initial = '\uFEFF{ "important": 1 }\r\n';
  fs.writeFileSync(first, initial);
  fs.writeFileSync(second, "{}");
  const documents = new Map([
    [first, { change: 1 }],
    [second, { toJSON() {
      fs.writeFileSync(second, '{"savedElsewhere":true}');
      return { change: 2 };
    } }]
  ]);
  assert.throws(() => saveModelDocuments(documents), /Settings changed/);
  assert.equal(fs.readFileSync(first, "utf8"), initial);
  assert.equal(fs.readFileSync(second, "utf8"), '{"savedElsewhere":true}');
  assert.deepEqual(fs.readdirSync(agent).filter(name => name.endsWith(".tmp")), []);
});

test("only configured providers enter model presets, project defaults take precedence", async t => {
  const {agent, cwd, opts, write} = workspace(t);
  const empty = await models.getModelsConfigSnapshot(cwd, opts);
  assert.equal(empty.availableModels.length, 0);
  assert.ok(empty.slots.every(slot => !slot.configured));
  const baseUrl = "http://127.0.0.1:11434/v1";
  write(path.join(agent,"models.json"),{providers:{personal:{ baseUrl, models:[{id:"tiny"}] }}});
  const settings = path.join(cwd,".equaxis","settings.json");
  write(settings,{defaultProvider:"openai",defaultModel:"gpt-5", otherSetting:1});
  const before = await models.getModelsConfigSnapshot(cwd, opts);
  assert.equal(before.mainSource, "project");
  assert.equal(before.availableModels[0].baseUrl, baseUrl);
  const preset = ["main","dream","worker","planner","advisor"].map(slotId=>({slotId,provider:"personal",model:"tiny"}));
  await assert.rejects(models.applyModelPreset(cwd, [...preset.slice(0,4), {...preset[4], model:"missing"}], opts));
  assert.equal(JSON.parse(fs.readFileSync(settings,"utf8")).defaultProvider,"openai");
  assert.equal(fs.existsSync(path.join(cwd,".equaxis","equaxis.json")),false);
  const after = await models.applyModelPreset(cwd,preset,opts);
  assert.ok(preset.every(({slotId})=>after.slots.find(s=>s.slot===slotId)?.resolved==="personal/tiny"));
  assert.ok(after.slots.filter(s=>["critic","challenge"].includes(s.slot)).every(s=>!s.configured));
  assert.equal(JSON.parse(fs.readFileSync(settings,"utf8")).otherSetting,1);
  assert.equal(fs.existsSync(path.join(agent,"settings.json")),false);
});

test("personal review choices survive project presets, and clearing them leaves the main model alone", async t => {
  const {agent,cwd,opts,write}=workspace(t);
  const settings=path.join(agent,"settings.json");
  const original={defaultProvider:"personal",defaultModel:"large",otherSetting:42};
  write(settings,original);
  write(path.join(agent,"models.json"),{providers:{personal:{
    baseUrl:"http://127.0.0.1:11434/v1",models:[{id:"tiny"},{id:"large"}]
  }}});
  const choice={slotId:"critic",provider:"personal",model:"large"};
  await assert.rejects(models.updateModelSlot(cwd,{...choice,scope:"project"},opts),/user/i);
  await models.updateModelSlot(cwd,choice,opts);
  const preset=["main","dream","worker","planner","advisor"].map(slotId=>({slotId,provider:"personal",model:"tiny"}));
  const after=await models.applyModelPreset(cwd,preset,opts);
  assert.equal(after.slots.find(s=>s.slot==="critic").resolved,"personal/large");
  assert.equal(after.slots.find(s=>s.slot==="challenge").configured,false);
  const cleared=await models.updateModelSlot(cwd,{slotId:"critic",clear:true},opts);
  assert.equal(cleared.slots.find(s=>s.slot==="critic").configured,false);
  assert.equal(cleared.slots.find(s=>s.slot==="main").resolved,"personal/tiny");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings,"utf8")),original);
});

test("dynamic review rules are user-only, explicit, reversible and preserved by project presets", async t => {
  const {agent,cwd,opts,write}=workspace(t);
  const settings=path.join(agent,"settings.json");
  const original={defaultProvider:"personal",defaultModel:"large",otherSetting:42};
  write(settings,original);
  write(path.join(agent,"models.json"),{providers:{personal:{
    baseUrl:"http://127.0.0.1:11434/v1",models:[{id:"tiny"},{id:"large"}]
  }}});
  const rule={provider:"personal",model:"large",metric:"lines",threshold:50,enabled:true};
  const update={slotId:"critic",scope:"user",reviewRule:rule};
  const critic=snapshot=>snapshot.slots.find(s=>s.slot==="critic");
  const project=path.join(cwd,".equaxis","settings.json");
  write(project,{reviewRoutes:{dynamic:{critic:rule}}});
  assert.equal(critic(await models.getModelsConfigSnapshot(cwd,opts)).reviewRule,undefined);
  await assert.rejects(models.updateModelSlot(cwd,{...update,scope:"project"},opts),/personal/);
  await assert.rejects(models.updateModelSlot(cwd,{...update,slotId:"main"},opts),/separate/);
  await assert.rejects(models.updateModelSlot(cwd,{...update,reviewRule:{...rule,threshold:0}},opts),/Invalid/);
  const after=await models.updateModelSlot(cwd,{...update,reviewRule:{...rule,secret:"never forward"}},opts);
  assert.deepEqual(critic(after).reviewRule,rule);
  assert.equal(critic(after).configured,false);
  assert.equal(after.slots.find(s=>s.slot==="challenge").reviewRule,undefined);
  const preset=["main","dream","worker","planner","advisor"].map(slotId=>({slotId,provider:"personal",model:"tiny"}));
  const withPreset=await models.applyModelPreset(cwd,preset,opts);
  assert.deepEqual(critic(withPreset).reviewRule,rule);
  const fixed=await models.updateModelSlot(cwd,{slotId:"critic",provider:"personal",model:"tiny"},opts);
  assert.equal(critic(fixed).reviewRule.enabled,false);
  await assert.rejects(models.updateModelSlot(cwd,update,opts),/fixed/);
  const cleared=await models.updateModelSlot(cwd,{slotId:"critic",clear:true},opts);
  assert.equal(critic(cleared).reviewRule.enabled,false);
  await models.updateModelSlot(cwd,{...update,reviewRule:null},opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings,"utf8")),original);
});

test("privacy resolves effective settings and identifies a loopback Magpie relay", async t => {
  const {agent, cwd, opts, write, services} = workspace(t);
  write(path.join(agent,"models.json"),{providers:{magpie:{ baseUrl:"http://127.0.0.1:3425/v1",models:[{id:"auto/x"}]}}});
  write(path.join(agent,"settings.json"),{defaultProvider:"magpie",defaultModel:"auto/x"});
  const result = await getPrivacyOverview(cwd,services,opts);
  assert.equal(result.defaultProvider,"magpie");
  assert.equal(result.endpointHost,"127.0.0.1:3425");
  assert.equal(result.isLocalEndpoint,false);
  assert.equal(result.isLocalRelay,true);
});

test("desktop session metadata attributes real chat usage, project filter excludes unrelated sessions", async t => {
  const {homeDir,cwd,services,sessions,write} = workspace(t);
  write(path.join(homeDir,".equaxis","desktop-ui-state.json"),{version:1,sessionMeta:{abc:{mode:"chat"}}});
  const at = new Date(2026,11,12,3,0,0);
  for (const [id,dir] of [["abc",cwd],["def",homeDir]]) {
    fs.writeFileSync(path.join(sessions,id+".jsonl"),[
      {type:"session",id,cwd:dir},
      {type:"message",timestamp:at.toISOString(),message:{role:"assistant",usage:{input:81,output:19}}}
    ].map(v=>JSON.stringify(v)).join("\n"));
  }
  const data = await getUsageSummary(cwd,7,services,{piAgentHomeDir:homeDir,piSessionsDir:sessions,repoRoot,now:at,scope:"project"});
  assert.equal(data.byMode.chat.totalTokens,100);
  assert.equal(data.byMode.code.totalTokens,0);
  assert.equal(data.daily.find(d=>d.total>0)?.date,"2026-12-12");
});

test("offline inference excludes a local Magpie relay and explicitly remote endpoints", async () => {
  const {filterModelsForNetworkProfile} = await loadSharedModule("network-profile");
  const baseUrl = "http://127.0.0.1:1234/v1";
  const candidates = [
    {provider: "magpie", baseUrl},
    {provider: "renamed-relay", baseUrl, isRelay: true},
    {provider: "ollama", baseUrl: "https://remote.example.invalid"},
    {provider: "custom", baseUrl}
  ];
  assert.deepEqual(filterModelsForNetworkProfile(candidates, "offline"), [candidates[3]]);
  assert.deepEqual(filterModelsForNetworkProfile(candidates, "online"), candidates);
});

test("project usage includes older sessions even with 120 newer files from other projects", async t => {
  const { homeDir, cwd, services, sessions } = workspace(t);
  const now = new Date(2026, 11, 12, 12);
  const encoded = "--" + path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  const projectDir = path.join(sessions, encoded);
  fs.mkdirSync(projectDir);
  const file = path.join(projectDir, "local.jsonl");
  fs.writeFileSync(file, [
    { type: "session", id: "here", cwd },
    { type: "message", timestamp: now.toISOString(), message: { role: "assistant", usage: { input: 20 } } }
  ].map(v => JSON.stringify(v)).join("\n"));
  fs.utimesSync(file, 1000, 1000);
  for (let i = 0; i < 121; i++) {
    fs.writeFileSync(path.join(sessions, i + ".jsonl"), JSON.stringify({ type: "session", id: String(i), cwd:homeDir }));
  }
  const result = await getUsageSummary(cwd, 7, services, { piAgentHomeDir:homeDir, piSessionsDir:sessions, repoRoot, now, scope:"project" });
  assert.equal(result.totalTokens, 20);
  assert.equal(result.partial, false);
});

test("picker shows pinned models first, supports multi-word search and preserves slash IDs", async () => {
  const { listPickerModels, modelDisplayName } = await loadRendererLibModule("model-identity");
  const items = [
    {provider: "magpie", id: "auto/deepseek-v4", name: "DeepSeek V4 · routing group"},
    {provider: "magpie", id: "auto/glm", name: "GLM Flash · routing group"},
    {provider: "other", id: "auto/glm", name: "GLM Flash"}
  ];
  const pins = ["magpie/auto/glm"];
  assert.deepEqual(listPickerModels(items, pins, ""), [items[1], items[0], items[2]]);
  assert.deepEqual(listPickerModels(items, pins, "flash  magpie"), [items[1]]);
  assert.equal(modelDisplayName(items[1]), "GLM Flash");
  assert.equal(items[1].id, "auto/glm");
});
