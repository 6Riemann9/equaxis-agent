import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { createPrefixTracker, hashPrompt, longestCommonPrefixLength, stablePrefixStats } from "../src/prefix-stability.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("longestCommonPrefixLength computes byte-level stable prefix", () => {
  assert.equal(longestCommonPrefixLength("abc", "abc"), 3);
  assert.equal(longestCommonPrefixLength("abcde", "abxyz"), 2);
  assert.equal(longestCommonPrefixLength("", "abc"), 0);
  assert.equal(longestCommonPrefixLength("abc", ""), 0);
  assert.equal(longestCommonPrefixLength("abc", "abc"), 3);
  assert.equal(longestCommonPrefixLength("", ""), 0);
});

test("stablePrefixStats reports ratio of stable prefix to current prompt", () => {
  const stats = stablePrefixStats("FIXED PROMPT [dynamic-a]", "FIXED PROMPT [dynamic-b]");
  assert.equal(stats.commonPrefixLength, "FIXED PROMPT [dynamic-".length);
  assert.ok(stats.stableRatio > 0.5 && stats.stableRatio < 1);
  const identical = stablePrefixStats("same", "same");
  assert.equal(identical.stableRatio, 1);
  const unrelated = stablePrefixStats("aaaa", "bbbb");
  assert.equal(unrelated.commonPrefixLength, 0);
  assert.equal(unrelated.stableRatio, 0);
  const first = stablePrefixStats(null, "first-ever");
  assert.equal(first.commonPrefixLength, 0);
  assert.equal(first.stableRatio, 0);
});

test("prefix tracker keeps window and reports min/avg stability", () => {
  const tracker = createPrefixTracker({ windowSize: 3 });
  const a = tracker.snapshot("FIXED [task-1]");
  const b = tracker.snapshot("FIXED [task-2]");
  const c = tracker.snapshot("FIXED [task-3]");
  assert.equal(a.window, 1);
  assert.equal(b.window, 2);
  assert.equal(c.window, 3);
  assert.equal(tracker.history().length, 3);
  // window evicts oldest: 4th snapshot keeps size 3
  tracker.snapshot("COMPLETELY DIFFERENT PROMPT");
  assert.equal(tracker.history().length, 3);
  const d = tracker.snapshot("FIXED [task-4]");
  assert.equal(d.window, 3);
  assert.ok(d.minStableRatio >= 0 && d.minStableRatio <= d.avgStableRatio);
});

test("tracker treats empty prompts as zero-stability measurements, not errors", () => {
  const tracker = createPrefixTracker();
  const stats = tracker.snapshot("");
  assert.equal(stats.currLength, 0);
  assert.equal(stats.stableRatio, 0);
  assert.equal(tracker.history().length, 1);
});

test("hashPrompt fingerprints prompts for cross-session comparison", () => {
  const a = hashPrompt("same prompt content");
  const b = hashPrompt("same prompt content");
  const c = hashPrompt("different prompt content");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.match(hashPrompt(""), /^[0-9a-f]{16}$/);
});

test("prefix-stability extension includes active tool loadout digest and leaves no temp state files", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prefix-ext-"));
  const homeDir = path.join(root, ".equaxis-home");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(root);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "prefix-stability.ts")],
    root,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  let activeToolNames = ["read", "write"];
  const allTools = [
    { name: "read", description: "Read file", parameters: { type: "object" } },
    { name: "write", description: "Write file", parameters: { type: "object" } },
    { name: "bash", description: "Run shell", parameters: { type: "object" } }
  ];
  loaded.runtime.getAllTools = () => allTools;
  loaded.runtime.getActiveTools = () => activeToolNames;

  const prefixExt = loaded.extensions.find((e) => path.basename(e.path) === "prefix-stability.ts");
  assert.ok(prefixExt);

  const ctx = {
    cwd: root,
    hasUI: true,
    sessionManager: { getSessionId: () => "prefix-test-sess" },
    ui: { setStatus: () => {}, notify: () => {} }
  };

  const beforeStart = prefixExt.handlers.get("before_agent_start") ?? [];
  assert.equal(beforeStart.length, 1);

  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);
  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);

  // 动态变更工具清单，必须导致 toolManifestSha 变化及稳定比低于 1
  activeToolNames = ["read", "write", "bash"];
  await beforeStart[0]({ systemPrompt: "FIXED_SYSTEM_PROMPT" }, ctx);

  const hub = getWorkspaceTelemetryHub(root);
  const events = hub.query({ source: "prefix-stability", event: "prefix_stability" });
  assert.equal(events.length, 3);
  assert.equal(events[1].data.stableRatio, 1);
  assert.equal(events[1].data.toolCount, 2);
  assert.equal(events[2].data.toolCount, 3);
  assert.notEqual(events[1].data.toolManifestSha, events[2].data.toolManifestSha);
  assert.ok(events[2].data.stableRatio < 1);

  const stateFiles = fs.readdirSync(path.join(homeDir, ".equaxis", "projects")).flatMap((slug) =>
    fs.readdirSync(path.join(homeDir, ".equaxis", "projects", slug, "telemetry"))
  );
  assert.ok(stateFiles.includes("prefix-stability.json"));
  assert.equal(stateFiles.some((name) => name.includes(".tmp-")), false);
  for (const h of prefixExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});
