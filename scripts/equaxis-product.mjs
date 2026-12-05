#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertCleanBundledPiSettings } from "../desktop/scripts/stage-package.mjs";
import {
  formatProductizationExerciseReport,
  formatProductizationReport,
  runProductizationCommand,
  runProductizationExercise
} from "../src/productization.mjs";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 在执行 release 发布检查前校验 `.pi/settings.json` 不包含个人默认模型（`defaultProvider` / `defaultModel`），
 * 且 `.pi/` 在 git 下无未提交工作区或暂存区变更。
 * 允许缺失 `.pi/settings.json` 的隔离模拟目录通过，避免误伤不含该文件的单测工作区。
 * @param {string} targetRoot
 * @param {{ skipGitCheck?: boolean }} [options]
 */
export function assertReleasePiHygiene(targetRoot, options = {}) {
  assertCleanBundledPiSettings(targetRoot, {
    allowMissingSettings: true,
    skipGitCheck: Boolean(options?.skipGitCheck)
  });
}

/**
 * 执行 Equaxis 产品化 CLI 命令，返回规范退出码（不直接强制结束导入方的测试进程）。
 * @param {string[]} [argv]
 * @param {{ projectRoot?: string; cwd?: string; env?: NodeJS.ProcessEnv; stdout?: (msg: string) => void; stderr?: (msg: string) => void }} [options]
 * @returns {number}
 */
export function runEquaxisProductCli(argv = process.argv.slice(2), options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? defaultProjectRoot);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? ((msg) => console.log(msg));
  const stderr = options.stderr ?? ((msg) => console.error(msg));

  const command = argv.find((arg) => !arg.startsWith("--"));
  const dryRun = argv.includes("--dry-run");
  const json = argv.includes("--json");
  const skipGitCheck = argv.includes("--skip-git-check");

  if (!command) {
    stderr("Usage: node scripts/equaxis-product.mjs <install|update|release|exercise> [--dry-run] [--json]");
    return 1;
  }

  try {
    if (command === "release") {
      assertReleasePiHygiene(projectRoot, { skipGitCheck });
    }

    const report = command === "exercise"
      ? runProductizationExercise({ projectRoot, cwd, env })
      : runProductizationCommand(command, {
          projectRoot,
          cwd,
          env,
          dryRun
        });
    if (json) stdout(JSON.stringify(report, null, 2));
    else stdout(command === "exercise" ? formatProductizationExerciseReport(report) : formatProductizationReport(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    stderr(`Equaxis ${command} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  process.exit(runEquaxisProductCli(process.argv.slice(2)));
}
