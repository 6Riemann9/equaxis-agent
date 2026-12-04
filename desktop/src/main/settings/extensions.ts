import path from "node:path";
import type { ExtensionPluginItem, ExtensionsListData } from "../../shared/protocol.js";
import { atomicWriteJsonFile } from "../desktop-extras.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { readJsonObjectSafe } from "./shared.js";

const VALID_PROFILES = new Set(["raw", "minimal", "standard", "full"]);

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
      ) => { enabled: string[] } | null;
    }>("src/runtime-profiles.mjs", repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const effective = layers.effective ?? {};
  const rawProfile = String(effective?.runtime?.profile ?? "standard");
  const profile: ExtensionsListData["profile"] = VALID_PROFILES.has(rawProfile)
    ? (rawProfile as ExtensionsListData["profile"])
    : "standard";

  const manifestRel = String(effective?.extensions?.manifest ?? ".pi/extensions/contracts.json");
  const manifestPath = path.resolve(repoRoot, manifestRel);
  const manifest = readJsonObjectSafe(manifestPath) ?? { extensions: [] };
  const rawList = Array.isArray(manifest.extensions) ? manifest.extensions : [];

  const selection = profilesMod.profileExtensionSelection(profile, effective?.extensions ?? {});
  const disabledSet = new Set<string>(
    Array.isArray(effective?.extensions?.disabled) ? effective.extensions.disabled.map(String) : []
  );
  const enabledSet = selection ? new Set<string>(selection.enabled.map(String)) : null;

  const extensions: ExtensionPluginItem[] = rawList
    .filter((ext): ext is Record<string, any> => Boolean(ext && typeof ext === "object" && ext.id))
    .map((ext) => {
      const id = String(ext.id);
      const failureMode: "fatal" | "degrade" = ext.failureMode === "fatal" ? "fatal" : "degrade";
      const explicitlyDisabled = disabledSet.has(id);
      const active =
        !explicitlyDisabled &&
        (failureMode === "fatal"
          ? true
          : selection === null
            ? false
            : profile === "full" || !enabledSet || enabledSet.has(id));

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

/** 更新全局运行时 Profile 或扩展启停状态，并校验致命核心扩展不可禁用保护。 */
export async function updateExtensionsOrProfile(
  cwd: string,
  params: {
    profile?: "raw" | "minimal" | "standard" | "full";
    extensionId?: string;
    enabled?: boolean;
  },
  services: EquaxisServices,
  options: { repoRoot?: string; globalConfigPath?: string } = {}
): Promise<ExtensionsListData> {
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();

  const configMod = await importRepoModule<{
    DEFAULT_EQUAXIS_CONFIG: Record<string, any>;
    EQUAXIS_CONFIG_SCHEMA_VERSION: number;
    loadEquaxisConfigLayers: (
      targetCwd: string,
      opts?: { globalConfigPath?: string }
    ) => {
      effective: Record<string, any>;
      global: Record<string, any>;
      globalPath: string;
    };
    mergeConfig: (base: Record<string, any>, custom: Record<string, any>, cfgPath: string) => Record<string, any>;
    validateEquaxisConfig: (cfg: unknown, cfgPath: string) => Record<string, any>;
  }>("src/equaxis-config.mjs", repoRoot);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: options.globalConfigPath
  });
  const globalPath = options.globalConfigPath ?? layers.globalPath;
  const globalDoc = readJsonObjectSafe(globalPath) ?? {};
  const nextGlobal: Record<string, any> = {
    ...globalDoc,
    schemaVersion: Number(globalDoc.schemaVersion ?? configMod.EQUAXIS_CONFIG_SCHEMA_VERSION ?? 1),
    runtime: { ...(globalDoc.runtime && typeof globalDoc.runtime === "object" ? globalDoc.runtime : {}) },
    extensions: {
      ...(globalDoc.extensions && typeof globalDoc.extensions === "object" ? globalDoc.extensions : {})
    }
  };

  if (params.profile !== undefined) {
    if (!VALID_PROFILES.has(params.profile)) {
      throw new Error(`Invalid runtime profile: "${String(params.profile)}"`);
    }
    nextGlobal.runtime.profile = params.profile;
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

    const enabledList = new Set<string>(
      Array.isArray(nextGlobal.extensions.enabled) ? nextGlobal.extensions.enabled.map(String) : []
    );
    const disabledList = new Set<string>(
      Array.isArray(nextGlobal.extensions.disabled) ? nextGlobal.extensions.disabled.map(String) : []
    );

    if (params.enabled) {
      disabledList.delete(extId);
      enabledList.add(extId);
    } else {
      enabledList.delete(extId);
      disabledList.add(extId);
    }

    nextGlobal.extensions.enabled = [...enabledList];
    nextGlobal.extensions.disabled = [...disabledList];
  }

  // 先以默认配置合并验证合法性，再原子写回稀疏全局覆盖层
  const mergedForValidation = configMod.mergeConfig(
    configMod.DEFAULT_EQUAXIS_CONFIG,
    nextGlobal,
    globalPath
  );
  configMod.validateEquaxisConfig(mergedForValidation, globalPath);
  atomicWriteJsonFile(globalPath, nextGlobal);

  return await listExtensionsAndProfile(resolvedCwd, services, options);
}
