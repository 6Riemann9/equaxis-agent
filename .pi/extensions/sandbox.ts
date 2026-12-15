import path from "node:path";
import type { BashOperations, ExtensionAPI, ExtensionContext, PowerShellOperations } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createPowerShellToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalResolvedEvent,
  createSandboxEscalationEvent,
  encodeStructuredApprovalStatus
} from "#protocol/approval-events";
import { isUnrestrictedPermissionMode } from "#protocol/permission";
import { createSandboxSpec, summarizeShellExecution } from "#protocol/sandbox-spec";
import {
  buildWindowsSandboxBashToolMetadata,
  createSandboxSession,
  generateWindowsSandboxUserSetupScript,
  listSshHosts,
  normalizeTunFakeIpMode,
  resolveDefaultPowerShell
} from "#sandbox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export function resolveExternalApprovalPaths(
  config: { reliability?: { approval?: { externalEditPolicy?: string; externalEditRoots?: unknown[] } } } | undefined,
  baseCwd: string
): { writable: string[]; readOnly: string[] } {
  const approval = config?.reliability?.approval;
  const externalPolicy = String(approval?.externalEditPolicy ?? "prompt").trim().toLowerCase();
  if (externalPolicy === "deny") {
    return { writable: [], readOnly: [] };
  }
  const rawRoots = Array.isArray(approval?.externalEditRoots) ? approval.externalEditRoots : [];
  const resolvedRoots: string[] = [];
  for (const raw of rawRoots) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const abs = trimmed === "<workspace>" ? path.resolve(baseCwd) : path.resolve(baseCwd, trimmed);
    if (!resolvedRoots.includes(abs)) resolvedRoots.push(abs);
  }
  if (externalPolicy === "auto") {
    return { writable: resolvedRoots, readOnly: [] };
  }
  return { writable: [], readOnly: resolvedRoots };
}

interface SandboxConfigShape {
  enabled?: boolean;
  defaultTier?: string;
  fallbackAllowed?: boolean;
  timeoutMs?: number;
  outputIdleTimeoutMs?: number;
  network?: {
    policy?: string;
    allowedHosts?: string[];
    allowTunFakeIp?: "dns" | "off" | "all" | boolean;
  };
  escalation?: {
    mode?: "prompt" | "deny";
    rememberApprovedHosts?: boolean;
    timeoutMs?: number;
  };
  windows?: {
    engine?: "auto" | "restricted-token" | "elevated-user" | "fallback";
    elevatedUser?: string;
    cleanupAclOnExit?: boolean;
    maxProcesses?: number;
    maxMemoryMb?: number;
  };
  container?: {
    image?: string;
    reuseSession?: boolean;
    memoryMb?: number;
    pidsLimit?: number;
  };
  ssh?: {
    host?: string;
    remoteCwd?: string;
    connectTimeoutSec?: number;
    controlPersistSec?: number;
  };
}

/**
 * Equaxis Sandbox 主执行面扩展：通过 Pi 1.3.0 原生 BashOperations / PowerShellOperations
 * 将主会话命令纳入 5 层隔离与域名白名单过滤代理，并闭环 Sandbox-first 提权审批。
 */
