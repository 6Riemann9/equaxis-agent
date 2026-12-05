/* equaxis-spawn-exempt */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { registerChild, unregisterChild } from "./process-tree.mjs";

const CMD_WRAPPER_EXTENSIONS = new Set([".cmd", ".bat"]);
const NPM_ALIASES = new Set(["npm", "npm.cmd"]);
const NPX_ALIASES = new Set(["npx", "npx.cmd"]);

function validateCommandAndArgs(command, args) {
  const cmdStr = String(command ?? "");
  if (!cmdStr.trim() || cmdStr.includes("\0")) {
    throw new Error("spawnManaged: invalid command");
  }
  const normalizedArgs = Array.isArray(args) ? args.map((item) => String(item ?? "")) : [];
  for (const arg of normalizedArgs) {
    if (arg.includes("\0")) {
      throw new Error("spawnManaged: argument contains NUL byte");
    }
  }
  return { cmdStr, normalizedArgs };
}

function isNodeCommand(cmdStr, nodeExecPath) {
  const trimmed = cmdStr.trim();
  if (trimmed === "node") return true;
  if (nodeExecPath && trimmed === nodeExecPath) return true;
  const base = path.win32.basename(trimmed).toLowerCase();
  return base === "node" || base === "node.exe";
}

function findNpmFamilyCliScript(kind, { env, nodeExecPath, existsSyncImpl, checkEnvExists }) {
  const targetFile = kind === "npx" ? "npx-cli.js" : "npm-cli.js";
  const envNpmExec = typeof env?.npm_execpath === "string" ? env.npm_execpath.trim() : "";

  if (envNpmExec) {
    const execBase = path.win32.basename(envNpmExec).toLowerCase();
    if (kind === "npm" && /^npm(?:-cli)?\.c?m?js$/i.test(execBase)) {
      if (!checkEnvExists || existsSyncImpl(envNpmExec)) {
        return envNpmExec;
      }
    }
    if (kind === "npx" && /^npx(?:-cli)?\.c?m?js$/i.test(execBase)) {
      if (!checkEnvExists || existsSyncImpl(envNpmExec)) {
        return envNpmExec;
      }
    }
    if (kind === "npx" && /^npm(?:-cli)?\.c?m?js$/i.test(execBase)) {
      const siblingNpx = path.win32.join(path.win32.dirname(envNpmExec), "npx-cli.js");
      if (existsSyncImpl(siblingNpx)) {
        return siblingNpx;
      }
      const posixSiblingNpx = path.join(path.dirname(envNpmExec), "npx-cli.js");
      if (existsSyncImpl(posixSiblingNpx)) {
        return posixSiblingNpx;
      }
    }
  }

  const execDirs = [
    path.win32.dirname(nodeExecPath),
    path.dirname(nodeExecPath),
    path.posix.dirname(nodeExecPath)
  ];
  for (const dir of [...new Set(execDirs)]) {
    if (!dir) continue;
    const candidateWin = path.win32.join(dir, "node_modules", "npm", "bin", targetFile);
    if (existsSyncImpl(candidateWin)) {
      return candidateWin;
    }
    const candidatePosix = path.join(dir, "node_modules", "npm", "bin", targetFile);
    if (existsSyncImpl(candidatePosix)) {
      return candidatePosix;
    }
    const candidatePosixLib = path.join(dir, "..", "lib", "node_modules", "npm", "bin", targetFile);
    if (existsSyncImpl(candidatePosixLib)) {
      return candidatePosixLib;
    }
    const candidatePosixLibNative = path.posix.join(
      dir,
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      targetFile
    );
    if (existsSyncImpl(candidatePosixLibNative)) {
      return candidatePosixLibNative;
    }
  }

  return null;
}

/**
 * 始终使用当前 `process.execPath` 并注入 `ELECTRON_RUN_AS_NODE=1` 构造受控 Node 子进程调用参数。
 *
 * @param {string[]} [scriptArgs]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {{ nodeExecPath?: string }} [options]
 */
