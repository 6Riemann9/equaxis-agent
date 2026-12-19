/**
 * CodeGraph — persistent code knowledge index.
 *
 * Builds a deterministic JSON index of workspace symbols, imports and
 * call edges using the TypeScript compiler API (TS/JS) plus lightweight
 * structural extractors for Python, Rust, and Go. Supports tsconfig paths,
 * package.json #imports, TS ESM .js->.ts resolution, arrow-function call
 * edges, scope-aware call disambiguation, file-level impact closures,
 * incremental single-file index updates, and cached O(1) lookup tables.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { listCheckpoints } from "#sandbox/workspace-guard";
import { listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 环境不支持 Atomics.wait 时退化为无停顿重试
  }
}

export const CODE_INDEX_SCHEMA_VERSION = 1;

const TS_JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const EXTRA_LANG_EXTENSIONS = new Set([".py", ".rs", ".go"]);
const SUPPORTED_EXTENSIONS = new Set([...TS_JS_EXTENSIONS, ...EXTRA_LANG_EXTENSIONS]);

const IGNORED_DIRECTORIES = new Set([
  ".git", "node_modules", ".pi", ".equaxis", "dist", "build", "coverage",
  ".pytest_cache", "__pycache__", "vendor", "target", ".next", ".nuxt",
  ".svelte-kit", ".turbo", ".venv", "venv", "test-results", ".cache", "out"
]);

// 空数组表示自适应全工作区扫描（跳过 IGNORED_DIRECTORIES），彻底解除非 src/ 项目 0 索引盲区
/** @type {string[]} */
const DEFAULT_INCLUDE_DIRS = [];
const DEFAULT_MAX_FILES = 2500;
const DEFAULT_MAX_SYMBOLS = 30000;
const DEFAULT_MAX_CALLS = 80000;
const INDEX_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const INDEX_FILENAMES = INDEX_EXTENSIONS.map((ext) => `index${ext}`);
const EXTERNAL_MODULE_RE = /^(node:|[a-zA-Z@][^./])/;
const JS_TO_TS_EXT_MAP = Object.freeze({
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".ts", ".jsx", ".js"],
  ".mjs": [".mts", ".ts", ".mjs"],
  ".cjs": [".cts", ".ts", ".cjs"]
});

// WeakMap 缓存倒排查询表，避免对同一索引对象反复 O(N*E) 线性扫描
const LOOKUP_CACHE = new WeakMap();

function relative(cwd, filePath) {
  const rel = path.relative(cwd, filePath).replaceAll("\\", "/");
  return rel || path.basename(filePath);
}

function isFile(filePath) {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = ts.parseConfigFileTextToJson(filePath, raw);
    return parsed?.config ?? null;
  } catch {
    return null;
  }
}

/**
 * 加载工作区内的 tsconfig/jsconfig paths 别名与 package.json #imports 映射。
 */
function loadWorkspacePathResolvers(projectRoot) {
  const tsAliases = [];
  const pkgImports = [];

  for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
    const cfgPath = path.join(projectRoot, cfgName);
    if (!isFile(cfgPath)) continue;
    const cfg = readJsonSafe(cfgPath);
    const compilerOptions = cfg?.compilerOptions ?? {};
    const baseDir = compilerOptions.baseUrl
      ? path.resolve(projectRoot, compilerOptions.baseUrl)
      : projectRoot;
    const pathsMap = compilerOptions.paths && typeof compilerOptions.paths === "object" ? compilerOptions.paths : {};
    for (const [pattern, targets] of Object.entries(pathsMap)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      tsAliases.push({ pattern, targets, baseDir });
    }
    break;
  }

  const pkgPath = path.join(projectRoot, "package.json");
  if (isFile(pkgPath)) {
    const pkg = readJsonSafe(pkgPath);
    if (pkg?.imports && typeof pkg.imports === "object") {
      for (const [pattern, targetSpec] of Object.entries(pkg.imports)) {
        const targets = [];
        const collectTarget = (val) => {
          if (typeof val === "string") targets.push(val);
          else if (val && typeof val === "object") {
            for (const key of ["import", "default", "node", "types", "require"]) {
              if (typeof val[key] === "string") targets.push(val[key]);
            }
          }
        };
        collectTarget(targetSpec);
        if (targets.length > 0) pkgImports.push({ pattern, targets, baseDir: projectRoot });
      }
    }
  }

  return { tsAliases, pkgImports };
}

function resolveCandidateFile(cwd, absBase) {
  const ext = path.extname(absBase).toLowerCase();
  const candidates = [];

  if (ext && JS_TO_TS_EXT_MAP[ext]) {
    const stem = absBase.slice(0, -ext.length);
    for (const altExt of JS_TO_TS_EXT_MAP[ext]) candidates.push(stem + altExt);
  }
  candidates.push(absBase);
  for (const candExt of INDEX_EXTENSIONS) candidates.push(absBase + candExt);
  for (const idxName of INDEX_FILENAMES) candidates.push(path.join(absBase, idxName));

  for (const candidate of candidates) {
    if (isFile(candidate)) {
      const rel = relative(cwd, candidate);
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
    }
  }
  return null;
}

