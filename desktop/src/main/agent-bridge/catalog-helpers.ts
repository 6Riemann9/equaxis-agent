import fs from "node:fs";
import path from "node:path";
import {
  normalizeModelInputModalities,
  type ModelDescriptor,
  type SlashCommandItem
} from "../../shared/protocol.js";
import { readModelEndpoints } from "../model-endpoints.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import { resolveSupportedThinkingLevels } from "../../shared/thinking-levels.js";
import type { EquaxisServices } from "../equaxis-services.js";
import {
  readConfiguredProviderIds,
  readDefaultMainModel,
  readUserDefinedModels
} from "../model-config-service.js";
import { importRepoModule } from "../paths.js";
import { resolveEquaxisUserHomeDir } from "../settings/shared.js";
import { listDesktopSkills } from "../settings/skills.js";
import type { ManagedSessionRuntime } from "./types.js";

export async function modelsListOperation(
  ctx: {
    repoRoot: string;
    piAgentHomeDir?: string;
    runtimes: Map<string, ManagedSessionRuntime>;
  },
  opts?: { cwd?: string }
): Promise<ModelDescriptor[]> {
  const merged = new Map<string, ModelDescriptor>();
  const homeDir = resolveEquaxisUserHomeDir(ctx.piAgentHomeDir);
  const addModel = (m: ModelDescriptor) => {
    const key = `${m.provider}::${m.id}`;
    const nextInput = normalizeModelInputModalities(m.input);
    const { input: _rawInput, ...rest } = m;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, nextInput ? { ...rest, input: nextInput } : rest);
      return;
    }
    const mergedInput = nextInput ?? prev.input;
    merged.set(key, {
      ...prev,
      ...rest,
      name: m.name || prev.name,
      contextWindow: m.contextWindow ?? prev.contextWindow,
      reasoning: m.reasoning ?? prev.reasoning,
      thinkingLevels: m.thinkingLevels ?? prev.thinkingLevels,
      api: m.api ?? prev.api,
      ...(mergedInput ? { input: mergedInput } : {})
    });
  };

  // 优先询问运行中的活跃后端，若无活跃进程则回落根仓模型目录
  let loadedFromRuntime = false;
  for (const runtime of ctx.runtimes.values()) {
    if (!runtime.backend.getAvailableModels) continue;
    try {
      const models = await runtime.backend.getAvailableModels();
      if (Array.isArray(models) && models.length > 0) {
        for (const m of models) {
          addModel(m);
        }
        loadedFromRuntime = true;
        break;
      }
    } catch (err) {
      console.warn(
        "[agent-bridge] runtime getAvailableModels skipped:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  if (!loadedFromRuntime) {
    try {
      const modelSlots = await importRepoModule<{
        loadModelCatalog: (
          homeDir?: string
        ) => Map<
          string,
          Map<
            string,
            {
              name?: string | null;
              reasoning?: boolean;
              thinkingLevelMap?: Record<string, string | null>;
              input?: Array<"text" | "image">;
              api?: string;
            }
          >
        >;
      }>("src/model-slots.mjs", ctx.repoRoot);
      const catalog = modelSlots.loadModelCatalog(homeDir);
      for (const [provider, models] of catalog.entries()) {
        for (const [id, info] of models.entries()) {
          const hasCap = typeof info?.reasoning === "boolean" || Boolean(info?.thinkingLevelMap);
          const input = normalizeModelInputModalities(info?.input);
          addModel({
            provider,
            id,
            name: info?.name || id,
            ...(typeof info?.reasoning === "boolean" ? { reasoning: info.reasoning } : {}),
            ...(hasCap ? { thinkingLevels: resolveSupportedThinkingLevels(info) } : {}),
            ...(input ? { input } : {}),
            ...(info?.api ? { api: info.api } : {})
          });
        }
      }
    } catch (err) {
      console.warn(
        "[agent-bridge] model catalog fallback skipped:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  // 始终叠加用户最新在 ~/.pi/agent/models.json 新增/修改的自定义模型（无需重启运行中 Agent）
  const endpoints = readModelEndpoints(homeDir);
  const userModels = readUserDefinedModels(homeDir);
  const userDefinedKeys = new Set<string>();
  for (const userModel of userModels) {
    userDefinedKeys.add(`${userModel.provider}::${userModel.id}`);
    addModel(userModel);
  }

  // 读取已完成配置的服务商与工作区默认主模型，确保默认模型与自定义模型永不被尾部截断丢弃
  const configuredProviders = readConfiguredProviderIds(homeDir);
  const defaultMain = readDefaultMainModel(opts?.cwd, homeDir);
  if (defaultMain) {
    const defaultKey = `${defaultMain.provider}::${defaultMain.id}`;
    if (!merged.has(defaultKey)) {
      addModel({
        provider: defaultMain.provider,
        id: defaultMain.id,
        name: defaultMain.id
      });
    }
  }

  const defaultModels: ModelDescriptor[] = [];
  const configuredCustomModels: ModelDescriptor[] = [];
  const configuredBuiltinModels: ModelDescriptor[] = [];

  for (const model of merged.values()) {
    const item = endpoints.describe(model);
    if (defaultMain && configuredProviders.has(item.provider) && item.provider === defaultMain.provider && item.id === defaultMain.id) {
      defaultModels.push(item);
      continue;
    }
    const key = `${item.provider}::${item.id}`;
    if (userDefinedKeys.has(key)) {
      configuredCustomModels.push(item);
    } else if (configuredProviders.has(item.provider)) {
      configuredBuiltinModels.push(item);
    }
  }

  return [
    ...defaultModels,
    ...configuredCustomModels,
    ...configuredBuiltinModels
  ];
}

export async function commandsListOperation(
  ctx: {
    repoRoot: string;
    services: EquaxisServices;
    runtimes: Map<string, ManagedSessionRuntime>;
  },
  params: { cwd: string }
): Promise<SlashCommandItem[]> {
  const byName = new Map<string, SlashCommandItem>();

  // 内置桌面快捷斜杠命令
  byName.set("code-review", {
    name: "code-review",
    description: "Review workspace git diff with Equaxis senior review checklist",
    source: "builtin"
  });
  byName.set("compact", {
    name: "compact",
    description: "Compact conversation context to free token budget",
    source: "builtin"
  });

  // 若该 cwd 有活跃后端会话，优先收集真实扩展/模板/技能命令
  const resolvedCwd = path.resolve(params.cwd);
  for (const runtime of ctx.runtimes.values()) {
    if (!isSameFsPath(runtime.cwd, resolvedCwd) || !runtime.backend.getCommands) continue;
    try {
      const cmds = await runtime.backend.getCommands();
      for (const cmd of cmds) {
        byName.set(cmd.name, cmd);
      }
    } catch (err) {
      console.warn(
        "[agent-bridge] runtime getCommands skipped:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  // 通过 src/runtime-profiles.mjs 统一状态求值与 contracts.json 计算当前工作区实际激活的扩展命令
  try {
    const [config, profilesMod] = await Promise.all([
      ctx.services.loadConfigSafe(resolvedCwd),
      importRepoModule<{
        evaluateExtensionContractStates: (opts: {
          profile: string;
          extensionsConfig?: { enabled?: string[]; disabled?: string[]; slim?: boolean };
          contracts?: Array<{ id?: string; failureMode?: string; provides?: string[] }>;
          env?: NodeJS.ProcessEnv;
        }) => {
          items: Array<{
            id: string;
            active: boolean;
            contract: { id?: string; failureMode?: string; provides?: string[] };
          }>;
        };
      }>("src/runtime-profiles.mjs", ctx.repoRoot).catch(() => null)
    ]);
    const profile = String(config?.runtime?.profile ?? "full");
    const manifestRel = String(config?.extensions?.manifest ?? ".pi/extensions/contracts.json");
    const manifestPath = path.resolve(ctx.repoRoot, manifestRel);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      extensions?: Array<{ id?: string; failureMode?: string; provides?: string[] }>;
    };

    const evaluatedItems = profilesMod
      ? profilesMod.evaluateExtensionContractStates({
          profile,
          extensionsConfig: config?.extensions,
          contracts: manifest.extensions ?? [],
          env: process.env
        }).items
      : [];

    for (const item of evaluatedItems) {
      if (!item.active) continue;
      for (const cap of item.contract.provides ?? []) {
        if (!cap.startsWith("command:")) continue;
        const cmdName = cap.slice("command:".length);
        if (!byName.has(cmdName)) {
          byName.set(cmdName, {
            name: cmdName,
            description: `Equaxis ${item.id} command`,
            source: "extension"
          });
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        "[agent-bridge] extension contracts manifest load skipped:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  // 合并项目与用户目录已安装的 SKILL.md，确保冷启动未拉起本地会话时也可列出 /skill:<name>
  try {
    const skills = await listDesktopSkills(resolvedCwd, ctx.repoRoot);
    for (const skill of skills) {
      const cmdName = `skill:${skill.name}`;
      if (!byName.has(cmdName)) {
        byName.set(cmdName, {
          name: cmdName,
          description: skill.description || `Run ${skill.name} skill`,
          source: "skill"
        });
      }
    }
  } catch (err) {
    console.warn(
      "[agent-bridge] desktop skills list load skipped:",
      err instanceof Error ? err.message : String(err)
    );
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
