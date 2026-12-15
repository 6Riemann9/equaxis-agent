import fs from "node:fs";
import path from "node:path";
import type { ExtensionPluginItem, ExtensionsListData } from "../../shared/protocol.js";
import { atomicWriteJsonFile } from "../desktop-extras.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { readJsonObjectSafe } from "./shared.js";

const VALID_PROFILES = new Set(["raw", "minimal", "full"]);
const VALID_SCOPES = new Set(["auto", "global", "project"]);

export type EquaxisConfigScope = "auto" | "global" | "project";

interface EquaxisConfigModule {
  DEFAULT_EQUAXIS_CONFIG: Record<string, any>;
  EQUAXIS_CONFIG_SCHEMA_VERSION: number;
  loadEquaxisConfigLayers: (
    targetCwd: string,
    opts?: { globalConfigPath?: string }
  ) => {
    effective: Record<string, any>;
    global: Record<string, any>;
    project: Record<string, any>;
    globalPath: string;
    projectPath: string;
  };
  mergeConfig: (base: Record<string, any>, custom: Record<string, any>, cfgPath: string) => Record<string, any>;
  validateEquaxisConfig: (cfg: unknown, cfgPath: string) => Record<string, any>;
}

/** 构造可安全写回的配置层浅拷贝，保留其他无关字段。 */
function buildWritableLayerDoc(rawDoc: Record<string, any>, defaultSchemaVersion: number): Record<string, any> {
  return {
    ...rawDoc,
    schemaVersion: Number(rawDoc.schemaVersion ?? defaultSchemaVersion),
    runtime: { ...(rawDoc.runtime && typeof rawDoc.runtime === "object" ? rawDoc.runtime : {}) },
    extensions: {
      ...(rawDoc.extensions && typeof rawDoc.extensions === "object" ? rawDoc.extensions : {})
    }
  };
}

/** 校验并原子落盘指定作用域配置文件（global 或 project）。 */
function validateAndPersistLayer(
  configMod: EquaxisConfigModule,
  doc: Record<string, any>,
  targetPath: string
): void {
  const mergedForValidation = configMod.mergeConfig(
    configMod.DEFAULT_EQUAXIS_CONFIG,
    doc,
    targetPath
  );
  configMod.validateEquaxisConfig(mergedForValidation, targetPath);
  atomicWriteJsonFile(targetPath, doc);
}

