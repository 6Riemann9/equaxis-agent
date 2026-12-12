import fs from "node:fs";
import path from "node:path";
import { isRemoteMcpTarget, resolveNetworkProfilePolicy } from "../../shared/network-profile.js";
import type { McpConfigData, McpServerEntry, NetworkProfile } from "../../shared/protocol.js";
import { atomicWriteJsonFile } from "../desktop-extras.js";
import { defaultMcpServersPath, readJsonObjectSafe } from "./shared.js";

const MCP_NAME_RE = /^[A-Za-z0-9._-]+$/;

function parseMcpServerRecord(
  name: string,
  raw: unknown,
  scope: "user" | "project"
): McpServerEntry | null {
  if (!MCP_NAME_RE.test(name)) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const url = typeof rec.url === "string" ? rec.url.trim() : "";
  const command = typeof rec.command === "string" ? rec.command.trim() : "";
  const transport: "stdio" | "http" = url && /^https?:\/\//i.test(url) ? "http" : "stdio";
  if (transport === "stdio" && !command) return null;
  if (transport === "http" && !/^https?:\/\//i.test(url)) return null;

  const args = Array.isArray(rec.args)
    ? rec.args.filter((a): a is string => typeof a === "string").slice(0, 64)
    : undefined;

  let env: Record<string, string> | undefined;
  if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
    env = {};
    for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim()) {
        env[k.trim()] = v;
      }
    }
    if (Object.keys(env).length === 0) env = undefined;
  }

  return {
    name,
    transport,
    ...(transport === "stdio" ? { command, ...(args ? { args } : {}) } : { url }),
    ...(env ? { env } : {}),
    enabled: rec.disabled === true ? false : rec.enabled !== false,
    scope
  };
}

function readMcpFile(filePath: string, scope: "user" | "project"): McpServerEntry[] {
  const doc = readJsonObjectSafe(filePath);
  if (!doc) return [];

  if (Array.isArray(doc.servers)) {
    return doc.servers
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const name = String((item as Record<string, unknown>).name ?? "").trim();
        return parseMcpServerRecord(name, item, scope);
      })
      .filter((item): item is McpServerEntry => item !== null);
  }

  const mapObj =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? (doc.mcpServers as Record<string, unknown>)
      : {};

  const out: McpServerEntry[] = [];
  for (const [rawName, entry] of Object.entries(mapObj)) {
    const parsed = parseMcpServerRecord(rawName.trim(), entry, scope);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** 合并读取用户全局与项目级 MCP 服务器配置（只读合并展示）。 */
export function readMcpConfig(
  cwd: string,
  userMcpFile: string = defaultMcpServersPath()
): McpConfigData {
  const resolvedCwd = path.resolve(cwd);
  const projectCandidates = [
    path.join(resolvedCwd, ".equaxis", "mcp.json"),
    path.join(resolvedCwd, ".pi", "mcp.json"),
    path.join(resolvedCwd, ".mcp.json")
  ];
  const projectConfigPath = projectCandidates.find((p) => fs.existsSync(p));

  const userServers = readMcpFile(userMcpFile, "user");
  const projectServers = projectConfigPath ? readMcpFile(projectConfigPath, "project") : [];

  return {
    userConfigPath: userMcpFile,
    ...(projectConfigPath ? { projectConfigPath } : {}),
    servers: [...userServers, ...projectServers]
  };
}

function validateAndSanitizeMcpServer(entry: McpServerEntry): McpServerEntry {
  const name = String(entry?.name ?? "").trim();
  if (!MCP_NAME_RE.test(name) || name.length > 64) {
    throw new Error(`Invalid MCP server name "${name}": expected letters, digits, ., _, -`);
  }
  const transport = entry.transport === "http" ? "http" : "stdio";
  if (transport === "http") {
    const url = String(entry.url ?? "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      throw new Error(`MCP server "${name}" with HTTP transport requires a valid http(s) URL`);
    }
    return {
      name,
      transport: "http",
      url,
      enabled: entry.enabled !== false,
      scope: "user"
    };
  }

  const command = String(entry.command ?? "").trim();
  if (!command) {
    throw new Error(`MCP server "${name}" with stdio transport requires a command`);
  }
  const args = Array.isArray(entry.args)
    ? entry.args.map((a) => String(a)).filter((a) => a.length > 0).slice(0, 64)
    : undefined;
  let env: Record<string, string> | undefined;
  if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
    env = {};
    for (const [k, v] of Object.entries(entry.env)) {
      const key = k.trim();
      if (key && typeof v === "string") env[key] = v;
    }
    if (Object.keys(env).length === 0) env = undefined;
  }

  return {
    name,
    transport: "stdio",
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    enabled: entry.enabled !== false,
    scope: "user"
  };
}

