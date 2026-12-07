import {
  DEFAULT_MIN_NODE_MAJOR,
  sanitizeSshRedacted,
  shellQuotePosix,
  validateRemoteWorkspacePath
} from "#protocol/ssh-core";
import type {
  SshWorkspaceBootstrapProbe,
  SshWorkspaceRemoteFileEntry
} from "../shared/protocol.js";

/** 构造安全的 POSIX `/bin/sh` 引导与环境探测脚本，探测 Node、`equaxis` 与 `equaxis-native`。 */
export function buildWorkspaceBootstrapScript(options: {
  remoteDir?: string | null;
  installMissing?: boolean;
} = {}): string {
  const validatedDir = options.remoteDir ? validateRemoteWorkspacePath(options.remoteDir) : null;
  const dirExpr =
    !validatedDir
      ? null
      : validatedDir === "~"
        ? '"${HOME:-$(pwd)}"'
        : validatedDir.startsWith("~/")
          ? `"${"${HOME:-$(pwd)}"}/"${shellQuotePosix(validatedDir.slice(2))}`
          : shellQuotePosix(validatedDir);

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
      'cd "$EQX_TARGET_DIR"'
    );
  }
  lines.push(
    'EQX_DIR_RESOLVED=$(pwd)',
    'EQX_OS=$(uname -s 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    '[ -n "$EQX_OS" ] || EQX_OS="unknown"',
    'EQX_ARCH=$(uname -m 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    '[ -n "$EQX_ARCH" ] || EQX_ARCH="unknown"',
    'EQX_NODE_BIN=$(command -v node 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    'EQX_NODE_VER=""',
    "EQX_NODE_OK=0",
    'if [ -n "$EQX_NODE_BIN" ]; then',
    '  EQX_NODE_VER=$("$EQX_NODE_BIN" -v 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    '  EQX_NODE_CLEAN="${EQX_NODE_VER#v}"',
    '  EQX_NODE_MAJ="${EQX_NODE_CLEAN%%.*}"',
    '  case "$EQX_NODE_MAJ" in ""|*[!0-9]*) ;; *)',
    `    if [ "$EQX_NODE_MAJ" -ge ${DEFAULT_MIN_NODE_MAJOR} ]; then EQX_NODE_OK=1; fi ;;`,
    "  esac",
    "fi",
    'EQX_CLI_BIN=$(command -v equaxis 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    'EQX_CLI_OK=0; EQX_CLI_VER=""',
    'if [ -n "$EQX_CLI_BIN" ] && [ -x "$EQX_CLI_BIN" ]; then',
    '  EQX_CLI_OK=1; EQX_CLI_VER=$("$EQX_CLI_BIN" --version 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    "fi",
    'EQX_NATIVE_BIN=$(command -v equaxis-native 2>/dev/null | head -n 1 | tr -d "\\r\\n" || true)',
    'if [ -z "$EQX_NATIVE_BIN" ] && [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
    'elif [ -z "$EQX_NATIVE_BIN" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.equaxis/bin/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$HOME/.equaxis/bin/equaxis-native"',
    "fi",
    'EQX_NATIVE_OK=0; EQX_NATIVE_ACTION="missing"',
    'if [ -n "$EQX_NATIVE_BIN" ] && [ -x "$EQX_NATIVE_BIN" ]; then',
    '  EQX_NATIVE_OK=1; EQX_NATIVE_ACTION="present"',
    ...(options.installMissing
      ? [
          'elif command -v cargo >/dev/null 2>&1 && [ -f "$EQX_DIR_RESOLVED/crates/equaxis-native/Cargo.toml" ]; then',
          '  if cargo build --release --manifest-path "$EQX_DIR_RESOLVED/crates/equaxis-native/Cargo.toml" >/dev/null 2>&1 && [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
          '    EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
          '    EQX_NATIVE_OK=1; EQX_NATIVE_ACTION="built_release"',
          "  else",
          '    EQX_NATIVE_ACTION="build_failed"',
          "  fi"
        ]
      : []),
    "fi",
    'EQX_SHELL="${SHELL:-/bin/sh}"',
    'printf "__EQUAXIS_WS_BOOTSTRAP_BEGIN__\\n"',
    'printf "os=%s\\narch=%s\\nremote_dir=%s\\n" "$EQX_OS" "$EQX_ARCH" "$EQX_DIR_RESOLVED"',
    'printf "node_version=%s\\nnode_ok=%s\\n" "$EQX_NODE_VER" "$EQX_NODE_OK"',
    'printf "equaxis_ok=%s\\nequaxis_version=%s\\n" "$EQX_CLI_OK" "$EQX_CLI_VER"',
    'printf "native_ok=%s\\nnative_bin=%s\\nnative_action=%s\\n" "$EQX_NATIVE_OK" "$EQX_NATIVE_BIN" "$EQX_NATIVE_ACTION"',
    'printf "remote_shell=%s\\n__EQUAXIS_WS_BOOTSTRAP_END__\\n" "$EQX_SHELL"'
  );
  return lines.join("\n");
}

