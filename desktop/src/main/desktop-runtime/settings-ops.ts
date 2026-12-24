export { getCrossProjectMemoryOverview, updateCrossProjectMemorySettings, forgetCrossProjectMemoryEntity } from "../settings/cross-project-memory.js";
export {
  listRefineProposals,
  getRefineProposalDetail,
  createRefineProposal,
  editRefineProposal,
  verifyRefineProposal,
  scanRsiSignals,
  reviewRefineProposal,
  listSkillCandidatesOps,
  reviewSkillCandidateOps,
  retireSkillOps,
  getMemoryDreamStatusOps,
  rollbackMemoryDreamOps
} from "../settings/refine.js";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { runPiCliCompareTarget } from "../model-eval-service.js";
import { isLocalModelProvider, isLoopbackUrl, resolveNetworkProfilePolicy } from "../../shared/network-profile.js";
import type * as P from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import { readModelEndpoints, isOfflineModelAllowed } from "../model-endpoints.js";
import type { BrowserManager } from "../browser-manager.js";
import { purgePendingQueues } from "./pending-queues.js";
import {
  clearStorageTarget,
  deleteDesktopSkill,
  defaultEquaxisHomeDir,
  exportSettingsBundle,
  getPrivacyOverview,
  getStorageStats,
  getUsageSummary,
  importSettingsBundle,
  listDesktopSkills,
  listExtensionsAndProfile,
  readDesktopHooksConfig,
  readDesktopSettings,
  readMcpConfig,
  saveDesktopHooksConfig,
  saveMcpServers,
  updateDesktopSettings,
  updateExtensionsOrProfile,
  upsertDesktopSkill
} from "../desktop-settings.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { NativeClient } from "../native-client.js";
import {
  applyModelPreset,
  deleteModelProvider,
  getModelsConfigSnapshot,
  testModelProviderConnection,
  updateModelSlot,
  upsertModelProvider
} from "../model-config-service.js";
import {
  dispatchDesktopNotification,
  testDesktopNotification,
  type NotificationDispatchDeps,
  type NotificationTestTarget
} from "../notifications-service.js";
import { transcribeVoiceAudio, type VoiceSttDeps } from "../voice-stt-service.js";
import type { DesktopRuntimeOptions } from "./types.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export interface SettingsOpsContext {
  nativeClient: NativeClient;
  repoRoot: string;
  settingsFile: string;
  hooksGlobalFile: string;
  mcpServersFile: string;
  userSkillsDir: string;
  connectorPoliciesFile: string;
  piAgentHomeDir?: string;
  uiStateFile?: string;
  services: EquaxisServices;
  agentBridge: AgentBridge;
  browserManager: BrowserManager;
  workspaceAuth: WorkspaceAuthManager;
  onSettingsChanged?: (settings: P.DesktopSettings) => void;
  notificationDeps: NotificationDispatchDeps;
  voiceSttDeps?: VoiceSttDeps;
  voiceTranscribeImpl?: DesktopRuntimeOptions["voiceTranscribeImpl"];
}

export function getModelServiceOptions(ctx: SettingsOpsContext) {
  return {
    homeDir: ctx.piAgentHomeDir,
    repoRoot: ctx.repoRoot,
    settingsFile: ctx.settingsFile
  };
}

export function readCurrentSettings(settingsFile: string): P.DesktopSettings {
  return readDesktopSettings(settingsFile);
}

export function settingsUpdateOperation(
  ctx: SettingsOpsContext,
  params: { patch: P.DesktopSettingsPatch }
): P.DesktopSettings {
  const patch = params?.patch;
  if (patch?.cowork?.trustedFolders) {
    for (const folder of patch.cowork.trustedFolders) {
      const canonical = ctx.workspaceAuth.resolveCanonicalOrAbs(path.resolve(folder));
      if (path.dirname(canonical) === canonical) {
        throw new Error(`Refusing to trust filesystem root directory: ${folder}`);
      }
    }
  }
  const updated = updateDesktopSettings(patch, ctx.settingsFile);
  if (patch?.code?.recoverTextQueueOnReload === false) purgePendingQueues(ctx.settingsFile);
  ctx.workspaceAuth.authorizeCoworkFoldersFromSettings(updated);
  ctx.browserManager.syncFromSettings(updated);
  ctx.onSettingsChanged?.(updated);
  return updated;
}

