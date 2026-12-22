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

/**
 * 校验 memory.rootDir：允许受控自定义绝对路径（拒绝 UNC、无斜杠盘符及 .. 遍历），相对路径禁止越界工作区。
 */
function assertMemoryRootDir(value, configPath, field) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw configError(configPath, field, "must be a non-empty path");
  }
  if (/^[A-Za-z]:(?![/\\])/.test(value) || /^(?:\\\\|\/\/)/.test(value)) {
    throw configError(configPath, field, "must stay inside the workspace");
  }
  const segments = value.replaceAll("\\", "/").split("/");
  if (segments.includes("..")) {
    throw configError(configPath, field, "must stay inside the workspace");
  }
  if (!isPortableAbsolute(value)) {
    assertLocalPath(value, configPath, field);
  }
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
  if (!["raw", "minimal", "full"].includes(config.runtime.profile)) {
    throw configError(configPath, "runtime.profile", "must be raw, minimal, or full");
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
  if (config.extensions.slim !== undefined) {
    assertBoolean(config.extensions.slim, configPath, "extensions.slim");
  } else if (!Object.isFrozen(config.extensions)) {
    config.extensions.slim = false;
  }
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
  if (config.reliability.approval.timeoutMs !== undefined) {
    assertInteger(config.reliability.approval.timeoutMs, configPath, "reliability.approval.timeoutMs", 0, 24 * 60 * 60 * 1000);
  }
  if (config.reliability.approval.webQueue !== undefined) {
    assertRecord(config.reliability.approval.webQueue, configPath, "reliability.approval.webQueue");
    if (config.reliability.approval.webQueue.enabled !== undefined) {
      assertBoolean(config.reliability.approval.webQueue.enabled, configPath, "reliability.approval.webQueue.enabled");
    }
    if (config.reliability.approval.webQueue.timeoutMs !== undefined) {
      assertInteger(config.reliability.approval.webQueue.timeoutMs, configPath, "reliability.approval.webQueue.timeoutMs", 0, 24 * 60 * 60 * 1000);
    }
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
  const brake = config.reliability.costBrake;
  assertInteger(brake.slowToolThresholdMs, configPath, "reliability.costBrake.slowToolThresholdMs", 0, 600000);
  if (!Array.isArray(brake.warnThresholds) || brake.warnThresholds.length > 20 ||
      brake.warnThresholds.some((n,i,a) => !Number.isFinite(n) || n <= 0 || n >= 1 || (i && n <= a[i-1]))) {
    throw configError(configPath, "reliability.costBrake.warnThresholds", "expected increasing fractions between 0 and 1");
  }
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
  if (!["file", "unconfigured"].includes(config.memory.backend)) {
    throw configError(configPath, "memory.backend", "must be file or unconfigured");
  }
  if (!["project-global", "workspace"].includes(config.memory.storage)) {
    throw configError(configPath, "memory.storage", "must be project-global or workspace");
  }
  for (const field of ["pythonCommand", "defaultWing", "defaultRoom"]) {
    if (config.memory[field] !== undefined) {
      if (typeof config.memory[field] !== "string" || !config.memory[field].trim() || config.memory[field].includes("\0")) {
        throw configError(configPath, `memory.${field}`, "must be a non-empty string");
      }
    }
  }
  const cross = config.memory.crossProject;
  assertRecord(cross, configPath, "memory.crossProject");
  assertBoolean(cross.enabled, configPath, "memory.crossProject.enabled");
  assertInteger(cross.recallLimit, configPath, "memory.crossProject.recallLimit", 1, 30);
  assertInteger(cross.halfLifeDays, configPath, "memory.crossProject.halfLifeDays", 1, 3650);
  assertNumber(cross.minConfidence, configPath, "memory.crossProject.minConfidence", 0, 1);
  if (!Array.isArray(cross.authorizedProjects) || cross.authorizedProjects.some(p => typeof p !== "string" ||
      !path.isAbsolute(p) || p.includes("\0") || path.resolve(p) === path.parse(path.resolve(p)).root)) {
    throw configError(configPath, "memory.crossProject.authorizedProjects", "expected absolute non-root directories");
  }
  if (typeof cross.storeDir !== "string" || (cross.storeDir && (!path.isAbsolute(cross.storeDir) || cross.storeDir.includes("\0")))) {
    throw configError(configPath, "memory.crossProject.storeDir", "expected an absolute path or empty string");
  }
  assertMemoryRootDir(config.memory.rootDir, configPath, "memory.rootDir");
  assertInteger(config.memory.recallLimit, configPath, "memory.recallLimit", 1, 100);
  assertInteger(config.memory.maxContextChars, configPath, "memory.maxContextChars", 256, 1_000_000);
  assertInteger(config.memory.maxStoredMessageChars, configPath, "memory.maxStoredMessageChars", 256, 1_000_000);
  if (config.memory.requestTimeoutMs !== undefined) {
    assertInteger(config.memory.requestTimeoutMs, configPath, "memory.requestTimeoutMs", 100, 600_000);
  }
  assertRecord(config.memory.governance, configPath, "memory.governance");
  assertBoolean(config.memory.governance.enabled, configPath, "memory.governance.enabled");
  assertLocalPath(config.memory.governance.auditPath, configPath, "memory.governance.auditPath");
  assertRecord(config.memory.governance.retentionDays, configPath, "memory.governance.retentionDays");
  for (const tier of ["hot", "warm", "cold"]) {
    assertInteger(config.memory.governance.retentionDays[tier], configPath, `memory.governance.retentionDays.${tier}`, 1, 36500);
  }
  assertRecord(config.memory.dream, configPath, "memory.dream");
  assertBoolean(config.memory.dream.enabled, configPath, "memory.dream.enabled");
  assertBoolean(config.memory.dream.onShutdown, configPath, "memory.dream.onShutdown");
  assertInteger(config.memory.dream.minIntervalHours, configPath, "memory.dream.minIntervalHours", 1, 720);
  assertInteger(config.memory.dream.minNewSessions, configPath, "memory.dream.minNewSessions", 1, 1000);
  if (config.memory.dream.maxEntries !== undefined) {
    assertInteger(config.memory.dream.maxEntries, configPath, "memory.dream.maxEntries", 1, 500);
  }
  for (const field of ["provider", "model"]) {
    if (config.memory.dream[field] !== undefined && (typeof config.memory.dream[field] !== "string" || config.memory.dream[field].includes("\0"))) {
      throw configError(configPath, `memory.dream.${field}`, "must be a string");
    }
  }
  if (config.memory.segmentation !== undefined) {
    assertRecord(config.memory.segmentation, configPath, "memory.segmentation");
    assertBoolean(config.memory.segmentation.enabled, configPath, "memory.segmentation.enabled");
    assertNumber(config.memory.segmentation.threshold, configPath, "memory.segmentation.threshold", 0, 1);
    assertInteger(config.memory.segmentation.maxSegmentChars, configPath, "memory.segmentation.maxSegmentChars", 100, 100_000);
  }
  if (config.memory.sideQuery !== undefined) {
    assertRecord(config.memory.sideQuery, configPath, "memory.sideQuery");
    assertBoolean(config.memory.sideQuery.enabled, configPath, "memory.sideQuery.enabled");
    for (const field of ["provider", "model"]) {
      if (config.memory.sideQuery[field] !== undefined && (typeof config.memory.sideQuery[field] !== "string" || config.memory.sideQuery[field].includes("\0"))) {
        throw configError(configPath, `memory.sideQuery.${field}`, "must be a string");
      }
    }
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
  if (config.subagents.isolation.tier !== undefined && !["host", "worktree", "os-sandbox", "container", "ssh"].includes(config.subagents.isolation.tier)) {
    throw configError(configPath, "subagents.isolation.tier", "must be host, worktree, os-sandbox, container, or ssh");
  }

  assertRecord(config.sandbox, configPath, "sandbox");
  assertBoolean(config.sandbox.enabled, configPath, "sandbox.enabled");
  if (!["host", "worktree", "os-sandbox", "container", "ssh"].includes(config.sandbox.defaultTier)) {
    throw configError(configPath, "sandbox.defaultTier", "must be host, worktree, os-sandbox, container, or ssh");
  }
  assertBoolean(config.sandbox.fallbackAllowed, configPath, "sandbox.fallbackAllowed");

  assertRecord(config.sandbox.network, configPath, "sandbox.network");
  if (!["none", "loopback", "allowlist", "full"].includes(config.sandbox.network.policy)) {
    throw configError(configPath, "sandbox.network.policy", "must be none, loopback, allowlist, or full");
  }
  assertNonEmptyStringArray(config.sandbox.network.allowedHosts, configPath, "sandbox.network.allowedHosts");
  if (
    config.sandbox.network.allowTunFakeIp !== undefined &&
    typeof config.sandbox.network.allowTunFakeIp !== "boolean" &&
    !["dns", "off", "all"].includes(config.sandbox.network.allowTunFakeIp)
  ) {
    throw configError(
      configPath,
      "sandbox.network.allowTunFakeIp",
      "must be 'dns', 'off', 'all', or a boolean"
    );
  }

  assertRecord(config.sandbox.escalation, configPath, "sandbox.escalation");
  if (!["prompt", "deny"].includes(config.sandbox.escalation.mode)) {
    throw configError(configPath, "sandbox.escalation.mode", "must be prompt or deny");
  }
  assertBoolean(config.sandbox.escalation.rememberApprovedHosts, configPath, "sandbox.escalation.rememberApprovedHosts");

  assertRecord(config.sandbox.windows, configPath, "sandbox.windows");
  if (!["auto", "restricted-token", "elevated-user", "fallback"].includes(config.sandbox.windows.engine)) {
    throw configError(configPath, "sandbox.windows.engine", "must be auto, restricted-token, elevated-user, or fallback");
  }
  if (typeof config.sandbox.windows.elevatedUser !== "string" || !config.sandbox.windows.elevatedUser.trim() || config.sandbox.windows.elevatedUser.includes("\0")) {
    throw configError(configPath, "sandbox.windows.elevatedUser", "must be a non-empty string");
  }
  assertBoolean(config.sandbox.windows.cleanupAclOnExit, configPath, "sandbox.windows.cleanupAclOnExit");
  assertInteger(config.sandbox.windows.maxProcesses, configPath, "sandbox.windows.maxProcesses", 1, 1024);
  assertInteger(config.sandbox.windows.maxMemoryMb, configPath, "sandbox.windows.maxMemoryMb", 64, 65536);

  assertRecord(config.sandbox.container, configPath, "sandbox.container");
  if (typeof config.sandbox.container.image !== "string" || !config.sandbox.container.image.trim() || config.sandbox.container.image.includes("\0")) {
    throw configError(configPath, "sandbox.container.image", "must be a non-empty string");
  }
  assertBoolean(config.sandbox.container.reuseSession, configPath, "sandbox.container.reuseSession");
  assertInteger(config.sandbox.container.memoryMb, configPath, "sandbox.container.memoryMb", 64, 65536);
  assertInteger(config.sandbox.container.pidsLimit, configPath, "sandbox.container.pidsLimit", 8, 4096);

  assertRecord(config.sandbox.ssh, configPath, "sandbox.ssh");
  for (const field of ["host", "remoteCwd"]) {
    if (typeof config.sandbox.ssh[field] !== "string" || config.sandbox.ssh[field].includes("\0")) {
      throw configError(configPath, `sandbox.ssh.${field}`, "must be a string");
    }
  }
  if (config.sandbox.ssh.host.trim().startsWith("-")) {
    throw configError(configPath, "sandbox.ssh.host", "must not start with '-'");
  }
  assertInteger(config.sandbox.ssh.connectTimeoutSec, configPath, "sandbox.ssh.connectTimeoutSec", 1, 300);
  assertInteger(config.sandbox.ssh.controlPersistSec, configPath, "sandbox.ssh.controlPersistSec", 0, 86400);

  assertRecord(config.observability, configPath, "observability");
  for (const field of ["enabled", "persist"]) {
    assertBoolean(config.observability[field], configPath, `observability.${field}`);
  }
  if (config.observability.persistMinLevel !== undefined) {
    if (!["debug", "info", "warn", "error"].includes(config.observability.persistMinLevel)) {
      throw configError(configPath, "observability.persistMinLevel", "must be debug, info, warn, or error");
    }
  } else if (!Object.isFrozen(config.observability)) {
    config.observability.persistMinLevel = "info";
  }
  if (config.observability.localContentLink !== undefined) {
    assertBoolean(config.observability.localContentLink, configPath, "observability.localContentLink");
  } else if (!Object.isFrozen(config.observability)) {
    config.observability.localContentLink = true;
  }
  if (config.observability.captureLocalLlmIo !== undefined) {
    if (!["off", "redacted", "raw"].includes(config.observability.captureLocalLlmIo)) {
      throw configError(configPath, "observability.captureLocalLlmIo", "must be off, redacted, or raw");
    }
  } else if (!Object.isFrozen(config.observability)) {
    config.observability.captureLocalLlmIo = "off";
  }
  if (config.observability.maxPayloadDirBytes !== undefined) {
    assertInteger(
      config.observability.maxPayloadDirBytes,
      configPath,
      "observability.maxPayloadDirBytes",
      5 * 1024 * 1024,
      2 * 1024 * 1024 * 1024
    );
  } else if (!Object.isFrozen(config.observability)) {
    config.observability.maxPayloadDirBytes = 100 * 1024 * 1024;
  }
  if (config.observability.maxPayloadFiles !== undefined) {
    assertInteger(config.observability.maxPayloadFiles, configPath, "observability.maxPayloadFiles", 10, 5000);
  } else if (!Object.isFrozen(config.observability)) {
    config.observability.maxPayloadFiles = 200;
  }
  if (!["project-global", "workspace"].includes(config.observability.storage)) {
    throw configError(configPath, "observability.storage", "must be project-global or workspace");
  }
  assertLocalPath(config.observability.rootDir, configPath, "observability.rootDir");
  if (!["full", "preview", "disabled"].includes(config.observability.redactionMode)) {
    throw configError(configPath, "observability.redactionMode", "must be full, preview, or disabled");
  }
  assertInteger(config.observability.maxBufferEvents, configPath, "observability.maxBufferEvents", 10, 50000);
  assertInteger(config.observability.maxFileBytes, configPath, "observability.maxFileBytes", 4096, 1024 * 1024 * 1024);
  assertInteger(config.observability.maxFiles, configPath, "observability.maxFiles", 1, 50);

  assertRecord(config.observability.otlp, configPath, "observability.otlp");
  assertBoolean(config.observability.otlp.enabled, configPath, "observability.otlp.enabled");
  for (const field of ["endpoint", "tracesEndpoint"]) {
    const val = config.observability.otlp[field];
    if (typeof val !== "string" || val.includes("\0")) {
      throw configError(configPath, `observability.otlp.${field}`, "must be a string");
    }
    if (val.trim() && !/^https?:\/\//i.test(val.trim())) {
      throw configError(configPath, `observability.otlp.${field}`, "must be an http(s) URL");
    }
  }
  if (
    typeof config.observability.otlp.serviceName !== "string" ||
    !config.observability.otlp.serviceName.trim() ||
    config.observability.otlp.serviceName.includes("\0")
  ) {
    throw configError(configPath, "observability.otlp.serviceName", "must be a non-empty string");
  }
  assertRecord(config.observability.otlp.headers, configPath, "observability.otlp.headers");
  for (const [hdrKey, hdrVal] of Object.entries(config.observability.otlp.headers)) {
    if (typeof hdrVal !== "string" || hdrVal.includes("\0")) {
      throw configError(configPath, `observability.otlp.headers.${hdrKey}`, "must be a string");
    }
  }
  assertInteger(config.observability.otlp.flushIntervalMs, configPath, "observability.otlp.flushIntervalMs", 200, 300000);
  assertInteger(config.observability.otlp.maxBatchSize, configPath, "observability.otlp.maxBatchSize", 1, 1000);
  assertInteger(config.observability.otlp.timeoutMs, configPath, "observability.otlp.timeoutMs", 200, 120000);
  for (const field of ["capturePrompts", "captureResponses", "captureTools", "captureThinking"]) {
    if (config.observability.otlp[field] !== undefined) {
      assertBoolean(config.observability.otlp[field], configPath, `observability.otlp.${field}`);
    } else if (!Object.isFrozen(config.observability.otlp)) {
      config.observability.otlp[field] = false;
    }
  }
  if (config.observability.otlp.maxContentBytes !== undefined) {
    assertInteger(config.observability.otlp.maxContentBytes, configPath, "observability.otlp.maxContentBytes", 512, 65536);
  } else if (!Object.isFrozen(config.observability.otlp)) {
    config.observability.otlp.maxContentBytes = 16384;
  }

  if (config.providers !== undefined) {
    assertRecord(config.providers, configPath, "providers");
    if (typeof config.providers.default !== "string" || !config.providers.default.trim() || config.providers.default.includes("\0")) {
      throw configError(configPath, "providers.default", "must be a non-empty string");
    }
    assertNonEmptyStringArray(config.providers.fallback, configPath, "providers.fallback");
    assertRecord(config.providers.thinking, configPath, "providers.thinking");
    if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(config.providers.thinking.defaultLevel)) {
      throw configError(configPath, "providers.thinking.defaultLevel", "must be off, minimal, low, medium, high, xhigh, or max");
    }
    if (config.providers.thinking.budgets !== undefined) {
      assertRecord(config.providers.thinking.budgets, configPath, "providers.thinking.budgets");
      for (const [level, budget] of Object.entries(config.providers.thinking.budgets)) {
        if (!["minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) {
          throw configError(configPath, `providers.thinking.budgets.${level}`, "unknown thinking budget level");
        }
        assertInteger(budget, configPath, `providers.thinking.budgets.${level}`, 0, 1_000_000);
      }
    }
  }

  if (config.compaction !== undefined) {
    assertRecord(config.compaction, configPath, "compaction");
    assertBoolean(config.compaction.enabled, configPath, "compaction.enabled");
    if (!["snapcompact", "context-full", "handoff", "shake", "off"].includes(config.compaction.strategy)) {
      throw configError(configPath, "compaction.strategy", "must be snapcompact, context-full, handoff, shake, or off");
    }
    if (config.compaction.thresholdPercent !== undefined) {
      assertInteger(config.compaction.thresholdPercent, configPath, "compaction.thresholdPercent", 0, 100);
    }
    if (config.compaction.reserveTokens !== undefined) {
      assertInteger(config.compaction.reserveTokens, configPath, "compaction.reserveTokens", 0, 10_000_000);
    }
    if (config.compaction.keepRecentTokens !== undefined) {
      assertInteger(config.compaction.keepRecentTokens, configPath, "compaction.keepRecentTokens", 0, 10_000_000);
    }
    if (config.compaction.midTurnEnabled !== undefined) {
      assertBoolean(config.compaction.midTurnEnabled, configPath, "compaction.midTurnEnabled");
    }
    if (config.compaction.autoContinue !== undefined) {
      assertBoolean(config.compaction.autoContinue, configPath, "compaction.autoContinue");
    }
    if (config.compaction.contextHygiene !== undefined) {
      const chCfg = config.compaction.contextHygiene;
      assertRecord(chCfg, configPath, "compaction.contextHygiene");
      for (const [key,max] of Object.entries({maxPins: 64,maxPinTotalBytes: 65536,maxPinItemBytes: 16384,maxDiscardedBranches: 128})) {
        assertInteger(chCfg[key], configPath, "compaction.contextHygiene." + key, 1, max);
      }
      for (const key of Object.keys(chCfg)) {
        if (!["spillByteLimit", "spillLineLimit", "headLines", "tailLines", "maxPins", "maxPinTotalBytes", "maxPinItemBytes", "maxDiscardedBranches"].includes(key)) {
          throw configError(
            configPath,
            `compaction.contextHygiene.${key}`,
            "unknown key (known: headLines, spillByteLimit, spillLineLimit, tailLines)"
          );
        }
      }
      if (chCfg.spillByteLimit !== undefined) {
        assertInteger(chCfg.spillByteLimit, configPath, "compaction.contextHygiene.spillByteLimit", 4096, 524288);
      }
      if (chCfg.spillLineLimit !== undefined) {
        assertInteger(chCfg.spillLineLimit, configPath, "compaction.contextHygiene.spillLineLimit", 50, 5000);
      }
      if (chCfg.headLines !== undefined) {
        assertInteger(chCfg.headLines, configPath, "compaction.contextHygiene.headLines", 10, 500);
      }
      if (chCfg.tailLines !== undefined) {
        assertInteger(chCfg.tailLines, configPath, "compaction.contextHygiene.tailLines", 10, 500);
      }
      if (!Object.isFrozen(chCfg)) {
        if (chCfg.spillByteLimit === undefined) chCfg.spillByteLimit = 32768;
        if (chCfg.spillLineLimit === undefined) chCfg.spillLineLimit = 300;
        if (chCfg.headLines === undefined) chCfg.headLines = 60;
        if (chCfg.tailLines === undefined) chCfg.tailLines = 40;
      }
    }
  }

  if (config.intentGate !== undefined) {
    assertRecord(config.intentGate, configPath, "intentGate");
    assertBoolean(config.intentGate.enabled, configPath, "intentGate.enabled");
    if (!Array.isArray(config.intentGate.patterns)) {
      throw configError(configPath, "intentGate.patterns", "must be an array");
    }
    for (let i = 0; i < config.intentGate.patterns.length; i += 1) {
      const entry = config.intentGate.patterns[i];
      const itemPath = `intentGate.patterns[${i}]`;
      assertRecord(entry, configPath, itemPath);
      for (const key of Object.keys(entry)) {
        if (!["regex", "inject", "description"].includes(key)) {
          throw configError(configPath, `${itemPath}.${key}`, "unknown key (known: description, inject, regex)");
        }
      }
      if (typeof entry.regex !== "string" || !entry.regex.trim() || entry.regex.length > 512 || entry.regex.includes("\0")) {
        throw configError(configPath, `${itemPath}.regex`, "must be a non-empty string up to 512 characters");
      }
      try {
        new RegExp(entry.regex, "i");
      } catch (err) {
        throw configError(
          configPath,
          `${itemPath}.regex`,
          `must be a valid regular expression (${err instanceof Error ? err.message : String(err)})`
        );
      }
      if (typeof entry.inject !== "string" || !entry.inject.trim() || entry.inject.length > 2000 || entry.inject.includes("\0")) {
        throw configError(configPath, `${itemPath}.inject`, "must be a non-empty string up to 2000 characters");
      }
      if (entry.description !== undefined && (typeof entry.description !== "string" || entry.description.includes("\0"))) {
        throw configError(configPath, `${itemPath}.description`, "must be a string");
      }
    }
  }

  if (config.reliability.promptInjection !== undefined) {
    const piCfg = config.reliability.promptInjection;
    assertRecord(piCfg, configPath, "reliability.promptInjection");
    for (const key of Object.keys(piCfg)) {
      if (!["enabled", "mode", "minSeverity"].includes(key)) {
        throw configError(configPath, `reliability.promptInjection.${key}`, "unknown key (known: enabled, minSeverity, mode)");
      }
    }
    if (piCfg.enabled !== undefined) {
      assertBoolean(piCfg.enabled, configPath, "reliability.promptInjection.enabled");
    }
    if (piCfg.mode !== undefined && !["warn", "quarantine", "audit", "block", "off"].includes(piCfg.mode)) {
      throw configError(configPath, "reliability.promptInjection.mode", "must be warn, quarantine, audit, block, or off");
    }
    if (piCfg.minSeverity !== undefined && !["low", "medium", "high"].includes(piCfg.minSeverity)) {
      throw configError(configPath, "reliability.promptInjection.minSeverity", "must be low, medium, or high");
    }
  }

  if (config.subagents.evidence !== undefined) {
    assertRecord(config.subagents.evidence, configPath, "subagents.evidence");
    assertBoolean(config.subagents.evidence.enabled, configPath, "subagents.evidence.enabled");
  }

  if (config.desktop !== undefined) {
    assertRecord(config.desktop, configPath, "desktop");
    for (const field of ["home", "instructions"]) {
      if (
        config.desktop[field] !== undefined &&
        (typeof config.desktop[field] !== "string" || config.desktop[field].includes("\0"))
      ) {
        throw configError(configPath, `desktop.${field}`, "must be a string");
      }
    }
    if (
      config.desktop.defaultPermissionMode !== undefined &&
      !["", "default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"].includes(
        config.desktop.defaultPermissionMode
      )
    ) {
      throw configError(
        configPath,
        "desktop.defaultPermissionMode",
        "must be empty or a valid PermissionMode"
      );
    }
    if (
      config.desktop.worktreeLocation !== undefined &&
      !["project-local", "global-root"].includes(config.desktop.worktreeLocation)
    ) {
      throw configError(
        configPath,
        "desktop.worktreeLocation",
        "must be project-local or global-root"
      );
    }
    if (config.desktop.env !== undefined) {
      assertRecord(config.desktop.env, configPath, "desktop.env");
      for (const [envKey, envVal] of Object.entries(config.desktop.env)) {
        if (
          typeof envKey !== "string" ||
          !envKey ||
          envKey.includes("\0") ||
          typeof envVal !== "string" ||
          envVal.includes("\0")
        ) {
          throw configError(configPath, `desktop.env.${envKey}`, "must be a string");
        }
      }
    }
  }

  // 校验 plan.planner 与 swarm.worker 模型槽位配置
  if (config.plan !== undefined) {
    assertRecord(config.plan, configPath, "plan");
    if (config.plan.planner !== undefined) {
      assertRecord(config.plan.planner, configPath, "plan.planner");
      for (const field of ["provider", "model"]) {
        if (config.plan.planner[field] !== undefined && (typeof config.plan.planner[field] !== "string" || config.plan.planner[field].includes("\0"))) {
          throw configError(configPath, `plan.planner.${field}`, "must be a string");
        }
      }
    }
  }
  if (config.swarm !== undefined) {
    assertRecord(config.swarm, configPath, "swarm");
    if (config.swarm.worker !== undefined) {
      assertRecord(config.swarm.worker, configPath, "swarm.worker");
      for (const field of ["provider", "model"]) {
        if (config.swarm.worker[field] !== undefined && (typeof config.swarm.worker[field] !== "string" || config.swarm.worker[field].includes("\0"))) {
          throw configError(configPath, `swarm.worker.${field}`, "must be a string");
        }
      }
    }
  }

  // 校验 TUI 外观样式、主题与外部扩展白名单配置
  if (config.ui !== undefined) {
    assertRecord(config.ui, configPath, "ui");
    if (config.ui.builtinTui !== undefined) {
      assertBoolean(config.ui.builtinTui, configPath, "ui.builtinTui");
    }
    if (config.ui.style !== undefined && !["rounded", "minimal"].includes(config.ui.style)) {
      throw configError(configPath, "ui.style", "must be rounded or minimal");
    }
    if (config.ui.toolCards !== undefined) {
      assertBoolean(config.ui.toolCards, configPath, "ui.toolCards");
    }
    if (config.ui.theme !== undefined && (typeof config.ui.theme !== "string" || config.ui.theme.includes("\0"))) {
      throw configError(configPath, "ui.theme", "must be a string");
    }
    if (config.ui.externalExtensions !== undefined) {
      assertNonEmptyStringArray(config.ui.externalExtensions, configPath, "ui.externalExtensions");
      if (config.ui.externalExtensions.some((item) => item.includes("\0"))) {
        throw configError(configPath, "ui.externalExtensions", "must not contain null bytes");
      }
    }
  }

  return config;
}
