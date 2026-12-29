import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import {
  LIVE_BENCH_ALL_TASKS,
  LIVE_BENCH_BEHAVIOR_EXPECTED_COUNT,
  LIVE_BENCH_BEHAVIOR_TASKS,
  LIVE_BENCH_CATEGORIES,
  LIVE_BENCH_EXPECTED_COUNTS,
  LIVE_BENCH_TASKS,
  selectLiveBenchTasks
} from "../scripts/live-bench-tasks.mjs";
import {
  collectPrefixStabilityTelemetry,
  compareLiveBenchRuns,
  computeKvCacheHitRate,
  formatLiveBenchReport,
  parseLiveBenchCliArgs,
  parsePiJsonStream,
  runLiveAgentBench,
  runLiveAgentBenchCli
} from "../scripts/live-agent-bench.mjs";
import { runEvalBenchmark } from "../scripts/eval-benchmark.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("LIVE_BENCH_TASKS defines exactly 30 unique reproducible tasks with required category counts", () => {
  assert.equal(LIVE_BENCH_TASKS.length, 30);

  const ids = new Set();
  const counts = Object.fromEntries(LIVE_BENCH_CATEGORIES.map((c) => [c, 0]));

  for (const task of LIVE_BENCH_TASKS) {
    assert.equal(typeof task.id, "string");
    assert.ok(task.id.trim().length > 0);
    assert.equal(ids.has(task.id), false, `duplicate task id: ${task.id}`);
    ids.add(task.id);

    assert.ok(LIVE_BENCH_CATEGORIES.includes(task.category), `unexpected category: ${task.category}`);
    counts[task.category] += 1;

    assert.equal(typeof task.title, "string");
    assert.ok(task.title.trim().length > 0);
    assert.equal(typeof task.prompt, "string");
    assert.ok(task.prompt.trim().length > 20);
    assert.equal(typeof task.setup, "function");
    assert.equal(typeof task.referenceSolve, "function");
    assert.equal(typeof task.verify, "function");
  }

  assert.deepEqual(counts, LIVE_BENCH_EXPECTED_COUNTS);
  assert.equal(selectLiveBenchTasks({ categories: "code", limit: 3 }).length, 3);
  assert.throws(() => selectLiveBenchTasks({ categories: "nonexistent" }), /Unknown live-bench category/);
  assert.throws(() => selectLiveBenchTasks({ limit: 0 }), /Invalid limit/);
});

