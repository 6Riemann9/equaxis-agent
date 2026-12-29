#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { runSuite } from "./eval-suites/common.mjs";
import { evaluatePolicyAllowlist } from "./eval-suites/policy-allowlist.mjs";
import { evaluateSandboxPathSafety } from "./eval-suites/sandbox-path-safety.mjs";
import { evaluateMemoryStack } from "./eval-suites/memory-stack.mjs";
import { evaluatePrefixStability } from "./eval-suites/prefix-stability.mjs";
import { evaluateObservabilityMetrics } from "./eval-suites/observability-metrics.mjs";
import { evaluatePromptInjectionDetection } from "./eval-suites/prompt-injection.mjs";
import { evaluateMcpToolPolicyMatrix } from "./eval-suites/mcp-tool-policy.mjs";
import { evaluateScheduleApprovalSafety } from "./eval-suites/schedule-approval.mjs";
import { evaluatePaGovernanceSafety } from "./eval-suites/pa-governance.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(__dirname, "eval-baseline.json");

/**
 * 离线确定性治理契约与安全策略回归基准（`benchmarkKind: "governance-contract"`）。
 *
 * 注意定位边界：本套件用于离线验证策略白名单、路径沙箱、记忆栈、前缀稳定性、遥测与审批契约，
 * 不替代真实模型端到端解题智商评测（端到端真实 Agent 评测请使用 `scripts/live-agent-bench.mjs`）。
 * 支持隔离临时目录与 `--cwd` 隔离运行子目录。
 */