function matchAliasRules(cwd, specifier, rules) {
  for (const rule of rules) {
    const starIdx = rule.pattern.indexOf("*");
    if (starIdx === -1) {
      if (specifier !== rule.pattern) continue;
      for (const target of rule.targets) {
        const resolved = resolveCandidateFile(cwd, path.resolve(rule.baseDir, target));
        if (resolved) return resolved;
      }
    } else {
      const prefix = rule.pattern.slice(0, starIdx);
      const suffix = rule.pattern.slice(starIdx + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      if (specifier.length < prefix.length + suffix.length) continue;
      const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const target of rule.targets) {
        const targetStar = target.indexOf("*");
        const substituted =
          targetStar === -1 ? target : `${target.slice(0, targetStar)}${wildcard}${target.slice(targetStar + 1)}`;
        const resolved = resolveCandidateFile(cwd, path.resolve(rule.baseDir, substituted));
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

/**
 * 收集工作区源码文件（支持显式 includeDirs 或空数组全仓自适应发现），按路径排序去重并受 maxFiles 约束。
 */
export function collectIndexFiles(cwd, { includeDirs = DEFAULT_INCLUDE_DIRS, maxFiles = DEFAULT_MAX_FILES } = {}) {
  const normalizedDirs = Array.isArray(includeDirs) ? includeDirs.filter((d) => typeof d === "string" && d.trim()) : [];
  const resolvedCwd = path.resolve(cwd);
  const roots = normalizedDirs.length
    ? normalizedDirs.map((dir) => path.resolve(resolvedCwd, dir))
    : [
        resolvedCwd,
        path.join(resolvedCwd, ".pi", "extensions"),
        path.join(resolvedCwd, ".equaxis", "extensions")
      ];
  const files = [];
  const visit = (directory) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) visit(filePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase())) files.push(filePath);
    }
  };
  for (const root of roots) if (fs.existsSync(root)) visit(root);
  return [...new Set(files)].sort().slice(0, maxFiles);
}

