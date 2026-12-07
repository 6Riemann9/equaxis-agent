#!/usr/bin/env node
/**
 * 代码覆盖率棘轮门禁脚本（M16-10）：
 * 通过受控 `node --test --experimental-test-coverage` 采集 LCOV，计算总体与分模块覆盖率，
 * 并与 `scripts/coverage-baseline.json` 比对；当行覆盖率下降超过 1.0 个百分点时阻断并输出结构化对照表。
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_BASELINE_REL = path.join("scripts", "coverage-baseline.json");
export const DEFAULT_MAX_DROP_PCT = 1.0;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function pctOf(hit, found) {
  if (!Number.isFinite(found) || found <= 0) return 100;
  return round2((hit / found) * 100);
}

/**
 * 将磁盘上的 `SF:` 路径规范化为相对仓库根目录的 POSIX 路径。
 */
export function normalizeSourceFilePath(rawSf, repoRoot) {
  const cleaned = String(rawSf ?? "").trim();
  if (!cleaned) return "";
  if (path.isAbsolute(cleaned)) {
    const rel = path.relative(repoRoot, cleaned);
    return rel.replace(/\\/g, "/");
  }
  return cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 过滤并仅保留纳入覆盖率统计的仓库源码文件（排除测试与第三方依赖目录）。
 */
export function isTrackableSourceFile(normRelPath) {
  if (!normRelPath) return false;
  if (normRelPath.startsWith("..") || path.isAbsolute(normRelPath)) return false;
  const lower = normRelPath.toLowerCase();
  if (
    lower.startsWith("tests/") ||
    lower.includes("/tests/") ||
    lower.startsWith("desktop/tests/") ||
    lower.includes("/node_modules/") ||
    lower.startsWith("node_modules/") ||
    lower.includes("/.cache/") ||
    lower.startsWith(".cache/") ||
    lower.endsWith(".test.mjs") ||
    lower.endsWith(".test.js")
  ) {
    return false;
  }
  return (
    lower.endsWith(".mjs") ||
    lower.endsWith(".js") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".ts")
  );
}

/**
 * 按模块目录前缀归类文件（例如 `src/hub-daemon`、`src/swarm`、`packages/protocol`、`scripts`）。
 */