/** 读取当前运行时 Profile 及扩展清单启用/激活状态。 */
export async function listExtensionsAndProfile(
  cwd: string,
  services: EquaxisServices,
  options: { repoRoot?: string; globalConfigPath?: string } = {}
): Promise<ExtensionsListData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();

  const [configMod, profilesMod] = await Promise.all([
    importRepoModule<{
      loadEquaxisConfigLayers: (
        targetCwd: string,
        opts?: { globalConfigPath?: string }
      ) => {
        effective: Record<string, any>;
        globalPath: string;
      };
    }>("src/equaxis-config.mjs", repoRoot),
    importRepoModule<{
      profileExtensionSelection: (
        profile: string,
        selection?: { enabled?: string[]; disabled?: string[] }
      ) => { enabled: string[]; disabled?: string[] } | null;
    }>("src/runtime-profiles.mjs", repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const effective = layers.effective ?? {};
  const rawProfile = String(effective?.runtime?.profile ?? "full");
  const profile: ExtensionsListData["profile"] = VALID_PROFILES.has(rawProfile)
    ? (rawProfile as ExtensionsListData["profile"])
    : "full";

  const manifestRel = String(effective?.extensions?.manifest ?? ".pi/extensions/contracts.json");
  const manifestPath = path.resolve(repoRoot, manifestRel);
  const manifest = readJsonObjectSafe(manifestPath) ?? { extensions: [] };
  const rawList = Array.isArray(manifest.extensions) ? manifest.extensions : [];

  const selection = profilesMod.profileExtensionSelection(profile, effective?.extensions ?? {});
  const disabledSet = new Set<string>(
    Array.isArray(selection?.disabled)
      ? selection.disabled.map(String)
      : Array.isArray(effective?.extensions?.disabled)
        ? effective.extensions.disabled.map(String)
        : []
  );
  const enabledSet = selection ? new Set<string>(selection.enabled.map(String)) : null;

  const extensions: ExtensionPluginItem[] = rawList
    .filter((ext): ext is Record<string, any> => Boolean(ext && typeof ext === "object" && ext.id))
    .map((ext) => {
      const id = String(ext.id);
      const failureMode: "fatal" | "degrade" = ext.failureMode === "fatal" ? "fatal" : "degrade";
      const explicitlyDisabled = failureMode !== "fatal" && disabledSet.has(id);
      const active =
        failureMode === "fatal" ||
        (!explicitlyDisabled &&
          selection !== null &&
          (profile === "full" || (enabledSet !== null && enabledSet.has(id))));

      return {
        id,
        entry: String(ext.entry ?? ""),
        failureMode,
        enabled: !explicitlyDisabled,
        active,
        provides: Array.isArray(ext.provides) ? ext.provides.map(String) : [],
        requires: Array.isArray(ext.requires) ? ext.requires.map(String) : [],
        ...(ext.promptImpact?.notes ? { notes: String(ext.promptImpact.notes) } : {})
      };
    });

  return {
    profile,
    globalConfigPath: layers.globalPath,
    extensions
  };
}

/**
 * 更新运行时 Profile 或扩展启停状态，并校验致命核心扩展不可禁用保护。
 * 默认使用 scope="auto"：当工作区 .pi/equaxis.json 已显式声明或覆盖对应字段时，
 * 自动写入工作区覆盖层，避免全局写入被项目配置静默覆盖；也可显式指定 "global" 或 "project"。
 */
export async function updateExtensionsOrProfile(
  cwd: string,
  params: {
    profile?: "raw" | "minimal" | "full";
    extensionId?: string;
    enabled?: boolean;
    scope?: EquaxisConfigScope;
  },
  services: EquaxisServices,
  options: {
    repoRoot?: string;
    globalConfigPath?: string;
    projectConfigPath?: string;
    scope?: EquaxisConfigScope;
  } = {}
): Promise<ExtensionsListData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const requestedScope: EquaxisConfigScope = params.scope ?? options.scope ?? "auto";
  if (!VALID_SCOPES.has(requestedScope)) {
    throw new Error(`Invalid equaxis config scope: "${String(requestedScope)}"`);
  }
  if (params.profile !== undefined && !VALID_PROFILES.has(params.profile)) {
    throw new Error(`Invalid runtime profile: "${String(params.profile)}"`);
  }

  const configMod = await importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", repoRoot);
  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const globalPath = options.globalConfigPath ?? layers.globalPath;
  const projectPath = options.projectConfigPath ?? layers.projectPath;
  const projectReadPath = options.projectConfigPath ?? (layers as { projectReadPath?: string }).projectReadPath ?? projectPath;
  const globalRaw = readJsonObjectSafe(globalPath) ?? {};
  const projectExists = fs.existsSync(projectReadPath);
  const projectRaw = projectExists ? (readJsonObjectSafe(projectReadPath) ?? {}) : {};

  // 检测项目级 .equaxis/equaxis.json 或遗留 .pi/equaxis.json 是否正在覆盖 runtime.profile 或 extensions.enabled/disabled
  const projectRuntime = projectRaw.runtime as Record<string, any> | undefined;
  const projectExtensions = projectRaw.extensions as Record<string, any> | undefined;
  const projectOverridesProfile =
    projectExists &&
    Boolean(projectRuntime && typeof projectRuntime === "object" && projectRuntime.profile !== undefined);
  const projectOverridesExtensions =
    projectExists &&
    Boolean(
      projectExtensions &&
        typeof projectExtensions === "object" &&
        (Array.isArray(projectExtensions.enabled) || Array.isArray(projectExtensions.disabled))
    );

  const profileScope: "global" | "project" =
    requestedScope === "auto" ? (projectOverridesProfile ? "project" : "global") : requestedScope;
  const extScope: "global" | "project" =
    requestedScope === "auto" ? (projectOverridesExtensions ? "project" : "global") : requestedScope;

  const defaultSchemaVersion = Number(configMod.EQUAXIS_CONFIG_SCHEMA_VERSION ?? 1);
  const nextGlobal = buildWritableLayerDoc(globalRaw, defaultSchemaVersion);
  const nextProject = buildWritableLayerDoc(projectRaw, defaultSchemaVersion);
  let dirtyGlobal = false;
  let dirtyProject = false;

  if (params.profile !== undefined) {
    if (profileScope === "project") {
      nextProject.runtime.profile = params.profile;
      dirtyProject = true;
    } else {
      nextGlobal.runtime.profile = params.profile;
      dirtyGlobal = true;
    }
  }

  if (params.extensionId !== undefined) {
    const extId = String(params.extensionId).trim();
    const currentList = await listExtensionsAndProfile(resolvedCwd, services, options);
    const meta = currentList.extensions.find((e) => e.id === extId);
    if (!meta) {
      throw new Error(`Unknown Equaxis extension: "${extId}"`);
    }
    if (meta.failureMode === "fatal" && params.enabled === false) {
      throw new Error(`Cannot disable fatal core extension "${extId}"`);
    }

    const targetDoc = extScope === "project" ? nextProject : nextGlobal;
    const rawEnabled = Array.isArray(targetDoc.extensions.enabled)
      ? targetDoc.extensions.enabled
      : extScope === "project" && Array.isArray(layers.effective?.extensions?.enabled)
        ? layers.effective.extensions.enabled
        : [];
    const rawDisabled = Array.isArray(targetDoc.extensions.disabled)
      ? targetDoc.extensions.disabled
      : extScope === "project" && Array.isArray(layers.effective?.extensions?.disabled)
        ? layers.effective.extensions.disabled
        : [];

    const targetProfile = params.profile ?? currentList.profile;
    const enabledList = new Set<string>(rawEnabled.map(String));
    const disabledList = new Set<string>(rawDisabled.map(String));

    if (params.enabled) {
      disabledList.delete(extId);
      if (targetProfile !== "full") {
        enabledList.add(extId);
      }
    } else {
      enabledList.delete(extId);
      disabledList.add(extId);
    }

    targetDoc.extensions.enabled = [...enabledList];
    targetDoc.extensions.disabled = [...disabledList];
    if (extScope === "project") dirtyProject = true;
    else dirtyGlobal = true;
  }

  // 先以默认配置合并验证合法性，再按实际目标作用域原子写回
  if (dirtyProject) {
    validateAndPersistLayer(configMod, nextProject, projectPath);
  }
  if (dirtyGlobal || (!dirtyProject && params.profile === undefined && params.extensionId === undefined)) {
    validateAndPersistLayer(configMod, nextGlobal, globalPath);
  }

  return await listExtensionsAndProfile(resolvedCwd, services, options);
}