/** Resolve a relative import specifier (including TS .js->.ts mapping and index files) to a workspace-relative path, or null. */
export function resolveRelativeImport(cwd, fromFile, specifier) {
  if (!specifier || !specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  return resolveCandidateFile(cwd, base);
}

function resolveModuleImport(cwd, fromFile, specifier, resolvers) {
  if (!specifier) return { external: false, target: null };
  if (specifier.startsWith(".")) {
    return { external: false, target: resolveRelativeImport(cwd, fromFile, specifier) };
  }
  if (specifier.startsWith("#") && resolvers?.pkgImports?.length) {
    const hit = matchAliasRules(cwd, specifier, resolvers.pkgImports);
    if (hit) return { external: false, target: hit };
  }
  if (resolvers?.tsAliases?.length) {
    const hit = matchAliasRules(cwd, specifier, resolvers.tsAliases);
    if (hit) return { external: false, target: hit };
  }
  if (EXTERNAL_MODULE_RE.test(specifier)) {
    return { external: true, target: specifier };
  }
  return { external: false, target: null };
}

function isExported(node) {
  if (!node.modifiers) return false;
  return node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function isDefaultExport(node) {
  if (!node.modifiers) return false;
  return node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
}

function lineOf(node, sourceFile) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

function endLineOf(node, sourceFile) {
  return sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

function jsDocFor(node) {
  try {
    const docs = ts.getJSDocCommentsAndTags(node);
    if (!docs || !docs.length) return "";
    const jsdoc = docs.find((doc) => doc.kind === ts.SyntaxKind.JSDoc);
    if (!jsdoc) return "";
    const comment = jsdoc.comment;
    if (typeof comment === "string") return comment.trim();
    if (Array.isArray(comment)) return comment.map((part) => part.text ?? "").join("").trim();
    return "";
  } catch {
    return "";
  }
}

function calleeName(node, source) {
  const expression = node.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const name = expression.name;
    return ts.isIdentifier(name) ? name.text : name.getText(source);
  }
  if (ts.isElementAccessExpression(expression)) {
    const arg = expression.argumentExpression;
    if (arg && (ts.isStringLiteral(arg) || ts.isNumericLiteral(arg))) return arg.text;
  }
  return null;
}

/**
 * 解析单个 TS/JS 文件，返回该文件的 imports / externalImports / reexports / symbols / rawCalls / importedBindings。
 */
function extractTsJsFile(projectRoot, filePath, fileRel, text, resolvers) {
  const isJsx = filePath.endsWith(".tsx") || filePath.endsWith(".jsx");
  const sourceFile = ts.createSourceFile(
    fileRel,
    text,
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const imports = [];
  const externalImports = [];
  const importedFiles = new Set();
  const importedBindings = new Map(); // localName -> { file, exportedName }
  const reexports = [];
  const symbols = [];
  const rawCalls = [];

  const pushSymbol = (entry) => {
    symbols.push({
      id: `${fileRel}::${entry.qualifiedName}`,
      name: entry.name,
      kind: entry.kind,
      qualifiedName: entry.qualifiedName,
      file: fileRel,
      startLine: entry.startLine,
      endLine: entry.endLine,
      doc: entry.doc,
      exported: entry.exported
    });
  };

  const collectBodyCalls = (container, fromId) => {
    const visitBody = (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const name = calleeName(node, sourceFile);
        if (name) rawCalls.push({ from: fromId, to: name, line: lineOf(node, sourceFile), fromFile: fileRel });
      }
      ts.forEachChild(node, visitBody);
    };
    ts.forEachChild(container, visitBody);
  };

  const recordImportTarget = (specifier) => {
    const resolved = resolveModuleImport(projectRoot, filePath, specifier, resolvers);
    if (resolved.external) {
      externalImports.push(specifier);
      return null;
    }
    if (resolved.target) {
      imports.push({ target: resolved.target, external: false });
      importedFiles.add(resolved.target);
      return resolved.target;
    }
    imports.push({ target: specifier, external: false, unresolved: true });
    return null;
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const targetFile = recordImportTarget(node.moduleSpecifier.text);
      if (targetFile && node.importClause) {
        if (node.importClause.name) {
          importedBindings.set(node.importClause.name.text, { file: targetFile, exportedName: node.importClause.name.text });
        }
        const bindings = node.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const localName = el.name.text;
            const exportedName = el.propertyName ? el.propertyName.text : localName;
            importedBindings.set(localName, { file: targetFile, exportedName });
          }
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const targetFile = recordImportTarget(node.moduleSpecifier.text);
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          reexports.push({
            name: el.name.text,
            sourceName: el.propertyName ? el.propertyName.text : el.name.text,
            from: targetFile ?? node.moduleSpecifier.text
          });
        }
      } else if (targetFile) {
        reexports.push({ name: "*", sourceName: "*", from: targetFile });
      }
    }

    if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      pushSymbol({ name: className, kind: "class", qualifiedName: className, startLine: lineOf(node, sourceFile), endLine: endLineOf(node, sourceFile), doc: jsDocFor(node), exported: isExported(node) || isDefaultExport(node) });
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
          const methodName = member.name.text;
          pushSymbol({ name: methodName, kind: "method", qualifiedName: `${className}.${methodName}`, startLine: lineOf(member, sourceFile), endLine: endLineOf(member, sourceFile), doc: jsDocFor(member), exported: isExported(member) });
          collectBodyCalls(member, `${fileRel}::${className}.${methodName}`);
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      pushSymbol({ name, kind: "function", qualifiedName: name, startLine: lineOf(node, sourceFile), endLine: endLineOf(node, sourceFile), doc: jsDocFor(node), exported: isExported(node) || isDefaultExport(node) });
      collectBodyCalls(node, `${fileRel}::${name}`);
    }
    if (ts.isInterfaceDeclaration(node) && node.name) {
      pushSymbol({ name: node.name.text, kind: "interface", qualifiedName: node.name.text, startLine: lineOf(node, sourceFile), endLine: endLineOf(node, sourceFile), doc: jsDocFor(node), exported: isExported(node) || isDefaultExport(node) });
    }
    if (ts.isEnumDeclaration(node) && node.name) {
      pushSymbol({ name: node.name.text, kind: "enum", qualifiedName: node.name.text, startLine: lineOf(node, sourceFile), endLine: endLineOf(node, sourceFile), doc: jsDocFor(node), exported: isExported(node) || isDefaultExport(node) });
    }
    if (ts.isTypeAliasDeclaration(node) && node.name) {
      pushSymbol({ name: node.name.text, kind: "type", qualifiedName: node.name.text, startLine: lineOf(node, sourceFile), endLine: endLineOf(node, sourceFile), doc: jsDocFor(node), exported: isExported(node) || isDefaultExport(node) });
    }
    if (ts.isVariableStatement(node)) {
      const exported = isExported(node);
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const init = decl.initializer;
          const isFnInit = Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)));
          if (exported) {
            pushSymbol({
              name: decl.name.text,
              kind: isFnInit ? "function" : "variable",
              qualifiedName: decl.name.text,
              startLine: lineOf(decl, sourceFile),
              endLine: endLineOf(decl, sourceFile),
              doc: jsDocFor(decl) || jsDocFor(node),
              exported: true
            });
            if (isFnInit) collectBodyCalls(init, `${fileRel}::${decl.name.text}`);
          } else if (isFnInit && node.parent === sourceFile) {
            // 模块顶层非导出箭头函数也采集调用边，归属为模块级或自身符号调用链
            collectBodyCalls(init, null);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  // module-level calls (not inside any function-like node)
  const walkModuleLevel = (node, inFunction) => {
    if (!inFunction && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      const name = calleeName(node, sourceFile);
      if (name) rawCalls.push({ from: null, to: name, line: lineOf(node, sourceFile), fromFile: fileRel });
    }
    const nextInFunction = inFunction || ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => walkModuleLevel(child, nextInFunction));
  };
  walkModuleLevel(sourceFile, false);

  const importedBindingsRecord = importedBindings.size > 0
    ? Object.fromEntries(importedBindings.entries())
    : null;

  return {
    fileRecord: {
      path: fileRel,
      imports,
      importsExternal: [...new Set(externalImports)].sort(),
      exports: [],
      ...(reexports.length > 0 ? { reexports } : {}),
      ...(importedBindingsRecord ? { importedBindings: importedBindingsRecord } : {})
    },
    symbols,
    rawCalls,
    importedFiles,
    importedBindings
  };
}

/**
 * 轻量多语言结构解析器（Python / Rust / Go），提取核心符号、导入与调用边，无外部依赖。
 */
