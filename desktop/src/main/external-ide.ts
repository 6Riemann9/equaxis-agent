/**
 * 外部 IDE 跨平台探测与精准行号跳转启动器。
 * 统一通过 `#sandbox/spawn-managed` 启动受控分离进程，避免 Windows Node 24 `.cmd` EINVAL 与控制台闪屏。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { spawnManaged } from "#sandbox/spawn-managed";
import type {
  DetectedExternalIde,
  ExternalIdeId,
  ExternalIdePreference,
  SystemOpenInIdeResult
} from "../shared/protocol.js";

interface ExternalIdeSpec {
  id: Exclude<ExternalIdeId, "custom">;
  label: string;
  cliNames: readonly string[];
  winPaths: (env: NodeJS.ProcessEnv, homeDir: string) => string[];
  darwinPaths: (homeDir: string) => string[];
  linuxPaths: (homeDir: string) => string[];
}

const IDE_SPECS: readonly ExternalIdeSpec[] = [
  {
    id: "cursor",
    label: "Cursor",
    cliNames: ["cursor"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
        path.win32.join(localAppData, "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd"),
        path.win32.join(localAppData, "Programs", "cursor", "Cursor.exe"),
        path.win32.join(localAppData, "Programs", "Cursor", "Cursor.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
      "/usr/local/bin/cursor"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/cursor",
      "/usr/local/bin/cursor",
      path.posix.join(homeDir, ".local", "bin", "cursor")
    ]
  },
  {
    id: "vscode",
    label: "VS Code",
    cliNames: ["code"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      const programFiles = env.ProgramFiles || "C:\\Program Files";
      return [
        path.win32.join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
        path.win32.join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
        path.win32.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"),
        path.win32.join(programFiles, "Microsoft VS Code", "Code.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/usr/local/bin/code"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/code",
      "/usr/local/bin/code",
      "/snap/bin/code",
      path.posix.join(homeDir, ".local", "bin", "code")
    ]
  },
  {
    id: "antigravity",
    label: "Antigravity",
    cliNames: ["antigravity", "agy"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "Programs", "Antigravity", "bin", "antigravity.cmd"),
        path.win32.join(localAppData, "Programs", "Antigravity", "Antigravity.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity",
      "/usr/local/bin/antigravity"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/antigravity",
      "/usr/local/bin/antigravity",
      path.posix.join(homeDir, ".local", "bin", "antigravity")
    ]
  },
  {
    id: "windsurf",
    label: "Windsurf",
    cliNames: ["windsurf"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "Programs", "Windsurf", "bin", "windsurf.cmd"),
        path.win32.join(localAppData, "Programs", "Windsurf", "Windsurf.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
      "/usr/local/bin/windsurf"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/windsurf",
      "/usr/local/bin/windsurf",
      path.posix.join(homeDir, ".local", "bin", "windsurf")
    ]
  },
  {
    id: "trae",
    label: "Trae",
    cliNames: ["trae"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "Programs", "Trae", "bin", "trae.cmd"),
        path.win32.join(localAppData, "Programs", "Trae", "Trae.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Trae.app/Contents/Resources/app/bin/trae",
      "/usr/local/bin/trae"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/trae",
      "/usr/local/bin/trae",
      path.posix.join(homeDir, ".local", "bin", "trae")
    ]
  },
  {
    id: "zed",
    label: "Zed",
    cliNames: ["zed"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "Programs", "Zed", "Zed.exe"),
        path.win32.join(localAppData, "Zed", "Zed.exe")
      ];
    },
    darwinPaths: () => [
      "/Applications/Zed.app/Contents/MacOS/cli",
      "/usr/local/bin/zed"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/zed",
      "/usr/local/bin/zed",
      path.posix.join(homeDir, ".local", "bin", "zed")
    ]
  },
  {
    id: "vscode-insiders",
    label: "VS Code Insiders",
    cliNames: ["code-insiders"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      const programFiles = env.ProgramFiles || "C:\\Program Files";
      return [
        path.win32.join(localAppData, "Programs", "Microsoft VS Code Insiders", "bin", "code-insiders.cmd"),
        path.win32.join(programFiles, "Microsoft VS Code Insiders", "bin", "code-insiders.cmd")
      ];
    },
    darwinPaths: () => [
      "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code"
    ],
    linuxPaths: (homeDir) => [
      "/usr/bin/code-insiders",
      "/usr/local/bin/code-insiders",
      path.posix.join(homeDir, ".local", "bin", "code-insiders")
    ]
  },
  {
    id: "webstorm",
    label: "WebStorm",
    cliNames: ["webstorm", "webstorm64"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(localAppData, "JetBrains", "Toolbox", "scripts", "webstorm.cmd"),
        path.win32.join(localAppData, "Programs", "WebStorm", "bin", "webstorm64.exe")
      ];
    },
    darwinPaths: (homeDir) => [
      "/Applications/WebStorm.app/Contents/MacOS/webstorm",
      path.posix.join(homeDir, "Applications", "WebStorm.app", "Contents", "MacOS", "webstorm"),
      "/usr/local/bin/webstorm"
    ],
    linuxPaths: (homeDir) => [
      "/usr/local/bin/webstorm",
      "/snap/bin/webstorm",
      path.posix.join(homeDir, ".local", "share", "JetBrains", "Toolbox", "scripts", "webstorm")
    ]
  },
  {
    id: "terminal",
    label: "Terminal",
    cliNames: ["wt", "x-terminal-emulator", "gnome-terminal", "konsole"],
    winPaths: (env, homeDir) => {
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      const systemRoot = env.SystemRoot || "C:\\Windows";
      return [
        path.win32.join(localAppData, "Microsoft", "WindowsApps", "wt.exe"),
        path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      ];
    },
    darwinPaths: () => ["/usr/bin/open"],
    linuxPaths: () => ["/usr/bin/x-terminal-emulator", "/usr/bin/gnome-terminal", "/usr/bin/konsole"]
  },
  {
    id: "git-bash",
    label: "Git Bash",
    cliNames: ["git-bash"],
    winPaths: (env, homeDir) => {
      const programFiles = env.ProgramFiles || "C:\\Program Files";
      const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      return [
        path.win32.join(programFiles, "Git", "git-bash.exe"),
        path.win32.join(programFilesX86, "Git", "git-bash.exe"),
        path.win32.join(localAppData, "Programs", "Git", "git-bash.exe")
      ];
    },
    darwinPaths: () => [],
    linuxPaths: () => []
  },
  {
    id: "wsl",
    label: "WSL",
    cliNames: ["wsl"],
    winPaths: (env) => {
      const systemRoot = env.SystemRoot || "C:\\Windows";
      return [path.win32.join(systemRoot, "System32", "wsl.exe")];
    },
    darwinPaths: () => [],
    linuxPaths: () => []
  }
];

export interface DetectExternalIdesOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  customCommand?: string;
  forceRefresh?: boolean;
  existsSyncImpl?: (p: string) => boolean;
  statSyncImpl?: (p: string) => { isFile(): boolean };
}

interface DetectionCacheEntry {
  key: string;
  at: number;
  ides: DetectedExternalIde[];
}

const DETECTION_CACHE_TTL_MS = 8_000;
let detectionCache: DetectionCacheEntry | null = null;

function isExistingFile(
  candidate: string,
  existsSyncImpl: (p: string) => boolean,
  statSyncImpl?: (p: string) => { isFile(): boolean }
): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (!existsSyncImpl(candidate)) return false;
  if (!statSyncImpl) return true;
  try {
    return statSyncImpl(candidate).isFile();
  } catch {
    // catch-ok: 探测 IDE 可执行文件 stat 失败时视为不可用并跳过
    return false;
  }
}

function resolveCommandOnPath(
  cmdName: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSyncImpl: (p: string) => boolean,
  statSyncImpl?: (p: string) => { isFile(): boolean }
): string | null {
  const pathRaw = env.PATH ?? env.Path ?? "";
  if (!pathRaw.trim()) return null;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = pathRaw.split(delimiter).map((d) => d.trim().replace(/^"+|"+$/g, "")).filter(Boolean);
  const exts =
    platform === "win32"
      ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      : [""];

  const hasExt = platform === "win32" && /\.[a-z0-9]+$/i.test(cmdName);
  const suffixList = platform === "win32" ? (hasExt ? [""] : [".cmd", ".exe", ...exts]) : [""];
  const uniqueSuffixes = [...new Set(suffixList)];

  for (const dir of dirs) {
    for (const suffix of uniqueSuffixes) {
      const full = pathMod.join(dir, `${cmdName}${suffix}`);
      if (isExistingFile(full, existsSyncImpl, statSyncImpl)) {
        return full;
      }
    }
  }
  return null;
}

function resolveCustomCommand(
  rawCustomCommand: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSyncImpl: (p: string) => boolean,
  statSyncImpl?: (p: string) => { isFile(): boolean }
): string | null {
  const trimmed = rawCustomCommand.trim();
  if (!trimmed || trimmed.includes("\0") || /[;&|<>`$\r\n]/.test(trimmed)) return null;
  // 若包含路径分隔符则按明确可执行文件路径检查（允许 Windows Program Files 空格），否则仅允许裸命令名查 PATH
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    if (/["']/.test(trimmed)) return null;
    return isExistingFile(trimmed, existsSyncImpl, statSyncImpl) ? trimmed : null;
  }
  if (/[\s"'^()]/.test(trimmed)) return null;
  return resolveCommandOnPath(trimmed, platform, env, existsSyncImpl, statSyncImpl);
}

/** 探测当前系统已安装的外部 IDE 列表（含可选自定义命令）。 */
export function detectExternalIdes(options: DetectExternalIdesOptions = {}): DetectedExternalIde[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const customCommand = typeof options.customCommand === "string" ? options.customCommand.trim() : "";
  const useCustomFs = Boolean(options.existsSyncImpl || options.statSyncImpl);
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;
  const statSyncImpl = options.statSyncImpl ?? (options.existsSyncImpl ? undefined : fs.statSync);

  const cacheKey = `${platform}|${customCommand}`;
  if (
    !useCustomFs &&
    !options.forceRefresh &&
    detectionCache &&
    detectionCache.key === cacheKey &&
    Date.now() - detectionCache.at < DETECTION_CACHE_TTL_MS
  ) {
    return detectionCache.ides;
  }

  const results: DetectedExternalIde[] = [];

  for (const spec of IDE_SPECS) {
    let resolved: string | null = null;
    for (const cliName of spec.cliNames) {
      resolved = resolveCommandOnPath(cliName, platform, env, existsSyncImpl, statSyncImpl);
      if (resolved) break;
    }
    if (!resolved) {
      const candidates =
        platform === "win32"
          ? spec.winPaths(env, homeDir)
          : platform === "darwin"
            ? spec.darwinPaths(homeDir)
            : spec.linuxPaths(homeDir);
      for (const candidate of candidates) {
        if (isExistingFile(candidate, existsSyncImpl, statSyncImpl)) {
          resolved = candidate;
          break;
        }
      }
    }
    results.push({
      id: spec.id,
      label: spec.label,
      command: resolved ?? spec.cliNames[0],
      available: Boolean(resolved),
      supportsLineJump: spec.id !== "terminal" && spec.id !== "git-bash" && spec.id !== "wsl"
    });
  }

  if (customCommand) {
    const resolvedCustom = resolveCustomCommand(
      customCommand,
      platform,
      env,
      existsSyncImpl,
      statSyncImpl
    );
    results.push({
      id: "custom",
      label: "Custom IDE",
      command: resolvedCustom ?? customCommand,
      available: Boolean(resolvedCustom),
      supportsLineJump: true
    });
  }

  if (!useCustomFs) {
    detectionCache = { key: cacheKey, at: Date.now(), ides: results };
  }
  return results;
}

