import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const desktopRoot = path.resolve(__dirname, "..");
export const repoRoot = path.resolve(desktopRoot, "..");

const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-test-${process.pid}`
);
let buildPromise = null;
let cleanupRegistered = false;

/**
 * 在测试前使用 esbuild 将 src/main/*.ts 按需编译到进程隔离的缓存目录，
 * 避免 node --test 多进程并发写同一目录导致竞态，且不依赖是否预先运行过 build。
 */
export async function loadMainModule(name) {
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.on("exit", () => {
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    });
  }

  if (!buildPromise) {
    buildPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      const entries = [
        "paths.ts",
        "permission-modes.ts",
        "native-client.ts",
        "preview-manager.ts",
        "equaxis-services.ts",
        "desktop-extras.ts",
        "desktop-settings.ts",
        "model-config-service.ts",
        "projects-service.ts",
        "agent-bridge.ts",
        "desktop-runtime.ts",
        "bridge-server.ts"
      ].map((file) => path.join(desktopRoot, "src", "main", file));

      await build({
        entryPoints: entries,
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
    })();
  }

  await buildPromise;
  const outFile = path.join(cacheDir, `${name}.mjs`);
  return await import(pathToFileURL(outFile).href);
}
