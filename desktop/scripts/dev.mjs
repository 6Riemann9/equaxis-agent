import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktopMain, watchDesktopMain } from "./build.mjs";
import { ensureBrandedWindowsDevElectron } from "./windows-dev-brand.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const port = Number(process.env.EQUAXIS_DESKTOP_PORT || 30142);
const viteUrl = "http://127.0.0.1:5173";
const DEV_SUPERVISOR_RESTART_EXIT_CODE = 75;
const webOnly = process.argv.includes("--web");
const noWatch = process.argv.includes("--no-watch");

let bridgeProc = null;
let electronProc = null;
let viteProc = null;
let watcher = null;
let shuttingDown = false;
let restartingMain = false;
let restartQueued = false;

function killChildTree(child) {
  if (!child?.pid || child.exitCode !== null) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () =>
        resolve()
      );
    });
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore already-exited child process
    }
  }
  return Promise.resolve();
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const activeWatcher = watcher;
  watcher = null;
  const procs = [electronProc, bridgeProc, viteProc];
  electronProc = null;
  bridgeProc = null;
  viteProc = null;
  await Promise.allSettled([
    activeWatcher ? activeWatcher.dispose() : Promise.resolve(),
    ...procs.map((child) => killChildTree(child))
  ]);
  process.exit(code);
}

async function waitForHttp(url, timeoutMs = 30_000, shouldAbort = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldAbort()) {
      throw new Error(`Aborted waiting for ${url}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startRuntimeProcs({ isInitialLaunch = false } = {}) {
  if (shuttingDown) return;

  const bridge = spawn(
    process.execPath,
    [path.join(desktopRoot, "dist", "main", "bridge-server.mjs"), "--port", String(port)],
    {
      cwd: desktopRoot,
      env: {
        ...process.env,
        EQUAXIS_ALLOW_DEV_ORIGIN: "1",
        ...(webOnly ? {} : { EQUAXIS_DISABLE_PA_AUTOSTART: "1" })
      },
      stdio: "inherit",
      windowsHide: true,
      detached: process.platform !== "win32"
    }
  );
  bridgeProc = bridge;
  bridge.once("exit", (code) => {
    if (bridgeProc === bridge) bridgeProc = null;
    if (!shuttingDown && !restartingMain) {
      console.error(`Bridge server exited unexpectedly (${code ?? "null"})`);
      void shutdown(code ?? 1);
    }
  });

  await waitForHttp(
    `http://127.0.0.1:${port}/api/health`,
    30_000,
    () => shuttingDown || bridge.exitCode !== null
  );
  if (shuttingDown) return;

  if (webOnly) {
    console.log(`Equaxis Desktop Web dev ready at ${viteUrl} (bridge port ${port})`);
    return;
  }

  const brandedWinExe = await ensureBrandedWindowsDevElectron({
    desktopRoot,
    refreshShellCache: isInitialLaunch
  });
  const electronCli = path.join(desktopRoot, "node_modules", "electron", "cli.js");
  const mainEntry = path.join(desktopRoot, "dist", "main", "index.mjs");
  const electronChild = brandedWinExe
    ? spawn(brandedWinExe, [mainEntry], {
        cwd: desktopRoot,
        env: { ...process.env, EQUAXIS_DEV_URL: viteUrl, EQUAXIS_DEV_SUPERVISOR: "1" },
        stdio: "inherit",
        windowsHide: false,
        detached: process.platform !== "win32"
      })
    : spawn(process.execPath, [electronCli, mainEntry], {
        cwd: desktopRoot,
        env: { ...process.env, EQUAXIS_DEV_URL: viteUrl, EQUAXIS_DEV_SUPERVISOR: "1" },
        stdio: "inherit",
        detached: process.platform !== "win32"
      });
  electronProc = electronChild;
  electronChild.once("exit", (code) => {
    if (electronProc === electronChild) electronProc = null;
    if (!shuttingDown && !restartingMain) {
      if (code === DEV_SUPERVISOR_RESTART_EXIT_CODE) {
        console.log("[dev] 收到桌面端主动重启请求，保留 Vite 并重启主进程...");
        void restartRuntimeProcs();
        return;
      }
      void shutdown(code ?? 0);
    }
  });
}

async function restartRuntimeProcs() {
  if (shuttingDown) return;
  if (restartingMain) {
    restartQueued = true;
    return;
  }
  restartingMain = true;
  try {
    console.log("[dev] 检测到主进程/Preload 源码变更，正在自动热重启...");
    const prevElectron = electronProc;
    const prevBridge = bridgeProc;
    electronProc = null;
    bridgeProc = null;
    await Promise.allSettled([killChildTree(prevElectron), killChildTree(prevBridge)]);
    await new Promise((r) => setTimeout(r, 200));
    if (!shuttingDown) {
      await startRuntimeProcs({ isInitialLaunch: false });
    }
  } catch (err) {
    console.error("[dev] 热重启失败，保留监听等待下次修改：", err);
  } finally {
    restartingMain = false;
    if (restartQueued && !shuttingDown) {
      restartQueued = false;
      void restartRuntimeProcs();
    }
  }
}

async function main() {
  if (noWatch) {
    await buildDesktopMain();
  } else {
    watcher = await watchDesktopMain(() => restartRuntimeProcs());
  }

  const viteBin = path.join(desktopRoot, "node_modules", "vite", "bin", "vite.js");
  viteProc = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", "5173"], {
    cwd: desktopRoot,
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
    detached: process.platform !== "win32"
  });
  viteProc.once("exit", (code) => {
    viteProc = null;
    if (!shuttingDown) {
      console.error(`Vite dev server exited unexpectedly (${code ?? "null"})`);
      void shutdown(code ?? 1);
    }
  });

  await waitForHttp(viteUrl, 30_000, () => shuttingDown || !viteProc);
  await startRuntimeProcs({ isInitialLaunch: true });
  if (!noWatch) {
    console.log("[dev] 热更新已就绪：渲染层修改即时 HMR，主进程/Preload 修改自动重启。");
  }
}

process.once("SIGINT", () => void shutdown(0));
process.once("SIGTERM", () => void shutdown(0));

main().catch((err) => {
  console.error("Desktop dev failed:", err);
  void shutdown(1);
});
