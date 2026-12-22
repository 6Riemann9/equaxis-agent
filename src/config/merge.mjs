import { EQUAXIS_CONFIG_SCHEMA_VERSION, UNIFIED_CONFIG_FILE, configError } from "./defaults.mjs";

const DEPRECATED_MEMORY_KEYS = ["pythonCommand", "defaultWing", "defaultRoom", "requestTimeoutMs"];
const DEPRECATED_RELIABILITY_KEYS = ["eval"];

function stripLegacyFields(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return target;
  if (target.memory && typeof target.memory === "object" && !Array.isArray(target.memory)) {
    for (const key of DEPRECATED_MEMORY_KEYS) {
      delete target.memory[key];
    }
    if (target.memory.backend === "native") {
      target.memory.backend = "file";
    }
  }
  if (target.reliability && typeof target.reliability === "object" && !Array.isArray(target.reliability)) {
    for (const key of DEPRECATED_RELIABILITY_KEYS) {
      delete target.reliability[key];
    }
  }
  if (target.runtime && typeof target.runtime === "object" && !Array.isArray(target.runtime)) {
    if (target.runtime.profile === "standard") {
      target.runtime.profile = "full";
    }
  }
  return target;
}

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
  return stripLegacyFields(migrated);
}

export function migrateEquaxisConfig(raw, configPath = UNIFIED_CONFIG_FILE) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const version = raw.schemaVersion ?? EQUAXIS_CONFIG_SCHEMA_VERSION;
  if (version === EQUAXIS_CONFIG_SCHEMA_VERSION) {
    return stripLegacyFields(structuredClone(raw));
  }
  if (version === 0) return migrateSchemaV0(raw);
  throw configError(configPath, "schemaVersion", `unsupported version ${version}; expected ${EQUAXIS_CONFIG_SCHEMA_VERSION}`);
}