export async function settingsExportOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; includeSessions?: boolean }
): Promise<P.SettingsExportBundle> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await exportSettingsBundle(cwd, {
    includeSessions: params.includeSessions,
    settingsFile: ctx.settingsFile,
    connectorPoliciesFile: ctx.connectorPoliciesFile,
    listSessionsImpl: async () => await ctx.agentBridge.sessionsList({ cwd })
  });
}

export function settingsImportOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; bundle: unknown }
): P.SettingsImportResult {
  ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const result = importSettingsBundle(params?.bundle, {
    settingsFile: ctx.settingsFile,
    connectorPoliciesFile: ctx.connectorPoliciesFile
  });
  ctx.workspaceAuth.authorizeCoworkFoldersFromSettings(result.importedSettings);
  if (!result.importedSettings.code.recoverTextQueueOnReload) purgePendingQueues(ctx.settingsFile);
  ctx.browserManager.syncFromSettings(result.importedSettings);
  ctx.onSettingsChanged?.(result.importedSettings);
  return result;
}

export async function settingsVoiceTranscribeOperation(
  ctx: SettingsOpsContext,
  params: P.VoiceTranscribeInput
): Promise<P.VoiceTranscribeResult> {
  const settings = readDesktopSettings(ctx.settingsFile);
  const voiceSettings = settings.voice!;
  if (ctx.voiceTranscribeImpl) {
    return await ctx.voiceTranscribeImpl(params, voiceSettings);
  }
  return await transcribeVoiceAudio(params, voiceSettings, ctx.voiceSttDeps);
}

export async function hooksGetOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string }
): Promise<P.HooksConfigData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return readDesktopHooksConfig(cwd, { globalHooksFile: ctx.hooksGlobalFile });
}

export async function hooksSaveOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; hooks: P.HookRuleRecord[]; scope?: P.HookRuleScope; clearLogs?: boolean }
): Promise<P.HooksConfigData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return saveDesktopHooksConfig(cwd, params.hooks, {
    scope: params.scope,
    globalHooksFile: ctx.hooksGlobalFile,
    clearLogs: Boolean(params.clearLogs)
  });
}

async function sandboxWriteConditions(client: NativeClient, cwd: string): Promise<P.PrivacyOverviewData["sandboxWriteConditions"]> {
  if (process.platform !== "win32") return undefined;
  try {
    const value = await client.request("sandbox.writeConditions", { cwd }, 1800);
    if (value === "ready" || value === "limited") return value;
  } catch {
    // catch-ok: older engines and missing binaries cannot verify the root permissions.
  }
  return "unknown";
}

export async function privacyOverviewOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; activeModel?: {provider: string; id: string} }
): Promise<P.PrivacyOverviewData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const [overview, conditions] = await Promise.all([
    getPrivacyOverview(cwd, ctx.services, { ...getModelServiceOptions(ctx), activeModel: params.activeModel }),
    sandboxWriteConditions(ctx.nativeClient, cwd)
  ]);
  return conditions ? { ...overview, sandboxWriteConditions: conditions } : overview;
}

export async function usageSummaryOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; days?: 7 | 30 | 90; scope?: "project" | "all" }
): Promise<P.UsageSummaryData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await getUsageSummary(cwd, params?.days, ctx.services, {
    scope: params.scope,
    uiStateFile: ctx.uiStateFile,
    repoRoot: ctx.repoRoot,
    piAgentHomeDir: ctx.piAgentHomeDir
  });
}

export async function storageStatsOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string }
): Promise<P.StorageStatsData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await getStorageStats(cwd, ctx.services, {
    settingsFile: ctx.settingsFile,
    userSkillsDir: ctx.userSkillsDir
  });
}

export async function storageClearCacheOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; target: "logs" | "cache" }
): Promise<P.StorageStatsData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await clearStorageTarget(cwd, params.target, ctx.services, {
    settingsFile: ctx.settingsFile,
    userSkillsDir: ctx.userSkillsDir
  });
}

export async function mcpServersGetOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string }
): Promise<P.McpConfigData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return readMcpConfig(cwd, ctx.mcpServersFile);
}

export async function mcpServersSaveOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; servers: P.McpServerEntry[]; rawJson?: string }
): Promise<P.McpConfigData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return saveMcpServers(cwd, params, ctx.mcpServersFile);
}

export async function skillsListOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string }
): Promise<P.SkillItem[]> {
  const rawCwd = String(params.cwd ?? "").trim();
  const cwd = rawCwd ? ctx.workspaceAuth.assertAuthorizedWorkspace(rawCwd) : "";
  return await listDesktopSkills(cwd, ctx.repoRoot, ctx.userSkillsDir);
}