/** 规范化行号或列号：仅接受 >= 1 的有限正整数。 */
export function normalizePositivePosition(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const n = Math.floor(raw);
  return n >= 1 ? n : undefined;
}

/** 根据目标 IDE / 外部终端构造精准打开参数（支持文件行/列跳转与目录打开）。 */
export function buildExternalIdeArgs(
  ideId: ExternalIdeId,
  targetPath: string,
  opts: { isDirectory: boolean; line?: number; column?: number; command?: string }
): string[] {
  const targetDir = opts.isDirectory ? targetPath : path.dirname(targetPath);

  if (ideId === "terminal") {
    // 使用 path.win32.basename 同时兼容 "/" 与 "\" 分隔符，避免 POSIX 下解析 Windows 路径失败
    const cmdBase = path.win32.basename(opts.command || "").toLowerCase();
    if (cmdBase === "wt.exe" || cmdBase === "wt") {
      return ["-d", targetDir];
    }
    if (cmdBase === "open") {
      return ["-a", "Terminal", targetDir];
    }
    if (cmdBase === "powershell.exe" || cmdBase === "pwsh.exe") {
      return ["-NoExit", "-Command", `Set-Location -LiteralPath '${targetDir.replace(/'/g, "''")}'`];
    }
    if (cmdBase === "gnome-terminal" || cmdBase === "konsole") {
      return ["--working-directory", targetDir];
    }
    return [targetDir];
  }
  if (ideId === "git-bash") {
    return [`--cd=${targetDir}`];
  }
  if (ideId === "wsl") {
    return ["--cd", targetDir];
  }

  const line = opts.isDirectory ? undefined : normalizePositivePosition(opts.line);
  const column = line ? normalizePositivePosition(opts.column) : undefined;

  if (!line) {
    return [targetPath];
  }
  if (ideId === "zed") {
    return [column ? `${targetPath}:${line}:${column}` : `${targetPath}:${line}`];
  }
  if (ideId === "webstorm") {
    return column
      ? ["--line", String(line), "--column", String(column), targetPath]
      : ["--line", String(line), targetPath];
  }
  // VS Code / Cursor / Windsurf / Antigravity / Trae / Custom 统一支持 --goto file:line[:col]
  return ["--goto", column ? `${targetPath}:${line}:${column}` : `${targetPath}:${line}`];
}

