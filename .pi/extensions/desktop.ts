import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveCliPiAgentDir } from "../../src/cli-subcommands.mjs";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 30142;

type Action = "start" | "web" | "status" | "help";

interface DesktopLayout {
  desktopDir: string;
  via: string;
  mainEntry: string;
  bridgeEntry: string;
  rendererEntry: string;
  nativeBinary: string | null;
  nativeProfile: "release" | "debug" | "missing";
  electronBinary: string | null;
}

export default function desktopCommandExtension(pi: ExtensionAPI) {
  pi.registerCommand("desktop", {
    description: "Open or inspect Equaxis Desktop (Electron + Vite + Rust equaxis-native)",
    handler: async (rawArgs, ctx) => {
      const action = parseAction(rawArgs);
      if (action === "help") {
        ctx.ui.notify(helpText(), "info");
        return;
      }

      const root = findEquaxisRoot(commandCwd(ctx));
      const port = resolvePort();
      const url = `http://${HOST}:${port}`;
      const layout = resolveDesktopLayout(root);

      if (action === "status") {
        ctx.ui.notify(await buildStatusReport(url, root, layout), "info");
        return;
      }

      if (!layout) {
        ctx.ui.notify(
          "Equaxis Desktop directory (desktop/) was not found. Set EQUAXIS_DESKTOP_HOME or run from an Equaxis repo checkout.",
          "error"
        );
        return;
      }

      if (action === "web") {
        await launchWebWorkbench(ctx, root, port, url, layout);
        return;
      }

      if (!existsSync(layout.mainEntry) || !existsSync(layout.rendererEntry)) {
        ctx.ui.notify(
          [
            `Equaxis Desktop is not built yet in ${layout.desktopDir}.`,
            "Build it with: npm run desktop:build"
          ].join("\n"),
          "error"
        );
        return;
      }

      if (!layout.electronBinary || !existsSync(layout.electronBinary)) {
        if (existsSync(layout.bridgeEntry)) {
          ctx.ui.notify(
            [
              `Electron runtime is not installed in ${layout.desktopDir} (run: npm --prefix desktop install).`,
              "You can still launch the browser workbench with: /desktop web"
            ].join("\n"),
            "error"
          );
          return;
        }
        ctx.ui.notify(
          `Electron runtime not found in ${layout.desktopDir}. Run: npm --prefix desktop install && npm run desktop:build`,
          "error"
        );
        return;
      }

      try {
        spawnDesktopElectron(root, port, layout);
        const notes = [`Equaxis Desktop launched for workspace: ${root}`, `desktop root: ${layout.desktopDir} (${layout.via})`];
        if (!layout.nativeBinary) {
          notes.push("warning: equaxis-native binary missing (degraded mode). Build with: npm run desktop:native");
        }
        ctx.ui.notify(notes.join("\n"), "info");
      } catch (error) {
        ctx.ui.notify(`Unable to launch Equaxis Desktop: ${messageOf(error)}`, "error");
      }
    }
  });
}

function parseAction(raw: unknown): Action {
  const first = typeof raw === "string" ? raw.trim().split(/\s+/).find(Boolean)?.toLowerCase() : undefined;
  if (first === "status") return "status";
  if (first === "web" || first === "--web") return "web";
  if (first === "help" || first === "--help" || first === "-h") return "help";
  return "start";
}

function commandCwd(ctx: { cwd?: unknown }): string {
  return typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
}

function resolvePort(): number {
  const parsed = Number(process.env.EQUAXIS_DESKTOP_PORT || DEFAULT_PORT);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : DEFAULT_PORT;
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function findEquaxisRoot(cwd: string): string {
  let current = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(current, ".pi", "equaxis.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(cwd);
    current = parent;
  }
}

function desktopHomeOverride(): string | null {
  if (process.env.EQUAXIS_DESKTOP_HOME?.trim()) {
    return path.resolve(process.env.EQUAXIS_DESKTOP_HOME.trim());
  }
  try {
    const globalConfig = JSON.parse(readFileSync(path.join(homedir(), ".equaxis", "config.json"), "utf8")) as {
      desktop?: { home?: unknown };
    };
    const home = globalConfig?.desktop?.home;
    if (typeof home === "string" && home.trim()) return path.resolve(home.trim());
  } catch {
    // catch-ok: 全局 ~/.equaxis/config.json 不存在或不可读时继续按默认布局探测
  }
  return null;
}

function resolveElectronBinary(desktopDir: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    const resolved = req(path.join(desktopDir, "node_modules", "electron", "index.js"));
    if (typeof resolved === "string" && existsSync(resolved)) return resolved;
  } catch {
    // catch-ok: require 解析 electron 失败时回退到 path.txt 与 .bin 探测
  }
  const pathTxt = path.join(desktopDir, "node_modules", "electron", "path.txt");
  if (existsSync(pathTxt)) {
    try {
      const rel = readFileSync(pathTxt, "utf8").trim();
      const candidate = path.join(desktopDir, "node_modules", "electron", "dist", rel);
      if (existsSync(candidate)) return candidate;
    } catch {
      // catch-ok: path.txt 不可读时回退检查 node_modules/.bin/electron
    }
  }
  const bin = path.join(
    desktopDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "electron.cmd" : "electron"
  );
  return existsSync(bin) ? bin : null;
}

