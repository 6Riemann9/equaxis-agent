import path from "node:path";
import type { BashOperations, ExtensionAPI, ExtensionContext, PowerShellOperations } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createPowerShellToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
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

  async function handleEscalation(escalation: {
    id: string;
    kind: string;
    reason: string;
    blockedTarget?: string;
    currentTier: string;
    requestedTier: string;
    escalatable?: boolean;
    toolCallId?: string;
  }) {
    if (escalation.escalatable === false) {
      return { approved: false, rememberForSession: false };
    }
    const cfg = sandboxCfg();
    if (cfg.escalation?.mode === "deny" || !latestCtx?.hasUI) {
      return { approved: false, rememberForSession: false };
    }
    // 默认仅单次网络授权或明确启用会话记住时才写入会话白名单，确保提示文案与实际行为一致
    const canRememberHost = escalation.kind === "network" && cfg.escalation?.rememberApprovedHosts === true;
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
      toolCallId: escalation.toolCallId,
      toolName: "sandbox_escalation",
      risk: "high",
      reason: escalation.reason,
      summary: body,
      escalationKind: escalation.kind,
      blockedTarget: escalation.blockedTarget,
      currentTier: escalation.currentTier,
      requestedTier: escalation.requestedTier,
      rememberForSession: canRememberHost
    });
    let approved = false;
    try {
      latestCtx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(structuredEvent)
      );
      approved = await latestCtx.ui.confirm(title, body);
    } finally {
      latestCtx.ui.setStatus?.(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, undefined);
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
    execCtx
  }: {
    spec: { tier: string; network: string };
    command: string;
    toolCallId?: string;
    parentSpanId?: string | null;
    shellUsed?: "bash" | "powershell";
    execCtx?: ExtensionContext | null;
    result: {
      effectiveTier: string;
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

    services.trace.record(activeCtx, "sandbox_exec", {
      kind: "sandbox",
      level: isError ? "error" : "info",
      status,
      toolCallId: toolCallId ?? null,
      parentSpanId: parentSpanId ?? null,
      aborted,
      shellUsed: shellUsed ?? "bash",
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
          allowTunFakeIp,
          onEscalation: handleEscalation,
          onExecutionEvent: (ev: {
            spec: { tier: string; network: string };
            command: string;
            result: {
              effectiveTier: string;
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
              shellUsed: meta.shellUsed,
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
  const initialSandboxCfg = sandboxCfg();
  const initialZenMode = isUnrestrictedPermissionMode(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE);
  const bashMeta = buildWindowsSandboxBashToolMetadata(baseBashDef, {
    platform: process.platform,
    sandboxEnabled: !initialZenMode && initialSandboxCfg.enabled !== false,
    defaultTier: initialZenMode ? "host" : initialSandboxCfg.defaultTier,
    shellKind: process.platform === "win32" ? resolveDefaultPowerShell().kind : undefined
  });
  pi.registerTool({
    ...baseBashDef,
    description: bashMeta.description ?? baseBashDef.description,
    promptSnippet: bashMeta.promptSnippet ?? baseBashDef.promptSnippet,
    promptGuidelines: bashMeta.promptGuidelines ?? baseBashDef.promptGuidelines,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      latestCtx = ctx;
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

  if (process.platform === "win32") {
    const basePsDef = createPowerShellToolDefinition(process.cwd(), {
      operations: createToolOperations({ shellUsed: "powershell" }) as PowerShellOperations
    });
    const { promptSnippet: _psSnippet, promptGuidelines: _psGuidelines, ...psToolBase } = basePsDef;
    pi.registerTool({
      ...psToolBase,
      defaultActive: false,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        latestCtx = ctx;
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
    const activeZen = isUnrestrictedPermissionMode(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE);
    services.status.set(
      ctx,
      "sandbox",
      activeZen ? "sbx:off(zen)" : `sbx:${sandboxCfg().defaultTier ?? "os-sandbox"}`
    );
  });

  pi.on("session_shutdown", async () => {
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
