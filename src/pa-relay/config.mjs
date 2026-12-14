import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 解析当前用户的 ~/.equaxis 根目录（尊重 EQUAXIS_HOME 测试隔离） */
export function resolvePaHomeDir(env = process.env) {
  const custom = typeof env?.EQUAXIS_HOME === "string" ? env.EQUAXIS_HOME.trim() : "";
  return custom ? path.resolve(custom) : os.homedir();
}

export function resolvePaConfigPath(env = process.env) {
  return path.join(resolvePaHomeDir(env), ".equaxis", "pa-node.json");
}

/** 读取本机 PA 节点配对配置 */
export function readPaNodeConfig(env = process.env) {
  const file = resolvePaConfigPath(env);
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    // catch-ok: 未配对时配置文件不存在属正常状态
    return null;
  }
}

/** 原子写入本机 PA 节点配对配置（0o600 仅属主可读写） */
export function writePaNodeConfig(config, env = process.env) {
  const file = resolvePaConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const defaultId = `${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "node"}-${crypto.randomBytes(3).toString("hex")}`;
  const cleanDeviceId = typeof config.deviceId === "string" ? config.deviceId.trim() : "";
  const cleanApprovalSecret =
    typeof config.approvalSecret === "string" ? config.approvalSecret.trim() : "";
  const normalized = {
    nodeId: String(config.nodeId || "").trim() || defaultId,
    nodeName: String(config.nodeName || "").trim() || os.hostname() || "Equaxis Node",
    relayUrl: String(config.relayUrl || "").trim().replace(/\/+$/, ""),
    token: String(config.token || "").trim(),
    ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
    ...(cleanApprovalSecret ? { approvalSecret: cleanApprovalSecret } : {}),
    projects: Array.isArray(config.projects) ? config.projects : [],
    updatedAt: new Date().toISOString()
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { file, config: normalized };
}

/** 探测本机已注册的 Equaxis 桌面项目列表 + 当前目录，供手机端一键选项目派活 */
export function discoverLocalProjects({ cwd = process.cwd(), extraProjects = [], env = process.env } = {}) {
  const seen = new Set();
  const out = [];
  const push = (rawPath, name) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolved = path.resolve(rawPath.trim());
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    if (!fs.existsSync(resolved)) return;
    seen.add(key);
    out.push({
      name: (typeof name === "string" && name.trim()) || path.basename(resolved) || resolved,
      path: resolved
    });
  };

  for (const p of extraProjects) {
    if (typeof p === "string") push(p);
    else if (p && typeof p === "object") push(p.path, p.name);
  }

  const home = resolvePaHomeDir(env);
  const candidates = [
    path.join(home, ".equaxis", "desktop-projects.json"),
    path.join(home, ".equaxis", "agent", "desktop-projects.json"),
    path.join(home, ".pi", "agent", "desktop-projects.json")
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.projects) ? parsed.projects : [];
      for (const item of list) {
        if (item && typeof item.path === "string") push(item.path, item.name);
      }
    } catch {
      // catch-ok: 未安装桌面端或无注册项目文件时静默忽略
    }
  }

  push(cwd);
  return out.slice(0, 48);
}

/** 将 http(s):// Relay URL 转换为 ws(s):// 节点上行连接地址 */
export function buildNodeWsUrl(relayUrl, nodeId, token, deviceId = "") {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/ws/node`;
  u.searchParams.set("nodeId", nodeId);
  u.searchParams.set("token", token);
  if (typeof deviceId === "string" && deviceId.trim()) {
    u.searchParams.set("deviceId", deviceId.trim());
  }
  return u.toString();
}