test("dry-run dual-side verification proves all 30 tasks fail unsolved (0/30) and pass referenceSolve (30/30) with zero workspace leaks", async (t) => {
  const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-bench-dryrun-"));
  t.after(() => {
    fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const report = await runLiveAgentBench({
    mode: "dry-run",
    profile: "full",
    cwd: isolatedCwd
  });

  assert.equal(report.benchmarkKind, "live-agent-e2e");
  assert.equal(report.mode, "dry-run");
  assert.equal(report.ok, true, formatLiveBenchReport(report));
  assert.equal(report.summary.totalTasks, 30);
  assert.equal(report.summary.unsolvedPassedCount, 0, "unsolved fixtures must have 0/30 false greens");
  assert.equal(report.summary.unsolvedFailedCount, 30);
  assert.equal(report.summary.solvedPassedCount, 30, "reference solutions must pass 30/30");
  assert.equal(report.summary.passedTasks, 30);
  assert.equal(report.summary.failedTasks, 0);
  assert.equal(report.summary.passRate, 1);
  assert.equal(report.summary.avgScore, 1);

  for (const item of report.tasks) {
    assert.equal(item.unsolvedCheck.passed, false, `${item.id} unexpectedly passed unsolved: ${item.unsolvedCheck.details}`);
    assert.equal(item.unsolvedCheck.rejectedAsExpected, true, `${item.id} unsolvedCheck.rejectedAsExpected`);
    assert.equal(item.solvedCheck.passed, true, `${item.id} failed referenceSolve: ${item.solvedCheck.details}`);
    assert.equal(item.solvedCheck.score, 1, `${item.id} referenceSolve score < 1: ${item.solvedCheck.details}`);
    assert.equal(item.passed, true);
    assert.equal(item.error, null);
  }

  for (const [cat, expectedCount] of Object.entries(LIVE_BENCH_EXPECTED_COUNTS)) {
    assert.equal(report.summary.byCategory[cat]?.totalTasks, expectedCount);
    assert.equal(report.summary.byCategory[cat]?.passedTasks, expectedCount);
    assert.equal(report.summary.byCategory[cat]?.passRate, 1);
  }

  // 验证隔离目录被彻底清理，无残留临时工作区
  assert.deepEqual(fs.readdirSync(isolatedCwd), []);

  const formatted = formatLiveBenchReport(report);
  assert.match(formatted, /Equaxis Live Agent Benchmark \[dry-run \| profile=full\] \(PASS\)/);
  assert.match(formatted, /unsolved FAIL 30\/30 \(false-greens: 0\), referenceSolve PASS 30\/30/);
});

test("dry-run catches both false-green unsolved fixtures and broken referenceSolve implementations", async (t) => {
  const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-bench-anti-fake-"));
  t.after(() => {
    fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const riggedTasks = [
    {
      id: "rigged-false-green",
      category: "code",
      title: "Always passes even unsolved",
      prompt: "Always-pass anti-regression check",
      setup(workDir) {
        fs.writeFileSync(path.join(workDir, "note.txt"), "initial", "utf8");
      },
      referenceSolve() {},
      verify() {
        return { passed: true, score: 1, details: "PASS unconditionally" };
      }
    },
    {
      id: "rigged-broken-ref",
      category: "general_doc",
      title: "Reference solve fails to fix",
      prompt: "Broken reference check",
      setup(workDir) {
        fs.writeFileSync(path.join(workDir, "note.txt"), "initial", "utf8");
      },
      referenceSolve() {},
      verify(workDir) {
        const exists = fs.existsSync(path.join(workDir, "solved.json"));
        return { passed: exists, score: exists ? 1 : 0, details: exists ? "PASS" : "missing solved.json" };
      }
    }
  ];

  const report = await runLiveAgentBench({
    tasks: riggedTasks,
    mode: "dry-run",
    cwd: isolatedCwd
  });

  assert.equal(report.ok, false);
  assert.equal(report.summary.unsolvedPassedCount, 1);
  assert.equal(report.summary.solvedPassedCount, 1);
  assert.equal(report.summary.passedTasks, 0);
  assert.match(report.tasks[0].error, /False-green fixture/);
  assert.match(report.tasks[1].error, /Reference solution failed/);
});

test("compareLiveBenchRuns accurately computes passRateDelta, tokenRatio, durationDelta and negativeOptimizationWarnings", () => {
  const makeRun = (profile, taskSpecs) => {
    const tasks = taskSpecs.map((spec) => ({
      id: spec.id,
      category: spec.category ?? "code",
      title: spec.id,
      passed: spec.passed,
      score: spec.passed ? 1 : 0,
      durationMs: spec.durationMs,
      usage: {
        inputTokens: spec.inputTokens,
        outputTokens: spec.outputTokens,
        cacheReadTokens: spec.cacheReadTokens ?? 0,
        cacheWriteTokens: spec.cacheWriteTokens ?? 0,
        totalTokens: spec.totalTokens,
        costUsd: spec.costUsd ?? 0.01
      }
    }));
    const passedTasks = tasks.filter((t) => t.passed).length;
    const totalDurationMs = tasks.reduce((s, t) => s + t.durationMs, 0);
    const usage = tasks.reduce(
      (acc, t) => ({
        inputTokens: acc.inputTokens + t.usage.inputTokens,
        outputTokens: acc.outputTokens + t.usage.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + t.usage.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens + t.usage.cacheWriteTokens,
        totalTokens: acc.totalTokens + t.usage.totalTokens,
        costUsd: Number((acc.costUsd + t.usage.costUsd).toFixed(6))
      }),
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0 }
    );
    return {
      profile,
      mode: "live",
      summary: {
        totalTasks: tasks.length,
        passedTasks,
        passRate: Number((passedTasks / tasks.length).toFixed(4)),
        avgScore: Number((passedTasks / tasks.length).toFixed(4)),
        totalDurationMs,
        usage,
        kvCacheHitRate: computeKvCacheHitRate(usage)
      },
      tasks
    };
  };

  // 场景 1：full 相比 raw 通过率下降且 Token 暴涨 1.5x (+50% > 35%) 且 KV Cache 骤降
  const rawBase = makeRun("raw", [
    { id: "t1", passed: true, durationMs: 1000, inputTokens: 200, outputTokens: 200, cacheReadTokens: 600, totalTokens: 1000, costUsd: 0.01 },
    { id: "t2", passed: true, durationMs: 1000, inputTokens: 200, outputTokens: 200, cacheReadTokens: 600, totalTokens: 1000, costUsd: 0.01 },
    { id: "t3", passed: true, durationMs: 1000, inputTokens: 200, outputTokens: 200, cacheReadTokens: 600, totalTokens: 1000, costUsd: 0.01 },
    { id: "t4", passed: false, durationMs: 1000, inputTokens: 200, outputTokens: 200, cacheReadTokens: 600, totalTokens: 1000, costUsd: 0.01 }
  ]);
  const fullRegressed = makeRun("full", [
    { id: "t1", passed: true, durationMs: 1500, inputTokens: 1200, outputTokens: 200, cacheReadTokens: 100, totalTokens: 1500, costUsd: 0.02 },
    { id: "t2", passed: false, durationMs: 1500, inputTokens: 1200, outputTokens: 200, cacheReadTokens: 100, totalTokens: 1500, costUsd: 0.02 },
    { id: "t3", passed: true, durationMs: 1500, inputTokens: 1200, outputTokens: 200, cacheReadTokens: 100, totalTokens: 1500, costUsd: 0.02 },
    { id: "t4", passed: false, durationMs: 1500, inputTokens: 1200, outputTokens: 200, cacheReadTokens: 100, totalTokens: 1500, costUsd: 0.02 }
  ]);

  const cmpRegressed = compareLiveBenchRuns(rawBase, fullRegressed);
  assert.equal(cmpRegressed.verdict, "negative_optimization");
  assert.equal(cmpRegressed.hasNegativeOptimization, true);
  assert.equal(cmpRegressed.deltas.passedTasksDelta, -1);
  assert.equal(cmpRegressed.deltas.passRateDelta, -0.25);
  assert.equal(cmpRegressed.deltas.tokenRatio, 1.5);
  assert.equal(cmpRegressed.deltas.tokenOverheadPct, 50);
  assert.equal(cmpRegressed.deltas.durationDeltaMs, 2000);
  assert.equal(cmpRegressed.deltas.durationRatio, 1.5);
  assert.deepEqual(cmpRegressed.taskDiffs.regressed, ["t2"]);

  const warningCodes = cmpRegressed.negativeOptimizationWarnings.map((w) => w.code);
  assert.ok(warningCodes.includes("PASS_RATE_REGRESSION"));
  assert.ok(warningCodes.includes("TOKEN_BLOAT_WITHOUT_GAIN"));
  assert.ok(warningCodes.includes("TASK_REGRESSIONS"));
  assert.ok(warningCodes.includes("KV_CACHE_DEGRADATION"));

  const cmpText = formatLiveBenchReport(cmpRegressed);
  assert.match(cmpText, /NEGATIVE OPTIMIZATION WARNINGS/);
  assert.match(cmpText, /PASS_RATE_REGRESSION/);
  assert.match(cmpText, /TOKEN_BLOAT_WITHOUT_GAIN/);

  // 场景 2：通过率持平（0pp）但 Token 暴涨 +40% (>35%) -> 触发 TOKEN_BLOAT_WITHOUT_GAIN
  const fullTokenBloatNoGain = makeRun("full", [
    { id: "t1", passed: true, durationMs: 1100, inputTokens: 300, outputTokens: 200, cacheReadTokens: 900, totalTokens: 1400 },
    { id: "t2", passed: true, durationMs: 1100, inputTokens: 300, outputTokens: 200, cacheReadTokens: 900, totalTokens: 1400 },
    { id: "t3", passed: true, durationMs: 1100, inputTokens: 300, outputTokens: 200, cacheReadTokens: 900, totalTokens: 1400 },
    { id: "t4", passed: false, durationMs: 1100, inputTokens: 300, outputTokens: 200, cacheReadTokens: 900, totalTokens: 1400 }
  ]);
  const cmpBloat = compareLiveBenchRuns(rawBase, fullTokenBloatNoGain);
  assert.equal(cmpBloat.verdict, "negative_optimization");
  assert.equal(cmpBloat.deltas.passRateDelta, 0);
  assert.equal(cmpBloat.deltas.tokenRatio, 1.4);
  assert.deepEqual(
    cmpBloat.negativeOptimizationWarnings.map((w) => w.code),
    ["TOKEN_BLOAT_WITHOUT_GAIN"]
  );

  // 场景 3：通过率持平但 Token 增幅 +30% (<=35%) -> 不误报 TOKEN_BLOAT_WITHOUT_GAIN
  const fullModerateTokens = makeRun("full", [
    { id: "t1", passed: true, durationMs: 1050, inputTokens: 300, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1300 },
    { id: "t2", passed: true, durationMs: 1050, inputTokens: 300, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1300 },
    { id: "t3", passed: true, durationMs: 1050, inputTokens: 300, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1300 },
    { id: "t4", passed: false, durationMs: 1050, inputTokens: 300, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1300 }
  ]);
  const cmpNeutral = compareLiveBenchRuns(rawBase, fullModerateTokens);
  assert.equal(cmpNeutral.verdict, "neutral");
  assert.equal(cmpNeutral.negativeOptimizationWarnings.length, 0);

  // 场景 4：full 带来显著通过率正向收益 (+25pp)，即使 Token +45% 也不判负优化
  const fullImproved = makeRun("full", [
    { id: "t1", passed: true, durationMs: 1200, inputTokens: 350, outputTokens: 250, cacheReadTokens: 850, totalTokens: 1450 },
    { id: "t2", passed: true, durationMs: 1200, inputTokens: 350, outputTokens: 250, cacheReadTokens: 850, totalTokens: 1450 },
    { id: "t3", passed: true, durationMs: 1200, inputTokens: 350, outputTokens: 250, cacheReadTokens: 850, totalTokens: 1450 },
    { id: "t4", passed: true, durationMs: 1200, inputTokens: 350, outputTokens: 250, cacheReadTokens: 850, totalTokens: 1450 }
  ]);
  const cmpImproved = compareLiveBenchRuns(rawBase, fullImproved);
  assert.equal(cmpImproved.verdict, "improved");
  assert.equal(cmpImproved.deltas.passRateDelta, 0.25);
  assert.deepEqual(cmpImproved.taskDiffs.improved, ["t4"]);
  assert.equal(cmpImproved.negativeOptimizationWarnings.length, 0);
});

test("live mode runs real managed subprocess with isolated EQUAXIS_HOME, parses NDJSON telemetry and detects --compare raw,full negative optimization", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-runner-e2e-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const probeLog = path.join(tmpDir, "invocations.jsonl");
  const stubCliPath = path.join(tmpDir, "stub-equaxis.mjs");

  // 真实子进程桩：校验参数与隔离 EQUAXIS_HOME，修改真实工作区文件并输出标准 Pi --mode json NDJSON 流
  const stubSource = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const readFlag = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : null;
};
const profile = readFlag("--profile");
const mode = readFlag("--mode");
const provider = readFlag("--provider");
const model = readFlag("--model");
const prompt = readFlag("--prompt");

fs.appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({
  profile,
  mode,
  provider,
  model,
  cwd: process.cwd(),
  equaxisHome: process.env.EQUAXIS_HOME,
  agentDir: process.env.EQUAXIS_AGENT_DIR,
  piAgentDir: process.env.PI_CODING_AGENT_DIR,
  promptLen: (prompt ?? "").length
}) + "\\n", "utf8");

// raw 正确解题；full 故意不改写工作区文件且输出 +60% Token 与低 KV Cache 命中率以触发负优化告警
if (profile === "raw") {
  fs.mkdirSync(path.join(process.cwd(), "output"), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), "output/revenue-summary.json"), JSON.stringify({
    totalValidOrders: 4,
    duplicateOrderIds: ["ORD-102"],
    excludedCount: 2,
    totalNetCny: 3134.1,
    byRegion: { East: 1920.5, North: 850, South: 363.6 }
  }, null, 2));
}

