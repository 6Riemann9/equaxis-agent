/**
 * MCP Apps 2.0 双向交互授权桥、按来源滑动窗口速率限流与热重载开发状态保留模块。
 * 保持纯函数与零 DOM / 零 Node 依赖，供 McpAppSandboxView 与独立单测共用。
 */
import { parseMcpAppBridgeMessage } from "./bridge";
import { CONTROL_CHAR_RE, isPlainObject } from "./validate";

export type McpAppActionBridgeCode =
  | "OK" | "INVALID_MESSAGE" | "CROSS_ORIGIN_BLOCKED" | "RATE_LIMITED"
  | "TOOL_NOT_ALLOWED" | "POLICY_DENIED" | "USER_DENIED" | "EXECUTION_ERROR";
export type McpAppActionTier = "read_only" | "approval_required";
export type McpAppDevLogKind = "ready" | "resize" | "notify" | "action" | "error" | "state" | "reload";

export interface PostMessageTarget { postMessage(message: unknown, targetOrigin: string): void; }
export interface McpAppPolicyCheckResult { allowed: boolean; reason?: string; }

export interface McpAppActionRequest {
  action: string; params?: Record<string, unknown>; origin: string;
  appUri?: string; requestId?: string; nonce?: string;
}
export interface McpAppConfirmRequest {
  action: string; params?: Record<string, unknown>; origin: string;
  appUri?: string; requestId?: string;
}
export interface McpAppActionBridgeResult {
  ok: boolean; code: McpAppActionBridgeCode; action: string; origin: string;
  requestId?: string; tier?: McpAppActionTier; result?: unknown; error?: string; retryAfterMs?: number;
}
export interface McpAppActionResponseEnvelope {
  type: "mcp:action:result"; nonce: string; action: string; ok: boolean; code: McpAppActionBridgeCode;
  requestId?: string; result?: unknown; error?: string; retryAfterMs?: number;
}
export interface McpAppDevLogEntry {
  id: string; timestamp: number; reloadEpoch: number; kind: McpAppDevLogKind;
  summary: string; code?: string; detail?: unknown;
}
export interface McpAppDevAppState {
  appUri: string; reloadEpoch: number; lastNonce: string | null;
  stateSnapshot: Record<string, unknown> | null; logs: McpAppDevLogEntry[]; updatedAt: number;
}
export interface McpAppDevStateStore {
  beginReload: (appUri: string, reloadEpoch: number, nonce: string) => McpAppDevAppState;
  saveSnapshot: (appUri: string, snapshot: Record<string, unknown>, reloadEpoch?: number) => McpAppDevAppState;
  applyActionUpdate: (appUri: string, action: string, params?: Record<string, unknown>, reloadEpoch?: number) => boolean;
  getSnapshot: (appUri: string) => Record<string, unknown> | null;
  recordLog: (appUri: string, entry: Omit<McpAppDevLogEntry, "id" | "timestamp">) => McpAppDevLogEntry;
  getLogs: (appUri: string) => McpAppDevLogEntry[];
  getState: (appUri: string) => McpAppDevAppState;
  clearLogs: (appUri: string) => McpAppDevAppState;
  reset: (appUri?: string) => void;
}
export interface McpAppActionBridgePolicy {
  allowedOrigins?: readonly string[];
  allowedOrigin?: string;
  allowOpaqueOrigin?: boolean;
  allowedReadOnlyTools?: readonly string[];
  approvalRequiredTools?: readonly string[];
  rateLimitWindowMs?: number;
  rateLimitMaxRequests?: number;
  policyChecker?: (req: McpAppActionRequest) => McpAppPolicyCheckResult | boolean | Promise<McpAppPolicyCheckResult | boolean>;
  confirmAction?: (req: McpAppConfirmRequest) => boolean | Promise<boolean>;
  executeTool?: (req: McpAppActionRequest) => unknown | Promise<unknown>;
  now?: () => number;
  devStateStore?: McpAppDevStateStore;
  postResponse?: (envelope: McpAppActionResponseEnvelope, targetOrigin: string) => void;
}

