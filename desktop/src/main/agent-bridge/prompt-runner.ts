import path from "node:path";
import { isLocalModelProvider, resolveNetworkProfilePolicy } from "../../shared/network-profile.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import type {
  AgentStreamEvent,
  ApprovalItem,
  ExecutionEnv,
  InlineReviewComment,
  PermissionMode,
  PromptImageAttachment,
  SessionApprovalRuleItem
} from "../../shared/protocol.js";
import type { AgentBackendKind } from "../agent-backend.js";
import { readDesktopSettings } from "../desktop-settings.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { readDefaultMainModel } from "../model-config-service.js";
import type { NativeClient } from "../native-client.js";
import { validatePermissionModeChange } from "../permission-modes.js";
import { readUserProviderBaseUrls } from "./catalog-helpers.js";
import {
  buildRuntimeSnapshotForCwd,
  validateExecutionEnv,
  validateSshHost
} from "./config-signature.js";
import { sanitizePromptImages } from "./message-mapper.js";
import {
  ensureRuntimeOperation,
  schedulePendingRestartTeardown,
  type RuntimeCoordinatorContext
} from "./runtime-coordinator.js";
import { composeAgentPromptMessage } from "./session-helpers.js";
import type { InMemorySessionRecord, ManagedSessionRuntime } from "./types.js";

export async function setPermissionModeOperation(
  ctx: {
    repoRoot: string;
    settingsFile: string;
    services: EquaxisServices;
    runtimes: Map<string, ManagedSessionRuntime>;
    inMemorySessions: Map<string, InMemorySessionRecord>;
    sessionModes: Map<string, PermissionMode>;
    getSessionPermissionMode: (sessionId: string) => PermissionMode;
  },
  params: { sessionId: string; cwd: string; mode: PermissionMode }
) {
  const config = await ctx.services.loadConfigSafe(params.cwd);
  const result = await validatePermissionModeChange({
    requestedMode: params.mode,
    currentMode: ctx.getSessionPermissionMode(params.sessionId),
    reliabilityConfig: config?.reliability ?? {},
    sandboxed: ctx.services.isSandboxed(),
    repoRoot: ctx.repoRoot
  });

  if (result.ok && result.mode === "bypass") {
    const settings = readDesktopSettings(ctx.settingsFile);
    if (!settings.code.allowBypassInSandbox) {
      const currentSafe = ctx.getSessionPermissionMode(params.sessionId);
      return {
        ok: false,
        mode: currentSafe !== "bypass" ? currentSafe : ("default" as PermissionMode),
        reason:
          "Bypass permissions mode is disabled in Code Settings (allowBypassInSandbox = false).",
        policyRuleVersion: result.policyRuleVersion,
        sandboxed: result.sandboxed
      };
    }
  }

  if (result.ok) {
    ctx.sessionModes.set(params.sessionId, result.mode);
    const mem = ctx.inMemorySessions.get(params.sessionId);
    if (mem) mem.permissionMode = result.mode;
    const runtime = ctx.runtimes.get(params.sessionId);
    if (runtime) {
      if (runtime.permissionMode === result.mode && runtime.permissionModeSynced) {
        // 运行时已热同步到目标权限模式，无需重复触发 /mode
      } else if (runtime.backend.setMode) {
        let synced = false;
        try {
          const setModeRes = await runtime.backend.setMode(result.mode);
          if (typeof setModeRes === "boolean") {
            synced = setModeRes;
          } else if (typeof runtime.backend.isPermissionModeSynced === "function") {
            synced = runtime.backend.isPermissionModeSynced();
          } else {
            synced = true;
          }
        } catch {
          synced = false;
        }
        runtime.permissionModeSynced = synced;
        if (synced) {
          runtime.permissionMode = result.mode;
        }
      } else {
        runtime.permissionModeSynced = false;
      }
    }
  }
  return result;
}

