import path from "node:path";
import { EQUAXIS_CONFIG_SCHEMA_VERSION, UNIFIED_CONFIG_FILE, configError } from "./defaults.mjs";

function assertRecord(value, configPath, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw configError(configPath, field, "must be a JSON object");
  }
}

function assertBoolean(value, configPath, field) {
  if (typeof value !== "boolean") throw configError(configPath, field, "must be a boolean");
}

function assertInteger(value, configPath, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(configPath, field, `must be an integer between ${min} and ${max}`);
  }
}

function assertNumber(value, configPath, field, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw configError(configPath, field, `must be a number between ${min} and ${max}`);
  }
}

function assertLocalPath(value, configPath, field) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw configError(configPath, field, "must be a non-empty path");
  }
  const relative = path.normalize(value);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw configError(configPath, field, "must stay inside the workspace");
  }
}

function isPortableAbsolute(value) {
  return path.isAbsolute(value) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(value);
}

function assertExternalRoots(value, configPath) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0"))) {
    throw configError(configPath, "reliability.approval.externalEditRoots", "must be an array of non-empty paths");
  }
  for (const root of value) {
    if (root === "<workspace>") continue; // portable token, resolved at use time
    if (!isPortableAbsolute(root)) {
      throw configError(configPath, "reliability.approval.externalEditRoots", "must contain absolute paths or the <workspace> token");
    }
  }
}

function assertNonEmptyStringArray(value, configPath, field) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw configError(configPath, field, "must be an array of non-empty strings");
  }
}

