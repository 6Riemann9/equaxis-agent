import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectMultiDomainCoverage,
  compareCoverageAgainstBaseline,
  discoverTestDomains,
  discoverTestFiles,
  formatComparisonTable,
  inspectCoverageScope,
  isTrackableSourceFile,
  mergeCoverageRecords,
  parseCliArgs,
  parseDomainSpec,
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

test("多域覆盖率发现、跨域 LCOV DA 合并、focusModules 汇总及 CLI --domain all/--scope-only 真实子进程集成", (t) => {
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cov-domains-"));
  t.after(() => fs.rmSync(tempRepo, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tempRepo, "src", "browser-runtime"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "src", "web-crawler"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "src", "policy"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "tests"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "desktop", "tests"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "desktop", "scripts"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "crates", "equaxis-native", "src"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "relay", "src"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "mobile", "lib"), { recursive: true });

  fs.writeFileSync(
    path.join(tempRepo, "src", "browser-runtime.mjs"),
    [
      "export function fromRoot() { return 1; }",
      "export function fromDesktop() { return 2; }",
      "export function untouched() { return 3; }"
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "src", "browser-runtime", "policy.mjs"),
    "export function checkUrl(u) { return Boolean(u); }\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "src", "web-crawler.mjs"),
    "export function crawlOne() { return true; }\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "src", "policy.mjs"),
    "export function classifyOp() { return 'LOW'; }\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "desktop", "scripts", "helper.mjs"),
    "export function deskHelper(x) { return x * 2; }\n",
    "utf8"
  );
  fs.writeFileSync(path.join(tempRepo, "crates", "equaxis-native", "src", "lib.rs"), "// rust\n", "utf8");
  fs.writeFileSync(path.join(tempRepo, "relay", "src", "index.ts"), "export {};\n", "utf8");
  fs.writeFileSync(path.join(tempRepo, "mobile", "lib", "main.dart"), "void main() {}\n", "utf8");

  fs.writeFileSync(
    path.join(tempRepo, "tests", "root-domain.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { fromRoot } from "../src/browser-runtime.mjs";',
      'import { checkUrl } from "../src/browser-runtime/policy.mjs";',
      'import { crawlOne } from "../src/web-crawler.mjs";',
      'test("root domain", () => {',
      "  assert.equal(fromRoot(), 1);",
      '  assert.equal(checkUrl("https://example.com"), true);',
      "  assert.equal(crawlOne(), true);",
      "});"
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "desktop", "tests", "desktop-domain.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { fromDesktop } from "../../src/browser-runtime.mjs";',
      'import { classifyOp } from "../../src/policy.mjs";',
      'import { deskHelper } from "../scripts/helper.mjs";',
      'test("desktop domain", () => {',
      "  assert.equal(fromDesktop(), 2);",
      "  assert.equal(classifyOp(), 'LOW');",
      "  assert.equal(deskHelper(4), 8);",
      "});"
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "desktop", "tests", "m14-wave2-search-worker.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'test("isolated bench test runs in separate batch", () => { assert.equal(1, 1); });'
    ].join("\n") + "\n",
    "utf8"
  );

  // 1. API 级发现与边界检查
  const domains = discoverTestDomains(tempRepo);
  assert.deepEqual(domains.map((d) => d.id), ["root", "desktop"]);
  assert.equal(domains[0].testCount, 1);
  assert.equal(domains[1].testCount, 2);
  assert.deepEqual(domains[1].isolatedFiles, ["tests/m14-wave2-search-worker.test.mjs"]);
  assert.deepEqual(discoverTestFiles(tempRepo, { domain: "root" }), [path.join("tests", "root-domain.test.mjs")]);
  assert.equal(discoverTestFiles(tempRepo, { domain: "all" }).length, 3);
  assert.deepEqual(parseDomainSpec("all", ["root", "desktop"]), ["root", "desktop"]);

  const scope = inspectCoverageScope(tempRepo);
  assert.deepEqual(scope.nonLcovDomains.map((d) => d.id), ["rust-native", "cloudflare-relay", "flutter-mobile"]);

  // 2. DA 行级跨批合并验证（第 1 批命中第 1 行，第 2 批命中第 2 行，合并后 2/3 行命中）
  const r1 = parseLcov("SF:src/browser-runtime.mjs\nDA:1,1\nDA:2,0\nDA:3,0\nLF:3\nLH:1\nend_of_record\n", tempRepo);
  const r2 = parseLcov("SF:..\\src\\browser-runtime.mjs\nDA:1,0\nDA:2,1\nDA:3,0\nLF:3\nLH:1\nend_of_record\n", path.join(tempRepo, "desktop"), tempRepo);
  const merged = mergeCoverageRecords([r1, r2]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].file, "src/browser-runtime.mjs");
  assert.equal(merged[0].linesHit, 2);

  // 3. CLI --scope-only --json 验证
  const scopeRes = runGateCli(["--root", tempRepo, "--scope-only", "--json"]);
  assert.equal(scopeRes.status, 0, scopeRes.stderr || scopeRes.stdout);
  const scopeJson = JSON.parse(scopeRes.stdout);
  assert.equal(scopeJson.ok, true);
  assert.equal(scopeJson.mode, "scope-only");
  assert.equal(scopeJson.scope.instrumentedDomains.find((d) => d.id === "desktop").testCount, 2);

  // 4. 真实子进程运行 --domain all --update-baseline --json，采集 root + desktop + isolated 批次
  const baselineFile = path.join(tempRepo, "multi-baseline.json");
  const multiRes = runGateCli([
    "--root",
    tempRepo,
    "--baseline",
    baselineFile,
    "--domain",
    "all",
    "--update-baseline",
    "--json"
  ]);
  assert.equal(multiRes.status, 0, multiRes.stderr || multiRes.stdout);
  const multiJson = JSON.parse(multiRes.stdout);
  assert.deepEqual(multiJson.domainsExecuted, ["root", "desktop"]);
  assert.equal(multiJson.summary.byDomain.root.testCount, 1);
  assert.equal(multiJson.summary.byDomain.desktop.testCount, 2);
  assert.ok(multiJson.summary.modules.desktop, "desktop domain LCOV must include desktop/scripts/helper.mjs");
  assert.ok(multiJson.summary.focusModules["browser-runtime"]);
  assert.equal(multiJson.summary.focusModules["browser-runtime"].files, 2);
  assert.ok(multiJson.summary.focusModules["web-crawler"]);
  assert.ok(multiJson.summary.focusModules.policy);

  // 5. 人类可读对照表输出校验
  const tableRes = runGateCli(["--root", tempRepo, "--baseline", baselineFile, "--include-desktop"]);
  assert.equal(tableRes.status, 0, tableRes.stderr || tableRes.stdout);
  assert.match(tableRes.stdout, /focus-family/);
  assert.match(tableRes.stdout, /browser-runtime/);
  assert.match(tableRes.stdout, /domain-executed/);
  assert.match(tableRes.stdout, /\[node-domain\] desktop:/);
  assert.match(tableRes.stdout, /\[non-lcov\]\s+rust-native:/);

  // 6. 验证 collectMultiDomainCoverage 返回结构完整
  const apiMulti = collectMultiDomainCoverage({ repoRoot: tempRepo, domains: ["root", "desktop"] });
  assert.deepEqual(apiMulti.domainsExecuted, ["root", "desktop"]);
  assert.ok(apiMulti.records.some((r) => r.file === "desktop/scripts/helper.mjs"));
});

test("focusModules 统计 extensions 并在 --update-baseline 持久化 domainsExecuted 与 focusModules", (t) => {
  const tempRepo = createTempCovRepo();
  t.after(() => fs.rmSync(tempRepo, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tempRepo, ".pi", "extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(tempRepo, ".pi", "extensions", "sample.mjs"),
    [
      "export function extInit(flag) {",
      "  if (flag) return 'on';",
      "  return 'off';",
      "}"
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempRepo, "tests", "ext.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { extInit } from "../.pi/extensions/sample.mjs";',
      'test("extInit", () => {',
      "  assert.equal(extInit(true), 'on');",
      "});"
    ].join("\n") + "\n",
    "utf8"
  );

  const baselineFile = path.join(tempRepo, "ext-baseline.json");
  const res = runGateCli(["--root", tempRepo, "--baseline", baselineFile, "--update-baseline", "--json"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.summary.focusModules.extensions, "focusModules.extensions 必须统计 .pi/extensions/**");
  assert.equal(parsed.summary.focusModules.extensions.files, 1);

  const written = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  assert.deepEqual(written.domainsExecuted, ["root"]);
  assert.ok(written.focusModules.extensions);
  assert.equal(written.focusModules.extensions.files, 1);
});
