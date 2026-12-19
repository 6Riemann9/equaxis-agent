#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const DEFAULT_BASELINE_REL = "scripts/error-visibility-baseline.json";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_TARGETS = ["src", "packages", "scripts", path.join("desktop", "src"), path.join(".pi", "extensions")];
const TARGET_EXT_RE = /\.(mjs|js|ts|tsx)$/i;
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "target", ".git", "vendor"]);
const CATCH_OK_MARKER_RE = /(?:^|\s)catch-ok\s*:(.*)$/;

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

/** 收集待进行错误可见性扫描的源码文件列表（按相对路径排序） */
export function collectErrorVisibilityFiles(repoRoot = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const seen = new Set();
  const files = [];

  for (const targetDir of SCAN_TARGETS) {
    const absDir = path.join(resolvedRoot, targetDir);
    for (const absFile of walkTargetFiles(absDir)) {
      const relFile = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
      if (seen.has(relFile)) continue;
      seen.add(relFile);
      files.push({ absFile, relFile });
    }
  }

  return files.sort((a, b) => a.relFile.localeCompare(b.relFile));
}

function scriptKindForFile(filePath) {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/**
 * 解析单条注释文本中的 `catch-ok: <reason>` 豁免标注。
 * 仅有 `catch-ok:` 而无非空原因时视为无效标注（不予豁免）。
 */
export function extractCatchOkReason(commentText) {
  if (typeof commentText !== "string") {
    return { found: false, valid: false, reason: null };
  }

  let normalizedBody = "";
  if (commentText.startsWith("//")) {
    normalizedBody = commentText.slice(2).trim();
  } else if (commentText.startsWith("/*")) {
    const inner = commentText.endsWith("*/") ? commentText.slice(2, -2) : commentText.slice(2);
    normalizedBody = inner
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*\*\s?/, "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
  } else {
    return { found: false, valid: false, reason: null };
  }

  const match = CATCH_OK_MARKER_RE.exec(normalizedBody);
  if (!match) {
    return { found: false, valid: false, reason: null };
  }

  const reason = match[1].trim();
  // 必须包含可读文字或数字，防止空原因或仅写标点占位
  const valid = reason.length > 0 && /[\p{L}\p{N}]/u.test(reason);
  return {
    found: true,
    valid,
    reason: valid ? reason : ""
  };
}

function collectAdjacentCatchComments(catchNode, sourceFile, code) {
  const lineOf = (pos) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const catchStartPos = catchNode.getStart(sourceFile);
  const catchEndPos = catchNode.block.getEnd();
  const catchStartLine = lineOf(catchStartPos);
  const catchEndLine = lineOf(catchEndPos);

  const inClause = [];
  const children = catchNode.getChildren(sourceFile);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child === catchNode.block) break;
    if (i > 0) {
      inClause.push(...(ts.getLeadingCommentRanges(code, child.getFullStart()) ?? []));
    }
    inClause.push(...(ts.getTrailingCommentRanges(code, child.getEnd()) ?? []));
  }

  const blockChildren = catchNode.block.getChildren(sourceFile);
  const openBrace = blockChildren[0];
  const closeBrace = blockChildren[blockChildren.length - 1];
  inClause.push(...(ts.getLeadingCommentRanges(code, catchNode.block.getFullStart()) ?? []));
  if (openBrace) {
    inClause.push(...(ts.getTrailingCommentRanges(code, openBrace.getEnd()) ?? []));
  }
  if (closeBrace) {
    inClause.push(...(ts.getLeadingCommentRanges(code, closeBrace.getFullStart()) ?? []));
  }

  const prevCandidates = [...(ts.getLeadingCommentRanges(code, catchNode.getFullStart()) ?? [])];
  if (ts.isTryStatement(catchNode.parent)) {
    const tryStmt = catchNode.parent;
    const tryChildren = tryStmt.tryBlock.getChildren(sourceFile);
    const tryCloseBrace = tryChildren[tryChildren.length - 1];
    prevCandidates.push(...(ts.getLeadingCommentRanges(code, tryStmt.getFullStart()) ?? []));
    if (tryCloseBrace) {
      prevCandidates.push(...(ts.getLeadingCommentRanges(code, tryCloseBrace.getFullStart()) ?? []));
    }
    prevCandidates.push(...(ts.getTrailingCommentRanges(code, tryStmt.tryBlock.getEnd()) ?? []));
  }

  const adjacentBefore = prevCandidates.filter((range) => {
    const endLine = lineOf(range.end);
    return endLine === catchStartLine - 1 || endLine === catchStartLine;
  });

  const blockEndTrailing = (ts.getTrailingCommentRanges(code, catchEndPos) ?? []).filter(
    (range) => lineOf(range.pos) === catchEndLine
  );

  const merged = [...inClause, ...adjacentBefore, ...blockEndTrailing];
  const deduped = [...new Map(merged.map((range) => [range.pos, range])).values()].sort(
    (a, b) => a.pos - b.pos
  );

  return deduped.map((range) => ({
    line: lineOf(range.pos),
    text: code.slice(range.pos, range.end)
  }));
}