export async function skillsUpsertOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; skill: P.SkillUpsertInput }
): Promise<P.SkillItem[]> {
  const rawCwd = String(params.cwd ?? "").trim();
  const cwd =
    params.skill?.scope === "project" || rawCwd
      ? ctx.workspaceAuth.assertAuthorizedWorkspace(rawCwd)
      : "";
  return await upsertDesktopSkill(cwd, params.skill, ctx.repoRoot, ctx.userSkillsDir);
}

export async function skillsDeleteOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string; filePath: string }
): Promise<P.SkillItem[]> {
  const rawCwd = String(params.cwd ?? "").trim();
  const cwd = rawCwd ? ctx.workspaceAuth.assertAuthorizedWorkspace(rawCwd) : "";
  return await deleteDesktopSkill(cwd, params.filePath, ctx.repoRoot, ctx.userSkillsDir);
}

export async function extensionsListOperation(
  ctx: SettingsOpsContext,
  params: { cwd: string }
): Promise<P.ExtensionsListData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await listExtensionsAndProfile(cwd, ctx.services, { repoRoot: ctx.repoRoot });
}

export async function extensionsUpdateOperation(
  ctx: SettingsOpsContext,
  params: {
    cwd: string;
    profile?: "raw" | "minimal" | "full";
    extensionId?: string;
    enabled?: boolean;
  }
): Promise<P.ExtensionsListData> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await updateExtensionsOrProfile(cwd, params, ctx.services, { repoRoot: ctx.repoRoot });
}

function resolveModelsWorkspaceCwd(ctx: SettingsOpsContext, rawCwd?: string): string {
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (trimmed) {
    return ctx.workspaceAuth.assertAuthorizedWorkspace(trimmed);
  }
  const active = ctx.workspaceAuth.getActiveWorkspaceCwd().trim();
  if (active) return active;
  return ctx.piAgentHomeDir ? path.resolve(ctx.piAgentHomeDir) : ctx.repoRoot;
}

export async function modelsConfigGetOperation(
  ctx: SettingsOpsContext,
  params: { cwd?: string }
): Promise<P.ModelsConfigSnapshot> {
  const cwd = resolveModelsWorkspaceCwd(ctx, params?.cwd);
  return await getModelsConfigSnapshot(cwd, getModelServiceOptions(ctx));
}

export async function modelsProviderUpsertOperation(
  ctx: SettingsOpsContext,
  params: { cwd?: string; provider: P.ModelProviderUpsertInput }
): Promise<P.ModelsConfigSnapshot> {
  const cwd = resolveModelsWorkspaceCwd(ctx, params?.cwd);
  const snapshot = await upsertModelProvider(cwd, params.provider, getModelServiceOptions(ctx));
  ctx.agentBridge.invalidateIdleRuntimes?.();
  return snapshot;
}

export async function modelsProviderDeleteOperation(
  ctx: SettingsOpsContext,
  params: { cwd?: string; providerId: string }
): Promise<P.ModelsConfigSnapshot> {
  const cwd = resolveModelsWorkspaceCwd(ctx, params?.cwd);
  const snapshot = await deleteModelProvider(cwd, params.providerId, getModelServiceOptions(ctx));
  ctx.agentBridge.invalidateIdleRuntimes?.();
  return snapshot;
}

export async function modelsSlotUpdateOperation(
  ctx: SettingsOpsContext,
  params: P.ModelSlotUpdateInput & { cwd?: string; preset?: P.ModelAssignment[] }
): Promise<P.ModelsConfigSnapshot> {
  if (params.reviewRule !== undefined && params.preset) {
    throw new Error("Project presets cannot change personal review rules.");
  }
  const hasExplicitCwd = typeof params?.cwd === "string" && params.cwd.trim().length > 0;
  const personalSlot = params.slotId === "main" || params.slotId === "critic" || params.slotId === "challenge";
  if (!hasExplicitCwd && (!personalSlot || params.scope === "project" || params.preset)) {
    throw new Error(`Missing workspace cwd for project-scoped slot "${params.slotId}"`);
  }
  const cwd = resolveModelsWorkspaceCwd(ctx, params?.cwd);
  const snapshot = params.preset
    ? await applyModelPreset(cwd, params.preset, getModelServiceOptions(ctx))
    : await updateModelSlot(cwd, params, getModelServiceOptions(ctx));
  ctx.agentBridge.invalidateIdleRuntimes?.();
  return snapshot;
}

