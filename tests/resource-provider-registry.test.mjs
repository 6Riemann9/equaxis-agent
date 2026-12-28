import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultResourceProviderRegistry, ResourceProviderRegistry } from "../src/resource-provider-registry.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-resource-registry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("resolves registered agent resources with evidence and audit trace", async () => {
  const events = [];
  const registry = new ResourceProviderRegistry({ trace: (event, data) => events.push({ event, data }) });
  registry.register("agent", {
    read: async (resource) => ({ text: `agent:${resource.segments.join("/")}`, metadata: { source: "unit" } })
  }, { authorities: ["equaxis"] });

  const result = await registry.read("agent://equaxis/session/current");
  assert.equal(result.text, "agent:session/current");
  assert.equal(result.metadata.source, "unit");
  assert.equal(result.evidence[0].uri, "agent://equaxis/session/current");
  assert.equal(events.at(-1).event, "resource_read");
});

test("denies unknown schemes and unapproved authorities", async () => {
  const registry = new ResourceProviderRegistry();
  registry.register("history", { read: async () => ({ text: "history" }) }, { authorities: ["local"] });

  await assert.rejects(() => registry.read("memory://equaxis/general/item"), /no provider registered/);
  await assert.rejects(() => registry.read("history://remote/session-1"), /authority not allowed/);
});

test("reads artifact resources without allowing workspace escape", async (t) => {
  const root = workspace(t);
  const artifactRoot = path.join(root, ".pi", "runtime", "artifacts");
  fs.mkdirSync(path.join(artifactRoot, "reports"), { recursive: true });
  fs.writeFileSync(path.join(artifactRoot, "reports", "summary.txt"), "artifact summary", "utf8");

  const registry = createDefaultResourceProviderRegistry({ projectRoot: root, artifactRoot: ".pi/runtime/artifacts" });
  const result = await registry.read("artifact://reports/summary.txt");
  assert.equal(result.text, "artifact summary");
  assert.equal(result.metadata.bytes, 16);

  await assert.rejects(() => registry.read("artifact://../outside.txt"), /must stay inside artifact root/);
});

test("resolves named runtime artifacts", async (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, ".pi", "runtime", "protocols"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "runtime", "protocols", "traces.jsonl"), "protocol trace\n", "utf8");
  fs.mkdirSync(path.join(root, ".pi", "runtime"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "runtime", "release-manifest.json"), "{\"ok\":true}\n", "utf8");

  const registry = createDefaultResourceProviderRegistry({ projectRoot: root });
  assert.equal((await registry.read("artifact://protocols/traces")).text, "protocol trace\n");
  assert.equal((await registry.read("artifact://release/manifest")).metadata.path, ".pi/runtime/release-manifest.json");
});

test("default registry resolves in-memory agent and history providers", async () => {
  const registry = createDefaultResourceProviderRegistry({
    agentResources: { "agent://equaxis/status": { text: "ready" } },
    historyResources: { "history://local/run-1": "completed" }
  });
  assert.equal((await registry.read("agent://equaxis/status")).text, "ready");
  assert.equal((await registry.read("history://local/run-1")).text, "completed");
});

test("AT-CLI-02 回归：内置 equaxis://health 只读提供方返回规范健康 JSON 且 CLI resources read 退出 0", async (t) => {
  const isoHome = workspace(t);
  const env = {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    EQUAXIS_HOME: isoHome,
    EQUAXIS_E2E_HOME: isoHome,
    NO_COLOR: "1"
  };

  const registry = createDefaultResourceProviderRegistry({ projectRoot: repoRoot, cwd: repoRoot, env });
  const health = await registry.read("equaxis://health");
  assert.equal(health.scheme, "equaxis");
  assert.equal(health.authority, "health");
  assert.equal(health.metadata.contentType, "application/json");
  assert.equal(health.metadata.resource, "health");
  const parsed = JSON.parse(health.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, "healthy");
  assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 7);
  assert.equal(parsed.nodeVersion, process.versions.node);

  const versionRes = await registry.read("equaxis://version");
  assert.equal(JSON.parse(versionRes.text).name, "equaxis");

  await assert.rejects(() => registry.read("equaxis://nonexistent"), /equaxis resource not found/);

  // 真实 CLI 子进程端到端验证（文本 JSON 与 --json 信封模式均须退出 0）
  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const plainCli = spawnSync(process.execPath, [cliPath, "resources", "read", "equaxis://health"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(plainCli.status, 0, plainCli.stderr);
  const plainPayload = JSON.parse(plainCli.stdout);
  assert.equal(plainPayload.ok, true);
  assert.equal(plainPayload.status, "healthy");

  const jsonCli = spawnSync(process.execPath, [cliPath, "resources", "read", "equaxis://health", "--json"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(jsonCli.status, 0, jsonCli.stderr);
  const envelope = JSON.parse(jsonCli.stdout);
  assert.equal(envelope.uri, "equaxis://health");
  assert.equal(envelope.scheme, "equaxis");
  assert.equal(envelope.data.ok, true);
});
