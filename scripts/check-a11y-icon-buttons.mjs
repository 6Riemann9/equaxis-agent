#!/usr/bin/env node

/**
 * 纯图标 `<button>` 无障碍标签 (`aria-label` / `aria-labelledby`) 静态 AST 门禁。
 * 使用 TypeScript Compiler API 解析 TSX AST，精确识别仅包含图标、SVG 或空内容的 `<button>`，
 * 避免正则匹配注释、字符串字面量或条件文本表达式导致的误报。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const DEFAULT_SCAN_DIR = "desktop/src/renderer";

/**
 * 并行开发期间暂由其他 Worker/集成阶段统一收口的热点文件清单。
 * 默认严格模式（不传 `--allow-pending-files`）会全部检查；仅在传入 `--allow-pending-files` 时将其降级为待收口提示。
 */
export const DEFAULT_PENDING_PARALLEL_FILES = Object.freeze([
  "desktop/src/renderer/components/SettingsModal.tsx",
  "desktop/src/renderer/components/settings/PreferencesTabs.tsx",
  "desktop/src/renderer/components/settings/ProjectsAndSessionsTabs.tsx",
  "desktop/src/renderer/components/settings/HooksOrchestratorPanel.tsx",
  "desktop/src/renderer/components/settings/SystemAndDevTabs.tsx",
  "desktop/src/renderer/components/AppPreviewPane.tsx"
]);

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "target", ".git", "release"]);
const SVG_GRAPHIC_TAGS = new Set([
  "svg",
  "path",
  "circle",
  "rect",
  "line",
  "polygon",
  "polyline",
  "ellipse",
  "g",
  "use",
  "defs",
  "clipPath",
  "linearGradient",
  "radialGradient",
  "stop"
]);
const READABLE_TEXT_RE = /[\p{L}\p{N}]/u;
const ICON_IDENTIFIER_RE = /(?:^|[_-])(icon|svg|glyph|spinner)$/i;
const ICON_PASCAL_SUFFIX_RE = /(?:Icon|Svg)$/;

function walkTsxFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsxFiles(full));
    } else if (entry.isFile() && /\.tsx$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function getTagNameText(tagName) {
  if (ts.isIdentifier(tagName)) return tagName.text;
  if (ts.isPropertyAccessExpression(tagName)) return tagName.getText();
  return "";
}

function isAriaHiddenEnabled(attributes) {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
    if (prop.name.text !== "aria-hidden") continue;
    if (!prop.initializer) return true;
    if (ts.isStringLiteral(prop.initializer)) {
      return prop.initializer.text !== "false";
    }
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      return prop.initializer.expression.kind !== ts.SyntaxKind.FalseKeyword;
    }
  }
  return false;
}

function isNonEmptyLabelExpr(expr) {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) return isNonEmptyLabelExpr(expr.expression);
  if (
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.UndefinedKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return false;
  }
  if (ts.isIdentifier(expr) && expr.text === "undefined") {
    return false;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text.trim().length > 0;
  }
  return true;
}

function hasAccessibleNameAttribute(attributes) {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
    const attrName = prop.name.text;
    if (attrName !== "aria-label" && attrName !== "aria-labelledby") continue;
    if (!prop.initializer) continue;
    if (ts.isStringLiteral(prop.initializer)) {
      if (prop.initializer.text.trim().length > 0) return true;
    } else if (ts.isJsxExpression(prop.initializer)) {
      if (isNonEmptyLabelExpr(prop.initializer.expression)) return true;
    }
  }
  return false;
}

function extractTitleHint(attributes, sourceFile) {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
    if (prop.name.text !== "title" || !prop.initializer) continue;
    if (ts.isStringLiteral(prop.initializer)) {
      return prop.initializer.text.trim();
    }
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      return prop.initializer.expression.getText(sourceFile).replace(/\s+/g, " ").trim();
    }
  }
  return "";
}

function isLikelyIconExpression(expr) {
  if (ts.isIdentifier(expr)) {
    return ICON_IDENTIFIER_RE.test(expr.text) || ICON_PASCAL_SUFFIX_RE.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return (
      ICON_IDENTIFIER_RE.test(expr.name.text) ||
      ICON_PASCAL_SUFFIX_RE.test(expr.name.text)
    );
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression.getText();
    return /icon|svg/i.test(callee);
  }
  return false;
}

