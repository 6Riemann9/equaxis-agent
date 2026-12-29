import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_BASELINE_PATH,
  compareEvalAgainstBaseline,
  formatBaselineComparisonTable,
  runEvalBenchmark
} from "../scripts/eval-benchmark.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("real eval:bench --baseline passes and prints comparison table for all 9 suites", () => {
  assert.equal(fs.existsSync(DEFAULT_BASELINE_PATH), true);

  const baselineJson = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
  for (const [suiteName, entry] of Object.entries(baselineJson.suites)) {
    for (const key of ["caseCount", "passed", "failed", "FP", "FN", "precision", "recall"]) {
      assert.equal(typeof entry[key], "number", `${suiteName}.${key} must be a number`);
    }
  }

  const output = execFileSync(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--baseline"],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.match(output, /Baseline Comparison \(PASS\)/);
  assert.match(output, /policy-allowlist/);
  assert.match(output, /prompt-injection-detection/);
  assert.match(output, /schedule-approval-safety/);
  assert.match(output, /pa-governance-safety/);
});

test("--update-baseline and --baseline <path> round-trip and detect baseline metric regressions", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-eval-baseline-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const tmpBaseline = path.join(tmpDir, "eval-baseline.json");
  execFileSync(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--update-baseline", tmpBaseline],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.equal(fs.existsSync(tmpBaseline), true);

  const passJson = JSON.parse(
    execFileSync(
      process.execPath,
      ["scripts/eval-benchmark.mjs", "--baseline", tmpBaseline, "--json"],
      { cwd: repoRoot, encoding: "utf8", windowsHide: true }
    )
  );
  assert.equal(passJson.ok, true);
  assert.equal(passJson.baseline.ok, true);

  // 将临时基线的 caseCount 抬高，模拟当前运行 caseCount 减少的场景
  const mutatedBaseline = JSON.parse(fs.readFileSync(tmpBaseline, "utf8"));
  mutatedBaseline.suites["policy-allowlist"].caseCount += 5;
  fs.writeFileSync(tmpBaseline, JSON.stringify(mutatedBaseline, null, 2), "utf8");

  const failRun = spawnSync(
    process.execPath,
    ["scripts/eval-benchmark.mjs", "--baseline", tmpBaseline],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(failRun.status, 0);
  assert.match(failRun.stdout, /Baseline Comparison \(REGRESSION\)/);
  assert.match(failRun.stdout, /policy-allowlist.*FAIL \(caseCount/);
});

test("compareEvalAgainstBaseline flags FP/FN increase and precision/recall drop", async () => {
  const report = await runEvalBenchmark();
  const degraded = structuredClone(report);
  const piSuite = degraded.suites.find((s) => s.name === "prompt-injection-detection");
  assert.ok(piSuite);
  piSuite.stats.FP += 1;
  piSuite.stats.FN += 1;
  piSuite.stats.failed += 2;
  piSuite.stats.passed = Math.max(0, piSuite.stats.passed - 2);
  piSuite.stats.precision = 0.92;
  piSuite.stats.recall = 0.92;
  piSuite.ok = false;

  const comparison = compareEvalAgainstBaseline(degraded, DEFAULT_BASELINE_PATH);
  assert.equal(comparison.ok, false);
  const row = comparison.rows.find((r) => r.suite === "prompt-injection-detection");
  assert.equal(row?.ok, false);
  assert.ok(row?.reasons.some((r) => r.startsWith("FP ")));
  assert.ok(row?.reasons.some((r) => r.startsWith("FN ")));
  assert.ok(row?.reasons.some((r) => r.startsWith("precision ")));
  assert.ok(row?.reasons.some((r) => r.startsWith("recall ")));

  const table = formatBaselineComparisonTable(comparison);
  assert.match(table, /REGRESSION/);
  assert.match(table, /prompt-injection-detection.*FAIL/);
});

test("relaxing an active security rule causes --baseline to exit non-zero and print regression table", () => {
  // 在子进程内存中通过 node:module registerHooks 放宽一条 prompt-injection 检测规则，零磁盘副作用
  const scriptUrl = pathToFileURL(path.join(repoRoot, "scripts", "eval-benchmark.mjs")).href;
  const driver = `
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, nextLoad) {
        const res = nextLoad(url, context);
        if (url.endsWith("/packages/protocol/prompt-injection.mjs") && res.source) {
          const text = typeof res.source === "string"
            ? res.source
            : Buffer.from(res.source).toString("utf8");
          return {
            ...res,
            source: text.replace(
              'ruleId: "instruction_override_en"',
              'ruleId: "instruction_override_en_disabled"'
            )
          };
        }
        return res;
      }
    });
    const { runEvalBenchmarkCli } = await import(${JSON.stringify(scriptUrl)});
    const code = await runEvalBenchmarkCli(["--baseline"]);
    process.exit(code);
  `;

  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", driver],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(child.status, 0, `expected non-zero exit when rule relaxed; stdout=${child.stdout} stderr=${child.stderr}`);
  assert.match(child.stdout, /Baseline Comparison \(REGRESSION\)/);
  assert.match(child.stdout, /prompt-injection-detection.*FAIL \(FN 0->1, recall 1->/);
});
