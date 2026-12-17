import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { sanitizeToolSubprocessEnv } from "#sandbox/os-backends";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import { assertPathInside, hashText, renameSyncWithRetry } from "#sandbox/workspace-guard";

const SUPPORTED_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".pi", ".equaxis", "dist", "build", "coverage", "target", ".next", ".venv", "venv"]);
const AST_SERVICE_CACHE = new Map();
const MAX_AST_SERVICE_CACHE = 4;

function astPathKey(filePath, platform = process.platform) {
  const resolved = path.resolve(String(filePath ?? ""));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 清理进程级 AST LanguageService 缓存（测试或工作区重置时调用）。 */
export function resetAstServiceCache() {
  for (const entry of AST_SERVICE_CACHE.values()) {
    try { entry.service?.dispose?.(); } catch { /* catch-ok: dispose 容错 */ }
  }
  AST_SERVICE_CACHE.clear();
}

function loadCompilerOptions(cwd, targetFile) {
  const defaults = {
    allowJs: true,
    allowSyntheticDefaultImports: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.ReactJSX,
    skipLibCheck: true
  };
  try {
    const startDir = targetFile ? path.dirname(targetFile) : cwd;
    const cfgPath =
      ts.findConfigFile(startDir, ts.sys.fileExists, "tsconfig.json") ??
      ts.findConfigFile(startDir, ts.sys.fileExists, "jsconfig.json");
    if (!cfgPath) return defaults;
    const relCfg = path.relative(cwd, cfgPath);
    if (relCfg.startsWith("..") || path.isAbsolute(relCfg)) return defaults;
    const readRes = ts.readConfigFile(cfgPath, ts.sys.readFile);
    if (readRes.error || !readRes.config) return defaults;
    const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, path.dirname(cfgPath));
    return { ...defaults, ...parsed.options, allowJs: true, skipLibCheck: true };
  } catch {
    return defaults;
  }
}

function defaultRunCommand(command, args, options) {
  return spawnSyncManaged(command, args, {
    cwd: options?.cwd,
    env: sanitizeToolSubprocessEnv(options?.env ?? process.env),
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    ...(options?.spawnSyncImpl ? { spawnSyncImpl: options.spawnSyncImpl } : {}),
    ...(options?.platform ? { platform: options.platform } : {})
  });
}

