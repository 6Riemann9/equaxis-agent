import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRotatingJsonlStore } from "../../packages/observability/index.mjs";
import { loadMainModule, loadRendererLibModule, repoRoot } from "./load-main.mjs";

const { getUsageSummary } = await loadMainModule("desktop-settings");
const { EquaxisServices } = await loadMainModule("equaxis-services");
const now = new Date(2026, 11, 12, 12);
const earlier = new Date(2026, 11, 11, 12);
const line = (record) => JSON.stringify(record) + "\n";

function workspace(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-usage-models-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "project");
  const sessions = path.join(home, ".equaxis", "agent", "sessions");
  const project = path.join(sessions, "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "equaxis.json"), line({
    schemaVersion: 1, observability: { storage: "workspace" }
  }));
  const services = new EquaxisServices({ repoRoot });
  const summary = (scope = "project", days = 7) => getUsageSummary(cwd, days, services, {
    repoRoot, now, scope, piAgentHomeDir: home, piSessionsDir: sessions
  });
  return { cwd, project, sessions, home, summary };
}

function usage(model, input, timestamp = now, provider = "magpie") {
  return line({ type: "message", timestamp, message: {
    role: "assistant", model, provider, usage: { input, output: 2, cacheRead: 3, cacheWrite: 4 }
  } });
}

test("usage includes older sessions beyond 120, legacy flat files and fresh data after edits", async (t) => {
  const { cwd, project, sessions, home, summary } = workspace(t);
  for (let i = 0; i < 133; i++) {
    const file = path.join(project, i + ".jsonl");
    fs.writeFileSync(file, line({ type: "session", id: "s" + i, cwd }) + usage("auto/glm", 1));
    fs.utimesSync(file, 1000, 1000);
  }
  const flat = path.join(sessions, "legacy.jsonl");
  fs.writeFileSync(flat, line({ type: "session", id: "legacy", cwd }) + usage("auto/glm", 21, now, "other"));
  fs.writeFileSync(path.join(sessions, "other.jsonl"),
    line({ type: "session", id: "other", cwd: home }) + usage("auto/glm", 31));
  const current = await summary();
  assert.equal(current.totalTokens, 1360);
  assert.equal(current.partial, false);
  assert.deepEqual(current.byModel.map(r => [r.provider, r.model, r.totalTokens]), [
    ["magpie", "auto/glm", 1330], ["other", "auto/glm", 30]
  ]);
  assert.equal(current.byModel[0].cacheReadTokens, 399);
  assert.equal((await summary("all")).totalTokens, 1400);
  fs.appendFileSync(flat, usage("auto/glm", 11));
  assert.equal((await summary()).totalTokens, 1380);
  fs.writeFileSync(flat, line({ type: "session", id: "legacy", cwd }) + usage("auto/glm", 91) + "{");
  const damaged = await summary();
  assert.equal(damaged.partial, true);
  assert.equal(damaged.totalTokens, 1430);
  fs.unlinkSync(flat);
  assert.equal((await summary()).totalTokens, 1330);
});

test("usage reconciles overlapping cumulative telemetry, model changes and unattributed entries", async (t) => {
  const { cwd, project, summary } = workspace(t);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  telemetry.append({ source: "reliability", event: "turn_end", sessionId: "mixed", timestamp: earlier.toISOString(),
    data: { mode: "chat", costUsd: 0.02, sessionUsage: { input: 12, output: 4, cacheRead: 6, cacheWrite: 8 } } });
  fs.writeFileSync(path.join(project, "mixed.jsonl"),
    line({ type: "session", id: "mixed", cwd, mode: "chat" }) +
    usage("auto/glm", 1, earlier) + usage("auto/deepseek", 11, earlier) +
    usage("auto/deepseek", 31) + usage(undefined, 3, now, null) +
    usage("older", 91, new Date(2026, 10, 22)));
  const result = await summary();
  assert.equal(result.totalTokens, 82);
  assert.equal(result.byMode.chat.totalTokens, 82);
  assert.equal(result.byMode.chat.costUsd, 0.02);
  assert.deepEqual(result.daily.slice(-2).map(r => r.total), [30, 52]);
  assert.deepEqual(result.byModel.map(r => [r.model, r.totalTokens]), [
    ["auto/deepseek", 60], [null, 12], ["auto/glm", 10]
  ]);
  assert.equal((await summary("project", 30)).totalTokens, 182);
});