export function resolveNodeInvocation(scriptArgs = [], env = process.env, options = {}) {
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const normalizedArgs = Array.isArray(scriptArgs) ? scriptArgs.map((item) => String(item ?? "")) : [];
  for (const arg of normalizedArgs) {
    if (arg.includes("\0")) {
      throw new Error("resolveNodeInvocation: argument contains NUL byte");
    }
  }
  return {
    command: nodeExecPath,
    args: normalizedArgs,
    env: {
      ...(env ?? process.env),
      ELECTRON_RUN_AS_NODE: "1"
    }
  };
}

/**
 * 为 Windows `cmd.exe /d /s /c` 安全转义单个命令或参数，保留空白、引号与元字符。
 *
 * @param {unknown} arg
 */
export function escapeWindowsCmdArg(arg) {
  const s = String(arg ?? "");
  if (s.includes("\0")) {
    throw new Error("escapeWindowsCmdArg: argument contains NUL byte");
  }
  if (s.length === 0) return '""';
  if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s;
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * 将 Windows 下的 `npm`/`npx`/`.cmd`/`.bat` 调用规范化为可安全执行的调用描述符：
 * - `npm`/`npx` 优先解析 `env.npm_execpath` 或同级 `{npm,npx}-cli.js` 并以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 执行；
 * - 其他 `.cmd`/`.bat` 或未解析到 CLI 脚本的 `npm`/`npx` 改走 `cmd.exe /d /s /c` + `windowsHide: true`。
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   platform?: string;
 *   nodeExecPath?: string;
 *   existsSyncImpl?: (p: string) => boolean;
 * }} [options]
 */
export function resolveWindowsCmdInvocation(command, args = [], options = {}) {
  const { cmdStr, normalizedArgs } = validateCommandAndArgs(command, args);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;

  if (platform !== "win32") {
    return {
      command: cmdStr,
      args: normalizedArgs,
      env: { ...env },
      windowsHide: true,
      windowsVerbatimArguments: false,
      shell: false,
      kind: "direct"
    };
  }

  const baseName = path.win32.basename(cmdStr).toLowerCase();
  const extName = path.win32.extname(baseName);

  if (NPM_ALIASES.has(baseName) || NPX_ALIASES.has(baseName)) {
    const cliKind = NPX_ALIASES.has(baseName) ? "npx" : "npm";
    const cliScript = findNpmFamilyCliScript(cliKind, {
      env,
      nodeExecPath,
      existsSyncImpl,
      checkEnvExists: typeof options.existsSyncImpl === "function"
    });
    if (cliScript) {
      return {
        command: nodeExecPath,
        args: [cliScript, ...normalizedArgs],
        env: {
          ...env,
          ELECTRON_RUN_AS_NODE: "1"
        },
        windowsHide: true,
        windowsVerbatimArguments: false,
        shell: false,
        kind: "node-cli"
      };
    }
  }

  const needsCmdWrapper =
    CMD_WRAPPER_EXTENSIONS.has(extName) || NPM_ALIASES.has(baseName) || NPX_ALIASES.has(baseName);

  if (needsCmdWrapper) {
    const effectiveCmd =
      baseName === "npm" || baseName === "npx" ? `${cmdStr}.cmd` : cmdStr;
    const cmdLine = [escapeWindowsCmdArg(effectiveCmd), ...normalizedArgs.map(escapeWindowsCmdArg)].join(" ");
    const comspec =
      (typeof env.COMSPEC === "string" && env.COMSPEC.trim()) ||
      (typeof env.ComSpec === "string" && env.ComSpec.trim()) ||
      process.env.COMSPEC ||
      "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      env: { ...env },
      windowsHide: true,
      windowsVerbatimArguments: true,
      shell: false,
      kind: "cmd"
    };
  }

  return {
    command: cmdStr,
    args: normalizedArgs,
    env: { ...env },
    windowsHide: true,
    windowsVerbatimArguments: false,
    shell: false,
    kind: "direct"
  };
}

