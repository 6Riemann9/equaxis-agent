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
  const globalPath = options.globalConfigPath ?? globalEquaxisConfigPath();
  const globalCustom = fs.existsSync(globalPath) ? parseJson(globalPath) : {};
  const projectPath = path.join(cwd, UNIFIED_CONFIG_FILE);
  const projectCustom = fs.existsSync(projectPath)
    ? parseJson(projectPath)
    : {
        reliability: readOptionalJson(cwd, LEGACY_RELIABILITY_FILE),
        memory: readOptionalJson(cwd, LEGACY_MEMORY_FILE)
      };
  // The bundled package config (.pi/equaxis.json inside the installed
  // package) carries installation defaults such as runtime.profile=full. For
  // global installs serving a data-only workspace, the workspace's own
  // .pi/equaxis.json is the PROJECT layer — without the bundled layer in
  // between, those installation defaults would silently drop out.
  const bundledPath = path.join(ownPackageRoot(import.meta.url), UNIFIED_CONFIG_FILE);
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
  return {
    defaults: DEFAULT_EQUAXIS_CONFIG,
    bundled: bundledCustom,
    global: globalCustom,
    project: projectCustom,
    effective,
    bundledPath,
    globalPath,
    projectPath
  };
}

export function loadEquaxisConfig(cwd) {
  return loadEquaxisConfigLayers(cwd).effective;
}