function extractExtraLanguageFile(projectRoot, filePath, fileRel, text, ext) {
  const lines = text.split(/\r?\n/);
  const imports = [];
  const externalImports = [];
  const symbols = [];
  const rawCalls = [];
  const importedFiles = new Set();
  const importedBindings = new Map();

  const pushSym = (name, kind, lineNo, exported, qualifiedName = name) => {
    symbols.push({
      id: `${fileRel}::${qualifiedName}`,
      name,
      kind,
      qualifiedName,
      file: fileRel,
      startLine: lineNo,
      endLine: lineNo,
      doc: "",
      exported
    });
  };

  let currentContainer = null;
  let currentClass = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    let scanTextForCalls = trimmed;
    if (ext === ".py") {
      if (trimmed.startsWith("#")) continue;
      const fromImp = /^from\s+(\.+[\w.]*|[\w.]+)\s+import\s+(.+)$/.exec(trimmed);
      if (fromImp) {
        const modSpec = fromImp[1];
        if (modSpec.startsWith(".")) {
          const dots = modSpec.match(/^\.+/)?.[0]?.length ?? 1;
          const rest = modSpec.slice(dots).replace(/\./g, "/");
          const baseDir = path.resolve(path.dirname(filePath), "../".repeat(Math.max(0, dots - 1)));
          const cand = [path.join(baseDir, `${rest}.py`), path.join(baseDir, rest, "__init__.py")].find(isFile);
          if (cand) {
            const rel = relative(projectRoot, cand);
            imports.push({ target: rel, external: false });
            importedFiles.add(rel);
          }
        } else {
          externalImports.push(modSpec);
        }
        continue;
      }
      const plainImp = /^import\s+([\w.]+)/.exec(trimmed);
      if (plainImp) {
        externalImports.push(plainImp[1]);
        continue;
      }
      const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
      if (clsMatch) {
        currentClass = clsMatch[1];
        currentContainer = `${fileRel}::${currentClass}`;
        pushSym(currentClass, "class", lineNo, !currentClass.startsWith("_"));
        continue;
      }
      const fnMatch = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(raw);
      if (fnMatch) {
        const indent = fnMatch[1].length;
        const name = fnMatch[2];
        if (indent === 0) currentClass = null;
        const qualified = indent > 0 && currentClass ? `${currentClass}.${name}` : name;
        currentContainer = `${fileRel}::${qualified}`;
        pushSym(name, indent > 0 && currentClass ? "method" : "function", lineNo, !name.startsWith("_"), qualified);
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx === -1 || colonIdx === trimmed.length - 1) continue;
        scanTextForCalls = trimmed.slice(colonIdx + 1);
      }
    } else if (ext === ".rs") {
      if (trimmed.startsWith("//")) continue;
      const useMatch = /^(?:pub\s+)?use\s+([^;]+);/.exec(trimmed);
      if (useMatch) {
        const modPath = useMatch[1].trim();
        if (modPath.startsWith("crate::") || modPath.startsWith("super::") || modPath.startsWith("self::")) {
          const parts = modPath.replace(/^(?:crate|super|self)::/, "").split("::")[0]?.replace(/[{}*]/g, "").trim();
          if (parts) {
            const cands = [
              path.join(path.dirname(filePath), `${parts}.rs`),
              path.join(path.dirname(filePath), parts, "mod.rs")
            ];
            const hit = cands.find(isFile);
            if (hit) {
              const rel = relative(projectRoot, hit);
              imports.push({ target: rel, external: false });
              importedFiles.add(rel);
            }
          }
        } else {
          externalImports.push(modPath.split("::")[0]);
        }
        continue;
      }
      const structMatch = /^(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (structMatch) {
        currentClass = structMatch[2];
        pushSym(currentClass, "class", lineNo, Boolean(structMatch[1]));
        continue;
      }
      const implMatch = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (implMatch) {
        currentClass = implMatch[1];
        continue;
      }
      const fnMatch = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/.exec(trimmed);
      if (fnMatch) {
        const name = fnMatch[2];
        const indent = raw.length - raw.trimStart().length;
        const qualified = indent > 0 && currentClass ? `${currentClass}.${name}` : name;
        currentContainer = `${fileRel}::${qualified}`;
        pushSym(name, indent > 0 && currentClass ? "method" : "function", lineNo, Boolean(fnMatch[1]), qualified);
        const braceIdx = trimmed.indexOf("{");
        if (braceIdx === -1 || braceIdx === trimmed.length - 1) continue;
        scanTextForCalls = trimmed.slice(braceIdx + 1);
      }
    } else if (ext === ".go") {
      if (trimmed.startsWith("//")) continue;
      const goImp = /^(?:import\s+)?(?:\w+\s+)?"([^"]+)"/.exec(trimmed);
      if (goImp && (trimmed.startsWith("import") || /^\s+"/.test(raw))) {
        externalImports.push(goImp[1]);
        continue;
      }
      const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(trimmed);
      if (typeMatch) {
        const name = typeMatch[1];
        pushSym(name, typeMatch[2] === "interface" ? "interface" : "class", lineNo, /^[A-Z]/.test(name));
        continue;
      }
      const fnMatch = /^func\s+(?:\([^)]*\*?([A-Za-z_][A-Za-z0-9_]*)\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (fnMatch) {
        const recv = fnMatch[1];
        const name = fnMatch[2];
        const qualified = recv ? `${recv}.${name}` : name;
        currentContainer = `${fileRel}::${qualified}`;
        pushSym(name, recv ? "method" : "function", lineNo, /^[A-Z]/.test(name), qualified);
        const braceIdx = trimmed.indexOf("{");
        if (braceIdx === -1 || braceIdx === trimmed.length - 1) continue;
        scanTextForCalls = trimmed.slice(braceIdx + 1);
      }
    }

    // 采集常见函数调用 token（过滤控制关键字）
    const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    const keywords = new Set(["if", "for", "while", "switch", "match", "return", "catch", "fn", "def", "func", "class", "struct", "sizeof", "typeof"]);
    let m;
    while ((m = callRe.exec(scanTextForCalls)) !== null) {
      const callee = m[1];
      if (keywords.has(callee)) continue;
      rawCalls.push({ from: currentContainer, to: callee, line: lineNo, fromFile: fileRel });
    }
  }

  return {
    fileRecord: {
      path: fileRel,
      imports,
      importsExternal: [...new Set(externalImports)].sort(),
      exports: []
    },
    symbols,
    rawCalls,
    importedFiles,
    importedBindings
  };
}

