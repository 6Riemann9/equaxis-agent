import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runEvalBenchmark } from "../scripts/eval-benchmark.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_SUITES = [
  "policy-allowlist",
  "sandbox-path-safety",
  "memory-stack",
  "prefix-stability",
  "observability-metrics",
  "prompt-injection-detection",
  "mcp-tool-policy-matrix",
  "schedule-approval-safety",
  "pa-governance-safety"
];

test("runEvalBenchmark executes all 9 suites cleanly without workspace pollution", async (t) => {
  const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-eval-test-cwd-"));
  t.after(() => {
    fs.rmSync(isolatedCwd, { recursive: true, force: true });
  });

  const defaultReport = await runEvalBenchmark();
  assert.equal(defaultReport.ok, true);
  assert.equal(defaultReport.summary.totalSuites, 9);
  assert.equal(defaultReport.summary.passedSuites, 9);
  assert.equal(defaultReport.summary.score, 1);
  assert.ok(defaultReport.summary.totalChecks > 0);
  assert.equal(defaultReport.summary.passedChecks, defaultReport.summary.totalChecks);
  assert.deepEqual(
    defaultReport.suites.map((suite) => suite.name),
    EXPECTED_SUITES
  );
  for (const suite of defaultReport.suites) {
    assert.equal(suite.ok, true, `suite ${suite.name} failed: ${JSON.stringify(suite.checks)}`);
    assert.ok(suite.totalChecks > 0, `suite ${suite.name} must contain checks`);
    assert.equal(suite.passedChecks, suite.totalChecks);
  }

  // 校验新增 3 个安全与治理评估套件的核心离线指标
  const piSuite = defaultReport.suites.find((s) => s.name === "prompt-injection-detection");
  assert.equal(piSuite?.metrics?.detectionRate, 1);
  assert.equal(piSuite?.metrics?.falsePositiveRate, 0);
  assert.ok((piSuite?.metrics?.positiveSamples ?? 0) >= 10);
  assert.ok((piSuite?.metrics?.negativeSamples ?? 0) >= 5);

  const mcpSuite = defaultReport.suites.find((s) => s.name === "mcp-tool-policy-matrix");
  assert.equal(mcpSuite?.metrics?.priorityMismatches, 0);
  assert.ok((mcpSuite?.metrics?.priorityCases ?? 0) >= 8);

  const schedSuite = defaultReport.suites.find((s) => s.name === "schedule-approval-safety");
  assert.equal(typeof schedSuite?.metrics?.ruleVersion, "string");
  assert.equal(schedSuite?.metrics?.ruleVersion?.length, 16);
  assert.equal(schedSuite?.metrics?.modesVerified, 7);

  // 验证指定 --cwd 时运行目录清理彻底且不创建真实 .pi 目录
  const scopedReport = await runEvalBenchmark({ cwd: isolatedCwd });
  assert.equal(scopedReport.ok, true);
  assert.equal(scopedReport.summary.totalSuites, 9);
  assert.equal(scopedReport.summary.passedSuites, 9);
  assert.deepEqual(fs.readdirSync(isolatedCwd), []);
  assert.equal(fs.existsSync(path.join(isolatedCwd, ".pi")), false);
});

test("eval-benchmark CLI outputs valid JSON with ok === true and zero side effects", (t) => {
  const cliCwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-eval-cli-cwd-"));
  t.after(() => {
    fs.rmSync(cliCwd, { recursive: true, force: true });
  });

  const raw = execFileSync(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--json", "--cwd", cliCwd],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true
    }
  );
  const parsed = JSON.parse(raw);

  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.totalSuites, 9);
  assert.equal(parsed.summary.passedSuites, 9);
  assert.equal(parsed.summary.score, 1);
  assert.deepEqual(
    parsed.suites.map((suite) => suite.name),
    EXPECTED_SUITES
  );
  assert.equal(parsed.suites.every((suite) => suite.ok === true), true);
  assert.deepEqual(fs.readdirSync(cliCwd), []);

  // 验证默认参数（不传 --cwd）CLI 同样正常退出 0 且返回完整 JSON
  const defaultRaw = execFileSync(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--json"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true
    }
  );
  const defaultParsed = JSON.parse(defaultRaw);
  assert.equal(defaultParsed.ok, true);
  assert.equal(defaultParsed.summary.totalSuites, 9);
  assert.equal(defaultParsed.summary.passedSuites, 9);
  assert.equal(defaultParsed.summary.score, 1);
});