test("model CSV exports all counters, escapes quotes and neutralizes spreadsheet formulas", async () => {
  const { usageModelCsv } = await loadRendererLibModule("usage-csv");
  const counters = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3,
    cacheWriteTokens: 4, totalTokens: 19, costUsd: 0.001 };
  const csv = usageModelCsv([
    { ...counters, provider: "  =1", model: 'a,"b"' },
    { ...counters, provider: null, model: null }
  ]);
  assert.equal(csv.split("\r\n")[1], '"\'  =1","a,""b""",10,2,3,4,19,0.001');
  assert.equal(csv.split("\r\n")[2], '"","",10,2,3,4,19,0.001');
});

test("usage removes historical counts from a resumed session and keeps exact log costs", async (t) => {
  const { cwd, project, summary } = workspace(t);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  telemetry.append({ source: "reliability", event: "turn_end", sessionId: "resumed", timestamp: now.toISOString(),
    data: { costUsd: 0.001, sessionUsage: { input: 19, output: 6, cacheRead: 9, cacheWrite: 12 } } });
  const recent = JSON.parse(usage("auto/glm", 7));
  recent.message.usage.cost = { total: 0.00098964 };
  fs.writeFileSync(path.join(project, "resumed.jsonl"),
    line({ type: "session", id: "resumed", cwd }) +
    usage("other", 11, new Date(2026, 10, 30)) + usage("auto/glm", 1, earlier) + line(recent));
  const weekly = await summary();
  assert.deepEqual(weekly.daily.slice(-2).map(p => p.total), [10, 16]);
  assert.equal(weekly.byMode.code.costUsd, 0.00098964);
  assert.equal(weekly.byModel[0].costUsd, weekly.byMode.code.costUsd);
  assert.equal((await summary("project", 30)).totalTokens, 46);
});

test("usage counts inherited fork messages once without merging distinct invocations at the same time", async (t) => {
  const { cwd, project, summary } = workspace(t);
  const parent = path.join(project, "parent.jsonl");
  const child = path.join(project, "child.jsonl");
  const header = (id, parentSession) => line({ type: "session", id, cwd, parentSession });
  const call = (id) => line({ ...JSON.parse(usage("auto/glm", 991)), id });
  const original = call("p1");
  fs.writeFileSync(parent, header("p") + original);
  fs.writeFileSync(child, header("c", parent) + original);
  assert.equal((await summary()).totalTokens, 1000);
  fs.appendFileSync(child, call("c1"));
  fs.writeFileSync(path.join(project, "grand.jsonl"), header("g", "c") + original + call("c1"));
  fs.writeFileSync(path.join(project, "independent.jsonl"), header("i") + original);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  telemetry.append({ event: "turn_end", sessionId: "c", timestamp: now.toISOString(),
    data: { sessionUsage: { totalTokens: 2000 } } });
  const result = await summary();
  assert.equal(result.totalTokens, 3000);
  assert.equal(result.byModel[0].totalTokens, 3000);
  assert.equal(result.partial, false);
  const legacy = path.join(project, "legacy.jsonl");
  const message = JSON.parse(usage("old", 1));
  fs.writeFileSync(legacy, header("legacy") + line(message));
  fs.writeFileSync(path.join(project, "legacy-fork.jsonl"),
    header("legacy-fork", legacy) + line(message) +
    line({ ...message, message: { ...message.message, content: "another independent call" } }));
  assert.equal((await summary()).totalTokens, 3020);
});

