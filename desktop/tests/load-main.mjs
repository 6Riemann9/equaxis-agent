import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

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
let sharedBuildPromise = null;
let cleanupRegistered = false;

function ensureCacheCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on("exit", () => {
    try {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
}

/**
 * 在测试前使用 esbuild 将 src/main/*.ts 按需编译到进程隔离的缓存目录，
 * 避免 node --test 多进程并发写同一目录导致竞态，且不依赖是否预先运行过 build。
 */
export async function loadMainModule(name) {
  ensureCacheCleanup();

  if (!buildPromise) {
    buildPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      const entries = [
        "paths.ts",
        "mascot-bounds.ts",
        "mascot-speech.ts",
        "permission-modes.ts",
        "native-client.ts",
        "preview-manager.ts",
        "equaxis-services.ts",
        "observability-service.ts",
        "desktop-extras.ts",
        "desktop-settings.ts",
        "notifications-service.ts",
        "browser-manager.ts",
        "model-config-service.ts",
        "provider-request-policy.ts",
        "model-endpoints.ts",
        "task-bench.ts",
        "task-bench-runner.ts",
        "agent-bridge/catalog-helpers.ts",
        "pi-rpc/structured-approval-staging.ts",
        "model-config-batch.ts",
        "project-model-guard.ts",
        "projects-service.ts",
        "agent-bridge.ts",
        "desktop-runtime.ts",
        "pa-fleet-manager.ts",
        "desktop-runtime/pending-queues.ts",
        "bridge-server.ts",
        "security-hardening.ts",
        "dev-ui-inspector.ts",
        "workspace-trust-service.ts",
        "updater-signature.ts",
        "updater-installer.ts",
        "credential-vault.ts"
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
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
    })();
  }

  await buildPromise;
  const outFile = path.join(cacheDir, `${name}.mjs`);
  return await import(pathToFileURL(outFile).href);
}

export async function loadSharedModule(name) {
  ensureCacheCleanup();
  const sharedOutDir = path.join(cacheDir, "shared");
  if (!sharedBuildPromise) {
    sharedBuildPromise = (async () => {
      fs.mkdirSync(sharedOutDir, { recursive: true });
      const entries = ["shortcuts.ts", "network-profile.ts", "mascot.ts"].map((file) =>
        path.join(desktopRoot, "src", "shared", file)
      );
      await build({
        entryPoints: entries,
        outdir: sharedOutDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
    })();
  }
  await sharedBuildPromise;
  const outFile = path.join(sharedOutDir, `${name}.mjs`);
  return await import(pathToFileURL(outFile).href);
}

const rendererLibPromises = new Map();

export async function loadRendererLibModule(name) {
  ensureCacheCleanup();
  const libOutDir = path.join(cacheDir, "renderer-lib");
  if (!rendererLibPromises.has(name)) {
    rendererLibPromises.set(
      name,
      (async () => {
        fs.mkdirSync(libOutDir, { recursive: true });
        const entry = path.join(desktopRoot, "src", "renderer", "lib", `${name}.ts`);
        await build({
          entryPoints: [entry],
          outdir: libOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "neutral",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          external: ["shiki", "shiki/*"],
          logLevel: "silent"
        });
      })()
    );
  }
  await rendererLibPromises.get(name);
  const outFile = path.join(libOutDir, `${name}.mjs`);
  return await import(pathToFileURL(outFile).href);
}
