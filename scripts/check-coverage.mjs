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
export const ISOLATED_DESKTOP_TESTS = new Set(["m14-wave2-search-worker.test.mjs"]);

export const FOCUS_MODULE_SPECS = Object.freeze([
  {
    name: "browser-runtime",
    label: "src/browser-runtime(.mjs + submodules)",
    match: (f) => f === "src/browser-runtime.mjs" || f.startsWith("src/browser-runtime/")
  },
  {
    name: "web-crawler",
    label: "src/web-crawler(.mjs + submodules)",
    match: (f) => f === "src/web-crawler.mjs" || f.startsWith("src/web-crawler/")
  },
  {
    name: "policy",
    label: "src/policy(.mjs + submodules)",
    match: (f) => f === "src/policy.mjs" || f.startsWith("src/policy/")
  },
  {
    name: "sandbox",
    label: "packages/sandbox + .pi/extensions/sandbox.ts",
    match: (f) => f.startsWith("packages/sandbox/") || f === ".pi/extensions/sandbox.ts"
  },
  {
    name: "extensions",
    label: ".pi/extensions/**",
    match: (f) => f.startsWith(".pi/extensions/")
  },
  {
    name: "desktop",
    label: "desktop/**",
    match: (f) => f.startsWith("desktop/")
  }
]);

