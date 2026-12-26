import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { killProcessTree } from "#sandbox/process-tree";
import { resolveProtocolCommand } from "./protocol-transport.mjs";
import { toolDescriptor, wrapToolExecution } from "./tool-contract.mjs";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;

function asArray(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function commandLabel(command, args = []) {
  return [command, ...args].filter(Boolean).join(" ");
}

function prepareAdapterProbe(kind, adapter = {}, options = {}, useResolver = true) {
  const command = String(adapter.command ?? "").trim();
  const args = asArray(adapter.args);
  if (!command) {
    return {
      immediate: { kind, available: false, status: "skipped", reason: "not configured" }
    };
  }
  if (kind === "lsp" && command === "node" && args[0] && !fs.existsSync(args[0])) {
    return {
      immediate: {
        kind,
        available: false,
        status: "skipped",
        reason: `entry not found: ${args[0]}`,
        command: commandLabel(command, args)
      }
    };
  }
  const probeArgs =
    kind === "lsp"
      ? command === "node" && args[0]
        ? [args[0], "--version"]
        : ["--version"]
      : command.includes("python") || args[0] === "-m"
        ? ["-c", "import debugpy.adapter; print('debugpy.adapter')"]
        : ["--version"];
  const baseEnv = options.env ?? process.env;
  // 统一委托 resolveProtocolCommand 解析本地 ts-lsp 入口与 Windows .cmd/.bat shim
  const invocation = useResolver
    ? resolveProtocolCommand(command, probeArgs, { env: baseEnv })
    : { command, args: probeArgs, envPatch: {}, windowsVerbatimArguments: false };
  return {
    immediate: null,
    label: commandLabel(command, args),
    invocation,
    env: { ...baseEnv, ...invocation.envPatch }
  };
}

function formatAdapterProbeResult(kind, label, probe) {
  const output =
    probe.status === null && probe.error?.message
      ? String(probe.error.message).trim()
      : String(probe.stdout ?? "").trim() ||
        String(probe.stderr ?? "").trim() ||
        String(probe.error?.message ?? "").trim();
  return {
    kind,
    available: probe.status === 0,
    status: probe.status === 0 ? "available" : "unavailable",
    reason: probe.status === 0 ? output || "ok" : output || `exit ${probe.status ?? 1}`,
    command: label
  };
}

function detectAdapterSync(kind, adapter = {}, options = {}) {
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const spec = prepareAdapterProbe(kind, adapter, options, spawnSyncImpl === spawnSync);
  if (spec.immediate) return spec.immediate;
  const probe = spawnSyncImpl(spec.invocation.command, spec.invocation.args, {
    cwd: options.cwd,
    env: spec.env,
    encoding: "utf8",
    windowsHide: true,
    ...(spec.invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    timeout: PROBE_TIMEOUT_MS
  });
  return formatAdapterProbeResult(kind, spec.label, probe);
}

function runProbeProcessAsync(command, args, { cwd, env, windowsVerbatimArguments, timeoutMs = PROBE_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let settled = false;
    let terminating = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (error) {
      finish({ status: null, stdout: null, stderr: null, error });
      return;
    }

    timer = setTimeout(() => {
      if (settled || terminating) return;
      terminating = true;
      timer = null;
      const pid = child.pid;
      const killPromise = pid
        ? killProcessTree(pid, { signal: "SIGKILL", timeoutMs: 3000 })
        : Promise.resolve();
      void killPromise
        .catch(() => {
          // catch-ok: 超时终止探测进程树异常时仍按 ETIMEDOUT 收尾，避免 Promise 悬挂
        })
        .finally(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // catch-ok: 兜底清理已退出子进程句柄时忽略异常
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ status: null, stdout: null, stderr: null, error: new Error("ETIMEDOUT") });
        });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes >= PROBE_MAX_OUTPUT_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const take = buf.subarray(0, PROBE_MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutBytes += take.length;
      stdoutChunks.push(take);
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrBytes >= PROBE_MAX_OUTPUT_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const take = buf.subarray(0, PROBE_MAX_OUTPUT_BYTES - stderrBytes);
      stderrBytes += take.length;
      stderrChunks.push(take);
    });

    child.once("error", (error) => {
      if (settled || terminating) return;
      finish({ status: null, stdout: null, stderr: null, error });
    });

    child.once("close", (code) => {
      if (settled || terminating) return;
      const stdout = stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString("utf8") : "";
      const stderr = stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString("utf8") : "";
      finish({ status: code, stdout, stderr, error: null });
    });
  });
}