function parseSingleFile(projectRoot, filePath, resolvers) {
  const fileRel = relative(projectRoot, filePath);
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return null; }
  const ext = path.extname(filePath).toLowerCase();
  if (TS_JS_EXTENSIONS.has(ext)) {
    return extractTsJsFile(projectRoot, filePath, fileRel, text, resolvers);
  }
  if (EXTRA_LANG_EXTENSIONS.has(ext)) {
    return extractExtraLanguageFile(projectRoot, filePath, fileRel, text, ext);
  }
  return null;
}

/**
 * 作用域优先调用边消歧解析：
 * 1) 优先匹配显式导入绑定（import { foo as bar } from "./b"）
 * 2) 其次匹配同文件或当前文件直接导入文件内的同名符号
 * 3) 若仍无命中则回退全仓同名符号匹配并据候选数标记 ambiguous
 */
function resolveCallsInPlace(files, symbols, calls, fileMetaMap) {
  const nameIndex = new Map();
  const byFileAndName = new Map();
  const symbolByFile = new Map();

  for (const sym of symbols) {
    let ids = nameIndex.get(sym.name);
    if (!ids) { ids = []; nameIndex.set(sym.name, ids); }
    ids.push(sym.id);

    const fnKey = `${sym.file}::${sym.name}`;
    let fileNameIds = byFileAndName.get(fnKey);
    if (!fileNameIds) { fileNameIds = []; byFileAndName.set(fnKey, fileNameIds); }
    fileNameIds.push(sym.id);

    let fIds = symbolByFile.get(sym.file);
    if (!fIds) { fIds = []; symbolByFile.set(sym.file, fIds); }
    fIds.push(sym);
  }

  const fileImportsByPath = new Map();
  for (const f of files) {
    const set = new Set();
    for (const imp of f.imports ?? []) {
      if (!imp.external && !imp.unresolved && imp.target) set.add(imp.target);
    }
    fileImportsByPath.set(f.path, set);

    const syms = symbolByFile.get(f.path) ?? [];
    const declaredExports = syms.filter((s) => s.exported).map((s) => s.qualifiedName);
    const reexportedNames = (f.reexports ?? []).filter((r) => r.name && r.name !== "*").map((r) => r.name);
    f.exports = [...new Set([...declaredExports, ...reexportedNames])].sort();
  }

  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    const meta = fileMetaMap?.get(call.fromFile);
    let resolved = null;

    // 1) 显式命名导入精确绑定
    const binding = meta?.importedBindings?.get(call.to);
    if (binding) {
      const boundIds = byFileAndName.get(`${binding.file}::${binding.exportedName}`);
      if (boundIds && boundIds.length > 0) {
        resolved = boundIds;
      }
    }

    // 2) 当前文件或其直接 import 的文件内存在同名符号（仅当能缩小范围时生效）
    if (!resolved) {
      const allIds = nameIndex.get(call.to) ?? [];
      if (allIds.length > 1 && call.fromFile) {
        const directImports = fileImportsByPath.get(call.fromFile) ?? new Set();
        const scoped = [];
        const localIds = byFileAndName.get(`${call.fromFile}::${call.to}`);
        if (localIds) scoped.push(...localIds);
        for (const impFile of directImports) {
          const impIds = byFileAndName.get(`${impFile}::${call.to}`);
          if (impIds) scoped.push(...impIds);
        }
        // 仅当调用显式来自函数体内或存在直接导入/本地定义时缩小范围；避免改变 module-level 未导入同名调用语义
        if (scoped.length > 0 && (call.from !== null || localIds?.length)) {
          resolved = [...new Set(scoped)];
        } else {
          resolved = allIds;
        }
      } else {
        resolved = allIds;
      }
    }

    call.resolved = resolved;
    call.ambiguous = resolved.length > 1;
  }
}

function buildStats(files, symbols, calls) {
  return {
    files: files.length,
    symbols: symbols.length,
    importEdges: files.reduce((sum, file) => sum + file.imports.length, 0),
    callEdges: calls.length,
    externalImports: files.reduce((sum, file) => sum + file.importsExternal.length, 0)
  };
}

/**
 * Build a fresh code index over the workspace.
 *
 * @param {object} options
 * @param {string} options.cwd project root
 * @param {string[]} [options.includeDirs] directories to index (empty array = auto-discover entire workspace)
 * @param {number} [options.maxFiles] file cap
 * @param {() => string} [options.now] ISO timestamp supplier (injectable for tests)
 */