export function resolveModuleGroup(normRelPath) {
  const parts = normRelPath.split("/").filter(Boolean);
  if (parts.length <= 1) return "root";
  if (parts[0] === ".pi" && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  if ((parts[0] === "src" || parts[0] === "packages") && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

/**
 * 解析 LCOV 文本产出文件级统计明细。
 */
export function parseLcov(lcovText, repoRoot = DEFAULT_REPO_ROOT) {
  const files = new Map();
  let current = null;

  const commitCurrent = () => {
    if (!current) return;
    if (!isTrackableSourceFile(current.file)) {
      current = null;
      return;
    }
    const prev = files.get(current.file);
    if (!prev) {
      files.set(current.file, current);
    } else {
      prev.linesFound = Math.max(prev.linesFound, current.linesFound);
      prev.linesHit = Math.max(prev.linesHit, current.linesHit);
      prev.branchesFound = Math.max(prev.branchesFound, current.branchesFound);
      prev.branchesHit = Math.max(prev.branchesHit, current.branchesHit);
      prev.functionsFound = Math.max(prev.functionsFound, current.functionsFound);
      prev.functionsHit = Math.max(prev.functionsHit, current.functionsHit);
    }
    current = null;
  };

  for (const rawLine of String(lcovText ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("SF:")) {
      commitCurrent();
      const norm = normalizeSourceFilePath(line.slice(3), repoRoot);
      current = {
        file: norm,
        module: resolveModuleGroup(norm),
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
        functionsFound: 0,
        functionsHit: 0
      };
      continue;
    }
    if (line === "end_of_record") {
      commitCurrent();
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon);
    const val = Number.parseInt(line.slice(colon + 1), 10);
    if (!Number.isFinite(val)) continue;
    switch (key) {
      case "LF":
        current.linesFound = val;
        break;
      case "LH":
        current.linesHit = val;
        break;
      case "BRF":
        current.branchesFound = val;
        break;
      case "BRH":
        current.branchesHit = val;
        break;
      case "FNF":
        current.functionsFound = val;
        break;
      case "FNH":
        current.functionsHit = val;
        break;
      default:
        break;
    }
  }
  commitCurrent();

  return [...files.values()].sort((a, b) => a.file.localeCompare(b.file));
}

function buildStatBucket(acc) {
  return {
    linesFound: acc.linesFound,
    linesHit: acc.linesHit,
    linePct: pctOf(acc.linesHit, acc.linesFound),
    branchesFound: acc.branchesFound,
    branchesHit: acc.branchesHit,
    branchPct: pctOf(acc.branchesHit, acc.branchesFound),
    functionsFound: acc.functionsFound,
    functionsHit: acc.functionsHit,
    functionPct: pctOf(acc.functionsHit, acc.functionsFound)
  };
}

/**
 * 汇总总体与分模块覆盖率 JSON。
 */
export function summarizeCoverage(fileRecords) {
  const totalAcc = {
    linesFound: 0,
    linesHit: 0,
    branchesFound: 0,
    branchesHit: 0,
    functionsFound: 0,
    functionsHit: 0
  };
  const modMap = new Map();

  for (const rec of fileRecords) {
    totalAcc.linesFound += rec.linesFound;
    totalAcc.linesHit += rec.linesHit;
    totalAcc.branchesFound += rec.branchesFound;
    totalAcc.branchesHit += rec.branchesHit;
    totalAcc.functionsFound += rec.functionsFound;
    totalAcc.functionsHit += rec.functionsHit;

    let modAcc = modMap.get(rec.module);
    if (!modAcc) {
      modAcc = {
        files: 0,
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
        functionsFound: 0,
        functionsHit: 0
      };
      modMap.set(rec.module, modAcc);
    }
    modAcc.files += 1;
    modAcc.linesFound += rec.linesFound;
    modAcc.linesHit += rec.linesHit;
    modAcc.branchesFound += rec.branchesFound;
    modAcc.branchesHit += rec.branchesHit;
    modAcc.functionsFound += rec.functionsFound;
    modAcc.functionsHit += rec.functionsHit;
  }

  const modules = {};
  for (const modName of [...modMap.keys()].sort()) {
    const acc = modMap.get(modName);
    modules[modName] = {
      files: acc.files,
      ...buildStatBucket(acc)
    };
  }

  return {
    fileCount: fileRecords.length,
    overall: buildStatBucket(totalAcc),
    modules
  };
}

/**
 * 将当前覆盖率摘要与基线比较，当行覆盖率下降 > maxDropPct（默认 1.0pp）时阻断。
 */
export function compareCoverageAgainstBaseline(summary, baseline, maxDropPct = DEFAULT_MAX_DROP_PCT) {
  const baseLinePct = Number(baseline?.overall?.linePct ?? 0);
  const currLinePct = Number(summary?.overall?.linePct ?? 0);
  const lineDeltaPct = round2(currLinePct - baseLinePct);
  const minAllowedLinePct = round2(baseLinePct - maxDropPct);
  const passed = currLinePct + 1e-9 >= baseLinePct - maxDropPct;

  const baseBranchPct = Number(baseline?.overall?.branchPct ?? 0);
  const currBranchPct = Number(summary?.overall?.branchPct ?? 0);
  const baseFuncPct = Number(baseline?.overall?.functionPct ?? 0);
  const currFuncPct = Number(summary?.overall?.functionPct ?? 0);

  const allModuleNames = new Set([
    ...Object.keys(baseline?.modules ?? {}),
    ...Object.keys(summary?.modules ?? {})
  ]);
  const moduleRows = [...allModuleNames].sort().map((modName) => {
    const baseMod = baseline?.modules?.[modName] ?? null;
    const currMod = summary?.modules?.[modName] ?? null;
    const bLine = baseMod ? Number(baseMod.linePct ?? 0) : null;
    const cLine = currMod ? Number(currMod.linePct ?? 0) : null;
    const delta = bLine !== null && cLine !== null ? round2(cLine - bLine) : null;
    return {
      module: modName,
      baselineLinePct: bLine,
      currentLinePct: cLine,
      deltaLinePct: delta,
      currentBranchPct: currMod ? Number(currMod.branchPct ?? 0) : null,
      currentFunctionPct: currMod ? Number(currMod.functionPct ?? 0) : null
    };
  });

  return {
    passed,
    maxDropPct,
    minAllowedLinePct,
    overall: {
      baseline: {
        linePct: baseLinePct,
        branchPct: baseBranchPct,
        functionPct: baseFuncPct
      },
      current: {
        linePct: currLinePct,
        branchPct: currBranchPct,
        functionPct: currFuncPct
      },
      delta: {
        linePct: lineDeltaPct,
        branchPct: round2(currBranchPct - baseBranchPct),
        functionPct: round2(currFuncPct - baseFuncPct)
      }
    },
    modules: moduleRows
  };
}

function discoverTestFiles(repoRoot) {
  const testsDir = path.join(repoRoot, "tests");
  if (!fs.existsSync(testsDir)) return [];
  return fs
    .readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => path.join("tests", entry.name))
    .sort();
}

/**
 * 通过受控子进程执行 `node --test --experimental-test-coverage` 并采集 LCOV 数据。
 */
export function collectRepoCoverageLcov({ repoRoot = DEFAULT_REPO_ROOT, lcovOutPath } = {}) {
  const testFiles = discoverTestFiles(repoRoot);
  if (testFiles.length === 0) {
    throw new Error(`No *.test.mjs files found under ${path.join(repoRoot, "tests")}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cov-"));
  const lcovDest = path.join(tmpDir, "coverage.lcov");

  try {
    const childEnv = {
      ...process.env,
      EQUAXIS_HUB_PORT: "0",
      EQUAXIS_COVERAGE_SUBPROCESS: "1"
    };
    delete childEnv.NODE_V8_COVERAGE;
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_CHANNEL_FD;
    delete childEnv.NODE_CHANNEL_SERIALIZATION_MODE;
    const res = spawnSync(
      process.execPath,
      [
        "--test",
        "--experimental-test-coverage",
        "--test-coverage-exclude=tests/**",
        // Node 24 + Windows 下仅配置 file destination 的 lcov reporter 时可能异常返回 1，显式挂载 stdout 轻量 reporter
        "--test-reporter=dot",
        "--test-reporter-destination=stdout",
        "--test-reporter=lcov",
        `--test-reporter-destination=${lcovDest}`,
        ...testFiles
      ],
      {
        cwd: repoRoot,
        env: childEnv,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        timeout: 300_000
      }
    );

    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      const tail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(-2500);
      throw new Error(
        `Test subprocess failed with exit code ${res.status ?? "null"}:\n${tail}`
      );
    }
    if (!fs.existsSync(lcovDest)) {
      throw new Error(`Expected LCOV report was not produced at ${lcovDest}`);
    }

    const lcovText = fs.readFileSync(lcovDest, "utf8");
    if (lcovOutPath) {
      const absOut = path.resolve(lcovOutPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, lcovText, "utf8");
    }
    return lcovText;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // catch-ok: 临时 LCOV 目录清理失败不覆盖覆盖率门禁主结果
    }
  }
}

export function formatComparisonTable(comparison, summary) {
  const lines = [];
  const verdict = comparison.passed ? "PASS" : "FAIL";
  const sign = (n) => (n >= 0 ? `+${n.toFixed(2)}` : n.toFixed(2));
  lines.push(
    `[check-coverage] ${verdict}: line=${comparison.overall.current.linePct.toFixed(2)}% ` +
      `(baseline=${comparison.overall.baseline.linePct.toFixed(2)}%, ` +
      `delta=${sign(comparison.overall.delta.linePct)}pp, ` +
      `minAllowed=${comparison.minAllowedLinePct.toFixed(2)}%, files=${summary.fileCount})`
  );
  lines.push(
    `  metric     | baseline | current  | delta`
  );
  lines.push(
    `  -----------|----------|----------|--------`
  );
  for (const m of ["linePct", "branchPct", "functionPct"]) {
    const label = m === "linePct" ? "lines" : m === "branchPct" ? "branches" : "functions";
    const b = comparison.overall.baseline[m].toFixed(2).padStart(6) + "%";
    const c = comparison.overall.current[m].toFixed(2).padStart(6) + "%";
    const d = `${sign(comparison.overall.delta[m])}pp`;
    lines.push(`  ${label.padEnd(10)} | ${b}  | ${c}  | ${d}`);
  }
  lines.push("");
  lines.push("  module                 | base line | curr line | delta   | branch  | func");
  lines.push("  -----------------------|-----------|-----------|---------|---------|--------");
  for (const row of comparison.modules) {
    const bStr = row.baselineLinePct !== null ? `${row.baselineLinePct.toFixed(2).padStart(6)}%` : "    n/a";
    const cStr = row.currentLinePct !== null ? `${row.currentLinePct.toFixed(2).padStart(6)}%` : "    n/a";
    const dStr = row.deltaLinePct !== null ? `${sign(row.deltaLinePct)}pp` : "n/a";
    const brStr = row.currentBranchPct !== null ? `${row.currentBranchPct.toFixed(1).padStart(5)}%` : "   n/a";
    const fnStr = row.currentFunctionPct !== null ? `${row.currentFunctionPct.toFixed(1).padStart(5)}%` : "   n/a";
    lines.push(
      `  ${row.module.padEnd(22)} | ${bStr}   | ${cStr}   | ${dStr.padEnd(7)} | ${brStr}  | ${fnStr}`
    );
  }
  return lines.join("\n");
}

export function parseCliArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    baselinePath: path.join(DEFAULT_REPO_ROOT, DEFAULT_BASELINE_REL),
    lcovOutPath: null,
    updateBaseline: false,
    json: false
  };
  let explicitBaseline = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--update-baseline") {
      opts.updateBaseline = true;
    } else if (arg === "--baseline" && argv[i + 1]) {
      opts.baselinePath = argv[++i];
      explicitBaseline = true;
    } else if (arg.startsWith("--baseline=")) {
      opts.baselinePath = arg.slice("--baseline=".length);
      explicitBaseline = true;
    } else if (arg === "--lcov-out" && argv[i + 1]) {
      opts.lcovOutPath = argv[++i];
    } else if (arg.startsWith("--lcov-out=")) {
      opts.lcovOutPath = arg.slice("--lcov-out=".length);
    } else if (arg === "--root" && argv[i + 1]) {
      opts.root = path.resolve(argv[++i]);
    } else if (arg.startsWith("--root=")) {
      opts.root = path.resolve(arg.slice("--root=".length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!explicitBaseline) {
    opts.baselinePath = path.join(opts.root, DEFAULT_BASELINE_REL);
  } else {
    opts.baselinePath = path.resolve(opts.baselinePath);
  }
  return opts;
}

export function runCoverageGate(opts) {
  const lcovText = collectRepoCoverageLcov({
    repoRoot: opts.root,
    lcovOutPath: opts.lcovOutPath
  });
  const records = parseLcov(lcovText, opts.root);
  const summary = summarizeCoverage(records);

  if (opts.updateBaseline) {
    const baselinePayload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      maxDropPct: DEFAULT_MAX_DROP_PCT,
      fileCount: summary.fileCount,
      overall: summary.overall,
      modules: summary.modules
    };
    fs.mkdirSync(path.dirname(opts.baselinePath), { recursive: true });
    fs.writeFileSync(opts.baselinePath, `${JSON.stringify(baselinePayload, null, 2)}\n`, "utf8");
    const comparison = compareCoverageAgainstBaseline(summary, baselinePayload, DEFAULT_MAX_DROP_PCT);
    return {
      ok: true,
      updated: true,
      baselinePath: opts.baselinePath,
      summary,
      comparison
    };
  }

  if (!fs.existsSync(opts.baselinePath)) {
    throw new Error(
      `Coverage baseline not found at ${opts.baselinePath}. Run with --update-baseline first.`
    );
  }
  const baseline = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
  const maxDropPct =
    typeof baseline?.maxDropPct === "number" && Number.isFinite(baseline.maxDropPct)
      ? baseline.maxDropPct
      : DEFAULT_MAX_DROP_PCT;
  const comparison = compareCoverageAgainstBaseline(summary, baseline, maxDropPct);
  return {
    ok: comparison.passed,
    updated: false,
    baselinePath: opts.baselinePath,
    summary,
    comparison
  };
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isEntrypoint()) {
  let jsonMode = process.argv.slice(2).includes("--json");
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    jsonMode = opts.json;
    const result = runCoverageGate(opts);
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      if (result.updated) {
        process.stdout.write(`[check-coverage] Updated baseline: ${result.baselinePath}\n`);
      }
      process.stdout.write(`${formatComparisonTable(result.comparison, result.summary)}\n`);
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`[check-coverage] ERROR: ${msg}\n`);
    }
    process.exitCode = 1;
  }
}
