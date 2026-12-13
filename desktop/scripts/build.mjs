import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, context } from "esbuild";
import { getProtocolEsbuildAlias } from "./protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const EXTERNALS = ["electron", "ws", "@earendil-works/*", "fsevents"];

const RUNTIME_ICON_FILES = ["icon.ico", "icon-256.png", "tray-icon-16.png", "tray-icon-32.png"];

const MAIN_ENTRY_SPECS = [
  { entry: ["src", "main", "index.ts"], out: ["dist", "main", "index.mjs"], format: "esm" },
  { entry: ["src", "main", "bridge-server.ts"], out: ["dist", "main", "bridge-server.mjs"], format: "esm" },
  {
    entry: ["src", "main", "session-index-worker.ts"],
    out: ["dist", "main", "session-index-worker.mjs"],
    format: "esm"
  },
  { entry: ["src", "preload", "index.ts"], out: ["dist", "preload", "index.cjs"], format: "cjs" },
  { entry: ["src", "preload", "mascot.ts"], out: ["dist", "preload", "mascot.cjs"], format: "cjs" }
];

/**
 * 将运行期窗口与托盘所需的图标资产拷贝至 dist/main/assets/ 供主进程与 ASAR 内直接加载。
 */
function copyDesktopIconAssets() {
  const srcDir = path.join(desktopRoot, "build");
  const dstDir = path.join(desktopRoot, "dist", "main", "assets");
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of RUNTIME_ICON_FILES) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required desktop icon asset: ${src}. Run "node desktop/scripts/generate-icons.mjs" first.`);
    }
    fs.copyFileSync(src, path.join(dstDir, name));
  }
}

function ensureDistDirsAndIcons() {
  fs.mkdirSync(path.join(desktopRoot, "dist", "main"), { recursive: true });
  fs.mkdirSync(path.join(desktopRoot, "dist", "preload"), { recursive: true });
  copyDesktopIconAssets();
}

function createMainBuildConfigs(extraPlugins = []) {
  const protocolAlias = getProtocolEsbuildAlias(repoRoot);
  return MAIN_ENTRY_SPECS.map((spec) => ({
    entryPoints: [path.join(desktopRoot, ...spec.entry)],
    outfile: path.join(desktopRoot, ...spec.out),
    bundle: true,
    platform: "node",
    format: spec.format,
    target: "node22",
    sourcemap: true,
    alias: protocolAlias,
    external: EXTERNALS,
    logLevel: "info",
    ...(extraPlugins.length > 0 ? { plugins: extraPlugins } : {})
  }));
}

export async function buildDesktopMain() {
  ensureDistDirsAndIcons();
  await Promise.all(createMainBuildConfigs().map((cfg) => build(cfg)));
}

/**
 * 监听桌面端主进程、Preload 与共享协议源码变更；首次构建完成后才武装通知回调，并以去抖合并多入口并发重编。
 */
export async function watchDesktopMain(onRebuilt, { debounceMs = 200 } = {}) {
  ensureDistDirsAndIcons();

  let disposed = false;
  let debounceTimer = null;
  const readyPromises = [];

  const contexts = await Promise.all(
    MAIN_ENTRY_SPECS.map((spec) => {
      let initialDone = false;
      let resolveReady;
      let rejectReady;
      readyPromises.push(
        new Promise((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        })
      );

      const notifyPlugin = {
        name: "equaxis-dev-watch-notify",
        setup(pluginBuild) {
          pluginBuild.onEnd((result) => {
            if (!initialDone) {
              initialDone = true;
              if (result.errors.length > 0) {
                rejectReady(new Error(`Initial build failed for ${spec.entry.join("/")}`));
              } else {
                resolveReady();
              }
              return;
            }
            if (disposed || result.errors.length > 0) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
              debounceTimer = null;
              if (!disposed) {
                void Promise.resolve(onRebuilt()).catch((err) => {
                  console.error("[watchDesktopMain] onRebuilt callback failed:", err);
                });
              }
            }, debounceMs);
          });
        }
      };

      const protocolAlias = getProtocolEsbuildAlias(repoRoot);
      return context({
        entryPoints: [path.join(desktopRoot, ...spec.entry)],
        outfile: path.join(desktopRoot, ...spec.out),
        bundle: true,
        platform: "node",
        format: spec.format,
        target: "node22",
        sourcemap: true,
        alias: protocolAlias,
        external: EXTERNALS,
        logLevel: "info",
        plugins: [notifyPlugin]
      });
    })
  );

  try {
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    await Promise.all(readyPromises);
  } catch (err) {
    disposed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await Promise.allSettled(contexts.map((ctx) => ctx.dispose()));
    throw err;
  }

  return {
    async dispose() {
      disposed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      await Promise.allSettled(contexts.map((ctx) => ctx.dispose()));
    }
  };
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntry) {
  buildDesktopMain().catch((error) => {
    console.error("Failed to build desktop main/preload:", error);
    process.exit(1);
  });
}
