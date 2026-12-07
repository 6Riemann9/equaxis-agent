#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const DEFAULT_BASELINE_REL = path.join("scripts", "i18n-ratchet-baseline.json");

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIR = path.join("desktop", "src");
const TARGET_EXT_RE = /\.(ts|tsx)$/i;
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "target", ".git"]);
const EXACT_ISZH_RE = /\bisZh\s*\?/g;

function walkTargetFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTargetFiles(full));
    } else if (entry.isFile() && TARGET_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** 收集待扫描的 desktop/src TypeScript / TSX 源码文件（按相对路径排序） */
export function collectI18nScanFiles(repoRoot = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const absDir = path.join(resolvedRoot, SCAN_DIR);
  const files = [];
  for (const absFile of walkTargetFiles(absDir)) {
    const relFile = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
    files.push({ absFile, relFile });
  }
  return files.sort((a, b) => a.relFile.localeCompare(b.relFile));
}

function scriptKindForFile(filePath) {
  return String(filePath).toLowerCase().endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
}

/**
 * 使用 TypeScript Compiler API 扫描单个文件内的 `isZh ? ... : ...` 条件表达式。
 * 自动覆盖单行多个与跨行三元表达式，同时忽略注释与字符串字面量中的误匹配。
 */
export function scanFileIsZhTernaries(code, relFile = "<memory>") {
  const sourceFile = ts.createSourceFile(
    relFile,
    code,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(relFile)
  );
  const findings = [];

  const visit = (node) => {
    if (
      ts.isConditionalExpression(node) &&
      ts.isIdentifier(node.condition) &&
      node.condition.text === "isZh"
    ) {
      const startPos = node.condition.getStart(sourceFile);
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(startPos);
      findings.push({
        file: relFile,
        line: line + 1,
        column: character + 1,
        snippet: code
          .slice(startPos, Math.min(code.length, node.questionToken.getEnd() + 48))
          .replace(/\s+/g, " ")
          .trim()
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

/** 解析命令行参数：支持 --baseline <path>、--update-baseline、--strict、--json 与 --root <dir> */
export function parseI18nRatchetArgs(argv = []) {
  let repoRoot = DEFAULT_ROOT;
  let explicitBaseline = null;
  let updateBaseline = false;
  let strict = false;
  let json = false;

  const readValue = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") {
      json = true;
    } else if (token === "--strict") {
      strict = true;
    } else if (token === "--update-baseline") {
      updateBaseline = true;
    } else if (token === "--baseline" || token.startsWith("--baseline=")) {
      const raw = token.includes("=")
        ? token.slice("--baseline=".length)
        : readValue(i, "--baseline");
      if (!token.includes("=")) i += 1;
      if (!raw.trim()) {
        throw new Error("--baseline 不能为空");
      }
      explicitBaseline = path.resolve(raw);
    } else if (token === "--root" || token.startsWith("--root=")) {
      const raw = token.includes("=") ? token.slice("--root=".length) : readValue(i, "--root");
      if (!token.includes("=")) i += 1;
      if (!raw.trim()) {
        throw new Error("--root 不能为空");
      }
      repoRoot = path.resolve(raw);
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  const baselinePath = explicitBaseline ?? path.join(repoRoot, DEFAULT_BASELINE_REL);
  return {
    repoRoot,
    baselinePath,
    hasExplicitBaseline: explicitBaseline !== null,
    updateBaseline,
    strict,
    json
  };
}

function normalizeBaseline(rawBaseline) {
  const source =
    rawBaseline && typeof rawBaseline === "object" && !Array.isArray(rawBaseline)
      ? rawBaseline.files &&
        typeof rawBaseline.files === "object" &&
        !Array.isArray(rawBaseline.files)
        ? rawBaseline.files
        : rawBaseline
      : {};

  const files = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "version" || key === "totalHits" || key === "totalExactMatches") continue;
    const count = Number(value);
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`基线文件条目 "${key}" 的计数无效：${String(value)}`);
    }
    const normalizedKey = String(key).replace(/\\/g, "/");
    if (count > 0) {
      files[normalizedKey] = count;
    }
  }
  const sumFromFiles = Object.values(files).reduce((acc, n) => acc + n, 0);
  const rawTotal = rawBaseline?.totalHits;
  const totalHits =
    typeof rawTotal === "number" && Number.isInteger(rawTotal) && rawTotal >= 0
      ? rawTotal
      : sumFromFiles;
  return { files, totalHits };
}

function readBaselineFile(baselinePath) {
  const raw = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  return normalizeBaseline(raw);
}

/** 扫描 desktop/src 中的 `isZh ?` 命中数并执行棘轮基线 / 严格模式校验 */
export function checkI18nRatchet({
  repoRoot = DEFAULT_ROOT,
  baselinePath,
  hasExplicitBaseline = false,
  baseline,
  updateBaseline = false,
  strict = false
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedBaselinePath = baselinePath
    ? path.resolve(baselinePath)
    : path.join(resolvedRoot, DEFAULT_BASELINE_REL);

  const files = collectI18nScanFiles(resolvedRoot);
  const currentCounts = {};
  const findingsByFile = new Map();
  let totalHits = 0;
  let totalExactMatches = 0;

  for (const { absFile, relFile } of files) {
    const code = fs.readFileSync(absFile, "utf8");
    const findings = scanFileIsZhTernaries(code, relFile);
    const exactCount = (code.match(EXACT_ISZH_RE) ?? []).length;
    totalExactMatches += exactCount;
    if (findings.length === 0) continue;

    totalHits += findings.length;
    currentCounts[relFile] = findings.length;
    findingsByFile.set(relFile, findings);
  }

  const sortedCurrentCounts = Object.fromEntries(
    Object.entries(currentCounts).sort(([a], [b]) => a.localeCompare(b))
  );

  if (updateBaseline) {
    const payload = {
      version: 1,
      totalHits,
      totalExactMatches,
      files: sortedCurrentCounts
    };
    fs.mkdirSync(path.dirname(resolvedBaselinePath), { recursive: true });
    fs.writeFileSync(resolvedBaselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return {
      ok: true,
      mode: "update-baseline",
      strict,
      updatedBaseline: true,
      baselinePath: path.relative(resolvedRoot, resolvedBaselinePath).replace(/\\/g, "/"),
      filesChecked: files.length,
      filesWithHits: Object.keys(sortedCurrentCounts).length,
      totalHits,
      totalExactMatches,
      baselineTotal: totalHits,
      canUpdateBaseline: false,
      currentCounts: sortedCurrentCounts,
      violations: [],
      improvedFiles: []
    };
  }

  if (strict) {
    const violations = Object.entries(sortedCurrentCounts).map(([file, count]) => ({
      file,
      kind: "strict-iszh-ternary",
      count,
      allowed: 0,
      hits: findingsByFile.get(file) ?? []
    }));
    return {
      ok: violations.length === 0,
      mode: "strict",
      strict: true,
      updatedBaseline: false,
      baselinePath: path.relative(resolvedRoot, resolvedBaselinePath).replace(/\\/g, "/"),
      filesChecked: files.length,
      filesWithHits: Object.keys(sortedCurrentCounts).length,
      totalHits,
      totalExactMatches,
      baselineTotal: 0,
      canUpdateBaseline: false,
      currentCounts: sortedCurrentCounts,
      violations,
      improvedFiles: []
    };
  }

  let baselineFiles = {};
  let baselineTotal = 0;
  if (baseline !== undefined) {
    const normalized = normalizeBaseline(baseline);
    baselineFiles = normalized.files;
    baselineTotal = normalized.totalHits;
  } else if (fs.existsSync(resolvedBaselinePath)) {
    const loaded = readBaselineFile(resolvedBaselinePath);
    baselineFiles = loaded.files;
    baselineTotal = loaded.totalHits;
  } else if (hasExplicitBaseline) {
    throw new Error(`找不到基线文件：${resolvedBaselinePath}`);
  } else {
    throw new Error(`找不到基线文件：${resolvedBaselinePath}（请先运行 --update-baseline）`);
  }

  const violations = [];
  for (const [file, count] of Object.entries(sortedCurrentCounts)) {
    const allowed = baselineFiles[file] ?? 0;
    if (allowed === 0) {
      violations.push({
        file,
        kind: "new-iszh-ternary",
        count,
        allowed: 0,
        hits: findingsByFile.get(file) ?? []
      });
    } else if (count > allowed) {
      violations.push({
        file,
        kind: "ratchet-exceeded",
        count,
        allowed,
        hits: findingsByFile.get(file) ?? []
      });
    }
  }

  if (totalHits > baselineTotal) {
    violations.push({
      file: "<total>",
      kind: "total-exceeded",
      count: totalHits,
      allowed: baselineTotal,
      hits: []
    });
  }

  const improvedFiles = [];
  for (const [file, baseCount] of Object.entries(baselineFiles)) {
    const currentCount = sortedCurrentCounts[file] ?? 0;
    if (currentCount < baseCount) {
      improvedFiles.push({
        file,
        baseline: baseCount,
        current: currentCount,
        reduced: baseCount - currentCount
      });
    }
  }

  const canUpdateBaseline =
    violations.length === 0 && (totalHits < baselineTotal || improvedFiles.length > 0);

  return {
    ok: violations.length === 0,
    mode: "ratchet",
    strict: false,
    updatedBaseline: false,
    baselinePath: path.relative(resolvedRoot, resolvedBaselinePath).replace(/\\/g, "/"),
    filesChecked: files.length,
    filesWithHits: Object.keys(sortedCurrentCounts).length,
    totalHits,
    totalExactMatches,
    baselineTotal,
    canUpdateBaseline,
    currentCounts: sortedCurrentCounts,
    violations,
    improvedFiles
  };
}

function formatViolationLines(report) {
  const lines = [];
  for (const v of report.violations) {
    const header =
      v.kind === "new-iszh-ternary"
        ? `[i18n-ratchet] ${v.file}: ${v.count} 'isZh ?' occurrence(s) in file not allowed by baseline (allowed: 0)`
        : v.kind === "total-exceeded"
          ? `[i18n-ratchet] total 'isZh ?' hits (${v.count}) exceeds baseline (${v.allowed})`
          : v.kind === "strict-iszh-ternary"
            ? `[i18n-ratchet] ${v.file}: ${v.count} 'isZh ?' occurrence(s) in --strict mode`
            : `[i18n-ratchet] ${v.file}: ${v.count} 'isZh ?' occurrence(s) exceeds baseline (${v.allowed})`;
    lines.push(header);
    for (const hit of v.hits.slice(0, 12)) {
      lines.push(`  - ${hit.file}:${hit.line}:${hit.column}: ${hit.snippet}`);
    }
    if (v.hits.length > 12) {
      lines.push(`  - ... 其余 ${v.hits.length - 12} 处已省略`);
    }
  }
  return lines;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    // catch-ok: realpathSync 在虚拟或符号路径失败时回退至 import.meta.url 比对
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

function runCheckI18nRatchetCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseI18nRatchetArgs(argv);
  } catch (err) {
    process.stderr.write(
      `[i18n-ratchet] 参数错误：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = checkI18nRatchet(args);
  } catch (err) {
    process.stderr.write(
      `[i18n-ratchet] 执行失败：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (report.updatedBaseline) {
    process.stdout.write(
      `[i18n-ratchet] 已更新基线 ${report.baselinePath}：扫描 ${report.filesChecked} 个文件，剩余 'isZh ?' ${report.totalHits} 处（正则匹配 ${report.totalExactMatches} 处，分布于 ${report.filesWithHits} 个文件）。\n`
    );
    process.exitCode = 0;
    return;
  }

  if (!report.ok) {
    for (const line of formatViolationLines(report)) {
      process.stderr.write(`${line}\n`);
    }
    process.stderr.write(
      `[i18n-ratchet] 校验失败：共 ${report.violations.length} 项超基线/新增 'isZh ?'（请迁移至 desktop/src/renderer/lib/locales/* 并使用 useT()）。\n`
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `i18n-ratchet: OK (${report.filesChecked} files checked; isZh?=${report.totalHits}/${report.baselineTotal}, regex=${report.totalExactMatches})\n`
  );
  if (report.canUpdateBaseline) {
    process.stdout.write(
      `[i18n-ratchet] 提示：当前 'isZh ?' 总数 (${report.totalHits}) 低于基线 (${report.baselineTotal})，可运行 node scripts/check-i18n-ratchet.mjs --update-baseline 收紧基线。\n`
    );
  }
  process.exitCode = 0;
}

if (isEntrypoint) {
  runCheckI18nRatchetCli();
}