const LCOV_DA_CACHE = new WeakMap();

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
export function normalizeSourceFilePath(rawSf, baseDirOrRepoRoot, repoRoot = baseDirOrRepoRoot) {
  const cleaned = String(rawSf ?? "").trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const absTarget = path.isAbsolute(cleaned) ? cleaned : path.resolve(baseDirOrRepoRoot, cleaned);
  return path.relative(repoRoot, absTarget).replace(/\\/g, "/");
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
 * 解析 LCOV 文本产出文件级统计明细（支持多域相对基址归并到同一 repoRoot）。
 */
export function parseLcov(lcovText, baseDir = DEFAULT_REPO_ROOT, repoRoot = baseDir) {
  const files = new Map();
  let current = null;
  let currentDa = null;

  const commitCurrent = () => {
    if (!current) return;
    if (!isTrackableSourceFile(current.file)) {
      current = null;
      currentDa = null;
      return;
    }
    const prev = files.get(current.file);
    if (!prev) {
      if (currentDa && currentDa.size > 0) {
        LCOV_DA_CACHE.set(current, currentDa);
      }
      files.set(current.file, current);
    } else {
      mergeIntoFileRecord(prev, current, currentDa);
    }
    current = null;
    currentDa = null;
  };

  for (const rawLine of String(lcovText ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("SF:")) {
      commitCurrent();
      const norm = normalizeSourceFilePath(line.slice(3), baseDir, repoRoot);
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
      currentDa = new Map();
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
    const payload = line.slice(colon + 1);
    if (key === "DA") {
      const comma = payload.indexOf(",");
      if (comma !== -1) {
        const lineNo = Number.parseInt(payload.slice(0, comma), 10);
        const hits = Number.parseInt(payload.slice(comma + 1), 10);
        if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
          currentDa.set(lineNo, Math.max(0, (currentDa.get(lineNo) ?? 0) + hits));
        }
      }
      continue;
    }
    const val = Number.parseInt(payload, 10);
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

function mergeIntoFileRecord(target, incoming, incomingDa = LCOV_DA_CACHE.get(incoming)) {
  const prevDa = LCOV_DA_CACHE.get(target);
  if (prevDa && prevDa.size > 0 && incomingDa && incomingDa.size > 0) {
    for (const [lineNo, hits] of incomingDa.entries()) {
      prevDa.set(lineNo, (prevDa.get(lineNo) ?? 0) + hits);
    }
    let hitLines = 0;
    for (const hits of prevDa.values()) {
      if (hits > 0) hitLines += 1;
    }
    target.linesFound = Math.max(target.linesFound, incoming.linesFound, prevDa.size);
    target.linesHit = Math.min(target.linesFound, Math.max(hitLines, target.linesHit, incoming.linesHit));
  } else {
    target.linesFound = Math.max(target.linesFound, incoming.linesFound);
    target.linesHit = Math.min(target.linesFound, Math.max(target.linesHit, incoming.linesHit));
  }
  target.branchesFound = Math.max(target.branchesFound, incoming.branchesFound);
  target.branchesHit = Math.min(target.branchesFound, Math.max(target.branchesHit, incoming.branchesHit));
  target.functionsFound = Math.max(target.functionsFound, incoming.functionsFound);
  target.functionsHit = Math.min(target.functionsFound, Math.max(target.functionsHit, incoming.functionsHit));
}

export function mergeCoverageRecords(recordLists) {
  const merged = new Map();
  for (const list of recordLists) {
    for (const rec of list ?? []) {
      const existing = merged.get(rec.file);
      const da = LCOV_DA_CACHE.get(rec);
      if (!existing) {
        const clone = { ...rec };
        if (da && da.size > 0) {
          LCOV_DA_CACHE.set(clone, new Map(da));
        }
        merged.set(clone.file, clone);
      } else {
        mergeIntoFileRecord(existing, rec, da);
      }
    }
  }
  return [...merged.values()].sort((a, b) => a.file.localeCompare(b.file));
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

function buildFocusModulesSummary(fileRecords) {
  const focusModules = {};
  for (const spec of FOCUS_MODULE_SPECS) {
    const acc = {
      files: 0,
      linesFound: 0,
      linesHit: 0,
      branchesFound: 0,
      branchesHit: 0,
      functionsFound: 0,
      functionsHit: 0
    };
    for (const rec of fileRecords) {
      if (!spec.match(rec.file)) continue;
      acc.files += 1;
      acc.linesFound += rec.linesFound;
      acc.linesHit += rec.linesHit;
      acc.branchesFound += rec.branchesFound;
      acc.branchesHit += rec.branchesHit;
      acc.functionsFound += rec.functionsFound;
      acc.functionsHit += rec.functionsHit;
    }
    if (acc.files > 0) {
      focusModules[spec.name] = {
        files: acc.files,
        label: spec.label,
        ...buildStatBucket(acc)
      };
    }
  }
  return focusModules;
}

/**
 * 汇总总体、分模块与核心域模块家族覆盖率 JSON。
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
    modules,
    focusModules: buildFocusModulesSummary(fileRecords)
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

function listTestFilesInDir(absDir, relPrefix) {
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => path.posix.join(relPrefix, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function desktopDepsRequireNodeModules(repoRoot) {
  const pkgPath = path.join(repoRoot, "desktop", "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
    return deps > 0;
  } catch {
    // catch-ok: 读取异常时保守假定需要 desktop/node_modules
    return true;
  }
}

/**
 * 发现仓库中各 Node 测试域（根仓 `tests/` 与桌面端 `desktop/tests/`）。
 */
export function discoverTestDomains(repoRoot = DEFAULT_REPO_ROOT) {
  const domains = [];
  const rootFiles = listTestFilesInDir(path.join(repoRoot, "tests"), "tests");
  domains.push({
    id: "root",
    label: "Root Node tests (tests/*.test.mjs)",
    cwdRel: ".",
    testDirRel: "tests",
    testCount: rootFiles.length,
    files: rootFiles,
    isolatedFiles: [],
    ready: rootFiles.length > 0,
    reason: rootFiles.length > 0 ? null : "No *.test.mjs files under tests/",
    commandHint: "npm test"
  });

  const desktopTestsDir = path.join(repoRoot, "desktop", "tests");
  if (fs.existsSync(desktopTestsDir)) {
    const allDesktop = listTestFilesInDir(desktopTestsDir, "tests");
    const standardFiles = [];
    const isolatedFiles = [];
    for (const rel of allDesktop) {
      const base = path.posix.basename(rel);
      if (ISOLATED_DESKTOP_TESTS.has(base)) {
        isolatedFiles.push(rel);
      } else {
        standardFiles.push(rel);
      }
    }
    const needsModules = desktopDepsRequireNodeModules(repoRoot);
    const hasDesktopModules = fs.existsSync(path.join(repoRoot, "desktop", "node_modules"));
    const ready = allDesktop.length > 0 && (!needsModules || hasDesktopModules);
    domains.push({
      id: "desktop",
      label: "Desktop main/script Node tests (desktop/tests/*.test.mjs)",
      cwdRel: "desktop",
      testDirRel: "desktop/tests",
      testCount: allDesktop.length,
      files: standardFiles,
      isolatedFiles,
      ready,
      reason:
        allDesktop.length === 0
          ? "No *.test.mjs files under desktop/tests/"
          : !ready
            ? "desktop/node_modules missing"
            : "Note: desktop/src/main/*.ts compiled by load-main.mjs and inline esbuild into node_modules/.cache is excluded from V8 LCOV (Node built-in LCOV does not remap bundled inline sourcemaps back to .ts/.tsx)",
      commandHint: "npm --prefix desktop test"
    });
  }

  return domains;
}

/**
 * 发现并返回仓库覆盖率边界与非 Node LCOV 验证域清单。
 */
export function inspectCoverageScope(repoRoot = DEFAULT_REPO_ROOT) {
  const instrumentedDomains = discoverTestDomains(repoRoot).map((d) => ({
    id: d.id,
    label: d.label,
    testDir: d.testDirRel,
    testCount: d.testCount,
    isolatedTestCount: d.isolatedFiles.length,
    ready: d.ready,
    note: d.reason,
    commandHint: d.commandHint
  }));

  const nonLcovCandidates = [
    {
      id: "vendor/my-pi-setup",
      existsRel: path.join(".pi", "extensions", "vendor", "my-pi-setup", "test"),
      scopePath: ".pi/extensions/vendor/my-pi-setup/",
      reason: "Standalone vendored package tests",
      commandHint: "npm --prefix .pi/extensions/vendor/my-pi-setup test"
    },
    {
      id: "desktop-main-ts",
      existsRel: path.join("desktop", "src", "main"),
      scopePath: "desktop/src/main/*.ts",
      reason:
        "Compiled by desktop/tests/load-main.mjs and per-test inline esbuild into node_modules/.cache (Node built-in V8 LCOV does not remap bundled inline sourcemaps back to .ts/.tsx)",
      commandHint: "npm --prefix desktop test && npm --prefix desktop run typecheck"
    },
    {
      id: "desktop-renderer",
      existsRel: path.join("desktop", "src", "renderer"),
      scopePath: "desktop/src/renderer/**/*.{ts,tsx}",
      reason: "Electron React renderer UI (browser/DOM runtime)",
      commandHint: "npm --prefix desktop run typecheck && npm --prefix desktop run build"
    },
    {
      id: "rust-native",
      existsRel: path.join("crates", "equaxis-native", "src"),
      scopePath: "crates/equaxis-native/src/**/*.rs",
      reason: "Rust native engine",
      commandHint: "cargo test --manifest-path crates/equaxis-native/Cargo.toml"
    },
    {
      id: "cloudflare-relay",
      existsRel: path.join("relay", "src"),
      scopePath: "relay/src/**/*.ts",
      reason: "Cloudflare Worker / Durable Object (local Node relay tests cover src/pa-relay/local-relay.mjs)",
      commandHint: "npm --prefix relay run typecheck"
    },
    {
      id: "flutter-mobile",
      existsRel: path.join("mobile", "lib"),
      scopePath: "mobile/{lib,test}/**/*.dart",
      reason: "Flutter Android/Dart client",
      commandHint: "flutter analyze && flutter test"
    }
  ];

  const nonLcovDomains = nonLcovCandidates
    .filter((entry) => fs.existsSync(path.join(repoRoot, entry.existsRel)))
    .map(({ id, scopePath, reason, commandHint }) => ({ id, scopePath, reason, commandHint }));

  return {
    instrumentedDomains,
    nonLcovDomains
  };
}

export function discoverTestFiles(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const domainFilter = options?.domain ?? "root";
  const discovered = discoverTestDomains(repoRoot);
  if (domainFilter === "all") {
    const out = [];
    for (const d of discovered) {
      const prefix = d.cwdRel === "." ? "" : `${d.cwdRel}/`;
      for (const f of [...d.files, ...d.isolatedFiles]) {
        out.push(path.join(...`${prefix}${f}`.split("/")));
      }
    }
    return out;
  }
  const match = discovered.find((d) => d.id === domainFilter);
  if (!match) return [];
  const all = [...match.files, ...match.isolatedFiles];
  if (options?.relativeToDomain) {
    return all;
  }
  const prefix = match.cwdRel === "." ? "" : `${match.cwdRel}/`;
  return all.map((f) => path.join(...`${prefix}${f}`.split("/")));
}

function runCoverageBatch({ cwd, testFiles, label }) {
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
        cwd,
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
        `[${label}] Test subprocess failed with exit code ${res.status ?? "null"}:\n${tail}`
      );
    }
    if (!fs.existsSync(lcovDest)) {
      throw new Error(`[${label}] Expected LCOV report was not produced at ${lcovDest}`);
    }

    return fs.readFileSync(lcovDest, "utf8");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // catch-ok: 临时 LCOV 目录清理失败不覆盖覆盖率门禁主结果
    }
  }
}