test("usage accounts for retained history after rewind with and without backup evidence", async (t) => {
  const { cwd, project, summary } = workspace(t);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  for (const totalTokens of [100, 160, 120]) {
    telemetry.append({ event: "turn_end", sessionId: "s", timestamp: now.toISOString(),
      data: { sessionUsage: { totalTokens }, costUsd: totalTokens / 1000 } });
  }
  const estimate = await summary();
  assert.equal(estimate.totalTokens, 180);
  assert.equal(estimate.partial, true);
  assert.equal(estimate.byMode.code.costUsd, 0.18);
  const active = path.join(project, "s.jsonl");
  const kept = line({ type: "session", id: "s", cwd }) + usage("auto/glm", 91);
  fs.writeFileSync(active, kept + usage("new", 11));
  fs.writeFileSync(active + ".rewind-turn-123.bak", kept + usage("discarded", 51));
  const result = await summary();
  assert.equal(result.totalTokens, 180);
  assert.equal(result.byMode.code.costUsd, 0.18);
  assert.equal(result.partial, false);
  assert.deepEqual(result.byModel.map(r => [r.model, r.totalTokens]), [["auto/glm", 100], ["discarded", 60], ["new", 20]]);
});

const reviewCalls = [
  { role: "critic", provider: "desk", model: "editor", valid: true,
    usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 5, cost: { total: 0.01 } } },
  { role: "challenge", provider: "lab", model: "tester", valid: false,
    usage: { input: 12, output: 8, cost: { total: 0.02 } } }
];

function review(id, customType, timestamp = now, reviews = reviewCalls) {
  return line({ type: "custom_message", id, timestamp, customType, details: { reviews } });
}

test("billed reviewers count on pass, rejection and invalid replies, unrelated or unbilled notes do not", async t => {
  const { cwd, project, summary } = workspace(t);
  fs.writeFileSync(path.join(project, "review.jsonl"),
    line({ type: "session", id: "review", cwd, mode: "cowork" }) +
    usage("main", 1) +
    review("a", "equaxis-independent-review") +
    review("b", "equaxis-double-blind") +
    review("c", "equaxis-review-incomplete", now, [...reviewCalls, { role: "critic", stop: "unavailable" }, null]) +
    review("unrelated", "other-extension") +
    review("malformed", "equaxis-review-incomplete", now, {}) +
    review("summary", "equaxis-double-blind-passed"));
  const result = await summary();
  assert.equal(result.totalTokens, 130);
  assert.equal(result.byMode.cowork.totalTokens, 130);
  assert.equal(result.daily.at(-1).cowork, 130);
  assert.deepEqual(result.byModel.map(x => [x.provider, x.model, x.totalTokens, x.costUsd]), [
    ["desk", "editor", 60, 0.03], ["lab", "tester", 60, 0.06], ["magpie", "main", 10, 0]
  ]);
  assert.equal(result.byModel[0].cacheReadTokens, 9);
  assert.equal(result.byModel[0].cacheWriteTokens, 15);
  assert.equal(result.partial, false);
});

test("review accounting preserves main counters across day boundaries, forks, rewinds and replay", async t => {
  const { cwd, project, summary } = workspace(t);
  const header = (id, parentSessionId) => line({ type: "session", id, cwd, parentSessionId });
  const first = usage("main", 91, earlier) + review("r1", "equaxis-double-blind", earlier);
  const next = review("r2", "equaxis-independent-review");
  const parent = path.join(project, "parent.jsonl");
  fs.writeFileSync(parent, header("parent") + first + next + next);
  fs.writeFileSync(path.join(project, "child.jsonl"), header("child", "parent") + first);
  const backup = path.join(project, "rewound.jsonl");
  fs.writeFileSync(backup, header("rewound") + next);
  fs.writeFileSync(backup + ".rewind-turn-123.bak", header("rewound") + next +
    review("r3", "equaxis-review-incomplete"));
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  // turn_end contains only assistant usage. Both snapshots include the first 100 tokens.
  for (const sessionId of ["parent", "child"]) {
    telemetry.append({ event: "turn_end", sessionId, timestamp: now.toISOString(),
      data: { sessionUsage: { totalTokens: 110 }, costUsd: 0.05 } });
  }
  telemetry.append({ event: "repair_review_requested", sessionId: "parent", timestamp: now.toISOString(),
    data: { phase: "equaxis-independent-review", reviews: reviewCalls } });
  const result = await summary();
  assert.deepEqual(result.daily.slice(-2).map(p => p.total), [140, 140]);
  assert.equal(result.totalTokens, 280);
  assert.equal(result.partial, false);
  assert.ok(Math.abs(result.byMode.code.costUsd - 0.22) < 1e-9);
});

