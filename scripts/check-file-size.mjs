#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripRustCfgTest } from "./lib/rust-cfg-test.mjs";

export { stripRustCfgTest };

export const DEFAULT_MAX_LINES = 1500;
export const DEFAULT_BASELINE_REL_PATH = path.join("scripts", "file-size-baseline.json");

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "target",
  ".git",
  "build-resources",
  "release",
  ".dart_tool",
  ".wrangler"
]);

const DEFAULT_SCAN_TARGETS = [
  { dir: "desktop/src", exts: /\.(ts|tsx)$/, excludeDirs: new Set() },
  { dir: "src", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: "packages", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: "scripts", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: ".pi/extensions", exts: /\.(ts|tsx|mjs)$/, excludeDirs: new Set(["vendor"]) },
  { dir: "crates/equaxis-native/src", exts: /\.rs$/, excludeDirs: new Set() },
  { dir: "relay/src", exts: /\.(ts|tsx|mjs|js)$/, excludeDirs: new Set() },
  { dir: "mobile/lib", exts: /\.dart$/, excludeDirs: new Set() }
];

function walkFiles(dir, { exts, excludeDirs = new Set() }) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || excludeDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { exts, excludeDirs }));
    } else if (entry.isFile() && exts.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** 收集仓库内待统计体积的源码文件列表（按相对路径排序） */
export function collectSourceFiles(repoRoot = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const seen = new Set();
  const files = [];

  for (const target of DEFAULT_SCAN_TARGETS) {
    const absDir = path.join(resolvedRoot, target.dir);
    for (const absFile of walkFiles(absDir, target)) {
      const rel = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
      if (seen.has(rel)) continue;
      seen.add(rel);
      files.push({ absFile, relFile: rel });
    }
  }

  return files.sort((a, b) => a.relFile.localeCompare(b.relFile));
}

/** 计算文本行数（与 wc -l 语义保持一致，末尾换行符不额外计一行） */
export function countFileLines(content) {
  if (!content) return 0;
  let newlines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) newlines += 1;
  }
  return content.endsWith("\n") ? newlines : newlines + 1;
}

/** 按文件类型计算有效源码行数（`.rs` 自动剔除 `#[cfg(test)]` 段落，其余保持原行数语义） */
export function countSourceFileLines(content, filePath = "") {
  if (typeof filePath === "string" && filePath.toLowerCase().endsWith(".rs")) {
    return countFileLines(stripRustCfgTest(content));
  }
  return countFileLines(content);
}

/** 解析默认 baseline 路径 */
export function resolveDefaultBaselinePath(repoRoot = DEFAULT_ROOT) {
  return path.join(path.resolve(repoRoot), DEFAULT_BASELINE_REL_PATH);
}

