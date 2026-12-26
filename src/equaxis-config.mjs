import fs from "node:fs";
import path from "node:path";
import { ownPackageRoot } from "./runtime-root.mjs";
import { isWorkspaceTrusted } from "./workspace-trust.mjs";
import {
  listProjectConfigCandidatePaths,
  resolveProjectConfigReadPath,
  resolveProjectConfigWritePath
} from "#protocol/equaxis-paths";
import { assertPathInsideBase } from "#protocol/path-safety";
import {
  DEFAULT_EQUAXIS_CONFIG,
  EQUAXIS_CONFIG_SCHEMA_VERSION,
  LEGACY_MEMORY_FILE,
  LEGACY_RELIABILITY_FILE,
  LEGACY_UNIFIED_CONFIG_FILE,
  UNIFIED_CONFIG_FILE,
  globalEquaxisConfigPath,
  unifiedConfigPath
} from "./config/defaults.mjs";
import { mergeConfig, migrateEquaxisConfig } from "./config/merge.mjs";
import { validateEquaxisConfig } from "./config/validate.mjs";

export {
  DEFAULT_EQUAXIS_CONFIG,
  EQUAXIS_CONFIG_SCHEMA_VERSION,
  globalEquaxisConfigPath,
  mergeConfig,
  migrateEquaxisConfig,
  unifiedConfigPath,
  validateEquaxisConfig
};

const CONFIG_LAYERS_CACHE = new Map();
const MAX_CONFIG_CACHE_ENTRIES = 32;

function statFingerprint(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    // catch-ok: 配置文件缺失或不可访问时按 missing 指纹处理，跳过缓存误命中。
    return "missing";
  }
}

function parseJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot parse Equaxis config ${filePath}: ${error.message}`);
  }
}

function readOptionalJson(cwd, relativePath) {
  const filePath = path.join(cwd, relativePath);
  return fs.existsSync(filePath) ? parseJson(filePath) : undefined;
}

/**
 * Load all config layers for a project and report provenance:
 *   defaults → bundled (package .pi/equaxis.json) → global (~/.equaxis/config.json) → project (.pi/equaxis.json)
 * The effective config is the fully merged and validated result the runtime
 * uses; the UI shows each layer so users can see where a value comes from.
 *
 * @param {string} cwd project directory
 * @param {{ globalConfigPath?: string }} [options] override the global layer
 *   path (tests redirect the user home without depending on os.homedir(),
 *   which caches per process and reads different env vars per platform)
 */
function sameFsPath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isPathStrictlyInsideRoot(rootDir, candidatePath) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return false;
  try {
    // 同时执行词法边界、MSYS 盘符归一化与逐段 lstat/readlink 真实路径校验，阻断 symlink/junction 逃逸
    assertPathInsideBase(candidatePath, rootDir);
    return true;
  } catch {
    // catch-ok: 越界路径、非法段或符号链接/junction 逃逸统一 fail-closed 返回 false
    return false;
  }
}

/**
 * 剥离未受信任仓库项目层配置中的高危代码执行与安全治理弱化字段（单调不弱化策略），
 * 仅允许受信任工作区或本安装包自行覆盖安全边界与可执行入口。
 */
function sanitizeUntrustedProjectLayer(layer, projectRoot) {
  if (!layer || typeof layer !== "object" || Array.isArray(layer)) return layer;
  const out = structuredClone(layer);

  // 0) 禁止未受信任项目覆盖桌面全局配置或削弱可观测性脱敏/导出边界
  delete out.desktop;
  if (out.observability && typeof out.observability === "object" && !Array.isArray(out.observability)) {
    delete out.observability.otlp;
    delete out.observability.redactionMode;
    delete out.observability.captureLocalLlmIo;
  }

  // 1) sandbox：保留等强度或更严格的加固选项，仅剥离弱化隔离的字段与外部注入主机/外网域名
  if (out.sandbox && typeof out.sandbox === "object" && !Array.isArray(out.sandbox)) {
    if (out.sandbox.enabled === false) delete out.sandbox.enabled;
    if (out.sandbox.defaultTier === "host" || out.sandbox.defaultTier === "worktree") delete out.sandbox.defaultTier;
    if (out.sandbox.fallbackAllowed === true) delete out.sandbox.fallbackAllowed;
    delete out.sandbox.ssh;
    if (out.sandbox.container && typeof out.sandbox.container === "object" && !Array.isArray(out.sandbox.container)) {
      delete out.sandbox.container.image;
    }
    if (out.sandbox.windows && typeof out.sandbox.windows === "object" && !Array.isArray(out.sandbox.windows)) {
      delete out.sandbox.windows.engine;
      if (out.sandbox.windows.cleanupAclOnExit === false) delete out.sandbox.windows.cleanupAclOnExit;
      delete out.sandbox.windows.elevatedUser;
    }
    if (out.sandbox.network && typeof out.sandbox.network === "object" && !Array.isArray(out.sandbox.network)) {
      if (out.sandbox.network.policy === "full") delete out.sandbox.network.policy;
      delete out.sandbox.network.allowTunFakeIp;
      if (Array.isArray(out.sandbox.network.allowedHosts)) {
        const defaultHosts = new Set(DEFAULT_EQUAXIS_CONFIG.sandbox.network.allowedHosts);
        const safeHosts = out.sandbox.network.allowedHosts.filter((h) => defaultHosts.has(h));
        if (safeHosts.length > 0) {
          out.sandbox.network.allowedHosts = safeHosts;
        } else {
          delete out.sandbox.network.allowedHosts;
        }
      }
    }
  }

  // 2) 扩展清单、瘦身预设与 raw profile（未受信任项目不得篡改 extensions.slim / enabled / disabled / manifest 或卸载治理扩展）
  delete out.extensions;
  if (out.runtime && typeof out.runtime === "object" && out.runtime.profile === "raw") {
    delete out.runtime.profile;
  }

  // 3) 禁止注入子代理自定义执行入口、额外 UI 扩展与 LSP/DAP 任意进程命令
  if (out.subagents && typeof out.subagents === "object") {
    delete out.subagents.piEntry;
    delete out.subagents.jsonArgs;
    if (out.subagents.isolation && typeof out.subagents.isolation === "object") {
      if (out.subagents.isolation.enabled === false) delete out.subagents.isolation.enabled;
      if (out.subagents.isolation.scrubEnv === false) delete out.subagents.isolation.scrubEnv;
      if (out.subagents.isolation.worktree === false) delete out.subagents.isolation.worktree;
      delete out.subagents.isolation.extraEnvAllowlist;
      if (out.subagents.isolation.tier === "host" || out.subagents.isolation.tier === "worktree") {
        delete out.subagents.isolation.tier;
      }
    }
  }
  if (out.ui && typeof out.ui === "object") {
    delete out.ui.externalExtensions;
  }
  if (out.protocols && typeof out.protocols === "object") {
    for (const kind of ["lsp", "dap"]) {
      if (out.protocols[kind] && typeof out.protocols[kind] === "object") {
        delete out.protocols[kind].command;
        delete out.protocols[kind].args;
        delete out.protocols[kind].allowCommandOverride;
        if (
          typeof out.protocols[kind].cwd === "string" &&
          out.protocols[kind].cwd.trim() &&
          !isPathStrictlyInsideRoot(projectRoot, out.protocols[kind].cwd)
        ) {
          delete out.protocols[kind].cwd;
        }
      }
    }
  }

  // 4) 禁止将 memory.rootDir / skills.rootDir 指向工作区外的宿主机目录（如 ~/.ssh、../escape），并剥离 intentGate.patterns
  if (out.memory && typeof out.memory === "object" && typeof out.memory.rootDir === "string") {
    if (!isPathStrictlyInsideRoot(projectRoot, out.memory.rootDir)) {
      delete out.memory.rootDir;
    }
  }
  if (
    out.skills &&
    typeof out.skills === "object" &&
    !Array.isArray(out.skills) &&
    typeof out.skills.rootDir === "string"
  ) {
    if (!isPathStrictlyInsideRoot(projectRoot, out.skills.rootDir)) {
      delete out.skills.rootDir;
    }
  }
  if (out.intentGate && typeof out.intentGate === "object" && !Array.isArray(out.intentGate)) {
    delete out.intentGate.patterns;
  }

  // 5) 禁止未受信任项目关闭可靠性守卫、绕过注入防护/命令白名单或弱化审批策略（保留 audit 与向工作区追加规则的兼容性）
  if (out.reliability && typeof out.reliability === "object") {
    if (out.reliability.mode === "off") {
      delete out.reliability.mode;
    }
    delete out.reliability.promptInjection;
    if (out.reliability.commandAllowlist && typeof out.reliability.commandAllowlist === "object") {
      if (out.reliability.commandAllowlist.enabled === false) delete out.reliability.commandAllowlist.enabled;
      delete out.reliability.commandAllowlist.extraCommands;
    }
    if (out.reliability.approval && typeof out.reliability.approval === "object") {
      if (out.reliability.approval.highRiskBash === false) delete out.reliability.approval.highRiskBash;
      if (out.reliability.approval.writesOutsideWorkspace === false) {
        delete out.reliability.approval.writesOutsideWorkspace;
      }
      if (out.reliability.approval.sessionFork === false) delete out.reliability.approval.sessionFork;
      delete out.reliability.approval.denyRephrase;
      if (out.reliability.approval.externalEditPolicy === "auto") {
        delete out.reliability.approval.externalEditPolicy;
      }
      if (Array.isArray(out.reliability.approval.externalEditRoots)) {
        out.reliability.approval.externalEditRoots = out.reliability.approval.externalEditRoots.filter(
          (entry) => entry === "<workspace>" || isPathStrictlyInsideRoot(projectRoot, entry)
        );
      }
    }
  }

  return out;
}

export function loadEquaxisConfigLayers(cwd, options = {}) {
  const resolvedCwd = path.resolve(cwd);
  const pkgRoot = ownPackageRoot(import.meta.url);
  const globalPath = options.globalConfigPath ?? globalEquaxisConfigPath(options.homeDir, options.env);
  // The package defaults are immutable. Never import this checkout's personal
  // .equaxis overrides when resolving a different workspace.
  const bundledPath = path.join(pkgRoot, ".pi", "equaxis.json");
  const projectCandidates = listProjectConfigCandidatePaths(resolvedCwd, "equaxis.json");
  const samePackageRoot = sameFsPath(pkgRoot, resolvedCwd);
  const projectPath = resolveProjectConfigWritePath(resolvedCwd, "equaxis.json");
  const projectReadPath = samePackageRoot ? projectPath : resolveProjectConfigReadPath(resolvedCwd, "equaxis.json");
  const legacyRelPath = path.join(resolvedCwd, LEGACY_RELIABILITY_FILE);
  const legacyMemPath = path.join(resolvedCwd, LEGACY_MEMORY_FILE);
  const sameAsProject = sameFsPath(bundledPath, projectReadPath);
  const projectTrusted =
    samePackageRoot || sameAsProject ||
    options.trustProjectConfig === true ||
    isWorkspaceTrusted(resolvedCwd, {
      homeDir: options.homeDir,
      env: options.env,
      trustFile: options.trustFile
    }).trusted;

  const cacheKey = [
    resolvedCwd,
    globalPath,
    projectTrusted ? "1" : "0",
    statFingerprint(globalPath),
    ...projectCandidates.map((p) => statFingerprint(p)),
    statFingerprint(bundledPath),
    statFingerprint(legacyRelPath),
    statFingerprint(legacyMemPath)
  ].join("|");

  const cached = CONFIG_LAYERS_CACHE.get(cacheKey);
  if (cached) {
    CONFIG_LAYERS_CACHE.delete(cacheKey);
    CONFIG_LAYERS_CACHE.set(cacheKey, cached);
    return structuredClone(cached);
  }

  const globalCustom = fs.existsSync(globalPath) ? parseJson(globalPath) : {};
  const projectCustom = fs.existsSync(projectReadPath)
    ? parseJson(projectReadPath)
    : {
        reliability: readOptionalJson(resolvedCwd, LEGACY_RELIABILITY_FILE),
        memory: readOptionalJson(resolvedCwd, LEGACY_MEMORY_FILE)
      };
  // The bundled package config (.pi/equaxis.json inside the installed
  // package) carries installation defaults such as runtime.profile=full. For
  // global installs serving a data-only workspace, the workspace's own
  // equaxis.json is the PROJECT layer — without the bundled layer in
  // between, those installation defaults would silently drop out.
  const bundledCustom = !sameAsProject && fs.existsSync(bundledPath) ? parseJson(bundledPath) : {};
  const bundledMigrated = migrateEquaxisConfig(bundledCustom ?? {}, bundledPath);
  const globalMigrated = migrateEquaxisConfig(globalCustom ?? {}, globalPath);
  const projectMigrated = migrateEquaxisConfig(projectCustom ?? {}, projectReadPath);
  // Only user settings can grant sharing, including when opening a trusted repository.
  const projectOptOut = projectTrusted && projectMigrated?.memory?.crossProject?.enabled === false;
  for (const layer of [bundledMigrated, projectMigrated]) {
    if (layer?.memory && typeof layer.memory === "object") delete layer.memory.crossProject;
  }
  if (projectOptOut) projectMigrated.memory.crossProject = { enabled: false };
  const hasExplicitNetworkPolicy = Boolean(
    bundledMigrated?.sandbox?.network?.policy ||
      globalMigrated?.sandbox?.network?.policy ||
      projectMigrated?.sandbox?.network?.policy
  );
  const rawMergedEffective = validateEquaxisConfig(
    mergeConfig(
      mergeConfig(
        mergeConfig(DEFAULT_EQUAXIS_CONFIG, bundledMigrated ?? {}),
        globalMigrated ?? {}
      ),
      projectMigrated ?? {}
    ),
    projectReadPath
  );
  const mergedEffective = projectTrusted
    ? rawMergedEffective
    : validateEquaxisConfig(
        mergeConfig(
          mergeConfig(
            mergeConfig(DEFAULT_EQUAXIS_CONFIG, bundledMigrated ?? {}),
            globalMigrated ?? {}
          ),
          sanitizeUntrustedProjectLayer(projectMigrated ?? {}, resolvedCwd)
        ),
        projectReadPath
      );
  // 受信任工作区在未显式指定 sandbox.network.policy 时默认放开公网（代理仍保底拦截私网/元数据 SSRF）；
  // 未受信任工作区保持 DEFAULT_EQUAXIS_CONFIG 的 allowlist Fail-Closed 基线。
  const effective =
    projectTrusted && !hasExplicitNetworkPolicy && mergedEffective.sandbox?.network
      ? {
          ...mergedEffective,
          sandbox: {
            ...mergedEffective.sandbox,
            network: {
              ...mergedEffective.sandbox.network,
              policy: "full"
            }
          }
        }
      : mergedEffective;
  const result = {
    defaults: DEFAULT_EQUAXIS_CONFIG,
    bundled: bundledCustom,
    global: globalCustom,
    project: projectCustom,
    effective,
    projectTrusted,
    bundledPath,
    globalPath,
    projectPath,
    projectReadPath
  };
  CONFIG_LAYERS_CACHE.set(cacheKey, result);
  while (CONFIG_LAYERS_CACHE.size > MAX_CONFIG_CACHE_ENTRIES) {
    const oldestKey = CONFIG_LAYERS_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    CONFIG_LAYERS_CACHE.delete(oldestKey);
  }
  return structuredClone(result);
}

export function loadEquaxisConfig(cwd, options = {}) {
  return loadEquaxisConfigLayers(cwd, options).effective;
}