test("a review trace can supply a missing session and does not mask main-session cost", async t => {
  const { cwd, project, summary } = workspace(t);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  telemetry.append({ event: "turn_end", sessionId: "s", timestamp: now.toISOString(),
    data: { sessionUsage: { totalTokens: 100 }, mode: "chat", costUsd: 0.25 } });
  telemetry.append({ event: "repair_review_requested", sessionId: "s", timestamp: now.toISOString(),
    data: { phase: "equaxis-review-incomplete", reviews: reviewCalls } });
  const totals = async () => {
    const result = await summary();
    assert.equal(result.totalTokens, 140);
    assert.equal(result.byMode.chat.totalTokens, 140);
    assert.ok(Math.abs(result.byMode.chat.costUsd - 0.28) < 1e-9);
  };
  await totals();
  fs.writeFileSync(path.join(project, "s.jsonl"), line({ type: "session", id: "s", cwd }) +
    usage("main", 91) + review("recorded", "equaxis-review-incomplete"));
  await totals();
});

test("partial review logs are supplemented once per missing model call, including on a later day", async t => {
  const { cwd, project, summary } = workspace(t);
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  fs.writeFileSync(path.join(project, "partial.jsonl"),
    line({ type: "session", id: "partial", cwd }) +
    review("a", "equaxis-double-blind", earlier, [reviewCalls[0]]));
  for (const date of [earlier, now, now]) {
    telemetry.append({ event: "repair_review_requested", sessionId: "partial", timestamp: date.toISOString(),
      data: { phase: "equaxis-double-blind", reviews: reviewCalls } });
  }
  const result = await summary();
  assert.deepEqual(result.daily.slice(-2).map(p => p.total), [40, 40]);
  assert.equal(result.totalTokens, 80);
  assert.ok(Math.abs(result.byMode.code.costUsd - 0.06) < 1e-9);
});

function reviewLedger(t) {
  const { cwd, project, summary } = workspace(t);
  const file = path.join(project, "calls.jsonl");
  fs.writeFileSync(file, line({ type: "session", id: "calls", cwd }));
  const telemetry = createRotatingJsonlStore({
    dir: path.join(cwd, ".pi", "runtime", "telemetry"), fileName: "events.jsonl"
  });
  const record = (entryId, phase, timestamp, calls = reviewCalls) =>
    fs.appendFileSync(file, review(entryId, phase, timestamp, calls));
  const trace = (phase, timestamp, calls = reviewCalls) =>
    telemetry.append({ event: "repair_review_requested", sessionId: "calls", timestamp: timestamp.toISOString(),
      data: { phase, reviews: calls } });
  return { cwd, project, summary, record, trace };
}

test("legacy review traces can cross midnight but never merge distant calls", async t => {
  const { summary, record, trace } = reviewLedger(t);
  const before = new Date(2026, 11, 11, 23, 59, 59, 999);
  const after = new Date(2026, 11, 12, 0, 0, 0, 1);
  record("a", "equaxis-independent-review", after);
  trace("equaxis-independent-review", before);
  const paired = await summary();
  assert.equal(paired.totalTokens, 40);
  assert.deepEqual(paired.daily.slice(-2).map(p => p.total), [0, 40]);
  assert.equal(paired.byMode.code.costUsd, 0.03);
  assert.equal(paired.partial, false);
  record("b", "equaxis-review-incomplete", after);
  trace("equaxis-review-incomplete", now);
  assert.equal((await summary()).totalTokens, 120);
});

test("legacy independent and blind reviews count separately even with identical timestamps and counters", async t => {
  const { summary, record, trace } = reviewLedger(t);
  record("a", "equaxis-independent-review", now);
  trace("equaxis-double-blind", now);
  const result = await summary();
  assert.equal(result.totalTokens, 80);
  assert.equal(result.byMode.code.costUsd, 0.06);
  assert.equal(result.partial, false);
});

