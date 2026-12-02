#!/usr/bin/env node

/**
 * Type-check the extension tree.
 *
 * `tsc --noEmit` alone finds no tsconfig.json at the package root and exits 0,
 * which made `npm run verify` (check && test) pass without type-checking
 * anything. This wrapper points tsc at the real project file.
 *
 * The published package ships neither `tsconfig.extensions.json` nor the 65MB
 * `pi-versions/` .d.ts stubs, so an installed copy reports an explicit skip
 * instead of a silent success.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = path.join(root, "tsconfig.extensions.json");

if (!fs.existsSync(config)) {
  console.log("check: types skipped — tsconfig.extensions.json is not part of this install (run from a repo checkout to type-check extensions)");
  process.exit(0);
}

const localTscJs = path.join(root, "node_modules", "typescript", "bin", "tsc");
const localTscBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const tscArgs = ["-p", "tsconfig.extensions.json", "--noEmit"];

// 在 Windows Node 24 下直接 spawn `.cmd` 会触发 EINVAL；优先通过 node 执行 typescript JS 入口，避免 shell 注入与跨平台失败
const result = fs.existsSync(localTscJs)
  ? spawnSync(process.execPath, [localTscJs, ...tscArgs], { cwd: root, stdio: "inherit" })
  : spawnSync(fs.existsSync(localTscBin) ? localTscBin : "tsc", tscArgs, {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32"
    });

if (result.error) {
  console.error(`check: failed to run tsc (${result.error.message})`);
  process.exit(1);
}
process.exit(result.status ?? 1);