function resolveDesktopLayout(root: string): DesktopLayout | null {
  const candidates: Array<{ dir: string; via: string }> = [];
  const override = desktopHomeOverride();
  if (override) candidates.push({ dir: override, via: `override ${override}` });
  candidates.push({ dir: path.join(root, "desktop"), via: "workspace desktop/" });
  const pkgDesktop = path.join(packageRoot(), "desktop");
  if (path.resolve(pkgDesktop) !== path.resolve(path.join(root, "desktop"))) {
    candidates.push({ dir: pkgDesktop, via: "package desktop/" });
  }

  const chosen = candidates.find((c) => existsSync(path.join(c.dir, "package.json")));
  if (!chosen) return null;

  const nativeName = process.platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const desktopParent = path.dirname(chosen.dir);
  const releaseCandidates = [
    path.join(root, "crates", "equaxis-native", "target", "release", nativeName),
    path.join(desktopParent, "crates", "equaxis-native", "target", "release", nativeName),
    path.join(packageRoot(), "crates", "equaxis-native", "target", "release", nativeName),
    path.join(chosen.dir, "native", "target", "release", nativeName)
  ];
  const debugCandidates = [
    path.join(root, "crates", "equaxis-native", "target", "debug", nativeName),
    path.join(desktopParent, "crates", "equaxis-native", "target", "debug", nativeName),
    path.join(packageRoot(), "crates", "equaxis-native", "target", "debug", nativeName),
    path.join(chosen.dir, "native", "target", "debug", nativeName)
  ];
  const releaseBin = releaseCandidates.find((candidate) => existsSync(candidate)) ?? null;
  const debugBin = debugCandidates.find((candidate) => existsSync(candidate)) ?? null;
  const nativeBinary = releaseBin ?? debugBin;
  const nativeProfile: DesktopLayout["nativeProfile"] = releaseBin
    ? "release"
    : debugBin
      ? "debug"
      : "missing";

  return {
    desktopDir: chosen.dir,
    via: chosen.via,
    mainEntry: path.join(chosen.dir, "dist", "main", "index.mjs"),
    bridgeEntry: path.join(chosen.dir, "dist", "main", "bridge-server.mjs"),
    rendererEntry: path.join(chosen.dir, "dist", "renderer", "index.html"),
    nativeBinary,
    nativeProfile,
    electronBinary: resolveElectronBinary(chosen.dir)
  };
}

function buildSpawnEnv(root: string, port: number, layout: DesktopLayout): NodeJS.ProcessEnv {
  return {
    ...process.env,
    EQUAXIS_DESKTOP_PORT: String(port),
    EQUAXIS_DESKTOP_CWD: root,
    EQUAXIS_PROJECT_ROOT: root,
    EQUAXIS_RUNTIME_HOME: packageRoot(),
    ...(layout.nativeBinary ? { EQUAXIS_NATIVE_BIN: layout.nativeBinary } : {}),
    PI_CODING_AGENT_DIR: resolveCliPiAgentDir(process.env),
    PI_CODING_AGENT_SESSION_DIR: historicalSessionDir()
  };
}

function spawnDesktopElectron(root: string, port: number, layout: DesktopLayout): void {
  const electronBin = layout.electronBinary!;
  const isCmd = process.platform === "win32" && electronBin.toLowerCase().endsWith(".cmd");
  const command = isCmd ? "cmd.exe" : electronBin;
  const args = isCmd ? ["/c", electronBin, layout.mainEntry, "--cwd", root] : [layout.mainEntry, "--cwd", root];
  const child = spawn(command, args, {
    cwd: layout.desktopDir,
    env: buildSpawnEnv(root, port, layout),
    detached: true,
    stdio: "ignore",
    windowsHide: false
  });
  child.on("error", () => {
    // Avoid crashing the host extension runtime on async spawn errors
  });
  child.unref();
}

