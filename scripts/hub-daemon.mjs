#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  DEFAULT_MAX_LOG_BYTES,
  DEFAULT_MAX_LOG_FILES,
  createHubDaemonManager,
  resolveDefaultHubStateDir
} from "../src/hub-daemon.mjs";

const VALUE_FLAGS = new Set([
  "state-dir",
  "port",
  "host",
  "client-id",
  "client-type",
  "label",
  "sessions",
  "session",
  "max-log-bytes",
  "max-log-files",
  "timeout"
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "foreground",
  "allow-non-loopback",
  "container-bridge",
  "claim",
  "force",
  "help"
]);

function formatHelp() {
  return [
    "Equaxis Detached Local Hub Daemon CLI",
    "",
    "用法:",
    "  node scripts/hub-daemon.mjs <command> [options]",
    "",
    "子命令:",
    "  start          启动后台 detached Hub Daemon（加 --foreground 时在前台运行）",
    "  stop           停止运行中的 Hub Daemon 并清理 PID/锁文件",
    "  status         查看 Hub Daemon 状态、监听端口、活跃客户端与保留会话",
    "  attach         以客户端身份接入/重连 Hub Daemon 并获取已保留会话",
    "  detach         客户端断开并保留后台会话与待处理状态（关窗不中断）",
    "  rotate-log     按字节上限轮转或截断 hub.log",
    "",
    "通用参数:",
    `  --state-dir <path>      状态目录（默认：${resolveDefaultHubStateDir()}）`,
    `  --port <num>            监听端口（默认：${DEFAULT_HUB_PORT}，支持 0 分配临时端口）`,
    `  --host <ip>             绑定地址（默认严格为 ${DEFAULT_HUB_HOST}）`,
    "  --json                  以 JSON 格式输出结构化结果",
    "  --foreground            [start] 在前台运行控制面（供 systemd / Docker 使用）",
    "  --client-id <id>        [attach/detach] 客户端唯一标识",
    "  --client-type <type>    [attach] 客户端类型（desktop/cli/pwa）",
    "  --label <text>          [attach] 客户端显示标签",
    "  --claim                 [attach] 认领并清空已保留 detachedSessions 列表",
    "  --session <id>          [detach] 指定保留的会话 ID（可多次传入）",
    "  --sessions <json|@file> [detach] 传入 JSON 数组或 @文件路径描述后台会话与待处理状态",
    "  --max-log-bytes <n>     单日志文件轮转字节上限",
    "  --max-log-files <n>     轮转归档文件保留数量",
    "  -h, --help              显示此帮助信息"
  ].join("\n");
}

/**
 * 解析 Hub Daemon CLI 参数并做严格值校验。
 */
