#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STRICT_BUMP_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 严格校验待递增的 SemVer 2.0.0 版本号（拒绝 v 前缀、前导零、空白及路径字符）。
 *
 * @param {unknown} rawVersion
 */
export function parseStrictBumpVersion(rawVersion) {
  if (typeof rawVersion !== "string") {
    throw new Error("版本号必须为非空字符串");
  }
  const trimmed = rawVersion.trim();
  if (!trimmed || trimmed !== rawVersion) {
    throw new Error(`版本号不得包含首尾空白或为空: ${JSON.stringify(rawVersion)}`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s/\\]/.test(trimmed)) {
    throw new Error(`版本号包含非法控制字符、空白或路径字符: ${JSON.stringify(rawVersion)}`);
  }
  const match = STRICT_BUMP_SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`非法的 SemVer 2.0.0 版本格式（禁止 v 前缀）: ${JSON.stringify(rawVersion)}`);
  }
  const prereleaseIds = match[4] ? match[4].split(".") : [];
  for (const id of prereleaseIds) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      throw new Error(`SemVer prerelease 数字标识符禁止前导零: ${trimmed}`);
    }
  }
  return {
    version: trimmed,
    coreVersion: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4] ?? "",
    build: match[5] ?? ""
  };
}

function validateIsoDate(rawDate) {
  if (rawDate === undefined || rawDate === null) {
    return new Date().toISOString().slice(0, 10);
  }
  const dateStr = String(rawDate).trim();
  if (!DATE_RE.test(dateStr)) {
    throw new Error(`日期格式非法（期望 YYYY-MM-DD）: ${JSON.stringify(rawDate)}`);
  }
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateStr) {
    throw new Error(`日期取值无效: ${dateStr}`);
  }
  return dateStr;
}

/**
 * 解析 CLI 参数：`<version> [--date YYYY-MM-DD] [--dry-run] [--no-changelog] [--root <dir>] [--json]`。
 *
 * @param {string[]} [argv]
 */
export function parseBumpVersionArgs(argv = []) {
  let version = null;
  let date = null;
  let explicitDate = false;
  let dryRun = false;
  let updateChangelog = true;
  let repoRoot = defaultRepoRoot;
  let json = false;

  const takeValue = (flag, index) => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-changelog") {
      updateChangelog = false;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--date") {
      date = takeValue("--date", i);
      explicitDate = true;
      i += 1;
    } else if (arg.startsWith("--date=")) {
      date = arg.slice("--date=".length);
      explicitDate = true;
    } else if (arg === "--root") {
      repoRoot = path.resolve(takeValue("--root", i));
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (!val) throw new Error("参数 --root 不能为空");
      repoRoot = path.resolve(val);
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数: ${arg}`);
    } else if (version === null) {
      version = arg;
    } else {
      throw new Error(`多余的位置参数: ${arg}`);
    }
  }

  if (!version) {
    throw new Error("缺少目标版本号参数（用法: bump-version.mjs <version> [--date YYYY-MM-DD] [--dry-run]）");
  }

  return {
    version,
    date: validateIsoDate(date),
    explicitDate,
    dryRun,
    updateChangelog,
    repoRoot,
    json
  };
}

function writeIfChanged(absPath, prevRaw, nextRaw, dryRun) {
  const changed = prevRaw !== nextRaw;
  if (changed && !dryRun) {
    fs.writeFileSync(absPath, nextRaw, "utf8");
  }
  return changed;
}

function updatePackageJsonVersion(absPath, targetVersion, dryRun) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`缺少清单文件: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  const previousVersion = String(parsed.version ?? "");
  parsed.version = targetVersion;
  const serialized = JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + eol;
  const changed = writeIfChanged(absPath, raw, serialized, dryRun);
  return { file: absPath, previousVersion, nextVersion: targetVersion, changed };
}

function updatePackageLockVersion(absPath, targetVersion, dryRun) {
  if (!fs.existsSync(absPath)) {
    return { file: absPath, previousVersion: null, nextVersion: targetVersion, changed: false, skipped: true };
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  const previousVersion = String(parsed.version ?? "");
  parsed.version = targetVersion;
  if (parsed.packages && typeof parsed.packages === "object" && parsed.packages[""]) {
    parsed.packages[""].version = targetVersion;
  }
  const serialized = JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + eol;
  const changed = writeIfChanged(absPath, raw, serialized, dryRun);
  return { file: absPath, previousVersion, nextVersion: targetVersion, changed, skipped: false };
}

function updateCargoTomlVersion(absPath, targetVersion, dryRun) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`缺少 Cargo.toml: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let inPackageSection = false;
  let updated = false;
  let previousVersion = "";

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^\[/.test(trimmed)) {
      if (inPackageSection) break;
      inPackageSection = trimmed === "[package]";
      continue;
    }
    if (inPackageSection) {
      const m = /^(\s*version\s*=\s*")([^"]*)(".*)$/.exec(lines[i]);
      if (m) {
        previousVersion = m[2];
        lines[i] = `${m[1]}${targetVersion}${m[3]}`;
        updated = true;
        break;
      }
    }
  }

  if (!updated) {
    throw new Error(`Cargo.toml [package] 段未找到 version 字段: ${absPath}`);
  }
  const nextRaw = lines.join(eol);
  const changed = writeIfChanged(absPath, raw, nextRaw, dryRun);
  return { file: absPath, previousVersion, nextVersion: targetVersion, changed };
}

function updateCargoLockVersion(absPath, packageName, targetVersion, dryRun) {
  if (!fs.existsSync(absPath)) {
    return { file: absPath, previousVersion: null, nextVersion: targetVersion, changed: false, skipped: true };
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const escapedName = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pkgRe = new RegExp(
    `(\\[\\[package\\]\\]\\r?\\nname = "${escapedName}"\\r?\\nversion = ")([^"]*)(")`,
    "m"
  );
  const match = pkgRe.exec(raw);
  if (!match) {
    throw new Error(`Cargo.lock 未找到 package "${packageName}" 的 version 条目: ${absPath}`);
  }
  const previousVersion = match[2];
  const nextRaw = raw.replace(pkgRe, `$1${targetVersion}$3`);
  const changed = writeIfChanged(absPath, raw, nextRaw, dryRun);
  return { file: absPath, previousVersion, nextVersion: targetVersion, changed, skipped: false };
}

