import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const moduleCache = new Map<string, Promise<unknown>>();

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 解析 desktop 包根目录（兼容 src/main/*.ts 与 dist/main/*.mjs）。
 */
export function resolveDesktopRoot(fromUrl: string = import.meta.url): string {
  const envRoot = process.env.EQUAXIS_DESKTOP_ROOT?.trim();
  if (envRoot && fs.existsSync(path.join(envRoot, "package.json"))) {
    return path.resolve(envRoot);
  }

  let current = path.dirname(fileURLToPath(fromUrl));
  while (true) {
    const pkg = readJsonSafe(path.join(current, "package.json"));
    if (pkg?.name === "@equaxis/desktop") {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const cwdPkg = readJsonSafe(path.join(process.cwd(), "package.json"));
  if (cwdPkg?.name === "@equaxis/desktop") {
    return path.resolve(process.cwd());
  }

  const nestedDesktop = path.join(process.cwd(), "desktop");
  if (fs.existsSync(path.join(nestedDesktop, "package.json"))) {
    return path.resolve(nestedDesktop);
  }

  return path.resolve(path.dirname(fileURLToPath(fromUrl)), "../..");
}

/**
 * 解析 equaxis-agent 根仓目录（包含 .pi/equaxis.json 与 scripts/equaxis.mjs），
 * 并优先支持 electron-builder 打包后的 resources/runtime 自包含目录。
 */
export function resolveRepoRoot(
  fromUrl: string = import.meta.url,
  options: { resourcesPath?: string } = {}
): string {
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot && fs.existsSync(envRoot)) {
    return path.resolve(envRoot);
  }

  const resourcesPath =
    options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packagedRuntime = path.join(resourcesPath, "runtime");
    if (
      fs.existsSync(path.join(packagedRuntime, "scripts", "equaxis.mjs")) &&
      fs.existsSync(path.join(packagedRuntime, "packages", "protocol", "index.mjs"))
    ) {
      return path.resolve(packagedRuntime);
    }
  }

  const starts = [resolveDesktopRoot(fromUrl), process.cwd()];
  for (const start of starts) {
    let current = path.resolve(start);
    while (true) {
      if (
        fs.existsSync(path.join(current, "scripts", "equaxis.mjs")) ||
        fs.existsSync(path.join(current, ".pi", "equaxis.json"))
      ) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return path.resolve(resolveDesktopRoot(fromUrl), "..");
}

/**
 * 运行时动态加载根仓 ESM 模块，避免 esbuild 将重型依赖打入桌面主进程 bundle。
 */
export async function importRepoModule<T = Record<string, unknown>>(
  relativePath: string,
  repoRoot: string = resolveRepoRoot()
): Promise<T> {
  const fullPath = path.resolve(repoRoot, relativePath);
  let cached = moduleCache.get(fullPath);
  if (!cached) {
    const fileUrl = pathToFileURL(fullPath).href;
    // 通过变量调用原生 dynamic import，防止打包器静态解析根仓 src/
    cached = import(/* @vite-ignore */ fileUrl);
    moduleCache.set(fullPath, cached);
  }
  return cached as Promise<T>;
}

/**
 * 调用根仓统一进程树清理协议（killProcessTree），并在极少数脱离根仓场景下提供跨平台兜底。
 */
export async function killProcessTreeSafe(
  pid: number | undefined,
  options: { signal?: string; timeoutMs?: number; repoRoot?: string } = {}
): Promise<{ pid: number | undefined; killed: boolean; reason?: string | null }> {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 1 || pid === process.pid) {
    return { pid, killed: false, reason: "invalid-pid" };
  }

  try {
    const mod = await importRepoModule<{
      killProcessTree: (
        targetPid: number,
        opts?: { signal?: string; timeoutMs?: number }
      ) => Promise<{ pid: number; killed: boolean; reason?: string | null }>;
    }>("packages/sandbox/process-tree.mjs", options.repoRoot);
    return await mod.killProcessTree(pid as number, {
      signal: options.signal ?? "SIGKILL",
      timeoutMs: options.timeoutMs ?? 5000
    });
  } catch {
    if (os.platform() === "win32") {
      return await new Promise((resolve) => {
        execFile(
          "taskkill",
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: options.timeoutMs ?? 5000 },
          (error) => {
            resolve({ pid, killed: !error, reason: error ? error.message : null });
          }
        );
      });
    }
    try {
      process.kill(-(pid as number), (options.signal as NodeJS.Signals) ?? "SIGKILL");
      return { pid, killed: true, reason: null };
    } catch {
      try {
        process.kill(pid as number, (options.signal as NodeJS.Signals) ?? "SIGKILL");
        return { pid, killed: true, reason: null };
      } catch (err) {
        return { pid, killed: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
  }
}
