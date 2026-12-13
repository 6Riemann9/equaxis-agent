import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHubDaemonManager, resolveDefaultHubStateDir } from "./hub-daemon.mjs";
import {
  discoverLocalProjects,
  readPaNodeConfig,
  resolvePaHomeDir,
  writePaNodeConfig
} from "./pa-relay/config.mjs";
import { startLocalPaRelay } from "./pa-relay/local-relay.mjs";
import { generateRelayToken } from "./pa-relay/protocol.mjs";
import { createNodeUplink } from "./pa-relay/uplink.mjs";

function parsePaArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "help";
  const flags = {};
  for (let i = sub === "help" && args[0]?.startsWith("-") ? 0 : 1; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith("--")) continue;
    const eq = tok.indexOf("=");
    const key = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
    if (key === "json" || key === "help") {
      flags[key] = true;
      continue;
    }
    const val = eq === -1 ? args[++i] : tok.slice(eq + 1);
    if (val === undefined) throw new Error(`Option --${key} requires a value`);
    flags[key] = val;
  }
  return { sub, flags };
}

function listAccessibleHosts() {
  const ipv4 = [];
  const ipv6 = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries ?? []) {
      if (!info || info.internal) continue;
      if (info.family === "IPv4") ipv4.push(info.address);
      else if (info.family === "IPv6" && !info.address.toLowerCase().startsWith("fe80:")) {
        ipv6.push(info.address);
      }
    }
  }
  return { ipv4, ipv6 };
}

async function ensureLocalHubForPa({ cwd, env = process.env } = {}) {
  const defaultManager = createHubDaemonManager({ stateDir: resolveDefaultHubStateDir(env) });
  const existing = await defaultManager.status().catch(() => ({ running: false }));
  if (existing?.running && existing.url && fs.existsSync(defaultManager.files.tokenFile)) {
    const hubToken = fs.readFileSync(defaultManager.files.tokenFile, "utf8").trim();
    await fetch(`${existing.url}/warm-pool/prewarm`, {
      method: "POST",
      headers: { "X-Equaxis-Token": hubToken, "Content-Type": "application/json" },
      body: JSON.stringify({ cwd })
    }).catch(() => {
      // catch-ok: 已有 Hub 预热失败不阻断 PA Uplink 建立连接
    });
    return { hubUrl: existing.url, hubToken, ownedManager: null, reusedHub: true };
  }

  // 若本机尚未运行 Hub Daemon，则在专属状态目录就地拉起进程内控制面并立即预热当前目录
  const paHubStateDir = path.join(resolvePaHomeDir(env), ".equaxis", "pa-hub");
  const manager = createHubDaemonManager({ stateDir: paHubStateDir, port: 0 });
  const started = await manager.startForeground({ inProcess: true, handleSignals: false });
  const hubToken = fs.readFileSync(manager.files.tokenFile, "utf8").trim();
  const hubUrl = started.url;
  await fetch(`${hubUrl}/warm-pool/prewarm`, {
    method: "POST",
    headers: { "X-Equaxis-Token": hubToken, "Content-Type": "application/json" },
    body: JSON.stringify({ cwd })
  }).catch(() => {
    // catch-ok: 预热降级走按需冷启动
  });
  return { hubUrl, hubToken, ownedManager: manager, reusedHub: false };
}

function formatPaHelp() {
  return [
    "Equaxis PA 多机远控指挥中心 CLI",
    "",
    "用法:",
    "  equaxis pa up [--port 30148] [--host 0.0.0.0] [--name <节点名>] [--token <密钥>]",
    "      一键启动本机 PA 中继 + Hub 热池 + 节点连接，并输出手机/浏览器打开地址（零配置体验）",
    "",
    "  equaxis pa relay [--port 30148] [--host 0.0.0.0] [--token <密钥>]",
    "      仅启动独立 PA 中继服务器（适用于局域网或自建公网 VPS）",
    "",
    "  equaxis pa link --relay <url> --token <token> [--name <节点名>]",
    "      将当前机器配对绑定到云端 Cloudflare Workers 或自建 PA Relay",
    "",
    "  equaxis pa connect",
    "      按已配对配置连接本机 Hub 热池并持续上线到 Relay",
    "",
    "  equaxis pa status [--json]",
    "      查看当前机器 PA 配对状态、注册项目与 Hub 热池信息"
  ].join("\n");
}

function printBannerUrls(port, token, label) {
  const { ipv4, ipv6 } = listAccessibleHosts();
  console.log(`\n◈ Equaxis PA ${label}`);
  console.log(`  本机打开:  http://127.0.0.1:${port}/#token=${token}`);
  for (const ip of ipv4.slice(0, 3)) {
    console.log(`  局域网手机: http://${ip}:${port}/#token=${token}`);
  }
  for (const ip of ipv6.slice(0, 2)) {
    console.log(`  IPv6 直连: http://[${ip}]:${port}/#token=${token}`);
  }
  console.log(`  Relay Token: ${token}`);
  console.log("  其他电脑接入: equaxis pa link --relay <上述URL> --token " + token + "\n");
}