export async function agentSendOperation(
  ctx: {
    nativeClient: NativeClient;
    runtimes: Map<string, ManagedSessionRuntime>;
    sessionModels: Map<string, { provider: string; modelId: string }>;
    sessionThinkingLevels: Map<string, string>;
    sessionExecutionEnvs: Map<string, ExecutionEnv>;
    sessionSshHosts: Map<string, string | undefined>;
    sessionBackendKinds: Map<string, string>;
    connectorPoliciesFile: string;
    settingsFile: string;
    mcpServersFile: string;
    hooksGlobalFile: string;
    userSkillsDir: string;
    piAgentHomeDir?: string;
    getSessionBackendKind: (sessionId: string) => string;
    setPermissionMode: (params: {
      sessionId: string;
      cwd: string;
      mode: PermissionMode;
    }) => Promise<{ ok: boolean; mode: PermissionMode; reason?: string }>;
    emit: (event: AgentStreamEvent) => void;
    getRuntimeCoordinatorContext: () => RuntimeCoordinatorContext;
  },
  params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    reviewComments?: InlineReviewComment[];
    images?: PromptImageAttachment[];
    streamingBehavior?: "steer" | "followUp";
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }
): Promise<{ accepted: boolean; disposition?: string }> {
  const executionEnv =
    params.executionEnv !== undefined
      ? validateExecutionEnv(params.executionEnv)
      : (ctx.sessionExecutionEnvs.get(params.sessionId) ?? "local");
  const sshHost =
    params.sshHost !== undefined
      ? validateSshHost(params.sshHost)
      : ctx.sessionSshHosts.get(params.sessionId);

  const modeCheck = await ctx.setPermissionMode({
    sessionId: params.sessionId,
    cwd: params.cwd,
    mode: params.permissionMode
  });
  if (!modeCheck.ok) {
    throw new Error(modeCheck.reason ?? `Permission mode "${params.permissionMode}" is denied`);
  }

  if (params.backendKind) {
    ctx.sessionBackendKinds.set(params.sessionId, params.backendKind);
  }
  const backendKind = params.backendKind ?? ctx.getSessionBackendKind(params.sessionId);

  ctx.sessionExecutionEnvs.set(params.sessionId, executionEnv);
  if (sshHost !== undefined || params.sshHost !== undefined) {
    ctx.sessionSshHosts.set(params.sessionId, sshHost);
  }

  const prevSessionModel = ctx.sessionModels.get(params.sessionId);
  const prevSessionThinking = ctx.sessionThinkingLevels.get(params.sessionId);
  if (params.model?.provider && params.model?.modelId) {
    ctx.sessionModels.set(params.sessionId, params.model);
  }
  if (params.thinkingLevel) {
    ctx.sessionThinkingLevels.set(params.sessionId, params.thinkingLevel);
  }

  const {
    policySnapshot,
    projectOverrides,
    desktopSettings,
    proxySnapshot,
    browserSnapshot,
    runtimeConfigSignature
  } = buildRuntimeSnapshotForCwd({
    cwd: params.cwd,
    connectorPoliciesFile: ctx.connectorPoliciesFile,
    settingsFile: ctx.settingsFile,
    mcpServersFile: ctx.mcpServersFile,
    hooksGlobalFile: ctx.hooksGlobalFile,
    userSkillsDir: ctx.userSkillsDir,
    piAgentHomeDir: ctx.piAgentHomeDir
  });
  const networkPolicy = resolveNetworkProfilePolicy(desktopSettings.system.networkProfile);
  if (!networkPolicy.allowCloudModels) {
    const targetProvider =
      params.model?.provider ??
      prevSessionModel?.provider ??
      readDefaultMainModel(params.cwd, ctx.piAgentHomeDir)?.provider;
    if (targetProvider) {
      const baseUrl = readUserProviderBaseUrls(ctx.piAgentHomeDir).get(targetProvider);
      if (!isLocalModelProvider({ provider: targetProvider, baseUrl })) {
        if (prevSessionModel) ctx.sessionModels.set(params.sessionId, prevSessionModel);
        else ctx.sessionModels.delete(params.sessionId);
        if (prevSessionThinking) ctx.sessionThinkingLevels.set(params.sessionId, prevSessionThinking);
        else ctx.sessionThinkingLevels.delete(params.sessionId);
        throw new Error(
          `[ERR_OFFLINE_PROFILE] Remote model provider "${targetProvider}" is blocked while system.networkProfile is 'offline'`
        );
      }
    }
  }
  const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;
  let waitedForAbort = false;
  const prevRuntime = ctx.runtimes.get(params.sessionId) ?? null;
  if (prevRuntime?.abortPromise) {
    waitedForAbort = true;
    await prevRuntime.abortPromise.catch(() => {
      // catch-ok: 等待在途 abort 收尾后再发起新请求，避免新消息误当成 steer 进入垂死回合
    });
  }
  const coordinatorCtx = ctx.getRuntimeCoordinatorContext();
  const ensureOpts = {
    sessionId: params.sessionId,
    cwd: params.cwd,
    sessionFile: params.sessionFile,
    backendKind,
    permissionMode: modeCheck.mode,
    executionEnv,
    sshHost: effectiveSshHost,
    connectorPolicySignature: policySnapshot.signature,
    connectorPoliciesJson: policySnapshot.json,
    projectEnvSignature: projectOverrides.envSignature,
    projectEnv: projectOverrides.env,
    proxySignature: proxySnapshot.signature,
    proxyConfig: proxySnapshot.config,
    browserConfigSignature: browserSnapshot.signature,
    browserConfigJson: browserSnapshot.json,
    runtimeConfigSignature,
    networkProfile: desktopSettings.system.networkProfile,
    model: params.model,
    thinkingLevel: params.thinkingLevel
  };
  let runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
  if (runtime.abortPromise) {
    waitedForAbort = true;
    await runtime.abortPromise.catch(() => {
      // catch-ok: 等待并发触发的 abort 收尾后再继续发送
    });
  }
  if (!runtime.backend.isAlive()) {
    runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
  }
  const reusedRuntime = prevRuntime !== null && runtime === prevRuntime;

  if (reusedRuntime && params.model?.provider && params.model?.modelId) {
    const targetLabel = `${params.model.provider}/${params.model.modelId}`;
    if (runtime.currentModelLabel !== targetLabel) {
      if (!runtime.backend.setModel) {
        if (prevSessionModel) {
          ctx.sessionModels.set(params.sessionId, prevSessionModel);
        } else {
          ctx.sessionModels.delete(params.sessionId);
        }
        const retained = runtime.currentModelLabel ?? "current model";
        ctx.emit({
          sessionId: params.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Backend (${runtime.backend.kind}) does not support live model switch to "${targetLabel}"; keeping ${retained}.`
        });
      } else {
        try {
          await runtime.backend.setModel(params.model.provider, params.model.modelId);
          runtime.currentModelLabel = targetLabel;
        } catch (err) {
          if (prevSessionModel) {
            ctx.sessionModels.set(params.sessionId, prevSessionModel);
          } else {
            ctx.sessionModels.delete(params.sessionId);
          }
          const reason = err instanceof Error ? err.message : String(err);
          const retained = runtime.currentModelLabel ?? "current model";
          ctx.emit({
            sessionId: params.sessionId,
            type: "system_notice",
            level: "warn",
            message: `Failed to switch model to "${targetLabel}" (${reason}); keeping ${retained}.`
          });
        }
      }
    }
  }
  if (
    reusedRuntime &&
    params.thinkingLevel &&
    runtime.thinkingLevel !== params.thinkingLevel
  ) {
    if (!runtime.backend.setThinkingLevel) {
      if (prevSessionThinking !== undefined) {
        ctx.sessionThinkingLevels.set(params.sessionId, prevSessionThinking);
      } else {
        ctx.sessionThinkingLevels.delete(params.sessionId);
      }
      const retained = runtime.thinkingLevel ?? "current thinking level";
      ctx.emit({
        sessionId: params.sessionId,
        type: "system_notice",
        level: "warn",
        message: `Backend (${runtime.backend.kind}) does not support live thinking level switch to "${params.thinkingLevel}"; keeping ${retained}.`
      });
    } else {
      try {
        const prevRuntimeThinking = runtime.thinkingLevel;
        const applied = await runtime.backend.setThinkingLevel(params.thinkingLevel);
        const actual =
          (typeof applied === "string" && applied.trim()) ||
          (runtime.thinkingLevel !== prevRuntimeThinking ? runtime.thinkingLevel : undefined) ||
          params.thinkingLevel;
        runtime.thinkingLevel = actual;
        ctx.sessionThinkingLevels.set(params.sessionId, actual);
      } catch (err) {
        if (prevSessionThinking !== undefined) {
          ctx.sessionThinkingLevels.set(params.sessionId, prevSessionThinking);
        } else {
          ctx.sessionThinkingLevels.delete(params.sessionId);
        }
        const reason = err instanceof Error ? err.message : String(err);
        const retained = runtime.thinkingLevel ?? "current thinking level";
        ctx.emit({
          sessionId: params.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Failed to set thinking level to "${params.thinkingLevel}" (${reason}); keeping ${retained}.`
        });
      }
    }
  }

  const outgoing = await composeAgentPromptMessage({
    nativeClient: ctx.nativeClient,
    cwd: params.cwd,
    message: params.message,
    permissionMode: modeCheck.mode,
    reviewComments: params.reviewComments,
    desktopSettings,
    projectOverrides,
    backendKind: runtime.backend.kind ?? backendKind
  });

  let streamingBehavior = waitedForAbort
    ? params.streamingBehavior === "followUp"
      ? "followUp"
      : undefined
    : params.streamingBehavior ?? (runtime.isRunning || runtime.inFlightPrompts > 0 ? "steer" : undefined);
  const rpcImages = sanitizePromptImages(params.images);
  let activeRuntime = runtime;
  activeRuntime.lastActiveAtMs = coordinatorCtx.nowMs();
  activeRuntime.inFlightPrompts += 1;
  try {
    let result: { disposition?: string };
    try {
      result = await activeRuntime.backend.prompt({
        message: outgoing,
        images: rpcImages.length > 0 ? rpcImages : undefined,
        streamingBehavior
      });
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (!streamingBehavior && /already processing|specify streamingBehavior/i.test(msg)) {
        streamingBehavior = "steer";
        activeRuntime.isRunning = true;
        result = await activeRuntime.backend.prompt({
          message: outgoing,
          images: rpcImages.length > 0 ? rpcImages : undefined,
          streamingBehavior
        });
      } else if (!activeRuntime.backend.isAlive()) {
        // 若插队打断超时回收了卡死子进程，透明重建运行态并重发一次
        activeRuntime.inFlightPrompts = Math.max(0, activeRuntime.inFlightPrompts - 1);
        activeRuntime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
        activeRuntime.lastActiveAtMs = coordinatorCtx.nowMs();
        activeRuntime.inFlightPrompts += 1;
        streamingBehavior = undefined;
        result = await activeRuntime.backend.prompt({
          message: outgoing,
          images: rpcImages.length > 0 ? rpcImages : undefined
        });
      } else {
        throw firstErr;
      }
    }
    return {
      accepted: true,
      disposition: result.disposition ?? "started"
    };
  } finally {
    activeRuntime.lastActiveAtMs = coordinatorCtx.nowMs();
    activeRuntime.inFlightPrompts = Math.max(0, activeRuntime.inFlightPrompts - 1);
    if (
      activeRuntime.pendingRestart &&
      !activeRuntime.isRunning &&
      activeRuntime.inFlightPrompts === 0
    ) {
      schedulePendingRestartTeardown(coordinatorCtx, activeRuntime);
    }
  }
}