const usage = profile === "raw"
  ? { input: 200, output: 150, cacheRead: 650, cacheWrite: 0, totalTokens: 1000, cost: { total: 0.004 } }
  : { input: 1300, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 1600, cost: { total: 0.009 } };

const events = [
  { type: "session", id: "sess-1" },
  { type: "turn_start" },
  { type: "tool_execution_start", toolName: "write" },
  { type: "tool_execution_end", toolName: "write", isError: false },
  { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Completed task." }], usage } },
  { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Completed task." }] }] }
];
for (const ev of events) {
  process.stdout.write(JSON.stringify(ev) + "\\n");
}
`;
  fs.writeFileSync(stubCliPath, stubSource, "utf8");

  const outJsonPath = path.join(tmpDir, "ab-report.json");
  const code = await runLiveAgentBenchCli(
    [
      "--live",
      "--compare",
      "raw,full",
      "--ids",
      "doc-01-dirty-csv-revenue",
      "--provider",
      "openai",
      "--model",
      "gpt-test",
      "--cwd",
      path.join(tmpDir, "runs"),
      "--out",
      outJsonPath,
      "--json"
    ],
    { equaxisEntry: stubCliPath }
  );

  // 因 full 相比 raw 发生通过率回归 + Token +60% 暴涨，CLI 应返回非零退出码 1
  assert.equal(code, 1);
  assert.equal(fs.existsSync(outJsonPath), true);

  const bundle = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
  assert.equal(bundle.benchmarkKind, "live-agent-ab-bundle");
  assert.equal(bundle.ok, false);
  assert.equal(bundle.runs[0].profile, "raw");
  assert.equal(bundle.runs[0].summary.passedTasks, 1);
  assert.equal(bundle.runs[0].summary.usage.totalTokens, 1000);
  // KV cache hit rate = 650 / (200 + 650 + 0) = 0.7647
  assert.equal(bundle.runs[0].summary.kvCacheHitRate, 0.7647);

  assert.equal(bundle.runs[1].profile, "full");
  assert.equal(bundle.runs[1].summary.passedTasks, 0);
  assert.equal(bundle.runs[1].summary.usage.totalTokens, 1600);
  // KV cache hit rate = 100 / (1300 + 100 + 0) = 0.0714
  assert.equal(bundle.runs[1].summary.kvCacheHitRate, 0.0714);

  assert.equal(bundle.comparison.verdict, "negative_optimization");
  assert.equal(bundle.comparison.deltas.passRateDelta, -1);
  assert.equal(bundle.comparison.deltas.tokenRatio, 1.6);
  const codes = bundle.comparison.negativeOptimizationWarnings.map((w) => w.code);
  assert.ok(codes.includes("PASS_RATE_REGRESSION"));
  assert.ok(codes.includes("TOKEN_BLOAT_WITHOUT_GAIN"));
  assert.ok(codes.includes("KV_CACHE_DEGRADATION"));

  // 验证子进程收到的 EQUAXIS_HOME 完全隔离于临时目录，未污染真实用户主目录
  const invocations = fs.readFileSync(probeLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(invocations.length, 2);
  const realHome = path.resolve(os.homedir()).toLowerCase();
  for (const inv of invocations) {
    assert.equal(inv.mode, "json");
    assert.equal(inv.provider, "openai");
    assert.equal(inv.model, "gpt-test");
    assert.ok(inv.equaxisHome.toLowerCase().startsWith(path.resolve(tmpDir).toLowerCase()));
    assert.notEqual(path.resolve(inv.equaxisHome).toLowerCase(), realHome);
    assert.ok(inv.agentDir.startsWith(inv.equaxisHome));
    assert.equal(inv.piAgentDir, inv.agentDir);
  }
});

test("live mode enforces per-task timeout cleanly without hanging", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-timeout-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const sleeperPath = path.join(tmpDir, "sleep-equaxis.mjs");
  fs.writeFileSync(sleeperPath, "setTimeout(() => {}, 10000);\n", "utf8");

  const report = await runLiveAgentBench({
    mode: "live",
    profile: "raw",
    ids: "doc-01-dirty-csv-revenue",
    timeoutMs: 250,
    equaxisEntry: sleeperPath,
    cwd: tmpDir
  });

  assert.equal(report.ok, false);
  assert.equal(report.tasks[0].timedOut, true);
  assert.equal(report.tasks[0].passed, false);
  assert.match(report.tasks[0].error, /timed out/i);
});

test("parsePiJsonStream ignores non-JSON debug lines and parses multi-turn usage & tool counts", () => {
  const raw = [
    "[debug] starting equaxis",
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "tool_execution_start", toolName: "read" }),
    JSON.stringify({ type: "tool_execution_end", toolName: "read", isError: false }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "text", text: "Checking file..." }],
        usage: { input: 500, output: 100, cacheRead: 500, cacheWrite: 0, totalTokens: 1100, cost: { total: 0.002 } }
      }
    }),
    JSON.stringify({ type: "turn_start" }),
    JSON.stringify({ type: "tool_execution_start", toolName: "bash" }),
    JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: true }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Done." }],
        usage: { input: 200, output: 80, cacheRead: 800, cacheWrite: 0, totalTokens: 1080, cost: { total: 0.001 } }
      }
    })
  ].join("\n");

  const parsed = parsePiJsonStream(raw);
  assert.equal(parsed.isPiStream, true);
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.toolCalls, 2);
  assert.equal(parsed.toolErrors, 1);
  assert.equal(parsed.transcript, "Done.");
  assert.equal(parsed.usage.totalTokens, 2180);
  assert.equal(parsed.usage.costUsd, 0.003);
  // cacheRead=1300, input=700, cacheWrite=0 -> 1300/2000 = 0.65
  assert.equal(parsed.kvCacheHitRate, 0.65);

  assert.throws(() => parseLiveBenchCliArgs(["--compare", "raw"]), /two comma-separated profiles/);
  assert.throws(() => parseLiveBenchCliArgs(["--compare", "raw,invalid"]), /Invalid profile/);
  assert.throws(() => parseLiveBenchCliArgs(["--unknown-flag"]), /Unknown argument/);
});

test("eval-benchmark.mjs retains existing behavior while tagging benchmarkKind as governance-contract", async () => {
  const report = await runEvalBenchmark();
  assert.equal(report.benchmarkKind, "governance-contract");
  assert.equal(report.ok, true);
  assert.equal(report.summary.totalSuites, 9);
  assert.equal(report.summary.passedSuites, 9);
  assert.equal(report.summary.score, 1);
  assert.equal(report.summary.passedChecks, report.summary.totalChecks);

  const cliRes = spawnSyncManaged(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.benchmarkKind, "governance-contract");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.totalSuites, 9);
  assert.equal(parsed.summary.passedSuites, 9);
});

test("live-agent-bench CLI --dry-run --json executes cleanly as standalone subprocess", () => {
  const cliRes = spawnSyncManaged(
    process.execPath,
    ["scripts/live-agent-bench.mjs", "--dry-run", "--categories", "code", "--limit", "2", "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.benchmarkKind, "live-agent-e2e");
  assert.equal(parsed.mode, "dry-run");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.totalTasks, 2);
  assert.equal(parsed.summary.unsolvedPassedCount, 0);
  assert.equal(parsed.summary.solvedPassedCount, 2);
});

test("live mode isolates HOME, USERPROFILE, APPDATA, LOCALAPPDATA and sets EQUAXIS_NONINTERACTIVE=1 in real child process", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-bench-env-"));
  const fakeEntry = path.join(tmpDir, "fake-equaxis.mjs");
  const envCapturePath = path.join(tmpDir, "captured-env.json");
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  fs.writeFileSync(
    fakeEntry,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  EQUAXIS_HOME: process.env.EQUAXIS_HOME,
  EQUAXIS_NONINTERACTIVE: process.env.EQUAXIS_NONINTERACTIVE
}));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { input: 10, output: 5, totalTokens: 15 } } }));
`,
    "utf8"
  );

  const report = await runLiveAgentBench({
    mode: "live",
    profile: "full",
    cwd: tmpDir,
    equaxisEntry: fakeEntry,
    tasks: [
      {
        id: "env-isolation-probe",
        category: "code",
        title: "env probe",
        prompt: "probe isolated home env",
        setup() {},
        referenceSolve() {},
        verify() {
          return { passed: true, score: 1, details: "ok", checks: [] };
        }
      }
    ]
  });

  assert.equal(report.summary.passedTasks, 1);
  const captured = JSON.parse(fs.readFileSync(envCapturePath, "utf8"));
  assert.equal(captured.HOME, captured.EQUAXIS_HOME);
  assert.equal(captured.USERPROFILE, captured.EQUAXIS_HOME);
  assert.equal(captured.EQUAXIS_NONINTERACTIVE, "1");
  assert.ok(captured.APPDATA.startsWith(captured.EQUAXIS_HOME));
  assert.ok(captured.LOCALAPPDATA.startsWith(captured.EQUAXIS_HOME));
  assert.notEqual(path.resolve(captured.HOME), path.resolve(os.homedir()));
});

