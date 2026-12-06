import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareCoverageAgainstBaseline,
  formatComparisonTable,
  isTrackableSourceFile,
  parseCliArgs,
  parseLcov,
  resolveModuleGroup,
  summarizeCoverage
} from "../scripts/check-coverage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const checkCoverageScript = path.join(repoRoot, "scripts", "check-coverage.mjs");

function createTempCovRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cov-gate-"));
  fs.mkdirSync(path.join(dir, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "src", "core", "calc.mjs"),
    [
      "export function add(a, b) {",
      "  return a + b;",
      "}",
      "",
      "export function mul(a, b) {",
      "  if (a === 0 || b === 0) return 0;",
      "  return a * b;",
      "}",
      "",
      "export function unusedHelper(x) {",
      "  const a = x + 1;",
      "  const b = a * 2;",
      "  return b - 1;",
      "}"
    ].join("\n") + "\n",
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "tests", "calc.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add, mul } from "../src/core/calc.mjs";',
      "",
      'test("calc basic", () => {',
      "  assert.equal(add(1, 2), 3);",
      "  assert.equal(mul(2, 3), 6);",
      "});"
    ].join("\n") + "\n",
    "utf8"
  );
  return dir;
}

function runGateCli(args) {
  return spawnSync(process.execPath, [checkCoverageScript, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000
  });
}

test("parseLcov / summarizeCoverage / compareCoverageAgainstBaseline 精确解析与 1.0pp 棘轮容忍边界", () => {
  assert.equal(isTrackableSourceFile("src/hub-daemon/control-plane.mjs"), true);
  assert.equal(isTrackableSourceFile("tests/hub-daemon.test.mjs"), false);
  assert.equal(isTrackableSourceFile("node_modules/foo/bar.js"), false);
  assert.equal(resolveModuleGroup("src/hub-daemon/control-plane.mjs"), "src/hub-daemon");
  assert.equal(resolveModuleGroup("packages/protocol/secrets.mjs"), "packages/protocol");
  assert.equal(resolveModuleGroup("scripts/check-coverage.mjs"), "scripts");

  const sampleLcov = [
    "SF:src\\hub-daemon\\a.mjs",
    "FNF:4",
    "FNH:3",
    "BRF:10",
    "BRH:6",
    "LF:20",
    "LH:16",
    "end_of_record",
    "SF:tests\\a.test.mjs",
    "LF:10",
    "LH:10",
    "end_of_record",
    "SF:packages\\protocol\\b.mjs",
    "FNF:2",
    "FNH:2",
    "BRF:4",
    "BRH:4",
    "LF:30",
    "LH:14",
    "end_of_record"
  ].join("\n");

  const records = parseLcov(sampleLcov, repoRoot);
  assert.equal(records.length, 2);
  const summary = summarizeCoverage(records);
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.overall.linesFound, 50);
  assert.equal(summary.overall.linesHit, 30);
  assert.equal(summary.overall.linePct, 60);
  assert.equal(summary.overall.branchPct, 71.43);
  assert.equal(summary.overall.functionPct, 83.33);
  assert.equal(summary.modules["src/hub-daemon"].linePct, 80);

  // 允许范围内下降（<= 1.0pp）应放行
  const withinTol = compareCoverageAgainstBaseline(
    summary,
    { overall: { linePct: 61, branchPct: 71, functionPct: 83 }, modules: {} },
    1.0
  );
  assert.equal(withinTol.passed, true);
  assert.equal(withinTol.overall.delta.linePct, -1);

  // 超出 1.0pp 下降（60 < 61.01 - 1.0）必须阻断并生成完整表格
  const droppedTooMuch = compareCoverageAgainstBaseline(
    summary,
    {
      overall: { linePct: 61.01, branchPct: 72, functionPct: 85 },
      modules: { "src/hub-daemon": { linePct: 82 } }
    },
    1.0
  );
  assert.equal(droppedTooMuch.passed, false);
  const table = formatComparisonTable(droppedTooMuch, summary);
  assert.match(table, /\[check-coverage\] FAIL:/);
  assert.match(table, /src\/hub-daemon/);

  const parsedCli = parseCliArgs([
    "--json",
    "--update-baseline",
    "--lcov-out",
    "out.lcov",
    "--baseline",
    "base.json"
  ]);
  assert.equal(parsedCli.json, true);
  assert.equal(parsedCli.updateBaseline, true);
  assert.match(parsedCli.lcovOutPath, /out\.lcov$/);
  assert.match(parsedCli.baselinePath, /base\.json$/);
});