export function buildCodeIndex({ cwd = process.cwd(), includeDirs = DEFAULT_INCLUDE_DIRS, maxFiles = DEFAULT_MAX_FILES, now = () => new Date().toISOString() } = {}) {
  const projectRoot = path.resolve(cwd);
  const resolvers = loadWorkspacePathResolvers(projectRoot);
  const scriptFiles = collectIndexFiles(projectRoot, { includeDirs, maxFiles });
  const files = [];
  const symbols = [];
  const calls = [];
  const fileMetaMap = new Map();

  for (const filePath of scriptFiles) {
    const parsed = parseSingleFile(projectRoot, filePath, resolvers);
    if (!parsed) continue;
    files.push(parsed.fileRecord);
    for (const sym of parsed.symbols) {
      if (symbols.length >= DEFAULT_MAX_SYMBOLS) break;
      symbols.push(sym);
    }
    for (const call of parsed.rawCalls) {
      if (calls.length >= DEFAULT_MAX_CALLS) break;
      calls.push(call);
    }
    fileMetaMap.set(parsed.fileRecord.path, {
      importedFiles: parsed.importedFiles,
      importedBindings: parsed.importedBindings
    });
  }

  resolveCallsInPlace(files, symbols, calls, fileMetaMap);

  return {
    schemaVersion: CODE_INDEX_SCHEMA_VERSION,
    cwd: projectRoot,
    builtAt: typeof now === "function" ? now() : String(now),
    includeDirs: [...(Array.isArray(includeDirs) ? includeDirs : DEFAULT_INCLUDE_DIRS)],
    files,
    symbols,
    calls,
    stats: buildStats(files, symbols, calls)
  };
}

/**
 * 增量更新代码图谱中的指定改动文件（删除/新增/修改均支持），无需全仓重建。
 * @param {any} index
 * @param {string} cwd
 * @param {string[]} [changedFiles]
 * @param {{ now?: () => string }} [options]
 */