const DEFAULT_ALLOWED_ORIGINS = ["equaxis-sandbox://"] as const;
const SANDBOX_SCHEME_ORIGIN_RE = /^equaxis-sandbox:\/\/[a-z0-9._-]+(?::\d+)?$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function cloneSafeJson(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.slice(0, 128).map((v) => cloneSafeJson(v, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!FORBIDDEN_KEYS.has(k) && v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
        out[k] = cloneSafeJson(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function resolveAllowedOrigins(policy?: Pick<McpAppActionBridgePolicy, "allowedOrigin" | "allowedOrigins">): string[] {
  const list: string[] = [];
  if (typeof policy?.allowedOrigin === "string" && policy.allowedOrigin.trim()) list.push(policy.allowedOrigin.trim());
  if (Array.isArray(policy?.allowedOrigins)) {
    for (const item of policy.allowedOrigins) { if (typeof item === "string" && item.trim()) list.push(item.trim()); }
  }
  return list.length > 0 ? list : [...DEFAULT_ALLOWED_ORIGINS];
}

export function isAllowedBridgeOrigin(
  origin: unknown,
  policy?: Pick<McpAppActionBridgePolicy, "allowedOrigin" | "allowedOrigins" | "allowOpaqueOrigin">
): { allowed: boolean; normalizedOrigin: string; reason?: string } {
  const normalized = typeof origin === "string" ? origin.trim() : "";
  if (!normalized || CONTROL_CHAR_RE.test(normalized) || /\s/.test(normalized)) {
    return { allowed: false, normalizedOrigin: normalized, reason: "Missing or malformed message origin" };
  }
  if (normalized === "null") {
    const explicitNullOriginAllowed =
      policy?.allowOpaqueOrigin === true ||
      resolveAllowedOrigins(policy).some((pattern) => pattern.trim() === "null");
    return explicitNullOriginAllowed
      ? { allowed: true, normalizedOrigin: "null" }
      : { allowed: false, normalizedOrigin: "null", reason: "Opaque origin 'null' blocked by bridge policy" };
  }
  if (normalized.includes("@")) return { allowed: false, normalizedOrigin: normalized, reason: "Origin containing userinfo is blocked" };
  const lower = normalized.toLowerCase();
  for (const rawPattern of resolveAllowedOrigins(policy)) {
    const p = rawPattern.trim().replace(/\/+$/, (m) => (rawPattern.trim().endsWith("://") ? m : "")).toLowerCase();
    if (p === "equaxis-sandbox://" || p === "equaxis-sandbox://*") {
      if (SANDBOX_SCHEME_ORIGIN_RE.test(normalized)) return { allowed: true, normalizedOrigin: normalized };
    } else if (lower === p) {
      return { allowed: true, normalizedOrigin: normalized };
    }
  }
  return { allowed: false, normalizedOrigin: normalized, reason: `Cross-origin bridge call blocked for origin "${normalized}"` };
}

export function buildMcpAppActionResponseEnvelope(nonce: string, result: McpAppActionBridgeResult): McpAppActionResponseEnvelope {
  return {
    type: "mcp:action:result", nonce, action: result.action, ok: result.ok, code: result.code,
    ...(result.requestId ? { requestId: result.requestId } : {}),
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {})
  };
}

export function createMcpAppDevStateStore(options: { maxLogs?: number } = {}): McpAppDevStateStore {
  const maxLogs = Number.isInteger(options.maxLogs) && (options.maxLogs ?? 0) > 0 ? (options.maxLogs as number) : 120;
  const states = new Map<string, McpAppDevAppState>();
  let logSeq = 0;

  const ensureState = (rawUri: string): McpAppDevAppState => {
    const appUri = typeof rawUri === "string" && rawUri.trim() ? rawUri.trim() : "default";
    let existing = states.get(appUri);
    if (!existing) {
      existing = { appUri, reloadEpoch: 0, lastNonce: null, stateSnapshot: null, logs: [], updatedAt: Date.now() };
      states.set(appUri, existing);
    }
    return existing;
  };
  const copyState = (s: McpAppDevAppState): McpAppDevAppState => ({
    ...s, stateSnapshot: s.stateSnapshot ? (cloneSafeJson(s.stateSnapshot) as Record<string, unknown>) : null,
    logs: s.logs.map((entry) => ({ ...entry }))
  });
  const recordLog: McpAppDevStateStore["recordLog"] = (appUri, entry) => {
    const state = ensureState(appUri);
    logSeq += 1;
    const item: McpAppDevLogEntry = {
      id: `dev-log-${Date.now()}-${logSeq}`, timestamp: Date.now(), reloadEpoch: entry.reloadEpoch, kind: entry.kind, summary: entry.summary,
      ...(entry.code ? { code: entry.code } : {}), ...(entry.detail !== undefined ? { detail: cloneSafeJson(entry.detail) } : {})
    };
    state.logs = [item, ...state.logs].slice(0, maxLogs);
    state.updatedAt = item.timestamp;
    return { ...item };
  };
  const saveSnapshot: McpAppDevStateStore["saveSnapshot"] = (appUri, snapshot, reloadEpoch) => {
    const state = ensureState(appUri);
    const cleaned = isPlainObject(snapshot) ? (cloneSafeJson(snapshot) as Record<string, unknown>) : {};
    state.stateSnapshot = cleaned;
    if (typeof reloadEpoch === "number" && Number.isFinite(reloadEpoch)) state.reloadEpoch = reloadEpoch;
    recordLog(appUri, { reloadEpoch: state.reloadEpoch, kind: "state", summary: `State snapshot saved (${Object.keys(cleaned).length} key(s))` });
    return copyState(state);
  };

  return {
    beginReload: (appUri, reloadEpoch, nonce) => {
      const state = ensureState(appUri);
      const changed = state.lastNonce !== null && (reloadEpoch !== state.reloadEpoch || nonce !== state.lastNonce);
      state.reloadEpoch = reloadEpoch;
      state.lastNonce = nonce;
      if (changed) recordLog(appUri, { reloadEpoch, kind: "reload", summary: `Hot reload epoch #${reloadEpoch}${state.stateSnapshot ? " (state preserved)" : ""}` });
      return copyState(state);
    },
    saveSnapshot,
    applyActionUpdate: (appUri, action, params, reloadEpoch) => {
      if (!isPlainObject(params)) return false;
      if (isPlainObject(params.stateSnapshot)) { saveSnapshot(appUri, params.stateSnapshot, reloadEpoch); return true; }
      if ((action === "dev:saveState" || action === "mcp:state") && isPlainObject(params.state)) { saveSnapshot(appUri, params.state, reloadEpoch); return true; }
      return false;
    },
    getSnapshot: (appUri) => { const snap = ensureState(appUri).stateSnapshot; return snap ? (cloneSafeJson(snap) as Record<string, unknown>) : null; },
    recordLog,
    getLogs: (appUri) => ensureState(appUri).logs.map((entry) => ({ ...entry })),
    getState: (appUri) => copyState(ensureState(appUri)),
    clearLogs: (appUri) => { const s = ensureState(appUri); s.logs = []; s.updatedAt = Date.now(); return copyState(s); },
    reset: (appUri) => { if (appUri) states.delete(appUri.trim() || "default"); else states.clear(); }
  };
}

export function createMcpAppActionBridge(policy: McpAppActionBridgePolicy = {}) {
  const windowMs = Number.isFinite(policy.rateLimitWindowMs) && (policy.rateLimitWindowMs ?? 0) > 0 ? Number(policy.rateLimitWindowMs) : 10_000;
  const maxRequests = Number.isInteger(policy.rateLimitMaxRequests) && (policy.rateLimitMaxRequests ?? 0) > 0 ? Number(policy.rateLimitMaxRequests) : 20;
  const nowFn = policy.now ?? (() => Date.now());
  const readOnlySet = new Set(policy.allowedReadOnlyTools ?? []);
  const approvalSet = new Set(policy.approvalRequiredTools ?? []);
  const buckets = new Map<string, number[]>();

  const pruneBucket = (originKey: string, nowTs: number): number[] => {
    const active = (buckets.get(originKey) ?? []).filter((ts) => ts > nowTs - windowMs);
    buckets.set(originKey, active);
    return active;
  };
  const finish = (appUri: string, nonce: string | undefined, targetWindow: PostMessageTarget | undefined, result: McpAppActionBridgeResult): McpAppActionBridgeResult => {
    policy.devStateStore?.recordLog(appUri, {
      reloadEpoch: policy.devStateStore.getState(appUri).reloadEpoch, kind: result.ok ? "action" : "error", code: result.code,
      summary: `${result.action || "<invalid>"} -> ${result.code}`, ...(result.error ? { detail: result.error } : {})
    });
    if (result.code !== "CROSS_ORIGIN_BLOCKED") {
      const envelope = buildMcpAppActionResponseEnvelope(nonce ?? "", result);
      // 沙箱 iframe 在 opaque "null" origin 下仅允许通过 "*" targetOrigin 接收回包（外层通道由 source + nonce 绑定）
      const targetOrigin = result.origin === "null" ? "*" : result.origin;
      policy.postResponse?.(envelope, targetOrigin);
      targetWindow?.postMessage(envelope, targetOrigin);
    }
    return result;
  };

  const invokeAction = async (req: McpAppActionRequest, options: { targetWindow?: PostMessageTarget } = {}): Promise<McpAppActionBridgeResult> => {
    const action = typeof req?.action === "string" ? req.action.trim() : "";
    const requestId = typeof req?.requestId === "string" && req.requestId.trim() ? req.requestId.trim().slice(0, 128) : undefined;
    const appUri = req?.appUri || "default";
    const base = { action, ...(requestId ? { requestId } : {}) };

    const originCheck = isAllowedBridgeOrigin(req?.origin, policy);
    if (!originCheck.allowed) return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "CROSS_ORIGIN_BLOCKED", origin: originCheck.normalizedOrigin, error: originCheck.reason, ...base });
    const origin = originCheck.normalizedOrigin;
    if (!action || action.length > 128 || CONTROL_CHAR_RE.test(action)) return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "INVALID_MESSAGE", origin, error: "Invalid action name", ...base });

    const nowTs = nowFn();
    const bucket = pruneBucket(origin, nowTs);
    if (bucket.length >= maxRequests) {
      const retryAfterMs = Math.max(1, bucket[0] + windowMs - nowTs);
      return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "RATE_LIMITED", origin, retryAfterMs, error: `Rate limit exceeded (${maxRequests}/${windowMs}ms); retry after ${retryAfterMs}ms`, ...base });
    }
    bucket.push(nowTs);

    const tier: McpAppActionTier | null = readOnlySet.has(action) ? "read_only" : approvalSet.has(action) ? "approval_required" : null;
    if (!tier) return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "TOOL_NOT_ALLOWED", origin, error: `Tool "${action}" is not in allowlist`, ...base });

    const sanitizedReq: McpAppActionRequest = { ...base, origin, appUri, ...(req.nonce ? { nonce: req.nonce } : {}), ...(isPlainObject(req.params) ? { params: cloneSafeJson(req.params) as Record<string, unknown> } : {}) };
    if (policy.policyChecker) {
      const verdict = await policy.policyChecker(sanitizedReq);
      if (!(typeof verdict === "boolean" ? verdict : Boolean(verdict?.allowed))) {
        const reason = typeof verdict === "object" && verdict?.reason ? verdict.reason : `Policy rejected "${action}"`;
        return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "POLICY_DENIED", origin, tier, error: reason, ...base });
      }
    }
    if (tier === "approval_required") {
      const approved = policy.confirmAction ? await policy.confirmAction({ action, params: sanitizedReq.params, origin, appUri, requestId }) : false;
      if (!approved) return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "USER_DENIED", origin, tier, error: `User confirmation denied for "${action}"`, ...base });
    }
    try {
      const execResult = policy.executeTool ? await policy.executeTool(sanitizedReq) : undefined;
      policy.devStateStore?.applyActionUpdate(appUri, action, sanitizedReq.params);
      return finish(appUri, req.nonce, options.targetWindow, { ok: true, code: "OK", origin, tier, ...(execResult !== undefined ? { result: execResult } : {}), ...base });
    } catch (err) {
      return finish(appUri, req.nonce, options.targetWindow, { ok: false, code: "EXECUTION_ERROR", origin, tier, error: err instanceof Error ? err.message : String(err), ...base });
    }
  };

  const handleBridgeEvent = async (params: {
    data: unknown; origin: string; expectedNonce: string; appUri?: string; targetWindow?: PostMessageTarget;
  }): Promise<McpAppActionBridgeResult | null> => {
    if (!isPlainObject(params.data) || params.data.type !== "mcp:action") return null;
    const originCheck = isAllowedBridgeOrigin(params.origin, policy);
    if (!originCheck.allowed) return finish(params.appUri || "default", undefined, undefined, { ok: false, code: "CROSS_ORIGIN_BLOCKED", action: "", origin: originCheck.normalizedOrigin, error: originCheck.reason });
    const parsed = parseMcpAppBridgeMessage(params.data, params.expectedNonce);
    if (!parsed || parsed.type !== "mcp:action") return { ok: false, code: "INVALID_MESSAGE", action: "", origin: originCheck.normalizedOrigin, error: "Invalid nonce or mcp:action payload" };
    const rawPayload = isPlainObject(params.data.payload) ? params.data.payload : undefined;
    const rawReqId = params.data.requestId ?? rawPayload?.requestId;
    return await invokeAction(
      { action: parsed.action, params: parsed.params, origin: originCheck.normalizedOrigin, appUri: params.appUri, nonce: params.expectedNonce, ...(typeof rawReqId === "string" && rawReqId.trim() ? { requestId: rawReqId.trim() } : {}) },
      { targetWindow: params.targetWindow }
    );
  };

  return {
    evaluateOrigin: (origin: string) => isAllowedBridgeOrigin(origin, policy),
    invokeAction,
    handleBridgeEvent,
    getRateLimitState: (origin: string) => { const active = pruneBucket(origin.trim(), nowFn()); return { count: active.length, limit: maxRequests, windowMs, remaining: Math.max(0, maxRequests - active.length) }; },
    resetRateLimit: (origin?: string) => { if (origin) buckets.delete(origin.trim()); else buckets.clear(); }
  };
}
