#!/usr/bin/env node

/**
 * Equaxis 扩展斜杠命令与快捷键防冲突静态门禁：
 * - 动态解析已安装 `@earendil-works/pi-coding-agent` 的内置交互命令集与保留快捷键
 * - 使用 TypeScript AST 扫描 `.pi/extensions/*.ts`（及被其直接调用的本地注册助手）中全部
 *   `registerCommand(...)` 与 `registerShortcut(...)` 注册点
 * - 拦截扩展内重复注册、跨扩展重名冲突、以及未经显式授权的 Pi 内置命令/快捷键覆写
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { PI_CORE_PACKAGE, resolvePiPackage } from "../src/extension-compat.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PI_PKG_REL = path.join("node_modules", "@earendil-works", "pi-coding-agent");

/**
 * 经架构显式授权覆写 Pi 内置斜杠命令的白名单（精确绑定扩展文件与覆写原因）。
 * 任何未登记扩展、或同一命令被多个扩展/多次注册仍会被门禁硬拦截。
 */
export const ALLOWED_BUILTIN_COMMAND_OVERRIDES = Object.freeze([
  Object.freeze({
    name: "export",
    extensionFile: ".pi/extensions/settings-panel.ts",
    reason:
      "Pi 原生 /export 仅支持无脱敏 HTML/JSONL 导出；Equaxis 覆写以强制执行 sk-/Bearer/Token 脱敏并支持 md/json/html 三格式导出（配合 EquaxisRoundedEditor 接管交互提交）"
  })
]);

/**
 * 经架构显式授权覆写 Pi 内置保留快捷键的白名单（精确绑定扩展文件、键位与原因）。
 */
export const ALLOWED_BUILTIN_SHORTCUT_OVERRIDES = Object.freeze([
  Object.freeze({
    key: "ctrl+k",
    extensionFile: ".pi/extensions/equaxis-tui.ts",
    builtinAction: "tui.editor.deleteToLineEnd",
    reason:
      "Equaxis 命令面板热键与桌面端统一为 Ctrl+K，且已在 EquaxisRoundedEditor.handleInput 显式接管，避免与编辑器行尾删除静默冲突"
  })
]);

function normalizePosix(relPath) {
  return String(relPath ?? "").replace(/\\/g, "/");
}

function resolvePiDistBase(repoRoot) {
  const resolvedPkg = resolvePiPackage(PI_CORE_PACKAGE, [repoRoot, DEFAULT_ROOT]);
  if (resolvedPkg) {
    const distDir = path.join(resolvedPkg.packageDir, "dist");
    if (fs.existsSync(path.join(distDir, "core", "slash-commands.js"))) {
      return distDir;
    }
  }
  const candidates = [
    path.join(path.resolve(repoRoot), PI_PKG_REL, "dist"),
    path.join(DEFAULT_ROOT, PI_PKG_REL, "dist")
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "core", "slash-commands.js"))) {
      return dir;
    }
  }
  throw new Error(
    `未找到已安装的 @earendil-works/pi-coding-agent（已探测: ${candidates.join(", ")}）`
  );
}

