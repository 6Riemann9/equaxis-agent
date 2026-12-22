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
const CMD_UNQUOTED_META_RE = /[&|<>()^%!]/;

function assertSafeWindowsCmdToken(escaped) {
  let inQuotes = false;
  for (let i = 0; i < escaped.length; i += 1) {
    const ch = escaped[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && CMD_UNQUOTED_META_RE.test(ch)) {
      throw new Error(`escapeWindowsCmdArg: unsafe unquoted cmd.exe metacharacter "${ch}"`);
    }
  }
  if (inQuotes) {
    throw new Error("escapeWindowsCmdArg: unbalanced double quote in cmd.exe argument");
  }
}

export function escapeWindowsCmdArg(arg) {
  const s = String(arg ?? "");
  if (s.includes("\0")) {
    throw new Error("escapeWindowsCmdArg: argument contains NUL byte");
  }
  if (s.includes("\r") || s.includes("\n")) {
    throw new Error("escapeWindowsCmdArg: argument contains CR/LF control character");
  }
  if (s.includes("%")) {
    throw new Error("escapeWindowsCmdArg: argument contains cmd.exe % expansion character");
  }
  if (s.length === 0) return '""';
  if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s;
  const escaped = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  assertSafeWindowsCmdToken(escaped);
  return escaped;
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
    assertSafeWindowsCmdToken(cmdLine);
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

function normalizeOemEncoding(encoding, locale) {
  const raw = String(encoding ?? "").trim().toLowerCase();
  if (raw) {
    if (raw === "utf8" || raw === "utf-8") return "utf-8";
    if (raw === "cp936" || raw === "gbk" || raw === "gb2312" || raw === "gb18030") {
      return "gb18030";
    }
    if (raw === "cp950" || raw === "big5") return "big5";
    if (raw === "cp932" || raw === "shift_jis" || raw === "sjis") return "shift_jis";
    if (raw === "cp949" || raw === "euc-kr") return "euc-kr";
    if (raw === "cp1252" || raw === "windows-1252") return "windows-1252";
    return raw;
  }
  const loc = String(locale ?? Intl.DateTimeFormat().resolvedOptions().locale ?? "").toLowerCase();
  if (loc.startsWith("zh-tw") || loc.startsWith("zh-hk") || loc.startsWith("zh-mo") || loc.includes("hant")) {
    return "big5";
  }
  if (loc.startsWith("zh")) return "gb18030";
  if (loc.startsWith("ja")) return "shift_jis";
  if (loc.startsWith("ko")) return "euc-kr";
  return "windows-1252";
}

function inspectUtf8(buf) {
  let i = 0;
  let hasNonAscii = false;
  let onlyAsciiOr2Byte = true;
  let has3PlusByte = false;
  while (i < buf.length) {
    const b = buf[i];
    if (b < 0x80) {
      i += 1;
      continue;
    }
    hasNonAscii = true;
    if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= buf.length) {
        return { status: "incomplete", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      const b1 = buf[i + 1];
      if (b1 < 0x80 || b1 > 0xbf) {
        return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      i += 2;
      continue;
    }
    if (b >= 0xe0 && b <= 0xef) {
      onlyAsciiOr2Byte = false;
      has3PlusByte = true;
      if (i + 1 >= buf.length) {
        return { status: "incomplete", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      const b1 = buf[i + 1];
      const b1Ok =
        (b === 0xe0 && b1 >= 0xa0 && b1 <= 0xbf) ||
        (b === 0xed && b1 >= 0x80 && b1 <= 0x9f) ||
        (b !== 0xe0 && b !== 0xed && b1 >= 0x80 && b1 <= 0xbf);
      if (!b1Ok) {
        return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      if (i + 2 >= buf.length) {
        return { status: "incomplete", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      const b2 = buf[i + 2];
      if (b2 < 0x80 || b2 > 0xbf) {
        return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      i += 3;
      continue;
    }
    if (b >= 0xf0 && b <= 0xf4) {
      onlyAsciiOr2Byte = false;
      has3PlusByte = true;
      if (i + 1 >= buf.length) {
        return { status: "incomplete", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      const b1 = buf[i + 1];
      const b1Ok =
        (b === 0xf0 && b1 >= 0x90 && b1 <= 0xbf) ||
        (b === 0xf4 && b1 >= 0x80 && b1 <= 0x8f) ||
        (b > 0xf0 && b < 0xf4 && b1 >= 0x80 && b1 <= 0xbf);
      if (!b1Ok) {
        return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      if (i + 2 >= buf.length || i + 3 >= buf.length) {
        return { status: "incomplete", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      if (b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) {
        return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
      }
      i += 4;
      continue;
    }
    return { status: "invalid", validUpTo: i, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
  }
  return { status: "ok", validUpTo: buf.length, hasNonAscii, onlyAsciiOr2Byte, has3PlusByte };
}

function isDbcsLeadByte(b, encoding) {
  if (encoding === "shift_jis") {
    return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
  }
  if (encoding === "gb18030" || encoding === "big5" || encoding === "euc-kr") {
    return b >= 0x81 && b <= 0xfe;
  }
  return false;
}

function computeCompleteOemLen(buf, encoding) {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (isDbcsLeadByte(b, encoding)) {
      if (i + 1 >= buf.length) break;
      if (encoding === "gb18030" && buf[i + 1] >= 0x30 && buf[i + 1] <= 0x39) {
        if (i + 3 >= buf.length) break;
        i += 4;
      } else {
        i += 2;
      }
    } else {
      i += 1;
    }
  }
  return i;
}

function makeOemTextDecoder(encoding) {
  try {
    return new TextDecoder(encoding, { fatal: false });
  } catch {
    return new TextDecoder("utf-8", { fatal: false });
  }
}

/**
 * 创建跨 chunk 流解码器：非 Windows 默认走 UTF-8，Windows 下自动兼容 UTF-8 与 CP936/GBK/OEM 双字节边界，
 * 避免中文等多字节序列被 read buffer 切片截断产生 `U+FFFD` 或将 GBK `位`/`效` 误判为 UTF-8 `λ`/`Ч`。
 *
 * @param {{ platform?: string, fallbackEncoding?: string, locale?: string }} [options]
 */
export function createManagedStreamDecoder(options = {}) {
  const platform = options.platform ?? process.platform;
  const fallbackEncoding = normalizeOemEncoding(options.fallbackEncoding, options.locale);
  const useDualDecoder =
    (platform === "win32" && fallbackEncoding !== "utf-8") ||
    Boolean(options.fallbackEncoding && fallbackEncoding !== "utf-8");

  if (!useDualDecoder) {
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

  const oemDecoder = makeOemTextDecoder(fallbackEncoding);
  let pending = Buffer.alloc(0);
  let seenOem = false;

  const decodeOem = (slice) => {
    if (!slice || slice.length === 0) return "";
    return oemDecoder.decode(slice);
  };

  const drainOemPrefix = () => {
    const len = computeCompleteOemLen(pending, fallbackEncoding);
    if (len === 0) return "";
    const text = decodeOem(pending.subarray(0, len));
    pending = pending.subarray(len);
    return text;
  };

  const firstNonAsciiIndex = (buf) => {
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] >= 0x80) return i;
    }
    return buf.length;
  };

  return {
    /** @param {unknown} chunk */
    write(chunk) {
      if (chunk === null || chunk === undefined) return "";
      if (typeof chunk === "string") return chunk;
      let incoming;
      if (Buffer.isBuffer(chunk)) {
        incoming = chunk;
      } else if (ArrayBuffer.isView(chunk)) {
        incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      } else {
        incoming = Buffer.from(String(chunk));
      }
      if (incoming.length > 0) {
        pending = pending.length === 0 ? incoming : Buffer.concat([pending, incoming]);
      }

      let out = "";

      // 1. 按行界 `\n` 逐行判定 UTF-8 vs OEM（`\n` 绝不会作为 UTF-8 续字节或 DBCS 尾字节）
      while (true) {
        const nlPos = pending.indexOf(0x0a);
        if (nlPos === -1) break;
        const line = pending.subarray(0, nlPos + 1);
        const info = inspectUtf8(line);
        if (info.status === "ok" && !(seenOem && info.onlyAsciiOr2Byte && info.hasNonAscii)) {
          if (info.has3PlusByte) seenOem = false;
          out += line.toString("utf8");
        } else {
          if (info.hasNonAscii) seenOem = true;
          out += decodeOem(line);
        }
        pending = pending.subarray(nlPos + 1);
      }

      // 2. 处理未换行尾部，隔离半个 UTF-8 / DBCS 字符及 2 字节 GBK/UTF-8 歧义
      if (pending.length > 0) {
        const info = inspectUtf8(pending);
        if (info.status === "ok") {
          if (!info.hasNonAscii) {
            out += pending.toString("utf8");
            pending = Buffer.alloc(0);
          } else if (info.onlyAsciiOr2Byte) {
            if (seenOem) {
              out += drainOemPrefix();
            } else if (pending.length >= 128) {
              out += pending.toString("utf8");
              pending = Buffer.alloc(0);
            } else {
              const idx = firstNonAsciiIndex(pending);
              if (idx > 0) {
                out += pending.subarray(0, idx).toString("utf8");
                pending = pending.subarray(idx);
              }
            }
          } else {
            if (info.has3PlusByte) seenOem = false;
            out += pending.toString("utf8");
            pending = Buffer.alloc(0);
          }
        } else if (info.status === "incomplete") {
          const valid = info.validUpTo;
          if (valid > 0) {
            const prefix = pending.subarray(0, valid);
            const pInfo = inspectUtf8(prefix);
            if (!pInfo.hasNonAscii) {
              out += prefix.toString("utf8");
              pending = pending.subarray(valid);
            } else if (pInfo.onlyAsciiOr2Byte) {
              if (seenOem) {
                out += decodeOem(prefix);
                pending = pending.subarray(valid);
              } else if (pending.length < 128) {
                const idx = firstNonAsciiIndex(prefix);
                if (idx > 0) {
                  out += prefix.subarray(0, idx).toString("utf8");
                  pending = pending.subarray(idx);
                }
              } else {
                out += prefix.toString("utf8");
                pending = pending.subarray(valid);
              }
            } else {
              if (pInfo.has3PlusByte) seenOem = false;
              out += prefix.toString("utf8");
              pending = pending.subarray(valid);
            }
          }
        } else {
          seenOem = true;
          out += drainOemPrefix();
        }
      }

      return out;
    },
    end() {
      if (pending.length === 0) return "";
      const info = inspectUtf8(pending);
      let tail;
      if (info.status === "ok" && !(seenOem && info.onlyAsciiOr2Byte && info.hasNonAscii)) {
        tail = pending.toString("utf8");
      } else {
        tail = decodeOem(pending);
      }
      pending = Buffer.alloc(0);
      return tail;
    }
  };
}