function collectSingleDomainCoverage({ repoRoot, domain }) {
  const domainCwd = path.resolve(repoRoot, domain.cwdRel);
  const batches = [];
  if (domain.files.length > 0) batches.push(domain.files);
  for (const iso of domain.isolatedFiles) {
    batches.push([iso]);
  }
  const lcovTexts = [];
  const parsedLists = [];
  for (let idx = 0; idx < batches.length; idx += 1) {
    const label = batches.length > 1 ? `${domain.id}#${idx + 1}` : domain.id;
    const rawLcov = runCoverageBatch({ cwd: domainCwd, testFiles: batches[idx], label });
    lcovTexts.push(rawLcov);
    parsedLists.push(parseLcov(rawLcov, domainCwd, repoRoot));
  }
  return {
    lcovText: lcovTexts.join("\n"),
    records: mergeCoverageRecords(parsedLists)
  };
}

/**
 * 采集多个指定域的 LCOV 并合并为统一文件级覆盖率记录及按域摘要。
 */
export function collectMultiDomainCoverage({
  repoRoot = DEFAULT_REPO_ROOT,
  domains = ["root"],
  lcovOutPath
} = {}) {
  const discovered = discoverTestDomains(repoRoot);
  const byId = new Map(discovered.map((d) => [d.id, d]));
  const selectedDomains = [];
  for (const id of domains) {
    const entry = byId.get(id);
    if (!entry) {
      throw new Error(`Requested coverage domain "${id}" not found under ${repoRoot}`);
    }
    if (!entry.ready) {
      throw new Error(`Coverage domain "${id}" is not ready: ${entry.reason ?? "unavailable"}`);
    }
    selectedDomains.push(entry);
  }
  if (selectedDomains.length === 0) {
    throw new Error(`No coverage domains selected under ${repoRoot}`);
  }

  const allLcovChunks = [];
  const allRecordLists = [];
  const byDomain = {};

  for (const domain of selectedDomains) {
    const { lcovText, records } = collectSingleDomainCoverage({ repoRoot, domain });
    allLcovChunks.push(lcovText);
    allRecordLists.push(records);
    const domainSummary = summarizeCoverage(records);
    byDomain[domain.id] = {
      testCount: domain.testCount,
      fileCount: domainSummary.fileCount,
      overall: domainSummary.overall,
      focusModules: domainSummary.focusModules
    };
  }

  const combinedLcov = allLcovChunks.join("\n");
  if (lcovOutPath) {
    const absOut = path.resolve(lcovOutPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, combinedLcov, "utf8");
  }

  return {
    domainsExecuted: selectedDomains.map((d) => d.id),
    byDomain,
    records: mergeCoverageRecords(allRecordLists),
    combinedLcov
  };
}