/** 校验并原子保存用户级 MCP 服务器配置（支持结构化列表或原始 JSON）。 */
export function saveMcpServers(
  cwd: string,
  params: { servers?: McpServerEntry[]; rawJson?: string },
  userMcpFile: string = defaultMcpServersPath()
): McpConfigData {
  const listToSave: McpServerEntry[] = [];

  if (typeof params?.rawJson === "string" && params.rawJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(params.rawJson);
    } catch (err) {
      throw new Error(
        `Invalid MCP JSON syntax: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("MCP config JSON must be an object with mcpServers");
    }
    const rec = parsed as Record<string, unknown>;
    const rawMap =
      rec.mcpServers && typeof rec.mcpServers === "object" && !Array.isArray(rec.mcpServers)
        ? (rec.mcpServers as Record<string, unknown>)
        : !("mcpServers" in rec)
          ? rec
          : null;
    if (!rawMap) {
      throw new Error("mcpServers must be an object keyed by server name");
    }
    for (const [rawName, val] of Object.entries(rawMap)) {
      if (rawName === "version") continue;
      const name = rawName.trim();
      const obj = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
      const candidate: McpServerEntry = {
        name,
        transport: typeof obj.url === "string" && obj.url.trim() ? "http" : "stdio",
        command: typeof obj.command === "string" ? obj.command : undefined,
        args: Array.isArray(obj.args) ? obj.args.map(String) : undefined,
        url: typeof obj.url === "string" ? obj.url : undefined,
        env:
          obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
            ? (obj.env as Record<string, string>)
            : undefined,
        enabled: obj.disabled === true ? false : obj.enabled !== false,
        scope: "user"
      };
      listToSave.push(validateAndSanitizeMcpServer(candidate));
    }
  } else {
    const incoming = Array.isArray(params?.servers) ? params.servers : [];
    const seen = new Set<string>();
    for (const item of incoming) {
      if (item?.scope === "project") continue;
      const cleaned = validateAndSanitizeMcpServer(item);
      if (seen.has(cleaned.name)) {
        throw new Error(`Duplicate MCP server name: "${cleaned.name}"`);
      }
      seen.add(cleaned.name);
      listToSave.push(cleaned);
    }
  }

  const mcpServersMap: Record<string, Record<string, unknown>> = {};
  for (const s of listToSave) {
    mcpServersMap[s.name] = {
      ...(s.transport === "http"
        ? { url: s.url }
        : { command: s.command, ...(s.args ? { args: s.args } : {}) }),
      ...(s.env ? { env: s.env } : {}),
      ...(s.enabled ? {} : { disabled: true })
    };
  }

  atomicWriteJsonFile(userMcpFile, {
    version: 1,
    mcpServers: mcpServersMap
  });

  return readMcpConfig(cwd, userMcpFile);
}

export interface McpProbeResult {
  name: string;
  transport: "stdio" | "http";
  remote: boolean;
  ok: boolean;
  skipped: boolean;
  latencyMs: number;
  reason?: string;
  statusCode?: number;
  error?: string;
}

/**
 * 探测单个 MCP 服务可用性：当 `networkProfile === "offline"` 且目标为远端 HTTP 服务时零超时快速短路，不发起网络请求。
 */
export async function probeMcpServer(
  server: McpServerEntry,
  options: {
    networkProfile?: NetworkProfile;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<McpProbeResult> {
  const remote = isRemoteMcpTarget(server);
  const policy = resolveNetworkProfilePolicy(options.networkProfile);
  if (server.transport !== "http" || !server.url) {
    return {
      name: server.name,
      transport: server.transport,
      remote: false,
      ok: server.enabled,
      skipped: !server.enabled,
      latencyMs: 0,
      ...(server.enabled ? {} : { reason: "disabled" })
    };
  }
  if (!server.enabled) {
    return {
      name: server.name,
      transport: "http",
      remote,
      ok: false,
      skipped: true,
      latencyMs: 0,
      reason: "disabled"
    };
  }
  if (remote && !policy.allowRemoteMcpProbe) {
    return {
      name: server.name,
      transport: "http",
      remote: true,
      ok: false,
      skipped: true,
      latencyMs: 0,
      reason: "offline_profile",
      error: "[ERR_OFFLINE_PROFILE] Remote MCP probe skipped while networkProfile is 'offline'"
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      name: server.name,
      transport: "http",
      remote,
      ok: false,
      skipped: false,
      latencyMs: 0,
      error: "Fetch API unavailable"
    };
  }

  const timeoutMs = Math.max(200, options.timeoutMs ?? (policy.remoteProbeTimeoutMs || 5_000));
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(server.url, { method: "HEAD", signal: controller.signal });
    return {
      name: server.name,
      transport: "http",
      remote,
      ok: res.ok || res.status < 500,
      skipped: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: res.status
    };
  } catch (err) {
    return {
      name: server.name,
      transport: "http",
      remote,
      ok: false,
      skipped: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 批量探活 MCP 配置列表（在离线配置下自动跳过所有非本机 HTTP 服务）。 */
export async function probeRemoteMcpServers(
  servers: McpServerEntry[],
  options: {
    networkProfile?: NetworkProfile;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<McpProbeResult[]> {
  return await Promise.all(servers.map((server) => probeMcpServer(server, options)));
}
