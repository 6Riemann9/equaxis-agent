#!/usr/bin/env node

/**
 * Type-check both the Equaxis extension tree (`tsconfig.extensions.json`)
 * and the main TypeScript project (`tsconfig.json`) when present.
 *
 * `tsc --noEmit` alone searches upward without checking multiple configs;
 * running each existing tsconfig explicitly prevents masked compile errors.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const localTscJs = path.join(root, "node_modules", "typescript", "bin", "tsc");
const localTscBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");

function runTsc(configName) {
  const tscArgs = ["-p", configName, "--noEmit"];
  // 在 Windows Node 24 下直接 spawn `.cmd` 会触发 EINVAL；优先通过 node 执行 typescript JS 入口
  return fs.existsSync(localTscJs)
    ? spawnSync(process.execPath, [localTscJs, ...tscArgs], { cwd: root, stdio: "inherit" })
    : spawnSync(fs.existsSync(localTscBin) ? localTscBin : "tsc", tscArgs, {
        cwd: root,
        stdio: "inherit",
        shell: process.platform === "win32"
      });
}

const candidateConfigs = [
  {
    file: "tsconfig.extensions.json",
    skipReason: "tsconfig.extensions.json is not part of this install (run from a repo checkout to type-check extensions)"
  },
  {
    file: "tsconfig.json",
    skipReason: "tsconfig.json is not part of this install"
  }
];

let checkedAny = false;
for (const entry of candidateConfigs) {
  const fullPath = path.join(root, entry.file);
  if (!fs.existsSync(fullPath)) {
    console.log(`check: skipped ${entry.file} — ${entry.skipReason}`);
    continue;
  }
  checkedAny = true;
  const result = runTsc(entry.file);
  if (result.error) {
    console.error(`check: failed to run tsc on ${entry.file} (${result.error.message})`);
    process.exit(1);
  }
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (!checkedAny) {
  console.log("check: types skipped — no tsconfig files present");
}
process.exit(0);