/**
 * 通过受控子进程执行 `node --test --experimental-test-coverage` 并采集 LCOV 数据。
 */
export function collectRepoCoverageLcov({
  repoRoot = DEFAULT_REPO_ROOT,
  lcovOutPath,
  domains = ["root"]
} = {}) {
  return collectMultiDomainCoverage({ repoRoot, domains, lcovOutPath }).combinedLcov;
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
  const focusEntries = Object.entries(summary?.focusModules ?? {});
  if (focusEntries.length > 0) {
    lines.push("");
    lines.push("  focus-family           | files | line    | branch  | func    | scope");
    lines.push("  -----------------------|-------|---------|---------|---------|------------------------------");
    for (const [name, mod] of focusEntries) {
      lines.push(
        `  ${name.padEnd(22)} | ${String(mod.files).padStart(5)} | ${mod.linePct.toFixed(2).padStart(6)}% | ${mod.branchPct.toFixed(1).padStart(6)}% | ${mod.functionPct.toFixed(1).padStart(6)}% | ${mod.label}`
      );
    }
  }
  const byDomainEntries = Object.entries(summary?.byDomain ?? {});
  if (byDomainEntries.length > 0) {
    lines.push("");
    lines.push("  domain-executed        | tests | files   | line    | branch  | func");
    lines.push("  -----------------------|-------|---------|---------|---------|--------");
    for (const [domainId, dom] of byDomainEntries) {
      lines.push(
        `  ${domainId.padEnd(22)} | ${String(dom.testCount).padStart(5)} | ${String(dom.fileCount).padStart(7)} | ${dom.overall.linePct.toFixed(2).padStart(6)}% | ${dom.overall.branchPct.toFixed(1).padStart(6)}% | ${dom.overall.functionPct.toFixed(1).padStart(5)}%`
      );
    }
  }
  if (summary?.scope) {
    lines.push("");
    lines.push(...formatScopeLines(summary.scope));
  }
  return lines.join("\n");
}

