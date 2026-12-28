import fs from "node:fs";
import path from "node:path";

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const CONTRACT_FILE = path.join(".pi", "extensions", "contracts.json");
const FAILURE_MODES = new Set(["fatal", "degrade"]);
const RUNTIME_SERVICES = new Set(["config", "diagnostics", "trace", "status"]);

export const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";
export const PI_COMPANION_PACKAGES = Object.freeze([
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui"
]);

function parseVersion(value) {
  const match = String(value ?? "").trim().match(VERSION_PATTERN);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersions(left, right) {
  const a = typeof left === "string" ? parseVersion(left) : left;
  const b = typeof right === "string" ? parseVersion(right) : right;
  if (!a || !b) throw new Error("Cannot compare invalid semantic versions");
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function nextCaretVersion(version) {
  if (version.major > 0) return { major: version.major + 1, minor: 0, patch: 0 };
  if (version.minor > 0) return { major: 0, minor: version.minor + 1, patch: 0 };
  return { major: 0, minor: 0, patch: version.patch + 1 };
}

function nextMinorVersion(version) {
  return { major: version.major, minor: version.minor + 1, patch: 0 };
}

function rangePredicates(range) {
  const value = String(range ?? "").trim();
  if (!value || value === "*") return [];

  const predicates = [];
  for (const token of value.split(/\s+/)) {
    if (!token) continue;
    const prefix = token[0];
    if (prefix === "^" || prefix === "~") {
      const version = parseVersion(token.slice(1));
      if (!version) return undefined;
      predicates.push({ operator: ">=", version });
      predicates.push({ operator: "<", version: prefix === "^" ? nextCaretVersion(version) : nextMinorVersion(version) });
      continue;
    }

    const match = token.match(/^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/);
    if (!match) return undefined;
    predicates.push({ operator: match[1] ?? "=", version: parseVersion(match[2]) });
  }
  return predicates;
}

export function satisfiesVersion(version, range) {
  const parsedVersion = parseVersion(version);
  if (!parsedVersion) return false;
  // Union ranges (`a b || c d`, semver-style) admit a version when any
  // alternative conjunction matches; empty alternatives are dropped.
  const alternatives = String(range ?? "").split("||").map((part) => part.trim()).filter(Boolean);
  if (!alternatives.length) return true; // empty/"*" admits everything (unchanged)
  return alternatives.some((alternative) => {
    const predicates = rangePredicates(alternative);
    if (predicates === undefined) return false;
    return predicates.every(({ operator, version: target }) => {
      const comparison = compareVersions(parsedVersion, target);
      if (operator === ">=") return comparison >= 0;
      if (operator === ">") return comparison > 0;
      if (operator === "<=") return comparison <= 0;
      if (operator === "<") return comparison < 0;
      return comparison === 0;
    });
  });
}

/** A range is syntactically valid when every `||` alternative parses. */
export function isValidVersionRange(range) {
  const value = String(range ?? "").trim();
  if (!value || value === "*") return true;
  const alternatives = value.split("||").map((part) => part.trim()).filter(Boolean);
  if (!alternatives.length) return false;
  return alternatives.every((part) => rangePredicates(part) !== undefined);
}

function issue(severity, message, extra = {}) {
  return { severity, message, ...extra };
}

function isSafeEntry(entry) {
  return typeof entry === "string"
    && entry.length > 0
    && !path.isAbsolute(entry)
    && !entry.split(/[\\/]+/).includes("..");
}

function normalizeManifest(manifest) {
  return manifest && typeof manifest === "object" ? manifest : {};
}

export function loadExtensionContractManifest(projectRoot, manifestPath = path.join(projectRoot, CONTRACT_FILE)) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read extension contract manifest ${manifestPath}: ${error.message}`);
  }
}

export function validateExtensionManifest(manifest, options = {}) {
  const normalized = normalizeManifest(manifest);
  const errors = [];
  const warnings = [];
  const contracts = Array.isArray(normalized.extensions) ? normalized.extensions : [];
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const seenIds = new Set();
  const seenEntries = new Set();
  const providedBy = new Map();

  if (normalized.schemaVersion !== 1) {
    errors.push(issue("error", `unsupported contract schema version: ${String(normalized.schemaVersion)}`));
  }
  if (normalized.manifestVersion !== undefined && normalized.manifestVersion !== 1) {
    errors.push(issue("error", `unsupported extension manifest version: ${String(normalized.manifestVersion)}`));
  }
  if (normalized.config !== undefined) {
    if (normalized.config.schemaVersion !== 1 || typeof normalized.config.path !== "string") {
      errors.push(issue("error", "extension manifest config must point to schema version 1"));
    }
  }
  if (normalized.runtimeServices !== undefined) {
    if (normalized.runtimeServices.version !== 1 || !Array.isArray(normalized.runtimeServices.provides)) {
      errors.push(issue("error", "extension manifest runtimeServices must declare version 1 and provides"));
    } else {
      for (const service of normalized.runtimeServices.provides) {
        if (!RUNTIME_SERVICES.has(service)) errors.push(issue("error", `unknown runtime service: ${service}`));
      }
    }
  }
  if (!isValidVersionRange(normalized.piRange ?? "*")) {
    errors.push(issue("error", `invalid global Pi version range: ${String(normalized.piRange)}`));
  }
  if (!contracts.length) errors.push(issue("error", "extension contract manifest has no extensions"));

  for (const contract of contracts) {
    const id = String(contract?.id ?? "");
    const entry = String(contract?.entry ?? "");
    if (!id || seenIds.has(id)) errors.push(issue("error", `extension id is missing or duplicated: ${id || "<empty>"}`));
    if (id) seenIds.add(id);
    if (!isSafeEntry(entry)) errors.push(issue("error", `unsafe or missing extension entry for ${id || "<unknown>"}`));
    if (entry && seenEntries.has(entry)) errors.push(issue("error", `extension entry is duplicated: ${entry}`));
    if (entry) seenEntries.add(entry);

    if (!Number.isInteger(contract?.contractVersion) || contract.contractVersion < 1) {
      errors.push(issue("error", `invalid contractVersion for ${id || entry}`));
    }
    if (!FAILURE_MODES.has(contract?.failureMode)) {
      errors.push(issue("error", `invalid failureMode for ${id || entry}`));
    }
    if (contract?.piRange !== undefined && !isValidVersionRange(contract.piRange)) {
      errors.push(issue("error", `invalid Pi version range for ${id || entry}: ${String(contract.piRange)}`));
    }
    if (contract?.services !== undefined && (!Array.isArray(contract.services) || contract.services.some((service) => !RUNTIME_SERVICES.has(service)))) {
      errors.push(issue("error", `services must contain only known runtime services for ${id || entry}`));
    }
    if (!Array.isArray(contract?.requires) || !contract.requires.every((item) => typeof item === "string")) {
      errors.push(issue("error", `requires must be an array of strings for ${id || entry}`));
    }
    if (!Array.isArray(contract?.provides) || !contract.provides.every((item) => typeof item === "string")) {
      errors.push(issue("error", `provides must be an array of strings for ${id || entry}`));
    }

    for (const capability of contract?.provides ?? []) {
      if (capability.startsWith("event:")) continue;
      if (providedBy.has(capability)) {
        errors.push(issue("error", `capability ${capability} is provided by both ${providedBy.get(capability)} and ${id}`));
      } else {
        providedBy.set(capability, id);
      }
    }

    if (entry && isSafeEntry(entry) && !fs.existsSync(path.join(projectRoot, ".pi", "extensions", entry))) {
      const target = path.join(".pi", "extensions", entry);
      const severity = contract?.failureMode === "degrade" ? "warning" : "error";
      (severity === "error" ? errors : warnings).push(issue(severity, `extension entry is missing: ${target}`, { id }));
    }
  }

  const graph = Object.fromEntries(contracts.map((contract) => [contract.id, []]));
  for (const contract of contracts) {
    for (const capability of contract.requires ?? []) {
      const provider = providedBy.get(capability);
      if (!provider) {
        errors.push(issue("error", `${contract.id} requires unavailable capability: ${capability}`));
        continue;
      }
      if (provider !== contract.id) graph[contract.id].push(provider);
    }
  }

  const visiting = new Set();
  const visited = new Set();
  function visit(id, chain = []) {
    if (visiting.has(id)) {
      errors.push(issue("error", `extension dependency cycle: ${[...chain, id].join(" -> ")}`));
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of graph[id] ?? []) visit(dependency, [...chain, id]);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of Object.keys(graph)) visit(id);

  const piVersion = options.piVersion;
  if (piVersion !== undefined) {
    if (!parseVersion(piVersion)) {
      errors.push(issue("error", `invalid installed Runtime version: ${String(piVersion)}`));
    } else if (!satisfiesVersion(piVersion, normalized.piRange ?? "*")) {
      errors.push(issue("error", `installed Runtime ${piVersion} does not satisfy ${normalized.piRange}`));
    }
    for (const contract of contracts) {
      if (contract.piRange && !satisfiesVersion(piVersion, contract.piRange)) {
        const target = `${contract.id} requires ${contract.piRange}, installed ${piVersion}`;
        if (contract.failureMode === "degrade") warnings.push(issue("warning", target, { id: contract.id }));
        else errors.push(issue("error", target, { id: contract.id }));
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    graph,
    contracts,
    manifest: normalized,
    piVersion
  };
}

function dedupeSearchRoots(roots = []) {
  const seen = new Set();
  const out = [];
  for (const raw of roots) {
    if (!raw) continue;
    const resolved = path.resolve(String(raw));
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // catch-ok: package.json 缺失或解析失败时返回 null，由上层 Pi 解析检查统一报错
    return null;
  }
}

/**
 * 若当前 CLI 是通过 `node_modules/.bin/*` 或 `node_modules/<pkg>/...` 符号链接路径启动，
 * 提取其所属宿主项目的根路径作为兜底探测起点。
 * @param {string | undefined} [argv1]
 * @returns {string | undefined}
 */
export function resolveInvocationRoot(argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || !argv1.trim()) return undefined;
  const resolved = path.resolve(argv1);
  const parts = resolved.split(path.sep);
  const nmIdx = parts.lastIndexOf("node_modules");
  if (nmIdx <= 0) return undefined;
  const joined = parts.slice(0, nmIdx).join(path.sep);
  if (!joined) return path.parse(resolved).root;
  if (/^[A-Za-z]:$/.test(joined)) return `${joined}${path.sep}`;
  return joined;
}

/**
 * 按 Node.js `node_modules` 向上逐级解析规则定位指定包目录及其 `package.json`。
 * 兼容嵌套安装（`<root>/node_modules/...`）与项目顶层提升安装（`<project>/node_modules/...`）。
 * @param {string} pkgName
 * @param {string | string[]} [searchRoots]
 */
export function resolvePiPackage(pkgName, searchRoots = []) {
  const roots = dedupeSearchRoots(Array.isArray(searchRoots) ? searchRoots : [searchRoots]);
  const segments = String(pkgName ?? "").split("/").filter(Boolean);
  if (!segments.length) return null;

  for (const root of roots) {
    let dir = root;
    while (true) {
      if (path.basename(dir).toLowerCase() !== "node_modules") {
        const candidateDir = path.join(dir, "node_modules", ...segments);
        const pkgJsonPath = path.join(candidateDir, "package.json");
        if (fs.existsSync(pkgJsonPath)) {
          const packageJson = readJsonSafe(pkgJsonPath);
          const rawVer = packageJson?.version;
          const version = typeof rawVer === "string" && rawVer.trim() ? rawVer.trim() : null;
          return {
            name: pkgName,
            packageDir: candidateDir,
            packageJsonPath: pkgJsonPath,
            packageJson,
            version,
            searchRoot: root
          };
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function resolveCodingAgentEntryPath(pkg) {
  if (!pkg?.packageDir) return null;
  const distCli = path.join(pkg.packageDir, "dist", "cli.js");
  if (fs.existsSync(distCli)) return distCli;

  const binField = pkg.packageJson?.bin;
  const binRel =
    typeof binField === "string"
      ? binField
      : binField && typeof binField === "object"
        ? typeof binField.pi === "string"
          ? binField.pi
          : Object.values(binField).find((v) => typeof v === "string")
        : null;
  if (binRel && isSafeEntry(binRel)) {
    const binAbs = path.resolve(pkg.packageDir, binRel);
    const rel = path.relative(pkg.packageDir, binAbs);
    if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(binAbs)) {
      return binAbs;
    }
  }
  return null;
}

/**
 * 统一解析 `@earendil-works/pi-coding-agent` CLI 入口文件路径。
 * @param {{ runtimeRoot?: string; projectRoot?: string; packageRoot?: string; invocationRoot?: string; codingAgentPackage?: ReturnType<typeof resolvePiPackage> }} [options]
 * @returns {string | null}
 */
export function resolvePiEntry(options = {}) {
  const pkg =
    options.codingAgentPackage ??
    resolvePiPackage(PI_CORE_PACKAGE, [
      options.runtimeRoot,
      options.projectRoot,
      options.packageRoot,
      options.invocationRoot
    ]);
  return resolveCodingAgentEntryPath(pkg);
}

function readDeclaredPiSpecs(searchRoots = []) {
  for (const root of dedupeSearchRoots(searchRoots)) {
    const pkgJson = readJsonSafe(path.join(root, "package.json"));
    if (!pkgJson || typeof pkgJson !== "object") continue;
    const codingAgentSpec =
      pkgJson.dependencies?.[PI_CORE_PACKAGE] ??
      pkgJson.devDependencies?.[PI_CORE_PACKAGE] ??
      pkgJson.peerDependencies?.[PI_CORE_PACKAGE] ??
      null;
    if (typeof codingAgentSpec !== "string" || !codingAgentSpec.trim()) continue;
    const aiSpec = pkgJson.dependencies?.["@earendil-works/pi-ai"] ?? pkgJson.devDependencies?.["@earendil-works/pi-ai"] ?? null;
    const tuiSpec = pkgJson.dependencies?.["@earendil-works/pi-tui"] ?? pkgJson.devDependencies?.["@earendil-works/pi-tui"] ?? null;
    return {
      sourceRoot: root,
      codingAgentSpec: codingAgentSpec.trim(),
      aiSpec: typeof aiSpec === "string" && aiSpec.trim() ? aiSpec.trim() : null,
      tuiSpec: typeof tuiSpec === "string" && tuiSpec.trim() ? tuiSpec.trim() : null
    };
  }
  return { sourceRoot: null, codingAgentSpec: null, aiSpec: null, tuiSpec: null };
}

/**
 * 统一诊断 Pi 三件套（`pi-coding-agent`、`pi-ai`、`pi-tui`）的安装布局、入口与版本一致性。
 * @param {Record<string, any>} [options]
 */
export function inspectPiInstallation(options = {}) {
  const primaryRoots = dedupeSearchRoots([options.runtimeRoot, options.projectRoot]);
  const allowPackageFallback = options.allowPackageFallback !== false;
  const allSearchRoots = allowPackageFallback
    ? dedupeSearchRoots([...primaryRoots, options.packageRoot, options.invocationRoot])
    : primaryRoots.length > 0
      ? primaryRoots
      : dedupeSearchRoots([options.packageRoot]);

  const declared = readDeclaredPiSpecs(allSearchRoots);
  const expectedVersion =
    (typeof options.expectedVersion === "string" && options.expectedVersion.trim()
      ? options.expectedVersion.trim()
      : null) ??
    (declared.codingAgentSpec && parseVersion(declared.codingAgentSpec) ? declared.codingAgentSpec : null);

  const codingAgent = resolvePiPackage(PI_CORE_PACKAGE, allSearchRoots);
  const companionSearchRoots = codingAgent?.packageDir
    ? dedupeSearchRoots([codingAgent.searchRoot, codingAgent.packageDir])
    : allSearchRoots;
  const piAi = resolvePiPackage("@earendil-works/pi-ai", companionSearchRoots);
  const piTui = resolvePiPackage("@earendil-works/pi-tui", companionSearchRoots);

  const hasEntryOverride = typeof options.piEntry === "string" && options.piEntry.trim().length > 0;
  const entryPath = hasEntryOverride
    ? path.resolve(options.piEntry.trim())
    : resolvePiEntry({ codingAgentPackage: codingAgent });
  const entryExists = Boolean(entryPath) && fs.existsSync(entryPath);

  const hasVersionOverride = options.piVersion !== undefined && options.piVersion !== null;
  const piVersion = hasVersionOverride
    ? String(options.piVersion).trim() || null
    : codingAgent?.version ?? null;

  const errors = [];
  const warnings = [];
  const aiExpected = codingAgent?.packageJson?.dependencies?.["@earendil-works/pi-ai"] ?? declared.aiSpec ?? null;
  const tuiExpected = codingAgent?.packageJson?.dependencies?.["@earendil-works/pi-tui"] ?? declared.tuiSpec ?? null;

  if (!codingAgent && !hasVersionOverride) {
    errors.push(
      `missing ${PI_CORE_PACKAGE}${expectedVersion ? ` (expected ${expectedVersion})` : ""}; run npm install`
    );
  } else {
    if (!piVersion || !parseVersion(piVersion)) {
      errors.push(`invalid ${PI_CORE_PACKAGE} version: ${String(piVersion ?? "missing")}`);
    }
    if (!entryExists) {
      errors.push(`missing ${PI_CORE_PACKAGE} CLI entry (expected dist/cli.js); run npm install`);
    }
  }

  if (codingAgent && !hasVersionOverride) {
    if (aiExpected && !piAi) {
      errors.push(`missing @earendil-works/pi-ai (expected ${aiExpected}); run npm install`);
    }
    if (tuiExpected && !piTui) {
      errors.push(`missing @earendil-works/pi-tui (expected ${tuiExpected}); run npm install`);
    }
  }

  if (piVersion && parseVersion(piVersion)) {
    if (codingAgent && !hasVersionOverride) {
      for (const [pkgName, pkgObj, depSpec] of [
        ["@earendil-works/pi-ai", piAi, aiExpected],
        ["@earendil-works/pi-tui", piTui, tuiExpected]
      ]) {
        if (!pkgObj) continue;
        if (!pkgObj.version || !parseVersion(pkgObj.version)) {
          errors.push(`invalid ${pkgName} version: ${String(pkgObj.version ?? "missing")}`);
          continue;
        }
        const targetVer = depSpec && parseVersion(depSpec) ? depSpec : piVersion;
        if (pkgObj.version !== piVersion || pkgObj.version !== targetVer) {
          errors.push(
            `version mismatch: ${pkgName}@${pkgObj.version} does not match ${PI_CORE_PACKAGE}@${piVersion}${
              expectedVersion ? ` (expected ${expectedVersion})` : ""
            }`
          );
        }
      }
    }

    const manifestPiRange =
      typeof options.manifestPiRange === "string" && options.manifestPiRange.trim()
        ? options.manifestPiRange.trim()
        : null;
    if (manifestPiRange && !satisfiesVersion(piVersion, manifestPiRange)) {
      errors.push(
        `version mismatch: ${PI_CORE_PACKAGE}@${piVersion} does not satisfy ${manifestPiRange}${
          expectedVersion ? ` (expected ${expectedVersion})` : ""
        }`
      );
    } else if (expectedVersion && parseVersion(expectedVersion) && piVersion !== expectedVersion) {
      warnings.push(`installed ${piVersion}; expected ${expectedVersion} per package.json`);
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    warning: ok && warnings.length > 0,
    piVersion,
    expectedVersion,
    entryPath: entryExists ? entryPath : null,
    requestedEntryPath: entryPath,
    searchRoots: allSearchRoots,
    packages: {
      [PI_CORE_PACKAGE]: codingAgent
        ? { name: PI_CORE_PACKAGE, version: codingAgent.version, packageDir: codingAgent.packageDir, expectedVersion }
        : null,
      "@earendil-works/pi-ai": piAi
        ? {
            name: "@earendil-works/pi-ai",
            version: piAi.version,
            packageDir: piAi.packageDir,
            expectedVersion: aiExpected ?? expectedVersion
          }
        : null,
      "@earendil-works/pi-tui": piTui
        ? {
            name: "@earendil-works/pi-tui",
            version: piTui.version,
            packageDir: piTui.packageDir,
            expectedVersion: tuiExpected ?? expectedVersion
          }
        : null
    },
    errors,
    warnings
  };
}

export function readInstalledPiVersion(projectRoot, options = {}) {
  const pkg = resolvePiPackage(PI_CORE_PACKAGE, [
    projectRoot,
    options.runtimeRoot,
    options.packageRoot,
    options.invocationRoot
  ]);
  return pkg?.version ?? undefined;
}

export function checkExtensionContracts(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const manifestPath = options.manifestPath ?? path.join(projectRoot, CONTRACT_FILE);
  const piVersion =
    options.piVersion ??
    readInstalledPiVersion(projectRoot, {
      runtimeRoot: options.runtimeRoot,
      packageRoot: options.packageRoot,
      invocationRoot: options.invocationRoot
    });
  let manifest;
  try {
    manifest = loadExtensionContractManifest(projectRoot, manifestPath);
  } catch (error) {
    return {
      ok: false,
      errors: [issue("error", error.message)],
      warnings: [],
      graph: {},
      contracts: [],
      manifest: undefined,
      piVersion
    };
  }
  const report = validateExtensionManifest(manifest, { projectRoot, piVersion });
  if (!piVersion) {
    report.ok = false;
    report.errors.push(issue("error", "installed Runtime version could not be read; run npm install"));
  }
  return report;
}

export function extensionPaths(projectRoot, manifest, selection = {}) {
  const sel = selection ?? {};
  const enabled = new Set(sel.enabled ?? []);
  const disabled = new Set(sel.disabled ?? []);
  const required = new Set(
    Array.isArray(sel.required)
      ? sel.required.map((id) => String(id ?? "").trim()).filter(Boolean)
      : []
  );
  const resolvedRoot = path.resolve(projectRoot);
  const extensionsDir = path.join(resolvedRoot, ".pi", "extensions");
  const filterMissingDegrade =
    sel.skipMissingDegrade === true ||
    (sel.skipMissingDegrade !== false && fs.existsSync(extensionsDir));

  const out = [];
  for (const contract of manifest.extensions ?? []) {
    const isFatal = contract.failureMode === "fatal";
    const isRequired = required.has(contract.id);
    if (!isFatal && !isRequired) {
      if (disabled.has(contract.id)) continue;
      if (enabled.size > 0 && !enabled.has(contract.id)) continue;
    }
    const resolvedPath = path.join(resolvedRoot, ".pi", "extensions", contract.entry);
    if (filterMissingDegrade && contract.failureMode === "degrade" && !isRequired && !fs.existsSync(resolvedPath)) {
      continue;
    }
    out.push(resolvedPath);
  }
  return out;
}

/**
 * 解析启动期扩展参数与 `failureMode: "degrade"` 降级保护计划：
 * 1. 磁盘缺失的可选降级扩展直接过滤并收集告警，避免向 Pi 传入不存在的 `--extension` 路径；
 * 2. 仍存在的 `degrade`（非 `fatal`、非 `required`）扩展向子进程注入轻量预加载保护，
 *    当其导入或工厂抛错时由 Pi 降级为 warning 而不阻断 CLI 启动；`fatal` 扩展保持 fail-closed。
 */
export function resolveDegradeExtensionLaunchPlan({
  runtimeRoot,
  manifest,
  selection,
  required = [],
  piEntry = "",
  preloadUrl = ""
} = {}) {
  if (selection === null || !manifest) {
    return { extensionArgs: [], skippedMissing: [], degradeEntries: [], preloadArgs: [], envPatch: {} };
  }
  const sel = selection ?? {};
  const enabled = new Set(sel.enabled ?? []);
  const disabled = new Set(sel.disabled ?? []);
  const requiredSet = new Set(
    Array.isArray(required)
      ? required.map((id) => String(id ?? "").trim()).filter(Boolean)
      : []
  );
  const resolvedRoot = path.resolve(runtimeRoot);
  const extensionsDir = path.join(resolvedRoot, ".pi", "extensions");
  const checkDisk = fs.existsSync(extensionsDir);

  const selectedPaths = [];
  const skippedMissing = [];
  const degradeEntries = [];

  for (const contract of manifest.extensions ?? []) {
    const isFatal = contract.failureMode === "fatal";
    const isRequired = requiredSet.has(contract.id);
    if (!isFatal && !isRequired) {
      if (disabled.has(contract.id)) continue;
      if (enabled.size > 0 && !enabled.has(contract.id)) continue;
    }
    const extPath = path.join(resolvedRoot, ".pi", "extensions", contract.entry);
    if (checkDisk && contract.failureMode === "degrade" && !isRequired && !fs.existsSync(extPath)) {
      skippedMissing.push({ id: contract.id, entry: contract.entry, path: extPath });
      continue;
    }
    selectedPaths.push(extPath);
    if (contract.failureMode === "degrade" && !isRequired) {
      degradeEntries.push({ id: contract.id, path: extPath });
    }
  }

  const piIndexPath = piEntry ? path.resolve(path.dirname(piEntry), "index.js") : "";
  const canPreload = Boolean(degradeEntries.length > 0 && preloadUrl && piIndexPath && fs.existsSync(piIndexPath));
  return {
    extensionArgs: selectedPaths.flatMap((extPath) => ["--extension", extPath]),
    skippedMissing,
    degradeEntries,
    preloadArgs: canPreload ? ["--import", preloadUrl] : [],
    envPatch: canPreload
      ? {
          EQUAXIS_DEGRADE_EXTENSION_PATHS: JSON.stringify(degradeEntries),
          EQUAXIS_PI_PACKAGE_INDEX: piIndexPath
        }
      : {}
  };
}

function samePath(left, right) {
  return path.resolve(left) === path.resolve(right);
}

const RUNTIME_CAPABILITY_RE = /^(?:tool|command|flag|event|provider):/;
const INDEX_ENTRY_FILE_RE = /^index\.(?:ts|js|mjs)$/i;

function normalizePosixPath(value) {
  return String(value ?? "").replaceAll("\\", "/");
}

function extensionRelativeEntry(extPath) {
  const norm = normalizePosixPath(extPath);
  const marker = "/.pi/extensions/";
  const idx = norm.lastIndexOf(marker);
  if (idx >= 0) {
    return norm.slice(idx + marker.length);
  }
  const base = path.posix.basename(norm);
  if (INDEX_ENTRY_FILE_RE.test(base)) {
    const parent = path.posix.basename(path.posix.dirname(norm));
    return parent && parent !== "." ? `${parent}/${base}` : base;
  }
  return base;
}

function extensionSnapshotKey(extPath) {
  const norm = normalizePosixPath(extPath);
  const base = path.posix.basename(norm);
  if (!INDEX_ENTRY_FILE_RE.test(base)) {
    return base;
  }
  return extensionRelativeEntry(norm).replace(/\/index\.(?:ts|js|mjs)$/i, "");
}

function extensionLookupKeys(extPath) {
  const norm = normalizePosixPath(extPath);
  const rel = extensionRelativeEntry(norm);
  const base = path.posix.basename(norm);
  const keys = [rel];
  if (INDEX_ENTRY_FILE_RE.test(rel) || rel.endsWith(`/${base}`)) {
    if (/\/index\.(?:ts|js|mjs)$/i.test(rel)) {
      keys.push(rel.replace(/\/index\.(?:ts|js|mjs)$/i, ""));
    }
  }
  if (!INDEX_ENTRY_FILE_RE.test(base)) {
    keys.push(base);
  }
  return [...new Set(keys.filter(Boolean))];
}

function contractLookupKeys(entry) {
  const norm = normalizePosixPath(entry).replace(/^\.\/+/, "").replace(/\/+$/, "");
  const keys = [norm, `${norm}/index.ts`, `${norm}/index.js`, `${norm}/index.mjs`];
  if (!norm.includes("/")) {
    keys.push(path.posix.basename(norm));
  }
  return [...new Set(keys.filter(Boolean))];
}

export function collectExtensionCapabilities(extension, providerRegistrations = []) {
  const capabilities = new Set();
  for (const name of extension.tools?.keys() ?? []) capabilities.add(`tool:${name}`);
  for (const name of extension.commands?.keys() ?? []) capabilities.add(`command:${name}`);
  for (const name of extension.flags?.keys() ?? []) capabilities.add(`flag:${name}`);
  for (const name of extension.handlers?.keys() ?? []) capabilities.add(`event:${name}`);
  for (const registration of providerRegistrations) {
    if (registration?.extensionPath && registration?.name && samePath(registration.extensionPath, extension.path)) {
      capabilities.add(`provider:${registration.name}`);
    }
  }
  return [...capabilities].sort();
}

export function extensionCapabilitySnapshot(loaded, providerRegistrations = [
  ...(loaded?.runtime?.pendingProviderRegistrations ?? []),
  ...(loaded?.runtime?.pendingNativeProviderRegistrations ?? []).map((item) => ({
    name: item.provider?.id,
    extensionPath: item.extensionPath
  }))
]) {
  return Object.fromEntries((loaded?.extensions ?? []).map((extension) => [
    extensionSnapshotKey(extension.path),
    collectExtensionCapabilities(extension, providerRegistrations)
  ]));
}

export function diffExtensionCapabilities(before = {}, after = {}) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const added = [];
  const removed = [];
  for (const name of names) {
    const previous = new Set(before[name] ?? []);
    const current = new Set(after[name] ?? []);
    for (const capability of current) if (!previous.has(capability)) added.push(`${name}:${capability}`);
    for (const capability of previous) if (!current.has(capability)) removed.push(`${name}:${capability}`);
  }
  return { added: added.sort(), removed: removed.sort(), compatible: removed.length === 0 };
}

export function inspectLoadedExtensions(loaded, manifestReport) {
  const errors = [...(manifestReport.errors ?? [])];
  const warnings = [...(manifestReport.warnings ?? [])];
  // Notes are informational only: extensions loaded from the Pi ecosystem
  // (auto-discovered or installed via settings.json packages / pi install)
  // have no Equaxis contract and are deliberately NOT treated as warnings.
  const notes = [];
  const contracts = manifestReport.contracts ?? [];
  const registrations = [
    ...(loaded?.runtime?.pendingProviderRegistrations ?? []),
    ...(loaded?.runtime?.pendingNativeProviderRegistrations ?? []).map((item) => ({
      name: item.provider?.id,
      extensionPath: item.extensionPath
    }))
  ];
  const loadedByKey = new Map();
  for (const extension of loaded?.extensions ?? []) {
    for (const key of extensionLookupKeys(extension.path)) {
      if (!loadedByKey.has(key)) {
        loadedByKey.set(key, extension);
      }
    }
  }
  const errorByKey = new Map();
  for (const loadError of loaded?.errors ?? []) {
    for (const key of extensionLookupKeys(loadError.path)) {
      if (!errorByKey.has(key)) {
        errorByKey.set(key, loadError);
      }
    }
  }
  const matchedExtensions = new Set();
  const matchedErrors = new Set();
  const capabilities = new Set();

  for (const contract of contracts) {
    const keys = contractLookupKeys(contract.entry);
    const extension = keys.map((key) => loadedByKey.get(key)).find(Boolean);
    if (!extension) {
      const loadError = keys.map((key) => errorByKey.get(key)).find(Boolean);
      if (loadError) matchedErrors.add(loadError);
      const message = loadError?.error ?? `extension was not loaded: ${contract.entry}`;
      const target = `${contract.id}: ${message}`;
      (contract.failureMode === "degrade" ? warnings : errors).push(issue(
        contract.failureMode === "degrade" ? "warning" : "error",
        target,
        { id: contract.id }
      ));
      continue;
    }
    matchedExtensions.add(extension);

    const actual = collectExtensionCapabilities(extension, registrations);
    for (const capability of actual) capabilities.add(capability);
    for (const expected of contract.provides ?? []) {
      // 逻辑能力声明（如 core:policy / wiki:index / goal-state:store 等）不直接注册为 Pi tool/command/flag/event/provider
      if (!RUNTIME_CAPABILITY_RE.test(expected)) {
        capabilities.add(expected);
        continue;
      }
      if (!actual.includes(expected)) {
        const target = `${contract.id} does not provide declared capability: ${expected}`;
        (contract.failureMode === "degrade" ? warnings : errors).push(issue(
          contract.failureMode === "degrade" ? "warning" : "error",
          target,
          { id: contract.id }
        ));
      }
    }
  }

  // Third-party Pi extensions (no Equaxis contract) are first-class citizens:
  // they load through Pi's own discovery/install mechanism and are never
  // treated as contract failures. Contracts only govern Equaxis' own bundled
  // extensions.
  for (const extension of loaded?.extensions ?? []) {
    if (!matchedExtensions.has(extension)) {
      notes.push(issue("note", `loaded extension has no Equaxis contract (Pi ecosystem, not governed): ${extensionSnapshotKey(extension.path)}`));
    }
  }
  for (const loadError of loaded?.errors ?? []) {
    if (!matchedErrors.has(loadError)) {
      notes.push(issue("note", `uncontracted extension failed to load: ${loadError.path}`));
    }
  }

  for (const contract of contracts) {
    for (const required of contract.requires ?? []) {
      if (!capabilities.has(required)) {
        const target = `${contract.id} dependency is not registered at runtime: ${required}`;
        (contract.failureMode === "degrade" ? warnings : errors).push(issue(
          contract.failureMode === "degrade" ? "warning" : "error",
          target,
          { id: contract.id }
        ));
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    notes,
    capabilities: [...capabilities].sort(),
    snapshot: extensionCapabilitySnapshot(loaded, registrations),
    loadedExtensions: (loaded?.extensions ?? []).map((extension) => extensionSnapshotKey(extension.path))
  };
}

export function formatExtensionContractReport(report, options = {}) {
  const lines = [`Runtime: ${report.piVersion ?? "not installed"}`];
  for (const item of report.errors ?? []) lines.push(`FAIL  ${item.message}`);
  for (const item of report.warnings ?? []) lines.push(`WARN  ${item.message}`);
  if (options.showNotes) {
    for (const item of report.notes ?? []) lines.push(`NOTE  ${item.message}`);
  }
  if (report.ok && !(report.warnings ?? []).length) lines.push("PASS  Extension contracts are compatible");
  return lines.join("\n");
}
