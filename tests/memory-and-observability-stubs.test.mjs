import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createNullMemoryPort } from "#memory";
import {
  createBasicRuntimeChecks,
  createDoctorRegistry,
  createMemoryTelemetrySink,
  formatDoctorReport,
  redactSensitiveValue
} from "#observability";

test("createNullMemoryPort satisfies MemoryPort contract with zero disk writes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-null-mem-"));
  const memDir = path.join(root, "mem-store");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const port = createNullMemoryPort({ rootDir: memDir });
  assert.equal(port.backend, "unconfigured");
  assert.equal(port.ready, false);

  const status = port.status();
  assert.equal(status.ok, true);
  assert.equal(status.backend, "unconfigured");
  assert.equal(status.totalMemories, 0);

  assert.deepEqual(await port.recall("hello"), []);
  assert.deepEqual(await port.search("hello"), []);
  assert.deepEqual(await port.remember({ content: "fact" }), {
    ok: false,
    stored: false,
    reason: "memory_not_configured"
  });
  assert.deepEqual(await port.graphSnapshot(), { nodes: [], edges: [] });
  assert.equal(await port.queryEntity("Equaxis"), null);
  await port.dispose();

  assert.equal(fs.existsSync(memDir), false, "NullMemoryPort must never create directories on disk");
});

test("redactSensitiveValue strips secrets, Bearer headers, and handles circular structures", () => {
  const cyclic = { name: "ctx", apiKey: "raw-secret-123" };
  cyclic.self = cyclic;

  const redacted = redactSensitiveValue({
    bearer: "Authorization: Bearer abcdef1234567890",
    sk: "using sk-proj-abcdef1234567890xyz",
    gh: "token ghp_abcdef1234567890xyz",
    envLine: "DEEPSEEK_API_KEY=secret_value_123",
    nested: { password: "pw", safe: "ok" },
    cyclic
  });

  const json = JSON.stringify(redacted);
  assert.doesNotMatch(json, /raw-secret-123/);
  assert.doesNotMatch(json, /abcdef1234567890/);
  assert.doesNotMatch(json, /secret_value_123/);
  assert.equal(redacted.nested.password, "[REDACTED]");
  assert.equal(redacted.nested.safe, "ok");
  assert.equal(redacted.cyclic.self, "[CIRCULAR]");
});

test("createMemoryTelemetrySink buffers bounded events, filters queries, and isolates broken subscribers", () => {
  const sink = createMemoryTelemetrySink({ maxEvents: 3 });
  const received = [];
  const unsub = sink.subscribe((e) => received.push(e.event));
  sink.subscribe(() => {
    throw new Error("subscriber failure must not break emit");
  });

  sink.emit({ source: "a", event: "e1", level: "info", data: { token: "hidden" } });
  sink.emit({ source: "a", event: "e2", level: "warn", sessionId: "s1" });
  sink.emit({ source: "b", event: "e3", level: "error", sessionId: "s2" });
  sink.emit({ source: "a", event: "e4", level: "info", sessionId: "s1" });

  assert.deepEqual(received, ["e1", "e2", "e3", "e4"]);
  unsub();
  sink.emit({ source: "a", event: "e5" });
  assert.equal(received.length, 4);

  const stats = sink.stats();
  assert.equal(stats.totalEmitted, 5);
  assert.equal(stats.buffered, 3);
  assert.equal(stats.errorCount, 1);

  assert.deepEqual(sink.query({ source: "a", sessionId: "s1" }).map((e) => e.event), ["e4"]);
  assert.deepEqual(sink.query().map((e) => e.event), ["e3", "e4", "e5"]);
  sink.clear();
  assert.equal(sink.query().length, 0);
});

test("createDoctorRegistry runs sync and async probes, isolates failures, and formats reports", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-doc-reg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const reg = createDoctorRegistry();
  for (const probe of createBasicRuntimeChecks()) {
    reg.register(probe.id, probe.name, probe.checkFn, probe.category);
  }
  reg.register("throws-probe", "Throwing Probe", () => {
    throw new Error("boom");
  });
  reg.register("ok-probe", "Custom Probe", () => ({ ok: true, detail: "healthy" }));

  assert.equal(reg.list().length, 4);
  const syncReport = reg.runAll({ projectRoot: root, cwd: root, nodeVersion: "22.19.0" });
  assert.equal(syncReport.ok, false);
  assert.equal(syncReport.checks.find((c) => c.id === "throws-probe")?.detail, "boom");
  assert.equal(syncReport.checks.find((c) => c.id === "node-version")?.ok, true);

  reg.unregister("throws-probe");
  reg.register("async-probe", "Async Probe", async () => ({ ok: true, detail: "async-ok" }));

  const asyncErrReport = reg.runAll({ projectRoot: root, cwd: root, nodeVersion: "22.19.0" });
  assert.equal(asyncErrReport.checks.find((c) => c.id === "async-probe")?.ok, false);

  const asyncReport = await reg.runAllAsync({ projectRoot: root, cwd: root, nodeVersion: "22.19.0" });
  assert.equal(asyncReport.ok, true);

  const formatted = formatDoctorReport(asyncReport);
  assert.match(formatted, /Equaxis doctor/);
  assert.match(formatted, /PASS  Async Probe: async-ok/);
  assert.match(formatted, /READY$/);
});

test("doctor keeps warnings non-blocking and gives failures precedence", async () => {
  const registry = createDoctorRegistry();
  registry.register("optional", "Optional", () => ({ ok: true, warning: true, detail: "unavailable" }));
  registry.register("normal", "Normal", () => true);
  for (const report of [registry.runAll(), await registry.runAllAsync()]) {
    assert.equal(report.ok, true);
    assert.equal(report.checks[0].warning, true);
    assert.equal("warning" in report.checks[1], false);
    assert.match(formatDoctorReport(report), /WARN  Optional: unavailable[\s\S]+READY WITH WARNINGS \(1\)$/);
  }
  registry.register("broken", "Broken", () => ({ ok: false, warning: true, detail: "blocked" }));
  const failed = registry.runAll();
  assert.equal(failed.ok, false);
  assert.equal("warning" in failed.checks[2], false);
  assert.match(formatDoctorReport(failed), /FAIL  Broken: blocked[\s\S]+NOT READY$/);
});