function buildMissingNativeHint(os: string, arch: string, nativeAction: string): string {
  return [
    `Remote node (${os}/${arch}) is missing executable "equaxis-native" (action=${nativeAction}).`,
    "Degraded cleanly to SSH fallback: file browsing uses ssh-ls and PTY uses ssh-exec.",
    'To restore full native acceleration, run "cargo build --release --manifest-path crates/equaxis-native/Cargo.toml" or install equaxis-native into PATH on the remote host.'
  ].join(" ");
}

/** 解析远端引导输出（兼容 JSON 与键值标记块）。 */
export function parseWorkspaceBootstrapOutput(stdout: string): {
  parsed: boolean;
  remoteDir: string | null;
  remoteShell: string | null;
  probe: SshWorkspaceBootstrapProbe;
} {
  const text = String(stdout ?? "").trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const osName = String(json.os ?? "unknown").toLowerCase();
      const archName = String(json.arch ?? "unknown").toLowerCase();
      const nodeVersion = typeof json.nodeVersion === "string" ? json.nodeVersion : null;
      const nodeOk = Boolean(json.nodeOk ?? true);
      const equaxisOk = Boolean(json.equaxisOk ?? false);
      const equaxisVersion = typeof json.equaxisVersion === "string" ? json.equaxisVersion : null;
      const nativeOk = Boolean(json.nativeOk ?? false);
      const nativeAction = String(json.nativeAction ?? (nativeOk ? "present" : "missing"));
      const nativeBinary = typeof json.nativeBinary === "string" ? json.nativeBinary : null;
      const missingRequirements: string[] = [];
      if (!nodeOk) missingRequirements.push(`node>=${DEFAULT_MIN_NODE_MAJOR}`);
      if (!equaxisOk) missingRequirements.push("equaxis");
      if (!nativeOk) missingRequirements.push("equaxis-native");
      const diagnosticHint = !nativeOk
        ? buildMissingNativeHint(osName, archName, nativeAction)
        : null;
      return sanitizeSshRedacted({
        parsed: true,
        remoteDir: typeof json.remoteDir === "string" ? json.remoteDir : null,
        remoteShell: typeof json.remoteShell === "string" ? json.remoteShell : "/bin/sh",
        probe: {
          os: osName,
          arch: archName,
          nodeVersion,
          nodeOk,
          equaxisOk,
          equaxisVersion,
          nativeOk,
          nativeAction,
          nativeBinary,
          missingRequirements,
          diagnosticHint
        }
      });
    } catch {
      // catch-ok: JSON 解析失败时继续回落键值标记块解析
    }
  }

  const kv = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    kv.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const parsed =
    kv.has("os") || kv.has("native_ok") || kv.has("node_ok") || kv.has("equaxis_ok");
  const osName = (kv.get("os") || "unknown").toLowerCase();
  const archName = (kv.get("arch") || "unknown").toLowerCase();
  const nodeVersion = kv.get("node_version") || null;
  const nodeOk = kv.get("node_ok") === "1" || kv.get("node_ok") === "true";
  const equaxisOk = kv.get("equaxis_ok") === "1" || kv.get("equaxis_ok") === "true";
  const equaxisVersion = kv.get("equaxis_version") || null;
  const nativeBinary = kv.get("native_bin") || null;
  const nativeOk = kv.get("native_ok") === "1" || kv.get("native_ok") === "true";
  const nativeAction = kv.get("native_action") || (nativeOk ? "present" : "missing");
  const missingRequirements: string[] = [];
  if (!nodeOk) missingRequirements.push(`node>=${DEFAULT_MIN_NODE_MAJOR}`);
  if (!equaxisOk) missingRequirements.push("equaxis");
  if (!nativeOk) missingRequirements.push("equaxis-native");

  return sanitizeSshRedacted({
    parsed,
    remoteDir: kv.get("remote_dir") || null,
    remoteShell: kv.get("remote_shell") || "/bin/sh",
    probe: {
      os: osName,
      arch: archName,
      nodeVersion,
      nodeOk,
      equaxisOk,
      equaxisVersion,
      nativeOk,
      nativeAction,
      nativeBinary,
      missingRequirements,
      diagnosticHint: !nativeOk ? buildMissingNativeHint(osName, archName, nativeAction) : null
    }
  });
}

