import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBrandedWindowsDevElectron } from "./windows-dev-brand.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDesktopRoot = path.resolve(__dirname, "..");

/**
 * 解析 `desktop` `start` 入口的最终启动命令与参数：
 * 优先直接拉起已注入品牌图标与 PE 元数据的独立开发副本（如 `equaxis-desktop.exe`），
 * 非 Windows 或构建失败时安全回退至 `node node_modules/electron/cli.js`。
 * @param {{
 *   desktopRoot: string;
 *   brandedWinExe?: string | null;
 *   nodeExecPath?: string;
 *   extraArgs?: string[];
 *   platform?: NodeJS.Platform;
 * }} params
 */
export function resolveDesktopStartLaunchSpec({
  desktopRoot,
  brandedWinExe = null,
  nodeExecPath = process.execPath,
  extraArgs = [],
  platform = process.platform
}) {
  const mainEntry = path.join(desktopRoot, "dist", "main", "index.mjs");
  const normalizedBranded = typeof brandedWinExe === "string" ? brandedWinExe.trim() : "";
  if (normalizedBranded) {
    return {
      command: normalizedBranded,
      args: [mainEntry, ...extraArgs],
      options: {
        cwd: desktopRoot,
        windowsHide: false,
        stdio: "inherit"
      }
    };
  }

  const electronCli = path.join(desktopRoot, "node_modules", "electron", "cli.js");
  return {
    command: nodeExecPath,
    args: [electronCli, mainEntry, ...extraArgs],
    options: {
      cwd: desktopRoot,
      ...(platform === "win32" ? { windowsHide: false } : {}),
      stdio: "inherit"
    }
  };
}

/**
 * 启动本地编译产物桌面端，清除 `ELECTRON_RUN_AS_NODE` 并透传子进程退出状态与中断信号。
 */
export async function runDesktopStart(argv = process.argv.slice(2)) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const brandedWinExe = await ensureBrandedWindowsDevElectron({
    desktopRoot: defaultDesktopRoot,
    refreshShellCache: true
  });
  const spec = resolveDesktopStartLaunchSpec({
    desktopRoot: defaultDesktopRoot,
    brandedWinExe,
    nodeExecPath: process.execPath,
    extraArgs: argv,
    platform: process.platform
  });

  const child = spawn(spec.command, spec.args, {
    ...spec.options,
    env
  });

  const forwardSignal = (signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill(signal);
    } catch {
      // catch-ok: ignore signal forwarding failure when child already exited
    }
  };

  const onSigint = () => forwardSignal("SIGINT");
  const onSigterm = () => forwardSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  child.once("error", (err) => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    console.error(`[start] 启动 Equaxis Desktop 失败: ${err?.message || err}`);
    process.exit(1);
  });

  child.once("exit", (code, signal) => {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.exit(code ?? (signal ? 1 : 0));
  });
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runDesktopStart().catch((err) => {
    console.error(`[start] 桌面端启动器异常退出: ${err?.message || err}`);
    process.exit(1);
  });
}
