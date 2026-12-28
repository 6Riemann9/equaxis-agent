import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import { resolveNetworkProfilePolicy } from "../../shared/network-profile.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import {
  formatUnsupportedImageModelError,
  isExplicitTextOnlyModel,
  type AgentStreamEvent,
  type ApprovalItem,
  type ExecutionEnv,
  type InlineReviewComment,
  type PermissionMode,
  type PromptImageAttachment,
  type SessionApprovalRuleItem
} from "../../shared/protocol.js";
import type { AgentBackendKind } from "../agent-backend.js";
import { isVaultEncryptedProvider } from "../credential-vault.js";
import { readDesktopSettings } from "../desktop-settings.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { HubDaemonClientError, type HubDaemonClient } from "../hub-daemon-client.js";
import type { NativeClient } from "../native-client.js";
import { validatePermissionModeChange } from "../permission-modes.js";
import { collectAllowedVaultProviders, readDefaultMainModel } from "../project-model-guard.js";
import { resolvePiAgentDir } from "../settings/shared.js";
import { assertOfflineModels } from "../model-endpoints.js";
import { resolveModelInputModalities } from "../model-config-service.js";
import {
  buildRuntimeSnapshotForCwd,
  validateExecutionEnv,
  validateSshHost
} from "./config-signature.js";
import { sanitizePromptImages } from "./message-mapper.js";
import { isExistingDirectory } from "../pi-rpc-transport.js";
import {
  ensureRuntimeOperation,
  schedulePendingRestartTeardown,
  type RuntimeCoordinatorContext
} from "./runtime-coordinator.js";
import {
  buildUserPreferencesBlock,
  composeAgentPromptMessage,
  extractLatestInjectedPreferencesBlock
} from "./session-helpers.js";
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
        } else if (runtime.isRunning || runtime.inFlightPrompts > 0 || runtime.preparingPrompts > 0) {
          runtime.pendingRestart = true;
        }
      } else {
        runtime.permissionModeSynced = false;
        if (runtime.isRunning || runtime.inFlightPrompts > 0 || runtime.preparingPrompts > 0) {
          runtime.pendingRestart = true;
        }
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
    sessionAbortEpochs?: Map<string, number>;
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
): Promise<{ accepted: boolean; disposition?: string; error?: string }> {
  const abortEpochAtStart = ctx.sessionAbortEpochs?.get(params.sessionId) ?? 0;
  const isAbortedDuringPrepare = () =>
    (ctx.sessionAbortEpochs?.get(params.sessionId) ?? 0) !== abortEpochAtStart;
  const executionEnv =
    params.executionEnv !== undefined
      ? validateExecutionEnv(params.executionEnv)
      : (ctx.sessionExecutionEnvs.get(params.sessionId) ?? "local");
  const sshHost =
    params.sshHost !== undefined
      ? validateSshHost(params.sshHost)
      : ctx.sessionSshHosts.get(params.sessionId);

  const resolvedCwd = path.resolve(params.cwd);
  if (executionEnv !== "ssh" && !isExistingDirectory(resolvedCwd)) {
    throw new Error(
      `workspace_unavailable: Workspace directory does not exist or is unavailable: ${resolvedCwd}`
    );
  }

  const prevSessionModel = ctx.sessionModels.get(params.sessionId);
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
  const rpcImages = sanitizePromptImages(params.images);
  if (!networkPolicy.allowCloudModels) {
    const target = params.model ?? prevSessionModel;
    const main = target ? null : readDefaultMainModel(params.cwd, ctx.piAgentHomeDir);
    assertOfflineModels([{
      provider: target?.provider ?? main?.provider ?? "",
      model: target?.modelId ?? main?.id ?? ""
    }], ctx.piAgentHomeDir);
  }

  // 在拉起 Pi 子进程或发起上游请求前 fail-closed 拦截向纯文本模型发送图片附件，避免静默剥离浪费 Token
  if (rpcImages.length > 0) {
    const target = params.model ?? prevSessionModel;
    const main = target ? null : readDefaultMainModel(params.cwd, ctx.piAgentHomeDir);
    let targetProvider = target?.provider ?? main?.provider ?? "";
    let targetModelId = target?.modelId ?? main?.id ?? "";
    if (!targetProvider || !targetModelId) {
      const existingLabel = ctx.runtimes.get(params.sessionId)?.currentModelLabel;
      const slashIdx = existingLabel ? existingLabel.indexOf("/") : -1;
      if (slashIdx > 0) {
        targetProvider = existingLabel!.slice(0, slashIdx);
        targetModelId = existingLabel!.slice(slashIdx + 1);
      }
    }
    const targetInput =
      targetProvider && targetModelId
        ? resolveModelInputModalities(targetProvider, targetModelId, ctx.piAgentHomeDir)
        : undefined;
    if (isExplicitTextOnlyModel(targetInput)) {
      const msg = formatUnsupportedImageModelError(targetProvider, targetModelId);
      return { accepted: false, error: msg, disposition: msg };
    }
  }

  const modeCheck = await ctx.setPermissionMode({
    sessionId: params.sessionId,
    cwd: params.cwd,
    mode: params.permissionMode
  });
  if (!modeCheck.ok) {
    throw new Error(modeCheck.reason ?? `Permission mode "${params.permissionMode}" is denied`);
  }
  if (isAbortedDuringPrepare()) {
    return { accepted: true, disposition: "aborted" };
  }

  if (params.backendKind) {
    ctx.sessionBackendKinds.set(params.sessionId, params.backendKind);
  }
  const backendKind = params.backendKind ?? ctx.getSessionBackendKind(params.sessionId);

  ctx.sessionExecutionEnvs.set(params.sessionId, executionEnv);
  if (sshHost !== undefined || params.sshHost !== undefined) {
    ctx.sessionSshHosts.set(params.sessionId, sshHost);
  }

  const prevSessionThinking = ctx.sessionThinkingLevels.get(params.sessionId);
  const restoreSelection = () => {
    if (ctx.sessionModels.get(params.sessionId) === params.model) {
      if (prevSessionModel) ctx.sessionModels.set(params.sessionId, prevSessionModel);
      else ctx.sessionModels.delete(params.sessionId);
    }
    if (params.thinkingLevel && ctx.sessionThinkingLevels.get(params.sessionId) === params.thinkingLevel) {
      if (prevSessionThinking) ctx.sessionThinkingLevels.set(params.sessionId, prevSessionThinking);
      else ctx.sessionThinkingLevels.delete(params.sessionId);
    }
  };
  if (params.model?.provider && params.model?.modelId) {
    ctx.sessionModels.set(params.sessionId, params.model);
  }
  if (params.thinkingLevel) {
    ctx.sessionThinkingLevels.set(params.sessionId, params.thinkingLevel);
  }

  const allowedVaultProviders = collectAllowedVaultProviders({
    cwd: params.cwd,
    piAgentHomeDir: ctx.piAgentHomeDir,
    settingsFile: ctx.settingsFile,
    sessionProvider: prevSessionModel?.provider,
    requestedProvider: params.model?.provider,
    fallbackProvider: desktopSettings.code.fallbackProvider
  });
  const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;
  let waitedForAbort = false;
  const prevRuntime = ctx.runtimes.get(params.sessionId) ?? null;
  if (prevRuntime?.abortPromise) {
    waitedForAbort = true;
    await prevRuntime.abortPromise.catch(() => {
      // catch-ok: 等待在途 abort 收尾后再发起新请求，避免新消息误当成 steer 进入垂死回合
    });
    if (isAbortedDuringPrepare()) {
      restoreSelection();
      return { accepted: true, disposition: "aborted" };
    }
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
    thinkingLevel: params.thinkingLevel,
    allowedVaultProviders
  };
  let runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
  if (isAbortedDuringPrepare()) {
    restoreSelection();
    return { accepted: true, disposition: "aborted" };
  }
  if (runtime.abortPromise) {
    waitedForAbort = true;
    await runtime.abortPromise.catch(() => {
      // catch-ok: 等待并发触发的 abort 收尾后再继续发送
    });
    if (isAbortedDuringPrepare()) {
      restoreSelection();
      return { accepted: true, disposition: "aborted" };
    }
    const latestRuntime = ctx.runtimes.get(params.sessionId);
    if (latestRuntime && latestRuntime !== runtime && latestRuntime.backend.isAlive()) {
      runtime = latestRuntime;
    } else if (!runtime.backend.isAlive() || ctx.runtimes.get(params.sessionId) !== runtime) {
      runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
    }
  } else if (!runtime.backend.isAlive()) {
    runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
  }
  if (isAbortedDuringPrepare()) {
    restoreSelection();
    return { accepted: true, disposition: "aborted" };
  }

  let reusedRuntime = prevRuntime !== null && runtime === prevRuntime;
  if (
    params.model?.provider &&
    runtime.injectedVaultProviders &&
    !runtime.injectedVaultProviders.has(params.model.provider)
  ) {
    const authJsonPath = path.join(resolvePiAgentDir(ctx.piAgentHomeDir), "auth.json");
    if (isVaultEncryptedProvider(params.model.provider, authJsonPath)) {
      if (!runtime.isRunning && runtime.inFlightPrompts === 0 && runtime.preparingPrompts === 0) {
        runtime.pendingRestart = true;
        runtime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
        reusedRuntime = false;
        if (isAbortedDuringPrepare()) {
          restoreSelection();
          return { accepted: true, disposition: "aborted" };
        }
      } else {
        if (!runtime.pendingRestart) {
          runtime.pendingRestart = true;
          ctx.emit({
            sessionId: params.sessionId,
            type: "system_notice",
            level: "info",
            message: `Requested vault-encrypted provider "${params.model.provider}" while turn is running; runtime will restart with updated credentials after the turn completes.`
          });
        }
        restoreSelection();
        throw new Error("Model credentials changed during a running turn. Retry after the turn finishes.");
      }
    }
  }

  // 提前在 live setModel / setThinkingLevel 与 composeAgentPromptMessage 前持有准备期租约，防止并发空闲清理或配置刷新误杀运行态
  runtime.preparingPrompts += 1;
  runtime.lastActiveAtMs = coordinatorCtx.nowMs();
  let preparingTarget: ManagedSessionRuntime | null = runtime;
  let activeRuntime = runtime;
  let inFlightIncremented = false;
  try {
    if (params.model?.provider && params.model?.modelId) {
      const targetLabel = `${params.model.provider}/${params.model.modelId}`;
      const needModelSync =
        (reusedRuntime && runtime.currentModelLabel !== targetLabel) ||
        (prevRuntime === null &&
          runtime.currentModelLabel !== undefined &&
          runtime.currentModelLabel !== targetLabel);
      if (needModelSync) {
        if (!runtime.backend.setModel) {
          restoreSelection();
          const retained = runtime.currentModelLabel ?? "current model";
          ctx.emit({
            sessionId: params.sessionId,
            type: "system_notice",
            level: "warn",
            message: `Backend (${runtime.backend.kind}) does not support live model switch to "${targetLabel}"; keeping ${retained}.`
          });
          throw new Error("Model switch unavailable. Message was not sent.");
        } else {
          try {
            await runtime.backend.setModel(params.model.provider, params.model.modelId);
            runtime.currentModelLabel = targetLabel;
          } catch (err) {
            restoreSelection();
            const reason = err instanceof Error ? err.message : String(err);
            const retained = runtime.currentModelLabel ?? "current model";
            ctx.emit({
              sessionId: params.sessionId,
              type: "system_notice",
              level: "warn",
              message: `Failed to switch model to "${targetLabel}" (${reason}); keeping ${retained}.`
            });
            throw new Error("Model switch failed. Message was not sent.");
          }
        }
      }
    }
    if (
      params.thinkingLevel &&
      ((reusedRuntime && runtime.thinkingLevel !== params.thinkingLevel) ||
        (prevRuntime === null &&
          runtime.thinkingLevel !== undefined &&
          runtime.thinkingLevel !== params.thinkingLevel))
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
    if (runtime.lastInjectedPreferencesBlock === undefined) {
      const hydratedPref = extractLatestInjectedPreferencesBlock(
        params.sessionFile ?? runtime.sessionFile
      );
      runtime.lastInjectedPreferencesBlock = hydratedPref ?? "";
    }
    const nextPrefBlock = buildUserPreferencesBlock({
      desktopSettings,
      projectOverrides
    });
    const outgoing = await composeAgentPromptMessage({
      nativeClient: ctx.nativeClient,
      cwd: params.cwd,
      message: params.message,
      permissionMode: modeCheck.mode,
      reviewComments: params.reviewComments,
      desktopSettings,
      projectOverrides,
      backendKind: runtime.backend.kind ?? backendKind,
      lastInjectedPreferencesBlock: runtime.lastInjectedPreferencesBlock
    });
    if (isAbortedDuringPrepare()) {
      restoreSelection();
      return { accepted: true, disposition: "aborted" };
    }

    let streamingBehavior = waitedForAbort
      ? params.streamingBehavior === "followUp"
        ? "followUp"
        : undefined
      : params.streamingBehavior ?? (runtime.isRunning || runtime.inFlightPrompts > 0 ? "steer" : undefined);
    activeRuntime.lastActiveAtMs = coordinatorCtx.nowMs();
    activeRuntime.inFlightPrompts += 1;
    inFlightIncremented = true;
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
        const prevRunning = activeRuntime.isRunning;
        activeRuntime.isRunning = true;
        try {
          result = await activeRuntime.backend.prompt({
            message: outgoing,
            images: rpcImages.length > 0 ? rpcImages : undefined,
            streamingBehavior
          });
        } catch (retryErr) {
          if (activeRuntime.inFlightPrompts <= 1) {
            activeRuntime.isRunning = prevRunning;
          }
          throw retryErr;
        }
      } else if (!activeRuntime.backend.isAlive()) {
        // 进程中断/回收后仅恢复可用后台运行态，严禁自动重发在途状态不确定的 prompt
        if (inFlightIncremented) {
          activeRuntime.inFlightPrompts = Math.max(0, activeRuntime.inFlightPrompts - 1);
          inFlightIncremented = false;
        }
        if (preparingTarget) {
          preparingTarget.preparingPrompts = Math.max(0, preparingTarget.preparingPrompts - 1);
          preparingTarget = null;
        }
        activeRuntime = await ensureRuntimeOperation(coordinatorCtx, ensureOpts);
        if (isAbortedDuringPrepare()) {
          restoreSelection();
          return { accepted: true, disposition: "aborted" };
        }
        throw new Error(
          `发送期间后台进程已中断或回收（${msg}），请求是否已发出不确定；已重置会话进程为可用状态，为避免重复派单或重复扣费未自动重发，请检查上下文后再决定是否手动重试。`
        );
      } else {
        throw firstErr;
      }
    }
    activeRuntime.lastInjectedPreferencesBlock = nextPrefBlock;
    return {
      accepted: true,
      disposition: result.disposition ?? "started"
    };
  } finally {
    activeRuntime.lastActiveAtMs = coordinatorCtx.nowMs();
    if (preparingTarget) {
      preparingTarget.preparingPrompts = Math.max(0, preparingTarget.preparingPrompts - 1);
    }
    if (inFlightIncremented) {
      activeRuntime.inFlightPrompts = Math.max(0, activeRuntime.inFlightPrompts - 1);
    }
    if (
      activeRuntime.pendingRestart &&
      !activeRuntime.isRunning &&
      activeRuntime.inFlightPrompts === 0 &&
      activeRuntime.preparingPrompts === 0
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
      const compositeKey = `${runtime.sessionId}::${item.id}`;
      if (seen.has(compositeKey)) continue;
      seen.add(compositeKey);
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

/** 判断异常是否仅为远端 Hub 未启动或目标会话不存在导致的预期未命中 */
function isMissingHubOrSessionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (e.status === 404 || e.statusCode === 404) return true;
  const code =
    typeof e.code === "string"
      ? e.code
      : typeof e.cause?.code === "string"
        ? e.cause.code
        : "";
  return (
    code === "ENO_ACTIVE_HUB" ||
    code === "ENOTRUNNING" ||
    code === "ENOTALIVE" ||
    code === "ECONNREFUSED" ||
    code === "ENOENT"
  );
}

/** 对外日志或重抛异常中的凭据片段做全量脱敏 */
function formatRedactedErrorMessage(err: unknown): string {
  return redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
}

/** 构造脱敏后的重抛错误对象，保留原有错误类型与状态码/错误码字段 */
function redactErrorForRethrow(err: unknown, redacted: string): unknown {
  if (err instanceof HubDaemonClientError) {
    return err.message === redacted ? err : new HubDaemonClientError(redacted, err.code, err.status);
  }
  if (err instanceof Error) {
    if (err.message === redacted) return err;
    const nextErr = new Error(redacted) as Error & {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    nextErr.name = err.name;
    const src = err as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
    if (src.code !== undefined) nextErr.code = src.code;
    if (src.status !== undefined) nextErr.status = src.status;
    if (src.statusCode !== undefined) nextErr.statusCode = src.statusCode;
    return nextErr;
  }
  return err;
}

export async function listSessionApprovalRulesAsyncOperation(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
    hasHubClient: () => boolean;
    getOrCreateHubClient: () => HubDaemonClient;
  },
  sessionId?: string,
  cwd?: string
): Promise<SessionApprovalRuleItem[]> {
  const rules = listSessionApprovalRulesOperation(ctx.runtimes, sessionId, cwd);
  const seen = new Set(rules.map((r) => `${r.sessionId ?? ""}::${r.id}`));
  const hubCfg = ctx.resolveManagedHubConfig();
  if (hubCfg.enabled || ctx.hasHubClient()) {
    try {
      const client = ctx.getOrCreateHubClient();
      if (ctx.hasHubClient() || (await client.isRunning())) {
        const remoteRules = await client.listApprovalRules({ sessionId, cwd });
        for (const r of remoteRules) {
          const key = `${r.sessionId ?? ""}::${r.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            rules.push(r);
          }
        }
      }
    } catch (err) {
      // Hub 未运行或会话未匹配时静默回退本地活跃 runtime 规则列表；其余故障记录脱敏告警
      if (!isMissingHubOrSessionError(err)) {
        console.warn(
          `[Equaxis AgentBridge] listApprovalRules failed on Hub daemon: ${formatRedactedErrorMessage(err)}`
        );
      }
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
  },
  hubCtx?: {
    resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
    hasHubClient: () => boolean;
    getOrCreateHubClient: () => HubDaemonClient;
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
  let revokedViaHubBackend = false;
  for (const runtime of targets) {
    if (resolvedFilter && !isSameFsPath(runtime.cwd, resolvedFilter)) continue;
    if (typeof runtime.backend.revokeSessionApprovalRule === "function") {
      const count = Number(await runtime.backend.revokeSessionApprovalRule(targetKey)) || 0;
      removed += count;
      if (runtime.backendKind === "hub") revokedViaHubBackend = true;
    }
  }

  if (hubCtx && !revokedViaHubBackend) {
    const hubCfg = hubCtx.resolveManagedHubConfig();
    if (hubCfg.enabled || hubCtx.hasHubClient()) {
      try {
        const client = hubCtx.getOrCreateHubClient();
        if (hubCtx.hasHubClient() || (await client.isRunning())) {
          const remote = await client.revokeApprovalRule({
            ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
            ...(resolvedFilter ? { cwd: resolvedFilter } : {}),
            ...(params.id ? { id: params.id } : {}),
            ...(params.signature ? { signature: params.signature } : {}),
            ...(targetKey ? { idOrSignature: targetKey } : {})
          });
          removed += Number(remote.removed ?? 0);
        }
      } catch (err) {
        if (!isMissingHubOrSessionError(err)) {
          const redacted = formatRedactedErrorMessage(err);
          console.warn(`[Equaxis AgentBridge] revokeApprovalRule failed on Hub daemon: ${redacted}`);
          throw redactErrorForRethrow(err, redacted);
        }
      }
    }
  }

  const remainingRules = hubCtx
    ? await listSessionApprovalRulesAsyncOperation(
        { runtimes, ...hubCtx },
        cleanSessionId || undefined,
        params.cwd
      )
    : listSessionApprovalRulesOperation(runtimes, cleanSessionId || undefined, params.cwd);
  return {
    ok: true,
    removed,
    rules: remainingRules
  };
}
