import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  DEFAULT_EQUAXIS_PACKAGE,
  DEFAULT_MIN_NODE_MAJOR,
  formatSshCommandLine,
  sanitizeSshRedacted,
  shellQuotePosix,
  validateNpmPackageSpec,
  validateRemoteWorkspacePath,
  validateSshConnectionOptions
} from "#protocol/ssh-core";
import { buildSshInvocation } from "#sandbox/ssh-backend";

const execFileAsync = promisify(execFile);

function resolveRemoteDirShellExpr(validatedDir) {
  if (!validatedDir) return null;
  if (validatedDir === "~") {
    return '"${HOME:-$(pwd)}"';
  }
  if (validatedDir.startsWith("~/")) {
    const suffix = validatedDir.slice(2);
    return `"${"${HOME:-$(pwd)}"}/"${shellQuotePosix(suffix)}`;
  }
  return shellQuotePosix(validatedDir);
}

/**
 * 生成安全、幂等的 POSIX `/bin/sh` 远端探测与运行态引导脚本。
 */
export function buildRemoteBootstrapScript({
  remoteDir,
  installNative = true,
  installEquaxis = true,
  probeOnly = false,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR
} = {}) {
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const validatedPkg = validateNpmPackageSpec(equaxisPackage);
  const parsedMinMajor = Number(minNodeMajor);
  if (!Number.isInteger(parsedMinMajor) || parsedMinMajor < 18 || parsedMinMajor > 99) {
    throw new Error(`Invalid minNodeMajor: ${String(minNodeMajor)}`);
  }

  const shouldInstallEquaxis = !probeOnly && installEquaxis !== false ? 1 : 0;
  const shouldInstallNative = !probeOnly && installNative !== false ? 1 : 0;
  const dirExpr = resolveRemoteDirShellExpr(validatedDir);

  const lines = [
    "#!/bin/sh",
    "set -eu",
    'if [ -n "${HOME:-}" ]; then',
    '  PATH="$HOME/.local/bin:$HOME/.cargo/bin:$HOME/.equaxis/bin:$HOME/.equaxis/runtime/node_modules/.bin:$PATH"',
    "  export PATH",
    "fi"
  ];

  if (dirExpr) {
    lines.push(
      `EQX_TARGET_DIR=${dirExpr}`,
      'mkdir -p "$EQX_TARGET_DIR"',
      'cd "$EQX_TARGET_DIR"',
      'EQX_DIR_RESOLVED=$(pwd)'
    );
  } else {
    lines.push('EQX_DIR_RESOLVED=$(pwd)');
  }

  lines.push(
    'if [ -d "$EQX_DIR_RESOLVED" ] && [ -w "$EQX_DIR_RESOLVED" ]; then EQX_DIR_WRITABLE=1; else EQX_DIR_WRITABLE=0; fi',
    "EQX_OS=$(uname -s 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '[ -n "$EQX_OS" ] || EQX_OS="unknown"',
    "EQX_ARCH=$(uname -m 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '[ -n "$EQX_ARCH" ] || EQX_ARCH="unknown"',
    "EQX_NODE_BIN=$(command -v node 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'EQX_NODE_RAW=""',
    'EQX_NODE_MAJOR=""',
    "EQX_NODE_OK=0",
    'if [ -n "$EQX_NODE_BIN" ]; then',
    '  EQX_NODE_RAW=$("$EQX_NODE_BIN" -v 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    '  EQX_NODE_CLEAN="${EQX_NODE_RAW#v}"',
    '  EQX_NODE_MAJOR="${EQX_NODE_CLEAN%%.*}"',
    '  case "$EQX_NODE_MAJOR" in',
    "    ''|*[!0-9]*) EQX_NODE_MAJOR=\"\" ;;",
    "    *)",
    `      if [ "$EQX_NODE_MAJOR" -ge ${parsedMinMajor} ]; then`,
    "        EQX_NODE_OK=1",
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    "EQX_NPM_BIN=$(command -v npm 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    "",
    "# 幂等探测与按需引导 equaxis CLI",
    "EQX_CLI_BIN=$(command -v equaxis 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'if [ -z "$EQX_CLI_BIN" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.equaxis/runtime/node_modules/.bin/equaxis" ]; then',
    '  EQX_CLI_BIN="$HOME/.equaxis/runtime/node_modules/.bin/equaxis"',
    "fi",
    'if [ -z "$EQX_CLI_BIN" ] && [ -f "$EQX_DIR_RESOLVED/scripts/equaxis.mjs" ] && [ "$EQX_NODE_OK" -eq 1 ]; then',
    '  EQX_CLI_BIN="$EQX_DIR_RESOLVED/scripts/equaxis.mjs"',
    "fi",
    'EQX_CLI_ACTION="present"',
    `EQX_PKG=${shellQuotePosix(validatedPkg)}`,
    'if [ -z "$EQX_CLI_BIN" ]; then',
    `  if [ ${shouldInstallEquaxis} -eq 1 ] && [ "$EQX_NODE_OK" -eq 1 ] && [ -n "$EQX_NPM_BIN" ]; then`,
    '    if "$EQX_NPM_BIN" install -g --no-audit --no-fund "$EQX_PKG" >/dev/null 2>&1; then',
    '      EQX_CLI_ACTION="installed_global"',
    "      EQX_CLI_BIN=$(command -v equaxis 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '    elif [ -n "${HOME:-}" ]; then',
    '      mkdir -p "$HOME/.equaxis/runtime"',
    '      if "$EQX_NPM_BIN" install --prefix "$HOME/.equaxis/runtime" --no-save --no-audit --no-fund "$EQX_PKG" >/dev/null 2>&1; then',
    '        EQX_CLI_ACTION="installed_user"',
    '        if [ -x "$HOME/.equaxis/runtime/node_modules/.bin/equaxis" ]; then',
    '          EQX_CLI_BIN="$HOME/.equaxis/runtime/node_modules/.bin/equaxis"',
    "        fi",
    "      else",
    '        EQX_CLI_ACTION="install_failed"',
    "      fi",
    "    else",
    '      EQX_CLI_ACTION="install_failed"',
    "    fi",
    `  elif [ ${shouldInstallEquaxis} -eq 0 ]; then`,
    '    EQX_CLI_ACTION="probe_only"',
    "  else",
    '    EQX_CLI_ACTION="missing_prereq"',
    "  fi",
    "fi",
    "EQX_CLI_OK=0",
    'EQX_CLI_VER=""',
    'if [ -n "$EQX_CLI_BIN" ]; then',
    '  if [ -x "$EQX_CLI_BIN" ]; then',
    "    EQX_CLI_OK=1",
    '    EQX_CLI_VER=$("$EQX_CLI_BIN" --version 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    '  elif [ -f "$EQX_CLI_BIN" ] && [ "$EQX_NODE_OK" -eq 1 ] && [ -n "$EQX_NODE_BIN" ]; then',
    "    EQX_CLI_OK=1",
    '    EQX_CLI_VER=$("$EQX_NODE_BIN" "$EQX_CLI_BIN" --version 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    "  fi",
    "fi",
    "",
    "# 幂等探测与按需构建 equaxis-native 原生内核",
    'EQX_NATIVE_BIN=""',
    "EQX_NATIVE_PATH_CAND=$(command -v equaxis-native 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'if [ -n "$EQX_NATIVE_PATH_CAND" ] && [ -x "$EQX_NATIVE_PATH_CAND" ]; then',
    '  EQX_NATIVE_BIN="$EQX_NATIVE_PATH_CAND"',
    'elif [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
    'elif [ -n "${HOME:-}" ] && [ -x "$HOME/.equaxis/bin/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$HOME/.equaxis/bin/equaxis-native"',
    "fi",
    'EQX_NATIVE_ACTION="present"',
    'if [ -z "$EQX_NATIVE_BIN" ]; then',
    `  if [ ${shouldInstallNative} -eq 1 ]; then`,
    "    EQX_CARGO_BIN=$(command -v cargo 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '    EQX_NATIVE_MANIFEST="$EQX_DIR_RESOLVED/crates/equaxis-native/Cargo.toml"',
    '    if [ -n "$EQX_CARGO_BIN" ] && [ -f "$EQX_NATIVE_MANIFEST" ]; then',
    '      if "$EQX_CARGO_BIN" build --release --manifest-path "$EQX_NATIVE_MANIFEST" >/dev/null 2>&1; then',
    '        if [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
    '          EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
    '          EQX_NATIVE_ACTION="built_release"',
    "        else",
    '          EQX_NATIVE_ACTION="build_missing_output"',
    "        fi",
    "      else",
    '        EQX_NATIVE_ACTION="build_failed"',
    "      fi",
    "    else",
    '      EQX_NATIVE_ACTION="unavailable_source_or_cargo"',
    "    fi",
    "  else",
    '    EQX_NATIVE_ACTION="probe_only"',
    "  fi",
    "fi",
    "EQX_NATIVE_OK=0",
    'if [ -n "$EQX_NATIVE_BIN" ] && [ -x "$EQX_NATIVE_BIN" ]; then',
    "  EQX_NATIVE_OK=1",
    "fi",
    "",
    "printf '__EQUAXIS_BOOTSTRAP_BEGIN__\\n'",
    "printf 'os=%s\\n' \"$EQX_OS\"",
    "printf 'arch=%s\\n' \"$EQX_ARCH\"",
    "printf 'remote_dir=%s\\n' \"$EQX_DIR_RESOLVED\"",
    "printf 'remote_dir_writable=%s\\n' \"$EQX_DIR_WRITABLE\"",
    "printf 'node_bin=%s\\n' \"$EQX_NODE_BIN\"",
    "printf 'node_version=%s\\n' \"$EQX_NODE_RAW\"",
    "printf 'node_major=%s\\n' \"$EQX_NODE_MAJOR\"",
    "printf 'node_ok=%s\\n' \"$EQX_NODE_OK\"",
    "printf 'npm_bin=%s\\n' \"$EQX_NPM_BIN\"",
    "printf 'equaxis_bin=%s\\n' \"$EQX_CLI_BIN\"",
    "printf 'equaxis_version=%s\\n' \"$EQX_CLI_VER\"",
    "printf 'equaxis_ok=%s\\n' \"$EQX_CLI_OK\"",
    "printf 'equaxis_action=%s\\n' \"$EQX_CLI_ACTION\"",
    "printf 'native_bin=%s\\n' \"$EQX_NATIVE_BIN\"",
    "printf 'native_ok=%s\\n' \"$EQX_NATIVE_OK\"",
    "printf 'native_action=%s\\n' \"$EQX_NATIVE_ACTION\"",
    "printf '__EQUAXIS_BOOTSTRAP_END__\\n'"
  );

  return lines.join("\n");
}

