import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktopMain } from "./build.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const port = Number(process.env.EQUAXIS_DESKTOP_PORT || 30142);
const viteUrl = "http://127.0.0.1:5173";
const webOnly = process.argv.includes("--web");

const children = [];
let shuttingDown = false;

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
      // ignore
    }
  }
  return Promise.resolve();
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled(children.map((child) => killChildTree(child)));
  process.exit(code);
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  await buildDesktopMain();

  const bridge = spawn(
    process.execPath,
    [path.join(desktopRoot, "dist", "main", "bridge-server.mjs"), "--port", String(port)],
    {
      cwd: desktopRoot,
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
      detached: process.platform !== "win32"
    }
  );
  children.push(bridge);

  const viteBin = path.join(desktopRoot, "node_modules", "vite", "bin", "vite.js");
  const vite = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", "5173"], {
    cwd: desktopRoot,
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
    detached: process.platform !== "win32"
  });
  children.push(vite);

  await waitForHttp(`http://127.0.0.1:${port}/api/health`);
  await waitForHttp(viteUrl);

  if (webOnly) {
    console.log(`Equaxis Desktop Web dev ready at ${viteUrl} (bridge port ${port})`);
  } else {
    const electronCli = path.join(desktopRoot, "node_modules", "electron", "cli.js");
    const electronProc = spawn(
      process.execPath,
      [electronCli, path.join(desktopRoot, "dist", "main", "index.mjs")],
      {
        cwd: desktopRoot,
        env: { ...process.env, EQUAXIS_DEV_URL: viteUrl },
        stdio: "inherit",
        detached: process.platform !== "win32"
      }
    );
    children.push(electronProc);
    electronProc.once("exit", (code) => {
      void shutdown(code ?? 0);
    });
  }

  bridge.once("exit", (code) => {
    if (!shuttingDown) {
      console.error(`Bridge server exited unexpectedly (${code ?? "null"})`);
      void shutdown(code ?? 1);
    }
  });

  vite.once("exit", (code) => {
    if (!shuttingDown) {
      console.error(`Vite dev server exited unexpectedly (${code ?? "null"})`);
      void shutdown(code ?? 1);
    }
  });
}

process.once("SIGINT", () => void shutdown(0));
process.once("SIGTERM", () => void shutdown(0));

main().catch((err) => {
  console.error("Desktop dev failed:", err);
  void shutdown(1);
});
