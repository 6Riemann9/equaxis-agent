import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  createExtensionRuntimeServices,
  EXTENSION_RUNTIME_SERVICES_VERSION,
  getExtensionTelemetrySink,
  getWorkspaceTelemetryHub,
  resetTelemetryHubs
} from "../src/extension-runtime-services.mjs";

function context() {
  return {
    hasUI: true,
    sessionManager: { getSessionId: () => "runtime-service-test" },
    ui: {
      notifications: [],
      statuses: new Map(),
      notify(message, level) { this.notifications.push({ message, level }); },
      setStatus(key, value) { this.statuses.set(key, value); }
    }
  };
}

test("provides shared config, in-memory telemetry, diagnostics and status services", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-runtime-services-"));
  const homeDir = path.join(root, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const services = createExtensionRuntimeServices({
    cwd: root,
    extensionId: "test-extension",
    homeDir
  });
  const ctx = context();

  assert.equal(services.version, EXTENSION_RUNTIME_SERVICES_VERSION);
  assert.equal(services.config.schemaVersion, 1);
  services.status.set(ctx, "test", "ready");
  services.diagnostics.notify(ctx, "diagnostic", "warning");
  services.trace.record(ctx, "test_event", { ok: true, apiKey: "secret-should-redact" });

  assert.equal(ctx.ui.statuses.get("test"), "ready");
  assert.deepEqual(ctx.ui.notifications, [{ message: "diagnostic", level: "warning" }]);

  const events = services.telemetry.query({ source: "test-extension", event: "test_event" });
  assert.equal(events.length, 1);
  assert.equal(events[0].data.ok, true);
  assert.equal(events[0].data.apiKey, "[REDACTED]");
  assert.equal(services.telemetry.stats().totalEmitted, 1);
  assert.equal(fs.existsSync(path.join(root, ".pi", "runtime", "traces.jsonl")), false);
});

test("reconfigures services for a replacement session workspace without writing trace files", async (t) => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-runtime-first-"));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-runtime-second-"));
  const homeDir = path.join(first, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  });
  const services = createExtensionRuntimeServices({
    cwd: first,
    extensionId: "test-extension",
    homeDir
  });
  services.configure(second);
  assert.equal(services.paths.workspace, path.resolve(second));
  services.trace.record(context(), "replacement_session");
  assert.equal(services.telemetry.query({ event: "replacement_session" }).length, 1);
  assert.equal(fs.existsSync(path.join(first, ".pi", "runtime", "traces.jsonl")), false);
  assert.equal(fs.existsSync(path.join(second, ".pi", "runtime", "traces.jsonl")), false);
});

test("extensions in the same workspace share one TelemetryHub and observe cross-extension events", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-runtime-shared-"));
  const homeDir = path.join(root, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const extA = createExtensionRuntimeServices({
    cwd: root,
    extensionId: "ext-a",
    homeDir
  });
  const extB = createExtensionRuntimeServices({
    cwd: root,
    extensionId: "ext-b",
    homeDir
  });

  assert.equal(extA.hub, extB.hub);
  assert.equal(getWorkspaceTelemetryHub(root), extA.hub);

  const seenByB = [];
  const unsub = extB.telemetry.subscribe((env) => seenByB.push(`${env.source}:${env.event}`));

  const sinkA = getExtensionTelemetrySink("ext-a", root);
  assert.ok(sinkA);
  sinkA.emit({ event: "shared_ping", kind: "custom", data: { step: 1 } });
  extA.trace.record(context(), "shared_pong", { ok: true });

  unsub();
  assert.deepEqual(seenByB, ["ext-a:shared_ping", "ext-a:shared_pong"]);
  assert.equal(extB.telemetry.query({ source: "ext-a" }).length, 2);
});