function assertKnownKeys(value, field, baseValue, configPath, extraAllowed = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  if (!baseValue || typeof baseValue !== "object" || Array.isArray(baseValue)) return;
  const known = new Set([...Object.keys(baseValue), ...extraAllowed]);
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

export function mergeConfig(base, custom, configPath = UNIFIED_CONFIG_FILE) {
  // DSH-style discipline: unknown keys in custom config are rejected so a
  // typo surfaces at load time instead of being silently merged away.
  const normalizedCustom = custom && typeof custom === "object" && !Array.isArray(custom) ? custom : {};
  assertKnownKeys(normalizedCustom, "custom", base, configPath, ["schemaVersion"]);

  const SECTIONS = [
    "providers",
    "runtime",
    "extensions",
    "reliability",
    "advisor",
    "plan",
    "swarm",
    "protocols",
    "memory",
    "skills",
    "codeGraph",
    "goalState",
    "refine",
    "wiki",
    "evaluation",
    "subagents",
    "observability",
    "intentGate",
    "compaction",
    "sandbox",
    "desktop",
    "ui"
  ];
  const SUB_SECTIONS = [
    ["providers", "thinking"],
    ["providers", "thinking", "budgets"],
    ["providers", "deepseek"], ["providers", "openai"], ["providers", "anthropic"],
    ["runtime", "services"], ["runtime", "gates"],
    ["reliability", "trace"], ["reliability", "approval"], ["reliability", "approval", "webQueue"], ["reliability", "limits"], ["reliability", "toolRouting"],
    ["reliability", "costBrake"], ["reliability", "commandAllowlist"], ["reliability", "checkpoints"], ["reliability", "promptInjection"],
    ["protocols", "lsp"], ["protocols", "dap"],
    ["plan", "planner"], ["swarm", "worker"],
    ["memory", "crossProject"], ["memory", "governance"], ["memory", "governance", "retentionDays"], ["memory", "dream"], ["memory", "segmentation"], ["memory", "sideQuery"],
    ["goalState", "defaultQuota"], ["goalState", "autoWake"],
    ["subagents", "budgets"], ["subagents", "persistence"], ["subagents", "isolation"], ["subagents", "evidence"],
    ["compaction", "contextHygiene"],
    ["observability", "otlp"],
    ["sandbox", "network"], ["sandbox", "escalation"], ["sandbox", "windows"], ["sandbox", "container"], ["sandbox", "ssh"]
  ];
  for (const section of SECTIONS) {
    if (normalizedCustom[section]) {
      const extra =
        section === "memory"
          ? DEPRECATED_MEMORY_KEYS
          : section === "reliability"
            ? DEPRECATED_RELIABILITY_KEYS
            : [];
      assertKnownKeys(normalizedCustom[section], `custom.${section}`, base[section], configPath, extra);
    }
  }
  for (const pathSegments of SUB_SECTIONS) {
    let customCursor = normalizedCustom;
    let baseCursor = base;
    for (const seg of pathSegments) {
      customCursor = customCursor && typeof customCursor === "object" ? customCursor[seg] : undefined;
      baseCursor = baseCursor && typeof baseCursor === "object" ? baseCursor[seg] : undefined;
    }
    if (customCursor && typeof customCursor === "object" && !Array.isArray(customCursor)) {
      const extra =
        pathSegments.length === 2 && pathSegments[0] === "subagents" && pathSegments[1] === "isolation"
          ? ["tier"]
          : [];
      assertKnownKeys(customCursor, `custom.${pathSegments.join(".")}`, baseCursor, configPath, extra);
    }
  }

  const mergedMemory = {
    ...base.memory,
    ...(normalizedCustom.memory ?? {}),
    governance: {
      ...base.memory.governance,
      ...(normalizedCustom.memory?.governance ?? {}),
      retentionDays: { ...base.memory.governance.retentionDays, ...(normalizedCustom.memory?.governance?.retentionDays ?? {}) }
    },
    crossProject: { ...base.memory.crossProject, ...(normalizedCustom.memory?.crossProject ?? {}) },
    dream: { ...base.memory.dream, ...(normalizedCustom.memory?.dream ?? {}) },
    segmentation: { ...base.memory.segmentation, ...(normalizedCustom.memory?.segmentation ?? {}) },
    sideQuery: {
      ...(base.memory.sideQuery ?? { enabled: false, provider: "", model: "" }),
      ...(normalizedCustom.memory?.sideQuery ?? {})
    }
  };
  stripLegacyFields({ memory: mergedMemory });
  const sanitizedCustomReliability = { ...(normalizedCustom.reliability ?? {}) };
  for (const key of DEPRECATED_RELIABILITY_KEYS) {
    delete sanitizedCustomReliability[key];
  }

  return {
    ...structuredClone(base),
    ...normalizedCustom,
    providers: {
      ...base.providers,
      ...(normalizedCustom.providers ?? {}),
      thinking: {
        ...base.providers.thinking,
        ...(normalizedCustom.providers?.thinking ?? {}),
        budgets: { ...base.providers.thinking.budgets, ...(normalizedCustom.providers?.thinking?.budgets ?? {}) }
      },
      deepseek: { ...base.providers.deepseek, ...(normalizedCustom.providers?.deepseek ?? {}) },
      openai: { ...base.providers.openai, ...(normalizedCustom.providers?.openai ?? {}) },
      anthropic: { ...base.providers.anthropic, ...(normalizedCustom.providers?.anthropic ?? {}) }
    },
    runtime: {
      ...base.runtime,
      ...(normalizedCustom.runtime ?? {}),
      services: { ...base.runtime.services, ...(normalizedCustom.runtime?.services ?? {}) },
      gates: { ...base.runtime.gates, ...(normalizedCustom.runtime?.gates ?? {}) }
    },
    extensions: {
      ...base.extensions,
      ...(normalizedCustom.extensions ?? {}),
      slim:
        normalizedCustom.extensions?.slim !== undefined
          ? normalizedCustom.extensions.slim
          : (base.extensions?.slim ?? false)
    },
    reliability: {
      ...base.reliability,
      ...sanitizedCustomReliability,
      protectPaths: unionArrays(base.reliability.protectPaths, normalizedCustom.reliability?.protectPaths),
      trace: { ...base.reliability.trace, ...(normalizedCustom.reliability?.trace ?? {}) },
      approval: {
        ...base.reliability.approval,
        ...(normalizedCustom.reliability?.approval ?? {}),
        webQueue: {
          ...(base.reliability?.approval?.webQueue ?? { enabled: true, timeoutMs: 60000 }),
          ...(normalizedCustom.reliability?.approval?.webQueue ?? {})
        },
        externalEditRoots: unionArrays(base.reliability.approval.externalEditRoots, normalizedCustom.reliability?.approval?.externalEditRoots)
      },
      limits: { ...base.reliability.limits, ...(normalizedCustom.reliability?.limits ?? {}) },
      toolRouting: { ...base.reliability.toolRouting, ...(normalizedCustom.reliability?.toolRouting ?? {}) },
      costBrake: { ...base.reliability.costBrake, ...(normalizedCustom.reliability?.costBrake ?? {}) },
      checkpoints: { ...base.reliability.checkpoints, ...(normalizedCustom.reliability?.checkpoints ?? {}) },
      promptInjection: {
        ...(base.reliability?.promptInjection ?? { enabled: true, mode: "block", minSeverity: "high" }),
        ...(normalizedCustom.reliability?.promptInjection ?? {})
      },
      commandAllowlist: {
        ...base.reliability.commandAllowlist,
        ...(normalizedCustom.reliability?.commandAllowlist ?? {}),
        extraCommands: unionArrays(base.reliability.commandAllowlist.extraCommands, normalizedCustom.reliability?.commandAllowlist?.extraCommands)
      }
    },
    advisor: { ...base.advisor, ...(normalizedCustom.advisor ?? {}) },
    plan: {
      ...(base.plan ?? { planner: { provider: "", model: "" } }),
      ...(normalizedCustom.plan ?? {}),
      planner: {
        ...(base.plan?.planner ?? { provider: "", model: "" }),
        ...(normalizedCustom.plan?.planner ?? {})
      }
    },
    swarm: {
      ...(base.swarm ?? { worker: { provider: "", model: "" } }),
      ...(normalizedCustom.swarm ?? {}),
      worker: {
        ...(base.swarm?.worker ?? { provider: "", model: "" }),
        ...(normalizedCustom.swarm?.worker ?? {})
      }
    },
    protocols: {
      lsp: { ...base.protocols.lsp, ...(normalizedCustom.protocols?.lsp ?? {}) },
      dap: { ...base.protocols.dap, ...(normalizedCustom.protocols?.dap ?? {}) }
    },
    memory: mergedMemory,
    skills: { ...base.skills, ...(normalizedCustom.skills ?? {}) },
    codeGraph: { ...base.codeGraph, ...(normalizedCustom.codeGraph ?? {}) },
    goalState: {
      ...base.goalState,
      ...(normalizedCustom.goalState ?? {}),
      defaultQuota: { ...base.goalState.defaultQuota, ...(normalizedCustom.goalState?.defaultQuota ?? {}) },
      autoWake: { ...base.goalState.autoWake, ...(normalizedCustom.goalState?.autoWake ?? {}) }
    },
    refine: { ...base.refine, ...(normalizedCustom.refine ?? {}) },
    wiki: { ...base.wiki, ...(normalizedCustom.wiki ?? {}) },
    evaluation: { ...base.evaluation, ...(normalizedCustom.evaluation ?? {}) },
    subagents: {
      ...base.subagents,
      ...(normalizedCustom.subagents ?? {}),
      budgets: { ...base.subagents.budgets, ...(normalizedCustom.subagents?.budgets ?? {}) },
      persistence: { ...base.subagents.persistence, ...(normalizedCustom.subagents?.persistence ?? {}) },
      isolation: { ...base.subagents.isolation, ...(normalizedCustom.subagents?.isolation ?? {}) },
      evidence: { ...base.subagents.evidence, ...(normalizedCustom.subagents?.evidence ?? {}) }
    },
    intentGate: { ...base.intentGate, ...(normalizedCustom.intentGate ?? {}) },
    compaction: {
      ...base.compaction,
      ...(normalizedCustom.compaction ?? {}),
      contextHygiene: {
        ...(base.compaction?.contextHygiene ?? { spillByteLimit: 32768, spillLineLimit: 300, headLines: 60, tailLines: 40 }),
        ...(normalizedCustom.compaction?.contextHygiene ?? {})
      }
    },
    sandbox: {
      ...base.sandbox,
      ...(normalizedCustom.sandbox ?? {}),
      network: {
        ...base.sandbox.network,
        ...(normalizedCustom.sandbox?.network ?? {}),
        allowedHosts: Array.isArray(normalizedCustom.sandbox?.network?.allowedHosts)
          ? [...normalizedCustom.sandbox.network.allowedHosts]
          : [...base.sandbox.network.allowedHosts]
      },
      escalation: { ...base.sandbox.escalation, ...(normalizedCustom.sandbox?.escalation ?? {}) },
      windows: { ...base.sandbox.windows, ...(normalizedCustom.sandbox?.windows ?? {}) },
      container: { ...base.sandbox.container, ...(normalizedCustom.sandbox?.container ?? {}) },
      ssh: { ...base.sandbox.ssh, ...(normalizedCustom.sandbox?.ssh ?? {}) }
    },
    observability: {
      persistMinLevel: "info",
      localContentLink: true,
      captureLocalLlmIo: "off",
      maxPayloadDirBytes: 100 * 1024 * 1024,
      maxPayloadFiles: 200,
      ...base.observability,
      ...(normalizedCustom.observability ?? {}),
      otlp: {
        capturePrompts: false,
        captureResponses: false,
        captureTools: false,
        captureThinking: false,
        maxContentBytes: 16384,
        ...base.observability.otlp,
        ...(normalizedCustom.observability?.otlp ?? {}),
        headers: {
          ...base.observability.otlp.headers,
          ...(normalizedCustom.observability?.otlp?.headers ?? {})
        }
      }
    },
    desktop: {
      ...(base.desktop ?? {
        home: "",
        instructions: "",
        defaultPermissionMode: "",
        worktreeLocation: "project-local",
        env: {}
      }),
      ...(normalizedCustom.desktop ?? {}),
      env: {
        ...(base.desktop?.env ?? {}),
        ...(normalizedCustom.desktop?.env ?? {})
      }
    },
    ui: {
      ...(base.ui ?? {
        builtinTui: true,
        style: "rounded",
        toolCards: true,
        theme: "",
        externalExtensions: []
      }),
      ...(normalizedCustom.ui ?? {}),
      externalExtensions: Array.isArray(normalizedCustom.ui?.externalExtensions)
        ? [...normalizedCustom.ui.externalExtensions]
        : [...(base.ui?.externalExtensions ?? [])]
    }
  };
}
