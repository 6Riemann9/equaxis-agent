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
const VALID_COMMANDS = new Set(["install", "update", "release", "exercise"]);
const VALID_FLAGS = new Set(["--help", "-h", "--dry-run", "--json", "--skip-git-check"]);

const COMMAND_USAGE = Object.freeze({
  install: [
    "Usage: node scripts/equaxis-product.mjs install [--dry-run] [--json] [--help]",
    "",
    "Install Equaxis dependencies and verify workspace readiness via doctor.",
    "Options:",
    "  --dry-run   Preview planned steps without invoking npm install",
    "  --json      Emit machine-readable JSON report",
    "  -h, --help  Show this help message and exit 0"
  ].join("\n"),
  update: [
    "Usage: node scripts/equaxis-product.mjs update [--dry-run] [--json] [--help]",
    "",
    "Update Equaxis checkout (git pull --ff-only / npm update), reinstall dependencies, rebuild Desktop if present, and run doctor.",
    "Options:",
    "  --dry-run   Preview planned update steps without modifying git, npm, or disk",
    "  --json      Emit machine-readable JSON report",
    "  -h, --help  Show this help message and exit 0"
  ].join("\n"),
  release: [
    "Usage: node scripts/equaxis-product.mjs release [--dry-run] [--json] [--skip-git-check] [--help]",
    "",
    "Verify bundled .pi hygiene, run verify:full + npm pack gate, and write release-manifest.json.",
    "Options:",
    "  --dry-run         Validate metadata and preview steps without running verify:full or writing manifest",
    "  --json            Emit machine-readable JSON report",
    "  --skip-git-check  Skip .pi/ git cleanliness check during hygiene validation",
    "  -h, --help        Show this help message and exit 0"
  ].join("\n"),
  exercise: [
    "Usage: node scripts/equaxis-product.mjs exercise [--json] [--help]",
    "",
    "Run dry-run install/update/release productization exercise checks.",
    "Options:",
    "  --json      Emit machine-readable JSON report",
    "  -h, --help  Show this help message and exit 0"
  ].join("\n")
});

function formatProductCliUsage(topic = null) {
  if (topic && Object.hasOwn(COMMAND_USAGE, topic)) {
    return COMMAND_USAGE[topic];
  }
  return [
    "Usage: node scripts/equaxis-product.mjs <install|update|release|exercise> [--dry-run] [--json] [--help]",
    "",
    "Subcommands:",
    "  install   Install dependencies and run doctor readiness check",
    "  update    Sync source (git pull --ff-only / npm update), reinstall dependencies, and run doctor",
    "  release   Check .pi hygiene, run full verification + pack gate, and write release manifest",
    "  exercise  Run dry-run productization exercise across install/update/release",
    "",
    "Options:",
    "  --dry-run         Preview planned work without side effects",
    "  --json            Emit machine-readable JSON report",
    "  --skip-git-check  Skip .pi/ git cleanliness check (release only)",
    "  -h, --help        Show usage for the CLI or a subcommand and exit 0"
  ].join("\n");
}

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
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg)) : [];
  const projectRoot = path.resolve(options.projectRoot ?? defaultProjectRoot);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? ((msg) => console.log(msg));
  const stderr = options.stderr ?? ((msg) => console.error(msg));

  const positionals = [];
  const flags = [];
  for (const arg of args) {
    if (arg === "--") {
      stderr(`Unexpected argument separator "--"\n\n${formatProductCliUsage()}`);
      return 1;
    }
    if (arg.startsWith("-")) flags.push(arg);
    else positionals.push(arg);
  }

  const command = positionals[0];
  const wantsHelp = flags.includes("--help") || flags.includes("-h") || command === "help";
  if (wantsHelp) {
    const unknownHelpFlags = flags.filter((flag) => !VALID_FLAGS.has(flag));
    if (unknownHelpFlags.length > 0) {
      stderr(`Unknown option(s): ${unknownHelpFlags.join(", ")}\n\n${formatProductCliUsage()}`);
      return 1;
    }
    const maxPos = command === "help" ? 2 : 1;
    if (positionals.length > maxPos) {
      stderr(`Unexpected argument(s): ${positionals.slice(maxPos).join(" ")}\n\n${formatProductCliUsage()}`);
      return 1;
    }
    const topic = command === "help" ? positionals[1] : command;
    if (topic && !VALID_COMMANDS.has(topic)) {
      stderr(`Unknown Equaxis productization command: ${topic}\n\n${formatProductCliUsage()}`);
      return 1;
    }
    stdout(formatProductCliUsage(topic ?? null));
    return 0;
  }

  const unknownFlags = flags.filter((flag) => !VALID_FLAGS.has(flag));
  if (unknownFlags.length > 0) {
    stderr(`Unknown option(s): ${unknownFlags.join(", ")}\n\n${formatProductCliUsage(VALID_COMMANDS.has(command) ? command : null)}`);
    return 1;
  }

  const dryRun = flags.includes("--dry-run");
  const json = flags.includes("--json");
  const skipGitCheck = flags.includes("--skip-git-check");

  if (!command) {
    stderr(formatProductCliUsage());
    return 1;
  }
  if (!VALID_COMMANDS.has(command)) {
    stderr(`Equaxis ${command} failed: Unknown Equaxis productization command: ${command}`);
    return 1;
  }
  if (positionals.length > 1) {
    stderr(`Unexpected argument(s): ${positionals.slice(1).join(" ")}\n\n${formatProductCliUsage(command)}`);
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
