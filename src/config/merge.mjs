import { EQUAXIS_CONFIG_SCHEMA_VERSION, UNIFIED_CONFIG_FILE, configError } from "./defaults.mjs";

function migrateSchemaV0(raw) {
  const migrated = structuredClone(raw);
  migrated.schemaVersion = EQUAXIS_CONFIG_SCHEMA_VERSION;
  if (typeof raw.runtimeProfile === "string") {
    migrated.runtime = { ...(migrated.runtime ?? {}), profile: raw.runtimeProfile };
    delete migrated.runtimeProfile;
  }
  if (typeof raw.reliabilityTraceDir === "string") {
    migrated.reliability = { ...(migrated.reliability ?? {}), traceDir: raw.reliabilityTraceDir };
    delete migrated.reliabilityTraceDir;
  }
  if (raw.protocols?.typescript) {
    migrated.protocols = { ...(migrated.protocols ?? {}), lsp: { ...(migrated.protocols.lsp ?? {}), ...raw.protocols.typescript } };
    delete migrated.protocols.typescript;
  }
  if (raw.protocols?.pythonDebug) {
    migrated.protocols = { ...(migrated.protocols ?? {}), dap: { ...(migrated.protocols.dap ?? {}), ...raw.protocols.pythonDebug } };
    delete migrated.protocols.pythonDebug;
  }
  if (raw.evaluation?.eventDir) {
    migrated.evaluation = { ...(migrated.evaluation ?? {}), rootDir: raw.evaluation.eventDir };
    delete migrated.evaluation.eventDir;
  }
  if (raw.evaluation?.costRegressionLimit !== undefined) {
    migrated.evaluation = { ...(migrated.evaluation ?? {}), maxCostRegression: raw.evaluation.costRegressionLimit };
    delete migrated.evaluation.costRegressionLimit;
  }
  if (raw.evaluation?.confidenceLevel !== undefined) {
    migrated.evaluation = { ...(migrated.evaluation ?? {}), confidenceZ: raw.evaluation.confidenceLevel };
    delete migrated.evaluation.confidenceLevel;
  }
  if (raw.subagents?.timeoutMs !== undefined || raw.subagents?.maxRetries !== undefined) {
    migrated.subagents = {
      ...(migrated.subagents ?? {}),
      budgets: {
        ...(migrated.subagents?.budgets ?? {}),
        ...(raw.subagents.timeoutMs !== undefined ? { timeoutMs: raw.subagents.timeoutMs } : {}),
        ...(raw.subagents.maxRetries !== undefined ? { maxRetries: raw.subagents.maxRetries } : {})
      }
    };
    delete migrated.subagents.timeoutMs;
    delete migrated.subagents.maxRetries;
  }
  if (raw.subagents?.stateDir) {
    migrated.subagents = { ...(migrated.subagents ?? {}), persistence: { ...(migrated.subagents?.persistence ?? {}), rootDir: raw.subagents.stateDir } };
    delete migrated.subagents.stateDir;
  }
  if (raw.subagents?.isolationOutputRoot) {
    migrated.subagents = { ...(migrated.subagents ?? {}), isolation: { ...(migrated.subagents?.isolation ?? {}), outputRoot: raw.subagents.isolationOutputRoot } };
    delete migrated.subagents.isolationOutputRoot;
  }
  return migrated;
}

export function migrateEquaxisConfig(raw, configPath = UNIFIED_CONFIG_FILE) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const version = raw.schemaVersion ?? EQUAXIS_CONFIG_SCHEMA_VERSION;
  if (version === EQUAXIS_CONFIG_SCHEMA_VERSION) return raw;
  if (version === 0) return migrateSchemaV0(raw);
  throw configError(configPath, "schemaVersion", `unsupported version ${version}; expected ${EQUAXIS_CONFIG_SCHEMA_VERSION}`);
}

function assertKnownKeys(value, field, baseValue, configPath) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  if (!baseValue || typeof baseValue !== "object" || Array.isArray(baseValue)) return;
  const known = new Set(Object.keys(baseValue));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      throw configError(configPath, `${field}.${key}`, `unknown key (known: ${[...known].sort().join(", ")})`);
    }
  }
}

/**
 * Union-merge for safety arrays (protectPaths, extraCommands,
 * externalEditRoots): a user override must never silently drop the
 * defaults — protectPaths defaults are a security boundary, and a
 * replace-semantics merge would unprotect .git/, node_modules/ and
 * key files the moment a user lists one extra path.
 */
function unionArrays(baseArray, customArray) {
  if (!Array.isArray(customArray)) return baseArray;
  if (!Array.isArray(baseArray)) return customArray;
  return [...new Set([...baseArray, ...customArray])];
}