async function launchWebWorkbench(
  ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
  root: string,
  port: number,
  url: string,
  layout: DesktopLayout
): Promise<void> {
  if (!existsSync(layout.bridgeEntry) || !existsSync(layout.rendererEntry)) {
    ctx.ui.notify(
      `Equaxis Desktop web bridge is not built yet in ${layout.desktopDir}. Run: npm run desktop:build`,
      "error"
    );
    return;
  }

  const health = await probeBridgeHealth(url);
  if (!health.ok) {
    if (await isPortOccupied(HOST, port)) {
      ctx.ui.notify(
        `Port ${port} is occupied by another process. Set EQUAXIS_DESKTOP_PORT or free port ${port}, then retry /desktop web.`,
        "error"
      );
      return;
    }

    const child = spawn(
      process.execPath,
      [layout.bridgeEntry, "--port", String(port), "--cwd", root],
      {
        cwd: layout.desktopDir,
        env: buildSpawnEnv(root, port, layout),
        detached: true,
        stdio: "ignore",
        windowsHide: true
      }
    );
    child.on("error", () => {
      // Surfacing readiness below
    });
    child.unref();

    if (!(await waitUntilHealthy(url))) {
      ctx.ui.notify(
        `Equaxis Desktop bridge server did not become ready at ${url}/api/health within 20s. Run /desktop status to inspect artifacts.`,
        "error"
      );
      return;
    }
  }

  const workspaceUrl = `${url}/?${new URLSearchParams({ cwd: root })}`;
  openBrowser(workspaceUrl);
  ctx.ui.notify(
    [
      `Equaxis Desktop Web ready: ${workspaceUrl}`,
      `Workspace: ${root}`,
      `Native core: ${layout.nativeProfile}`
    ].join("\n"),
    "info"
  );
}

async function buildStatusReport(url: string, root: string, layout: DesktopLayout | null): Promise<string> {
  const equaxisStateDir = path.join(root, ".equaxis");
  const legacyStateDir = path.join(root, ".pi");
  const projectStateDir = existsSync(equaxisStateDir) ? equaxisStateDir : legacyStateDir;
  const lines = [
    `Equaxis Desktop URL: ${url}`,
    `Equaxis project: ${root}`,
    `Equaxis config state: ${projectStateDir}`,
    `Equaxis sessions: ${historicalSessionDir()}`
  ];
  if (!layout) {
    lines.push("desktop dir: missing (desktop/package.json not found)");
    return lines.join("\n");
  }

  lines.push(
    `desktop dir: ${layout.desktopDir} (${layout.via})`,
    `main bundle: ${existsSync(layout.mainEntry) ? "ready" : "missing (dist/main/index.mjs)"}`,
    `bridge server: ${existsSync(layout.bridgeEntry) ? "ready" : "missing (dist/main/bridge-server.mjs)"}`,
    `renderer bundle: ${existsSync(layout.rendererEntry) ? "ready" : "missing (dist/renderer/index.html)"}`,
    `rust native core: ${layout.nativeBinary ? `${layout.nativeProfile} (${layout.nativeBinary})` : "missing (run npm run desktop:native)"}`,
    `electron binary: ${layout.electronBinary ? "ready" : "missing (run npm --prefix desktop install)"}`
  );

  const health = await probeBridgeHealth(url);
  lines.push(`bridge status: ${health.ok ? `running (${health.detail})` : "not running"}`);
  if (!existsSync(layout.mainEntry) || !existsSync(layout.rendererEntry)) {
    lines.push("build command: npm run desktop:build");
  }
  return lines.join("\n");
}

async function probeBridgeHealth(url: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    const text = await response.text();
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
    return { ok: true, detail: oneLine(text) || "200 OK" };
  } catch (error) {
    return { ok: false, detail: messageOf(error) };
  }
}

async function waitUntilHealthy(url: string): Promise<boolean> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if ((await probeBridgeHealth(url)).ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

async function isPortOccupied(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function historicalSessionDir(): string {
  const primary = path.join(homedir(), ".equaxis", "agent", "sessions");
  if (existsSync(primary)) return primary;
  const legacy = path.join(homedir(), ".pi", "agent", "sessions");
  return existsSync(legacy) ? legacy : primary;
}

function openBrowser(url: string): void {
  const command = process.platform === "win32" ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {
    // Best-effort browser open
  });
  child.unref();
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function helpText(): string {
  return [
    "Usage:",
    "  /desktop         Launch the Equaxis Desktop Electron app for this workspace",
    "  /desktop web     Start/attach the local Desktop Bridge Server and open in browser",
    "  /desktop status  Check desktop/ build artifacts, Rust native core, and bridge health",
    "  /desktop help    Show this usage guide"
  ].join("\n");
}