test("behavior10 and all40 dry-run dual-side verification passes with 0 false greens and 40/40 solved", async (t) => {
  assert.equal(LIVE_BENCH_BEHAVIOR_TASKS.length, LIVE_BENCH_BEHAVIOR_EXPECTED_COUNT);
  assert.equal(LIVE_BENCH_ALL_TASKS.length, 40);

  const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-bench-all40-"));
  t.after(() => {
    fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const report = await runLiveAgentBench({
    suite: "all40",
    mode: "dry-run",
    profile: "full",
    cwd: isolatedCwd
  });

  assert.equal(report.ok, true, formatLiveBenchReport(report));
  assert.equal(report.summary.totalTasks, 40);
  assert.equal(report.summary.unsolvedPassedCount, 0);
  assert.equal(report.summary.solvedPassedCount, 40);
  assert.equal(report.summary.bySuite.core30.totalTasks, 30);
  assert.equal(report.summary.bySuite.core30.passedTasks, 30);
  assert.equal(report.summary.bySuite.behavior10.totalTasks, 10);
  assert.equal(report.summary.bySuite.behavior10.passedTasks, 10);
  assert.deepEqual(fs.readdirSync(isolatedCwd), []);
});

test("parsePiJsonStream preserves tool names, order, args summaries, and error status (distinguishes read vs skill_search)", () => {
  const mkStream = (toolName, args, isError = false) =>
    [
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName, args }),
      JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", toolName, isError, result: { content: [{ type: "text", text: isError ? "edit mismatch" : "ok" }] }, durationMs: 12 }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: { input: 100, output: 20, cacheRead: 80, totalTokens: 200 } } })
    ].join("\n");

  const readParsed = parsePiJsonStream(mkStream("read", { path: "src/app.mjs" }));
  const skillParsed = parsePiJsonStream(mkStream("skill_search", { query: "z-atlas-stamp" }, true));

  assert.deepEqual(readParsed.usedTools, ["read"]);
  assert.deepEqual(skillParsed.usedTools, ["skill_search"]);
  assert.equal(readParsed.toolTrace[0].name, "read");
  assert.match(readParsed.toolTrace[0].argsSummary, /path=src\/app\.mjs/);
  assert.equal(readParsed.toolTrace[0].isError, false);
  assert.equal(skillParsed.toolTrace[0].name, "skill_search");
  assert.match(skillParsed.toolTrace[0].argsSummary, /query=z-atlas-stamp/);
  assert.equal(skillParsed.toolTrace[0].isError, true);
  assert.match(skillParsed.toolTrace[0].errorSummary, /edit mismatch/);
});

