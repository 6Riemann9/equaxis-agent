import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  PERMISSION_MODES,
  type AgentStreamEvent,
  type ApprovalDecision,
  type ApprovalItem,
  type PermissionMode,
  type SessionApprovalRuleItem
} from "../shared/protocol.js";
import type {
  AgentBackend,
  AgentBackendExitEvent,
  AgentBackendPromptParams,
  AgentBackendPromptResult,
  AgentBackendStartOptions,
  AgentBackendState
} from "./agent-backend.js";
import {
  AdaptivePollBackoff, DEFAULT_ENSURE_SESSION_TIMEOUT_MS, DEFAULT_HUB_PORT,
  EventCursorRingBuffer, HubDaemonClientError, buildTraceHttpHeaders, normalizeTraceContextInput,
  resolveEnsureSessionTimeoutMs,
  type AdaptivePollBackoffOptions, type CursoredAgentEvent, type EventCursorQueryResult,
  type HubDaemonClientOptions, type HubDaemonStatus, type HubEnsureSessionParams,
  type HubEnsureSessionResult, type HubEventsPage, type HubSessionApprovalItem,
  type HubSessionSummary, type HubTraceContext
} from "./hub-daemon-types.js";
import {
  assertLoopbackHost,
  formatHostForHeader,
  isPidAlive,
  readFirstExistingText,
  readHubLogTailSafe,
  readJsonSafe
} from "./hub-daemon-fs-utils.js";
import { resolveRepoRoot } from "./paths.js";

export {
  AdaptivePollBackoff, DEFAULT_ENSURE_SESSION_TIMEOUT_MS, DEFAULT_HUB_PORT,
  EventCursorRingBuffer, HubDaemonClientError, resolveEnsureSessionTimeoutMs
};
export type {
  AdaptivePollBackoffOptions, CursoredAgentEvent, EventCursorQueryResult, HubDaemonClientOptions,
  HubDaemonStatus, HubEnsureSessionParams, HubEnsureSessionResult, HubEventsPage,
  HubSessionApprovalItem, HubSessionSummary, HubTraceContext
};

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

interface HubConnectionEndpoint {
  host: string;
  port: number;
  token: string;
}

/**
 * 纯 Loopback HTTP Hub Daemon 客户端（零 `importRepoModule` 依赖）。
 *
 * 读取 `~/.equaxis/hub/hub.state.json`（兼容 `state.json`）与 `hub.token`（兼容 `token`），
 * 严格经 `X-Equaxis-Token` 请求头与 `127.0.0.1` 回环控制面通信，并在开启 `autoStart` 时按需拉起守护进程。
 */
export class HubDaemonClient {
  readonly stateDir: string;
  readonly repoRoot: string;
  readonly hubCliPath: string;
  readonly defaultPort: number = DEFAULT_HUB_PORT;
  readonly autoStart: boolean;
  readonly clientId: string;
  readonly clientType: string;
  readonly label: string;

  private readonly hasExplicitStateDir: boolean;
  private readonly explicitHost?: string;
  private readonly explicitPort?: number;
  private readonly explicitToken?: string;
  private readonly requestTimeoutMs: number;
  private readonly spawnImpl: typeof spawn;
  private startingPromise: Promise<HubConnectionEndpoint> | null = null;