function normalizeRemoteOs(rawOs) {
  const lower = String(rawOs ?? "").trim().toLowerCase();
  if (!lower || lower === "unknown") return "unknown";
  if (lower.includes("linux")) return "linux";
  if (lower.includes("darwin") || lower.includes("macos")) return "darwin";
  if (lower.includes("freebsd")) return "freebsd";
  if (lower.includes("mingw") || lower.includes("msys") || lower.includes("cygwin") || lower.includes("win")) {
    return "win32";
  }
  return lower;
}

function normalizeRemoteArch(rawArch) {
  const lower = String(rawArch ?? "").trim().toLowerCase();
  if (!lower || lower === "unknown") return "unknown";
  if (lower === "x86_64" || lower === "amd64" || lower === "x64") return "x64";
  if (lower === "aarch64" || lower === "arm64") return "arm64";
  if (lower === "armv7l" || lower === "armv7" || lower === "arm") return "arm";
  if (lower === "i386" || lower === "i686" || lower === "x86" || lower === "ia32") return "ia32";
  if (lower === "ppc64le" || lower === "ppc64") return "ppc64";
  return lower;
}

function parseBoolFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

function parseNodeMajor(rawVersion, rawMajor) {
  const fromMajor = Number(String(rawMajor ?? "").trim());
  if (Number.isInteger(fromMajor) && fromMajor > 0) return fromMajor;
  const verMatch = /^v?(\d+)/.exec(String(rawVersion ?? "").trim());
  if (verMatch) {
    const parsed = Number(verMatch[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * 解析远端引导脚本输出，标准化 OS/架构、Node 版本、`equaxis` CLI 与 `equaxis-native` 状态。
 */
export function parseBootstrapProbeOutput(
  stdout,
  { minNodeMajor = DEFAULT_MIN_NODE_MAJOR, equaxisPackage = DEFAULT_EQUAXIS_PACKAGE } = {}
) {
  const text = String(stdout ?? "");
  const trimmed = text.trim();

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const json = JSON.parse(trimmed);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        const rawOs = String(json.rawOs ?? json.os ?? "unknown");
        const rawArch = String(json.rawArch ?? json.arch ?? "unknown");
        const version = String(json.node?.version ?? json.nodeVersion ?? "").trim() || null;
        const major = parseNodeMajor(version, json.node?.major ?? json.nodeMajor);
        const nodeSupported = major !== null ? major >= minNodeMajor : Boolean(json.node?.supported);
        const equaxisAvailable = Boolean(json.equaxis?.available ?? json.equaxisOk);
        const nativeExecutable = Boolean(
          json.equaxisNative?.executable ?? json.equaxisNative?.available ?? json.nativeOk
        );
        const missingRequirements = [];
        if (!nodeSupported) missingRequirements.push(`node>=${minNodeMajor}`);
        if (!equaxisAvailable) missingRequirements.push("equaxis");
        if (!nativeExecutable) missingRequirements.push("equaxis-native");
        return sanitizeSshRedacted({
          parsed: true,
          os: normalizeRemoteOs(rawOs),
          rawOs,
          arch: normalizeRemoteArch(rawArch),
          rawArch,
          remoteDir: typeof json.remoteDir === "string" ? json.remoteDir : null,
          remoteDirWritable: json.remoteDirWritable !== false,
          node: {
            available: Boolean(version || major !== null),
            version,
            major,
            minRequired: minNodeMajor,
            supported: nodeSupported,
            binary: json.node?.binary ?? null
          },
          equaxis: {
            available: equaxisAvailable,
            binary: json.equaxis?.binary ?? null,
            version: json.equaxis?.version ?? null,
            action: json.equaxis?.action ?? (equaxisAvailable ? "present" : "missing"),
            package: equaxisPackage
          },
          equaxisNative: {
            available: nativeExecutable,
            executable: nativeExecutable,
            binary: json.equaxisNative?.binary ?? null,
            action: json.equaxisNative?.action ?? (nativeExecutable ? "present" : "missing")
          },
          missingRequirements,
          ready: missingRequirements.length === 0
        });
      }
    } catch {
      // catch-ok: 非 JSON 响应继续回退到键值标记块解析
    }
  }

  const lines = text.split(/\r?\n/);
  const beginIdx = lines.findIndex((line) => line.trim() === "__EQUAXIS_BOOTSTRAP_BEGIN__");
  const endIdx = lines.findIndex((line, idx) => idx > beginIdx && line.trim() === "__EQUAXIS_BOOTSTRAP_END__");
  const targetLines = beginIdx !== -1 && endIdx !== -1 ? lines.slice(beginIdx + 1, endIdx) : lines;

  const kv = new Map();
  for (const line of targetLines) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (/^[A-Za-z0-9_.-]+$/.test(key)) {
      kv.set(key, val);
    }
  }

  const hasKnownKeys =
    kv.has("os") || kv.has("arch") || kv.has("node_version") || kv.has("node_ok") || kv.has("equaxis_ok");
  const rawOs = kv.get("os") || "unknown";
  const rawArch = kv.get("arch") || "unknown";
  const nodeVersion = kv.get("node_version") || null;
  const nodeMajor = parseNodeMajor(nodeVersion, kv.get("node_major"));
  const nodeBin = kv.get("node_bin") || null;
  const nodeSupported = nodeMajor !== null ? nodeMajor >= minNodeMajor : parseBoolFlag(kv.get("node_ok"));

  const equaxisBin = kv.get("equaxis_bin") || null;
  const equaxisVersion = kv.get("equaxis_version") || null;
  const equaxisAvailable = kv.has("equaxis_ok")
    ? parseBoolFlag(kv.get("equaxis_ok"))
    : Boolean(equaxisBin);
  const equaxisAction = kv.get("equaxis_action") || (equaxisAvailable ? "present" : "missing");

  const nativeBin = kv.get("native_bin") || null;
  const nativeExecutable = kv.has("native_ok")
    ? parseBoolFlag(kv.get("native_ok"))
    : Boolean(nativeBin);
  const nativeAction = kv.get("native_action") || (nativeExecutable ? "present" : "missing");

  const missingRequirements = [];
  if (!nodeSupported) missingRequirements.push(`node>=${minNodeMajor}`);
  if (!equaxisAvailable) missingRequirements.push("equaxis");
  if (!nativeExecutable) missingRequirements.push("equaxis-native");

  return sanitizeSshRedacted({
    parsed: hasKnownKeys,
    os: normalizeRemoteOs(rawOs),
    rawOs,
    arch: normalizeRemoteArch(rawArch),
    rawArch,
    remoteDir: kv.get("remote_dir") || null,
    remoteDirWritable: kv.has("remote_dir_writable") ? parseBoolFlag(kv.get("remote_dir_writable")) : true,
    node: {
      available: Boolean(nodeBin || nodeVersion || nodeMajor !== null),
      version: nodeVersion,
      major: nodeMajor,
      minRequired: minNodeMajor,
      supported: nodeSupported,
      binary: nodeBin
    },
    equaxis: {
      available: equaxisAvailable,
      binary: equaxisBin,
      version: equaxisVersion,
      action: equaxisAction,
      package: equaxisPackage
    },
    equaxisNative: {
      available: nativeExecutable,
      executable: nativeExecutable,
      binary: nativeBin,
      action: nativeAction
    },
    missingRequirements,
    ready: hasKnownKeys && missingRequirements.length === 0
  });
}

