import fs from "node:fs";
import path from "node:path";
import { publicEndpointOrigin } from "../shared/privacy-endpoint.js";
import type {
  ApprovalDecision,
  ApprovalItem,
  CompanionBudgetSummary,
  CompanionFeedEntry,
  CompanionOverviewData,
  CompanionRoutineSummary,
  CompanionTaskSummary,
  CompanionTeammateSummary,
  HarnessSnapshotData,
  MemoryEntityDetail,
  MemoryGraphData,
  MemoryGraphEdge,
  MemoryGraphNode,
  MemorySearchItem,
  MemoryStatsData,
  SandboxCapabilityProfile
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import { detectSandboxEnvironment } from "./permission-modes.js";
import {
  listDesktopProjectCompanionCandidateDirs,
  resolveDesktopProjectCompanionDir
} from "./settings/shared.js";

interface EquaxisConfigModule {
  loadEquaxisConfig: (cwd: string) => Record<string, any>;
}

interface DoctorModule {
  runDoctor: (options: Record<string, unknown>) => {
    ok: boolean;
    checks: Array<{ name: string; status?: boolean; ok?: boolean; detail: string }>;
  };
}

interface PolicyModule {
  policyRuleVersion: (config: unknown) => string;
}

interface MemoryPortInstance {
  backend: string;
  status: () => {
    ok?: boolean;
    backend?: string;
    totalMemories?: number;
    totalEntities?: number;
    totalFacts?: number;
    wings?: number;
    rootDir?: string;
  };
  inspectHealth?: () => {
    ok?: boolean;
    rootDir?: string;
    notesCount?: number;
    wikiCount?: number;
    brokenLinks?: number;
    indexExists?: boolean;
    indexLines?: number;
    newSessionsSinceDream?: number;
    lastDreamAt?: string | null;
    warnings?: string[];
  };
  recall: (query: string, opts?: Record<string, unknown>) => Promise<Array<Record<string, any>>>;
  search: (query: string, opts?: Record<string, unknown>) => Promise<Array<Record<string, any>>>;
  graphSnapshot: (opts?: Record<string, unknown>) => Promise<{
    nodes?: Array<{ id: string; label?: string; kind?: string; degree?: number }>;
    edges?: Array<{ source: string; target: string; predicate?: string; weight?: number }>;
  }>;
  queryEntity: (name: string) => Promise<{
    entity?: string;
    incoming?: Array<{ subject: string; predicate: string; source?: string }>;
    outgoing?: Array<{ predicate: string; object: string; source?: string }>;
    neighbors?: Array<{ name: string; degree?: number }>;
  } | null>;
}

interface MemoryPortModule {
  createFileMemoryPort: (opts: {
    cwd?: string;
    storage?: string;
    rootDir?: string;
  }) => MemoryPortInstance;
  createNullMemoryPort: (opts: { rootDir?: string }) => MemoryPortInstance;
}

interface ApprovalQueueModule {
  approvalRoot: (projectRoot: string, traceDir?: string) => string;
  approvalCandidateRoots?: (projectRoot: string, traceDir?: string) => string[];
  approvalRequestPath: (root: string, requestId: string) => string;
  approvalDecisionPath: (root: string, requestId: string) => string;
  listPendingApprovals: (
    projectRoot: string,
    traceDir?: string
  ) => Array<{
    requestId: string;
    sessionId?: string;
    toolCallId?: string;
    toolName: string;
    summary?: string;
    reason?: string;
    risk?: string;
    requestedAt?: string;
  }>;
  writeApprovalDecision: (
    projectRoot: string,
    traceDir: string,
    requestId: string,
    decision: "approve" | "deny",
    meta?: { note?: string; exclusive?: boolean } | null
  ) => string;
}

const VALID_APPROVAL_RISKS = new Set(["low", "medium", "high", "blocked"]);

interface RuntimeProfilesModule {
  profileExtensionSelection: (
    profile: string,
    selection?: { enabled?: string[]; disabled?: string[]; slim?: boolean }
  ) => { enabled: string[]; disabled?: string[] } | null;
  resolveEffectiveExtensionSelection?: (
    profile: string,
    selection?: { enabled?: string[]; disabled?: string[]; slim?: boolean },
    env?: NodeJS.ProcessEnv
  ) => { enabled: string[]; disabled?: string[] } | null;
}

interface ExtensionCompatModule {
  extensionPaths: (
    projectRoot: string,
    manifest: Record<string, any>,
    selection?: { enabled?: string[]; disabled?: string[]; required?: string[] }
  ) => string[];
}

interface CompanionStoreInstance {
  listTeammates: () => CompanionTeammateSummary[];
  listTasks: () => CompanionTaskSummary[];
  readFeed: (limit?: number) => CompanionFeedEntry[];
  listRoutines: () => CompanionRoutineSummary[];
  getBudgetConfig: () => CompanionBudgetSummary;
  enqueue: (
    teammateName: string,
    instruction: string,
    options?: { runSource?: string; priority?: number }
  ) => CompanionTaskSummary;
}

interface CompanionStoreModule {
  CompanionStore: {
    open: (rootDir: string) => CompanionStoreInstance;
  };
}

const EMPTY_COMPANION_BUDGET: CompanionBudgetSummary = {
  teamBudgetUsd: null,
  teamSpendUsd: 0,
  teamRemainingUsd: null,
  teamExceeded: false,
  updatedAt: null,
  teammates: []
};

interface ObservabilityModule {
  listTelemetryCandidateDirs?: (opts: {
    cwd?: string;
    storage?: string;
    rootDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => string[];
  openProjectTelemetryReadOnly: (opts: {
    cwd?: string;
    storage?: string;
    rootDir?: string;
    env?: NodeJS.ProcessEnv;
    limit?: number;
  }) => {
    dir: string;
    filePath: string;
    exists: boolean;
    metrics: {
      totalEvents: number;
      toolCalls: number;
      toolSuccessRate: number;
      avgToolLatencyMs: number;
      p95ToolLatencyMs: number;
      costUsd: number;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        totalTokens: number;
      };
      prefixStability: {
        samples: number;
        avgRatio: number;
      };
    };
  };
  resolveOtlpConfig: (
    config?: Record<string, unknown>,
    env?: NodeJS.ProcessEnv
  ) => {
    active: boolean;
    tracesUrl: string;
  };
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, any>;
  } catch {
    return null;
  }
}

function slugifyId(text: string): string {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const HARNESS_CACHE_TTL_MS = 1500;

interface HarnessCacheEntry {
  snapshot: HarnessSnapshotData;
  cachedAt: number;
  stamps: Array<{ file: string; stamp: string }>;
}

function statStamp(targetPath: string): string {
  try {
    const st = fs.statSync(targetPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function countActiveExtensions(
  repoRoot: string,
  config: Record<string, any>,
  profilesMod?: RuntimeProfilesModule | null,
  compatMod?: ExtensionCompatModule | null
): number {
  const manifestPath = path.resolve(repoRoot, config?.extensions?.manifest ?? ".pi/extensions/contracts.json");
  const manifest = readJsonSafe(manifestPath);
  const all = Array.isArray(manifest?.extensions) ? manifest.extensions : [];
  if (all.length === 0) return 0;

  const profile = String(config?.runtime?.profile ?? "full");
  if (profilesMod && compatMod) {
    try {
      const selection = profilesMod.resolveEffectiveExtensionSelection
        ? profilesMod.resolveEffectiveExtensionSelection(profile, config?.extensions ?? {}, process.env)
        : profilesMod.profileExtensionSelection(profile, config?.extensions ?? {});
      if (selection === null) return 0;
      return compatMod.extensionPaths(repoRoot, manifest!, {
        enabled: selection.enabled,
        disabled: selection.disabled ?? (Array.isArray(config?.extensions?.disabled) ? config.extensions.disabled : [])
      }).length;
    } catch (err) {
      // 未知 profile 等情况回退到本地统计逻辑，输出异常类型便于排障
      console.warn(
        `[Equaxis Services] profile extension count fallback (${profile}): ${err instanceof Error ? err.name : "Error"}`
      );
    }
  }

  if (profile === "raw") return 0;
  const disabled = new Set<string>(Array.isArray(config?.extensions?.disabled) ? config.extensions.disabled : []);
  const enabled = Array.isArray(config?.extensions?.enabled) ? config.extensions.enabled : [];
  if (profile === "minimal") {
    const minimalIds = new Set(["harness-panel", "dashboard-command", ...enabled]);
    return all.filter(
      (ext: { id?: string; failureMode?: string }) =>
        ext?.id && (ext.failureMode === "fatal" || (!disabled.has(ext.id) && minimalIds.has(ext.id)))
    ).length;
  }
  if (profile !== "full" && enabled.length > 0) {
    return enabled.filter((id: string) => !disabled.has(id)).length;
  }
  return all.filter(
    (ext: { id?: string; failureMode?: string }) =>
      ext?.id && (ext.failureMode === "fatal" || !disabled.has(ext.id))
  ).length;
}

/**
 * 运行时动态桥接根仓 Equaxis 治理服务、Harness 状态、MemoryPort 与审批队列。
 */
export class EquaxisServices {
  private readonly repoRoot: string;
  private readonly harnessCache = new Map<string, HarnessCacheEntry>();
  private onApprovalResolvedCallback?: (event: {
    cwd: string;
    id: string;
    decision: ApprovalDecision;
    responseValue?: string;
  }) => void;

  constructor(options: { repoRoot?: string } = {}) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
  }

  getRepoRoot(): string {
    return this.repoRoot;
  }

  onApprovalResolved(
    cb: (event: { cwd: string; id: string; decision: ApprovalDecision; responseValue?: string }) => void
  ): void {
    this.onApprovalResolvedCallback = cb;
  }

  isSandboxed(): boolean {
    return detectSandboxEnvironment();
  }

  /**
   * 轻量解析本机工具执行的真实 OS 沙箱能力概况，避免 Windows 上仅凭 /.dockerenv 恒报宿主机。
   */
  resolveSandboxProfile(engineHealth?: { ok?: boolean; engine?: string }): SandboxCapabilityProfile {
    if (this.isSandboxed()) {
      return {
        backend: "container",
        kernelIsolated: true,
        networkIsolationMode: "kernel-none",
        detail: "Process running inside isolated container/sandbox"
      };
    }
    if (process.platform === "win32") {
      if (engineHealth?.ok && engineHealth.engine === "rust") {
        return {
          backend: "windows-appcontainer",
          kernelIsolated: false,
          networkIsolationMode: "proxy-env",
          detail: "Windows native sandbox available (AppContainer / Restricted Token)"
        };
      }
      return {
        backend: "windows-restricted-token",
        kernelIsolated: false,
        networkIsolationMode: "proxy-env",
        detail: "Windows native sidecar unavailable; fallback sandbox policy"
      };
    }
    if (process.platform === "darwin") {
      if (fs.existsSync("/usr/bin/sandbox-exec")) {
        return {
          backend: "seatbelt",
          kernelIsolated: true,
          networkIsolationMode: "proxy-env",
          detail: "macOS Seatbelt (sandbox-exec) ready"
        };
      }
    }
    if (process.platform === "linux") {
      if (fs.existsSync("/usr/bin/bwrap") || fs.existsSync("/bin/bwrap")) {
        return {
          backend: "bwrap",
          kernelIsolated: true,
          networkIsolationMode: "kernel-none",
          detail: "Linux Bubblewrap (bwrap) ready"
        };
      }
    }
    return {
      backend: "host",
      kernelIsolated: false,
      networkIsolationMode: "full",
      detail: "Host process execution"
    };
  }

  getVersions(): { equaxisVersion: string; piVersion: string } {
    const rootPkg = readJsonSafe(path.join(this.repoRoot, "package.json"));
    const piPkg = readJsonSafe(
      path.join(this.repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")
    );
    const fallbackDepVer = String(
      rootPkg?.dependencies?.["@earendil-works/pi-coding-agent"] ?? ""
    ).replace(/^[^0-9]*/, "");
    return {
      equaxisVersion: String(rootPkg?.version ?? "0.4.10"),
      piVersion: String(piPkg?.version ?? (fallbackDepVer || "unknown"))
    };
  }

  async loadConfigSafe(cwd: string): Promise<Record<string, any>> {
    try {
      const mod = await importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", this.repoRoot);
      return mod.loadEquaxisConfig(path.resolve(cwd));
    } catch {
      return {
        runtime: { profile: "full" },
        reliability: { mode: "enforce", traceDir: ".equaxis/runtime" },
        memory: { storage: "project-global", rootDir: ".equaxis/memory" }
      };
    }
  }

  async getPolicyRuleVersion(cwd: string): Promise<string> {
    const [config, policy] = await Promise.all([
      this.loadConfigSafe(cwd),
      importRepoModule<PolicyModule>("src/policy.mjs", this.repoRoot)
    ]);
    return policy.policyRuleVersion(config?.reliability ?? config);
  }

  async harnessSnapshot(cwd: string): Promise<HarnessSnapshotData> {
    const resolvedCwd = path.resolve(cwd);
    const cached = this.harnessCache.get(resolvedCwd);
    if (
      cached &&
      Date.now() - cached.cachedAt < HARNESS_CACHE_TTL_MS &&
      cached.stamps.every((entry) => statStamp(entry.file) === entry.stamp)
    ) {
      return cached.snapshot;
    }

    const config = await this.loadConfigSafe(resolvedCwd);
    const traceDir = String(config?.reliability?.traceDir ?? ".equaxis/runtime");

    const [doctorMod, policyMod, approvalsMod, obsMod, profilesMod, compatMod] = await Promise.all([
      importRepoModule<DoctorModule>("src/runtime-doctor.mjs", this.repoRoot),
      importRepoModule<PolicyModule>("src/policy.mjs", this.repoRoot),
      importRepoModule<ApprovalQueueModule>("src/approval-queue.mjs", this.repoRoot),
      importRepoModule<ObservabilityModule>("packages/observability/index.mjs", this.repoRoot),
      importRepoModule<RuntimeProfilesModule>("src/runtime-profiles.mjs", this.repoRoot).catch(() => null),
      importRepoModule<ExtensionCompatModule>("src/extension-compat.mjs", this.repoRoot).catch(() => null)
    ]);

    const doctor = doctorMod.runDoctor({
      projectRoot: resolvedCwd,
      runtimeRoot: this.repoRoot,
      cwd: resolvedCwd,
      env: process.env
    });

    const obsCfg = config?.observability ?? {};
    const telemetrySnap = obsMod.openProjectTelemetryReadOnly({
      cwd: resolvedCwd,
      storage: obsCfg.storage,
      rootDir: obsCfg.rootDir,
      env: process.env,
      limit: 2000
    });
    const otlpCfg = obsMod.resolveOtlpConfig(obsCfg.otlp, process.env);
    const otlpOrigin = publicEndpointOrigin(otlpCfg.tracesUrl);
    const m = telemetrySnap.metrics;

    const samples = m.toolCalls;
    const successRate: number | null = m.toolCalls > 0 ? m.toolSuccessRate : null;
    const avgLatencyMs: number | null = m.toolCalls > 0 ? m.avgToolLatencyMs : null;

    const pendingApprovals = approvalsMod.listPendingApprovals(resolvedCwd, traceDir);
    const traceCount = m.totalEvents;
    const costUsd = m.costUsd > 0 ? m.costUsd : undefined;
    const activeExtensions = countActiveExtensions(this.repoRoot, config, profilesMod, compatMod);

    const snapshot: HarnessSnapshotData = {
      ok: Boolean(doctor?.ok),
      profile: String(config?.runtime?.profile ?? "full"),
      reliabilityMode: String(config?.reliability?.mode ?? "enforce"),
      policyRuleVersion: policyMod.policyRuleVersion(config?.reliability ?? config),
      doctor: {
        ok: Boolean(doctor?.ok),
        checks: Array.isArray(doctor?.checks)
          ? doctor.checks.map((item) => ({
              id: slugifyId(item.name),
              label: String(item.name),
              ok: Boolean(item.ok ?? item.status),
              detail: String(item.detail ?? "")
            }))
          : []
      },
      runtime: {
        activeExtensions,
        traceCount,
        ...(costUsd !== undefined ? { costUsd } : {}),
        approvalsPending: pendingApprovals.length
      },
      eval: {
        samples,
        successRate,
        avgLatencyMs
      },
      observability: {
        storage: String(obsCfg.storage ?? "project-global"),
        telemetryFile: telemetrySnap.filePath,
        otlpEnabled: otlpCfg.active,
        ...(otlpOrigin ? { otlpEndpoint: otlpOrigin } : {}),
        p95ToolLatencyMs: m.toolCalls > 0 ? m.p95ToolLatencyMs : null,
        prefixAvgRatio: m.prefixStability.samples > 0 ? m.prefixStability.avgRatio : null,
        usage: { ...m.usage }
      },
      timestamp: new Date().toISOString()
    };

    const telemetryCandidateDirs = obsMod.listTelemetryCandidateDirs?.({
      cwd: resolvedCwd,
      storage: obsCfg.storage,
      rootDir: obsCfg.rootDir,
      env: process.env
    }) ?? [telemetrySnap.dir];
    const approvalCandidateDirs = approvalsMod.approvalCandidateRoots?.(resolvedCwd, traceDir) ?? [
      approvalsMod.approvalRoot(resolvedCwd, traceDir)
    ];
    const trackedFiles = [
      ...telemetryCandidateDirs.map((dir) => path.join(dir, "events.jsonl")),
      ...approvalCandidateDirs.flatMap((dir) => [dir, path.join(dir, "requests"), path.join(dir, "decisions")]),
      path.join(resolvedCwd, ".equaxis", "equaxis.json"),
      path.join(resolvedCwd, ".pi", "equaxis.json"),
      path.join(resolvedCwd, ".equaxis.json"),
      path.join(resolvedCwd, ".equaxis", "config.json"),
      path.resolve(this.repoRoot, config?.extensions?.manifest ?? ".pi/extensions/contracts.json")
    ];
    this.harnessCache.set(resolvedCwd, {
      snapshot,
      cachedAt: Date.now(),
      stamps: trackedFiles.map((file) => ({ file, stamp: statStamp(file) }))
    });

    return snapshot;
  }

  private async openMemoryPort(cwd: string): Promise<{ port: MemoryPortInstance; backend: string }> {
    const resolvedCwd = path.resolve(cwd);
    const config = await this.loadConfigSafe(resolvedCwd);
    const mod = await importRepoModule<MemoryPortModule>("packages/memory/index.mjs", this.repoRoot);
    const port = mod.createFileMemoryPort({
      cwd: resolvedCwd,
      storage: config?.memory?.storage,
      rootDir: config?.memory?.rootDir
    });
    return {
      port,
      backend: String(port.backend ?? "file")
    };
  }

  async memoryStats(cwd: string): Promise<MemoryStatsData> {
    try {
      const { port, backend } = await this.openMemoryPort(cwd);
      const status = port.status();
      const health = typeof port.inspectHealth === "function" ? port.inspectHealth() : undefined;
      return {
        ok: Boolean(status?.ok ?? true),
        backend: String(status?.backend ?? backend),
        totalMemories: Number(status?.totalMemories ?? 0),
        totalEntities: Number(status?.totalEntities ?? 0),
        totalFacts: Number(status?.totalFacts ?? 0),
        wings: Number(status?.wings ?? 0),
        ...(health?.rootDir || status?.rootDir ? { rootDir: String(health?.rootDir ?? status?.rootDir) } : {}),
        ...(typeof health?.notesCount === "number" ? { notesCount: health.notesCount } : {}),
        ...(typeof health?.wikiCount === "number" ? { wikiCount: health.wikiCount } : {}),
        ...(typeof health?.brokenLinks === "number" ? { brokenLinks: health.brokenLinks } : {}),
        ...(typeof health?.indexExists === "boolean" ? { indexExists: health.indexExists } : {}),
        ...(typeof health?.indexLines === "number" ? { indexLines: health.indexLines } : {}),
        ...(typeof health?.newSessionsSinceDream === "number"
          ? { newSessionsSinceDream: health.newSessionsSinceDream }
          : {}),
        ...(health?.lastDreamAt !== undefined ? { lastDreamAt: health.lastDreamAt } : {}),
        ...(Array.isArray(health?.warnings) ? { warnings: health.warnings.map(String) } : {})
      };
    } catch (err) {
      console.warn("[equaxis-services] memoryStats failed:", err);
      return {
        ok: false,
        backend: "unconfigured",
        totalMemories: 0,
        totalEntities: 0,
        totalFacts: 0,
        wings: 0,
        error: "Memory backend unavailable"
      };
    }
  }

  async memorySearch(cwd: string, query: string, limit: number = 10): Promise<MemorySearchItem[]> {
    const trimmed = String(query ?? "").trim();
    if (!trimmed) return [];

    const { port } = await this.openMemoryPort(cwd);
    const items = await port.search(trimmed, { limit });
    return (Array.isArray(items) ? items : []).map((item, idx) => ({
      id: String(item.path ?? item.id ?? idx),
      content: String(item.content ?? ""),
      wing: item.wing ?? item.area ?? item.metadata?.wing,
      room: item.room ?? item.type ?? item.metadata?.room,
      hall: item.hall ?? item.type ?? item.metadata?.hall,
      score: typeof item.score === "number" ? Number(item.score.toFixed(4)) : undefined,
      createdAt: item.updatedAt ?? item.createdAt ?? item.metadata?.filed_at
    }));
  }

  async memoryGraph(cwd: string, limit: number = 120): Promise<MemoryGraphData> {
    try {
      const { port } = await this.openMemoryPort(cwd);
      const snapshot = await port.graphSnapshot({ limit });
      const rawNodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
      const rawEdges = Array.isArray(snapshot?.edges) ? snapshot.edges : [];
      const nodes: MemoryGraphNode[] = rawNodes.map((n) => ({
        id: String(n.id),
        label: String(n.label ?? n.id),
        kind: String(n.kind ?? "entity"),
        degree: Number(n.degree ?? 0)
      }));
      const edges: MemoryGraphEdge[] = rawEdges.map((e) => ({
        source: String(e.source),
        target: String(e.target),
        predicate: String(e.predicate ?? "related_to"),
        weight: typeof e.weight === "number" ? e.weight : 1
      }));
      return { ok: true, nodes, edges };
    } catch (err) {
      console.warn("[equaxis-services] memoryGraph failed:", err);
      return {
        ok: false,
        nodes: [],
        edges: [],
        error: "Failed to build memory graph"
      };
    }
  }

  async memoryEntity(cwd: string, entity: string): Promise<MemoryEntityDetail> {
    const trimmed = String(entity ?? "").trim();
    if (!trimmed) {
      return {
        ok: false,
        entity: "",
        incoming: [],
        outgoing: [],
        neighbors: [],
        error: "entity name is required"
      };
    }

    try {
      const { port } = await this.openMemoryPort(cwd);
      const detail = await port.queryEntity(trimmed);
      if (!detail) {
        return {
          ok: true,
          entity: trimmed,
          incoming: [],
          outgoing: [],
          neighbors: []
        };
      }
      return {
        ok: true,
        entity: String(detail.entity ?? trimmed),
        incoming: (detail.incoming ?? []).map((row) => ({
          subject: row.subject,
          predicate: row.predicate,
          source: row.source
        })),
        outgoing: (detail.outgoing ?? []).map((row) => ({
          predicate: row.predicate,
          object: row.object,
          source: row.source
        })),
        neighbors: (detail.neighbors ?? []).map((n) => ({
          name: n.name,
          degree: Number(n.degree ?? 0)
        }))
      };
    } catch (err) {
      console.warn("[equaxis-services] memoryEntity failed:", err);
      return {
        ok: false,
        entity: trimmed,
        incoming: [],
        outgoing: [],
        neighbors: [],
        error: "Failed to query memory entity"
      };
    }
  }

  async approvalsList(cwd: string): Promise<ApprovalItem[]> {
    const resolvedCwd = path.resolve(cwd);
    const config = await this.loadConfigSafe(resolvedCwd);
    const traceDir = String(config?.reliability?.traceDir ?? ".equaxis/runtime");
    const mod = await importRepoModule<ApprovalQueueModule>("src/approval-queue.mjs", this.repoRoot);
    const pending = mod.listPendingApprovals(resolvedCwd, traceDir);
    return pending.map((item) => {
      const normalizedRisk = typeof item.risk === "string" ? item.risk.trim().toLowerCase() : "";
      const risk = VALID_APPROVAL_RISKS.has(normalizedRisk) ? normalizedRisk : "high";
      const sessionId =
        typeof item.sessionId === "string" && item.sessionId.trim()
          ? item.sessionId.trim()
          : undefined;
      return {
        id: item.requestId,
        ...(sessionId ? { sessionId } : {}),
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        toolName: item.toolName,
        summary: item.summary ?? "",
        risk,
        ...(item.reason ? { reason: item.reason } : {}),
        createdAt: item.requestedAt ?? new Date().toISOString(),
        status: "pending"
      };
    });
  }

  /** 将已取消/中止/退出子进程的挂起审批在文件队列中标记为拒绝，防止残留为孤儿待审批项 */
  async dismissQueuedApprovals(
    cwd: string,
    approvalIds: readonly string[],
    reason?: string
  ): Promise<number> {
    const uniqueIds = [
      ...new Set(approvalIds.map((id) => String(id ?? "").trim()).filter(Boolean))
    ];
    if (!cwd || !cwd.trim() || uniqueIds.length === 0) return 0;
    const resolvedCwd = path.resolve(cwd);
    const config = await this.loadConfigSafe(resolvedCwd);
    const traceDir = String(config?.reliability?.traceDir ?? ".equaxis/runtime");
    const mod = await importRepoModule<ApprovalQueueModule>("src/approval-queue.mjs", this.repoRoot);
    const root = mod.approvalRoot(resolvedCwd, traceDir);
    const roots = mod.approvalCandidateRoots?.(resolvedCwd, traceDir) ?? [root];
    let dismissed = 0;
    const noteMeta = reason?.trim() ? { note: reason.trim() } : null;
    for (const id of uniqueIds) {
      const hasRequest = roots.some((cand) => fs.existsSync(mod.approvalRequestPath(cand, id)));
      const hasDecision = roots.some((cand) => fs.existsSync(mod.approvalDecisionPath(cand, id)));
      if (hasRequest && !hasDecision) {
        mod.writeApprovalDecision(resolvedCwd, traceDir, id, "deny", noteMeta);
        dismissed += 1;
      }
    }
    if (dismissed > 0) {
      this.harnessCache.delete(resolvedCwd);
    }
    return dismissed;
  }

  clearHarnessCache(cwd?: string): void {
    if (!cwd || !cwd.trim()) {
      this.harnessCache.clear();
      return;
    }
    this.harnessCache.delete(path.resolve(cwd));
  }

  async approvalsResolve(
    cwd: string,
    id: string,
    decision: ApprovalDecision,
    responseValue?: string,
    options?: { emitCallback?: boolean }
  ): Promise<{ ok: boolean }> {
    const resolvedCwd = path.resolve(cwd);
    const config = await this.loadConfigSafe(resolvedCwd);
    const traceDir = String(config?.reliability?.traceDir ?? ".equaxis/runtime");
    const mod = await importRepoModule<ApprovalQueueModule>("src/approval-queue.mjs", this.repoRoot);
    const queueDecision: "approve" | "deny" = decision === "approve_session" ? "approve" : decision;
    // Recheck after all IPC/config awaits. A click can arrive after another
    // window has settled the request, or after the tool has timed out.
    const pending = mod.listPendingApprovals(resolvedCwd, traceDir).find(item => item.requestId === id);
    if (!pending || pending.toolName === "ask_user" ||
        (queueDecision === "approve" && pending.risk?.trim().toLowerCase() === "blocked")) {
      return { ok: false };
    }
    try {
      mod.writeApprovalDecision(resolvedCwd, traceDir, id, queueDecision, {
        exclusive: true, ...(responseValue ? { note: responseValue } : {})
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return { ok: false };
      throw err;
    }
    this.harnessCache.delete(resolvedCwd);
    if (options?.emitCallback !== false) {
      this.onApprovalResolvedCallback?.({ cwd: resolvedCwd, id, decision, responseValue });
    }
    return { ok: true };
  }

  /**
   * 读取项目 Companion 状态概览（优先用户隔离目录，兼容历史工作区目录）；若尚未初始化则绝不写盘，直接返回空态。
   */
  async companionOverview(cwd: string): Promise<CompanionOverviewData> {
    const resolvedCwd = path.resolve(cwd);
    const companionDir =
      listDesktopProjectCompanionCandidateDirs(resolvedCwd).find((dir) => fs.existsSync(dir)) ??
      resolveDesktopProjectCompanionDir(resolvedCwd);
    if (!fs.existsSync(companionDir)) {
      return {
        available: false,
        dir: companionDir,
        teammates: [],
        tasks: [],
        feed: [],
        routines: [],
        budget: { ...EMPTY_COMPANION_BUDGET, teammates: [] }
      };
    }

    const { CompanionStore } = await importRepoModule<CompanionStoreModule>(
      "src/companion-store.mjs",
      this.repoRoot
    );
    const store = CompanionStore.open(companionDir);
    const teammates = store.listTeammates();
    const nameById = new Map(teammates.map((tm) => [tm.id, tm.name]));
    const tasks = store
      .listTasks()
      .map((task) => ({
        ...task,
        teammateName: nameById.get(task.teammateId) ?? task.teammateId
      }))
      .sort((a, b) => Date.parse(b.createdAt || "0") - Date.parse(a.createdAt || "0"))
      .slice(0, 60);
    const feed = store.readFeed(50).slice().reverse();
    const routines = store.listRoutines();
    const budget = store.getBudgetConfig();

    return {
      available: true,
      dir: companionDir,
      teammates,
      tasks,
      feed,
      routines,
      budget
    };
  }

  /**
   * 向工作区 Companion 队友 FIFO 队列提交真实任务并返回最新团队概览。
   */
  async companionSubmitTask(
    cwd: string,
    params: { teammate: string; instruction: string; priority?: number }
  ): Promise<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }> {
    const resolvedCwd = path.resolve(cwd);
    const teammate = String(params?.teammate ?? "").trim();
    const instruction = String(params?.instruction ?? "").trim();
    if (!teammate) throw new Error("必须指定目标 Companion 队友名称");
    if (!instruction) throw new Error("任务指令不能为空");

    const companionDir = listDesktopProjectCompanionCandidateDirs(resolvedCwd).find((dir) =>
      fs.existsSync(dir)
    );
    if (!companionDir) {
      throw new Error("当前项目尚未初始化 Companion 队友目录，请先创建队友后再提交任务");
    }

    const { CompanionStore } = await importRepoModule<CompanionStoreModule>(
      "src/companion-store.mjs",
      this.repoRoot
    );
    const store = CompanionStore.open(companionDir);
    const created = store.enqueue(teammate, instruction, {
      runSource: "desktop",
      ...(typeof params.priority === "number" && Number.isFinite(params.priority)
        ? { priority: params.priority }
        : {})
    });
    const tm = store.listTeammates().find((item) => item.id === created.teammateId);
    const overview = await this.companionOverview(resolvedCwd);
    return {
      ok: true,
      task: {
        ...created,
        teammateName: tm?.name ?? teammate
      },
      overview
    };
  }
}