function formatScopeLines(scope) {
  const lines = ["[check-coverage] Scope inventory:"];
  for (const d of scope.instrumentedDomains ?? []) {
    const iso = d.isolatedTestCount > 0 ? ` (isolated=${d.isolatedTestCount})` : "";
    const status = d.ready ? "ready" : "not-ready";
    const note = d.note ? ` - ${d.note}` : "";
    lines.push(`  [node-domain] ${d.id}: tests=${d.testCount}${iso}, status=${status}, cmd="${d.commandHint}"${note}`);
  }
  for (const ext of scope.nonLcovDomains ?? []) {
    lines.push(`  [non-lcov]    ${ext.id}: ${ext.scopePath} (${ext.reason}; run "${ext.commandHint}")`);
  }
  return lines;
}

export function parseDomainSpec(rawSpec, availableDomainIds = ["root", "desktop"]) {
  const raw = String(rawSpec ?? "").trim().toLowerCase();
  if (!raw || raw === "root") return ["root"];
  if (raw === "all") return [...availableDomainIds];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return ["root"];
  for (const part of parts) {
    if (part !== "root" && part !== "desktop") {
      throw new Error(`Unsupported coverage domain "${part}" (expected root, desktop, or all)`);
    }
  }
  return [...new Set(parts)];
}

export function parseCliArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    baselinePath: path.join(DEFAULT_REPO_ROOT, DEFAULT_BASELINE_REL),
    lcovOutPath: null,
    updateBaseline: false,
    json: false,
    domainSpec: "root",
    scopeOnly: false
  };
  let explicitBaseline = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--update-baseline") {
      opts.updateBaseline = true;
    } else if (arg === "--include-desktop") {
      opts.domainSpec = "all";
    } else if (arg === "--scope-only") {
      opts.scopeOnly = true;
    } else if ((arg === "--domain" || arg === "--domains") && argv[i + 1]) {
      opts.domainSpec = argv[++i];
    } else if (arg.startsWith("--domain=")) {
      opts.domainSpec = arg.slice("--domain=".length);
    } else if (arg.startsWith("--domains=")) {
      opts.domainSpec = arg.slice("--domains=".length);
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

  const discoveredIds = discoverTestDomains(opts.root).map((d) => d.id);
  opts.domains = parseDomainSpec(opts.domainSpec, discoveredIds.length > 0 ? discoveredIds : ["root"]);

  if (!explicitBaseline) {
    opts.baselinePath = path.join(opts.root, DEFAULT_BASELINE_REL);
  } else {
    opts.baselinePath = path.resolve(opts.baselinePath);
  }
  return opts;
}

export function runCoverageGate(opts) {
  const scope = inspectCoverageScope(opts.root);
  if (opts.scopeOnly) {
    return {
      ok: true,
      mode: "scope-only",
      domainsSelected: opts.domains ?? ["root"],
      scope
    };
  }

  const domainsToRun = opts.domains ?? ["root"];
  const collected = collectMultiDomainCoverage({
    repoRoot: opts.root,
    domains: domainsToRun,
    lcovOutPath: opts.lcovOutPath
  });
  const summary = {
    ...summarizeCoverage(collected.records),
    domainsExecuted: collected.domainsExecuted,
    byDomain: collected.byDomain,
    scope
  };

  if (opts.updateBaseline) {
    const baselinePayload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      maxDropPct: DEFAULT_MAX_DROP_PCT,
      domainsExecuted: collected.domainsExecuted,
      fileCount: summary.fileCount,
      overall: summary.overall,
      modules: summary.modules,
      focusModules: summary.focusModules
    };
    fs.mkdirSync(path.dirname(opts.baselinePath), { recursive: true });
    fs.writeFileSync(opts.baselinePath, `${JSON.stringify(baselinePayload, null, 2)}\n`, "utf8");
    const comparison = compareCoverageAgainstBaseline(summary, baselinePayload, DEFAULT_MAX_DROP_PCT);
    return {
      ok: true,
      updated: true,
      baselinePath: opts.baselinePath,
      domainsExecuted: collected.domainsExecuted,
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
    domainsExecuted: collected.domainsExecuted,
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
    } else if (result.mode === "scope-only") {
      process.stdout.write(`${formatScopeLines(result.scope).join("\n")}\n`);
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