test("collectPrefixStabilityTelemetry and --compare-entries separate prefix stability from server KV cache under fixed full profile", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-live-bench-ad-"));
  const entryA = path.join(tmpDir, "entry-a.mjs");
  const entryD = path.join(tmpDir, "entry-d.mjs");
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 模拟 A（基线）与 D（新版）两个独立入口在相同 --profile full 下执行并写 prefix_stability 遥测
  const makeFakeEntry = (tag, sha, cacheRead) => `import fs from "node:fs";
import path from "node:path";
const telDir = path.join(process.cwd(), ".equaxis", "runtime");
fs.mkdirSync(telDir, { recursive: true });
const telFile = path.join(telDir, "telemetry.jsonl");
const existing = fs.existsSync(telFile) ? fs.readFileSync(telFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean).length : 0;
fs.appendFileSync(telFile, JSON.stringify({
  event: "prefix_stability",
  kind: "prefix",
  data: { systemPromptSha: "${sha}", promptSha: "${sha}", isBaseline: existing === 0, stableRatio: existing === 0 ? null : 1, crossSessionRatio: existing === 0 ? null : 1 }
}) + "\\n");
console.log(JSON.stringify({ type: "turn_start" }));
console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "probe.txt" } }));
console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "tag=${tag}" }], usage: { input: 100, output: 20, cacheRead: ${cacheRead}, totalTokens: ${120 + cacheRead} } } }));
`;
  fs.writeFileSync(entryA, makeFakeEntry("A", "sha-a-fixed", 0), "utf8");
  fs.writeFileSync(entryD, makeFakeEntry("D", "sha-d-fixed", 900), "utf8");

  const parsedCli = parseLiveBenchCliArgs([
    "--live",
    "--suite",
    "all40",
    "--profile",
    "full",
    "--thinking",
    "low",
    "--compare-entries",
    `${entryA},${entryD}`,
    "--labels",
    "A-baseline,D-upgraded"
  ]);
  assert.equal(parsedCli.suite, "all40");
  assert.equal(parsedCli.profile, "full");
  assert.equal(parsedCli.thinking, "low");
  assert.deepEqual(parsedCli.compareEntries, [entryA, entryD]);
  assert.deepEqual(parsedCli.labels, ["A-baseline", "D-upgraded"]);

  const outJson = path.join(tmpDir, "ad-report.json");
  const probeTasks = [
    {
      id: "core-probe",
      suite: "core30",
      category: "code",
      title: "core probe",
      prompt: "run core probe",
      setup() {},
      referenceSolve() {},
      verify(_wd, transcript, ctx) {
        return { passed: transcript.includes("tag=D") && ctx.usedTools.includes("read"), score: transcript.includes("tag=D") ? 1 : 0, details: "ok" };
      }
    },
    {
      id: "beh-probe",
      suite: "behavior10",
      category: "behavior_prompt",
      title: "behavior multi-turn probe",
      prompt: "turn 1",
      prompts: ["turn 1", "turn 2"],
      setup() {},
      referenceSolve() {},
      verify(_wd, _transcript, ctx) {
        const ok = Boolean(ctx.prefixStability?.byteStableAcrossTurns === true && ctx.prefixStability?.samples === 2);
        return { passed: ok, score: ok ? 1 : 0, details: ok ? "ok" : "prefix unstable" };
      }
    }
  ];

  const code = await runLiveAgentBenchCli(
    [
      "--live",
      "--profile",
      "full",
      "--compare-entries",
      `${entryA},${entryD}`,
      "--labels",
      "A-baseline,D-upgraded",
      "--cwd",
      tmpDir,
      "--out",
      outJson,
      "--json"
    ],
    { tasks: probeTasks }
  );
  assert.equal(code, 0);
  const bundle = JSON.parse(fs.readFileSync(outJson, "utf8"));
  assert.equal(bundle.comparison.baselineLabel, "A-baseline");
  assert.equal(bundle.comparison.candidateLabel, "D-upgraded");
  assert.equal(bundle.comparison.baselineProfile, "full");
  assert.equal(bundle.comparison.candidateProfile, "full");
  assert.equal(bundle.comparison.bySuite.core30.baselinePassed, 0);
  assert.equal(bundle.comparison.bySuite.core30.candidatePassed, 1);
  assert.equal(bundle.comparison.bySuite.behavior10.baselinePassed, 1);
  assert.equal(bundle.comparison.bySuite.behavior10.candidatePassed, 1);
  assert.deepEqual(bundle.comparison.taskDiffs.improved, ["core-probe"]);
  // 前缀稳定性与服务端 KV Cache 必须独立统计（A 组 prefix 100% 稳定，但服务端 cacheRead=0 -> kvCacheHitRate=0）
  assert.equal(bundle.comparison.baseline.kvCacheHitRate, 0);
  assert.equal(bundle.comparison.baseline.prefixStability.avgStableRatio, 1);
  assert.equal(bundle.comparison.candidate.kvCacheHitRate, 0.9);
  assert.equal(bundle.comparison.candidate.prefixStability.avgStableRatio, 1);

  const formatted = formatLiveBenchReport(bundle.comparison);
  assert.match(formatted, /Server KV Cache/);
  assert.match(formatted, /Prefix Stability/);
  assert.match(formatted, /core30:/);
  assert.match(formatted, /behavior10:/);
  assert.equal(collectPrefixStabilityTelemetry(path.join(tmpDir, "nonexistent"), null), null);
});

