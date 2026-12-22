/**
 * 基于 Hub Daemon 的常驻托管 `AgentBackend` 实现（`kind = "hub"`）。
 * 单向依赖 `./hub-daemon-core.js` 与 `./hub-daemon-types.js`，通过游标轮询消费远端事件流。
 */

import crypto from "node:crypto";
import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  PermissionMode,
  SessionApprovalRuleItem
} from "../shared/protocol.js";
import type {
  AgentBackend,
  AgentBackendExitEvent,
  AgentBackendPromptParams,
  AgentBackendPromptResult,
  AgentBackendStartOptions,
  AgentBackendState
} from "./agent-backend.js";
import { DEFAULT_POLL_INTERVAL_MS, HubDaemonClient } from "./hub-daemon-core.js";
import {
  AdaptivePollBackoff,
  HubDaemonClientError,
  normalizeTraceContextInput,
  type HubSessionSummary
} from "./hub-daemon-types.js";

export interface HubDaemonBackendOptions {
  client: HubDaemonClient;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  initialCursor?: number;
  terminateRemoteOnStop?: boolean;
  onGapDetected?: (info: {
    sessionId: string;
    sinceCursor: number;
    oldestCursor: number;
    latestCursor: number;
  }) => void;
}

const STREAM_EVENT_TYPE_MAP: Record<AgentStreamEvent["type"], true> = {
  status: true, message_start: true, text_delta: true, thinking_delta: true,
  tool_start: true, tool_update: true, tool_end: true, message_end: true,
  error: true, agent_end: true, compaction_start: true, compaction_end: true,
  auto_retry_start: true, auto_retry_end: true, thinking_level_changed: true,
  system_notice: true, approval_requested: true, approval_resolved: true, verification: true,
  todo_updated: true, swarm_updated: true, swarm_board_message: true, notification_dispatch: true
};
const STREAM_EVENT_TYPES = new Set<string>(Object.keys(STREAM_EVENT_TYPE_MAP));

/**
 * 基于 Hub Daemon 的常驻托管 `AgentBackend` 实现（`kind = "hub"`）。
 *
 * 通过单调递增游标增量轮询 `GET /sessions/events` 消费事件流；
 * `detach()` 与默认 `stop()` 仅断开本地订阅并向 `/detach` 上报保留状态，
 * 绝不杀死远端 Hub 托管会话进程（除非显式传入 `terminateRemote: true`）。
 */
export class HubDaemonBackend implements AgentBackend {
  readonly kind = "hub" as const;

  private readonly client: HubDaemonClient;
  private readonly pollIntervalMs: number;
  private readonly terminateRemoteOnStop: boolean;
  private readonly onGapDetected?: HubDaemonBackendOptions["onGapDetected"];
  private readonly pollBackoff: AdaptivePollBackoff;
  private lastPollEventCount = 0;
  private consecutivePollFailures = 0;
  private nextPollDueAtMs = 0;

  private sessionId = "";
  private cwd = "";
  private sessionFile?: string;
  private permissionMode: PermissionMode = "default";
  private model?: { provider: string; id: string };
  private thinkingLevel?: string;
  private pid?: number;
  private startOptions?: AgentBackendStartOptions;
  private traceContext?: { traceId: string; parentSpanId?: string };
  private isRunning = false;
  private alive = false;
  private detached = false;
  private stopping = false;
  private lastCursor = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private activePollPromise: Promise<void> | null = null;
  private readonly pendingApprovals = new Map<string, ApprovalItem>();
  private readonly sessionApprovalRules = new Map<string, SessionApprovalRuleItem>();
  private readonly eventListeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly exitListeners = new Set<(info: AgentBackendExitEvent) => void>();

  constructor(options: HubDaemonBackendOptions) {
    this.client = options.client;
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" && options.pollIntervalMs >= 10
        ? options.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS;
    this.lastCursor =
      typeof options.initialCursor === "number" && options.initialCursor >= 0
        ? Math.floor(options.initialCursor)
        : 0;
    this.terminateRemoteOnStop = Boolean(options.terminateRemoteOnStop);
    this.onGapDetected = options.onGapDetected;
    this.pollBackoff = new AdaptivePollBackoff({ minIntervalMs: this.pollIntervalMs, maxIntervalMs: options.maxPollIntervalMs ?? 2000 });
  }

  onEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onExit(listener: (info: AgentBackendExitEvent) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  private emit(event: AgentStreamEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // catch-ok: 隔离单个事件订阅者异常，防止影响其他监听方
      }
    }
  }

  private emitExit(info: AgentBackendExitEvent): void {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // catch-ok: 隔离退出监听器异常，避免影响后续清理
      }
    }
  }

  getLastCursor(): number {
    return this.lastCursor;
  }

  isAlive(): boolean {
    return this.alive && !this.detached && !this.stopping;
  }

  private clearPollTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getCurrentPollIntervalMs(): number {
    return this.pollBackoff.currentDelayMs();
  }

  wakePoll(): void {
    const resetMs = this.pollBackoff.reset();
    if (!this.alive || this.detached || this.stopping) return;
    if (this.pollTimer && this.nextPollDueAtMs - Date.now() > resetMs) {
      this.scheduleNextPoll(resetMs);
    }
  }

  private scheduleNextPoll(delayMs: number = this.pollBackoff.currentDelayMs()): void {
    this.clearPollTimer();
    if (!this.alive || this.detached || this.stopping) return;
    this.nextPollDueAtMs = Date.now() + delayMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.nextPollDueAtMs = 0;
      void this.pollAndReschedule();
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private async pollAndReschedule(): Promise<void> {
    if (!this.alive || this.detached || this.stopping) return;
    let hasMore = false;
    let pollFailed = false;
    try {
      hasMore = await this.pollOnce();
      this.consecutivePollFailures = 0;
    } catch (err) {
      pollFailed = true;
      this.consecutivePollFailures += 1;
      this.markDeadIfSessionGone(err);
      if (this.alive && !this.detached && !this.stopping && this.consecutivePollFailures >= 6) {
        const probeOk = await this.syncSnapshotFallback()
          .then(() => true)
          .catch(() => false);
        if (!probeOk && this.alive && !this.detached && !this.stopping) {
          this.emit({
            sessionId: this.sessionId,
            type: "system_notice",
            level: "warn",
            message: `Hub daemon event polling failed ${this.consecutivePollFailures} times consecutively; session marked disconnected.`
          });
          this.markSessionDead(1, null);
          return;
        }
        if (probeOk) this.consecutivePollFailures = 0;
      }
    }
    if (this.alive && !this.detached && !this.stopping) {
      const active =
        !pollFailed &&
        (hasMore || this.isRunning || this.lastPollEventCount > 0 || this.pendingApprovals.size > 0);
      const nextDelay = hasMore ? 0 : this.pollBackoff.onPollResult({ active });
      this.scheduleNextPoll(nextDelay);
    }
  }

  private applySessionSnapshot(summary: HubSessionSummary | undefined): void {
    if (!summary) return;
    const prevRunning = this.isRunning;
    this.isRunning = Boolean(summary.isRunning);
    if (summary.sessionFile) this.sessionFile = summary.sessionFile;
    if (typeof summary.pid === "number") this.pid = summary.pid;
    if (summary.model?.provider && summary.model?.modelId) {
      this.model = { provider: summary.model.provider, id: summary.model.modelId };
    }
    if (summary.thinkingLevel) this.thinkingLevel = summary.thinkingLevel;
    if (summary.permissionMode) this.permissionMode = summary.permissionMode;

    const nextIds = new Set<string>();
    for (const item of summary.pendingApprovals ?? []) {
      const aid = String(item.id || item.approvalId || "");
      if (!aid) continue;
      nextIds.add(aid);
      const normalized: ApprovalItem = {
        id: aid,
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        toolName: item.toolName,
        summary: item.summary,
        risk: item.risk,
        createdAt: item.createdAt,
        status: item.status,
        ...(item.interactionKind ? { interactionKind: item.interactionKind } : {}),
        ...(item.dialogMethod ? { dialogMethod: item.dialogMethod } : {}),
        ...(Array.isArray(item.options) ? { options: item.options } : {}),
        ...(item.placeholder ? { placeholder: item.placeholder } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
        ...(item.allowHint ? { allowHint: item.allowHint } : {}),
        ...(item.signature ? { signature: item.signature } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
        ...(item.isEscalation !== undefined ? { isEscalation: item.isEscalation } : {}),
        ...(item.rememberForSession !== undefined
          ? { rememberForSession: item.rememberForSession }
          : {})
      };
      const existing = this.pendingApprovals.get(aid);
      if (!existing) {
        this.pendingApprovals.set(aid, normalized);
        this.emit({
          sessionId: this.sessionId,
          type: "approval_requested",
          approval: normalized
        });
      } else if (
        (!existing.options && normalized.options) ||
        (!existing.interactionKind && normalized.interactionKind)
      ) {
        this.pendingApprovals.set(aid, normalized);
      }
    }
    for (const existingId of [...this.pendingApprovals.keys()]) {
      if (!nextIds.has(existingId)) {
        this.pendingApprovals.delete(existingId);
        this.emit({ sessionId: this.sessionId, type: "approval_resolved", id: existingId, decision: "deny", outcome: "cancelled", reason: "Approval no longer pending on Hub daemon" });
      }
    }

    if (Array.isArray(summary.sessionApprovalRules)) {
      this.sessionApprovalRules.clear();
      for (const rule of summary.sessionApprovalRules) {
        if (rule?.id) {
          this.sessionApprovalRules.set(rule.id, rule);
        }
      }
    }

    if (prevRunning !== this.isRunning) {
      this.emit({
        sessionId: this.sessionId,
        type: "status",
        isRunning: this.isRunning
      });
    }

    if (summary.status === "stopped" || summary.status === "exited" || summary.status === "error") {
      this.markSessionDead(summary.status === "stopped" ? 0 : 1);
    }
  }

  private markSessionDead(code: number | null = 1, signal: NodeJS.Signals | null = null): void {
    if (!this.alive) return;
    this.alive = false;
    this.isRunning = false;
    this.clearPollTimer();
    this.emitExit({ code, signal });
  }

  private markDeadIfSessionGone(err: unknown): void {
    if (!(err instanceof HubDaemonClientError)) return;
    if (
      err.code === "ESESSIONDEAD" ||
      err.code === "ESESSIONNOTFOUND" ||
      (err.status === 409 && /not alive/i.test(err.message)) ||
      (err.status === 404 && /Managed session not found/i.test(err.message))
    ) {
      this.markSessionDead(1, null);
    }
  }

  private async syncSnapshotFallback(): Promise<void> {
    const sessions = await this.client.listSessions({ sessionId: this.sessionId });
    const match = sessions.find((s) => s.sessionId === this.sessionId);
    if (!match) {
      if (this.alive && !this.stopping) this.markSessionDead(1, null);
      return;
    }
    this.applySessionSnapshot(match);
  }

  async pollOnce(): Promise<boolean> {
    if (!this.sessionId || (!this.alive && !this.stopping)) return false;
    while (this.activePollPromise) {
      await this.activePollPromise.catch(() => {});
      if (!this.alive && !this.stopping) return false;
    }

    let hasMore = false;
    this.activePollPromise = (async () => {
      const page = await this.client.getEvents({
        sessionId: this.sessionId,
        since: this.lastCursor,
        limit: 200
      });
      if (!this.alive || this.detached) return;

      const prevCursor = this.lastCursor;
      const cursorRewound = page.latestCursor < prevCursor;
      if (cursorRewound || page.gap) {
        if (cursorRewound) {
          this.lastCursor = 0;
        }
        this.onGapDetected?.({
          sessionId: this.sessionId,
          sinceCursor: prevCursor,
          oldestCursor: page.oldestCursor,
          latestCursor: page.latestCursor
        });
        await this.syncSnapshotFallback().catch(() => {});
        if (!this.alive || this.detached) return;
        this.emit({
          sessionId: this.sessionId,
          type: "system_notice",
          level: "warn",
          message: cursorRewound
            ? `Event cursor rewound (since=${prevCursor}, latest=${page.latestCursor}); reset cursor to 0 and synchronized session snapshot.`
            : `Event cursor gap detected (since=${prevCursor}, oldest=${page.oldestCursor}); synchronized session snapshot.`
        });
        // cursorRewound 直接返回防底部覆写归零游标；page.gap 已应用权威快照，跳至 latestCursor 避免旧事件倒灌
        if (!cursorRewound && page.latestCursor > this.lastCursor) {
          this.lastCursor = page.latestCursor;
        }
        this.lastPollEventCount = 0;
        hasMore = cursorRewound ? page.latestCursor > 0 : false;
        return;
      }

      for (const rawEv of page.events) {
        if (!this.alive || this.detached) break;
        if (typeof rawEv.cursor === "number" && rawEv.cursor > this.lastCursor) {
          this.lastCursor = rawEv.cursor;
        }
        const ev = rawEv as unknown as AgentStreamEvent & { status?: string; code?: number | null; signal?: string | null };
        if ((ev as { type: string }).type === "session_exit") {
          this.markSessionDead(
            typeof ev.code === "number" ? ev.code : 1,
            typeof ev.signal === "string" ? (ev.signal as NodeJS.Signals) : null
          );
          break;
        }
        if (ev.type === "status") {
          this.isRunning = Boolean(ev.isRunning);
        } else if (
          (ev.type === "message_start" || ev.type === "message_end") &&
          typeof ev.modelLabel === "string" &&
          ev.modelLabel.trim()
        ) {
          const label = ev.modelLabel.trim();
          const slashIdx = label.indexOf("/");
          if (slashIdx > 0 && slashIdx < label.length - 1) {
            this.model = {
              provider: label.slice(0, slashIdx),
              id: label.slice(slashIdx + 1)
            };
          }
        } else if (ev.type === "thinking_level_changed" && typeof ev.level === "string" && ev.level.trim()) {
          this.thinkingLevel = ev.level.trim();
        } else if (ev.type === "approval_requested" && ev.approval?.id) {
          this.pendingApprovals.set(ev.approval.id, ev.approval);
        } else if (ev.type === "approval_resolved" && ev.id) {
          this.pendingApprovals.delete(ev.id);
        }
        if (STREAM_EVENT_TYPES.has(ev.type)) {
          this.emit(ev);
        }
      }

      if (!page.hasMore && page.latestCursor > this.lastCursor) {
        this.lastCursor = page.latestCursor;
      }
      this.lastPollEventCount = page.events.length;
      hasMore = Boolean(page.hasMore);
    })();

    try {
      await this.activePollPromise;
    } finally {
      this.activePollPromise = null;
    }
    return hasMore;
  }

  async start(options: AgentBackendStartOptions): Promise<void> {
    this.sessionId = options.sessionId;
    this.cwd = path.resolve(options.cwd);
    this.sessionFile = options.sessionFile;
    this.permissionMode = options.permissionMode ?? "default";
    this.thinkingLevel = options.thinkingLevel;
    this.startOptions = { ...options };
    this.detached = false;
    this.stopping = false;

    const normalizedStartTrace = normalizeTraceContextInput(options.traceContext);
    this.traceContext = {
      traceId: normalizedStartTrace?.traceId ?? crypto.randomBytes(16).toString("hex"),
      parentSpanId: normalizedStartTrace?.parentSpanId ?? crypto.randomBytes(8).toString("hex")
    };

    await this.client.attach({ sessionIds: [this.sessionId] }).catch(() => {});
    const ensured = await this.client.ensureSession({ ...options, cwd: this.cwd, traceContext: this.traceContext });

    this.alive = true;
    this.isRunning = Boolean(ensured.session?.isRunning);
    if (ensured.session?.sessionFile) this.sessionFile = ensured.session.sessionFile;
    if (typeof ensured.session?.pid === "number") this.pid = ensured.session.pid;
    const resolvedModel = ensured.session?.model ?? options.model;
    if (resolvedModel?.provider && resolvedModel?.modelId) {
      this.model = { provider: resolvedModel.provider, id: resolvedModel.modelId };
    }
    if (ensured.session?.thinkingLevel) this.thinkingLevel = ensured.session.thinkingLevel;
    this.applySessionSnapshot(ensured.session);
    // A stable session ID can outlive multiple backend processes. Only replay
    // events from the current process, even when attaching from another window.
    if (typeof ensured.startCursor === "number" && ensured.startCursor > this.lastCursor) {
      this.lastCursor = ensured.startCursor;
    } else if (!ensured.reused && this.lastCursor === 0) {
      const initCursor = ensured.startCursor ?? ensured.latestCursor;
      if (typeof initCursor === "number" && initCursor > 0) this.lastCursor = initCursor;
    }

    this.pollBackoff.reset();
    if (ensured.reused || this.lastCursor > 0) {
      await this.pollOnce().catch(() => {});
    }

    this.scheduleNextPoll();
  }

  async detach(): Promise<void> {
    if (this.detached && !this.alive) return;
    this.detached = true;
    this.alive = false;
    this.clearPollTimer();

    await this.client
      .detach([
        {
          sessionId: this.sessionId,
          cwd: this.cwd,
          status: this.isRunning ? "running" : "idle",
          lastCursor: this.lastCursor,
          pendingApprovals: this.getPendingApprovals()
        }
      ])
      .catch(() => {});
  }

  async stop(options?: { terminateRemote?: boolean }): Promise<void> {
    const terminate = options?.terminateRemote ?? this.terminateRemoteOnStop;
    if (!terminate) {
      await this.detach();
      return;
    }

    this.stopping = true;
    this.alive = false;
    this.clearPollTimer();
    try {
      if (this.sessionId) {
        await this.client.stopSession(this.sessionId);
      }
    } finally {
      this.isRunning = false;
      this.pendingApprovals.clear();
      this.stopping = false;
    }
  }

  async prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult> {
    if (!this.alive || this.detached) {
      throw new HubDaemonClientError("Hub daemon backend is not active", "ENOTALIVE");
    }
    const initialBehavior = params.streamingBehavior ?? (this.isRunning ? "steer" : undefined);
    const paramTrace = normalizeTraceContextInput(params.traceContext);
    const turnTrace = this.traceContext || paramTrace
      ? {
          traceId: paramTrace?.traceId ?? this.traceContext?.traceId ?? crypto.randomBytes(16).toString("hex"),
          parentSpanId: paramTrace?.parentSpanId ?? crypto.randomBytes(8).toString("hex")
        }
      : undefined;
    const sendPrompt = (streamingBehavior?: "steer" | "followUp") =>
      this.client.promptSession({
        sessionId: this.sessionId,
        message: params.message,
        images: params.images,
        streamingBehavior,
        ...(turnTrace ? { traceContext: turnTrace } : {})
      });
    let res: { ok: boolean; accepted?: boolean; disposition?: string; stopReason?: string };
    try {
      res = await sendPrompt(initialBehavior);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!initialBehavior && /already processing|specify streamingBehavior/i.test(msg)) {
        this.isRunning = true;
        res = await sendPrompt("steer");
      } else {
        this.markDeadIfSessionGone(err);
        throw err;
      }
    }
    if (res.disposition === "started") {
      this.isRunning = true;
    }
    this.wakePoll();
    await this.pollOnce().catch(() => {});
    return {
      disposition: res.disposition ?? "started",
      ...(res.stopReason ? { stopReason: res.stopReason } : {})
    };
  }

  async abort(): Promise<void> {
    if (!this.sessionId) return;
    this.wakePoll();
    try {
      await this.client.abortSession(this.sessionId);
    } catch (err) {
      this.markDeadIfSessionGone(err);
      throw err;
    }
    await this.pollOnce().catch(() => {});
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const prevMode = this.permissionMode;
    this.permissionMode = mode;
    this.wakePoll();
    if (this.sessionId && this.alive) {
      try {
        await this.client.setSessionMode(this.sessionId, mode);
      } catch (err) {
        this.permissionMode = prevMode;
        this.markDeadIfSessionGone(err);
        throw err;
      }
    }
  }

  private isLegacyRouteMissing(err: unknown): boolean {
    if (!(err instanceof HubDaemonClientError) || err.status !== 404) return false;
    if (err.code === "ESESSIONNOTFOUND") return false;
    return !/Managed session not found/i.test(err.message);
  }

  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    if (!this.sessionId || !this.isAlive()) {
      throw new HubDaemonClientError("Hub daemon backend is not active", "ENOTALIVE");
    }
    this.wakePoll();
    try {
      const updated = await this.client.setSessionModel(this.sessionId, provider, modelId);
      this.model = updated;
      return updated;
    } catch (err) {
      if (!this.isLegacyRouteMissing(err)) {
        this.markDeadIfSessionGone(err);
        throw err;
      }
      const ensured = await this.client.ensureSession({
        sessionId: this.sessionId,
        cwd: this.cwd,
        sessionFile: this.sessionFile,
        permissionMode: this.permissionMode,
        model: { provider, modelId },
        thinkingLevel: this.thinkingLevel,
        executionEnv: this.startOptions?.executionEnv,
        sshHost: this.startOptions?.sshHost,
        env: this.startOptions?.env,
        args: this.startOptions?.args
      });
      if (ensured.session?.model?.provider && ensured.session?.model?.modelId) {
        this.model = {
          provider: ensured.session.model.provider,
          id: ensured.session.model.modelId
        };
      }
      if (this.model?.provider !== provider || this.model?.id !== modelId) {
        throw new HubDaemonClientError(
          `Hub daemon failed to switch model to ${provider}/${modelId}`,
          "EMODELSYNCFAILED"
        );
      }
      return this.model;
    }
  }

  async setThinkingLevel(level: string): Promise<string> {
    if (!this.sessionId || !this.isAlive()) {
      throw new HubDaemonClientError("Hub daemon backend is not active", "ENOTALIVE");
    }
    try {
      const actual = await this.client.setSessionThinkingLevel(this.sessionId, level);
      this.thinkingLevel = actual || level;
      return this.thinkingLevel;
    } catch (err) {
      if (!this.isLegacyRouteMissing(err)) {
        this.markDeadIfSessionGone(err);
        throw err;
      }
      const ensured = await this.client.ensureSession({
        sessionId: this.sessionId,
        cwd: this.cwd,
        sessionFile: this.sessionFile,
        permissionMode: this.permissionMode,
        model: this.model ? { provider: this.model.provider, modelId: this.model.id } : undefined,
        thinkingLevel: level,
        executionEnv: this.startOptions?.executionEnv,
        sshHost: this.startOptions?.sshHost,
        env: this.startOptions?.env,
        args: this.startOptions?.args
      });
      if (ensured.session?.thinkingLevel) {
        this.thinkingLevel = ensured.session.thinkingLevel;
      }
      if (!this.thinkingLevel) {
        throw new HubDaemonClientError(
          `Hub daemon failed to switch thinking level to ${level}`,
          "ETHINKINGSYNCFAILED"
        );
      }
      return this.thinkingLevel;
    }
  }

  async compact(customInstructions?: string): Promise<unknown> {
    if (!this.sessionId || !this.isAlive()) {
      throw new HubDaemonClientError("Hub daemon backend is not active", "ENOTALIVE");
    }
    try {
      return await this.client.compactSession(this.sessionId, customInstructions);
    } catch (err) {
      this.markDeadIfSessionGone(err);
      throw err;
    }
  }

  async getState(): Promise<AgentBackendState> {
    if (this.sessionId && !this.detached) {
      await this.syncSnapshotFallback().catch(() => {});
    }
    return {
      isRunning: this.isRunning,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      permissionMode: this.permissionMode,
      pid: this.pid
    };
  }

  async resolveApprovalRemote(
    approvalId: string,
    decision: ApprovalDecision,
    responseValue?: string,
    opts?: { hadLocal?: boolean }
  ): Promise<boolean> {
    if (!this.sessionId) return false;
    const hadLocal = opts?.hadLocal ?? this.pendingApprovals.has(approvalId);
    try {
      await this.client.resolveApproval({
        approvalId,
        decision,
        sessionId: this.sessionId,
        ...(responseValue !== undefined ? { responseValue } : {})
      });
      this.pendingApprovals.delete(approvalId);
      this.wakePoll();
      await this.pollOnce().catch(() => {});
      return true;
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        if (hadLocal) {
          this.pendingApprovals.delete(approvalId);
          this.emit({ sessionId: this.sessionId, type: "approval_resolved", id: approvalId, decision, outcome: "cancelled", reason: "Approval no longer pending on Hub daemon" });
        }
        void this.syncSnapshotFallback().catch(() => {});
        return false;
      }
      throw err;
    }
  }

  resolveApprovalDialog(approvalId: string, decision: ApprovalDecision, responseValue?: string): boolean {
    if (!this.pendingApprovals.has(approvalId)) return false;
    this.wakePoll();
    void this.resolveApprovalRemote(approvalId, decision, responseValue, { hadLocal: true }).catch((err) => {
      console.warn("[hub-daemon-client] resolveApprovalDialog remote sync failed:", err instanceof Error ? err.message : String(err));
      void this.syncSnapshotFallback().catch(() => {});
    });
    return true;
  }

  getPendingApprovals(): ApprovalItem[] { return [...this.pendingApprovals.values()]; }
  listSessionApprovalRules(): SessionApprovalRuleItem[] { return [...this.sessionApprovalRules.values()]; }

  async revokeSessionApprovalRule(idOrSignature?: string): Promise<number> {
    if (!this.sessionId) return 0;
    const target = typeof idOrSignature === "string" ? idOrSignature.trim() : "";
    const res = await this.client.revokeApprovalRule({
      sessionId: this.sessionId,
      ...(target
        ? { idOrSignature: target, ...(target.includes(":") ? { signature: target } : { id: target }) }
        : {})
    });
    this.sessionApprovalRules.clear();
    for (const rule of res.rules) {
      if (rule?.id) this.sessionApprovalRules.set(rule.id, rule);
    }
    return res.removed;
  }
}