function extractStringArrayConstFromFile(filePath, constName) {
  if (!fs.existsSync(filePath)) return [];
  const code = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = [];
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === constName &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        if (ts.isStringLiteralLike(el)) found.push(el.text);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * 动态读取已安装 `@earendil-works/pi-coding-agent` 的内置交互斜杠命令与保留快捷键集合。
 */
export async function loadPiBuiltinRegistry({
  repoRoot = DEFAULT_ROOT,
  builtinCommands,
  builtinReservedShortcuts
} = {}) {
  const distDir = resolvePiDistBase(repoRoot);
  const slashPath = path.join(distDir, "core", "slash-commands.js");
  const keybindingsPath = path.join(distDir, "core", "keybindings.js");
  const runnerPath = path.join(distDir, "core", "extensions", "runner.js");

  let commandSet;
  if (builtinCommands) {
    commandSet = new Set(Array.from(builtinCommands, (c) => String(c).trim()).filter(Boolean));
  } else {
    const slashMod = await import(pathToFileURL(slashPath).href);
    const list = Array.isArray(slashMod?.BUILTIN_SLASH_COMMANDS) ? slashMod.BUILTIN_SLASH_COMMANDS : [];
    if (list.length === 0) {
      throw new Error(`无法从 ${slashPath} 解析 BUILTIN_SLASH_COMMANDS`);
    }
    commandSet = new Set(list.map((c) => String(c?.name ?? "").trim()).filter(Boolean));
  }

  let shortcutMap;
  if (builtinReservedShortcuts instanceof Map) {
    shortcutMap = new Map(builtinReservedShortcuts);
  } else if (Array.isArray(builtinReservedShortcuts) || builtinReservedShortcuts instanceof Set) {
    shortcutMap = new Map(Array.from(builtinReservedShortcuts, (k) => [String(k).toLowerCase(), "injected"]));
  } else {
    shortcutMap = new Map();
    const kbMod = await import(pathToFileURL(keybindingsPath).href);
    const reservedIds = extractStringArrayConstFromFile(runnerPath, "RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS");
    const kbDefs = kbMod?.KEYBINDINGS ?? {};
    for (const id of reservedIds) {
      const def = kbDefs[id];
      const keys = Array.isArray(def?.defaultKeys)
        ? def.defaultKeys
        : typeof def?.defaultKeys === "string"
          ? [def.defaultKeys]
          : [];
      for (const k of keys) {
        const norm = String(k).trim().toLowerCase();
        if (norm && !shortcutMap.has(norm)) shortcutMap.set(norm, id);
      }
    }
  }

  return { distDir, commands: commandSet, reservedShortcuts: shortcutMap };
}

function scriptKindFor(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function collectStringConstants(sourceFile) {
  const map = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      map.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return map;
}

function resolveLiteralArg(expr, stringConsts) {
  if (!expr) return null;
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isIdentifier(expr) && stringConsts.has(expr.text)) return stringConsts.get(expr.text);
  return null;
}

function collectRegistrationsInNode(rootNode, sourceFile, relFile, ownerExtension, stringConsts) {
  const commands = [];
  const shortcuts = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const propName = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (propName === "registerCommand" || propName === "registerShortcut") {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const line = pos.line + 1;
        const firstArg = node.arguments[0];
        const resolved = resolveLiteralArg(firstArg, stringConsts);
        const item = {
          name: resolved,
          raw: firstArg ? firstArg.getText(sourceFile) : "",
          dynamic: resolved === null,
          file: relFile,
          ownerExtension,
          line
        };
        if (propName === "registerCommand") commands.push(item);
        else shortcuts.push(item);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(rootNode);
  return { commands, shortcuts };
}

function resolveExistingModulePath(baseDir, specifier) {
  const candidate = path.resolve(baseDir, specifier);
  const probes = [candidate, `${candidate}.ts`, `${candidate}.mjs`, `${candidate}.js`, path.join(candidate, "index.ts"), path.join(candidate, "index.mjs")];
  return probes.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) ?? null;
}

function findHelperNodeInSource(sourceFile, exportName) {
  let target = null;
  const visit = (node) => {
    if (target) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === exportName) {
      target = node;
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === exportName && node.initializer) {
      target = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return target;
}

function collectInvokedRelativeHelpers(extFile, sourceFile, repoRoot, relExtFile) {
  const importedHelpers = new Map();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith(".")) continue;
    const targetPath = resolveExistingModulePath(path.dirname(extFile), spec);
    if (!targetPath) continue;
    const relTarget = path.relative(repoRoot, targetPath);
    if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) continue;
    const named = stmt.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        const localName = el.name.text;
        const exportedName = (el.propertyName ?? el.name).text;
        importedHelpers.set(localName, { targetPath, exportedName });
      }
    }
  }

  if (importedHelpers.size === 0) return { commands: [], shortcuts: [] };

  const invoked = new Set();
  const scanCalls = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && importedHelpers.has(node.expression.text)) {
      invoked.add(node.expression.text);
    }
    ts.forEachChild(node, scanCalls);
  };
  scanCalls(sourceFile);

  const commands = [];
  const shortcuts = [];
  const parsedCache = new Map();
  for (const localName of invoked) {
    const info = importedHelpers.get(localName);
    let sf = parsedCache.get(info.targetPath);
    if (!sf) {
      const code = fs.readFileSync(info.targetPath, "utf8");
      sf = ts.createSourceFile(info.targetPath, code, ts.ScriptTarget.Latest, true, scriptKindFor(info.targetPath));
      parsedCache.set(info.targetPath, sf);
    }
    const fnNode = findHelperNodeInSource(sf, info.exportedName);
    if (!fnNode) continue;
    const helperRel = normalizePosix(path.relative(repoRoot, info.targetPath));
    const consts = collectStringConstants(sf);
    const res = collectRegistrationsInNode(fnNode, sf, helperRel, relExtFile, consts);
    commands.push(...res.commands);
    shortcuts.push(...res.shortcuts);
  }
  return { commands, shortcuts };
}

/**
 * 扫描 `.pi/extensions/*.ts`（及被其调用的本地注册助手）中所有命令与快捷键注册调用。
 */
