import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { sanitizeToolSubprocessEnv } from "#sandbox/os-backends";
import { killProcessTree, spawnTracked } from "#sandbox/process-tree";
import { resolveWindowsCmdInvocation } from "#sandbox/spawn-managed";

const requireFromHere = createRequire(import.meta.url);

function stripSurroundingQuotes(value) {
  const s = String(value ?? "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  return s;
}

function isReadableFileSync(target, existsSyncImpl) {
  if (!existsSyncImpl(target)) return false;
  if (existsSyncImpl !== fs.existsSync) return true;
  try {
    return fs.statSync(target).isFile();
  } catch {
    // catch-ok: stat 不可访问或非普通文件时视为不可直接执行
    return false;
  }
}

function findCommandOnWindowsPath(command, env, existsSyncImpl) {
  const cmdStr = String(command ?? "").trim();
  if (!cmdStr || cmdStr.includes("\\") || cmdStr.includes("/")) return cmdStr;
  if (path.win32.extname(cmdStr)) return cmdStr;

  const rawPathext = String(env?.PATHEXT ?? env?.Pathext ?? ".EXE;.CMD;.BAT;.COM");
  const exts = [];
  for (const part of rawPathext.split(";")) {
    const clean = part.trim();
    if (!clean) continue;
    if (!exts.includes(clean)) exts.push(clean);
    const lower = clean.toLowerCase();
    if (!exts.includes(lower)) exts.push(lower);
  }
  if (exts.length === 0) exts.push(".EXE", ".exe", ".CMD", ".cmd", ".BAT", ".bat", ".COM", ".com");

  const pathVar = String(env?.PATH ?? env?.Path ?? "");
  for (const rawDir of pathVar.split(";")) {
    const dir = stripSurroundingQuotes(rawDir);
    if (!dir) continue;
    // 在 Windows 上优先按 PATHEXT 解析 .exe/.cmd/.bat，避免误中同名扩展名缺失的 POSIX sh 包装脚本
    for (const ext of exts) {
      const candidate = path.win32.join(dir, `${cmdStr}${ext}`);
      if (isReadableFileSync(candidate, existsSyncImpl)) return candidate;
    }
  }
  return cmdStr;
}

/**
 * 解析协议适配器可执行命令（兼容 Windows `.cmd`/`.bat` 包装器、`node` 节点及本地 `typescript-language-server`）。
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   platform?: string;
 *   nodeExecPath?: string;
 *   existsSyncImpl?: (p: string) => boolean;
 *   resolveLocalTsLsp?: boolean;
 * }} [options]
 * @returns {{
 *   command: string;
 *   args: string[];
 *   envPatch: Record<string, string>;
 *   windowsVerbatimArguments: boolean;
 *   kind: string;
 * }}
 */
export function resolveProtocolCommand(command, args = [], options = {}) {
  const cmdStr = String(command ?? "").trim();
  const normalizedArgs = Array.isArray(args) ? args.map(String) : [];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;

  if (options.resolveLocalTsLsp !== false && cmdStr === "typescript-language-server") {
    try {
      const pkg = requireFromHere.resolve("typescript-language-server/package.json");
      const cli = path.join(path.dirname(pkg), "lib", "cli.mjs");
      if (existsSyncImpl(cli)) {
        return {
          command: nodeExecPath,
          args: [cli, ...normalizedArgs],
          envPatch: { ELECTRON_RUN_AS_NODE: "1" },
          windowsVerbatimArguments: false,
          kind: "node-cli"
        };
      }
    } catch {
      // catch-ok: 本地未解析到依赖时回退 PATH 查找全局可执行文件
    }
  }

  if (cmdStr === "node") {
    return {
      command: nodeExecPath,
      args: normalizedArgs,
      envPatch: { ELECTRON_RUN_AS_NODE: "1" },
      windowsVerbatimArguments: false,
      kind: "node-cli"
    };
  }

  if (platform === "win32") {
    const located = findCommandOnWindowsPath(cmdStr, env, existsSyncImpl);
    const ext = path.win32.extname(located).toLowerCase();
    const base = path.win32.basename(located).toLowerCase();
    if (ext === ".cmd" || ext === ".bat" || base === "npm" || base === "npx") {
      const winInv = resolveWindowsCmdInvocation(located, normalizedArgs, {
        env,
        platform,
        nodeExecPath,
        existsSyncImpl
      });
      return {
        command: winInv.command,
        args: winInv.args,
        envPatch: winInv.kind === "node-cli" ? { ELECTRON_RUN_AS_NODE: "1" } : {},
        windowsVerbatimArguments: Boolean(winInv.windowsVerbatimArguments),
        kind: winInv.kind
      };
    }
    return {
      command: located,
      args: normalizedArgs,
      envPatch: {},
      windowsVerbatimArguments: false,
      kind: "direct"
    };
  }

  return {
    command: cmdStr,
    args: normalizedArgs,
    envPatch: {},
    windowsVerbatimArguments: false,
    kind: "direct"
  };
}

function parseHeaders(text) {
  const headers = new Map();
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
  }
  return headers;
}

