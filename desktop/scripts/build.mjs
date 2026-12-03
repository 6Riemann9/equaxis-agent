import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

const EXTERNALS = ["electron", "ws", "@earendil-works/*", "fsevents"];

export async function buildDesktopMain() {
  fs.mkdirSync(path.join(desktopRoot, "dist", "main"), { recursive: true });
  fs.mkdirSync(path.join(desktopRoot, "dist", "preload"), { recursive: true });

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "index.ts")],
      outfile: path.join(desktopRoot, "dist", "main", "index.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: true,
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
