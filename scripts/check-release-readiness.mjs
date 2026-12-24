#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const BRAND_THEMES = Object.freeze(["obsidian", "celadon", "atelier"]);

export const LEGACY_DESIGN_DOC_ACCENTS = Object.freeze({
  obsidian: "#7DCFB6",
  celadon: "#2E6485",
  atelier: "#A8411D"
});

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const FORBIDDEN_PACKAGE_PROBES = Object.freeze([
  { id: "snake", samplePath: "snake/index.html", label: "snake/ 实验目录" },
  { id: "docs_history", samplePath: "docs/history/legacy-note.md", label: "docs/history 历史归档" },
  { id: "scratch", samplePath: "scratch/temp-output.txt", label: "scratch/ 临时目录" },
  { id: "pi_runtime", samplePath: ".pi/runtime/events.jsonl", label: ".pi/runtime/ 运行态目录" },
  { id: "pi_auth", samplePath: ".pi/auth.json", label: ".pi/auth.json 本地凭据" },
  { id: "local_log", samplePath: "debug.log", label: "*.log 本地日志" },
  { id: "local_tgz", samplePath: "equaxis-agent-local.tgz", label: "*.tgz 打包残留" },
  { id: "local_env", samplePath: ".env", label: ".env 环境变量文件" }
]);

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { exists: false, text: "", error: `File not found: ${filePath}` };
    }
    const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return { exists: true, text, error: null };
  } catch (err) {
    return {
      exists: false,
      text: "",
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function parseJsonVersion(filePath) {
  const res = readTextSafe(filePath);
  if (!res.exists) {
    return { version: null, parsed: null, ok: false, error: res.error };
  }
  try {
    const parsed = JSON.parse(res.text);
    const version = typeof parsed?.version === "string" ? parsed.version.trim() : "";
    if (!version || !SEMVER_RE.test(version)) {
      return {
        version: version || null,
        parsed,
        ok: false,
        error: `Invalid or missing SemVer version in ${path.basename(filePath)}: ${JSON.stringify(parsed?.version)}`
      };
    }
    return { version, parsed, ok: true, error: null };
  } catch (err) {
    return {
      version: null,
      parsed: null,
      ok: false,
      error: `Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function parseCargoPackageVersion(filePath) {
  const res = readTextSafe(filePath);
  if (!res.exists) {
    return { version: null, ok: false, error: res.error };
  }
  const lines = res.text.split(/\r?\n/);
  let inPackageSection = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      inPackageSection = sectionMatch[1].trim() === "package";
      continue;
    }
    if (!inPackageSection) continue;
    const verMatch = /^version\s*=\s*(["'])([^"']+)\1/.exec(line);
    if (verMatch) {
      const version = verMatch[2].trim();
      if (!SEMVER_RE.test(version)) {
        return { version, ok: false, error: `Invalid SemVer in Cargo.toml [package]: ${version}` };
      }
      return { version, ok: true, error: null };
    }
  }
  return { version: null, ok: false, error: "Missing [package] version in Cargo.toml" };
}

function parseChangelogTopVersion(filePath) {
  const res = readTextSafe(filePath);
  if (!res.exists) {
    return { version: null, heading: null, ok: false, error: res.error };
  }
  const match = /^##\s+\[([^\]\r\n]+)\][^\r\n]*/m.exec(res.text);
  if (!match) {
    return { version: null, heading: null, ok: false, error: "Missing top '## [x.y.z]' heading in CHANGELOG.md" };
  }
  const rawVersion = match[1].trim().replace(/^v/i, "");
  const heading = match[0].trim();
  if (!SEMVER_RE.test(rawVersion)) {
    return {
      version: rawVersion || null,
      heading,
      ok: false,
      error: `Top CHANGELOG.md heading is not a valid SemVer release: ${heading}`
    };
  }
  return { version: rawVersion, heading, ok: true, error: null };
}

/**
 * 校验四处版本号严格对齐（package.json、desktop/package.json、crates/equaxis-native/Cargo.toml、CHANGELOG.md 顶条）。
 *
 * @param {string} repoRoot
 */
export function checkVersionAlignment(repoRoot = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const rootPkgPath = path.join(resolvedRoot, "package.json");
  const desktopPkgPath = path.join(resolvedRoot, "desktop", "package.json");
  const cargoPath = path.join(resolvedRoot, "crates", "equaxis-native", "Cargo.toml");
  const changelogPath = path.join(resolvedRoot, "CHANGELOG.md");

  const rootPkg = parseJsonVersion(rootPkgPath);
  const desktopPkg = parseJsonVersion(desktopPkgPath);
  const nativeCargo = parseCargoPackageVersion(cargoPath);
  const changelogTop = parseChangelogTopVersion(changelogPath);

  const sources = {
    rootPackage: {
      file: "package.json",
      version: rootPkg.version,
      ok: rootPkg.ok,
      error: rootPkg.error
    },
    desktopPackage: {
      file: "desktop/package.json",
      version: desktopPkg.version,
      ok: desktopPkg.ok,
      error: desktopPkg.error
    },
    nativeCargo: {
      file: "crates/equaxis-native/Cargo.toml",
      version: nativeCargo.version,
      ok: nativeCargo.ok,
      error: nativeCargo.error
    },
    changelogTop: {
      file: "CHANGELOG.md",
      version: changelogTop.version,
      heading: changelogTop.heading,
      ok: changelogTop.ok,
      error: changelogTop.error
    }
  };

  const expectedVersion =
    rootPkg.version ?? desktopPkg.version ?? nativeCargo.version ?? changelogTop.version ?? null;
  const drifts = [];
  const seenVersions = new Set();

  for (const [key, item] of Object.entries(sources)) {
    if (item.version) seenVersions.add(item.version);
    if (!item.ok) {
      drifts.push({
        source: key,
        file: item.file,
        expected: expectedVersion,
        actual: item.version,
        reason: item.error ?? "invalid_version"
      });
    } else if (expectedVersion && item.version !== expectedVersion) {
      drifts.push({
        source: key,
        file: item.file,
        expected: expectedVersion,
        actual: item.version,
        reason: `Version mismatch: expected ${expectedVersion}, got ${item.version}`
      });
    }
  }

  const uniqueVersions = [...seenVersions].sort();
  const aligned =
    expectedVersion !== null &&
    drifts.length === 0 &&
    uniqueVersions.length === 1;

  return {
    ok: aligned,
    aligned,
    expectedVersion,
    uniqueVersions,
    sources,
    drifts,
    _rootPkgParsed: rootPkg.parsed
  };
}

/**
 * 轻量状态机提取顶层 CSS 规则块（跳过注释与字符串字面量，并过滤 `@media`/`@keyframes` 嵌套块），
 * 确保准确识别主题根块中的 `--accent-primary` 声明而不被注释或子选择器污染。
 */
function parseTopLevelCssRules(cssText) {
  const rules = [];
  let i = 0;
  const len = cssText.length;
  let quote = null;
  let depth = 0;
  let headerStart = 0;
  let currentSelector = "";
  let bodyStart = -1;

  while (i < len) {
    const ch = cssText[i];
    const next = cssText[i + 1];

    if (quote) {
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(cssText[i] === "*" && cssText[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) {
        currentSelector = cssText
          .slice(headerStart, i)
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .trim();
        bodyStart = i + 1;
      }
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      if (depth > 0) depth -= 1;
      if (depth === 0 && bodyStart !== -1) {
        const body = cssText.slice(bodyStart, i);
        // 仅收录非 @-rule 且不含嵌套花括号的普通规则块
        if (currentSelector && !currentSelector.startsWith("@") && !body.includes("{")) {
          rules.push({ selector: currentSelector, body });
        }
        bodyStart = -1;
        headerStart = i + 1;
      }
      i += 1;
      continue;
    }

    if (ch === ";" && depth === 0) {
      headerStart = i + 1;
    }

    i += 1;
  }

  return rules;
}

function extractAccentPrimaryFromBody(body) {
  const stripped = body.replace(/\/\*[\s\S]*?\*\//g, "");
  const match = /(?:^|[;\s])--accent-primary\s*:\s*([^;!\r\n]+)/i.exec(stripped);
  if (!match) return null;
  const rawValue = match[1].trim();
  return HEX_COLOR_RE.test(rawValue) ? rawValue.toUpperCase() : rawValue;
}

/**
 * 从 `desktop/src/renderer/styles/globals.css` 提取三套品牌主题的 `--accent-primary`。
 *
 * @param {string} cssText
 */
export function extractThemeAccentsFromDesktopCss(cssText) {
  const accents = { obsidian: null, celadon: null, atelier: null };
  const rules = parseTopLevelCssRules(String(cssText ?? ""));
  const brandRootRe =
    /^(?:html)?(?:\.(?:dark|light))?\[data-brand=["']?(obsidian|celadon|atelier)["']?\]$/i;

  for (const rule of rules) {
    const selectors = rule.selector.split(",").map((s) => s.trim());
    const accent = extractAccentPrimaryFromBody(rule.body);
    if (!accent) continue;
    for (const sel of selectors) {
      const m = brandRootRe.exec(sel);
      if (m) {
        const theme = m[1].toLowerCase();
        accents[theme] = accent;
      }
    }
  }
  return accents;
}

/**
 * 从 `src/pa-relay/pwa-styles.mjs`（源码或展开后的 CSS）提取三套品牌主题的 `--accent-primary`。
 *
 * @param {string} sourceText
 */
export function extractThemeAccentsFromPwaStyles(sourceText) {
  const text = String(sourceText ?? "");
  const backtickBlocks = [...text.matchAll(/`([\s\S]*?)`/g)].map((m) => m[1]);
  const cssSlice =
    backtickBlocks.find((blk) => blk.includes("--accent-primary")) ??
    backtickBlocks[0] ??
    text;

  const accents = { obsidian: null, celadon: null, atelier: null };
  const rules = parseTopLevelCssRules(cssSlice);
  const themeRootRe = /^\[data-theme=["']?(obsidian|celadon|atelier)["']?\]$/i;

  for (const rule of rules) {
    const selectors = rule.selector.split(",").map((s) => s.trim());
    const accent = extractAccentPrimaryFromBody(rule.body);
    if (!accent) continue;
    for (const sel of selectors) {
      const m = themeRootRe.exec(sel);
      if (m) {
        const theme = m[1].toLowerCase();
        accents[theme] = accent;
      }
    }
  }
  return accents;
}

/**
 * 校验 Desktop (`globals.css`) 与 PA PWA (`src/pa-relay/pwa-styles.mjs`) 三套品牌主题主强调色基线同步。
 *
 * @param {string} repoRoot
 */
export function checkThemeBaselineSync(repoRoot = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const desktopRel = "desktop/src/renderer/styles/globals.css";
  const pwaRel = "src/pa-relay/pwa-styles.mjs";
  const desktopRes = readTextSafe(path.join(resolvedRoot, desktopRel));
  const pwaRes = readTextSafe(path.join(resolvedRoot, pwaRel));

  const missing = [];
  if (!desktopRes.exists) {
    missing.push({ target: "desktop", file: desktopRel, reason: desktopRes.error });
  }
  if (!pwaRes.exists) {
    missing.push({ target: "pwa", file: pwaRel, reason: pwaRes.error });
  }

  const desktopAccents = desktopRes.exists
    ? extractThemeAccentsFromDesktopCss(desktopRes.text)
    : { obsidian: null, celadon: null, atelier: null };
  const pwaAccents = pwaRes.exists
    ? extractThemeAccentsFromPwaStyles(pwaRes.text)
    : { obsidian: null, celadon: null, atelier: null };

  const drifts = [];
  for (const theme of BRAND_THEMES) {
    const desktopVal = desktopAccents[theme];
    const pwaVal = pwaAccents[theme];
    if (!desktopVal) {
      missing.push({
        target: "desktop",
        file: desktopRel,
        theme,
        reason: `Missing --accent-primary for brand theme "${theme}"`
      });
    }
    if (!pwaVal) {
      missing.push({
        target: "pwa",
        file: pwaRel,
        theme,
        reason: `Missing --accent-primary for PWA theme "${theme}"`
      });
    }
    if (desktopVal && pwaVal && desktopVal !== pwaVal) {
      drifts.push({
        theme,
        desktop: desktopVal,
        pwa: pwaVal,
        legacyBaseline: LEGACY_DESIGN_DOC_ACCENTS[theme],
        reason: `Theme "${theme}" --accent-primary drift: desktop=${desktopVal} vs pwa=${pwaVal}`
      });
    }
  }

  return {
    ok: missing.length === 0 && drifts.length === 0,
    aligned: missing.length === 0 && drifts.length === 0,
    desktopFile: desktopRel,
    pwaFile: pwaRel,
    desktopAccents,
    pwaAccents,
    drifts,
    missing
  };
}

function globSegmentToRegex(pattern) {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 3;
      } else {
        out += ".*";
        i += 2;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return new RegExp(`^${out}$`);
}

function matchesNpmPattern(rawPattern, sampleRelPath) {
  const normPath = sampleRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const rawTrimmed = rawPattern.trim().replace(/\\/g, "/");
  if (!rawTrimmed) return false;
  if (rawTrimmed === "." || rawTrimmed === "./" || rawTrimmed === "/") {
    return normPath.length > 0;
  }
  const trimmed = rawTrimmed.replace(/^\.\//, "").replace(/^\/+/, "");
  if (!trimmed) return false;

  if (trimmed.endsWith("/")) {
    const dirPrefix = trimmed.slice(0, -1);
    if (!dirPrefix.includes("*") && !dirPrefix.includes("?")) {
      return normPath === dirPrefix || normPath.startsWith(`${dirPrefix}/`);
    }
    const dirRe = globSegmentToRegex(`${dirPrefix}/**`);
    return dirRe.test(normPath);
  }

  if (!trimmed.includes("*") && !trimmed.includes("?")) {
    return normPath === trimmed || normPath.startsWith(`${trimmed}/`);
  }

  const exactRe = globSegmentToRegex(trimmed);
  if (exactRe.test(normPath)) return true;

  // 若无路径分隔符（如 `*.log`），npm/npmignore 规则也匹配任意层级的basename
  if (!trimmed.includes("/")) {
    const baseRe = globSegmentToRegex(`**/${trimmed}`);
    if (baseRe.test(normPath)) return true;
  }
  return false;
}

/**
 * 模拟 `package.json#files`（正向白名单 + `!` 否定排除）判定给定相对路径是否会被打入 npm 包。
 *
 * @param {unknown} filesField
 * @param {string} sampleRelPath
 */
export function isPathIncludedByPackageFiles(filesField, sampleRelPath) {
  if (!Array.isArray(filesField) || filesField.length === 0) {
    // 无 `files` 白名单时，npm 默认打包整个目录（高风险泄漏）
    return true;
  }
  let included = false;
  for (const rawEntry of filesField) {
    if (typeof rawEntry !== "string") continue;
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.startsWith("!")) {
      const negPattern = entry.slice(1).trim();
      if (negPattern && matchesNpmPattern(negPattern, sampleRelPath)) {
        included = false;
      }
    } else if (matchesNpmPattern(entry, sampleRelPath)) {
      included = true;
    }
  }
  return included;
}

function parseNpmIgnoreRules(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function isPathExcludedByNpmIgnore(rules, sampleRelPath) {
  let excluded = false;
  for (const rule of rules) {
    if (rule.startsWith("!")) {
      const neg = rule.slice(1).trim();
      if (neg && matchesNpmPattern(neg, sampleRelPath)) {
        excluded = false;
      }
    } else if (matchesNpmPattern(rule, sampleRelPath)) {
      excluded = true;
    }
  }
  return excluded;
}

function parseReadmePublicChannels(readmeText, sourceVersion) {
  const text = String(readmeText ?? "");
  const npmMatch =
    /Published\s+npm[^|\r\n]*\|\s*\*{0,2}`?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`?\*{0,2}/i.exec(text) ||
    /currently\s+published\s+package:\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i.exec(text);
  const githubPreMatch =
    /GitHub\s+Public\s+Pre-?release[^|\r\n]*\|\s*\*{0,2}`?(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`?\*{0,2}/i.exec(
      text
    );
  const badgeMatch =
    /img\.shields\.io\/badge\/version-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-/i.exec(text);

  const npmPublishedVersion = npmMatch ? npmMatch[1].trim() : null;
  const githubReleaseTag = githubPreMatch ? githubPreMatch[1].trim() : null;
  const readmeBadgeVersion = badgeMatch ? badgeMatch[1].trim() : null;

  const normalizedGithubVersion = githubReleaseTag ? githubReleaseTag.replace(/^v/i, "") : null;
  const npmLagging = Boolean(sourceVersion && npmPublishedVersion && npmPublishedVersion !== sourceVersion);
  const githubLagging = Boolean(
    sourceVersion && normalizedGithubVersion && normalizedGithubVersion !== sourceVersion
  );
  const hasChannelDisclosure = Boolean(npmPublishedVersion || githubReleaseTag);

  return {
    hasChannelDisclosure,
    readmeBadgeVersion,
    npmPublishedVersion,
    githubReleaseTag,
    npmLagging,
    githubLagging,
    hasPublicChannelLag: npmLagging || githubLagging
  };
}

/**
 * 校验分发卫生（`package.json#files`、`.npmignore`、本地临时/实验目录与 `README.md` 公开渠道版本滞后提醒）。
 *
 * @param {string} repoRoot
 * @param {{ expectedVersion?: string | null; rootPkgParsed?: Record<string, unknown> | null }} [context]
 */
export function checkDistributionHygiene(repoRoot = DEFAULT_ROOT, context = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  let rootPkg = context.rootPkgParsed ?? null;
  if (!rootPkg) {
    const parsed = parseJsonVersion(path.join(resolvedRoot, "package.json"));
    rootPkg = parsed.parsed;
  }

  const filesField = Array.isArray(rootPkg?.files) ? rootPkg.files : null;
  const hasFilesAllowlist = Boolean(filesField && filesField.length > 0);
  const npmIgnoreRes = readTextSafe(path.join(resolvedRoot, ".npmignore"));
  const npmIgnoreRules = npmIgnoreRes.exists ? parseNpmIgnoreRules(npmIgnoreRes.text) : [];

  const leakedFromPackageFiles = [];
  const missingInNpmIgnore = [];

  for (const probe of FORBIDDEN_PACKAGE_PROBES) {
    const includedByFiles = isPathIncludedByPackageFiles(filesField, probe.samplePath);
    const excludedByNpmIgnore = isPathExcludedByNpmIgnore(npmIgnoreRules, probe.samplePath);
    if (includedByFiles && !excludedByNpmIgnore) {
      leakedFromPackageFiles.push({
        id: probe.id,
        samplePath: probe.samplePath,
        label: probe.label,
        reason: `package.json#files includes "${probe.samplePath}" and .npmignore does not exclude it`
      });
    } else if (includedByFiles && hasFilesAllowlist) {
      // 即使 .npmignore 排除，若 package.json#files 显式放行敏感路径仍视为白名单配置缺陷
      leakedFromPackageFiles.push({
        id: probe.id,
        samplePath: probe.samplePath,
        label: probe.label,
        reason: `package.json#files allowlist does not exclude "${probe.samplePath}"`
      });
    }
    if (!excludedByNpmIgnore && ["snake", "docs_history", "scratch", "local_log", "local_tgz", "pi_runtime"].includes(probe.id)) {
      missingInNpmIgnore.push({
        id: probe.id,
        samplePath: probe.samplePath,
        label: probe.label,
        protectedByFilesAllowlist: !includedByFiles
      });
    }
  }

  const workspaceClutterPresent = [];
  for (const dirName of ["snake", "scratch"]) {
    if (fs.existsSync(path.join(resolvedRoot, dirName))) {
      workspaceClutterPresent.push(dirName);
    }
  }

  const readmeRes = readTextSafe(path.join(resolvedRoot, "README.md"));
  const sourceVersion = context.expectedVersion ?? (typeof rootPkg?.version === "string" ? rootPkg.version : null);
  const publicChannels = readmeRes.exists
    ? parseReadmePublicChannels(readmeRes.text, sourceVersion)
    : {
        hasChannelDisclosure: false,
        readmeBadgeVersion: null,
        npmPublishedVersion: null,
        githubReleaseTag: null,
        npmLagging: false,
        githubLagging: false,
        hasPublicChannelLag: false
      };

  const ok = hasFilesAllowlist && leakedFromPackageFiles.length === 0;
  return {
    ok,
    hasFilesAllowlist,
    hasNpmIgnore: npmIgnoreRes.exists,
    leakedFromPackageFiles,
    missingInNpmIgnore,
    workspaceClutterPresent,
    readmeExists: readmeRes.exists,
    publicChannels
  };
}

/**
 * 综合检查发布就绪度：四处版本对齐 + 跨端主题色同步 + 分发卫生 + README 公开渠道发布清单。
 *
 * 阻断策略：
 * - 四处版本号不一致或缺失：始终阻断（`ok = false`）；
 * - `package.json#files` 缺失或放行敏感/临时目录（`snake/`、`docs/history`、`scratch`、`*.log`、`*.tgz` 等）：始终阻断；
 * - 跨端主题色文件/令牌缺失：始终阻断；
 * - 跨端主题色值漂移：默认开发态如实标出 `themeSync.ok = false` 与详细 `drifts` 告警但不误阻断，
 *   启用 `strict: true` 或 `strictThemeSync: true` 时硬阻断（`ok = false`）；
 * - README 公开渠道滞后与 `.npmignore` 纵深补齐建议：输出清晰可执行发布清单，不误阻断开发态。
 *
 * @param {{
 *   repoRoot?: string;
 *   strict?: boolean;
 *   strictThemeSync?: boolean;
 * }} [options]
 */
export function checkReleaseReadiness({
  repoRoot = DEFAULT_ROOT,
  strict = false,
  strictThemeSync = false
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const enforceThemeSync = Boolean(strict || strictThemeSync);

  const versionResult = checkVersionAlignment(resolvedRoot);
  const { _rootPkgParsed, ...versionAlignment } = versionResult;
  const themeSync = checkThemeBaselineSync(resolvedRoot);
  const distributionHygiene = checkDistributionHygiene(resolvedRoot, {
    expectedVersion: versionAlignment.expectedVersion,
    rootPkgParsed: _rootPkgParsed
  });

  const blockers = [];
  const warnings = [];
  const releaseChecklist = [];

  // 1. 版本对齐检查
  if (!versionAlignment.ok) {
    for (const drift of versionAlignment.drifts) {
      blockers.push({
        code: "VERSION_DRIFT",
        file: drift.file,
        message: `[version] ${drift.file}: ${drift.reason}`
      });
    }
    releaseChecklist.push(
      `运行 npm run release:bump -- ${versionAlignment.expectedVersion ?? "<x.y.z>"} 对齐 package.json、desktop/package.json、crates/equaxis-native/Cargo.toml 与 CHANGELOG.md 顶条。`
    );
  }

  // 2. 跨端主题基线同步检查
  if (themeSync.missing.length > 0) {
    for (const item of themeSync.missing) {
      blockers.push({
        code: "THEME_TOKEN_MISSING",
        file: item.file,
        message: `[theme-sync] ${item.file}: ${item.reason}`
      });
    }
  }
  if (themeSync.drifts.length > 0) {
    for (const drift of themeSync.drifts) {
      const entry = {
        code: "THEME_ACCENT_DRIFT",
        theme: drift.theme,
        desktop: drift.desktop,
        pwa: drift.pwa,
        message: `[theme-sync] ${drift.reason}`
      };
      if (enforceThemeSync) {
        blockers.push(entry);
      } else {
        warnings.push(entry);
      }
    }
    const accentPairs = themeSync.drifts
      .map((d) => `${d.theme}: desktop ${d.desktop} vs pwa ${d.pwa}`)
      .join(" | ");
    releaseChecklist.push(
      `同步跨端主题主强调色基线（${accentPairs}）：在解除字体 WIP 锁定后统一对齐 src/pa-relay/pwa-styles.mjs、mobile/lib/theme/equaxis_theme.dart 与 docs/engineering/DESIGN_SYSTEM.md，并以 --strict 复验。`
    );
  }

  // 3. 分发卫生检查
  if (!distributionHygiene.hasFilesAllowlist) {
    blockers.push({
      code: "PACKAGE_FILES_ALLOWLIST_MISSING",
      file: "package.json",
      message: "[dist-hygiene] package.json 缺少非空 files 白名单，存在整仓误打包风险。"
    });
  }
  for (const leak of distributionHygiene.leakedFromPackageFiles) {
    blockers.push({
      code: "PACKAGE_FILES_LEAK",
      file: "package.json",
      samplePath: leak.samplePath,
      message: `[dist-hygiene] ${leak.label} 未被排除出发布白名单：${leak.reason}`
    });
  }
  if (distributionHygiene.missingInNpmIgnore.length > 0) {
    const names = distributionHygiene.missingInNpmIgnore.map((m) => m.id).join(", ");
    warnings.push({
      code: "NPMIGNORE_DEFENSE_IN_DEPTH",
      file: ".npmignore",
      items: distributionHygiene.missingInNpmIgnore,
      message: `[dist-hygiene] .npmignore 建议显式补充排除项（${names}）以与 package.json#files 构成双层防线。`
    });
    releaseChecklist.push(
      `发版前在 .npmignore 补全显式防御规则（${names}）并执行 npm pack --dry-run 核验零实验/临时目录混入。`
    );
  }
  if (distributionHygiene.workspaceClutterPresent.length > 0) {
    warnings.push({
      code: "WORKSPACE_CLUTTER_PRESENT",
      dirs: distributionHygiene.workspaceClutterPresent,
      message: `[dist-hygiene] 工作区根目录存在本地实验/临时目录：${distributionHygiene.workspaceClutterPresent.join(", ")}（当前已受 package.json#files 白名单隔离，打 tag 前建议清理）。`
    });
  }

  // 4. README 公开渠道滞后提醒（永不误阻断开发态）
  const pc = distributionHygiene.publicChannels;
  if (pc.npmLagging) {
    warnings.push({
      code: "PUBLIC_NPM_CHANNEL_LAG",
      published: pc.npmPublishedVersion,
      source: versionAlignment.expectedVersion,
      message: `[release-channel] README.md 显示 npm 公开版本 (${pc.npmPublishedVersion}) 滞后于源码版本 (${versionAlignment.expectedVersion})。`
    });
    releaseChecklist.push(
      `完成 npm 正式版发布（当前公开 ${pc.npmPublishedVersion} -> 目标 ${versionAlignment.expectedVersion}），并在发版后同步更新 README.md / README.zh-CN.md 渠道版本表。`
    );
  }
  if (pc.githubLagging) {
    warnings.push({
      code: "PUBLIC_GITHUB_RELEASE_LAG",
      published: pc.githubReleaseTag,
      source: versionAlignment.expectedVersion ? `v${versionAlignment.expectedVersion}` : null,
      message: `[release-channel] README.md 显示 GitHub 公开预发布版本 (${pc.githubReleaseTag}) 滞后于源码版本 (v${versionAlignment.expectedVersion})。`
    });
    releaseChecklist.push(
      `推送正式发布标签 v${versionAlignment.expectedVersion}，完成签名产物与 SHA256SUMS.txt 校验后发布 GitHub Release（替代 ${pc.githubReleaseTag}）。`
    );
  }
  if (distributionHygiene.readmeExists && !pc.hasChannelDisclosure) {
    warnings.push({
      code: "README_CHANNEL_DISCLOSURE_MISSING",
      file: "README.md",
      message: "[release-channel] README.md 未检测到公开渠道版本说明表，建议明确标注源码版、npm 公开版与 GitHub Release 状态。"
    });
  }

  if (releaseChecklist.length === 0) {
    releaseChecklist.push(
      `版本号 (${versionAlignment.expectedVersion})、跨端主题色与分发白名单全部就绪，可直接执行 npm run verify && npm pack --dry-run 进入发版流程。`
    );
  }

  const ok = blockers.length === 0;
  return {
    ok,
    mode: enforceThemeSync ? "strict" : "default",
    repoRoot: resolvedRoot,
    versionAlignment,
    themeSync,
    distributionHygiene,
    blockers,
    warnings,
    releaseChecklist
  };
}

/**
 * 解析命令行参数：`[--json] [--strict] [--strict-theme-sync] [--root <dir>]`。
 *
 * @param {string[]} [argv]
 */
export function parseReleaseReadinessArgs(argv = []) {
  let repoRoot = DEFAULT_ROOT;
  let json = false;
  let strict = false;
  let strictThemeSync = false;

  const takeValue = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") {
      json = true;
    } else if (token === "--strict") {
      strict = true;
    } else if (token === "--strict-theme-sync") {
      strictThemeSync = true;
    } else if (token === "--root" || token.startsWith("--root=")) {
      const raw = token.includes("=") ? token.slice("--root=".length) : takeValue(i, "--root");
      if (!token.includes("=")) i += 1;
      if (!raw.trim()) throw new Error("--root 不能为空");
      repoRoot = path.resolve(raw);
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  return { repoRoot, json, strict, strictThemeSync };
}

function formatTextReport(report) {
  const lines = [];
  const ver = report.versionAlignment;
  const theme = report.themeSync;
  const dist = report.distributionHygiene;

  lines.push(
    `release-readiness (${report.mode}): ${report.ok ? "OK" : "FAILED"} (blockers=${report.blockers.length}, warnings=${report.warnings.length})`
  );
  lines.push(
    `  versions: ${ver.aligned ? "ALIGNED" : "DRIFT"} (${ver.expectedVersion ?? "unknown"})`
  );
  lines.push(
    `  theme-sync: ${theme.ok ? "ALIGNED" : `DRIFT (${theme.drifts.length} mismatch, ${theme.missing.length} missing)`}`
  );
  lines.push(
    `  dist-hygiene: ${dist.ok ? "OK" : `LEAK (${dist.leakedFromPackageFiles.length})`} (filesAllowlist=${dist.hasFilesAllowlist}, npmignore=${dist.hasNpmIgnore})`
  );

  if (dist.publicChannels.hasPublicChannelLag) {
    lines.push(
      `  public-channels: npm=${dist.publicChannels.npmPublishedVersion ?? "n/a"}, github=${dist.publicChannels.githubReleaseTag ?? "n/a"} vs source=${ver.expectedVersion ?? "n/a"}`
    );
  }

  for (const b of report.blockers) {
    lines.push(`  [BLOCKER] ${b.message}`);
  }
  for (const w of report.warnings) {
    lines.push(`  [WARN] ${w.message}`);
  }
  if (report.releaseChecklist.length > 0) {
    lines.push("  release-checklist:");
    for (const [idx, item] of report.releaseChecklist.entries()) {
      lines.push(`    ${idx + 1}. ${item}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    // catch-ok: realpathSync 在符号链接或虚拟路径不存在时回退至 URL 精确比对
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

function runCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseReleaseReadinessArgs(argv);
  } catch (err) {
    process.stderr.write(
      `[release-readiness] 参数错误：${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
    return;
  }

  const report = checkReleaseReadiness(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const stream = report.ok ? process.stdout : process.stderr;
    stream.write(formatTextReport(report));
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (isEntrypoint) {
  runCli();
}