const MAX_HEADER_BYTES = 64 * 1024;

function createFrameParser(onMessage, onError) {
  let buffer = Buffer.alloc(0);
  const parser = (chunk) => {
    if (chunk === undefined || chunk === null) return;
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")]);
    while (true) {
      const crlfIdx = buffer.indexOf(Buffer.from("\r\n\r\n"));
      const lfIdx = buffer.indexOf(Buffer.from("\n\n"));
      let headerEnd = -1;
      let delimiterLength = 0;
      if (crlfIdx >= 0 && (lfIdx === -1 || crlfIdx < lfIdx)) {
        headerEnd = crlfIdx;
        delimiterLength = 4;
      } else if (lfIdx >= 0) {
        headerEnd = lfIdx;
        delimiterLength = 2;
      }
      if (headerEnd === -1) {
        if (buffer.length > MAX_HEADER_BYTES) {
          onError(new Error(`protocol frame header exceeds ${MAX_HEADER_BYTES} bytes`));
          buffer = Buffer.alloc(0);
        }
        return;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        onError(new Error(`protocol frame header exceeds ${MAX_HEADER_BYTES} bytes`));
        buffer = Buffer.alloc(0);
        return;
      }
      const headers = parseHeaders(buffer.subarray(0, headerEnd).toString("utf8"));
      const length = Number(headers.get("content-length"));
      if (!Number.isInteger(length) || length < 0) {
        onError(new Error("protocol frame is missing a valid Content-Length header"));
        buffer = buffer.subarray(headerEnd + delimiterLength);
        continue;
      }
      const bodyStart = headerEnd + delimiterLength;
      if (buffer.length < bodyStart + length) return;
      const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      buffer = buffer.subarray(bodyStart + length);
      try {
        onMessage(JSON.parse(body));
      } catch (error) {
        onError(new Error(`protocol frame body is not valid JSON: ${error.message}`));
      }
    }
  };
  Object.defineProperty(parser, "bufferedBytes", { get: () => buffer.length });
  return parser;
}