export function scanExtensionCommandRegistrations({
  repoRoot = DEFAULT_ROOT,
  includeVendor = false,
  followLocalHelpers = true
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const extDir = path.join(resolvedRoot, ".pi", "extensions");
  if (!fs.existsSync(extDir)) {
    return { files: [], commands: [], shortcuts: [] };
  }

  const extFiles = [];
  const walk = (dir, topOnly) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      if (!includeVendor && entry.name === "vendor") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!topOnly || includeVendor) walk(full, false);
      } else if (entry.isFile() && /\.ts$/i.test(entry.name) && !/\.test\.ts$/i.test(entry.name)) {
        extFiles.push(full);
      }
    }
  };
  walk(extDir, !includeVendor);

  const commands = [];
  const shortcuts = [];
  const files = [];
  for (const absFile of extFiles) {
    const relFile = normalizePosix(path.relative(resolvedRoot, absFile));
    files.push(relFile);
    const code = fs.readFileSync(absFile, "utf8");
    const sf = ts.createSourceFile(absFile, code, ts.ScriptTarget.Latest, true, scriptKindFor(absFile));
    const consts = collectStringConstants(sf);
    const direct = collectRegistrationsInNode(sf, sf, relFile, relFile, consts);
    commands.push(...direct.commands);
    shortcuts.push(...direct.shortcuts);
    if (followLocalHelpers) {
      const delegated = collectInvokedRelativeHelpers(absFile, sf, resolvedRoot, relFile);
      commands.push(...delegated.commands);
      shortcuts.push(...delegated.shortcuts);
    }
  }

  return { files, commands, shortcuts };
}

function buildOverrideIndex(entries, keyField) {
  const map = new Map();
  for (const entry of entries ?? []) {
    const k = String(entry?.[keyField] ?? "").trim();
    const ext = normalizePosix(entry?.extensionFile ?? "");
    const reason = String(entry?.reason ?? "").trim();
    if (!k || !ext || !reason) continue;
    const normK = keyField === "key" ? k.toLowerCase() : k;
    map.set(`${ext}::${normK}`, { ...entry, [keyField]: normK, extensionFile: ext, reason });
  }
  return map;
}

/**
 * 执行跨扩展命令与快捷键防冲突静态检查。
 * @returns {Promise<{ ok: boolean, filesChecked: number, commandCount: number, shortcutCount: number, builtinCommandCount: number, builtinShortcutCount: number, commands: any[], shortcuts: any[], allowedOverridesUsed: any[], violations: any[] }>}
 */