/**
 * 使用 TypeScript Compiler API 扫描单个文件内的空 catch 块（`block.statements.length === 0`），
 * 并校验紧邻注释是否带有显式原因的 `catch-ok: <reason>` 豁免标注。
 */
export function scanFileEmptyCatches(code, relFile = "<memory>") {
  const sourceFile = ts.createSourceFile(
    relFile,
    code,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(relFile)
  );
  const findings = [];

  const visit = (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const startPos = node.getStart(sourceFile);
      const endPos = node.block.getEnd();
      const line = sourceFile.getLineAndCharacterOfPosition(startPos).line + 1;
      const endLine = sourceFile.getLineAndCharacterOfPosition(endPos).line + 1;
      const comments = collectAdjacentCatchComments(node, sourceFile, code);

      let exemptReason = null;
      let invalidMarker = false;
      for (const comment of comments) {
        const parsed = extractCatchOkReason(comment.text);
        if (parsed.valid) {
          exemptReason = parsed.reason;
          break;
        }
        if (parsed.found) {
          invalidMarker = true;
        }
      }

      findings.push({
        file: relFile,
        line,
        endLine,
        exempt: exemptReason !== null,
        reason: exemptReason,
        invalidMarker,
        snippet: code.slice(startPos, endPos).replace(/\s+/g, " ").trim().slice(0, 140)
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

/** 解析命令行参数：支持 --baseline <path>、--update-baseline、--strict、--json 与 --root <dir> */
export function parseErrorVisibilityArgs(argv = []) {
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

function normalizeBaselineFiles(rawBaseline) {
  const source =
    rawBaseline && typeof rawBaseline === "object" && !Array.isArray(rawBaseline)
      ? rawBaseline.files && typeof rawBaseline.files === "object" && !Array.isArray(rawBaseline.files)
        ? rawBaseline.files
        : rawBaseline
      : {};

  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "version" || key === "totalUnexempted") continue;
    const count = Number(value);
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`基线文件条目 "${key}" 的计数无效：${String(value)}`);
    }
    const normalizedKey = String(key).replace(/\\/g, "/");
    if (count > 0) {
      out[normalizedKey] = count;
    }
  }
  return out;
}

function readBaselineFile(baselinePath) {
  const raw = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  return normalizeBaselineFiles(raw);
}

/** 扫描仓库空 catch 并执行棘轮基线 / 严格模式校验 */
export function checkErrorVisibility({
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

  const files = collectErrorVisibilityFiles(resolvedRoot);
  const fileReports = [];
  const currentCounts = {};
  const unexemptedByFile = new Map();

  let totalEmpty = 0;
  let totalExempted = 0;
  let totalUnexempted = 0;

  for (const { absFile, relFile } of files) {
    const code = fs.readFileSync(absFile, "utf8");
    const findings = scanFileEmptyCatches(code, relFile);
    if (findings.length === 0) continue;

    const unexempted = findings.filter((item) => !item.exempt);
    const exemptedCount = findings.length - unexempted.length;
    totalEmpty += findings.length;
    totalExempted += exemptedCount;
    totalUnexempted += unexempted.length;

    fileReports.push({
      file: relFile,
      totalEmpty: findings.length,
      exempted: exemptedCount,
      unexempted: unexempted.length,
      findings
    });

    if (unexempted.length > 0) {
      currentCounts[relFile] = unexempted.length;
      unexemptedByFile.set(relFile, unexempted);
    }
  }

  const sortedCurrentCounts = Object.fromEntries(
    Object.entries(currentCounts).sort(([a], [b]) => a.localeCompare(b))
  );

  if (updateBaseline) {
    const payload = {
      version: 1,
      totalUnexempted,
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
      totalEmpty,
      totalExempted,
      totalUnexempted,
      baselineTotal: totalUnexempted,
      canUpdateBaseline: false,
      violations: [],
      improvedFiles: [],
      fileReports
    };
  }

  if (strict) {
    const violations = Object.entries(sortedCurrentCounts).map(([file, count]) => ({
      file,
      kind: "strict-empty-catch",
      count,
      allowed: 0,
      catches: unexemptedByFile.get(file) ?? []
    }));
    return {
      ok: violations.length === 0,
      mode: "strict",
      strict: true,
      updatedBaseline: false,
      baselinePath: path.relative(resolvedRoot, resolvedBaselinePath).replace(/\\/g, "/"),
      filesChecked: files.length,
      totalEmpty,
      totalExempted,
      totalUnexempted,
      baselineTotal: 0,
      canUpdateBaseline: false,
      violations,
      improvedFiles: [],
      fileReports
    };
  }

  let baselineFiles = {};
  if (baseline !== undefined) {
    baselineFiles = normalizeBaselineFiles(baseline);
  } else if (fs.existsSync(resolvedBaselinePath)) {
    baselineFiles = readBaselineFile(resolvedBaselinePath);
  } else if (hasExplicitBaseline) {
    throw new Error(`找不到基线文件：${resolvedBaselinePath}`);
  }

  const violations = [];
  for (const [file, count] of Object.entries(sortedCurrentCounts)) {
    const allowed = baselineFiles[file] ?? 0;
    if (allowed === 0) {
      violations.push({
        file,
        kind: "new-empty-catch",
        count,
        allowed: 0,
        catches: unexemptedByFile.get(file) ?? []
      });
    } else if (count > allowed) {
      violations.push({
        file,
        kind: "ratchet-exceeded",
        count,
        allowed,
        catches: unexemptedByFile.get(file) ?? []
      });
    }
  }

  const improvedFiles = [];
  let baselineTotal = 0;
  for (const [file, baseCount] of Object.entries(baselineFiles)) {
    baselineTotal += baseCount;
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
    violations.length === 0 && (totalUnexempted < baselineTotal || improvedFiles.length > 0);

  return {
    ok: violations.length === 0,
    mode: "ratchet",
    strict: false,
    updatedBaseline: false,
    baselinePath: path.relative(resolvedRoot, resolvedBaselinePath).replace(/\\/g, "/"),
    filesChecked: files.length,
    totalEmpty,
    totalExempted,
    totalUnexempted,
    baselineTotal,
    canUpdateBaseline,
    violations,
    improvedFiles,
    fileReports
  };
}

function formatViolationLines(report) {
  const lines = [];
  for (const v of report.violations) {
    const header =
      v.kind === "new-empty-catch"
        ? `[error-visibility] ${v.file}: ${v.count} unexempted empty catch block(s) in file not allowed by baseline (allowed: 0)`
        : v.kind === "strict-empty-catch"
          ? `[error-visibility] ${v.file}: ${v.count} unexempted empty catch block(s) in --strict mode`
          : `[error-visibility] ${v.file}: ${v.count} unexempted empty catch block(s) exceeds baseline (${v.allowed})`;
    lines.push(header);
    for (const item of v.catches) {
      const markerHint = item.invalidMarker
        ? " (found 'catch-ok:' without non-empty reason)"
        : "";
      lines.push(`  - ${item.file}:${item.line}${markerHint}: ${item.snippet}`);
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
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

function runCheckErrorVisibilityCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseErrorVisibilityArgs(argv);
  } catch (err) {
    process.stderr.write(
      `[error-visibility] 参数错误：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = checkErrorVisibility(args);
  } catch (err) {
    process.stderr.write(
      `[error-visibility] 执行失败：${err instanceof Error ? err.message : String(err)}\n`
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
      `[error-visibility] 已更新基线 ${report.baselinePath}：扫描 ${report.filesChecked} 个文件，未豁免空 catch ${report.totalUnexempted} 个（已豁免 ${report.totalExempted} 个）。\n`
    );
    process.exitCode = 0;
    return;
  }

  if (!report.ok) {
    for (const line of formatViolationLines(report)) {
      process.stderr.write(`${line}\n`);
    }
    process.stderr.write(
      `[error-visibility] 校验失败：共 ${report.violations.length} 个文件存在新增或超基线未豁免空 catch（请补全诊断日志/处理逻辑，或补充 '// catch-ok: <具体原因>'）。\n`
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `error-visibility: OK (${report.filesChecked} files checked; unexempted=${report.totalUnexempted}/${report.baselineTotal}, exempted=${report.totalExempted})\n`
  );
  if (report.canUpdateBaseline) {
    process.stdout.write(
      `[error-visibility] 提示：当前未豁免总数 (${report.totalUnexempted}) 低于基线 (${report.baselineTotal})，可运行 node scripts/check-error-visibility.mjs --update-baseline 收紧基线。\n`
    );
  }
  process.exitCode = 0;
}

if (isEntrypoint) {
  runCheckErrorVisibilityCli();
}