test("TelemetryHub keys by optionsFingerprint, ref-counts dispose(), and evicts LRU entries", async (t) => {
  const root1 = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-ref-1-"));
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-ref-2-"));
  const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-ref-3-"));
  const homeDir = path.join(root1, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(root1, { recursive: true, force: true });
    fs.rmSync(root2, { recursive: true, force: true });
    fs.rmSync(root3, { recursive: true, force: true });
  });

  // 不同 optionsFingerprint 即使同一 cwd 也不锁死首次配置
  const persisted = createExtensionRuntimeServices({ cwd: root1, extensionId: "ext-persist", homeDir, persist: true });
  const memoryOnly = createExtensionRuntimeServices({ cwd: root1, extensionId: "ext-mem", homeDir, persist: false });
  assert.notEqual(persisted.hub, memoryOnly.hub);
  await memoryOnly.dispose();
  await persisted.dispose();

  // 共享引用计数：一个扩展 dispose 不应提前销毁另一个扩展的 hub，归零时才彻底清理
  const ext1 = createExtensionRuntimeServices({ cwd: root1, extensionId: "ext-1", homeDir, maxCachedHubs: 2 });
  const ext2 = createExtensionRuntimeServices({ cwd: root1, extensionId: "ext-2", homeDir, maxCachedHubs: 2 });
  assert.equal(ext1.hub, ext2.hub);

  await ext1.dispose();
  assert.equal(getWorkspaceTelemetryHub(root1), ext2.hub, "hub must remain active while ext2 still holds a reference");

  await ext2.dispose();
  assert.equal(getWorkspaceTelemetryHub(root1), null, "hub must be disposed once all references release");

  // LRU 上限（maxCachedHubs=2）：访问 3 个独立工作区时淘汰最久未使用的第一个
  const w1 = createExtensionRuntimeServices({ cwd: root1, extensionId: "lru-1", homeDir, maxCachedHubs: 2 });
  const w2 = createExtensionRuntimeServices({ cwd: root2, extensionId: "lru-2", homeDir, maxCachedHubs: 2 });
  assert.ok(getWorkspaceTelemetryHub(root1));
  assert.ok(getWorkspaceTelemetryHub(root2));
  const w3 = createExtensionRuntimeServices({ cwd: root3, extensionId: "lru-3", homeDir, maxCachedHubs: 2 });
  assert.equal(getWorkspaceTelemetryHub(root1), null, "LRU oldest hub must be evicted when exceeding maxCachedHubs");
  assert.ok(getWorkspaceTelemetryHub(root2));
  assert.ok(getWorkspaceTelemetryHub(root3));
  await w1.dispose();
  await w2.dispose();
  await w3.dispose();
});

test("record() strips lifted envelope keys from data and defaults persistMinLevel to info", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-hygiene-"));
  const homeDir = path.join(root, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const svcDefault = createExtensionRuntimeServices({ cwd: root, extensionId: "hygiene", homeDir });
  svcDefault.trace.record(context("sess-hyg"), "debug_probe", {
    level: "debug",
    kind: "tool",
    status: "ok",
    durationMs: 12,
    target: "read",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    parentSpanId: "c".repeat(16),
    sessionId: "sess-hyg",
    toolName: "read",
    note: "kept-in-data"
  });
  svcDefault.trace.record(context("sess-hyg"), "tool_result", {
    level: "info",
    kind: "tool",
    status: "ok",
    durationMs: 25,
    target: "read",
    traceId: "a".repeat(32),
    spanId: "d".repeat(16),
    parentSpanId: "c".repeat(16),
    sessionId: "sess-hyg",
    toolName: "read"
  });

  const inMem = svcDefault.telemetry.query();
  assert.equal(inMem.length, 2, "debug + info events must both exist in in-memory ring buffer");
  const diskLines = fs
    .readFileSync(svcDefault.paths.telemetryFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(diskLines.length, 1, "default persistMinLevel=info must skip persisting debug noise to events.jsonl");
  assert.equal(diskLines[0].event, "tool_result");
  assert.equal(diskLines[0].durationMs, 25);
  assert.equal(diskLines[0].status, "ok");
  for (const lifted of ["level", "kind", "status", "durationMs", "target", "traceId", "spanId", "parentSpanId", "sessionId"]) {
    assert.equal(Object.hasOwn(diskLines[0].data, lifted), false, `data must not duplicate lifted envelope key ${lifted}`);
  }
  assert.equal(diskLines[0].data.toolName, "read");
  await svcDefault.dispose();

  // persistMinLevel="debug" 允许按需放行 debug 落盘且生成独立指纹 Hub
  const rootDbg = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-dbg-"));
  t.after(() => fs.rmSync(rootDbg, { recursive: true, force: true }));
  const svcDebug = createExtensionRuntimeServices({
    cwd: rootDbg,
    extensionId: "hygiene-dbg",
    homeDir,
    persistMinLevel: "debug"
  });
  svcDebug.trace.record(context("sess-dbg"), "debug_probe", { level: "debug", step: 1 });
  const dbgLines = fs
    .readFileSync(svcDebug.paths.telemetryFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(dbgLines.length, 1);
  await svcDebug.dispose();
});