export async function checkExtensionCommands(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_ROOT);
  const registry = await loadPiBuiltinRegistry({
    repoRoot,
    builtinCommands: options.builtinCommands,
    builtinReservedShortcuts: options.builtinReservedShortcuts
  });
  const scanned = scanExtensionCommandRegistrations({
    repoRoot,
    includeVendor: Boolean(options.includeVendor),
    followLocalHelpers: options.followLocalHelpers !== false
  });

  const cmdOverrideMap = buildOverrideIndex(
    options.allowedCommandOverrides ?? ALLOWED_BUILTIN_COMMAND_OVERRIDES,
    "name"
  );
  const keyOverrideMap = buildOverrideIndex(
    options.allowedShortcutOverrides ?? ALLOWED_BUILTIN_SHORTCUT_OVERRIDES,
    "key"
  );

  const violations = [];
  const allowedOverridesUsed = [];
  const cmdsByName = new Map();
  const cmdsPerExt = new Set();

  for (const item of scanned.commands) {
    if (item.dynamic || !item.name) {
      violations.push({
        kind: "dynamic_command_name",
        file: item.file,
        line: item.line,
        name: item.raw || "<unknown>",
        message: `${item.file}:${item.line} 注册了无法静态解析的动态斜杠命令 (${item.raw})`
      });
      continue;
    }
    const perExtKey = `${item.ownerExtension}::${item.name}`;
    if (cmdsPerExt.has(perExtKey)) {
      violations.push({
        kind: "duplicate_command_in_extension",
        file: item.file,
        line: item.line,
        name: item.name,
        message: `扩展 ${item.ownerExtension} 重复注册了斜杠命令 /${item.name}（${item.file}:${item.line}）`
      });
    } else {
      cmdsPerExt.add(perExtKey);
    }

    const prev = cmdsByName.get(item.name);
    if (prev && prev.ownerExtension !== item.ownerExtension) {
      violations.push({
        kind: "duplicate_command_across_extensions",
        file: item.file,
        line: item.line,
        name: item.name,
        conflictWith: prev,
        message: `斜杠命令 /${item.name} 跨扩展冲突：${prev.ownerExtension} (${prev.file}:${prev.line}) 与 ${item.ownerExtension} (${item.file}:${item.line})`
      });
    } else if (!prev) {
      cmdsByName.set(item.name, item);
    }

    if (registry.commands.has(item.name)) {
      const auth = cmdOverrideMap.get(`${item.ownerExtension}::${item.name}`);
      if (auth) {
        allowedOverridesUsed.push({ kind: "command", name: item.name, extensionFile: item.ownerExtension, reason: auth.reason });
      } else {
        violations.push({
          kind: "builtin_command_conflict",
          file: item.file,
          line: item.line,
          name: item.name,
          message: `未经授权覆写 Pi 内置交互命令 /${item.name}：${item.file}:${item.line}（若确需覆写请在白名单显式登记原因）`
        });
      }
    }
  }

  const keysByNorm = new Map();
  const keysPerExt = new Set();
  for (const item of scanned.shortcuts) {
    if (item.dynamic || !item.name) {
      violations.push({
        kind: "dynamic_shortcut",
        file: item.file,
        line: item.line,
        name: item.raw || "<unknown>",
        message: `${item.file}:${item.line} 注册了无法静态解析的动态快捷键 (${item.raw})`
      });
      continue;
    }
    const normKey = item.name.toLowerCase();
    const perExtKey = `${item.ownerExtension}::${normKey}`;
    if (keysPerExt.has(perExtKey)) {
      violations.push({
        kind: "duplicate_shortcut_in_extension",
        file: item.file,
        line: item.line,
        name: normKey,
        message: `扩展 ${item.ownerExtension} 重复注册了快捷键 ${normKey}（${item.file}:${item.line}）`
      });
    } else {
      keysPerExt.add(perExtKey);
    }

    const prev = keysByNorm.get(normKey);
    if (prev && prev.ownerExtension !== item.ownerExtension) {
      violations.push({
        kind: "duplicate_shortcut_across_extensions",
        file: item.file,
        line: item.line,
        name: normKey,
        conflictWith: prev,
        message: `快捷键 ${normKey} 跨扩展冲突：${prev.ownerExtension} (${prev.file}:${prev.line}) 与 ${item.ownerExtension} (${item.file}:${item.line})`
      });
    } else if (!prev) {
      keysByNorm.set(normKey, item);
    }

    const builtinBinding = registry.reservedShortcuts.get(normKey);
    if (builtinBinding) {
      const auth = keyOverrideMap.get(`${item.ownerExtension}::${normKey}`);
      if (auth) {
        allowedOverridesUsed.push({ kind: "shortcut", name: normKey, builtinAction: builtinBinding, extensionFile: item.ownerExtension, reason: auth.reason });
      } else {
        violations.push({
          kind: "builtin_shortcut_conflict",
          file: item.file,
          line: item.line,
          name: normKey,
          builtinAction: builtinBinding,
          message: `未经授权覆写 Pi 保留快捷键 ${normKey} (${builtinBinding})：${item.file}:${item.line}`
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    filesChecked: scanned.files.length,
    commandCount: scanned.commands.length,
    shortcutCount: scanned.shortcuts.length,
    builtinCommandCount: registry.commands.size,
    builtinShortcutCount: registry.reservedShortcuts.size,
    commands: scanned.commands,
    shortcuts: scanned.shortcuts,
    allowedOverridesUsed,
    violations
  };
}

/** 格式化门禁检查结果文本。 */
export function formatExtensionCommandsReport(report) {
  if (report.ok) {
    const authNote = report.allowedOverridesUsed?.length
      ? `; authorized overrides=${report.allowedOverridesUsed.length}`
      : "";
    return `extension-commands: OK (${report.filesChecked} extensions, ${report.commandCount} commands, ${report.shortcutCount} shortcuts checked against ${report.builtinCommandCount} Pi builtin commands & ${report.builtinShortcutCount} reserved shortcuts${authNote})`;
  }
  const lines = [
    `[extension-commands] 发现 ${report.violations.length} 处命令或快捷键冲突：`
  ];
  for (const v of report.violations) {
    lines.push(`  FAIL [${v.kind}] ${v.message}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  let repoRoot = DEFAULT_ROOT;
  let json = false;
  let includeVendor = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--json") json = true;
    else if (tok === "--include-vendor") includeVendor = true;
    else if (tok === "--root" && argv[i + 1]) repoRoot = path.resolve(argv[++i]);
    else if (tok.startsWith("--root=")) repoRoot = path.resolve(tok.slice("--root=".length));
  }
  return { repoRoot, json, includeVendor };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    // catch-ok: realpath 解析失败时回退至 URL 字符串比较判断入口执行
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2));
  const report = await checkExtensionCommands({
    repoRoot: args.repoRoot,
    includeVendor: args.includeVendor
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    process.stdout.write(`${formatExtensionCommandsReport(report)}\n`);
  } else {
    process.stderr.write(`${formatExtensionCommandsReport(report)}\n`);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}