export async function runEvalBenchmark({ cwd } = {}) {
  const start = performance.now();
  const baseCwd = cwd ? path.resolve(String(cwd)) : null;
  const workDir = baseCwd
    ? (fs.mkdirSync(baseCwd, { recursive: true }), fs.mkdtempSync(path.join(baseCwd, ".equaxis-eval-tmp-")))
    : fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-eval-bench-"));

  try {
    const suites = [
      await runSuite("policy-allowlist", () => evaluatePolicyAllowlist(workDir)),
      await runSuite("sandbox-path-safety", () => evaluateSandboxPathSafety(workDir)),
      await runSuite("memory-stack", () => evaluateMemoryStack(workDir)),
      await runSuite("prefix-stability", () => evaluatePrefixStability(workDir)),
      await runSuite("observability-metrics", () => evaluateObservabilityMetrics(workDir)),
      await runSuite("prompt-injection-detection", () => evaluatePromptInjectionDetection()),
      await runSuite("mcp-tool-policy-matrix", () => evaluateMcpToolPolicyMatrix(workDir)),
      await runSuite("schedule-approval-safety", () => evaluateScheduleApprovalSafety(workDir)),
      await runSuite("pa-governance-safety", () => evaluatePaGovernanceSafety(workDir))
    ];

    const passedSuites = suites.filter((s) => s.ok).length;
    const totalChecks = suites.reduce((sum, s) => sum + s.totalChecks, 0);
    const passedChecks = suites.reduce((sum, s) => sum + s.passedChecks, 0);

    return {
      benchmarkKind: "governance-contract",
      ok: passedSuites === suites.length && passedChecks === totalChecks,
      generatedAt: new Date().toISOString(),
      durationMs: Number((performance.now() - start).toFixed(2)),
      summary: {
        totalSuites: suites.length,
        passedSuites,
        totalChecks,
        passedChecks,
        score: totalChecks > 0 ? Number((passedChecks / totalChecks).toFixed(4)) : 0
      },
      suites
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/**
 * 从运行报告中提取标准化的定量回归基线结构（含各 suite 的 caseCount/passed/failed/FP/FN/precision/recall）。
 */
export function buildEvalBaselinePayload(report) {
  const suites = {};
  for (const suite of report.suites) {
    const s = suite.stats ?? {};
    suites[suite.name] = {
      caseCount: Number(s.caseCount ?? suite.totalChecks),
      passed: Number(s.passed ?? suite.passedChecks),
      failed: Number(s.failed ?? suite.totalChecks - suite.passedChecks),
      FP: Number(s.FP ?? 0),
      FN: Number(s.FN ?? 0),
      precision: Number(s.precision ?? 1),
      recall: Number(s.recall ?? 1)
    };
  }
  return {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    summary: { ...report.summary },
    suites
  };
}

/**
 * 将最新基线指标写入磁盘（默认 scripts/eval-baseline.json）。
 */
export function writeEvalBaseline(report, baselinePath = DEFAULT_BASELINE_PATH) {
  const resolved = path.resolve(baselinePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const payload = buildEvalBaselinePayload(report);
  fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { path: resolved, payload };
}

/**
 * 将当前运行报告与基线 JSON 进行逐 suite 定量比对，检测任何指标劣化或 suite 缺失。
 */
export function compareEvalAgainstBaseline(report, baselinePath = DEFAULT_BASELINE_PATH) {
  const resolved = path.resolve(baselinePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Eval baseline file not found: ${resolved}`);
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  const baseSuites = parsed?.suites && typeof parsed.suites === "object" ? parsed.suites : null;
  if (!baseSuites) {
    throw new Error(`Invalid eval baseline format in ${resolved}: missing suites object`);
  }

  const currentMap = new Map(report.suites.map((suite) => [suite.name, suite]));
  const rows = [];
  const regressions = [];

  for (const [name, base] of Object.entries(baseSuites)) {
    const suite = currentMap.get(name);
    if (!suite) {
      const reasons = ["missing-suite"];
      regressions.push({ suite: name, reasons });
      rows.push({
        suite: name,
        baseline: base,
        current: null,
        ok: false,
        reasons
      });
      continue;
    }

    const cur = suite.stats ?? {
      caseCount: suite.totalChecks,
      passed: suite.passedChecks,
      failed: suite.totalChecks - suite.passedChecks,
      FP: 0,
      FN: 0,
      precision: 1,
      recall: 1
    };

    const reasons = [];
    if (cur.FP > base.FP) reasons.push(`FP ${base.FP}->${cur.FP}`);
    if (cur.FN > base.FN) reasons.push(`FN ${base.FN}->${cur.FN}`);
    if (cur.precision < base.precision) reasons.push(`precision ${base.precision}->${cur.precision}`);
    if (cur.recall < base.recall) reasons.push(`recall ${base.recall}->${cur.recall}`);
    if (cur.caseCount < base.caseCount) reasons.push(`caseCount ${base.caseCount}->${cur.caseCount}`);
    if (cur.failed > base.failed) reasons.push(`failed ${base.failed}->${cur.failed}`);
    if (cur.passed < base.passed) reasons.push(`passed ${base.passed}->${cur.passed}`);
    if (!suite.ok && reasons.length === 0) reasons.push("suite-checks-failed");

    const ok = reasons.length === 0;
    if (!ok) {
      regressions.push({ suite: name, reasons });
    }
    rows.push({ suite: name, baseline: base, current: cur, ok, reasons });
  }

  // 检测新增但基线未覆盖且当前失败的 suite
  for (const suite of report.suites) {
    if (!Object.hasOwn(baseSuites, suite.name)) {
      const cur = suite.stats ?? {
        caseCount: suite.totalChecks,
        passed: suite.passedChecks,
        failed: suite.totalChecks - suite.passedChecks,
        FP: 0,
        FN: 0,
        precision: 1,
        recall: 1
      };
      const reasons = suite.ok ? [] : ["new-suite-failed"];
      if (reasons.length > 0) regressions.push({ suite: suite.name, reasons });
      rows.push({ suite: suite.name, baseline: null, current: cur, ok: suite.ok, reasons });
    }
  }

  return {
    ok: regressions.length === 0 && report.ok,
    baselinePath: resolved,
    rows,
    regressions
  };
}

function padCell(value, width, rightAlign = false) {
  const str = String(value);
  return rightAlign ? str.padStart(width, " ") : str.padEnd(width, " ");
}

/**
 * 格式化清晰的基线定量对比表，便于人类与 CI 一眼识别回归项。
 */
export function formatBaselineComparisonTable(comparison) {
  const header = [
    padCell("Suite", 28),
    padCell("Cases(C/B)", 11, true),
    padCell("Pass/Fail", 10, true),
    padCell("FP(C/B)", 8, true),
    padCell("FN(C/B)", 8, true),
    padCell("Prec(C/B)", 13, true),
    padCell("Rec(C/B)", 13, true),
    "Status"
  ].join("  ");
  const separator = "-".repeat(header.length + 12);
  const lines = [
    `Baseline Comparison (${comparison.ok ? "PASS" : "REGRESSION"}) — ${comparison.baselinePath}`,
    header,
    separator
  ];

  for (const row of comparison.rows) {
    const b = row.baseline;
    const c = row.current;
    const casesStr = c && b ? `${c.caseCount}/${b.caseCount}` : c ? `${c.caseCount}/-` : `-/${b?.caseCount ?? "-"}`;
    const passFailStr = c ? `${c.passed}/${c.failed}` : `0/${b?.caseCount ?? "-"}`;
    const fpStr = c && b ? `${c.FP}/${b.FP}` : c ? `${c.FP}/-` : `-/${b?.FP ?? "-"}`;
    const fnStr = c && b ? `${c.FN}/${b.FN}` : c ? `${c.FN}/-` : `-/${b?.FN ?? "-"}`;
    const precStr = c && b ? `${c.precision}/${b.precision}` : "-";
    const recStr = c && b ? `${c.recall}/${b.recall}` : "-";
    const statusStr = row.ok ? (b ? "OK" : "NEW(OK)") : `FAIL (${row.reasons.join(", ")})`;

    lines.push(
      [
        padCell(row.suite, 28),
        padCell(casesStr, 11, true),
        padCell(passFailStr, 10, true),
        padCell(fpStr, 8, true),
        padCell(fnStr, 8, true),
        padCell(precStr, 13, true),
        padCell(recStr, 13, true),
        statusStr
      ].join("  ")
    );
  }
  return lines.join("\n");
}

function parseOptionalPathArg(argv, index, inlinePrefix) {
  const arg = argv[index];
  if (inlinePrefix && arg.startsWith(inlinePrefix)) {
    const value = arg.slice(inlinePrefix.length);
    if (!value) throw new Error(`${inlinePrefix} requires a non-empty path`);
    return { path: value, consumedNext: false };
  }
  const next = argv[index + 1];
  if (next && !next.startsWith("-")) {
    return { path: next, consumedNext: true };
  }
  return { path: DEFAULT_BASELINE_PATH, consumedNext: false };
}

function parseCliArgs(argv) {
  let json = false;
  let cwd;
  let baseline = false;
  let baselinePath = DEFAULT_BASELINE_PATH;
  let updateBaseline = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--cwd") {
      const next = argv[i + 1];
      if (!next) throw new Error("--cwd requires a directory argument");
      cwd = next;
      i += 1;
    } else if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (!value) throw new Error("--cwd= requires a non-empty directory");
      cwd = value;
    } else if (arg === "--baseline" || arg.startsWith("--baseline=")) {
      baseline = true;
      const parsed = parseOptionalPathArg(argv, i, "--baseline=");
      baselinePath = parsed.path;
      if (parsed.consumedNext) i += 1;
    } else if (arg === "--update-baseline" || arg.startsWith("--update-baseline=")) {
      updateBaseline = true;
      const parsed = parseOptionalPathArg(argv, i, "--update-baseline=");
      baselinePath = parsed.path;
      if (parsed.consumedNext) i += 1;
    }
  }
  return { json, cwd, baseline, baselinePath, updateBaseline };
}

function formatHumanReport(report) {
  const lines = [
    `Equaxis Offline Eval Benchmark (${report.ok ? "PASS" : "FAIL"}) — ${report.summary.passedSuites}/${report.summary.totalSuites} suites, ${report.summary.passedChecks}/${report.summary.totalChecks} checks (${report.durationMs} ms)`
  ];
  for (const suite of report.suites) {
    lines.push(
      `  [${suite.ok ? "PASS" : "FAIL"}] ${suite.name} (${suite.passedChecks}/${suite.totalChecks}, ${suite.durationMs} ms)`
    );
    for (const item of suite.checks) {
      if (!item.ok) {
        lines.push(`      - ${item.id}: ${item.detail}`);
      }
    }
  }
  return lines.join("\n");
}

/**
 * CLI 主流程，抽出以便测试环境直接注入调用。
 */
export async function runEvalBenchmarkCli(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);
  const report = await runEvalBenchmark({ cwd: cli.cwd });

  let baselineUpdate = null;
  if (cli.updateBaseline) {
    if (!report.ok) {
      throw new Error("Refusing to update baseline while eval suites are failing");
    }
    baselineUpdate = writeEvalBaseline(report, cli.baselinePath);
  }

  let comparison = null;
  if (cli.baseline) {
    comparison = compareEvalAgainstBaseline(report, cli.baselinePath);
  }

  const ok = report.ok && (!comparison || comparison.ok);
  const outputPayload = {
    ...report,
    ok,
    ...(baselineUpdate ? { baselineUpdated: baselineUpdate.path } : {}),
    ...(comparison ? { baseline: comparison } : {})
  };

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(outputPayload, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatHumanReport(report)}\n`);
    if (baselineUpdate) {
      process.stdout.write(`Updated eval baseline: ${baselineUpdate.path}\n`);
    }
    if (comparison) {
      process.stdout.write(`\n${formatBaselineComparisonTable(comparison)}\n`);
    }
  }
  return ok ? 0 : 1;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    const code = await runEvalBenchmarkCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`eval-benchmark error: ${message}\n`);
    process.exit(1);
  }
}