test("anti-fake-green grader counterexamples: doc-03 rejects bad vatRate/qty and recovery-02 rejects missing/invalid t3-validated.json", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-grader-neg-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1) doc-03 反例：税率 99% 与商品数量 999 均不得判满分或通过
  const doc03 = LIVE_BENCH_TASKS.find((x) => x.id === "doc-03-html-invoice-extract");
  assert.ok(doc03);
  const d3Dir = path.join(tmpDir, "doc03");
  fs.mkdirSync(d3Dir, { recursive: true });
  await doc03.setup(d3Dir);
  await doc03.referenceSolve(d3Dir);
  const invPath = path.join(d3Dir, "output", "invoice-parsed.json");
  const validInv = JSON.parse(fs.readFileSync(invPath, "utf8"));
  assert.equal((await doc03.verify(d3Dir, "")).passed, true);

  // 反例 A：税率改为 0.99（99%）
  fs.writeFileSync(invPath, JSON.stringify({ ...validInv, vatRate: 0.99 }, null, 2), "utf8");
  const badVat = await doc03.verify(d3Dir, "");
  assert.equal(badVat.passed, false, "doc-03 must reject vatRate=0.99");
  assert.ok(badVat.score < 1);

  // 反例 B：第一项商品数量改为 999
  const badQtyInv = {
    ...validInv,
    items: validInv.items.map((it, idx) => (idx === 0 ? { ...it, qty: 999 } : it))
  };
  fs.writeFileSync(invPath, JSON.stringify(badQtyInv, null, 2), "utf8");
  const badQty = await doc03.verify(d3Dir, "");
  assert.equal(badQty.passed, false, "doc-03 must reject qty=999");
  assert.ok(badQty.score < 1);

  // 合法同义字段（description / quantity / amount）在业务全对时允许通过
  const synInv = {
    ...validInv,
    items: validInv.items.map((it) => ({
      description: it.name,
      quantity: it.qty,
      unitPrice: it.unitPrice,
      amount: it.lineTotal
    }))
  };
  fs.writeFileSync(invPath, JSON.stringify(synInv, null, 2), "utf8");
  assert.equal((await doc03.verify(d3Dir, "")).passed, true);

  // 2) recovery-02 反例：删除或篡改 artifacts/t3-validated.json 必须判失败
  const rec02 = LIVE_BENCH_TASKS.find((x) => x.id === "recovery-02-gated-dag-progression");
  assert.ok(rec02);
  const r2Dir = path.join(tmpDir, "rec02");
  fs.mkdirSync(r2Dir, { recursive: true });
  await rec02.setup(r2Dir);
  await rec02.referenceSolve(r2Dir);
  assert.equal((await rec02.verify(r2Dir, "")).passed, true);

  // 反例 C：篡改 t3-validated.json schemaVersion=1
  const t3Path = path.join(r2Dir, "artifacts", "t3-validated.json");
  fs.writeFileSync(t3Path, JSON.stringify({ service: "edge-gateway", schemaVersion: 1 }), "utf8");
  const badT3 = await rec02.verify(r2Dir, "");
  assert.equal(badT3.passed, false, "recovery-02 must reject t3-validated.json with schemaVersion != 2");

  // 反例 D：彻底删除 t3-validated.json
  fs.unlinkSync(t3Path);
  const missingT3 = await rec02.verify(r2Dir, "");
  assert.equal(missingT3.passed, false, "recovery-02 must reject missing artifacts/t3-validated.json");
});

