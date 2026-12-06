import fs from "node:fs";
import path from "node:path";
import { ownPackageRoot } from "./runtime-root.mjs";
import {
  DEFAULT_EQUAXIS_CONFIG,
  EQUAXIS_CONFIG_SCHEMA_VERSION,
  LEGACY_MEMORY_FILE,
  LEGACY_RELIABILITY_FILE,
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
export function loadEquaxisConfigLayers(cwd, options = {}) {
  const resolvedCwd = path.resolve(cwd);
  const globalPath = options.globalConfigPath ?? globalEquaxisConfigPath();
  const projectPath = path.join(resolvedCwd, UNIFIED_CONFIG_FILE);
  const bundledPath = path.join(ownPackageRoot(import.meta.url), UNIFIED_CONFIG_FILE);
  const legacyRelPath = path.join(resolvedCwd, LEGACY_RELIABILITY_FILE);
  const legacyMemPath = path.join(resolvedCwd, LEGACY_MEMORY_FILE);

  const cacheKey = [
    resolvedCwd,
    globalPath,
    statFingerprint(globalPath),
    statFingerprint(projectPath),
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
  const projectCustom = fs.existsSync(projectPath)
    ? parseJson(projectPath)
    : {
        reliability: readOptionalJson(resolvedCwd, LEGACY_RELIABILITY_FILE),
        memory: readOptionalJson(resolvedCwd, LEGACY_MEMORY_FILE)
      };
  // The bundled package config (.pi/equaxis.json inside the installed
  // package) carries installation defaults such as runtime.profile=full. For
  // global installs serving a data-only workspace, the workspace's own
  // .pi/equaxis.json is the PROJECT layer — without the bundled layer in
  // between, those installation defaults would silently drop out.
  const sameAsProject = path.resolve(bundledPath) === path.resolve(projectPath);
  const bundledCustom = !sameAsProject && fs.existsSync(bundledPath) ? parseJson(bundledPath) : {};
  const bundledMigrated = migrateEquaxisConfig(bundledCustom ?? {}, bundledPath);
  const globalMigrated = migrateEquaxisConfig(globalCustom ?? {}, globalPath);
  const projectMigrated = migrateEquaxisConfig(projectCustom ?? {}, projectPath);
  const effective = validateEquaxisConfig(
    mergeConfig(
      mergeConfig(
        mergeConfig(DEFAULT_EQUAXIS_CONFIG, bundledMigrated ?? {}),
        globalMigrated ?? {}
      ),
      projectMigrated ?? {}
    ),
    projectPath
  );
  const result = {
    defaults: DEFAULT_EQUAXIS_CONFIG,
    bundled: bundledCustom,
    global: globalCustom,
    project: projectCustom,
    effective,
    bundledPath,
    globalPath,
    projectPath
  };
  CONFIG_LAYERS_CACHE.set(cacheKey, result);
  while (CONFIG_LAYERS_CACHE.size > MAX_CONFIG_CACHE_ENTRIES) {
    const oldestKey = CONFIG_LAYERS_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    CONFIG_LAYERS_CACHE.delete(oldestKey);
  }
  return structuredClone(result);
}

export function loadEquaxisConfig(cwd) {
  return loadEquaxisConfigLayers(cwd).effective;
}