export function parseHubDaemonCliArgs(argv = [], env = process.env) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  if (args.length === 0 || args.includes("-h") || args.includes("--help") || args[0] === "help") {
    return { command: "help", flags: { help: true }, sessions: [] };
  }

  const command = args[0];
  const flags = {};
  const positional = [];
  const repeatedSessions = [];

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      if ((command === "attach" || command === "detach") && positional.length === 0) {
        positional.push(token);
        continue;
      }
      throw new Error(`Unexpected positional argument "${token}"`);
    }
    const eqIndex = token.indexOf("=");
    const key = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIndex !== -1) {
        const rawBool = token.slice(eqIndex + 1).toLowerCase();
        flags[key] = rawBool === "true" || rawBool === "1";
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      throw new Error(`Unknown option "--${key}"`);
    }
    let value;
    if (eqIndex !== -1) {
      value = token.slice(eqIndex + 1);
    } else {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Option "--${key}" requires a value`);
      }
      value = next;
      i += 1;
    }
    if (key === "session") {
      for (const part of value.split(",")) {
        const trimmed = part.trim();
        if (trimmed) repeatedSessions.push(trimmed);
      }
    } else {
      flags[key] = value;
    }
  }

  if (!flags["client-id"] && positional.length > 0) {
    flags["client-id"] = positional[0];
  }

  const envPort = env.EQUAXIS_HUB_PORT ? String(env.EQUAXIS_HUB_PORT).trim() : "";
  const rawPort = flags.port ?? (envPort || String(DEFAULT_HUB_PORT));
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port "${rawPort}" (expected integer 0..65535)`);
  }

  const stateDir = flags["state-dir"]
    ? path.resolve(flags["state-dir"])
    : env.EQUAXIS_HUB_STATE_DIR?.trim()
      ? path.resolve(env.EQUAXIS_HUB_STATE_DIR.trim())
      : resolveDefaultHubStateDir();

  const maxLogBytes = flags["max-log-bytes"] !== undefined
    ? Number(flags["max-log-bytes"])
    : DEFAULT_MAX_LOG_BYTES;
  if (!Number.isInteger(maxLogBytes) || maxLogBytes < 32) {
    throw new Error(`Invalid --max-log-bytes "${flags["max-log-bytes"]}"`);
  }

  const maxLogFiles = flags["max-log-files"] !== undefined
    ? Number(flags["max-log-files"])
    : DEFAULT_MAX_LOG_FILES;
  if (!Number.isInteger(maxLogFiles) || maxLogFiles < 0) {
    throw new Error(`Invalid --max-log-files "${flags["max-log-files"]}"`);
  }

  let parsedSessions = [...repeatedSessions];
  if (flags.sessions !== undefined) {
    const rawJson = flags.sessions.startsWith("@")
      ? fs.readFileSync(path.resolve(process.cwd(), flags.sessions.slice(1)), "utf8")
      : flags.sessions;
    let decoded;
    try {
      decoded = JSON.parse(rawJson);
    } catch (error) {
      throw new Error(`Invalid --sessions JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(decoded)) {
      throw new Error("--sessions must be a JSON array");
    }
    parsedSessions = [...parsedSessions, ...decoded];
  }

  return {
    command,
    flags: {
      ...flags,
      port,
      stateDir,
      host: flags.host ?? DEFAULT_HUB_HOST,
      maxLogBytes,
      maxLogFiles,
      json: Boolean(flags.json),
      foreground: Boolean(flags.foreground),
      allowNonLoopback: Boolean(flags["allow-non-loopback"]),
      containerBridge: Boolean(flags["container-bridge"]),
      claim: Boolean(flags.claim),
      force: Boolean(flags.force)
    },
    sessions: parsedSessions
  };
}

function formatHumanOutput(command, result) {
  if (command === "status") {
    if (!result.running) {
      return `Equaxis Hub Daemon: stopped (stateDir=${result.stateDir}${result.stale ? ", stale state detected" : ""})`;
    }
    return [
      `Equaxis Hub Daemon: running (pid=${result.pid})`,
      `  url: ${result.url}`,
      `  stateDir: ${result.stateDir}`,
      `  activeClients: ${result.activeClients?.length ?? 0}`,
      `  detachedSessions: ${result.detachedSessions?.length ?? 0}`
    ].join("\n");
  }
  if (command === "start") {
    return `Equaxis Hub Daemon started: pid=${result.pid} url=${result.url} stateDir=${result.stateDir}`;
  }
  if (command === "stop") {
    return result.stopped
      ? `Equaxis Hub Daemon stopped (pid=${result.pid})`
      : `Equaxis Hub Daemon already stopped (stateDir=${result.stateDir})`;
  }
  if (command === "attach") {
    return `Attached client "${result.client?.clientId}" (activeClients=${result.activeClients?.length ?? 0}, restoredSessions=${result.restoredSessions?.length ?? 0})`;
  }
  if (command === "detach") {
    return `Detached client "${result.clientId}" (detachedSessions=${result.detachedSessions?.length ?? 0})`;
  }
  if (command === "rotate-log") {
    return result.rotated
      ? `Rotated hub.log (${result.previousBytes} -> ${result.currentBytes} bytes)`
      : `hub.log within limit (${result.currentBytes} <= ${result.maxBytes} bytes)`;
  }
  return JSON.stringify(result);
}

/**
 * 执行 Hub Daemon CLI 主分发流程。
 */
export async function runHubDaemonCli(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseHubDaemonCliArgs(argv, env);
  const { command, flags, sessions } = parsed;

  if (command === "help") {
    const text = formatHelp();
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, help: text }, null, 2));
    } else {
      console.log(text);
    }
    return { ok: true, command: "help" };
  }

  const manager = createHubDaemonManager({
    stateDir: flags.stateDir,
    host: flags.host,
    port: flags.port,
    maxLogBytes: flags.maxLogBytes,
    maxLogFiles: flags.maxLogFiles,
    allowNonLoopback: flags.allowNonLoopback,
    containerBridge: flags.containerBridge
  });

  if (command === "__daemon") {
    const launchToken = typeof env.EQUAXIS_HUB_LAUNCH_TOKEN === "string" ? env.EQUAXIS_HUB_LAUNCH_TOKEN.trim() : null;
    if ("EQUAXIS_HUB_LAUNCH_TOKEN" in env) {
      delete env.EQUAXIS_HUB_LAUNCH_TOKEN;
    }
    await manager.startForeground({ launchToken, handleSignals: true });
    return { ok: true, command: "__daemon" };
  }

  let result;
  switch (command) {
    case "start": {
      if (flags.foreground) {
        result = await manager.startForeground({ handleSignals: true });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(formatHumanOutput("start", result));
        return result;
      }
      result = await manager.startDetached();
      break;
    }
    case "stop": {
      const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : undefined;
      result = await manager.stop({ timeoutMs });
      break;
    }
    case "status": {
      result = await manager.status();
      break;
    }
    case "attach": {
      result = await manager.attach({
        ...(flags["client-id"] ? { clientId: flags["client-id"] } : {}),
        ...(flags["client-type"] ? { clientType: flags["client-type"] } : {}),
        ...(flags.label ? { label: flags.label } : {}),
        ...(flags.claim ? { claimDetached: true } : {})
      });
      break;
    }
    case "detach": {
      if (!flags["client-id"]) {
        throw new Error("detach requires --client-id <id>");
      }
      result = await manager.detach(flags["client-id"], sessions);
      break;
    }
    case "rotate-log": {
      result = manager.rotateLog({
        maxBytes: flags.maxLogBytes,
        maxFiles: flags.maxLogFiles,
        force: flags.force
      });
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatHumanOutput(command, result));
  }
  return result;
}

function checkIsEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const selfReal = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const argvReal = fs.realpathSync.native(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfReal.toLowerCase() === argvReal.toLowerCase()
      : selfReal === argvReal;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

const isEntrypoint = checkIsEntrypoint();

if (isEntrypoint) {
  runHubDaemonCli(process.argv.slice(2), process.env).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (process.argv.includes("--json")) {
      console.error(JSON.stringify({ ok: false, error: message, code: error?.code ?? "EERROR" }));
    } else {
      console.error(`equaxis-hub: ${message}`);
    }
    process.exit(1);
  });
}
