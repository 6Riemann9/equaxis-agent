import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "./protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const EXTERNALS = ["electron", "ws", "@earendil-works/*", "fsevents"];

const RUNTIME_ICON_FILES = ["icon.ico", "icon-256.png", "tray-icon-16.png", "tray-icon-32.png"];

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

export async function buildDesktopMain() {
  fs.mkdirSync(path.join(desktopRoot, "dist", "main"), { recursive: true });
  fs.mkdirSync(path.join(desktopRoot, "dist", "preload"), { recursive: true });
  copyDesktopIconAssets();

  const protocolAlias = getProtocolEsbuildAlias(repoRoot);

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "index.ts")],
      outfile: path.join(desktopRoot, "dist", "main", "index.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: true,
      alias: protocolAlias,
      external: EXTERNALS,
      logLevel: "info"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "bridge-server.ts")],
      outfile: path.join(desktopRoot, "dist", "main", "bridge-server.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: true,
      alias: protocolAlias,
      external: EXTERNALS,
      logLevel: "info"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "session-index-worker.ts")],
      outfile: path.join(desktopRoot, "dist", "main", "session-index-worker.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: true,
      alias: protocolAlias,
      external: EXTERNALS,
      logLevel: "info"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "preload", "index.ts")],
      outfile: path.join(desktopRoot, "dist", "preload", "index.cjs"),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      sourcemap: true,
      alias: protocolAlias,
      external: EXTERNALS,
      logLevel: "info"
    })
  ]);
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntry) {
  buildDesktopMain().catch((error) => {
    console.error("Failed to build desktop main/preload:", error);
    process.exit(1);
  });
}