export function validateEquaxisConfig(config, configPath = UNIFIED_CONFIG_FILE) {
  assertRecord(config, configPath, "root");
  if (config.schemaVersion !== EQUAXIS_CONFIG_SCHEMA_VERSION) {
    throw configError(configPath, "schemaVersion", `unsupported version ${config.schemaVersion}; expected ${EQUAXIS_CONFIG_SCHEMA_VERSION}`);
  }

  assertRecord(config.runtime, configPath, "runtime");
  if (!["raw", "minimal", "standard", "full"].includes(config.runtime.profile)) {
    throw configError(configPath, "runtime.profile", "must be raw, minimal, standard, or full");
  }
  assertRecord(config.runtime.services, configPath, "runtime.services");
  for (const field of ["config", "diagnostics", "trace", "status"]) {
    assertBoolean(config.runtime.services[field], configPath, `runtime.services.${field}`);
  }
  assertRecord(config.runtime.gates, configPath, "runtime.gates");
  assertBoolean(config.runtime.gates.enabled, configPath, "runtime.gates.enabled");
  assertNumber(config.runtime.gates.minBenchmarkPassRate, configPath, "runtime.gates.minBenchmarkPassRate", 0, 1);
  assertNumber(config.runtime.gates.maxReliabilityRegression, configPath, "runtime.gates.maxReliabilityRegression", 0, 10);
  assertNumber(config.runtime.gates.maxUnitCostUsd, configPath, "runtime.gates.maxUnitCostUsd", 0, 1000000);
  assertInteger(config.runtime.gates.maxLatencyMs, configPath, "runtime.gates.maxLatencyMs", 1, 600000);
  assertNumber(config.runtime.gates.minImprovementDelta, configPath, "runtime.gates.minImprovementDelta", -10, 10);

  assertRecord(config.extensions, configPath, "extensions");
  assertLocalPath(config.extensions.manifest, configPath, "extensions.manifest");
  for (const field of ["enabled", "disabled"]) {
    assertNonEmptyStringArray(config.extensions[field], configPath, `extensions.${field}`);
  }
  const extensionOverlap = config.extensions.enabled.filter((id) => config.extensions.disabled.includes(id));
  if (extensionOverlap.length) throw configError(configPath, "extensions", `enabled and disabled overlap: ${extensionOverlap.join(", ")}`);

  assertRecord(config.reliability, configPath, "reliability");
  if (!["enforce", "audit", "off"].includes(config.reliability.mode)) {
    throw configError(configPath, "reliability.mode", "must be enforce, audit, or off");
  }
  assertLocalPath(config.reliability.traceDir, configPath, "reliability.traceDir");
  assertNonEmptyStringArray(config.reliability.protectPaths, configPath, "reliability.protectPaths");
  assertRecord(config.reliability.trace, configPath, "reliability.trace");
  assertInteger(config.reliability.trace.maxFileBytes, configPath, "reliability.trace.maxFileBytes", 4096, 1024 * 1024 * 1024);
  assertInteger(config.reliability.trace.maxFiles, configPath, "reliability.trace.maxFiles", 1, 20);
  assertRecord(config.reliability.approval, configPath, "reliability.approval");
  for (const field of ["highRiskBash", "writesOutsideWorkspace", "sessionFork", "denyRephrase", "batchPerTurn"]) {
    assertBoolean(config.reliability.approval[field], configPath, `reliability.approval.${field}`);
  }
  if (!["prompt", "auto", "deny"].includes(config.reliability.approval.externalEditPolicy)) {
    throw configError(configPath, "reliability.approval.externalEditPolicy", "must be prompt, auto, or deny");
  }
  assertExternalRoots(config.reliability.approval.externalEditRoots, configPath);
  if (config.reliability.approval.externalEditPolicy === "auto" && config.reliability.approval.externalEditRoots.length === 0) {
    throw configError(configPath, "reliability.approval.externalEditRoots", "must not be empty when externalEditPolicy is auto");
  }
  assertRecord(config.reliability.limits, configPath, "reliability.limits");
  assertInteger(config.reliability.limits.maxToolCallsPerTurn, configPath, "reliability.limits.maxToolCallsPerTurn", 1, 1000);
  assertInteger(config.reliability.limits.maxHighRiskCallsPerTurn, configPath, "reliability.limits.maxHighRiskCallsPerTurn", 0, 100);
  assertInteger(config.reliability.limits.maxRepairAttemptsPerError, configPath, "reliability.limits.maxRepairAttemptsPerError", 0, 10);
  assertInteger(config.reliability.limits.maxRepeatedCalls, configPath, "reliability.limits.maxRepeatedCalls", 1, 50);
  assertRecord(config.reliability.toolRouting, configPath, "reliability.toolRouting");
  assertBoolean(config.reliability.toolRouting.enabled, configPath, "reliability.toolRouting.enabled");
  assertInteger(config.reliability.toolRouting.maxCandidates, configPath, "reliability.toolRouting.maxCandidates", 1, 50);
  assertRecord(config.reliability.commandAllowlist, configPath, "reliability.commandAllowlist");
  assertBoolean(config.reliability.commandAllowlist.enabled, configPath, "reliability.commandAllowlist.enabled");
  assertNonEmptyStringArray(config.reliability.commandAllowlist.extraCommands, configPath, "reliability.commandAllowlist.extraCommands");
  assertRecord(config.reliability.checkpoints, configPath, "reliability.checkpoints");
  assertBoolean(config.reliability.checkpoints.enabled, configPath, "reliability.checkpoints.enabled");
  assertRecord(config.reliability.costBrake, configPath, "reliability.costBrake");
  assertBoolean(config.reliability.costBrake.enabled, configPath, "reliability.costBrake.enabled");
  if (!Number.isFinite(config.reliability.costBrake.maxSessionCostUsd) || config.reliability.costBrake.maxSessionCostUsd < 0.01) {
    throw configError(configPath, "reliability.costBrake.maxSessionCostUsd", "must be a positive number");
  }
  if (!Number.isFinite(config.reliability.costBrake.warnAtFraction) || config.reliability.costBrake.warnAtFraction < 0.1 || config.reliability.costBrake.warnAtFraction > 1) {
    throw configError(configPath, "reliability.costBrake.warnAtFraction", "must be between 0.1 and 1");
  }

  assertRecord(config.advisor, configPath, "advisor");
  assertBoolean(config.advisor.enabled, configPath, "advisor.enabled");
  if (!["recommend", "block_on_negative"].includes(config.advisor.mode)) {
    throw configError(configPath, "advisor.mode", "must be recommend or block_on_negative");
  }
  for (const field of ["provider", "model"]) {
    if (typeof config.advisor[field] !== "string" || config.advisor[field].includes("\0")) {
      throw configError(configPath, `advisor.${field}`, "must be a string");
    }
  }
  assertNonEmptyStringArray(config.advisor.triggers, configPath, "advisor.triggers");
  assertInteger(config.advisor.complexPlanStepThreshold, configPath, "advisor.complexPlanStepThreshold", 1, 100);

  assertRecord(config.protocols, configPath, "protocols");
  for (const kind of ["lsp", "dap"]) {
    const protocol = config.protocols[kind];
    assertRecord(protocol, configPath, `protocols.${kind}`);
    for (const field of ["command", "cwd"]) {
      if (typeof protocol[field] !== "string" || protocol[field].includes("\0")) {
        throw configError(configPath, `protocols.${kind}.${field}`, "must be a string");
      }
    }
    if (protocol.cwd) assertLocalPath(protocol.cwd, configPath, `protocols.${kind}.cwd`);
    if (!Array.isArray(protocol.args) || protocol.args.some((item) => typeof item !== "string" || item.includes("\0"))) {
      throw configError(configPath, `protocols.${kind}.args`, "must be an array of strings");
    }
    assertInteger(protocol.requestTimeoutMs, configPath, `protocols.${kind}.requestTimeoutMs`, 100, 120_000);
    assertBoolean(protocol.allowCommandOverride, configPath, `protocols.${kind}.allowCommandOverride`);
  }

  assertRecord(config.memory, configPath, "memory");
  for (const field of ["enabled", "autoRecall"]) assertBoolean(config.memory[field], configPath, `memory.${field}`);
  for (const field of ["pythonCommand", "rootDir", "defaultWing", "defaultRoom"]) {
    if (typeof config.memory[field] !== "string" || !config.memory[field].trim() || config.memory[field].includes("\0")) {
      throw configError(configPath, `memory.${field}`, "must be a non-empty string");
    }
  }
  assertLocalPath(config.memory.rootDir, configPath, "memory.rootDir");
  assertInteger(config.memory.recallLimit, configPath, "memory.recallLimit", 1, 100);
  assertInteger(config.memory.maxContextChars, configPath, "memory.maxContextChars", 256, 1_000_000);
  assertInteger(config.memory.maxStoredMessageChars, configPath, "memory.maxStoredMessageChars", 256, 1_000_000);
  assertInteger(config.memory.requestTimeoutMs, configPath, "memory.requestTimeoutMs", 100, 600_000);
  assertRecord(config.memory.governance, configPath, "memory.governance");
  assertBoolean(config.memory.governance.enabled, configPath, "memory.governance.enabled");
  assertLocalPath(config.memory.governance.auditPath, configPath, "memory.governance.auditPath");
  assertRecord(config.memory.governance.retentionDays, configPath, "memory.governance.retentionDays");
  for (const tier of ["hot", "warm", "cold"]) {
    assertInteger(config.memory.governance.retentionDays[tier], configPath, `memory.governance.retentionDays.${tier}`, 1, 36500);
  }

  assertRecord(config.skills, configPath, "skills");
  assertBoolean(config.skills.enabled, configPath, "skills.enabled");
  assertBoolean(config.skills.autoInject, configPath, "skills.autoInject");
  assertLocalPath(config.skills.rootDir, configPath, "skills.rootDir");
  assertInteger(config.skills.maxContextTokens, configPath, "skills.maxContextTokens", 100, 1_000_000);
  assertNonEmptyStringArray(config.skills.requiredNames, configPath, "skills.requiredNames");

  assertRecord(config.codeGraph, configPath, "codeGraph");
  assertBoolean(config.codeGraph.enabled, configPath, "codeGraph.enabled");
  assertLocalPath(config.codeGraph.rootDir, configPath, "codeGraph.rootDir");
  assertNonEmptyStringArray(config.codeGraph.includeDirs, configPath, "codeGraph.includeDirs");
  assertInteger(config.codeGraph.maxFiles, configPath, "codeGraph.maxFiles", 1, 100000);
  assertInteger(config.codeGraph.rebuildIfStaleMs, configPath, "codeGraph.rebuildIfStaleMs", 60_000, 30 * 24 * 3600 * 1000);

  assertRecord(config.goalState, configPath, "goalState");
  assertBoolean(config.goalState.enabled, configPath, "goalState.enabled");
  assertLocalPath(config.goalState.rootDir, configPath, "goalState.rootDir");
  assertRecord(config.goalState.defaultQuota, configPath, "goalState.defaultQuota");
  assertNumber(config.goalState.defaultQuota.tokenBudget, configPath, "goalState.defaultQuota.tokenBudget", 1, 1_000_000_000);
  assertNumber(config.goalState.defaultQuota.windowHours, configPath, "goalState.defaultQuota.windowHours", 1, 24 * 365);
  assertRecord(config.goalState.autoWake, configPath, "goalState.autoWake");
  assertBoolean(config.goalState.autoWake.enabled, configPath, "goalState.autoWake.enabled");
  assertInteger(config.goalState.autoWake.intervalMinutes, configPath, "goalState.autoWake.intervalMinutes", 5, 1440);
  for (const field of ["provider", "model"]) {
    if (typeof config.goalState.autoWake[field] !== "string" || config.goalState.autoWake[field].includes("\0")) {
      throw configError(configPath, `goalState.autoWake.${field}`, "must be a string");
    }
  }

  assertRecord(config.refine, configPath, "refine");
  assertBoolean(config.refine.enabled, configPath, "refine.enabled");
  assertLocalPath(config.refine.rootDir, configPath, "refine.rootDir");

  assertRecord(config.wiki, configPath, "wiki");
  assertBoolean(config.wiki.enabled, configPath, "wiki.enabled");
  assertLocalPath(config.wiki.rootDir, configPath, "wiki.rootDir");
  assertNonEmptyStringArray(config.wiki.includeDirs, configPath, "wiki.includeDirs");
  assertNonEmptyStringArray(config.wiki.extensions, configPath, "wiki.extensions");
  assertInteger(config.wiki.maxFiles, configPath, "wiki.maxFiles", 1, 100000);

  assertRecord(config.evaluation, configPath, "evaluation");
  assertBoolean(config.evaluation.enabled, configPath, "evaluation.enabled");
  assertLocalPath(config.evaluation.rootDir, configPath, "evaluation.rootDir");
  assertInteger(config.evaluation.minSamples, configPath, "evaluation.minSamples", 1, 100000);
  assertNumber(config.evaluation.minSuccessRateDelta, configPath, "evaluation.minSuccessRateDelta", 0, 1);
  assertNumber(config.evaluation.maxLatencyRegression, configPath, "evaluation.maxLatencyRegression", 0, 10);
  assertNumber(config.evaluation.maxCostRegression, configPath, "evaluation.maxCostRegression", 0, 10);
  assertNumber(config.evaluation.confidenceZ, configPath, "evaluation.confidenceZ", 0, 10);

  assertRecord(config.subagents, configPath, "subagents");
  assertBoolean(config.subagents.enabled, configPath, "subagents.enabled");
  assertInteger(config.subagents.maxConcurrent, configPath, "subagents.maxConcurrent", 1, 32);
  if (typeof config.subagents.piEntry !== "string" || config.subagents.piEntry.includes("\0")) {
    throw configError(configPath, "subagents.piEntry", "must be a string");
  }
  if (!Array.isArray(config.subagents.jsonArgs) || config.subagents.jsonArgs.some((item) => typeof item !== "string")) {
    throw configError(configPath, "subagents.jsonArgs", "must be an array of strings");
  }
  assertRecord(config.subagents.budgets, configPath, "subagents.budgets");
  if (config.subagents.budgets.timeoutMs !== null) {
    assertInteger(config.subagents.budgets.timeoutMs, configPath, "subagents.budgets.timeoutMs", 100, 600_000);
  }
  assertInteger(config.subagents.budgets.maxRetries, configPath, "subagents.budgets.maxRetries", 0, 5);
  assertRecord(config.subagents.persistence, configPath, "subagents.persistence");
  assertBoolean(config.subagents.persistence.enabled, configPath, "subagents.persistence.enabled");
  assertLocalPath(config.subagents.persistence.rootDir, configPath, "subagents.persistence.rootDir");
  assertRecord(config.subagents.isolation, configPath, "subagents.isolation");
  assertBoolean(config.subagents.isolation.enabled, configPath, "subagents.isolation.enabled");
  assertBoolean(config.subagents.isolation.scrubEnv, configPath, "subagents.isolation.scrubEnv");
  assertBoolean(config.subagents.isolation.worktree, configPath, "subagents.isolation.worktree");
  assertLocalPath(config.subagents.isolation.outputRoot, configPath, "subagents.isolation.outputRoot");
  assertNonEmptyStringArray(config.subagents.isolation.extraEnvAllowlist, configPath, "subagents.isolation.extraEnvAllowlist");
  return config;
}