async function runExecCommand(execImpl, command, args, options = {}) {
  if (!execImpl) {
    const { stdout = "", stderr = "" } = await execFileAsync(command, args, {
      ...options,
      encoding: "utf8",
      shell: false,
      windowsHide: true
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (err) {
        const wrapped = err instanceof Error ? err : new Error(String(err));
        if (stderr && !wrapped.stderr) wrapped.stderr = String(stderr);
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    };

    try {
      const execOptions = { ...options, encoding: "utf8", shell: false, windowsHide: true };
      const ret = execImpl(command, args, execOptions, finish);
      if (ret && typeof ret.then === "function") {
        ret.then(
          (res) => {
            if (typeof res === "string") finish(null, res, "");
            else finish(null, res?.stdout ?? "", res?.stderr ?? "");
          },
          (err) => finish(err)
        );
      } else if (ret !== undefined && typeof ret === "object" && ("stdout" in ret || "stderr" in ret)) {
        finish(null, ret.stdout ?? "", ret.stderr ?? "");
      } else if (typeof ret === "string") {
        finish(null, ret, "");
      }
    } catch (err) {
      finish(err);
    }
  });
}

function buildBootstrapPlan({ host, remoteDir, installNative, installEquaxis, probeOnly, equaxisPackage, minNodeMajor }) {
  const steps = [
    {
      id: "prepare-workspace",
      description: remoteDir ? `确认或创建远端工作区目录 ${remoteDir}` : "检查当前远端工作目录",
      mutating: Boolean(remoteDir)
    },
    {
      id: "probe-platform",
      description: "探测远端主机操作系统 (uname -s) 与 CPU 架构 (uname -m)",
      mutating: false
    },
    {
      id: "probe-node",
      description: `校验远端 Node.js 运行时版本 (>= v${minNodeMajor})`,
      mutating: false
    },
    {
      id: "bootstrap-equaxis-cli",
      description:
        !probeOnly && installEquaxis
          ? `探测 equaxis CLI；若缺失则幂等安装 ${equaxisPackage}`
          : "仅探测 equaxis CLI 可用性与版本",
      mutating: !probeOnly && installEquaxis
    },
    {
      id: "bootstrap-equaxis-native",
      description:
        !probeOnly && installNative
          ? "探测 equaxis-native 可执行状态；若存在 Cargo 源码且缺失则幂等编译 release 二进制"
          : "仅探测 equaxis-native 二进制可执行状态",
      mutating: !probeOnly && installNative
    }
  ];
  return { host, steps };
}

/**
 * 远程引导并探测远端主机 Equaxis 运行态与 `equaxis-native`。
 */
export async function bootstrapRemoteRuntime({
  host,
  remoteDir,
  user,
  port,
  identityFile,
  sshConfigPath,
  connectTimeoutSec = 15,
  strictHostKeyChecking,
  controlPersistSec = 0,
  installNative = true,
  installEquaxis = true,
  probeOnly = false,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR,
  platform = process.platform,
  sshPath = "ssh",
  controlPathDir,
  timeoutMs = 30_000,
  execImpl,
  dryRun = false
} = {}) {
  const { validatedAlias, sshTarget, sshConfigPath: validatedConfigPath } = validateSshConnectionOptions({
    host,
    user,
    port,
    identityFile,
    sshConfigPath,
    connectTimeoutSec,
    strictHostKeyChecking
  });
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const validatedPkg = validateNpmPackageSpec(equaxisPackage);

  const script = buildRemoteBootstrapScript({
    ...(validatedDir !== null ? { remoteDir: validatedDir } : {}),
    installNative,
    installEquaxis,
    probeOnly,
    equaxisPackage: validatedPkg,
    minNodeMajor
  });

  const invocation = buildSshInvocation(
    {
      ssh: { ...sshTarget, controlPersistSec },
      envPolicy: { scrub: true, allowlist: [], extra: {} }
    },
    script,
    [],
    {
      platform,
      sshPath,
      ...(validatedConfigPath ? { sshConfigPath: validatedConfigPath } : {}),
      controlPathDir,
      rawCommand: true
    }
  );

  const plan = buildBootstrapPlan({
    host: validatedAlias,
    remoteDir: validatedDir,
    installNative: installNative !== false,
    installEquaxis: installEquaxis !== false,
    probeOnly: Boolean(probeOnly),
    equaxisPackage: validatedPkg,
    minNodeMajor
  });
  const commandLine = formatSshCommandLine(invocation.command, invocation.args);

  if (dryRun) {
    return sanitizeSshRedacted({
      ok: true,
      ready: false,
      dryRun: true,
      executed: false,
      host: validatedAlias,
      remoteDir: validatedDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      probe: null
    });
  }

  try {
    const { stdout, stderr } = await runExecCommand(execImpl, invocation.command, invocation.args, {
      env: invocation.env,
      timeout: timeoutMs
    });
    const parsed = parseBootstrapProbeOutput(stdout, {
      minNodeMajor,
      equaxisPackage: validatedPkg
    });
    return sanitizeSshRedacted({
      ok: parsed.parsed,
      ready: parsed.ready,
      dryRun: false,
      executed: true,
      host: validatedAlias,
      remoteDir: validatedDir ?? parsed.remoteDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      os: parsed.os,
      rawOs: parsed.rawOs,
      arch: parsed.arch,
      rawArch: parsed.rawArch,
      remoteDirWritable: parsed.remoteDirWritable,
      node: parsed.node,
      equaxis: parsed.equaxis,
      equaxisNative: parsed.equaxisNative,
      missingRequirements: parsed.missingRequirements,
      probe: parsed,
      stdout,
      stderr,
      ...(!parsed.parsed ? { error: "Unparseable remote bootstrap probe output" } : {})
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errStderr = typeof err?.stderr === "string" ? err.stderr : "";
    return sanitizeSshRedacted({
      ok: false,
      ready: false,
      dryRun: false,
      executed: true,
      host: validatedAlias,
      remoteDir: validatedDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      os: "unknown",
      rawOs: "unknown",
      arch: "unknown",
      rawArch: "unknown",
      node: {
        available: false,
        version: null,
        major: null,
        minRequired: minNodeMajor,
        supported: false,
        binary: null
      },
      equaxis: {
        available: false,
        binary: null,
        version: null,
        action: "error",
        package: validatedPkg
      },
      equaxisNative: {
        available: false,
        executable: false,
        binary: null,
        action: "error"
      },
      missingRequirements: [`node>=${minNodeMajor}`, "equaxis", "equaxis-native"],
      probe: null,
      stdout: "",
      stderr: errStderr,
      error: message
    });
  }
}