/** 执行 `equaxis pa ...` 子命令 */
export async function runCliPaCommand(argv = [], { cwd = process.cwd(), env = process.env } = {}) {
  const { sub, flags } = parsePaArgs(argv);
  const asJson = Boolean(flags.json);

  if (flags.help || sub === "help") {
    console.log(formatPaHelp());
    return true;
  }

  if (sub === "link") {
    const relayUrl = flags.relay;
    const token = flags.token;
    if (!relayUrl || !token) {
      throw new Error("Usage: equaxis pa link --relay <url> --token <token> [--name <name>]");
    }
    const projects = discoverLocalProjects({ cwd, env });
    const existing = readPaNodeConfig(env);
    const saved = writePaNodeConfig(
      {
        nodeId: existing?.nodeId,
        nodeName: flags.name || existing?.nodeName || os.hostname(),
        relayUrl,
        token,
        projects
      },
      env
    );
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...saved }, null, 2));
    } else {
      console.log(`已配对节点 "${saved.config.nodeName}" (${saved.config.nodeId}) -> ${saved.config.relayUrl}`);
      console.log(`配置文件: ${saved.file}`);
      console.log(`已探测项目 (${projects.length}): ${projects.map((p) => p.name).join(", ")}`);
      console.log("下一步运行: equaxis pa connect");
    }
    return true;
  }

  if (sub === "status") {
    const config = readPaNodeConfig(env);
    const projects = discoverLocalProjects({ cwd, env });
    const defaultManager = createHubDaemonManager({ stateDir: resolveDefaultHubStateDir(env) });
    const hub = await defaultManager.status().catch(() => ({ running: false }));
    const payload = { ok: true, configured: Boolean(config), config, projects, hub };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`PA 配对状态: ${config ? `已配置 (${config.nodeName} -> ${config.relayUrl})` : "未配对"}`);
      console.log(`本地 Hub Daemon: ${hub?.running ? `运行中 (${hub.url})` : "未启动"}`);
      console.log(`可用项目 (${projects.length}): ${projects.map((p) => p.path).join(" | ")}`);
    }
    return true;
  }

  if (sub === "relay") {
    const port = flags.port !== undefined ? Number(flags.port) : 30148;
    const host = flags.host || "0.0.0.0";
    const token = flags.token || readPaNodeConfig(env)?.token || generateRelayToken();
    const stateFile = path.join(resolvePaHomeDir(env), ".equaxis", "pa-relay-state.json");
    const relay = await startLocalPaRelay({ host, port, token, stateFile });
    printBannerUrls(relay.port, relay.token, "本地中继已启动");
    await new Promise((resolve) => {
      const stop = () => void relay.close().finally(resolve);
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return true;
  }

  if (sub === "connect") {
    const config = readPaNodeConfig(env);
    if (!config?.relayUrl || !config?.token) {
      throw new Error("Node not linked yet. Run: equaxis pa link --relay <url> --token <token>");
    }
    const projects = discoverLocalProjects({ cwd, extraProjects: config.projects, env });
    const prewarmCwd = projects[0]?.path || cwd;
    const { hubUrl, hubToken, ownedManager } = await ensureLocalHubForPa({ cwd: prewarmCwd, env });
    const uplink = createNodeUplink({
      relayUrl: config.relayUrl,
      token: config.token,
      nodeId: config.nodeId,
      nodeName: config.nodeName,
      hubUrl,
      hubToken,
      projects,
      cwd,
      onLog: (level, event, details) => {
        if (event === "uplink_connected") {
          console.log(`[PA] 节点 "${config.nodeName}" 已上线 -> ${config.relayUrl} (Hub=${hubUrl})`);
        } else if (level === "warn") {
          console.warn(`[PA] ${event}:`, details?.error || "");
        }
      }
    });
    uplink.start();
    await new Promise((resolve) => {
      const shutdown = async () => {
        await uplink.stop();
        if (ownedManager) await ownedManager.stop?.().catch(() => false);
        resolve();
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    });
    return true;
  }

  if (sub === "up") {
    const port = flags.port !== undefined ? Number(flags.port) : 30148;
    const host = flags.host || "0.0.0.0";
    const existing = readPaNodeConfig(env);
    const token = flags.token || existing?.token || generateRelayToken();
    const stateFile = path.join(resolvePaHomeDir(env), ".equaxis", "pa-relay-state.json");
    const relay = await startLocalPaRelay({ host, port, token, stateFile });
    const projects = discoverLocalProjects({ cwd, env });
    const prewarmCwd = projects[0]?.path || cwd;
    const { hubUrl, hubToken, ownedManager, reusedHub } = await ensureLocalHubForPa({ cwd: prewarmCwd, env });
    const saved = writePaNodeConfig(
      {
        nodeId: existing?.nodeId,
        nodeName: flags.name || existing?.nodeName || os.hostname(),
        relayUrl: `http://127.0.0.1:${relay.port}`,
        token: relay.token,
        projects
      },
      env
    );

    const uplink = createNodeUplink({
      relayUrl: `http://127.0.0.1:${relay.port}`,
      token: relay.token,
      nodeId: saved.config.nodeId,
      nodeName: saved.config.nodeName,
      hubUrl,
      hubToken,
      projects: saved.config.projects,
      cwd,
      onLog: (level, event, details) => {
        if (event === "uplink_connected") {
          console.log(`[PA] 本机节点 "${saved.config.nodeName}" 已连入中继 (${reusedHub ? "复用现有Hub" : "内嵌Hub+热池就绪"})`);
        } else if (level === "warn") {
          console.warn(`[PA] ${event}:`, details?.error || "");
        }
      }
    });
    uplink.start();
    printBannerUrls(relay.port, relay.token, "一站式远控已就绪 (按 Ctrl+C 停止)");

    await new Promise((resolve) => {
      const shutdown = async () => {
        await uplink.stop();
        await relay.close();
        if (ownedManager) await ownedManager.stop?.().catch(() => false);
        resolve();
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    });
    return true;
  }

  throw new Error(`Unknown pa action "${sub}". Run: equaxis pa help`);
}
