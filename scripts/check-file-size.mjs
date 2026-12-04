#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_MAX_LINES = 800;

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IGNORED_DIRS = new Set(["node_modules", "dist", "target", ".git", "build-resources", "release"]);

const DEFAULT_SCAN_TARGETS = [
  { dir: "desktop/src", exts: /\.(ts|tsx)$/, excludeDirs: new Set() },
  { dir: "src", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: "packages", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: "scripts", exts: /\.mjs$/, excludeDirs: new Set() },
  { dir: ".pi/extensions", exts: /\.(ts|tsx|mjs)$/, excludeDirs: new Set(["vendor"]) }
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

/** 解析命令行参数：支持 --max-lines <N>、--json、--strict 与 --root <dir> */
export function parseCheckFileSizeArgs(argv = []) {
  let maxLines = DEFAULT_MAX_LINES;
  let json = false;
  let strict = false;
  let repoRoot = DEFAULT_ROOT;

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
    } else if (token === "--max-lines" || token.startsWith("--max-lines=")) {
      const raw = token.includes("=") ? token.slice("--max-lines=".length) : readValue(i, "--max-lines");
      if (!token.includes("=")) i += 1;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--max-lines 取值无效："${raw}"（必须为正整数）`);
      }
      maxLines = parsed;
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

  return { maxLines, json, strict, repoRoot };
}

/** 扫描源码文件行数并输出超出上限的汇总统计 */
export function checkFileSizes({
  repoRoot = DEFAULT_ROOT,
  maxLines = DEFAULT_MAX_LINES
} = {}) {
  const entries = collectSourceFiles(repoRoot).map(({ absFile, relFile }) => {
    const content = fs.readFileSync(absFile, "utf8");
    const lines = countFileLines(content);
    return { file: relFile, lines };
  });

  const sortedBySize = [...entries].sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
  const oversized = sortedBySize
    .filter((entry) => entry.lines > maxLines)
    .map((entry) => ({
      file: entry.file,
      lines: entry.lines,
      excess: entry.lines - maxLines
    }));

  return {
    maxLines,
    totalFiles: entries.length,
    oversizedCount: oversized.length,
    withinLimit: oversized.length === 0,
    largestFile: sortedBySize[0] ?? null,
    oversized
  };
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

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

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

  const report = checkFileSizes({
    repoRoot: args.repoRoot,
    maxLines: args.maxLines
  });
  const ok = args.strict ? report.withinLimit : true;

  // 避免在 stdout/stderr 管道尚未排空前调用 process.exit() 导致 Linux 管道输出被提前截断
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ...report, strict: args.strict, ok }, null, 2)}\n`);
  } else {
    const lines = formatSummaryLines(report);
    if (lines.length > 0) {
      process.stdout.write(`${lines.join("\n")}\n`);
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