function updateChangelogHeading(absPath, targetVersion, date, explicitDate, dryRun) {
  if (!fs.existsSync(absPath)) {
    return { file: absPath, changed: false, action: "missing", skipped: true };
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const escapedVer = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headingRe = new RegExp(`^## \\[${escapedVer}\\](.*)$`);
  const anyHeadingRe = /^## \[/;

  let matchedIndex = -1;
  let firstHeadingIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (firstHeadingIndex === -1 && anyHeadingRe.test(lines[i])) {
      firstHeadingIndex = i;
    }
    if (matchedIndex === -1 && headingRe.test(lines[i])) {
      matchedIndex = i;
    }
  }

  let action = "unchanged";
  if (matchedIndex !== -1) {
    const rest = headingRe.exec(lines[matchedIndex])[1] ?? "";
    const datePrefixMatch = /^(\s+-\s+)(\d{4}-\d{2}-\d{2})(.*)$/.exec(rest);
    if (datePrefixMatch) {
      if (explicitDate && datePrefixMatch[2] !== date) {
        lines[matchedIndex] = `## [${targetVersion}] - ${date}${datePrefixMatch[3]}`;
        action = "updated_date";
      }
    } else {
      lines[matchedIndex] = `## [${targetVersion}] - ${date}${rest}`;
      action = "added_date";
    }
  } else {
    const entryLines = [`## [${targetVersion}] - ${date}`, "", "### Changed", `- Release ${targetVersion}.`, ""];
    if (firstHeadingIndex !== -1) {
      lines.splice(firstHeadingIndex, 0, ...entryLines);
    } else {
      if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines.push("");
      }
      lines.push(...entryLines);
    }
    action = "inserted_section";
  }

  const nextRaw = lines.join(eol);
  const changed = writeIfChanged(absPath, raw, nextRaw, dryRun);
  return { file: absPath, changed, action, skipped: false };
}

/**
 * 同步递增三端版本（root / desktop / equaxis-native 及其 lockfile）并维护 CHANGELOG.md 日期标题。
 *
 * @param {{ repoRoot?: string; version: string; date?: string; explicitDate?: boolean; dryRun?: boolean; updateChangelog?: boolean }} options
 */
export function bumpRepositoryVersion(options) {
  const repoRoot = path.resolve(options?.repoRoot ?? defaultRepoRoot);
  const parsed = parseStrictBumpVersion(options?.version);
  const date = validateIsoDate(options?.date);
  const explicitDate = options?.explicitDate !== undefined ? Boolean(options.explicitDate) : options?.date !== undefined;
  const dryRun = Boolean(options?.dryRun);
  const updateChangelog = options?.updateChangelog !== false;

  const updates = [
    updatePackageJsonVersion(path.join(repoRoot, "package.json"), parsed.version, dryRun),
    updatePackageLockVersion(path.join(repoRoot, "package-lock.json"), parsed.version, dryRun),
    updatePackageJsonVersion(path.join(repoRoot, "desktop", "package.json"), parsed.version, dryRun),
    updatePackageLockVersion(path.join(repoRoot, "desktop", "package-lock.json"), parsed.version, dryRun),
    updateCargoTomlVersion(path.join(repoRoot, "crates", "equaxis-native", "Cargo.toml"), parsed.version, dryRun),
    updateCargoLockVersion(
      path.join(repoRoot, "crates", "equaxis-native", "Cargo.lock"),
      "equaxis-native",
      parsed.version,
      dryRun
    )
  ];

  const changelog = updateChangelog
    ? updateChangelogHeading(path.join(repoRoot, "CHANGELOG.md"), parsed.version, date, explicitDate, dryRun)
    : { file: path.join(repoRoot, "CHANGELOG.md"), changed: false, action: "disabled", skipped: true };

  return {
    ok: true,
    version: parsed.version,
    date,
    dryRun,
    repoRoot,
    updates: updates.map((item) => ({
      ...item,
      relPath: path.relative(repoRoot, item.file).replace(/\\/g, "/")
    })),
    changelog: {
      ...changelog,
      relPath: path.relative(repoRoot, changelog.file).replace(/\\/g, "/")
    }
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    // catch-ok: realpath 解析失败时回退至 URL 对比判断入口。
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  try {
    const cli = parseBumpVersionArgs(process.argv.slice(2));
    const report = bumpRepositoryVersion(cli);
    if (cli.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const modeLabel = report.dryRun ? "演练 (dry-run)" : "完成";
      console.log(`release:bump ${modeLabel} -> ${report.version} (${report.date})`);
      for (const item of report.updates) {
        const status = item.skipped ? "跳过(缺失)" : item.changed ? `${item.previousVersion} -> ${item.nextVersion}` : "无变化";
        console.log(`  - ${item.relPath}: ${status}`);
      }
      console.log(`  - ${report.changelog.relPath}: ${report.changelog.action}${report.changelog.changed ? " (已修改)" : ""}`);
    }
  } catch (err) {
    console.error(`release:bump FAILED - ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