/** 构造安全 POSIX 远端目录列举脚本。 */
export function buildRemoteLsScript(targetPath: string, limit = 200): string {
  const validated = validateRemoteWorkspacePath(targetPath);
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const pathExpr =
    validated === "~"
      ? '"${HOME:-$(pwd)}"'
      : validated.startsWith("~/")
        ? `"${"${HOME:-$(pwd)}"}/"${shellQuotePosix(validated.slice(2))}`
        : shellQuotePosix(validated);

  return [
    "#!/bin/sh",
    "set -eu",
    `TARGET=${pathExpr}`,
    'if [ ! -d "$TARGET" ]; then printf "__EQX_LS_ERR__:not_a_directory\\n"; exit 1; fi',
    'RESOLVED=$(cd "$TARGET" && pwd)',
    'printf "__EQX_LS_PATH__:%s\\n" "$RESOLVED"',
    `COUNT=0; MAX=${safeLimit}`,
    'for item in "$RESOLVED"/* "$RESOLVED"/.[!.]* "$RESOLVED"/..?*; do',
    '  [ -e "$item" ] || [ -L "$item" ] || continue',
    '  name=${item##*/}',
    '  if [ -L "$item" ]; then kind="symlink"; elif [ -d "$item" ]; then kind="directory"; elif [ -f "$item" ]; then kind="file"; else kind="other"; fi',
    '  printf "__EQX_LS_ENTRY__\\t%s\\t0\\t%s\\n" "$kind" "$name"',
    '  COUNT=$((COUNT + 1)); if [ "$COUNT" -ge "$MAX" ]; then printf "__EQX_LS_TRUNCATED__:1\\n"; break; fi',
    "done"
  ].join("\n");
}

function sortAndSliceEntries(
  entries: SshWorkspaceRemoteFileEntry[],
  resolvedPath: string,
  limit: number
): { resolvedPath: string; entries: SshWorkspaceRemoteFileEntry[]; truncated: boolean } {
  const sorted = [...entries].sort((a, b) => {
    const aDir = a.type === "directory" ? 0 : 1;
    const bDir = b.type === "directory" ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name);
  });
  return {
    resolvedPath,
    entries: sorted.slice(0, limit),
    truncated: sorted.length > limit
  };
}

/** 解析远端目录列举结果（支持 JSON 与 `__EQX_LS_ENTRY__` 标记行）。 */
export function parseRemoteFileListing(
  stdout: string,
  fallbackPath: string,
  limit = 200
): { resolvedPath: string; entries: SshWorkspaceRemoteFileEntry[]; truncated: boolean } {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const text = String(stdout ?? "").trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const rawEntries = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>)?.entries)
          ? ((parsed as Record<string, unknown>).entries as unknown[])
          : null;
      if (rawEntries) {
        const basePath =
          !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>)?.path === "string"
            ? String((parsed as Record<string, unknown>).path)
            : fallbackPath;
        const normalized = rawEntries
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const name = String(item.name ?? "").trim();
            const typeRaw = String(item.type ?? "file");
            const type: SshWorkspaceRemoteFileEntry["type"] =
              typeRaw === "directory" || typeRaw === "symlink" || typeRaw === "other"
                ? typeRaw
                : "file";
            const entryPath =
              typeof item.path === "string" && item.path
                ? item.path
                : `${basePath.replace(/\/+$/, "")}/${name}`;
            return {
              name,
              path: entryPath,
              relPath: typeof item.relPath === "string" ? item.relPath : name,
              type,
              ...(typeof item.size === "number" ? { size: item.size } : {}),
              ...(typeof item.mtimeMs === "number" ? { mtimeMs: item.mtimeMs } : {})
            };
          })
          .filter((e) => e.name.length > 0);
        return sortAndSliceEntries(normalized, basePath, safeLimit);
      }
    } catch {
      // catch-ok: JSON 解析失败时回退至文本行解析
    }
  }

  let resolvedPath = fallbackPath;
  let truncated = false;
  const entries: SshWorkspaceRemoteFileEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("__EQX_LS_PATH__:")) {
      resolvedPath = line.slice("__EQX_LS_PATH__:".length).trim() || resolvedPath;
      continue;
    }
    if (line === "__EQX_LS_TRUNCATED__:1") {
      truncated = true;
      continue;
    }
    if (line.startsWith("__EQX_LS_ENTRY__\t")) {
      const parts = line.split("\t");
      const typeRaw = parts[1] ?? "file";
      const sizeNum = Number(parts[2] ?? 0);
      const name = parts.slice(3).join("\t").trim();
      if (!name || name === "." || name === "..") continue;
      const type: SshWorkspaceRemoteFileEntry["type"] =
        typeRaw === "directory" || typeRaw === "symlink" || typeRaw === "other" ? typeRaw : "file";
      entries.push({
        name,
        path: `${resolvedPath.replace(/\/+$/, "")}/${name}`,
        relPath: name,
        type,
        ...(Number.isFinite(sizeNum) && sizeNum > 0 ? { size: sizeNum } : {})
      });
    }
  }
  const sorted = sortAndSliceEntries(entries, resolvedPath, safeLimit);
  return { ...sorted, truncated: truncated || sorted.truncated };
}