export function updateFilesInIndex(index, cwd, changedFiles = [], { now = () => new Date().toISOString() } = {}) {
  if (!index || !Array.isArray(index.files) || !Array.isArray(changedFiles) || changedFiles.length === 0) {
    return index;
  }
  const projectRoot = path.resolve(cwd ?? index.cwd ?? process.cwd());
  const resolvers = loadWorkspacePathResolvers(projectRoot);
  const changedRels = new Set();
  const absByRel = new Map();

  for (const raw of changedFiles) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const abs = path.resolve(projectRoot, raw.trim());
    const rel = relative(projectRoot, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (!SUPPORTED_EXTENSIONS.has(path.extname(abs).toLowerCase())) continue;
    changedRels.add(rel);
    absByRel.set(rel, abs);
  }
  if (changedRels.size === 0) return index;

  const files = index.files.filter((f) => !changedRels.has(f.path));
  const symbols = index.symbols.filter((s) => !changedRels.has(s.file));
  const calls = index.calls.filter((c) => !changedRels.has(c.fromFile));
  const fileMetaMap = new Map();

  // 保留未改动文件已持久化的 importedBindings，防止 resolveCallsInPlace 丢失别名导入调用边
  for (const unchanged of files) {
    if (unchanged.importedBindings && typeof unchanged.importedBindings === "object") {
      fileMetaMap.set(unchanged.path, {
        importedBindings: new Map(Object.entries(unchanged.importedBindings))
      });
    }
  }

  for (const [rel, abs] of absByRel.entries()) {
    if (!isFile(abs)) continue;
    const parsed = parseSingleFile(projectRoot, abs, resolvers);
    if (!parsed) continue;
    files.push(parsed.fileRecord);
    for (const sym of parsed.symbols) {
      if (symbols.length < DEFAULT_MAX_SYMBOLS) symbols.push(sym);
    }
    for (const call of parsed.rawCalls) {
      if (calls.length < DEFAULT_MAX_CALLS) calls.push(call);
    }
    fileMetaMap.set(rel, {
      importedFiles: parsed.importedFiles,
      importedBindings: parsed.importedBindings
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  resolveCallsInPlace(files, symbols, calls, fileMetaMap);
  LOOKUP_CACHE.delete(index);

  return {
    ...index,
    cwd: projectRoot,
    builtAt: typeof now === "function" ? now() : String(now),
    files,
    symbols,
    calls,
    stats: buildStats(files, symbols, calls)
  };
}

/**
 * 构建并缓存 O(1) 倒排查询表，大幅提速复杂仓库的 callers / callees / importers / impactClosure 查询。
 */
function getLookup(index) {
  let cached = LOOKUP_CACHE.get(index);
  if (cached) return cached;

  const symbolById = new Map();
  const symbolIdsByName = new Map();
  const symbolsByFile = new Map();
  const fileByPath = new Map();
  const importersByFile = new Map();
  const callersByTargetId = new Map();
  const calleesByFromId = new Map();

  for (const file of index.files ?? []) {
    fileByPath.set(file.path, file);
    for (const imp of file.imports ?? []) {
      if (imp.external || !imp.target) continue;
      let set = importersByFile.get(imp.target);
      if (!set) { set = []; importersByFile.set(imp.target, set); }
      if (!set.includes(file.path)) set.push(file.path);
    }
  }

  for (const sym of index.symbols ?? []) {
    symbolById.set(sym.id, sym);
    let ids = symbolIdsByName.get(sym.name);
    if (!ids) { ids = []; symbolIdsByName.set(sym.name, ids); }
    ids.push(sym.id);

    let fSyms = symbolsByFile.get(sym.file);
    if (!fSyms) { fSyms = []; symbolsByFile.set(sym.file, fSyms); }
    fSyms.push(sym);
  }

  for (const call of index.calls ?? []) {
    if (call.from) {
      let out = calleesByFromId.get(call.from);
      if (!out) { out = []; calleesByFromId.set(call.from, out); }
      out.push(call);
    }
    for (const targetId of call.resolved ?? []) {
      let incoming = callersByTargetId.get(targetId);
      if (!incoming) { incoming = []; callersByTargetId.set(targetId, incoming); }
      incoming.push(call);
    }
  }

  cached = { symbolById, symbolIdsByName, symbolsByFile, fileByPath, importersByFile, callersByTargetId, calleesByFromId };
  LOOKUP_CACHE.set(index, cached);
  return cached;
}

/** Symbol lookup by exact name / kind / file (all optional filters). */
export function findSymbols(index, { name, kind, file } = {}) {
  const lookup = getLookup(index);
  let pool = index.symbols;
  if (file !== undefined) pool = lookup.symbolsByFile.get(file) ?? [];
  else if (name !== undefined) pool = (lookup.symbolIdsByName.get(name) ?? []).map((id) => lookup.symbolById.get(id)).filter(Boolean);
  return pool.filter((symbol) => {
    if (name !== undefined && symbol.name !== name) return false;
    if (kind !== undefined && symbol.kind !== kind) return false;
    if (file !== undefined && symbol.file !== file) return false;
    return true;
  });
}

function symbolIdsFor(index, target) {
  const lookup = getLookup(index);
  if (lookup.symbolById.has(target)) return [target];
  return lookup.symbolIdsByName.get(target) ?? [];
}

/** Every caller edge of a symbol id or name (symbol-level and module-level). */
export function queryCallers(index, target) {
  const lookup = getLookup(index);
  const ids = symbolIdsFor(index, target);
  if (!ids.length) return [];
  const seen = new Set();
  const result = [];
  for (const id of ids) {
    for (const call of lookup.callersByTargetId.get(id) ?? []) {
      if (seen.has(call)) continue;
      seen.add(call);
      result.push({
        from: call.from,
        fromFile: call.fromFile,
        line: call.line,
        ambiguous: call.ambiguous,
        fromSymbol: call.from ? lookup.symbolById.get(call.from) ?? null : null
      });
    }
  }
  return result;
}

/** Every callee edge of a symbol id or plain symbol name. */
export function queryCallees(index, symbolIdOrName) {
  const lookup = getLookup(index);
  const ids = symbolIdsFor(index, symbolIdOrName);
  if (!ids.length) return [];
  const result = [];
  for (const id of ids) {
    for (const call of lookup.calleesByFromId.get(id) ?? []) {
      result.push({
        from: call.from,
        to: call.to,
        resolved: call.resolved,
        line: call.line,
        ambiguous: call.ambiguous
      });
    }
  }
  return result;
}

/** Files that import the given workspace-relative file path. */
export function queryImporters(index, filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return [...(getLookup(index).importersByFile.get(normalized) ?? [])];
}

/** Exported symbols declared in a file (workspace-relative path). */
export function queryExports(index, filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return (getLookup(index).symbolsByFile.get(normalized) ?? []).filter((symbol) => symbol.exported);
}

/**
 * Change-impact closure: every symbol that transitively calls `seed`
 * (upstream) plus every file that transitively imports its file, so a
 * refactor of `seed` (symbol id, plain symbol name, or file path) knows what to re-test.
 */
export function impactClosure(index, seed, { maxDepth = 12 } = {}) {
  const lookup = getLookup(index);
  const normalizedSeed = String(seed ?? "").replaceAll("\\", "/");
  const seedIds = new Set(symbolIdsFor(index, seed));
  const seedFiles = new Set();

  if (seedIds.size > 0) {
    for (const id of seedIds) {
      const f = lookup.symbolById.get(id)?.file;
      if (f) seedFiles.add(f);
    }
  } else if (lookup.fileByPath.has(normalizedSeed)) {
    seedFiles.add(normalizedSeed);
    for (const sym of lookup.symbolsByFile.get(normalizedSeed) ?? []) {
      if (sym.exported) seedIds.add(sym.id);
    }
  } else {
    return { found: false, symbols: [], files: [], depth: 0 };
  }

  const symbolDepth = new Map();
  const fileDepth = new Map();
  const queue = [];

  for (const id of seedIds) {
    symbolDepth.set(id, 0);
    queue.push({ type: "symbol", id, depth: 0 });
  }
  for (const f of seedFiles) {
    fileDepth.set(f, 0);
    queue.push({ type: "file", path: f, depth: 0 });
  }

  while (queue.length) {
    const item = queue.shift();
    if (item.depth >= maxDepth) continue;
    if (item.type === "symbol") {
      const callers = queryCallers(index, item.id);
      for (const caller of callers) {
        if (!caller.from) {
          if (caller.fromFile && !fileDepth.has(caller.fromFile)) {
            fileDepth.set(caller.fromFile, item.depth + 1);
            queue.push({ type: "file", path: caller.fromFile, depth: item.depth + 1 });
          }
          continue;
        }
        if (!symbolDepth.has(caller.from)) {
          symbolDepth.set(caller.from, item.depth + 1);
          queue.push({ type: "symbol", id: caller.from, depth: item.depth + 1 });
        }
        if (caller.fromFile && !fileDepth.has(caller.fromFile)) {
          fileDepth.set(caller.fromFile, item.depth + 1);
          queue.push({ type: "file", path: caller.fromFile, depth: item.depth + 1 });
        }
      }
    } else {
      const importers = queryImporters(index, item.path);
      for (const importer of importers) {
        if (!fileDepth.has(importer)) {
          fileDepth.set(importer, item.depth + 1);
          queue.push({ type: "file", path: importer, depth: item.depth + 1 });
        }
      }
    }
  }

  return {
    found: true,
    symbols: [...symbolDepth.entries()]
      .filter(([id]) => !seedIds.has(id))
      .map(([id, depth]) => ({ id, depth })),
    files: [...fileDepth.entries()]
      .filter(([file]) => !seedFiles.has(file))
      .map(([file, depth]) => ({ file, depth })),
    depth: Math.max(0, ...symbolDepth.values(), ...fileDepth.values())
  };
}

/**
 * Dead-code report: files unreachable from entry roots via import edges,
 * and symbols neither exported nor targeted by any call edge.
 * @param {any} index
 * @param {{ entryRoots?: string[] }} [options]
 */
export function deadCodeReport(index, { entryRoots = [] } = {}) {
  const lookup = getLookup(index);
  const fileSet = new Set(index.files.map((file) => file.path));
  const normalizedEntryRoots = entryRoots
    .map((file) => String(file ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter(Boolean);
  const roots = normalizedEntryRoots.length
    ? [...new Set(normalizedEntryRoots.filter((file) => fileSet.has(file)))]
    : index.files.filter((file) => (lookup.importersByFile.get(file.path)?.length ?? 0) === 0).map((file) => file.path);

  const reachable = new Set();
  const queue = [...roots];
  while (queue.length) {
    const file = queue.shift();
    if (reachable.has(file)) continue;
    reachable.add(file);
    const record = lookup.fileByPath.get(file);
    for (const imp of record?.imports ?? []) {
      if (!imp.external && fileSet.has(imp.target)) queue.push(imp.target);
    }
  }

  const unreachableFiles = index.files
    .filter((file) => !reachable.has(file.path))
    .map((file) => ({ path: file.path, symbols: (lookup.symbolsByFile.get(file.path) ?? []).map((symbol) => symbol.id) }));

  const unreachableSymbols = index.symbols
    .filter((symbol) => !symbol.exported && (lookup.callersByTargetId.get(symbol.id)?.length ?? 0) === 0)
    .map((symbol) => ({ id: symbol.id, name: symbol.name, kind: symbol.kind, file: symbol.file }));

  return { roots: [...roots], reachableFiles: [...reachable].sort(), unreachableFiles, unreachableSymbols };
}

export function saveCodeIndex(index, filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(index), "utf8");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        renamed = true;
        return filePath;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 5) throw err;
        pauseSyncMs(attempt * 8);
      }
    }
    return filePath;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // catch-ok: 尽力清理残留临时文件，保留原始写入异常
      }
    }
  }
}