export function createStdioTransport(streams, options = {}) {
  const input = streams.input;
  const output = streams.output;
  const errorOutput = streams.error;
  const messageHandlers = new Set();
  const errorHandlers = new Set();
  const closeHandlers = new Set();
  let closed = false;
  let closeReason = null;

  const emitError = (error) => {
    for (const handler of errorHandlers) handler(error);
  };
  const notifyClose = (reason = null) => {
    if (closed) return;
    closed = true;
    closeReason = reason ?? null;
    for (const handler of closeHandlers) handler(closeReason);
  };

  const parser = createFrameParser(
    (message) => {
      for (const handler of messageHandlers) handler(message);
    },
    emitError
  );

  output?.on("data", parser);
  errorOutput?.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (!text) return;
    emitError(new Error(text));
  });
  input?.on?.("error", (error) => {
    emitError(error);
    notifyClose(error);
  });
  if (typeof options.onAttachLifecycle === "function") {
    options.onAttachLifecycle({ notifyClose, emitError });
  }

  return {
    send(frame) {
      if (closed || !input || input.destroyed || input.writableEnded) {
        throw new Error("protocol transport input is closed");
      }
      input.write(frame);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    onClose(handler) {
      if (typeof handler !== "function") return () => {};
      if (closed) {
        handler(closeReason);
        return () => {};
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      notifyClose();
      if (typeof input?.end === "function" && !input.writableEnded) input.end();
      if (options.destroyOutput && typeof output?.destroy === "function" && !output.destroyed) output.destroy();
    },
    get bufferedBytes() {
      return parser.bufferedBytes ?? 0;
    }
  };
}

export function spawnProtocolProcess(command, args = [], options = {}) {
  const sanitizedEnv = sanitizeToolSubprocessEnv(options.env ?? process.env);
  const resolved = resolveProtocolCommand(command, args, { env: sanitizedEnv });
  const child = spawnTracked({
    command: resolved.command,
    args: resolved.args,
    options: {
      cwd: options.cwd,
      env: { ...sanitizedEnv, ...resolved.envPatch },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: options.windowsHide ?? true,
      shell: false,
      detached: process.platform !== "win32",
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    },
    label: `protocol:${String(command).split(/[\\/]/).pop()}`
  });
  let lifecycle = null;
  const transport = createStdioTransport(
    {
      input: child.stdin,
      output: child.stdout,
      error: child.stderr
    },
    {
      onAttachLifecycle: (hooks) => {
        lifecycle = hooks;
      }
    }
  );
  child.once("error", (error) => {
    lifecycle?.emitError(error);
    lifecycle?.notifyClose(error);
  });
  child.once("exit", (code, signal) => {
    lifecycle?.notifyClose(new Error(`protocol process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`));
  });
  const close = () => {
    transport.close();
    if (child?.pid) {
      if (process.platform === "win32") {
        // Windows 下必须先用 taskkill /T 沿存活的父 PID 清理整棵进程树，再兜底调用 child.kill()，
        // 避免先杀父进程导致 taskkill /T 丢失父子链而留下孤儿孙进程。
        let treeKilled = false;
        try {
          const tk = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 1500
          });
          treeKilled = tk.status === 0;
        } catch {
          // catch-ok: taskkill 不可用时继续执行下方 child.kill() 兜底
        }
        if (!child.killed) {
          try {
            child.kill(options.signal ?? "SIGTERM");
          } catch {
            // catch-ok: taskkill 已终止父进程时 child.kill 可能返回 ESRCH/EPERM
          }
        }
        if (treeKilled && !child.killed) {
          try {
            Object.defineProperty(child, "killed", { value: true, configurable: true, writable: true });
          } catch {
            // catch-ok: 无法覆盖 killed 属性时忽略
          }
        }
      } else {
        // POSIX: detached 子进程为进程组长；先同步信号整组 -pid（及 killProcessTree），
        // 再在 finally 中兜底 child.kill()，防止先杀父进程引发子进程脱组逃逸。
        const signal = options.signal ?? "SIGTERM";
        let groupSignaled = false;
        try {
          process.kill(-child.pid, signal);
          groupSignaled = true;
        } catch {
          // catch-ok: 进程尚未建组或已退出时交由 killProcessTree 与 child.kill 兜底
        }
        void killProcessTree(child.pid, { signal: options.signal ?? "SIGKILL" }).finally(() => {
          if (!child.killed) {
            try {
              child.kill(signal);
            } catch {
              // catch-ok: 进程组终止后 child.kill 可能返回 ESRCH
            }
          }
        });
        if (groupSignaled && !child.killed) {
          try {
            Object.defineProperty(child, "killed", { value: true, configurable: true, writable: true });
          } catch {
            // catch-ok: 无法覆盖 killed 属性时忽略
          }
        }
      }
    }
  };
  return { process: child, transport, close };
}

/**
 * Connect to an external protocol adapter over TCP (e.g. debugpy.adapter,
 * which is a TCP server rather than a stdio process). Returns the same
 * transport interface as spawnProtocolProcess so callers are interchangeable.
 */
export function connectProtocolSocket(host, port, options = {}) {
  const socket = net.createConnection({ host, port });
  let lifecycle = null;
  const transport = createStdioTransport(
    {
      input: socket,
      output: socket,
      error: undefined
    },
    {
      destroyOutput: true,
      onAttachLifecycle: (hooks) => {
        lifecycle = hooks;
      }
    }
  );
  socket.once("error", (error) => {
    lifecycle?.emitError(error);
    lifecycle?.notifyClose(error);
  });
  socket.once("close", () => {
    lifecycle?.notifyClose(new Error("protocol socket closed"));
  });
  const close = () => {
    transport.close();
    if (!socket.destroyed) socket.destroy();
  };
  return { socket, transport, close, kind: "tcp" };
}