function expressionHasReadableText(expr) {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) {
    return expressionHasReadableText(expr.expression);
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return READABLE_TEXT_RE.test(expr.text);
  }
  if (ts.isTemplateExpression(expr) || ts.isNumericLiteral(expr)) {
    return true;
  }
  if (
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.UndefinedKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.TrueKeyword
  ) {
    return false;
  }
  if (ts.isIdentifier(expr) && expr.text === "undefined") {
    return false;
  }
  if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr) || ts.isJsxFragment(expr)) {
    return jsxNodeHasReadableText(expr);
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      expressionHasReadableText(expr.whenTrue) || expressionHasReadableText(expr.whenFalse)
    );
  }
  if (ts.isBinaryExpression(expr)) {
    if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return expressionHasReadableText(expr.right);
    }
    return expressionHasReadableText(expr.left) || expressionHasReadableText(expr.right);
  }
  return !isLikelyIconExpression(expr);
}

function jsxNodeHasReadableText(node) {
  if (!node) return false;
  if (ts.isJsxText(node)) {
    return READABLE_TEXT_RE.test(node.text.trim());
  }
  if (ts.isJsxExpression(node)) {
    return node.expression ? expressionHasReadableText(node.expression) : false;
  }
  if (ts.isJsxFragment(node)) {
    return node.children.some(jsxNodeHasReadableText);
  }
  if (ts.isJsxSelfClosingElement(node)) {
    const tag = getTagNameText(node.tagName);
    if (SVG_GRAPHIC_TAGS.has(tag) || isAriaHiddenEnabled(node.attributes)) {
      return false;
    }
    // 允许组件自身传入非空 `aria-label` 或文本 `children` 时，仅当文本节点实际存在才算有文本
    for (const prop of node.attributes.properties) {
      if (
        ts.isJsxAttribute(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "children" &&
        prop.initializer
      ) {
        if (ts.isStringLiteral(prop.initializer)) {
          return READABLE_TEXT_RE.test(prop.initializer.text);
        }
        if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          return expressionHasReadableText(prop.initializer.expression);
        }
      }
    }
    return false;
  }
  if (ts.isJsxElement(node)) {
    const tag = getTagNameText(node.openingElement.tagName);
    if (SVG_GRAPHIC_TAGS.has(tag) || isAriaHiddenEnabled(node.openingElement.attributes)) {
      return false;
    }
    return node.children.some(jsxNodeHasReadableText);
  }
  return false;
}

function extractChildrenPropHasText(attributes) {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
    if (prop.name.text !== "children" || !prop.initializer) continue;
    if (ts.isStringLiteral(prop.initializer)) {
      return READABLE_TEXT_RE.test(prop.initializer.text);
    }
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      return expressionHasReadableText(prop.initializer.expression);
    }
  }
  return false;
}

/**
 * 分析单个 TSX 文件中所有原生 `<button>` 元素，返回缺少无障碍名称的纯图标按钮位置列表。
 */
