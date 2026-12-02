import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { toolDescriptor, wrapToolExecution } from "./tool-contract.mjs";

function asArray(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function commandLabel(command, args = []) {
  return [command, ...args].filter(Boolean).join(" ");
}

function detectLsp(adapter = {}, options = {}) {
  const command = String(adapter.command ?? "").trim();
  const args = asArray(adapter.args);
  if (!command) return { kind: "lsp", available: false, status: "skipped", reason: "not configured" };
  if (command === "node" && args[0] && !fs.existsSync(args[0])) {
    return { kind: "lsp", available: false, status: "skipped", reason: `entry not found: ${args[0]}`, command: commandLabel(command, args) };
  }
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const probe = spawnSyncImpl(command, args.includes("--stdio") ? [args[0], "--version"].filter(Boolean) : ["--version"], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000
  });
  const output = String(probe.stdout ?? probe.stderr ?? probe.error?.message ?? "").trim();
  return {
    kind: "lsp",
    available: probe.status === 0,
    status: probe.status === 0 ? "available" : "unavailable",
    reason: probe.status === 0 ? output || "ok" : output || `exit ${probe.status ?? 1}`,
    command: commandLabel(command, args)
  };
}

function detectDap(adapter = {}, options = {}) {
  const command = String(adapter.command ?? "").trim();
  const args = asArray(adapter.args);
  if (!command) return { kind: "dap", available: false, status: "skipped", reason: "not configured" };
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const probeArgs = command.includes("python") || args[0] === "-m"
    ? ["-c", "import debugpy.adapter; print('debugpy.adapter')"]
    : ["--version"];
  const probe = spawnSyncImpl(command, probeArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000
  });
  const output = String(probe.stdout ?? probe.stderr ?? probe.error?.message ?? "").trim();
  return {
    kind: "dap",
    available: probe.status === 0,
    status: probe.status === 0 ? "available" : "unavailable",
    reason: probe.status === 0 ? output || "ok" : output || `exit ${probe.status ?? 1}`,
    command: commandLabel(command, args)
  };
}

export function discoverProtocolAdapters(config = {}, options = {}) {
  return {
    lsp: detectLsp(config.protocols?.lsp, options),
    dap: detectDap(config.protocols?.dap, options)
  };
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