function assertWorkspacePath(cwd, targetPath, label) {
  try {
    return assertPathInside(targetPath, cwd);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${label} must stay inside the workspace (${detail})`);
  }
}

function readTarget(cwd, target) {
  const { absPath: absolutePath } = assertWorkspacePath(cwd, String(target ?? ""), "AST target");
  if (!SUPPORTED_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) throw new Error("AST tools support JavaScript and TypeScript files only");
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) throw new Error(`AST target does not exist: ${target}`);
  return { absolutePath, text: fs.readFileSync(absolutePath, "utf8") };
}

function collectWorkspaceFiles(cwd, targetPath, platform = process.platform) {
  const files = [];
  const seen = new Set();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) visit(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const filePath = path.join(directory, entry.name);
      if (SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        const key = astPathKey(filePath, platform);
        if (!seen.has(key)) {
          seen.add(key);
          files.push(filePath);
        }
      }
    }
  };
  visit(cwd);
  const targetKey = astPathKey(targetPath, platform);
  if (!seen.has(targetKey)) {
    seen.add(targetKey);
    files.push(targetPath);
  }
  return files.sort();
}

function createLanguageService(filePath, text, options = {}) {
  const cwd = path.resolve(options.cwd ?? path.dirname(filePath));
  const platform = options.platform ?? process.platform;
  const scope = options.scope === "workspace" ? "workspace" : "file";
  const scriptFiles = scope === "workspace" ? collectWorkspaceFiles(cwd, filePath, platform) : [filePath];
  const targetKey = astPathKey(filePath, platform);
  const textByFile = new Map();
  const canonicalPathByKey = new Map();
  const versionsByFile = new Map();
  for (const name of scriptFiles) {
    const key = astPathKey(name, platform);
    const content = key === targetKey ? text : fs.readFileSync(name, "utf8");
    textByFile.set(key, content);
    canonicalPathByKey.set(key, path.resolve(name));
    versionsByFile.set(key, hashText(content));
  }
  const canonicalTargetPath = canonicalPathByKey.get(targetKey) ?? path.resolve(filePath);

  const cacheKey = `${astPathKey(cwd, platform)}::${scope}`;
  if (scope === "workspace" && AST_SERVICE_CACHE.has(cacheKey)) {
    const cached = AST_SERVICE_CACHE.get(cacheKey);
    cached.scriptFiles = scriptFiles;
    cached.textByFile = textByFile;
    cached.canonicalPathByKey = canonicalPathByKey;
    cached.versionsByFile = versionsByFile;
    cached.compilerOptions = loadCompilerOptions(cwd, canonicalTargetPath);
    return { service: cached.service, textByFile, canonicalPathByKey, canonicalTargetPath };
  }

  const state = {
    scriptFiles,
    textByFile,
    canonicalPathByKey,
    versionsByFile,
    compilerOptions: loadCompilerOptions(cwd, canonicalTargetPath),
    service: null
  };
  const host = {
    useCaseSensitiveFileNames: () => platform !== "win32",
    getScriptFileNames: () => state.scriptFiles,
    getScriptVersion: (name) => state.versionsByFile.get(astPathKey(name, platform)) ?? "0",
    getScriptSnapshot: (name) => {
      const hit = state.textByFile.get(astPathKey(name, platform));
      if (hit !== undefined) return ts.ScriptSnapshot.fromString(hit);
      return ts.sys.fileExists(name) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(name) ?? "") : undefined;
    },
    getCurrentDirectory: () => cwd,
    getCompilationSettings: () => state.compilerOptions,
    getDefaultLibFileName: (compilerOptions) => ts.getDefaultLibFilePath(compilerOptions),
    fileExists: (name) => state.textByFile.has(astPathKey(name, platform)) || ts.sys.fileExists(name),
    readFile: (name) => state.textByFile.get(astPathKey(name, platform)) ?? ts.sys.readFile(name),
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists
  };
  state.service = ts.createLanguageService(host);
  if (scope === "workspace") {
    if (AST_SERVICE_CACHE.size >= MAX_AST_SERVICE_CACHE) {
      const oldestKey = AST_SERVICE_CACHE.keys().next().value;
      const old = AST_SERVICE_CACHE.get(oldestKey);
      try { old?.service?.dispose?.(); } catch { /* catch-ok: 旧 AST 语言服务释放失败不影响新实例创建 */ }
      AST_SERVICE_CACHE.delete(oldestKey);
    }
    AST_SERVICE_CACHE.set(cacheKey, state);
  }
  return { service: state.service, textByFile, canonicalPathByKey, canonicalTargetPath };
}

function offsetAt(text, line, character) {
  const source = ts.createSourceFile("input.ts", text, ts.ScriptTarget.Latest, true);
  const starts = source.getLineStarts();
  const safeLine = Math.max(0, Math.min(Number(line ?? 0), starts.length - 1));
  const start = starts[safeLine] ?? 0;
  return Math.max(start, Math.min(start + Math.max(0, Number(character ?? 0)), text.length));
}

function rangeFor(text, start, length) {
  const source = ts.createSourceFile("input.ts", text, ts.ScriptTarget.Latest, true);
  const begin = source.getLineAndCharacterOfPosition(start);
  const end = source.getLineAndCharacterOfPosition(start + length);
  return { start: { line: begin.line, character: begin.character }, end: { line: end.line, character: end.character } };
}

function relative(cwd, filePath) { return path.relative(cwd, filePath).replaceAll("\\", "/") || path.basename(filePath); }

function locationSummary(cwd, textByFile, canonicalPathByKey, location, platform = process.platform) {
  const key = astPathKey(location.fileName, platform);
  const filePath = canonicalPathByKey.get(key) ?? path.resolve(location.fileName);
  const fileText = textByFile.get(key) ?? (fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "");
  return { filePath: relative(cwd, filePath), start: location.textSpan.start, length: location.textSpan.length, range: rangeFor(fileText, location.textSpan.start, location.textSpan.length) };
}

function groupedEdits(cwd, textByFile, canonicalPathByKey, locations, newName, platform = process.platform) {
  const byFile = new Map();
  for (const item of locations) {
    const key = astPathKey(item.fileName, platform);
    const fileText = textByFile.get(key);
    if (fileText === undefined) continue;
    const filePath = canonicalPathByKey.get(key) ?? path.resolve(item.fileName);
    assertWorkspacePath(cwd, filePath, "AST target");
    if (!byFile.has(key)) byFile.set(key, { filePath, edits: [] });
    byFile.get(key).edits.push({ start: item.textSpan.start, length: item.textSpan.length, newText: `${item.prefixText ?? ""}${newName}${item.suffixText ?? ""}`, range: rangeFor(fileText, item.textSpan.start, item.textSpan.length) });
  }
  return [...byFile.entries()].map(([key, { filePath, edits }]) => {
    const originalText = textByFile.get(key);
    const sorted = edits.sort((left, right) => right.start - left.start);
    let updatedText = originalText;
    for (const edit of sorted) updatedText = updatedText.slice(0, edit.start) + edit.newText + updatedText.slice(edit.start + edit.length);
    return { filePath, path: relative(cwd, filePath), expectedHash: hashText(originalText), editCount: edits.length, edits: sorted, updatedText };
  }).sort((left, right) => left.path.localeCompare(right.path));
}

function expectedHashFor(input, fileEdit, platform = process.platform) {
  const expectedHashes = input.expectedHashes && typeof input.expectedHashes === "object" ? input.expectedHashes : {};
  let raw = expectedHashes[fileEdit.path] ?? expectedHashes[fileEdit.filePath];
  if (raw === undefined && platform === "win32") {
    const relLower = fileEdit.path.toLowerCase();
    const absLower = fileEdit.filePath.toLowerCase();
    for (const [k, v] of Object.entries(expectedHashes)) {
      const kNorm = String(k).replaceAll("\\", "/").toLowerCase();
      if (kNorm === relLower || path.resolve(k).toLowerCase() === absLower) {
        raw = v;
        break;
      }
    }
  }
  return String(raw ?? input.expectedHash ?? "").trim().toLowerCase();
}

function writeFileAtomic(filePath, content, { renameSyncImpl } = {}) {
  const tempPath = `${filePath}.equaxis-ast-${process.pid}-${crypto.randomUUID()}.tmp`;
  let mode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // catch-ok: target may not exist yet or stat may fail; fall back to default mode
  }
  try {
    const writeOpts = Buffer.isBuffer(content)
      ? (mode !== undefined ? { mode } : undefined)
      : (mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    fs.writeFileSync(tempPath, content, writeOpts);
    if (mode !== undefined) {
      try {
        fs.chmodSync(tempPath, mode);
      } catch {
        // catch-ok: chmod may be unsupported on some filesystems
      }
    }
    renameSyncWithRetry(tempPath, filePath, renameSyncImpl ? { renameSyncImpl, baseDelayMs: 1 } : undefined);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      /* catch-ok: 原子替换失败后尽力清理临时文件 */
    }
    throw error;
  }
}

export function inspectAst(input, options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const platform = options.platform ?? process.platform;
  const target = readTarget(cwd, input.path);
  const scope = input.scope === "workspace" ? "workspace" : "file";
  const { service, textByFile, canonicalPathByKey, canonicalTargetPath } = createLanguageService(
    target.absolutePath,
    target.text,
    { cwd, scope, platform }
  );
  const offset = offsetAt(target.text, input.line, input.character);
  const quickInfo = service.getQuickInfoAtPosition(canonicalTargetPath, offset);
  const definitions = service.getDefinitionAtPosition(canonicalTargetPath, offset) ?? [];
  const rename = service.getRenameInfo(canonicalTargetPath, offset, { allowRenameOfImportPath: false });
  return { path: relative(cwd, canonicalTargetPath), scope, position: { line: Number(input.line ?? 0), character: Number(input.character ?? 0) }, symbol: quickInfo?.displayParts ? ts.displayPartsToString(quickInfo.displayParts) : null, kind: quickInfo?.kind ?? null, canRename: Boolean(rename.canRename), renameReason: rename.canRename ? null : rename.localizedErrorMessage, triggerSpan: rename.triggerSpan ? rangeFor(target.text, rename.triggerSpan.start, rename.triggerSpan.length) : null, definitions: definitions.map((item) => locationSummary(cwd, textByFile, canonicalPathByKey, item, platform)) };
}

export function renameAst(input, options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const platform = options.platform ?? process.platform;
  const target = readTarget(cwd, input.path);
  const newName = String(input.newName ?? "").trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newName)) throw new Error("newName must be a valid JavaScript identifier");
  const scope = input.scope === "workspace" ? "workspace" : "file";
  const { service, textByFile, canonicalPathByKey, canonicalTargetPath } = createLanguageService(
    target.absolutePath,
    target.text,
    { cwd, scope, platform }
  );
  const targetKey = astPathKey(canonicalTargetPath, platform);
  const offset = offsetAt(target.text, input.line, input.character);
  const rename = service.getRenameInfo(canonicalTargetPath, offset, { allowRenameOfImportPath: false });
  if (!rename.canRename) throw new Error(rename.localizedErrorMessage || "symbol cannot be renamed");
  const locations = service.findRenameLocations(canonicalTargetPath, offset, false, false, { providePrefixAndSuffixTextForRename: true }) ?? [];
  if (scope !== "workspace" && locations.some((item) => astPathKey(item.fileName, platform) !== targetKey)) throw new Error("rename would modify files outside the selected target; pass scope=workspace to preview all affected files");
  const files = groupedEdits(cwd, textByFile, canonicalPathByKey, locations, newName, platform);
  const hashes = Object.fromEntries(files.map((file) => [file.path, file.expectedHash]));
  const writeOpts = options.renameSyncImpl ? { renameSyncImpl: options.renameSyncImpl } : undefined;
  if (input.apply === true) {
    for (const file of files) {
      assertWorkspacePath(cwd, file.filePath, "AST target");
      const expectedHash = expectedHashFor(input, file, platform);
      if (!expectedHash) throw new Error(`expectedHashes[${file.path}] is required when apply=true`);
      if (expectedHash !== file.expectedHash) throw new Error(`AST target changed since preview: ${file.path}`);
    }
    // 两阶段原子落盘：先保留所有文件原文 Buffer，任一写入失败即反向回滚已提交文件
    const committed = [];
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        assertWorkspacePath(cwd, file.filePath, "AST target");
        const originalBuf = fs.readFileSync(file.filePath);
        if (typeof options.onBeforeWriteFile === "function") {
          options.onBeforeWriteFile({ filePath: file.filePath, path: file.path, index: i });
        }
        writeFileAtomic(file.filePath, file.updatedText, writeOpts);
        committed.push({ filePath: file.filePath, path: file.path, originalBuf });
      }
    } catch (err) {
      const rollbackErrors = [];
      for (let i = committed.length - 1; i >= 0; i -= 1) {
        try {
          writeFileAtomic(committed[i].filePath, committed[i].originalBuf, writeOpts);
        } catch (rbErr) {
          rollbackErrors.push(`${committed[i].path}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }
      const rbSuffix = rollbackErrors.length > 0 ? `; rollback failures: ${rollbackErrors.join("; ")}` : "";
      throw new Error(`AST atomic rename failed (${err instanceof Error ? err.message : String(err)}); rolled back ${committed.length} file(s)${rbSuffix}`);
    }
  }
  const preview = Object.fromEntries(files.map((file) => [file.path, file.updatedText.slice(0, 4000)]));
  const relTarget = relative(cwd, canonicalTargetPath);
  const result = { path: relTarget, scope, symbol: rename.displayName ?? null, newName, changed: files.some((file) => file.editCount > 0), applied: input.apply === true, expectedHash: hashes[relTarget] ?? hashText(target.text), expectedHashes: hashes, editCount: files.reduce((sum, file) => sum + file.editCount, 0), files: files.map(({ filePath, updatedText, ...file }) => file), edits: files.find((file) => astPathKey(file.filePath, platform) === targetKey)?.edits ?? [], preview: preview[relTarget] ?? "", previews: preview };
  // Optional post-apply verification: run a type check after a workspace
  // rename so cross-file breakage surfaces immediately. Opt-in via verify.
  if (input.apply === true && input.verify === "tsc") {
    const localTsc = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
    const hasLocalTsc = fs.existsSync(localTsc);
    const tscCmd = hasLocalTsc ? "node" : "npx";
    const tscArgs = hasLocalTsc ? [localTsc, "--noEmit"] : ["tsc", "--noEmit"];
    const outcome = options.runCommand
      ? options.runCommand(tscCmd, tscArgs, { cwd })
      : defaultRunCommand(tscCmd, tscArgs, {
          cwd,
          env: options.env,
          spawnSyncImpl: options.spawnSyncImpl,
          platform: options.platform
        });
    result.verify = { kind: "tsc", ok: outcome.status === 0, output: String(outcome.stderr || outcome.stdout || "").trim().slice(0, 2000) };
  }
  return result;
}
