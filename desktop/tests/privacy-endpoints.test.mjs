import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { EquaxisServices } = await loadMainModule("equaxis-services");
const { getPrivacyOverview } = await loadMainModule("desktop-settings");

function workspace(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-endpoints-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cwd = path.join(homeDir, "project");
  const agent = path.join(homeDir, ".equaxis", "agent");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(cwd);
  const services = new EquaxisServices({ repoRoot });
  const opts = { homeDir, repoRoot, env: {}, activeModel: { provider: "magpie", id: "auto/selected" } };
  const write = (rel, obj) => fs.writeFileSync(path.join(homeDir, ".equaxis", rel), JSON.stringify(obj));
  return { cwd, services, write, privacy: () => getPrivacyOverview(cwd, services, opts) };
}

test("privacy and harness expose only the OTLP origin", async t => {
  const { cwd, services, privacy } = workspace(t);
  const key = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = "https://name:hidden@events.example:8080/private/path?secret=removed#fragment";
  const expected = "https://events.example:8080";
  assert.equal((await services.harnessSnapshot(cwd)).observability.otlpEndpoint, expected);
  const overview = await privacy();
  assert.equal(overview.otlpEndpoint, expected);
  assert.equal(overview.otlpEnabled, true);
  assert.doesNotMatch(JSON.stringify(overview), /hidden|private\/path|secret=removed|fragment/);
  process.env[key] = "file:///private/path";
  // Harness snapshots are cached per workspace.
  assert.equal((await workspace(t).privacy()).otlpEndpoint, undefined);
});

test("privacy matches the registered Magpie endpoint and model override without returning secrets", async t => {
  const { write, privacy } = workspace(t);
  const model = { id: "auto/selected" };
  const provider = { baseUrl: "https://old.example/v1", models: [model] };
  write("agent/models.json", { providers: { magpie: provider } });
  const config = {
    baseUrl: "http://127.0.0.1:3425/v1", apiKey: "${MAGPIE_API_KEY}", models: [model]
  };
  write("magpie.json", config);
  const relay = await privacy();
  assert.equal(relay.endpointHost, "127.0.0.1:3425");
  assert.equal(relay.isLocalRelay, true);
  assert.equal(relay.endpointConflict, true);
  assert.doesNotMatch(JSON.stringify(relay), /MAGPIE_API_KEY|old\.example/);
  write("magpie.json", { ...config, models: [{ ...model, baseUrl: "https://route.example/private?token=removed" }] });
  const remote = await privacy();
  assert.equal(remote.endpointUrl, "https://route.example");
  assert.equal(remote.isLocalRelay, false);
  write("magpie.json", { ...config, baseUrl: "https://old.example/v1/" });
  assert.ok(!(await privacy()).endpointConflict);
  write("magpie.json", { ...config, models: [{ id: "" }] });
  assert.equal((await privacy()).endpointHost, "old.example");
  write("agent/models.json", { providers: { magpie: { ...provider,
    models: [{ ...model, baseUrl: "https://model.example/v1" }]
  } } });
  assert.equal((await privacy()).endpointHost, "model.example");
});

test("offline enforcement and both model catalogs use each model's effective endpoint", async t => {
  const { cwd, write } = workspace(t);
  const homeDir = path.dirname(cwd);
  const provider = "local-workstation";
  const local = "http://127.0.0.1:11434/v1";
  const cloud = "https://relay.example/v1";
  const entries = [
    { id: "inherited" }, { id: "auto/remote", baseUrl: cloud }, { id: "auto/local", baseUrl: local },
    { id: "auto/private", baseUrl: "https://name:hidden@relay.example/private/path?token=secret" }
  ];
  write("agent/models.json", { providers: {
    [provider]: { baseUrl: local, models: entries },
    shared: { baseUrl: cloud, models: entries },
    magpie: { baseUrl: local, models: entries }
  } });
  const { getModelsConfigSnapshot } = await loadMainModule("model-config-service");
  const { modelsListOperation } = await loadMainModule("agent-bridge/catalog-helpers");
  const { assertOfflineModels } = await loadMainModule("model-endpoints");
  const { availableModels } = await getModelsConfigSnapshot(cwd, { repoRoot, homeDir, env: {} });
  const listed = await modelsListOperation({ repoRoot, piAgentHomeDir: homeDir, runtimes: new Map() }, { cwd });
  for (const models of [availableModels, listed]) {
    const endpoint = (p, id) => models.find(m => m.provider === p && m.id === id)?.baseUrl;
    assert.equal(endpoint(provider, "inherited"), local);
    assert.equal(endpoint(provider, "auto/remote"), cloud);
    assert.equal(endpoint(provider, "auto/private"), "https://relay.example");
    assert.equal(endpoint("shared", "auto/local"), local);
  }
  const allowed = [{ provider, model: "inherited" }, { provider: "shared", model: "auto/local" }];
  assert.doesNotThrow(() => assertOfflineModels(allowed, homeDir));
  for (const target of [
    { provider, model: "auto/remote" }, { provider: "shared", model: "inherited" },
    { provider: "magpie", model: "auto/local" }, { provider: "local-unknown", model: "x" },
    { provider, model: "" }
  ]) assert.throws(() => assertOfflineModels([...allowed, target], homeDir), /ERR_OFFLINE_PROFILE/);
  write("magpie.json", { baseUrl: local, defaultProvider: provider, models: entries, apiKey: "${MAGPIE_API_KEY}" });
  assert.throws(() => assertOfflineModels(allowed, homeDir), /ERR_OFFLINE_PROFILE/);
  const renamed = await getModelsConfigSnapshot(cwd, { repoRoot, homeDir, env: {} });
  assert.equal(renamed.availableModels.find(m => m.provider === provider && m.id === "inherited").isRelay, true);
});