/** 校验目标路径是否位于任意已授权根目录内（兼容 Windows 大小写不敏感与根目录边界）。 */
export function isPathWithinAnyRoot(roots: readonly string[], targetPath: string): boolean {
  const isWin = process.platform === "win32";
  const normTarget = isWin ? targetPath.toLowerCase() : targetPath;
  for (const root of roots) {
    if (!root) continue;
    const normRoot = isWin ? root.toLowerCase() : root;
    const rel = path.relative(normRoot, normTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export interface LaunchExternalIdeParams {
  targetPath: string;
  isDirectory: boolean;
  line?: number;
  column?: number;
  ideId?: ExternalIdeId;
  preferredIde?: ExternalIdePreference;
  customCommand?: string;
  detectedIdes?: DetectedExternalIde[];
  spawnManagedImpl?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;
}

/** 选择可用外部 IDE 并通过受控分离进程启动，等待立即级错误握手后放行。 */
export async function launchExternalIde(
  params: LaunchExternalIdeParams
): Promise<SystemOpenInIdeResult> {
  const ides =
    params.detectedIdes ??
    detectExternalIdes({
      customCommand: params.customCommand
    });

  const pickById = (id: ExternalIdeId | undefined): DetectedExternalIde | undefined =>
    id ? ides.find((item) => item.id === id && item.available) : undefined;

  let selected: DetectedExternalIde | undefined;
  if (params.ideId) {
    selected = pickById(params.ideId);
    if (!selected) {
      throw new Error(`Requested external IDE is not installed or unavailable: ${params.ideId}`);
    }
  } else {
    const pref = params.preferredIde ?? "auto";
    if (pref !== "auto") {
      selected = pickById(pref);
    }
    if (!selected) {
      // auto 回退优先选取真实图形 IDE，不把始终可用的系统终端（如 PowerShell）当作默认编辑器
      const isTerminalId = (id: ExternalIdeId) =>
        id === "terminal" || id === "git-bash" || id === "wsl";
      selected = ides.find((item) => item.available && !isTerminalId(item.id));
    }
    if (!selected) {
      throw new Error(
        "No supported external IDE found (Cursor, VS Code, Antigravity, Windsurf, Trae, Zed, WebStorm)."
      );
    }
  }

  const isTerminalTarget =
    selected.id === "terminal" || selected.id === "git-bash" || selected.id === "wsl";
  const line = params.isDirectory || isTerminalTarget ? undefined : normalizePositivePosition(params.line);
  const column = line ? normalizePositivePosition(params.column) : undefined;
  const args = buildExternalIdeArgs(selected.id, params.targetPath, {
    isDirectory: params.isDirectory,
    line,
    column,
    command: selected.command
  });
  const launchCwd = params.isDirectory ? params.targetPath : path.dirname(params.targetPath);
  const spawnFn = params.spawnManagedImpl ?? (spawnManaged as unknown as LaunchExternalIdeParams["spawnManagedImpl"])!;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    let child: ChildProcess;
    try {
      child = spawnFn(selected.command, args, {
        cwd: launchCwd,
        detached: true,
        stdio: "ignore",
        windowsHide: !isTerminalTarget
      });
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.unref?.();
      } catch {
        // catch-ok: 分离进程 unref 异常不影响已成功拉起的外部 IDE
      }
      finish();
    }, 120);

    child.once("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
    child.once("spawn", () => {
      try {
        child.unref?.();
      } catch {
        // catch-ok: 分离进程 unref 异常不影响已成功拉起的外部 IDE
      }
      finish();
    });
  });

  return {
    ok: true,
    ideId: selected.id,
    ideLabel: selected.label,
    command: selected.command,
    targetPath: params.targetPath,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {})
  };
}