/** 解析命令行参数：支持 --max-lines <N>、--json、--strict、--root <dir>、--baseline [path]、--update-baseline 与 --allow-increase */
export function parseCheckFileSizeArgs(argv = []) {
  let maxLines = DEFAULT_MAX_LINES;
  let hasExplicitMaxLines = false;
  let json = false;
  let strict = false;
  let repoRoot = DEFAULT_ROOT;
  let useBaseline = false;
  let explicitBaselinePath = null;
  let updateBaseline = false;
  let allowIncrease = false;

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
    } else if (token === "--allow-increase") {
      allowIncrease = true;
    } else if (token === "--baseline" || token.startsWith("--baseline=")) {
      useBaseline = true;
      if (token.includes("=")) {
        const raw = token.slice("--baseline=".length);
        if (!raw.trim()) {
          throw new Error("--baseline 不能为空");
        }
        explicitBaselinePath = path.resolve(raw);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          if (!next.trim()) {
            throw new Error("--baseline 不能为空");
          }
          explicitBaselinePath = path.resolve(next);
          i += 1;
        }
      }
    } else if (token === "--max-lines" || token.startsWith("--max-lines=")) {
      const raw = token.includes("=") ? token.slice("--max-lines=".length) : readValue(i, "--max-lines");
      if (!token.includes("=")) i += 1;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--max-lines 取值无效："${raw}"（必须为正整数）`);
      }
      maxLines = parsed;
      hasExplicitMaxLines = true;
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

  const baselinePath = explicitBaselinePath ?? resolveDefaultBaselinePath(repoRoot);
  return {
    maxLines,
    hasExplicitMaxLines,
    json,
    strict,
    repoRoot,
    useBaseline,
    baselinePath,
    updateBaseline,
    allowIncrease
  };
}

/** 加载并规范化文件行数基线映射（兼容 `{ files: { ... } }` 与扁平 `{ [file]: lines }`） */
export function loadFileSizeBaseline(baselinePath) {
  const resolved = path.resolve(baselinePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`基线文件不存在：${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new Error(`基线文件 JSON 解析失败（${resolved}）：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`基线文件格式无效（${resolved}）：顶层必须为对象`);
  }
  const rawFiles =
    parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)
      ? parsed.files
      : parsed;

  const files = {};
  for (const [rawKey, rawVal] of Object.entries(rawFiles)) {
    if (rawKey === "version" || rawKey === "maxLines" || rawKey === "files") continue;
    const normKey = rawKey.replace(/\\/g, "/");
    if (typeof rawVal !== "number" || !Number.isInteger(rawVal) || rawVal < 1) {
      throw new Error(`基线条目行数无效（${normKey}）：${String(rawVal)}`);
    }
    files[normKey] = rawVal;
  }

  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    maxLines: typeof parsed.maxLines === "number" ? parsed.maxLines : null,
    files
  };
}

/** 生成规范排序的基线 JSON 数据并写入磁盘 */
export function writeFileSizeBaseline(baselinePath, report) {
  const resolved = path.resolve(baselinePath);
  const files = {};
  const sorted = [...report.oversized].sort((a, b) => a.file.localeCompare(b.file));
  for (const entry of sorted) {
    files[entry.file.replace(/\\/g, "/")] = entry.lines;
  }
  const payload = {
    version: 1,
    maxLines: report.maxLines,
    files
  };
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return payload;
}

/** 基于当前扫描报告与基线映射执行棘轮校验 */
export function evaluateBaselineRatchet(report, baselineFiles) {
  const violations = [];
  const lineMap = new Map();

  for (const entry of report.oversized) {
    const file = entry.file.replace(/\\/g, "/");
    lineMap.set(file, entry.lines);
    if (!Object.hasOwn(baselineFiles, file)) {
      violations.push({
        kind: "new_oversized",
        file,
        lines: entry.lines,
        maxLines: report.maxLines,
        excess: entry.excess
      });
    } else if (entry.lines > baselineFiles[file]) {
      violations.push({
        kind: "regressed",
        file,
        lines: entry.lines,
        baselineLines: baselineFiles[file],
        delta: entry.lines - baselineFiles[file]
      });
    }
  }

  const improved = [];
  for (const [file, baselineLines] of Object.entries(baselineFiles)) {
    const currentLines = lineMap.get(file);
    if (currentLines === undefined) {
      improved.push({ file, baselineLines, currentLines: null, status: "resolved" });
    } else if (currentLines < baselineLines) {
      improved.push({ file, baselineLines, currentLines, status: "shrunk" });
    }
  }

  return {
    ok: violations.length === 0,
    baselineCount: Object.keys(baselineFiles).length,
    violationCount: violations.length,
    improvedCount: improved.length,
    violations,
    improved
  };
}

/** 校验 `--update-baseline` 是否出现回归增长（只允许单调下调或清零，除非显式 `--allow-increase`） */
export function validateBaselineMonotonicUpdate(report, existingBaseline, { allowIncrease = false } = {}) {
  if (!existingBaseline || allowIncrease) {
    return { ok: true, regressions: [] };
  }

  const regressions = [];
  const oldMax =
    typeof existingBaseline.maxLines === "number" && Number.isInteger(existingBaseline.maxLines)
      ? existingBaseline.maxLines
      : null;
  const oldFiles = existingBaseline.files ?? {};

  if (oldMax !== null && report.maxLines > oldMax) {
    regressions.push({
      kind: "max_lines_increased",
      file: "<maxLines>",
      lines: report.maxLines,
      baselineLines: oldMax,
      delta: report.maxLines - oldMax
    });
  }

  for (const entry of report.oversized) {
    const file = entry.file.replace(/\\/g, "/");
    if (Object.hasOwn(oldFiles, file)) {
      if (entry.lines > oldFiles[file]) {
        regressions.push({
          kind: "regressed",
          file,
          lines: entry.lines,
          baselineLines: oldFiles[file],
          delta: entry.lines - oldFiles[file]
        });
      }
    } else if (oldMax === null || report.maxLines >= oldMax || entry.lines > oldMax) {
      const refCap = oldMax ?? report.maxLines;
      regressions.push({
        kind: "new_oversized",
        file,
        lines: entry.lines,
        baselineLines: refCap,
        delta: entry.lines - refCap
      });
    }
  }

  return {
    ok: regressions.length === 0,
    regressions
  };
}

/** 扫描源码文件行数并输出超出上限的汇总统计（可选启用基线棘轮） */
export function checkFileSizes({
  repoRoot = DEFAULT_ROOT,
  maxLines,
  baselinePath = null,
  useBaseline = false
} = {}) {
  let resolvedBaseline = null;
  let loadedBaseline = null;
  if (useBaseline) {
    resolvedBaseline = baselinePath ?? resolveDefaultBaselinePath(repoRoot);
    loadedBaseline = loadFileSizeBaseline(resolvedBaseline);
  }

  const effectiveMaxLines =
    typeof maxLines === "number"
      ? maxLines
      : loadedBaseline && typeof loadedBaseline.maxLines === "number" && loadedBaseline.maxLines > 0
        ? loadedBaseline.maxLines
        : DEFAULT_MAX_LINES;

  const entries = collectSourceFiles(repoRoot).map(({ absFile, relFile }) => {
    const content = fs.readFileSync(absFile, "utf8");
    const lines = countSourceFileLines(content, relFile);
    return { file: relFile, lines };
  });

  const sortedBySize = [...entries].sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
  const oversized = sortedBySize
    .filter((entry) => entry.lines > effectiveMaxLines)
    .map((entry) => ({
      file: entry.file,
      lines: entry.lines,
      excess: entry.lines - effectiveMaxLines
    }));

  const baseReport = {
    maxLines: effectiveMaxLines,
    totalFiles: entries.length,
    oversizedCount: oversized.length,
    withinLimit: oversized.length === 0,
    largestFile: sortedBySize[0] ?? null,
    oversized
  };

  if (useBaseline && loadedBaseline && resolvedBaseline) {
    const ratchet = evaluateBaselineRatchet(baseReport, loadedBaseline.files);
    return {
      ...baseReport,
      baselinePath: path.resolve(resolvedBaseline),
      ratchet
    };
  }

  return baseReport;
}

function escapeWorkflowCommandValue(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** 生成 GitHub Actions ::warning 文件体积注解 */
export function formatGitHubWarningAnnotation(entry, maxLines) {
  const title = escapeWorkflowCommandValue(`文件超过 ${maxLines} 行软上限`);
  const message = escapeWorkflowCommandValue(
    `${entry.file} 当前共 ${entry.lines} 行（超出 ${maxLines} 行上限 ${entry.excess} 行），建议按职责拆分为模块化子文件。`
  );
  return `::warning file=${entry.file},line=${maxLines + 1},title=${title}::${message}`;
}

/** 格式化可读汇总表输出 */
export function formatSummaryLines(report) {
  const out = [];
  out.push(
    `[file-size] 已扫描 ${report.totalFiles} 个源码文件，软上限 ${report.maxLines} 行，超限 ${report.oversizedCount} 个。`
  );
  if (report.oversized.length === 0) {
    out.push(`[file-size] 所有源码文件均在 ${report.maxLines} 行以内。`);
    return out;
  }

  const maxLineWidth = Math.max(4, ...report.oversized.map((item) => String(item.lines).length));
  const maxExcessWidth = Math.max(4, ...report.oversized.map((item) => `+${item.excess}`.length));
  out.push("");
  out.push(
    `  ${"序号".padEnd(4)}  ${"行数".padStart(maxLineWidth)}  ${"超出".padStart(maxExcessWidth)}  文件路径`
  );
  out.push(`  ${"-".repeat(4)}  ${"-".repeat(maxLineWidth)}  ${"-".repeat(maxExcessWidth)}  ${"-".repeat(48)}`);

  report.oversized.forEach((entry, idx) => {
    const rank = String(idx + 1).padStart(2);
    const linesCol = String(entry.lines).padStart(maxLineWidth);
    const excessCol = `+${entry.excess}`.padStart(maxExcessWidth);
    out.push(`  ${rank}.   ${linesCol}  ${excessCol}  ${entry.file}`);
  });

  out.push("");
  for (const entry of report.oversized) {
    out.push(formatGitHubWarningAnnotation(entry, report.maxLines));
  }
  return out;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

function formatRatchetErrorLines(ratchet) {
  return ratchet.violations.map((v) =>
    v.kind === "new_oversized"
      ? `[file-size] 基线棘轮失败（新增超限）：${v.file} 为 ${v.lines} 行（超过上限 ${v.maxLines} 行 +${v.excess}），未列入基线。`
      : `[file-size] 基线棘轮失败（存量增长）：${v.file} 为 ${v.lines} 行（超出基线 ${v.baselineLines} 行 +${v.delta}）。`
  );
}

function formatUpdateRegressionLines(regressions) {
  return regressions.map((item) => {
    if (item.kind === "max_lines_increased") {
      return `[file-size] 拒绝更新基线：阈值 maxLines 从 ${item.baselineLines} 放宽至 ${item.lines}（+ ${item.delta}），请移除放宽或显式传入 --allow-increase。`;
    }
    if (item.kind === "new_oversized") {
      return `[file-size] 拒绝更新基线（新增超限）：${item.file} 为 ${item.lines} 行（超出既有上限 ${item.baselineLines} 行 +${item.delta}），请拆分或显式传入 --allow-increase。`;
    }
    return `[file-size] 拒绝更新基线（存量增长）：${item.file} 为 ${item.lines} 行（高于当前基线 ${item.baselineLines} 行 +${item.delta}），仅允许单调下调或清零（或传入 --allow-increase）。`;
  });
}

function runCheckFileSizeCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCheckFileSizeArgs(argv);
  } catch (err) {
    process.stderr.write(
      `[file-size] 参数错误：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  let existingBaseline = null;
  if (args.updateBaseline && fs.existsSync(args.baselinePath)) {
    try {
      existingBaseline = loadFileSizeBaseline(args.baselinePath);
    } catch (err) {
      process.stderr.write(
        `[file-size] 读取现有基线失败：${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
      return;
    }
  }

  const cliMaxLines = args.hasExplicitMaxLines
    ? args.maxLines
    : args.updateBaseline && existingBaseline && typeof existingBaseline.maxLines === "number"
      ? existingBaseline.maxLines
      : undefined;

  let report;
  try {
    report = checkFileSizes({
      repoRoot: args.repoRoot,
      maxLines: cliMaxLines,
      baselinePath: args.baselinePath,
      useBaseline: args.useBaseline && !args.updateBaseline
    });
  } catch (err) {
    process.stderr.write(
      `[file-size] 检查失败：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  if (args.updateBaseline) {
    const monotonicCheck = validateBaselineMonotonicUpdate(report, existingBaseline, {
      allowIncrease: args.allowIncrease
    });
    if (!monotonicCheck.ok) {
      if (args.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ...report,
              strict: args.strict,
              baselinePath: args.baselinePath,
              updatedBaseline: false,
              regressions: monotonicCheck.regressions,
              ok: false
            },
            null,
            2
          )}\n`
        );
      } else {
        process.stderr.write(`${formatUpdateRegressionLines(monotonicCheck.regressions).join("\n")}\n`);
      }
      process.exitCode = 1;
      return;
    }

    const written = writeFileSizeBaseline(args.baselinePath, report);
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ...report,
            strict: args.strict,
            baselinePath: args.baselinePath,
            updatedBaseline: true,
            baselineCount: Object.keys(written.files).length,
            ok: true
          },
          null,
          2
        )}\n`
      );
    } else {
      process.stdout.write(
        `[file-size] 已更新基线 ${args.baselinePath}（共 ${Object.keys(written.files).length} 个超限文件，阈值 ${report.maxLines} 行）。\n`
      );
    }
    process.exitCode = 0;
    return;
  }

  const ratchetOk = report.ratchet ? report.ratchet.ok : true;
  const strictOk = args.strict ? report.withinLimit : true;
  const ok = strictOk && ratchetOk;

  // 避免在 stdout/stderr 管道尚未排空前调用 process.exit() 导致 Linux 管道输出被提前截断
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ...report, strict: args.strict, ok }, null, 2)}\n`);
  } else {
    const lines = formatSummaryLines(report);
    if (lines.length > 0) {
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    if (report.ratchet) {
      if (report.ratchet.ok) {
        process.stdout.write(
          `[file-size] 基线棘轮通过（基线 ${report.ratchet.baselineCount} 项，消减/瘦身 ${report.ratchet.improvedCount} 项）。\n`
        );
      } else {
        process.stderr.write(`${formatRatchetErrorLines(report.ratchet).join("\n")}\n`);
      }
    }
    if (args.strict && !report.withinLimit) {
      process.stderr.write(
        `[file-size] 严格模式失败：共 ${report.oversizedCount} 个源码文件超过 ${report.maxLines} 行上限。\n`
      );
    }
  }

  process.exitCode = ok ? 0 : 1;
}

if (isEntrypoint) {
  runCheckFileSizeCli();
}