  constructor(options: HubDaemonClientOptions = {}) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    const envStateDir = process.env.EQUAXIS_HUB_STATE_DIR?.trim();
    // 显式传入或通过环境变量指定 stateDir 时，拉起 CLI 子进程需同步透传 --state-dir
    this.hasExplicitStateDir = Boolean(options.stateDir?.trim() || envStateDir);
    this.stateDir = path.resolve(
      options.stateDir?.trim() ||
        envStateDir ||
        path.join(
          process.env.EQUAXIS_HOME?.trim() || process.env.EQUAXIS_E2E_HOME?.trim() || os.homedir(),
          ".equaxis",
          "hub"
        )
    );
    this.hubCliPath = path.resolve(
      options.hubCliPath?.trim() || path.join(this.repoRoot, "scripts", "hub-daemon.mjs")
    );
    this.explicitHost = options.host ? assertLoopbackHost(options.host) : undefined;
    // 未显式传 port 时尊重合法环境变量 EQUAXIS_HUB_PORT（含 0 动态分配）
    if (options.port !== undefined) {
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
        throw new HubDaemonClientError(
          `Invalid Hub daemon port: ${String(options.port)}`,
          "EINVALPORT"
        );
      }
      this.explicitPort = options.port;
    } else {
      const rawEnvPort = process.env.EQUAXIS_HUB_PORT?.trim() ?? "";
      const envPortNum = rawEnvPort !== "" ? Number(rawEnvPort) : Number.NaN;
      if (
        rawEnvPort !== "" &&
        Number.isInteger(envPortNum) &&
        envPortNum >= 0 &&
        envPortNum <= 65535
      ) {
        this.explicitPort = envPortNum;
      }
    }
    this.explicitToken = options.token?.trim() || undefined;
    this.clientId =
      options.clientId?.trim() ||
      `desktop-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.clientType = options.clientType?.trim() || "desktop";
    this.label = options.label?.trim() || "Equaxis Desktop";
    this.autoStart = Boolean(options.autoStart);
    this.requestTimeoutMs =
      typeof options.requestTimeoutMs === "number" && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  getClientId(): string {
    return this.clientId;
  }

  private readStateFile(): Record<string, unknown> | null {
    const candidates = [
      path.join(this.stateDir, "hub.state.json"),
      path.join(this.stateDir, "state.json")
    ];
    for (const filePath of candidates) {
      const parsed = readJsonSafe(filePath);
      if (parsed) return parsed;
    }
    return null;
  }

  private readTokenFile(): string | null {
    return readFirstExistingText([
      path.join(this.stateDir, "hub.token"),
      path.join(this.stateDir, "token")
    ]);
  }

  private resolveEndpointFromDisk(): HubConnectionEndpoint | null {
    if (this.explicitPort && this.explicitPort > 0 && this.explicitToken) {
      return {
        host: this.explicitHost ?? "127.0.0.1",
        port: this.explicitPort,
        token: this.explicitToken
      };
    }

    const diskState = this.readStateFile();
    const token = this.explicitToken ?? this.readTokenFile();
    if (!diskState || !token) return null;

    if (diskState.status && diskState.status !== "running") {
      return null;
    }
    if (diskState.pid !== undefined && !isPidAlive(Number(diskState.pid))) {
      return null;
    }

    const port =
      this.explicitPort && this.explicitPort > 0
        ? this.explicitPort
        : Number(diskState.port ?? 0);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }

    const rawHost =
      this.explicitHost ??
      (typeof diskState.host === "string" && diskState.host.trim()
        ? diskState.host.trim()
        : "127.0.0.1");

    return {
      host: assertLoopbackHost(rawHost),
      port,
      token
    };
  }

  private httpRequestJson<T = Record<string, unknown>>(params: {
    host: string;
    port: number;
    method: "GET" | "HEAD" | "POST";
    reqPath: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }): Promise<{ status: number; json: T | null; text: string }> {
    return new Promise((resolve, reject) => {
      const connectHost = assertLoopbackHost(params.host);
      const hostHeader = `${formatHostForHeader(connectHost)}:${params.port}`;
      const payload = params.body === undefined ? null : JSON.stringify(params.body);
      const timeoutMs = params.timeoutMs ?? this.requestTimeoutMs;
      const headers: Record<string, string> = {
        ...(params.headers ?? {}),
        Host: hostHeader,
        Accept: "application/json"
      };
      if (params.token) {
        headers["X-Equaxis-Token"] = params.token;
      }
      if (payload !== null) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(Buffer.byteLength(payload));
      }

      const req = http.request(
        {
          host: connectHost,
          port: params.port,
          method: params.method,
          path: params.reqPath,
          headers,
          timeout: timeoutMs
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("error", reject);
          res.on("close", () => {
            if (!res.complete) reject(new HubDaemonClientError("Hub daemon response closed prematurely", "ECONNCLOSED"));
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: T | null = null;
            try {
              json = text ? (JSON.parse(text) as T) : null;
            } catch {
              json = null;
            }
            resolve({ status: res.statusCode ?? 0, json, text });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(
          new HubDaemonClientError(
            `Hub daemon request timed out after ${timeoutMs}ms (${params.method} ${params.reqPath})`,
            "ETIMEOUT"
          )
        );
      });
      req.on("error", (err) => {
        reject(err);
      });
      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }

  private async inspectEndpointHealth(endpoint: HubConnectionEndpoint): Promise<{
    reachable: boolean;
    compatible: boolean;
    runningSessionCount: number;
  }> {
    try {
      const res = await this.httpRequestJson<{
        ok?: boolean;
        runningSessionCount?: number;
        supportedPermissionModes?: unknown;
      }>({
        host: endpoint.host,
        port: endpoint.port,
        method: "GET",
        reqPath: "/healthz",
        timeoutMs: 1500
      });
      const reachable = res.status === 200 && Boolean(res.json?.ok);
      const supported = Array.isArray(res.json?.supportedPermissionModes)
        ? new Set(res.json.supportedPermissionModes.map((m) => String(m)))
        : null;
      const compatible = Boolean(supported && PERMISSION_MODES.every((m) => supported.has(m.id)));
      const running = Number(res.json?.runningSessionCount);
      return {
        reachable,
        compatible,
        runningSessionCount: Number.isFinite(running) && running > 0 ? running : 0
      };
    } catch {
      return { reachable: false, compatible: false, runningSessionCount: 0 };
    }
  }

  private async verifyEndpointReachable(endpoint: HubConnectionEndpoint): Promise<boolean> {
    return (await this.inspectEndpointHealth(endpoint)).reachable;
  }

  private readSanitizedHubLogTail(maxLines: number = 20): string {
    const rawTail = readHubLogTailSafe(path.join(this.stateDir, "hub.log"), maxLines);
    if (!rawTail) return "";
    const token = this.explicitToken ?? this.readTokenFile();
    if (token && token.length >= 8) {
      return rawTail.split(token).join("[REDACTED:hub_token]");
    }
    return rawTail;
  }

  private async startDaemonViaCli(): Promise<HubConnectionEndpoint> {
    if (this.startingPromise) {
      return await this.startingPromise;
    }

    this.startingPromise = (async () => {
      const args = [this.hubCliPath, "start", "--json"];
      if (this.hasExplicitStateDir || process.env.EQUAXIS_HUB_STATE_DIR?.trim()) {
        args.push("--state-dir", this.stateDir);
      }
      if (this.explicitHost) {
        args.push("--host", this.explicitHost);
      }
      if (this.explicitPort !== undefined) {
        args.push("--port", String(this.explicitPort));
      }

      const cliOutput = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = this.spawnImpl(process.execPath, args, {
            cwd: this.repoRoot,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            windowsHide: true,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"]
          });
          const stdoutDecoder = new StringDecoder("utf8");
          const stderrDecoder = new StringDecoder("utf8");
          let stdout = "";
          let stderr = "";
          let settled = false;
          const decodeChunk = (decoder: StringDecoder, chunk: unknown): string => {
            if (chunk == null) return "";
            if (typeof chunk === "string") return chunk;
            if (Buffer.isBuffer(chunk)) return decoder.write(chunk);
            return ArrayBuffer.isView(chunk)
              ? decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
              : decoder.write(Buffer.from(String(chunk)));
          };
          const startTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill("SIGKILL"); } catch { /* catch-ok: 子进程可能已提前退出 */ }
            reject(new HubDaemonClientError("Hub daemon start timed out after 20000ms", "ESTARTTIMEOUT"));
          }, 20_000);
          startTimer.unref?.();
          child.stdout?.on("data", (chunk) => { stdout += decodeChunk(stdoutDecoder, chunk); });
          child.stderr?.on("data", (chunk) => { stderr += decodeChunk(stderrDecoder, chunk); });
          child.once("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(startTimer);
            reject(err);
          });
          child.once("exit", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(startTimer);
            stdout += stdoutDecoder.end();
            stderr += stderrDecoder.end();
            resolve({ code, stdout, stderr });
          });
        }
      );

      if (cliOutput.code !== 0) {
        const msg =
          cliOutput.stderr.trim() ||
          cliOutput.stdout.trim() ||
          `hub-daemon start exited with code ${cliOutput.code ?? "null"}`;
        const logTail = this.readSanitizedHubLogTail(20);
        const logSuffix =
          logTail && !msg.includes(logTail) ? `\n--- hub.log (tail) ---\n${logTail}` : "";
        throw new HubDaemonClientError(
          `Failed to start Hub daemon: ${msg}${logSuffix}`,
          "ESTARTFAILED"
        );
      }

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const endpoint = this.resolveEndpointFromDisk();
        if (endpoint && (await this.verifyEndpointReachable(endpoint))) {
          return endpoint;
        }
        await new Promise((r) => setTimeout(r, 30));
      }

      const finalEndpoint = this.resolveEndpointFromDisk();
      if (finalEndpoint) {
        return finalEndpoint;
      }

      const logTail = this.readSanitizedHubLogTail(20);
      const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
      throw new HubDaemonClientError(
        `Hub daemon started but state/token endpoint could not be resolved${logSuffix}`,
        "ESTATEUNAVAILABLE"
      );
    })();

    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private async ensureEndpoint(): Promise<HubConnectionEndpoint> {
    const existing = this.resolveEndpointFromDisk();
    if (existing) {
      if (this.explicitPort && this.explicitToken) {
        return existing;
      }
      const health = await this.inspectEndpointHealth(existing);
      if (health.reachable) {
        if (health.compatible || !this.autoStart || health.runningSessionCount > 0) {
          return existing;
        }
        await this.httpRequestJson({
          host: existing.host,
          port: existing.port,
          method: "POST",
          reqPath: "/stop",
          token: existing.token,
          body: {},
          timeoutMs: 2000
        }).catch(() => {});
        const stopDeadline = Date.now() + 1500;
        let stillReachable = await this.verifyEndpointReachable(existing);
        while (stillReachable && Date.now() < stopDeadline) {
          await new Promise((r) => setTimeout(r, 50));
          stillReachable = await this.verifyEndpointReachable(existing);
        }
        if (stillReachable) {
          return existing;
        }
      }
    }

    if (!this.autoStart) {
      throw new HubDaemonClientError(
        `Hub daemon is not running in ${this.stateDir}`,
        "ENOTRUNNING"
      );
    }

    return await this.startDaemonViaCli();
  }

  private async requestAuthenticated<T = Record<string, unknown>>(
    method: "GET" | "POST",
    reqPath: string,
    body?: unknown,
    timeoutMs?: number,
    headers?: Record<string, string>
  ): Promise<T> {
    const endpoint = await this.ensureEndpoint();
    const res = await this.httpRequestJson<T & { ok?: boolean; error?: string; code?: string }>({
      host: endpoint.host,
      port: endpoint.port,
      method,
      reqPath,
      token: endpoint.token,
      body,
      headers,
      timeoutMs
    });

    if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
      const serverCode = typeof res.json?.code === "string" && res.json.code.trim() ? res.json.code.trim() : "ECONTROLFAILED";
      throw new HubDaemonClientError(
        res.json?.error || `Hub daemon request failed (${method} ${reqPath}, HTTP ${res.status})`,
        serverCode,
        res.status
      );
    }
    return res.json;
  }

  async isRunning(): Promise<boolean> {
    const endpoint = this.resolveEndpointFromDisk();
    if (!endpoint) return false;
    return await this.verifyEndpointReachable(endpoint);
  }

  async health(): Promise<Record<string, unknown> | null> {
    const endpoint = this.resolveEndpointFromDisk();
    if (!endpoint) return null;
    try {
      const res = await this.httpRequestJson<Record<string, unknown>>({
        host: endpoint.host,
        port: endpoint.port,
        method: "GET",
        reqPath: "/healthz",
        timeoutMs: 1500
      });
      return res.status === 200 ? res.json : null;
    } catch {
      return null;
    }
  }

  async status(): Promise<HubDaemonStatus> {
    return await this.requestAuthenticated<HubDaemonStatus>("GET", "/status");
  }

  async attach(info?: {
    clientId?: string;
    clientType?: string;
    label?: string;
    claimDetached?: boolean;
    sessionIds?: string[];
  }): Promise<Record<string, unknown>> {
    return await this.requestAuthenticated("POST", "/attach", {
      clientId: info?.clientId ?? this.clientId,
      clientType: info?.clientType ?? this.clientType,
      label: info?.label ?? this.label,
      ...(info?.claimDetached ? { claimDetached: true } : {}),
      ...(Array.isArray(info?.sessionIds) ? { sessionIds: info.sessionIds } : {})
    });
  }

  async detach(sessions: Array<Record<string, unknown>> = []): Promise<Record<string, unknown>> {
    return await this.requestAuthenticated("POST", "/detach", {
      clientId: this.clientId,
      sessions
    });
  }

  async stopDaemon(): Promise<Record<string, unknown>> {
    return await this.requestAuthenticated("POST", "/stop", {});
  }

  async ensureSession(params: HubEnsureSessionParams): Promise<HubEnsureSessionResult> {
    const cleanEnv: Record<string, string> = {};
    const unsetSet = new Set<string>(
      Array.isArray(params.unsetEnv) ? params.unsetEnv.map((k) => String(k).trim()).filter(Boolean) : []
    );
    if (params.env && typeof params.env === "object") {
      for (const [k, v] of Object.entries(params.env)) {
        if (v === undefined) {
          unsetSet.add(k);
        } else {
          cleanEnv[k] = String(v);
        }
      }
    }
    const paramsWithTrace = <T extends Record<string, unknown>>(p: T, tc?: HubTraceContext) => {
      const n = normalizeTraceContextInput(tc);
      return { payload: n ? { ...p, traceContext: n } : p, headers: buildTraceHttpHeaders(n) };
    };
    const traceContext = normalizeTraceContextInput(params.traceContext);
    const { payload, headers } = paramsWithTrace(
      { ...params, ...(params.env !== undefined ? { env: cleanEnv } : {}), ...(unsetSet.size > 0 ? { unsetEnv: [...unsetSet] } : {}) },
      traceContext
    );
    return await this.requestAuthenticated<HubEnsureSessionResult>(
      "POST",
      "/sessions/ensure",
      payload,
      resolveEnsureSessionTimeoutMs(this.requestTimeoutMs),
      headers
    );
  }

  async listSessions(filter?: { sessionId?: string; cwd?: string }): Promise<HubSessionSummary[]> {
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
    if (filter?.cwd) qs.set("cwd", filter.cwd);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestAuthenticated<{ ok: boolean; sessions: HubSessionSummary[] }>("GET", `/sessions${suffix}`);
    return Array.isArray(res.sessions) ? res.sessions : [];
  }

  async promptSession(params: {
    sessionId: string;
    message: string;
    images?: Array<{ type: "image"; data: string; mimeType: string }>;
    streamingBehavior?: "steer" | "followUp";
    traceContext?: HubTraceContext;
  }): Promise<{ ok: boolean; accepted?: boolean; disposition?: string; stopReason?: string }> {
    const tc = normalizeTraceContextInput(params.traceContext);
    return await this.requestAuthenticated(
      "POST",
      "/sessions/prompt",
      tc ? { ...params, traceContext: tc } : params,
      Math.max(this.requestTimeoutMs, 30_000),
      buildTraceHttpHeaders(tc)
    );
  }

  async abortSession(sessionId: string): Promise<void> {
    await this.requestAuthenticated(
      "POST",
      "/sessions/abort",
      { sessionId },
      Math.max(this.requestTimeoutMs, 12_000)
    );
  }

  async setSessionMode(sessionId: string, mode: PermissionMode): Promise<void> {
    await this.requestAuthenticated("POST", "/sessions/mode", { sessionId, mode });
  }

  async setSessionModel(
    sessionId: string,
    provider: string,
    modelId: string
  ): Promise<{ provider: string; id: string }> {
    const res = await this.requestAuthenticated<{
      ok?: boolean;
      data?: { provider?: string; id?: string };
      model?: { provider?: string; modelId?: string };
    }>("POST", "/sessions/model", { sessionId, provider, modelId }, Math.max(this.requestTimeoutMs, 20_000));
    return {
      provider: res?.data?.provider ?? res?.model?.provider ?? provider,
      id: res?.data?.id ?? res?.model?.modelId ?? modelId
    };
  }

  async setSessionThinkingLevel(sessionId: string, level: string): Promise<string | undefined> {
    const res = await this.requestAuthenticated<{ ok?: boolean; thinkingLevel?: string }>(
      "POST",
      "/sessions/thinking",
      { sessionId, level },
      Math.max(this.requestTimeoutMs, 20_000)
    );
    return typeof res?.thinkingLevel === "string" && res.thinkingLevel.trim()
      ? res.thinkingLevel.trim()
      : undefined;
  }

  async compactSession(sessionId: string, customInstructions?: string): Promise<unknown> {
    const res = await this.requestAuthenticated<{ data?: unknown }>(
      "POST",
      "/sessions/compact",
      { sessionId, ...(customInstructions ? { customInstructions } : {}) },
      Math.max(this.requestTimeoutMs, 180_000)
    );
    return res?.data;
  }

  async stopSession(sessionId: string): Promise<void> {
    await this.requestAuthenticated("POST", "/sessions/stop", { sessionId });
  }

  async getEvents(params?: {
    sessionId?: string;
    since?: number;
    limit?: number;
  }): Promise<HubEventsPage> {
    const qs = new URLSearchParams();
    if (params?.sessionId) qs.set("sessionId", params.sessionId);
    qs.set("since", String(Math.max(0, Math.floor(params?.since ?? 0))));
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    return await this.requestAuthenticated<HubEventsPage>(
      "GET",
      `/sessions/events?${qs.toString()}`
    );
  }

  async listApprovals(filter?: {
    sessionId?: string;
    cwd?: string;
  }): Promise<HubSessionApprovalItem[]> {
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
    if (filter?.cwd) qs.set("cwd", filter.cwd);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestAuthenticated<{
      ok: boolean;
      approvals: HubSessionApprovalItem[];
    }>("GET", `/approvals${suffix}`);
    return Array.isArray(res.approvals) ? res.approvals : [];
  }

  async resolveApproval(params: {
    approvalId: string;
    decision: ApprovalDecision;
    sessionId?: string;
    responseValue?: string;
    traceContext?: HubTraceContext;
  }): Promise<{ ok: boolean; resolved?: boolean; sessionId?: string }> {
    const traceContext = normalizeTraceContextInput(params.traceContext);
    const payload = traceContext ? { ...params, traceContext } : params;
    return await this.requestAuthenticated(
      "POST",
      "/approvals/resolve",
      payload,
      undefined,
      buildTraceHttpHeaders(traceContext)
    );
  }

  async listApprovalRules(filter?: {
    sessionId?: string;
    cwd?: string;
  }): Promise<SessionApprovalRuleItem[]> {
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", filter.sessionId);
    if (filter?.cwd) qs.set("cwd", filter.cwd);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestAuthenticated<{
      ok: boolean;
      rules: SessionApprovalRuleItem[];
    }>("GET", `/approvals/rules${suffix}`);
    return Array.isArray(res.rules) ? res.rules : [];
  }

  async revokeApprovalRule(params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
    idOrSignature?: string;
  }): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
    const res = await this.requestAuthenticated<{
      ok: boolean;
      removed?: number;
      rules?: SessionApprovalRuleItem[];
    }>("POST", "/approvals/rules/revoke", params);
    return {
      ok: true,
      removed: Number(res.removed ?? 0),
      rules: Array.isArray(res.rules) ? res.rules : []
    };
  }
}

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
        if (!this.alive) return;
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