export function getPendingApprovalsOperation(
  runtimes: Map<string, ManagedSessionRuntime>,
  cwd?: string
): ApprovalItem[] {
  const resolvedFilter = cwd ? path.resolve(cwd) : null;
  const seen = new Set<string>();
  const items: ApprovalItem[] = [];
  for (const runtime of runtimes.values()) {
    if (resolvedFilter && !isSameFsPath(runtime.cwd, resolvedFilter)) continue;
    for (const item of runtime.backend.getPendingApprovals?.() ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item.sessionId ? item : { ...item, sessionId: runtime.sessionId });
    }
  }
  return items;
}

export function listSessionApprovalRulesOperation(
  runtimes: Map<string, ManagedSessionRuntime>,
  sessionId?: string,
  cwd?: string
): SessionApprovalRuleItem[] {
  const cleanSessionId = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "";
  const resolvedFilter = !cleanSessionId && cwd && cwd.trim() ? path.resolve(cwd) : null;
  const targets = cleanSessionId
    ? [runtimes.get(cleanSessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
    : [...runtimes.values()];
  const rules: SessionApprovalRuleItem[] = [];
  const seen = new Set<string>();
  for (const runtime of targets) {
    if (resolvedFilter && !isSameFsPath(runtime.cwd, resolvedFilter)) continue;
    for (const rule of runtime.backend.listSessionApprovalRules?.() ?? []) {
      const key = `${runtime.sessionId}:${rule.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({ ...rule, sessionId: rule.sessionId ?? runtime.sessionId });
    }
  }
  return rules;
}

export async function revokeSessionApprovalRuleOperation(
  runtimes: Map<string, ManagedSessionRuntime>,
  params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
  }
): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
  const cleanSessionId =
    typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : "";
  const resolvedFilter =
    !cleanSessionId && params.cwd && params.cwd.trim() ? path.resolve(params.cwd) : null;
  const targetKey =
    (typeof params.id === "string" && params.id.trim() ? params.id.trim() : "") ||
    (typeof params.signature === "string" && params.signature.trim()
      ? params.signature.trim()
      : "") ||
    undefined;
  const targets = cleanSessionId
    ? [runtimes.get(cleanSessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
    : [...runtimes.values()];

  let removed = 0;
  for (const runtime of targets) {
    if (resolvedFilter && !isSameFsPath(runtime.cwd, resolvedFilter)) continue;
    if (typeof runtime.backend.revokeSessionApprovalRule === "function") {
      removed += Number(await runtime.backend.revokeSessionApprovalRule(targetKey)) || 0;
    }
  }
  return {
    ok: true,
    removed,
    rules: listSessionApprovalRulesOperation(runtimes, cleanSessionId || undefined, params.cwd)
  };
}
