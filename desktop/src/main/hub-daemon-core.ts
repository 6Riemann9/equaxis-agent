/**
 * Hub Daemon HTTP 回环客户端核心实现（零 `importRepoModule` 依赖）。
 * 负责端点探测、进程按需拉起、健康检查与会话/审批控制面 HTTP 调用。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  PERMISSION_MODES,
  type ApprovalDecision,
  type PermissionMode,
  type SessionApprovalRuleItem
} from "../shared/protocol.js";
import {
  DEFAULT_HUB_PORT,
  HubDaemonClientError,
  buildTraceHttpHeaders,
  normalizeTraceContextInput,
  resolveEnsureSessionTimeoutMs,
  type HubDaemonClientOptions,
  type HubDaemonStatus,
  type HubEnsureSessionParams,
  type HubEnsureSessionResult,
  type HubEventsPage,
  type HubSessionApprovalItem,
  type HubSessionSummary,
  type HubTraceContext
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

export const DEFAULT_POLL_INTERVAL_MS = 100;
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
      Math.max(this.requestTimeoutMs, 70_000),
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
    await this.requestAuthenticated(
      "POST",
      "/sessions/mode",
      { sessionId, mode },
      Math.max(this.requestTimeoutMs, 15_000)
    );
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
    }>("POST", "/sessions/model", { sessionId, provider, modelId }, Math.max(this.requestTimeoutMs, 40_000));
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
      Math.max(this.requestTimeoutMs, 40_000)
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
    }>("POST", "/approvals/rules/revoke", params, Math.max(this.requestTimeoutMs, 20_000));
    return {
      ok: true,
      removed: Number(res.removed ?? 0),
      rules: Array.isArray(res.rules) ? res.rules : []
    };
  }
}