export function analyzeTsxIconButtons(code, filePath = "inline.tsx") {
  const sourceFile = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const normalizedFile = filePath.replace(/\\/g, "/");
  let totalButtons = 0;
  const violations = [];

  function visit(node) {
    const isJsxButton =
      ts.isJsxElement(node) &&
      ts.isIdentifier(node.openingElement.tagName) &&
      node.openingElement.tagName.text === "button";
    const isSelfClosingButton =
      ts.isJsxSelfClosingElement(node) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "button";

    if (isJsxButton || isSelfClosingButton) {
      totalButtons += 1;
      const attributes = isJsxButton ? node.openingElement.attributes : node.attributes;
      const hasAriaName = hasAccessibleNameAttribute(attributes);
      const hasReadableText = isJsxButton
        ? node.children.some(jsxNodeHasReadableText) || extractChildrenPropHasText(attributes)
        : extractChildrenPropHasText(attributes);

      if (!hasAriaName && !hasReadableText) {
        const startPos = node.getStart(sourceFile);
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(startPos);
        const rawInner = isJsxButton
          ? code.slice(node.openingElement.getEnd(), node.closingElement.getStart(sourceFile))
          : node.getText(sourceFile);
        violations.push({
          file: normalizedFile,
          line: line + 1,
          column: character + 1,
          titleHint: extractTitleHint(attributes, sourceFile),
          snippet: rawInner.replace(/\s+/g, " ").trim().slice(0, 120)
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return {
    file: normalizedFile,
    totalButtons,
    violations
  };
}

/**
 * 扫描目标目录下的所有 TSX 文件，汇总纯图标按钮 `aria-label` 门禁检查结果。
 */
export function checkA11yIconButtons({
  repoRoot = DEFAULT_ROOT,
  scanDir = DEFAULT_SCAN_DIR,
  allowPendingFiles = []
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const absScanDir = path.isAbsolute(scanDir) ? scanDir : path.join(resolvedRoot, scanDir);
  const allowedPendingSet = new Set(
    (Array.isArray(allowPendingFiles) ? allowPendingFiles : []).map((f) =>
      String(f).replace(/\\/g, "/").replace(/^\.\//, "")
    )
  );

  const files = walkTsxFiles(absScanDir);
  let totalButtons = 0;
  const violations = [];
  const pendingViolations = [];

  for (const absFile of files) {
    const relFile = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
    const code = fs.readFileSync(absFile, "utf8");
    const result = analyzeTsxIconButtons(code, relFile);
    totalButtons += result.totalButtons;
    if (result.violations.length > 0) {
      if (allowedPendingSet.has(relFile)) {
        pendingViolations.push(...result.violations);
      } else {
        violations.push(...result.violations);
      }
    }
  }

  return {
    ok: violations.length === 0,
    strictOk: violations.length === 0 && pendingViolations.length === 0,
    scanDir: path.relative(resolvedRoot, absScanDir).replace(/\\/g, "/") || ".",
    totalFiles: files.length,
    totalButtons,
    violationCount: violations.length,
    pendingViolationCount: pendingViolations.length,
    violations,
    pendingViolations
  };
}

/** 解析命令行参数：支持 `--json`、`--root <dir>`、`--dir <dir>`、`--allow-pending-files[=...]` */
export function parseCheckA11yIconButtonsArgs(argv = []) {
  let json = false;
  let repoRoot = DEFAULT_ROOT;
  let scanDir = DEFAULT_SCAN_DIR;
  let allowPendingFiles = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") {
      json = true;
    } else if (token === "--root" || token.startsWith("--root=")) {
      const raw = token.includes("=") ? token.slice("--root=".length) : argv[++i];
      if (!raw || raw.startsWith("--")) throw new Error("--root 缺少路径参数");
      repoRoot = path.resolve(raw);
    } else if (
      token === "--dir" ||
      token === "--target" ||
      token.startsWith("--dir=") ||
      token.startsWith("--target=")
    ) {
      const eqIdx = token.indexOf("=");
      const raw = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[++i];
      if (!raw || raw.startsWith("--")) throw new Error("--dir 缺少目录参数");
      scanDir = raw;
    } else if (
      token === "--allow-pending-files" ||
      token.startsWith("--allow-pending-files=")
    ) {
      if (token.includes("=")) {
        const raw = token.slice("--allow-pending-files=".length);
        allowPendingFiles.push(
          ...raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        );
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          allowPendingFiles.push(
            ...next
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          );
          i += 1;
        } else {
          allowPendingFiles.push(...DEFAULT_PENDING_PARALLEL_FILES);
        }
      }
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  return { json, repoRoot, scanDir, allowPendingFiles };
}

/** 格式化人类可读检查报告 */
export function formatA11yIconButtonsSummary(report) {
  const lines = [
    `[a11y-icon-buttons] 已扫描 ${report.totalFiles} 个 TSX 文件（共 ${report.totalButtons} 个 <button>），阻断缺失 ${report.violationCount} 处，待收口热点 ${report.pendingViolationCount} 处。`
  ];

  if (report.violations.length > 0) {
    lines.push("阻断项（缺少 aria-label / aria-labelledby 的纯图标按钮）：");
    for (const v of report.violations) {
      const hint = v.titleHint ? ` [title: ${v.titleHint}]` : "";
      lines.push(`  - ${v.file}:${v.line}:${v.column}${hint} -> ${v.snippet}`);
    }
  }

  if (report.pendingViolations.length > 0) {
    lines.push("待收口并行热点项（--allow-pending-files 暂缓）：");
    for (const v of report.pendingViolations) {
      const hint = v.titleHint ? ` [title: ${v.titleHint}]` : "";
      lines.push(`  - ${v.file}:${v.line}:${v.column}${hint} -> ${v.snippet}`);
    }
  }

  if (report.ok && report.pendingViolationCount === 0) {
    lines.push("[a11y-icon-buttons] OK: 所有纯图标按钮均已具备无障碍名称。");
  } else if (report.ok) {
    lines.push(
      "[a11y-icon-buttons] PASS (allow-pending): 非豁免文件已清零，合并收口后请移除 --allow-pending-files。"
    );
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
    // catch-ok: 符号链接或虚拟路径解析失败时回退到 URL 比较
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

function runCli() {
  let args;
  try {
    args = parseCheckA11yIconButtonsArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `[a11y-icon-buttons] 参数错误：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  const report = checkA11yIconButtons(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatA11yIconButtonsSummary(report).join("\n")}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (isEntrypoint) {
  runCli();
}