test("check-coverage CLI 子进程：--update-baseline、--lcov-out、正常放行与 >1% 下降精准阻断", (t) => {
  const tempRepo = createTempCovRepo();
  t.after(() => fs.rmSync(tempRepo, { recursive: true, force: true }));

  const baselineFile = path.join(tempRepo, "custom-baseline.json");
  const lcovOut = path.join(tempRepo, "artifacts", "cov.lcov");

  // 1. 生成 baseline + lcov
  const genRes = runGateCli([
    "--root",
    tempRepo,
    "--baseline",
    baselineFile,
    "--lcov-out",
    lcovOut,
    "--update-baseline",
    "--json"
  ]);
  assert.equal(genRes.status, 0, genRes.stderr || genRes.stdout);
  assert.equal(fs.existsSync(baselineFile), true);
  assert.equal(fs.existsSync(lcovOut), true);
  const genJson = JSON.parse(genRes.stdout);
  assert.equal(genJson.ok, true);
  assert.equal(genJson.updated, true);
  assert.ok(genJson.summary.overall.linePct > 0);
  assert.ok(genJson.summary.modules["src/core"]);

  // 2. 正常对比放行
  const passRes = runGateCli(["--root", tempRepo, "--baseline", baselineFile]);
  assert.equal(passRes.status, 0, passRes.stderr || passRes.stdout);
  assert.match(passRes.stdout, /\[check-coverage\] PASS:/);

  // 3. 模拟基线高出 0.5pp（下降未超过 1.0pp），仍放行
  const baselineObj = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  const nearBaseline = path.join(tempRepo, "near-baseline.json");
  fs.writeFileSync(
    nearBaseline,
    JSON.stringify({
      ...baselineObj,
      overall: {
        ...baselineObj.overall,
        linePct: Math.min(100, Number((baselineObj.overall.linePct + 0.5).toFixed(2)))
      }
    }),
    "utf8"
  );
  const nearRes = runGateCli(["--root", tempRepo, "--baseline", nearBaseline]);
  assert.equal(nearRes.status, 0, nearRes.stderr || nearRes.stdout);

  // 4. 模拟下降 > 1.0 个百分点：给 calc.mjs 追加未覆盖函数导致行覆盖率显著下滑，阻断并返回非零码
  fs.appendFileSync(
    path.join(tempRepo, "src", "core", "calc.mjs"),
    [
      "",
      "export function untestedRegressionBlock(n) {",
      "  let sum = 0;",
      "  for (let i = 0; i < n; i += 1) {",
      "    sum += i * 2;",
      "  }",
      "  return sum;",
      "}"
    ].join("\n") + "\n",
    "utf8"
  );

  const failTableRes = runGateCli(["--root", tempRepo, "--baseline", baselineFile]);
  assert.notEqual(failTableRes.status, 0);
  assert.match(failTableRes.stdout, /\[check-coverage\] FAIL:/);
  assert.match(failTableRes.stdout, /src\/core/);

  const failJsonRes = runGateCli(["--root", tempRepo, "--baseline", baselineFile, "--json"]);
  assert.notEqual(failJsonRes.status, 0);
  const failJson = JSON.parse(failJsonRes.stdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.comparison.passed, false);
  assert.ok(failJson.comparison.overall.delta.linePct < -1.0);

  // 5. 缺失 baseline 时明确报错并以非零码退出
  const missingRes = runGateCli(["--root", tempRepo, "--baseline", path.join(tempRepo, "missing.json")]);
  assert.notEqual(missingRes.status, 0);
  assert.match(missingRes.stderr, /Coverage baseline not found/);
});