export function loadCodeIndex(filePath) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!record || record.schemaVersion !== CODE_INDEX_SCHEMA_VERSION || !Array.isArray(record.files) || !Array.isArray(record.symbols) || !Array.isArray(record.calls)) {
    return null;
  }
  return record;
}

export function codeIndexPath(projectRoot, rootDir = ".equaxis/runtime/code-graph") {
  const targetDir = resolveProjectRuntimeDir(projectRoot, {
    rawDir: rootDir,
    defaultSubdir: "code-graph"
  });
  const primary = path.join(targetDir, "index.json");
  if (fs.existsSync(primary)) return primary;
  for (const candDir of listProjectRuntimeCandidateDirs(projectRoot, {
    rawDir: rootDir,
    defaultSubdir: "code-graph"
  })) {
    const candidate = path.join(candDir, "index.json");
    if (fs.existsSync(candidate)) return candidate;
  }
  return primary;
}

/** Whether a persisted index is still fresh enough to reuse (fixes default now=Date.now bug). */
export function isIndexFresh(index, { maxAgeMs = 6 * 3600 * 1000, now = Date.now } = {}) {
  if (!index?.builtAt) return false;
  const built = Date.parse(index.builtAt);
  if (!Number.isFinite(built)) return false;
  const currentMs = typeof now === "function" ? now() : Number(now);
  if (!Number.isFinite(currentMs)) return false;
  return currentMs - built <= maxAgeMs;
}

export function overlayTraceEdits(index, edits = []) {
  const lookup = getLookup(index);
  const touched = [];
  const editedWithoutCallers = [];
  const editedFileUnreferenced = [];
  const seenFiles = new Set();
  for (const edit of edits) {
    const file = String(edit.file ?? "").replaceAll("\\", "/");
    if (!lookup.fileByPath.has(file) || seenFiles.has(file)) continue;
    seenFiles.add(file);
    const symbols = lookup.symbolsByFile.get(file) ?? [];
    for (const symbol of symbols) {
      if ((lookup.callersByTargetId.get(symbol.id)?.length ?? 0) === 0) {
        editedWithoutCallers.push({ id: symbol.id, name: symbol.name, kind: symbol.kind, file });
      }
    }
    if ((lookup.importersByFile.get(file)?.length ?? 0) === 0) {
      editedFileUnreferenced.push({ file });
    }
    touched.push({ file, at: edit.at ?? null, symbols: symbols.map((symbol) => symbol.id) });
  }
  const dynamicEdges = touched.flatMap((entry) => entry.symbols.map((id) => ({ file: entry.file, symbol: id })));
  return { touched, editedWithoutCallers, editedFileUnreferenced, dynamicEdges };
}

export function collectEditedFilesFromCheckpoints(projectRoot, { traceDir = ".equaxis/runtime", limit = 20 } = {}) {
  const checkpoints = listCheckpoints({ projectRoot: path.resolve(projectRoot), traceDir, limit });
  const edits = [];
  const seen = new Set();
  for (const checkpoint of checkpoints) {
    for (const file of checkpoint.files ?? []) {
      const target = typeof file === "string" ? file : file?.relPath;
      if (!target) continue;
      const normalized = String(target).replaceAll("\\", "/");
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      edits.push({ file: normalized, at: checkpoint.createdAt ?? null, checkpointId: checkpoint.id });
    }
  }
  return edits;
}