async function detectAdapterAsync(kind, adapter = {}, options = {}) {
  const spec = prepareAdapterProbe(kind, adapter, options, true);
  if (spec.immediate) return spec.immediate;
  const probe = await runProbeProcessAsync(spec.invocation.command, spec.invocation.args, {
    cwd: options.cwd,
    env: spec.env,
    windowsVerbatimArguments: spec.invocation.windowsVerbatimArguments,
    timeoutMs: typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : PROBE_TIMEOUT_MS
  });
  return formatAdapterProbeResult(kind, spec.label, probe);
}

export function discoverProtocolAdapters(config = {}, options = {}) {
  return {
    lsp: detectAdapterSync("lsp", config.protocols?.lsp, options),
    dap: detectAdapterSync("dap", config.protocols?.dap, options)
  };
}

/**
 * 并发探测 LSP 与 DAP 协议适配器，避免 Doctor 启动路径串行等待两个外部子进程。
 * 当调用方显式注入同步 `spawnSyncImpl` 桩时，自动回退同步路径保持测试兼容。
 */
export async function discoverProtocolAdaptersAsync(config = {}, options = {}) {
  if (typeof options.spawnSyncImpl === "function") {
    return discoverProtocolAdapters(config, options);
  }
  const [lsp, dap] = await Promise.all([
    detectAdapterAsync("lsp", config.protocols?.lsp, options),
    detectAdapterAsync("dap", config.protocols?.dap, options)
  ]);
  return { lsp, dap };
}

export function summarizeProtocolAdapters(discovery) {
  return [discovery.lsp, discovery.dap].map((item) => `${item.kind}=${item.status}${item.reason ? ` (${item.reason})` : ""}`).join("; ");
}

/**
 * 为协议适配器（LSP / DAP / MCP / CLI / HTTP）生成统一 ToolDescriptor，
 * 适配器仅负责传输与协议转换，风险元数据供 Policy 统一读取。
 */
export function protocolToolDescriptor(input = {}) {
  const kind = String(input.kind ?? input.namespace ?? "protocol").toLowerCase();
  const mode = String(input.mode ?? "memory");
  const defaultRisk = input.risk ?? (mode === "process" ? "high" : "low");
  const defaultSideEffect = input.sideEffect ?? (mode === "process" ? "side-effect" : "read");
  return toolDescriptor({
    name: String(input.name ?? `${kind}_probe`),
    namespace: input.namespace ?? `protocol:${kind}`,
    inputSchema: input.inputSchema ?? null,
    risk: defaultRisk,
    sideEffect: defaultSideEffect,
    resultContract: input.resultContract ?? null
  });
}

/**
 * 将协议适配器调用接入统一工具执行契约管线（P4）：
 *   descriptor -> invocation 校验 -> 协议传输转换 -> resultContract（可选）-> ToolOutcome
 */
export function createProtocolAdapterExecutor({
  descriptor,
  transport,
  mapRequest = (args) => args,
  mapResponse = (response) => response
} = {}) {
  if (typeof transport !== "function") {
    throw new TypeError("createProtocolAdapterExecutor requires a transport function");
  }
  const normalizedDescriptor = protocolToolDescriptor(descriptor);
  return wrapToolExecution(normalizedDescriptor, async (invocation, context) => {
    const requestPayload = await mapRequest(invocation.arguments, { invocation, descriptor: context.descriptor });
    const rawResponse = await transport(requestPayload, context);
    return mapResponse(rawResponse, { invocation, descriptor: context.descriptor });
  });
}

function canonicalJsonValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item));
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalJsonValue(value[key]);
    }
  }
  return sorted;
}

const stableRegistryJson = (value) => JSON.stringify(canonicalJsonValue(value));
const schemaFingerprint = (schema) =>
  crypto.createHash("sha256").update(stableRegistryJson(schema ?? {})).digest("hex").slice(0, 12);
const searchTokens = (value) => String(value ?? "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);

/**
 * 跨协议（MCP / CLI / HTTP）工具注册与带 TTL 缓存的检索/调用中心。
 */
export class CrossProtocolToolRegistry {
  constructor(options = {}) {
    this.allowedProtocols = new Set(options.allowedProtocols ?? ["mcp", "cli", "http"]);
    this.sources = new Map();
    this.tools = new Map();
    this.listeners = new Set();
  }

  registerSource(source) {
    if (!source?.id || !source?.protocol || typeof source.discover !== "function" || typeof source.invoke !== "function") {
      throw new Error("source requires id, protocol, discover and invoke");
    }
    if (!this.allowedProtocols.has(source.protocol)) throw new Error(`protocol is not allowed: ${source.protocol}`);
    this.sources.set(source.id, { ...source, ttlMs: Math.max(1000, Number(source.ttlMs ?? 60000)) });
  }

  async refresh(sourceId) {
    const source = this.sources.get(sourceId);
    if (!source) throw new Error(`unknown source: ${sourceId}`);
    const discovered = await source.discover();
    const now = Date.now();
    const next = new Map();
    for (const tool of discovered) {
      if (!tool?.name || !tool?.description) continue;
      const id = `${source.protocol}:${source.id}:${tool.name}`;
      next.set(id, {
        id,
        sourceId: source.id,
        protocol: source.protocol,
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        schemaFingerprint: schemaFingerprint(tool.inputSchema),
        risk: tool.risk ?? "medium",
        expiresAt: now + source.ttlMs,
        metadata: { ...(tool.metadata ?? {}) }
      });
    }
    for (const [id, tool] of this.tools) if (tool.sourceId === sourceId) this.tools.delete(id);
    for (const [id, tool] of next) this.tools.set(id, tool);
    this.listeners.forEach((listener) => listener({ sourceId, type: "refreshed", tools: this.snapshot(sourceId) }));
    return [...next.values()];
  }

  evictExpired(now = Date.now()) {
    const removed = [];
    for (const [id, tool] of this.tools) {
      if (tool.expiresAt <= now) { this.tools.delete(id); removed.push(id); }
    }
    if (removed.length) this.listeners.forEach((listener) => listener({ type: "evicted", removed }));
    return removed;
  }

  snapshot(sourceId) {
    return [...this.tools.values()].filter((tool) => !sourceId || tool.sourceId === sourceId);
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new Error("listener must be a function");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  search(query, options = {}) {
    this.evictExpired();
    const queryTokens = searchTokens(query);
    return [...this.tools.values()]
      .filter((tool) => !options.protocol || tool.protocol === options.protocol)
      .filter((tool) => !options.sourceId || tool.sourceId === options.sourceId)
      .map((tool) => {
        const haystack = searchTokens(`${tool.name} ${tool.description}`);
        const score = queryTokens.reduce((sum, token) => sum + (haystack.includes(token) ? 2 : haystack.some((part) => part.includes(token)) ? 1 : 0), 0);
        return { ...tool, score };
      })
      .filter((tool) => tool.score > 0 || queryTokens.length === 0)
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
      .slice(0, Math.max(1, Number(options.limit ?? 5)));
  }

  async invoke(toolId, args, context = {}) {
    this.evictExpired();
    const tool = this.tools.get(toolId);
    if (!tool) throw new Error(`tool is unavailable or expired: ${toolId}`);
    const source = this.sources.get(tool.sourceId);
    return source.invoke(tool.name, args, { ...context, toolId, schemaFingerprint: tool.schemaFingerprint });
  }
}