export async function modelsProviderTestOperation(
  ctx: SettingsOpsContext,
  params: P.ModelConnectionTestInput
): Promise<P.ModelConnectionTestResult> {
  const networkProfile = readDesktopSettings(ctx.settingsFile).system.networkProfile ?? "online";
  if (params.replyCheck) {
    const cwd = resolveModelsWorkspaceCwd(ctx, params.replyCheck.cwd);
    const snapshot = await getModelsConfigSnapshot(cwd, getModelServiceOptions(ctx));
    const selected = snapshot.availableModels.find(m =>
      m.provider === params.providerId && m.id === params.replyCheck?.model);
    if (!selected) throw new Error("Select a configured model first");
    const base = { endpoint: selected.provider, discoveredModels: [], message: "" };
    if (!resolveNetworkProfilePolicy(networkProfile).allowCloudModels &&
        !isOfflineModelAllowed(selected.provider, selected.id, readModelEndpoints(ctx.piAgentHomeDir))) {
      return { ...base, ok: false, latencyMs: 0, reply: { reason: "offline" } };
    }
    const nonce = randomBytes(5).toString("hex");
    const result = await runPiCliCompareTarget({
      cwd, repoRoot: ctx.repoRoot, piAgentHomeDir: ctx.piAgentHomeDir,
      target: { provider: selected.provider, model: selected.id, thinkingLevels: selected.thinkingLevels },
      systemPrompt: "Return only the supplied verification code, preserving its exact characters.",
      prompt: nonce, timeoutMs: 45000
    });
    const ok = result.ok === true && result.output.trim().includes(nonce);
    const reason = /401|403|credential|api.key|unauthorized/i.test(result.error ?? "") ? "auth"
      : /timed? out|timeout/i.test(result.error ?? "") ? "timeout" : "other";
    return { ...base, ok, latencyMs: result.totalMs ?? 0, reply: {
      firstMs: result.ttftMs, outputTokens: result.outputTokens, reason: ok ? undefined : reason
    } };
  }
  const resolvedBaseUrl =
    params.baseUrl?.trim() ||
    (params.providerId ? readModelEndpoints(ctx.piAgentHomeDir).resolve(params.providerId).baseUrl : undefined);
  if (
    !resolveNetworkProfilePolicy(networkProfile).allowCloudModels &&
    !(resolvedBaseUrl ? isLoopbackUrl(resolvedBaseUrl) : isLocalModelProvider(params.providerId))
  ) {
    return {
      ok: false,
      latencyMs: 0,
      endpoint: resolvedBaseUrl ?? params.providerId ?? "remote",
      discoveredModels: [],
      message: "[ERR_OFFLINE_PROFILE] Remote model provider connection test blocked while system.networkProfile is 'offline'"
    };
  }
  return await testModelProviderConnection(params, getModelServiceOptions(ctx));
}

export async function notificationsDispatchOperation(
  ctx: SettingsOpsContext,
  params: P.NotificationDispatchInput
): Promise<P.NotificationDispatchResult> {
  const settings = readDesktopSettings(ctx.settingsFile);
  return await dispatchDesktopNotification(params, settings, ctx.notificationDeps);
}

export async function notificationsTestOperation(
  ctx: SettingsOpsContext,
  params?: { channel?: NotificationTestTarget }
): Promise<P.NotificationDispatchResult> {
  const settings = readDesktopSettings(ctx.settingsFile);
  return await testDesktopNotification(params?.channel ?? "all", settings, ctx.notificationDeps);
}

/** 校验并导出诊断压缩包到受权工作区或诊断目录 */
export async function diagnosticsExportBundleOperation(
  ctx: SettingsOpsContext,
  params: P.DiagnosticBundleExportInput | undefined,
  extra: { desktopRoot: string; startupTrace: P.StartupTraceSnapshot }
): Promise<P.DiagnosticBundleExportResult> {
  const cwd = params?.cwd ? ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd) : undefined;
  const settingsDiagDir = path.join(path.dirname(path.resolve(ctx.settingsFile)), "diagnostics");
  const defaultDiagDir = path.join(defaultEquaxisHomeDir(), "diagnostics");
  const allowedOutputRoots = [
    ...ctx.workspaceAuth.getAuthorizedWorkspaceRoots(),
    defaultDiagDir,
    settingsDiagDir
  ];
  const { exportDiagnosticBundle } = await import("../diagnostics-bundle.js");
  return await exportDiagnosticBundle({
    outputDir: params?.outputDir,
    cwd,
    repoRoot: ctx.repoRoot,
    desktopRoot: extra.desktopRoot,
    settingsPath: ctx.settingsFile,
    allowedOutputRoots,
    startupTrace: extra.startupTrace
  });
}