test("a trace restores all missing prices without adding a second set of tokens", async t => {
  const { summary, record, trace } = reviewLedger(t);
  const calls = structuredClone(reviewCalls);
  for (const call of calls) delete call.usage.cost;
  record("a", "equaxis-independent-review", now, calls);
  trace("equaxis-independent-review", now);
  const result = await summary();
  assert.equal(result.totalTokens, 40);
  assert.equal(result.byMode.code.costUsd, 0.03);
  assert.equal(result.partial, false);
});

test("missing local review prices are supplemented without overwriting precise prices or mutating cached samples", async t => {
  const { summary, record, trace } = reviewLedger(t);
  const calls = structuredClone(reviewCalls);
  delete calls[0].usage.cost;
  calls[1].usage.cost.total = 0.020001;
  record("a", "equaxis-independent-review", now, calls);
  assert.equal((await summary()).byMode.code.costUsd, 0.020001);
  trace("equaxis-independent-review", now);
  const paired = await summary();
  assert.equal(paired.totalTokens, 40);
  assert.deepEqual(paired.byModel.map(r => [r.model, r.costUsd]), [["editor", 0.01], ["tester", 0.020001]]);
  assert.ok(Math.abs(paired.byMode.code.costUsd - 0.030001) < 1e-9);
  assert.equal(paired.partial, false);
});

test("per-call IDs survive archive replay, cancellation and identical simultaneous usage", async t => {
  const { cwd, project, summary, record, trace } = reviewLedger(t);
  const withIds = prefix => reviewCalls.map(call => ({ ...call, reviewId: prefix + call.role, mode: "double-blind" }));
  const calls = withIds("first");
  record("a", "equaxis-double-blind", now, calls);
  record("replayed", "equaxis-double-blind", now, calls);
  fs.writeFileSync(path.join(project, "archive.jsonl"), line({ type: "session", id: "archive", cwd }) +
    review("restored", "equaxis-double-blind", now, calls));
  trace("equaxis-double-blind", earlier, calls);
  trace("equaxis-review-incomplete", now, calls);
  assert.equal((await summary()).totalTokens, 40);
  trace("equaxis-review-incomplete", now, withIds("second"));
  trace("equaxis-review-incomplete", now, withIds("third"));
  const result = await summary();
  assert.equal(result.totalTokens, 120);
  assert.equal(result.byMode.code.costUsd, 0.09);
  assert.doesNotMatch(JSON.stringify(result), /reviewId|reviewRole|firstcritic|double-blind/);
});

for (const source of ["unpriced backup", "priced backup", "priced fork", "priced replay"]) {
  test(`${source} preserves the original review day and fills missing prices only for this scan`, async t => {
    const { cwd, project, summary, record } = reviewLedger(t);
    const calls = reviewCalls.map(call => ({ ...call, reviewId: "call-" + call.role, mode: "independent" }));
    const unpriced = structuredClone(calls);
    for (const call of unpriced) delete call.usage.cost;
    const activeHasPrice = source === "unpriced backup";
    record("first", "equaxis-independent-review", earlier, activeHasPrice ? calls : unpriced);
    const file = path.join(project, "calls.jsonl");
    const copy = review("replay", "equaxis-independent-review", now, activeHasPrice ? unpriced : calls);
    const originalSize = fs.statSync(file).size;
    const target = source === "priced fork" ? path.join(project, "child.jsonl") :
      source === "priced replay" ? file : file + ".rewind-turn-123.bak";
    if (target === file) fs.appendFileSync(file, copy);
    else fs.writeFileSync(target, line({ type: "session", cwd, ...(source === "priced fork"
      ? { id: "child", parentSessionId: "calls", mode: "chat" } : { id: "calls" }) }) + copy);

    const result = await summary();
    assert.equal(result.totalTokens, 40);
    assert.equal(result.byMode.code.costUsd, 0.03);
    assert.deepEqual(result.daily.slice(-2).map(p => p.total), [40, 0]);
    assert.equal(result.partial, false);
    if (target === file) fs.truncateSync(file, originalSize);
    else fs.unlinkSync(target);
    assert.equal((await summary()).byMode.code.costUsd, activeHasPrice ? 0.03 : 0);
  });
}