function prepareManagedInvocation(command, args = [], options = {}) {
  const { cmdStr, normalizedArgs } = validateCommandAndArgs(command, args);
  const platform = options.platform ?? process.platform;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const baseEnv = options.env !== undefined ? { ...options.env } : { ...process.env };

  let resolvedCommand = cmdStr;
  let resolvedArgs = normalizedArgs;
  let resolvedEnv = baseEnv;
  let forceCmd = false;
  let windowsVerbatimArguments = options.windowsVerbatimArguments;

  if (cmdStr === "node") {
    const nodeInv = resolveNodeInvocation(resolvedArgs, resolvedEnv, { nodeExecPath });
    resolvedCommand = nodeInv.command;
    resolvedArgs = nodeInv.args;
    resolvedEnv = nodeInv.env;
  } else {
    const winInv = resolveWindowsCmdInvocation(resolvedCommand, resolvedArgs, {
      env: resolvedEnv,
      platform,
      nodeExecPath,
      existsSyncImpl: options.existsSyncImpl
    });
    resolvedCommand = winInv.command;
    resolvedArgs = winInv.args;
    resolvedEnv = winInv.env;
    forceCmd = winInv.kind === "cmd";
    if (winInv.windowsVerbatimArguments) {
      windowsVerbatimArguments = true;
    }
    if (winInv.kind === "direct" && isNodeCommand(resolvedCommand, nodeExecPath)) {
      resolvedEnv = {
        ...resolvedEnv,
        ELECTRON_RUN_AS_NODE: "1"
      };
    }
  }

  const {
    trackProcessTree: _trackProcessTree,
    processLabel: _processLabel,
    spawnImpl: _spawnImpl,
    spawnSyncImpl: _spawnSyncImpl,
    platform: _platform,
    nodeExecPath: _nodeExecPath,
    existsSyncImpl: _existsSyncImpl,
    ...restOptions
  } = options;

  const finalOptions = {
    ...restOptions,
    env: resolvedEnv,
    shell: forceCmd ? false : (restOptions.shell ?? false),
    windowsHide: forceCmd ? true : (restOptions.windowsHide ?? true)
  };

  if (windowsVerbatimArguments !== undefined) {
    finalOptions.windowsVerbatimArguments = windowsVerbatimArguments;
  }

  return {
    command: resolvedCommand,
    args: resolvedArgs,
    options: finalOptions
  };
}

/**
 * 统一受控异步子进程启动器：强制规范化 Node/npm/npx/.cmd 调用并注入 `windowsHide: true`。
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {Record<string, any>} [options]
 */
export function spawnManaged(command, args = [], options = {}) {
  const prepared = prepareManagedInvocation(command, args, options);
  const spawnImpl = options.spawnImpl ?? spawn;
  const child = spawnImpl(prepared.command, prepared.args, prepared.options);

  if (options.trackProcessTree) {
    const pid = child?.pid;
    if (pid) {
      registerChild(pid, {
        label: String(options.processLabel ?? path.win32.basename(prepared.command))
      });
    }
    const cleanup = () => {
      if (child?.pid) {
        unregisterChild(child.pid);
      }
    };
    child?.once?.("exit", cleanup);
    child?.once?.("error", cleanup);
  }

  return child;
}

/**
 * 统一受控同步子进程启动器：强制规范化 Node/npm/npx/.cmd 调用并注入 `windowsHide: true`。
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {Record<string, any>} [options]
 */
export function spawnSyncManaged(command, args = [], options = {}) {
  const prepared = prepareManagedInvocation(command, args, options);
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  return spawnSyncImpl(prepared.command, prepared.args, prepared.options);
}

/**
 * 创建跨 chunk UTF-8 流解码器，避免中文等多字节序列被流切片截断产生 `U+FFFD`。
 */
export function createManagedStreamDecoder() {
  const decoder = new StringDecoder("utf8");
  return {
    /** @param {unknown} chunk */
    write(chunk) {
      if (chunk === null || chunk === undefined) return "";
      if (typeof chunk === "string") return chunk;
      if (Buffer.isBuffer(chunk)) return decoder.write(chunk);
      if (ArrayBuffer.isView(chunk)) {
        return decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      return decoder.write(Buffer.from(String(chunk)));
    },
    end() {
      return decoder.end();
    }
  };
}