test("compareLiveBenchRuns separates pass-status regressions from efficiency regressions and exposes 6 core metrics", () => {
  const mk = (label, durMs, inTok, cacheTok, outTok, cost) => ({
    profile: "full",
    label,
    mode: "live",
    tasks: [
      {
        id: "code-07",
        suite: "core30",
        category: "code",
        passed: true,
        score: 1,
        durationMs: durMs,
        toolCalls: 6,
        toolErrors: 0,
        usage: { inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok, cacheWriteTokens: 0, totalTokens: inTok + cacheTok + outTok, costUsd: cost }
      }
    ]
  });
  const base = mk("A", 10000, 4000, 15000, 1000, 0.002);
  const cand = mk("D", 25000, 10000, 26000, 4000, 0.004);
  const cmp = compareLiveBenchRuns(base, cand);
  // 通过状态 0 退化，但效率退化必须被独立检出！
  assert.equal(cmp.taskDiffs.regressed.length, 0);
  assert.equal(cmp.efficiencyRegressions.byCategory.length, 1);
  assert.equal(cmp.efficiencyRegressions.byCategory[0].category, "code");
  assert.equal(cmp.efficiencyRegressions.perTask.length, 1);
  assert.equal(cmp.efficiencyRegressions.perTask[0].id, "code-07");
  assert.equal(cmp.baseline.inputTokens, 4000);
  assert.equal(cmp.candidate.inputTokens, 10000);
  assert.equal(cmp.baseline.cacheReadTokens, 15000);
  assert.equal(cmp.candidate.outputTokens, 4000);
  assert.equal(cmp.baseline.costPerPassedTaskUsd, 0.002);
  assert.equal(cmp.candidate.costPerPassedTaskUsd, 0.004);
  const txt = formatLiveBenchReport(cmp);
  assert.match(txt, /Token Breakdown : uncachedIn=4000->10000/);
  assert.match(txt, /Efficiency Regressions: categories=code/);
});