export function mergeConfig(base, custom) {
  // DSH-style discipline: unknown keys in custom config are rejected so a
  // typo surfaces at load time instead of being silently merged away.
  const SECTIONS = ["providers", "runtime", "extensions", "reliability", "advisor", "protocols", "memory", "skills", "codeGraph", "goalState", "refine", "wiki", "evaluation", "subagents", "intentGate", "compaction"];
  const SUB_SECTIONS = [
    ["providers", "thinking"],
    ["providers", "thinking", "budgets"],
    ["providers", "deepseek"], ["providers", "openai"], ["providers", "anthropic"],
    ["runtime", "services"], ["runtime", "gates"],
    ["reliability", "trace"], ["reliability", "approval"], ["reliability", "limits"], ["reliability", "toolRouting"], ["reliability", "eval"],
    ["reliability", "costBrake"], ["reliability", "commandAllowlist"], ["reliability", "checkpoints"],
    ["protocols", "lsp"], ["protocols", "dap"],
    ["memory", "governance"], ["memory", "dream"], ["memory", "segmentation"],
    ["goalState", "defaultQuota"], ["goalState", "autoWake"],
    ["subagents", "budgets"], ["subagents", "persistence"], ["subagents", "isolation"], ["subagents", "evidence"]
  ];
  for (const section of SECTIONS) {
    if (custom[section]) assertKnownKeys(custom[section], `custom.${section}`, base[section], UNIFIED_CONFIG_FILE);
  }
  for (const [section, sub] of SUB_SECTIONS) {
    if (custom[section]?.[sub]) assertKnownKeys(custom[section][sub], `custom.${section}.${sub}`, base[section]?.[sub], UNIFIED_CONFIG_FILE);
  }
  return {
    ...structuredClone(base),
    ...custom,
    providers: {
      ...base.providers,
      ...(custom.providers ?? {}),
      thinking: {
        ...base.providers.thinking,
        ...(custom.providers?.thinking ?? {}),
        budgets: { ...base.providers.thinking.budgets, ...(custom.providers?.thinking?.budgets ?? {}) }
      },
      deepseek: { ...base.providers.deepseek, ...(custom.providers?.deepseek ?? {}) },
      openai: { ...base.providers.openai, ...(custom.providers?.openai ?? {}) },
      anthropic: { ...base.providers.anthropic, ...(custom.providers?.anthropic ?? {}) }
    },
    runtime: {
      ...base.runtime,
      ...(custom.runtime ?? {}),
      services: { ...base.runtime.services, ...(custom.runtime?.services ?? {}) },
      gates: { ...base.runtime.gates, ...(custom.runtime?.gates ?? {}) }
    },
    extensions: { ...base.extensions, ...(custom.extensions ?? {}) },
    reliability: {
      ...base.reliability,
      ...(custom.reliability ?? {}),
      protectPaths: unionArrays(base.reliability.protectPaths, custom.reliability?.protectPaths),
      trace: { ...base.reliability.trace, ...(custom.reliability?.trace ?? {}) },
      approval: {
        ...base.reliability.approval,
        ...(custom.reliability?.approval ?? {}),
        externalEditRoots: unionArrays(base.reliability.approval.externalEditRoots, custom.reliability?.approval?.externalEditRoots)
      },
      limits: { ...base.reliability.limits, ...(custom.reliability?.limits ?? {}) },
      toolRouting: { ...base.reliability.toolRouting, ...(custom.reliability?.toolRouting ?? {}) },
      eval: { ...base.reliability.eval, ...(custom.reliability?.eval ?? {}) },
      costBrake: { ...base.reliability.costBrake, ...(custom.reliability?.costBrake ?? {}) },
      checkpoints: { ...base.reliability.checkpoints, ...(custom.reliability?.checkpoints ?? {}) },
      commandAllowlist: {
        ...base.reliability.commandAllowlist,
        ...(custom.reliability?.commandAllowlist ?? {}),
        extraCommands: unionArrays(base.reliability.commandAllowlist.extraCommands, custom.reliability?.commandAllowlist?.extraCommands)
      }
    },
    advisor: { ...base.advisor, ...(custom.advisor ?? {}) },
    protocols: {
      lsp: { ...base.protocols.lsp, ...(custom.protocols?.lsp ?? {}) },
      dap: { ...base.protocols.dap, ...(custom.protocols?.dap ?? {}) }
    },
    memory: {
      ...base.memory,
      ...(custom.memory ?? {}),
      governance: {
        ...base.memory.governance,
        ...(custom.memory?.governance ?? {}),
        retentionDays: { ...base.memory.governance.retentionDays, ...(custom.memory?.governance?.retentionDays ?? {}) }
      },
      dream: { ...base.memory.dream, ...(custom.memory?.dream ?? {}) },
      segmentation: { ...base.memory.segmentation, ...(custom.memory?.segmentation ?? {}) }
    },
    skills: { ...base.skills, ...(custom.skills ?? {}) },
    codeGraph: { ...base.codeGraph, ...(custom.codeGraph ?? {}) },
    goalState: {
      ...base.goalState,
      ...(custom.goalState ?? {}),
      defaultQuota: { ...base.goalState.defaultQuota, ...(custom.goalState?.defaultQuota ?? {}) },
      autoWake: { ...base.goalState.autoWake, ...(custom.goalState?.autoWake ?? {}) }
    },
    refine: { ...base.refine, ...(custom.refine ?? {}) },
    wiki: { ...base.wiki, ...(custom.wiki ?? {}) },
    evaluation: { ...base.evaluation, ...(custom.evaluation ?? {}) },
    subagents: {
      ...base.subagents,
      ...(custom.subagents ?? {}),
      budgets: { ...base.subagents.budgets, ...(custom.subagents?.budgets ?? {}) },
      persistence: { ...base.subagents.persistence, ...(custom.subagents?.persistence ?? {}) },
      isolation: { ...base.subagents.isolation, ...(custom.subagents?.isolation ?? {}) },
      evidence: { ...base.subagents.evidence, ...(custom.subagents?.evidence ?? {}) }
    },
    intentGate: { ...base.intentGate, ...(custom.intentGate ?? {}) },
    compaction: { ...base.compaction, ...(custom.compaction ?? {}) }
  };
}