export default function equaxisSandbox(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "sandbox",
    pi
  });

  let session: ReturnType<typeof createSandboxSession> | null = null;
  let tierOverride: string | null = null;
  let networkOverride: string | null = null;
  let latestCtx: ExtensionContext | null = null;

  function sandboxCfg(): SandboxConfigShape {
    return (services.config?.sandbox ?? {}) as SandboxConfigShape;
  }

  function mergeUniquePaths(base: string[], extra: string[]): string[] {
    const out: string[] = [];
    for (const item of [...base, ...extra]) {
      const clean = String(item ?? "").trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }

  function resolveConfiguredFakeIpMode(): "dns" | boolean {
    const rawEnv = process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
    if (typeof rawEnv === "string" && rawEnv.trim() !== "") {
      return normalizeTunFakeIpMode(rawEnv);
    }
    return normalizeTunFakeIpMode(sandboxCfg().network?.allowTunFakeIp ?? "dns");
  }

  function ensureSession(cwd?: string) {
    if (cwd) services.configure(cwd);
    if (!session) {
      const cfg = sandboxCfg();
      session = createSandboxSession({
        cwd: services.cwd,
        projectRoot: services.cwd,
        repoRoot: REPO_ROOT,
        allowedHosts: cfg.network?.allowedHosts ?? [],
        allowTunFakeIp: resolveConfiguredFakeIpMode(),
        elevatedUser: cfg.windows?.elevatedUser ?? "equaxis-sandbox"
      });
    }
    return session;
  }

  function resolveSpec(cwd: string) {
    services.configure(cwd);
    const cfg = sandboxCfg();
    const enabled = cfg.enabled !== false;
    const protectPaths = Array.isArray(services.config?.reliability?.protectPaths)
      ? services.config.reliability.protectPaths
      : [".env", ".git/", "*.pem", "*.key"];

    const rawExecEnv = !tierOverride ? process.env.EQUAXIS_DESKTOP_EXECUTION_ENV?.trim().toLowerCase() : "";
    const isZenMode = isUnrestrictedPermissionMode(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE);
    const externalPaths = resolveExternalApprovalPaths(services.config, services.cwd);
    const swarmProjectRootRaw = process.env.EQUAXIS_SWARM_PROJECT_ROOT?.trim();
    const swarmReadOnlyExtras: string[] = [];
    if (swarmProjectRootRaw) {
      const resolvedSwarmRoot = path.resolve(swarmProjectRootRaw);
      if (resolvedSwarmRoot !== path.resolve(services.cwd)) {
        // Worktree Worker 经由 junction/symlink 复用主仓 node_modules 或参考主仓代码时，赋予只读访问权
        swarmReadOnlyExtras.push(resolvedSwarmRoot);
      }
    }
    const writablePaths = mergeUniquePaths([cwd], externalPaths.writable);
    const readOnlyPaths = mergeUniquePaths([services.cwd], [...externalPaths.readOnly, ...swarmReadOnlyExtras]);

    const defaultTimeoutMs =
      typeof cfg.timeoutMs === "number" && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
        ? Math.floor(cfg.timeoutMs)
        : 300_000;
    const defaultOutputIdleTimeoutMs =
      typeof cfg.outputIdleTimeoutMs === "number" && Number.isFinite(cfg.outputIdleTimeoutMs) && cfg.outputIdleTimeoutMs >= 0
        ? Math.floor(cfg.outputIdleTimeoutMs)
        : 180_000;

    if ((!enabled || (isZenMode && !tierOverride)) && rawExecEnv !== "ssh" && rawExecEnv !== "cloud") {
      return createSandboxSpec({
        cwd,
        projectRoot: services.cwd,
        tier: "host",
        fallbackAllowed: true,
        writablePaths,
        readOnlyPaths,
        protectedPaths: isZenMode ? [] : protectPaths,
        network: "full",
        timeoutMs: defaultTimeoutMs,
        outputIdleTimeoutMs: defaultOutputIdleTimeoutMs,
        envPolicy: { scrub: false }
      });
    }

    let tier = tierOverride ?? cfg.defaultTier ?? "os-sandbox";
    let fallbackAllowed = cfg.fallbackAllowed === true;
    let desktopSshHost: string | null = null;

    if (rawExecEnv === "ssh") {
      const sshHost = process.env.EQUAXIS_DESKTOP_SSH_HOST?.trim() ?? "";
      if (!sshHost || sshHost.startsWith("-") || !/^[A-Za-z0-9._@:\-\[\]]+$/.test(sshHost)) {
        throw new Error(`Invalid or missing EQUAXIS_DESKTOP_SSH_HOST for ssh executionEnv: "${sshHost}"`);
      }
      tier = "ssh";
      fallbackAllowed = false;
      desktopSshHost = sshHost;
    } else if (rawExecEnv === "cloud") {
      tier = "container";
      fallbackAllowed = false;
    }

    const netPolicy = networkOverride ?? cfg.network?.policy ?? "allowlist";
    const winEngine = cfg.windows?.engine ?? "auto";
    const resolvedSshHost = desktopSshHost ?? cfg.ssh?.host?.trim() ?? "";

    return createSandboxSpec({
      cwd,
      projectRoot: services.cwd,
      tier,
      fallbackAllowed,
      writablePaths,
      readOnlyPaths,
      protectedPaths: protectPaths,
      network: netPolicy,
      allowedHosts: cfg.network?.allowedHosts ?? [],
      timeoutMs: defaultTimeoutMs,
      outputIdleTimeoutMs: defaultOutputIdleTimeoutMs,
      container: cfg.container
        ? {
            image: cfg.container.image,
            reuseSession: cfg.container.reuseSession,
            memoryMb: cfg.container.memoryMb,
            pidsLimit: cfg.container.pidsLimit
          }
        : undefined,
      ssh:
        tier === "ssh" && resolvedSshHost
          ? {
              host: resolvedSshHost,
              remoteCwd: cfg.ssh?.remoteCwd?.trim() || undefined,
              connectTimeoutSec: cfg.ssh?.connectTimeoutSec,
              controlPersistSec: cfg.ssh?.controlPersistSec
            }
          : undefined,
      windowsSandbox: {
        mode: winEngine === "fallback" ? "restricted-token" : winEngine,
        elevatedUser: cfg.windows?.elevatedUser ?? "equaxis-sandbox",
        cleanupAclOnExit: cfg.windows?.cleanupAclOnExit !== false,
        maxProcesses: cfg.windows?.maxProcesses ?? 64,
        maxMemoryMb: cfg.windows?.maxMemoryMb ?? 2048
      }
    });
  }

  function resolveEscalationTimeoutMs(): number {
    const escTimeout = sandboxCfg().escalation?.timeoutMs;
    if (typeof escTimeout === "number" && Number.isFinite(escTimeout) && escTimeout >= 0) {
      return Math.trunc(escTimeout);
    }
    const approvalTimeout = (services.config?.reliability?.approval as { timeoutMs?: unknown } | undefined)?.timeoutMs;
    if (typeof approvalTimeout === "number" && Number.isFinite(approvalTimeout) && approvalTimeout >= 0) {
      return Math.trunc(approvalTimeout);
    }
    return 120_000;
  }

  async function handleEscalation(
    escalation: {
      id: string;
      kind: string;
      reason: string;
      blockedTarget?: string;
      currentTier: string;
      requestedTier: string;
      escalatable?: boolean;
      toolCallId?: string;
    },
    callOpts: {
      execCtx?: ExtensionContext | null;
      signal?: AbortSignal;
      toolCallId?: string;
    } = {}
  ) {
    if (escalation.escalatable === false || callOpts.signal?.aborted) {
      return { approved: false, rememberForSession: false };
    }
    const activeCtx = callOpts.execCtx ?? latestCtx;
    const cfg = sandboxCfg();
    if (cfg.escalation?.mode === "deny" || !activeCtx?.hasUI) {
      return { approved: false, rememberForSession: false };
    }
    // 默认仅单次网络授权或明确启用会话记住时才写入会话白名单，确保提示文案与实际行为一致
    const canRememberHost = escalation.kind === "network" && cfg.escalation?.rememberApprovedHosts === true;
    const dialogTimeout = resolveEscalationTimeoutMs();
    const title = `[sandbox-escalation] Sandbox Escalation (${escalation.kind})`;
    const body = [
      escalation.reason,
      escalation.blockedTarget ? `Target: ${escalation.blockedTarget}` : null,
      `Transition: ${escalation.currentTier} -> ${escalation.requestedTier}`,
      canRememberHost
        ? "Allow for this session and retry? (host will be remembered for this session)"
        : "Allow once and retry?"
    ]
      .filter(Boolean)
      .join("\n");
    const structuredEvent = createSandboxEscalationEvent({
      approvalId: escalation.id,
      toolCallId: callOpts.toolCallId ?? escalation.toolCallId,
      toolName: "sandbox_escalation",
      risk: "high",
      reason: escalation.reason,
      summary: body,
      escalationKind: escalation.kind,
      blockedTarget: escalation.blockedTarget,
      currentTier: escalation.currentTier,
      requestedTier: escalation.requestedTier,
      timeoutMs: dialogTimeout,
      rememberForSession: canRememberHost
    });

    const dialogController = new AbortController();
    let timedOut = false;
    let aborted = Boolean(callOpts.signal?.aborted);
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const onExternalAbort = () => {
      aborted = true;
      dialogController.abort();
    };
    if (callOpts.signal) {
      if (callOpts.signal.aborted) {
        onExternalAbort();
      } else {
        callOpts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let approved = false;
    let resolvedOutcome: "approved" | "denied" | "timeout" | "cancelled" = "cancelled";
    let resolvedReason = "Sandbox escalation cancelled";
    try {
      activeCtx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(structuredEvent)
      );
      const confirmOpts =
        dialogTimeout > 0
          ? { signal: dialogController.signal, timeout: dialogTimeout }
          : { signal: dialogController.signal };
      const confirmPromise = Promise.resolve().then(() =>
        activeCtx.ui.confirm(title, body, confirmOpts)
      );
      confirmPromise.catch(() => undefined);

      const raceResult = await new Promise<
        { source: "confirm"; value: boolean } | { source: "abort" } | { source: "timeout" }
      >((resolve, reject) => {
        let settled = false;
        const settle = (res: { source: "confirm"; value: boolean } | { source: "abort" } | { source: "timeout" }) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        const onDialogAbort = () => settle({ source: timedOut ? "timeout" : "abort" });
        if (dialogController.signal.aborted) {
          onDialogAbort();
          return;
        }
        dialogController.signal.addEventListener("abort", onDialogAbort, { once: true });
        confirmPromise.then(
          (value) => {
            dialogController.signal.removeEventListener("abort", onDialogAbort);
            settle({ source: "confirm", value: Boolean(value) });
          },
          (err) => {
            dialogController.signal.removeEventListener("abort", onDialogAbort);
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        );
        if (dialogTimeout > 0) {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            settle({ source: "timeout" });
            dialogController.abort();
          }, dialogTimeout);
          timeoutTimer.unref?.();
        }
      });

      if (raceResult.source === "timeout" || timedOut) {
        approved = false;
        resolvedOutcome = "timeout";
        resolvedReason = `Sandbox escalation timed out after ${dialogTimeout}ms`;
      } else if (raceResult.source === "abort" || aborted || callOpts.signal?.aborted) {
        approved = false;
        resolvedOutcome = "cancelled";
        resolvedReason = "Sandbox escalation cancelled";
      } else {
        approved = Boolean(raceResult.value);
        resolvedOutcome = approved ? "approved" : "denied";
        resolvedReason = approved ? "Approved by user" : "Denied by user";
      }
    } catch (error) {
      approved = false;
      if (timedOut) {
        resolvedOutcome = "timeout";
        resolvedReason = `Sandbox escalation timed out after ${dialogTimeout}ms`;
      } else {
        resolvedOutcome = "cancelled";
        resolvedReason = `Sandbox escalation cancelled: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      callOpts.signal?.removeEventListener?.("abort", onExternalAbort);
      const resolvedEvent = createApprovalResolvedEvent({
        approvalId: structuredEvent.approvalId,
        toolCallId: structuredEvent.toolCallId,
        toolName: structuredEvent.toolName,
        outcome: resolvedOutcome,
        reason: resolvedReason,
        ...(approved && canRememberHost ? { rememberForSession: true } : {})
      });
      activeCtx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(resolvedEvent)
      );
    }
    return {
      approved: Boolean(approved),
      rememberForSession: Boolean(approved && canRememberHost)
    };
  }

  // Failed shell tools throw before returning a result. Attach the same
  // receipt to both paths via the final tool result hook.
  const executions = new Map<string, NonNullable<ReturnType<typeof summarizeShellExecution>>>();
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const execution = executions.get(event.toolCallId);
    if (!execution) return;
    executions.delete(event.toolCallId);
    const details = event.details && typeof event.details === "object" ? event.details : {};
    return { details: { ...details, equaxisExecution: execution } };
  });

  const recordExecutionEvent = ({
    spec,
    command: cmd,
    result,
    toolCallId,
    parentSpanId,
    shellUsed,
    routedToPowerShell,
    execCtx
  }: {
    spec: { tier: string; network: string };
    command: string;
    toolCallId?: string;
    parentSpanId?: string | null;
    shellUsed?: string;
    routedToPowerShell?: boolean;
    execCtx?: ExtensionContext | null;
    result: {
      effectiveTier: string;
      effectiveShell?: string;
      routedToPowerShell?: boolean;
      networkEnforcedByKernel?: boolean;
      networkIsolationMode?: string | null;
      exitCode: number;
      durationMs: number;
      blockedBySandbox: boolean;
      escalated?: boolean;
      aborted?: boolean;
      stderr?: string;
      proxyDenials?: unknown[];
    };
  }) => {
    const activeCtx = execCtx ?? latestCtx;
    if (toolCallId) {
      const execution = summarizeShellExecution({ requestedTier: spec.tier, ...result });
      if (execution) {
        // Cancellations can skip tool_result.
        const oldest = executions.size >= 512 ? executions.keys().next().value : undefined;
        if (oldest !== undefined) executions.delete(oldest);
        executions.set(toolCallId, execution);
      }
    }
    const degradedToHost = spec.tier !== "host" && result.effectiveTier === "host";
    if (degradedToHost && activeCtx) {
      services.status.set(activeCtx, "sandbox", `sbx:${spec.tier}->host(degraded)`);
    }
    const aborted = Boolean(result.aborted);
    const proxyDenials = Array.isArray(result.proxyDenials) ? result.proxyDenials : [];
    const isError = Boolean(result.blockedBySandbox || aborted || result.exitCode !== 0);
    const status = result.blockedBySandbox ? "blocked" : isError ? "error" : "ok";
    const stderrPreview =
      typeof result.stderr === "string" && result.stderr.trim() ? result.stderr.trim().slice(0, 240) : "";
    const effectiveShellUsed = result.effectiveShell ?? shellUsed ?? "bash";

    services.trace.record(activeCtx, "sandbox_exec", {
      kind: "sandbox",
      level: isError ? "error" : "info",
      status,
      toolCallId: toolCallId ?? null,
      parentSpanId: parentSpanId ?? null,
      aborted,
      shellUsed: effectiveShellUsed,
      routedToPowerShell: Boolean(routedToPowerShell ?? result.routedToPowerShell),
      stderrPreview,
      proxyDenials,
      requestedTier: spec.tier,
      effectiveTier: result.effectiveTier,
      degradedToHost,
      network: spec.network,
      networkEnforcedByKernel: Boolean(result.networkEnforcedByKernel),
      networkIsolationMode: result.networkIsolationMode ?? null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      blockedBySandbox: result.blockedBySandbox,
      escalated: Boolean(result.escalated),
      commandPreview: String(cmd).slice(0, 160)
    });
  };

  function resolveActiveParentSpanId(): string | null {
    return (
      services.telemetry?.getActiveSpan?.("active-turn")?.spanId ??
      services.telemetry?.getActiveSpan?.("turn")?.spanId ??
      null
    );
  }

  const INTERNAL_PI_TOOL_ENV_MAP: ReadonlyArray<readonly [string, string | null]> = [
    ["PI_CODING_AGENT", null],
    ["PI_CODING_AGENT_DIR", "EQUAXIS_AGENT_DIR"],
    ["PI_CODING_AGENT_SESSION_DIR", null],
    ["PI_SESSION_FILE", "EQUAXIS_SESSION_FILE"],
    ["PI_SESSION_ID", "EQUAXIS_SESSION_ID"],
    ["PI_PROVIDER", "EQUAXIS_PROVIDER"],
    ["PI_MODEL", "EQUAXIS_MODEL"],
    ["PI_REASONING_LEVEL", "EQUAXIS_REASONING_LEVEL"]
  ];

  /**
   * 清洗透传给用户 bash/powershell 工具子进程的环境变量：
   * 移除上游内部 `PI_*` 运行时变量并映射为对应的 `EQUAXIS_*` 元数据，绝不修改主进程 `process.env`。
   */
  function sanitizeToolSubprocessEnv(
    rawEnv: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined
  ): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = { ...(rawEnv ?? {}) };
    for (const [legacyKey, equaxisKey] of INTERNAL_PI_TOOL_ENV_MAP) {
      const val = out[legacyKey];
      if (equaxisKey && typeof val === "string" && val.trim() && !out[equaxisKey]) {
        out[equaxisKey] = val;
      }
      delete out[legacyKey];
    }
    return out;
  }

  function createToolOperations(meta: {
    toolCallId?: string;
    shellUsed: "bash" | "powershell";
    parentSpanId?: string | null;
    execCtx?: ExtensionContext | null;
  }): BashOperations {
    return {
      exec: async (command, execCwd, opts) => {
        const sbx = ensureSession(execCwd);
        const allowTunFakeIp = resolveConfiguredFakeIpMode();
        const sanitizedBaseEnv = sanitizeToolSubprocessEnv(process.env);
        const sanitizedOpts = opts?.env
          ? { ...opts, env: sanitizeToolSubprocessEnv(opts.env) }
          : opts;
        const ops = sbx.createPiBashOperations({
          baseEnv: sanitizedBaseEnv,
          resolveSpec: (targetCwd: string) => resolveSpec(targetCwd),
          ...(meta.shellUsed === "powershell" ? { resolveShell: () => resolveDefaultPowerShell() } : {}),
          ...(meta.toolCallId ? { toolCallId: meta.toolCallId } : {}),
          allowTunFakeIp,
          onEscalation: (esc, escOpts) =>
            handleEscalation(esc, {
              execCtx: meta.execCtx ?? latestCtx,
              signal: escOpts?.signal ?? sanitizedOpts?.signal,
              toolCallId: esc.toolCallId ?? meta.toolCallId
            }),
          onExecutionEvent: (ev: {
            spec: { tier: string; network: string };
            command: string;
            effectiveShell?: string;
            routedToPowerShell?: boolean;
            result: {
              effectiveTier: string;
              effectiveShell?: string;
              routedToPowerShell?: boolean;
              networkEnforcedByKernel?: boolean;
              networkIsolationMode?: string | null;
              exitCode: number;
              durationMs: number;
              blockedBySandbox: boolean;
              escalated?: boolean;
              aborted?: boolean;
              stderr?: string;
              proxyDenials?: unknown[];
            };
          }) =>
            recordExecutionEvent({
              ...ev,
              toolCallId: meta.toolCallId,
              parentSpanId: meta.parentSpanId ?? null,
              shellUsed: ev.effectiveShell ?? ev.result?.effectiveShell ?? meta.shellUsed,
              routedToPowerShell: Boolean(ev.routedToPowerShell ?? ev.result?.routedToPowerShell),
              execCtx: meta.execCtx
            })
        });
        return ops.exec(command, execCwd, sanitizedOpts);
      }
    };
  }

  const baseBashDef = createBashToolDefinition(process.cwd(), {
    operations: createToolOperations({ shellUsed: "bash" })
  });
  let lastBashMetaFingerprint: string | null = null;

  function computeEffectiveSandboxRuntimeMeta() {
    const cfg = sandboxCfg();
    const rawExecEnv = !tierOverride ? process.env.EQUAXIS_DESKTOP_EXECUTION_ENV?.trim().toLowerCase() : "";
    const isZenMode = isUnrestrictedPermissionMode(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE);
    const enabled = cfg.enabled !== false;
    let effectiveTier: string;
    if ((!enabled || (isZenMode && !tierOverride)) && rawExecEnv !== "ssh" && rawExecEnv !== "cloud") {
      effectiveTier = "host";
    } else if (rawExecEnv === "ssh") {
      effectiveTier = "ssh";
    } else if (rawExecEnv === "cloud") {
      effectiveTier = "container";
    } else {
      effectiveTier = tierOverride ?? cfg.defaultTier ?? "os-sandbox";
    }
    const sandboxEnabled = effectiveTier !== "host";
    const shellKind = process.platform === "win32" ? resolveDefaultPowerShell().kind : undefined;
    const statusText =
      isZenMode && !tierOverride && rawExecEnv !== "ssh" && rawExecEnv !== "cloud"
        ? "sbx:off(zen)"
        : !enabled && !tierOverride && rawExecEnv !== "ssh" && rawExecEnv !== "cloud"
          ? "sbx:off"
          : `sbx:${effectiveTier}`;
    return {
      effectiveTier,
      sandboxEnabled,
      isZenMode,
      shellKind,
      statusText,
      fingerprint: `${process.platform}|${sandboxEnabled}|${effectiveTier}|${shellKind ?? ""}`
    };
  }

  function registerOrRefreshBashTool(force = false) {
    const runtimeMeta = computeEffectiveSandboxRuntimeMeta();
    if (!force && runtimeMeta.fingerprint === lastBashMetaFingerprint) {
      return runtimeMeta;
    }
    lastBashMetaFingerprint = runtimeMeta.fingerprint;
    const bashMeta = buildWindowsSandboxBashToolMetadata(baseBashDef, {
      platform: process.platform,
      sandboxEnabled: runtimeMeta.sandboxEnabled,
      defaultTier: runtimeMeta.effectiveTier,
      shellKind: runtimeMeta.shellKind
    });
    pi.registerTool({
      ...baseBashDef,
      description: bashMeta.description ?? baseBashDef.description,
      promptSnippet: bashMeta.promptSnippet ?? baseBashDef.promptSnippet,
      promptGuidelines: bashMeta.promptGuidelines ?? baseBashDef.promptGuidelines,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const targetCwd = ctx?.cwd || services.cwd || process.cwd();
        const runnerDef = createBashToolDefinition(targetCwd, {
          operations: createToolOperations({
            toolCallId,
            shellUsed: "bash",
            parentSpanId: resolveActiveParentSpanId(),
            execCtx: ctx
          })
        });
        return runnerDef.execute(toolCallId, params, signal, onUpdate, ctx);
      }
    });
    return runtimeMeta;
  }

  registerOrRefreshBashTool(true);

  if (process.platform === "win32") {
    const basePsDef = createPowerShellToolDefinition(process.cwd(), {
      operations: createToolOperations({ shellUsed: "powershell" }) as PowerShellOperations
    });
    const { promptSnippet: _psSnippet, promptGuidelines: _psGuidelines, ...psToolBase } = basePsDef;
    pi.registerTool({
      ...psToolBase,
      defaultActive: false,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const targetCwd = ctx?.cwd || services.cwd || process.cwd();
        const runnerDef = createPowerShellToolDefinition(targetCwd, {
          operations: createToolOperations({
            toolCallId,
            shellUsed: "powershell",
            parentSpanId: resolveActiveParentSpanId(),
            execCtx: ctx
          }) as PowerShellOperations
        });
        return runnerDef.execute(toolCallId, params, signal, onUpdate, ctx);
      }
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    services.configure(ctx?.cwd);
    tierOverride = null;
    networkOverride = null;
    const runtimeMeta = registerOrRefreshBashTool();
    services.status.set(ctx, "sandbox", runtimeMeta.statusText);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (ctx?.cwd) services.configure(ctx.cwd);
    const prevFingerprint = lastBashMetaFingerprint;
    const runtimeMeta = registerOrRefreshBashTool();
    if (runtimeMeta.fingerprint !== prevFingerprint) {
      services.status.set(ctx, "sandbox", runtimeMeta.statusText);
    }
  });

  pi.on("session_shutdown", async () => {
    latestCtx = null;
    executions.clear();
    if (session) {
      await session.dispose();
      session = null;
    }
  });

  pi.registerCommand("sandbox", {
    description: "Inspect or control Equaxis sandbox (status | probe | tier <t> | network <n> | allow-host <h> | win-setup)",
    handler: async (rawArgs, ctx) => {
      latestCtx = ctx;
      const sbx = ensureSession(ctx?.cwd);
      const parts = String(rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();

      if (sub === "win-setup") {
        const script = generateWindowsSandboxUserSetupScript({
          username: sandboxCfg().windows?.elevatedUser ?? "equaxis-sandbox"
        });
        ctx.ui?.notify?.(script, "info");
        return;
      }

      if (sub === "tier" && parts[1]) {
        const target = parts[1];
        if (!["host", "worktree", "os-sandbox", "container", "ssh"].includes(target)) {
          ctx.ui?.notify?.(`Invalid tier "${target}". Use host | worktree | os-sandbox | container | ssh`, "warning");
          return;
        }
        tierOverride = target;
        registerOrRefreshBashTool();
        services.status.set(ctx, "sandbox", `sbx:${target}`);
        ctx.ui?.notify?.(`Sandbox tier set to ${target} for this session.`, "info");
        return;
      }

      if (sub === "network" && parts[1]) {
        const target = parts[1];
        if (!["none", "loopback", "allowlist", "full"].includes(target)) {
          ctx.ui?.notify?.(`Invalid network "${target}". Use none | loopback | allowlist | full`, "warning");
          return;
        }
        networkOverride = target;
        ctx.ui?.notify?.(`Sandbox network policy set to ${target} for this session.`, "info");
        return;
      }

      if (sub === "allow-host" && parts[1]) {
        sbx.allowHostForSession(parts[1]);
        ctx.ui?.notify?.(`Added "${parts[1]}" to session sandbox allowlist.`, "info");
        return;
      }

      const probe = sub === "probe" ? await sbx.refreshProbe() : await sbx.ensureProbe();
      const st = sbx.status();
      const sshHosts = listSshHosts();
      const cfg = sandboxCfg();
      const lines = [
        `Sandbox: tier=${tierOverride ?? cfg.defaultTier ?? "os-sandbox"} | network=${networkOverride ?? cfg.network?.policy ?? "allowlist"} | enabled=${cfg.enabled !== false}`,
        `Stats: exec=${st.stats.execCount}, blocked=${st.stats.blockedCount}, escalated=${st.stats.escalationCount}, containers=${st.activeContainers}, sshHosts=${sshHosts.length}`,
        ...(st.proxy ? [`Proxy: ${st.proxy.url} (policy=${st.proxy.policy}, hosts=${st.proxy.allowedHosts.length})`] : []),
        ...probe.tiers.map(
          (t: { available: boolean; tier: string; kernelIsolated: boolean; detail: string }) =>
            `  ${t.available ? "\u2713" : "\u2717"} ${t.tier.padEnd(11)} ${t.kernelIsolated ? "[kernel]" : "[proc]  "} ${t.detail}`
        )
      ];
      ctx.ui?.notify?.(lines.join("\n"), "info");
    }
  });
}
