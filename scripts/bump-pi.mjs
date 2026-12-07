#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isValidVersionRange, loadExtensionContractManifest, satisfiesVersion } from "../src/extension-compat.mjs";
import {
  PI_ALIGNED_PACKAGES,
  assertPiPackageVersions,
  isExactSemver
} from "./check-pi-versions.mjs";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const SEMVER_PARTS_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const INLINE_SEMVER_PATTERN =
  "(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const PKG_CHAIN_PATTERN =
  "`?(?:@earendil-works\\/)?pi-(?:coding-agent|ai|tui)`?(?:\\s*(?:\\/|、|及配套)\\s*`?(?:@earendil-works\\/)?pi-(?:coding-agent|ai|tui)`?)*";
const DOC_BADGE_RE = new RegExp(`(pi%20kernel-)${INLINE_SEMVER_PATTERN}(-[0-9A-Za-z]+)`, "gi");
const DOC_HTML_CODE_RE = new RegExp(
  `(<code>(?:@earendil-works\\/)?pi-(?:coding-agent|ai|tui)<\\/code>\\s*<code>)${INLINE_SEMVER_PATTERN}(<\\/code>)`,
  "g"
);
const DOC_PKG_VERSION_RE = new RegExp(`(${PKG_CHAIN_PATTERN}\\s+\`?)${INLINE_SEMVER_PATTERN}(\`?)`, "g");
const DOC_CURRENT_PAREN_RE = new RegExp(`((?:当前|currently)\\s*\`?)${INLINE_SEMVER_PATTERN}(\`?)`, "gi");
const DOC_PI_MENTION_RE = new RegExp(`(\\bPi(?:\\s+内核|\\s+核心内核|\\s+kernel)?\\s+\`?)${INLINE_SEMVER_PATTERN}(\`?)`, "gi");

/**
 * 解析命令行参数，支持位置版本号与常见选项标志。
 *
 * @param {string[]} [argv]
 */
export function parseBumpPiArgs(argv = []) {
  let targetVersion = null;
  let check = false;
  let dryRun = false;
  let noInstall = false;
  let verify = false;
  let allowOutOfRange = false;
  let json = false;
  let projectRoot = defaultProjectRoot;
  let registryUrl = DEFAULT_REGISTRY_URL;

  const takeValue = (flag, index) => {
    const val = argv[index + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-install") {
      noInstall = true;
    } else if (arg === "--verify") {
      verify = true;
    } else if (arg === "--allow-out-of-range") {
      allowOutOfRange = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--to") {
      targetVersion = takeValue("--to", i);
      i += 1;
    } else if (arg.startsWith("--to=")) {
      const val = arg.slice("--to=".length).trim();
      if (!val) throw new Error("Missing value for --to");
      targetVersion = val;
    } else if (arg === "--root") {
      projectRoot = path.resolve(takeValue("--root", i));
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (!val) throw new Error("Missing value for --root");
      projectRoot = path.resolve(val);
    } else if (arg === "--registry") {
      registryUrl = takeValue("--registry", i);
      i += 1;
    } else if (arg.startsWith("--registry=")) {
      const val = arg.slice("--registry=".length).trim();
      if (!val) throw new Error("Missing value for --registry");
      registryUrl = val;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else if (targetVersion === null) {
      targetVersion = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return { targetVersion, check, dryRun, noInstall, verify, allowOutOfRange, json, projectRoot, registryUrl };
}

function parseSemverParts(version) {
  const match = String(version ?? "").trim().match(SEMVER_PARTS_RE);
  if (!match) {
    throw new Error(`Invalid exact SemVer version: ${JSON.stringify(version)}`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : []
  };
}

/**
 * 按 SemVer 规范比较两个精确版本号（前者大返回正数，相等返回 0，前者小返回负数）。
 *
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareSemver(left, right) {
  const a = parseSemverParts(left);
  const b = parseSemverParts(right);
  const coreDiff = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (coreDiff !== 0) return coreDiff;

  // 正式版本优先级高于同主次补丁号的预发布版本
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const limit = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < limit; i += 1) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

async function fetchJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { Accept: "application/vnd.npm.install-v1+json, application/json" }
  });
  if (!res.ok) {
    throw new Error(`Registry request failed (${res.status} ${res.statusText ?? ""}) for ${url}`.trim());
  }
  return res.json();
}

/**
 * 查询 npm registry 获取最新或指定目标版本，并校验全部 Pi 对齐子包均已发布该版本。
 *
 * @param {{ registryUrl?: string; fetchImpl?: typeof fetch; targetVersion?: string | null }} [options]
 * @returns {Promise<string>}
 */
export async function fetchLatestAlignedPiVersion(options = {}) {
  const registry = String(options.registryUrl ?? DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch API is unavailable; please use Node.js >= 22.");
  }

  let resolvedVersion = options.targetVersion ? String(options.targetVersion).trim() : "";
  if (!resolvedVersion) {
    const primaryPkg = encodeURIComponent(PI_ALIGNED_PACKAGES[0]);
    const latestMeta = await fetchJson(fetchImpl, `${registry}/${primaryPkg}/latest`);
    resolvedVersion = String(latestMeta?.version ?? "").trim();
  }

  if (!isExactSemver(resolvedVersion)) {
    throw new Error(`Resolved target Pi version must be an exact SemVer; got ${JSON.stringify(resolvedVersion)}`);
  }

  // 并行校验三包同一精确版本均已存在，防止上游半发布状态导致 lockfile 撕裂
  await Promise.all(
    PI_ALIGNED_PACKAGES.map(async (pkgName) => {
      const pkgUrl = `${registry}/${encodeURIComponent(pkgName)}/${encodeURIComponent(resolvedVersion)}`;
      const meta = await fetchJson(fetchImpl, pkgUrl);
      if (String(meta?.version ?? "").trim() !== resolvedVersion) {
        throw new Error(
          `Package ${pkgName}@${resolvedVersion} returned mismatched metadata version ${JSON.stringify(meta?.version)}`
        );
      }
    })
  );

  return resolvedVersion;
}

/**
 * 为超出旧 `piRange` 的目标 Pi 版本平滑扩展 SemVer 兼容区间。
 *
 * @param {string} range
 * @param {string} targetVersion
 * @returns {string}
 */
export function expandPiRangeForVersion(range, targetVersion) {
  const trimmed = String(range ?? "").trim();
  if (!trimmed || trimmed === "*" || satisfiesVersion(targetVersion, trimmed)) {
    return trimmed;
  }
  const parts = parseSemverParts(targetVersion);
  const core = `${parts.major}.${parts.minor}.${parts.patch}`;
  const nextUpper = parts.major > 0 ? `${parts.major + 1}.0.0` : `0.${parts.minor + 1}.0`;

  const clauses = trimmed.split("||").map((part) => part.trim()).filter(Boolean);
  if (clauses.length > 0) {
    const lastClause = clauses[clauses.length - 1];
    const upperMatch = /^(.*?\s+)<(\d+\.\d+\.\d+)$/.exec(lastClause);
    if (upperMatch) {
      const candidateClause = `${upperMatch[1]}<${nextUpper}`;
      if (satisfiesVersion(core, candidateClause)) {
        const candidate = [...clauses.slice(0, -1), candidateClause].join(" || ");
        if (isValidVersionRange(candidate) && satisfiesVersion(core, candidate)) {
          return candidate;
        }
      }
    }
  }

  const fallback = `${clauses.join(" || ")} || >=${core} <${nextUpper}`;
  if (!isValidVersionRange(fallback) || !satisfiesVersion(core, fallback)) {
    throw new Error(`Unable to expand piRange ${JSON.stringify(range)} for target ${targetVersion}`);
  }
  return fallback;
}

function syncExtensionContractsPiRange(resolvedRoot, targetVersion, options = {}) {
  const contractsPath = path.join(resolvedRoot, ".pi", "extensions", "contracts.json");
  if (!fs.existsSync(contractsPath)) {
    return { changed: false, updatedContracts: 0, piRangeReplacements: [] };
  }

  const rawContracts = fs.readFileSync(contractsPath, "utf8");
  const eol = rawContracts.includes("\r\n") ? "\r\n" : "\n";
  const manifest = loadExtensionContractManifest(resolvedRoot, contractsPath);

  if (!options.allowOutOfRange) {
    if (manifest?.piRange && !satisfiesVersion(targetVersion, manifest.piRange)) {
      throw new Error(
        `Target Pi version ${targetVersion} violates .pi/extensions/contracts.json piRange (${manifest.piRange}); pass --allow-out-of-range to override`
      );
    }
    for (const ext of manifest?.extensions ?? []) {
      if (ext?.failureMode === "fatal" && ext?.piRange && !satisfiesVersion(targetVersion, ext.piRange)) {
        throw new Error(
          `Target Pi version ${targetVersion} violates .pi/extensions/contracts.json extension "${ext.id}" piRange (${ext.piRange}); pass --allow-out-of-range to override`
        );
      }
    }
    return { changed: false, updatedContracts: 0, piRangeReplacements: [] };
  }

  let updatedContracts = 0;
  const rangeMap = new Map();

  if (manifest?.piRange && !satisfiesVersion(targetVersion, manifest.piRange)) {
    const prev = manifest.piRange;
    const next = expandPiRangeForVersion(prev, targetVersion);
    if (next !== prev) {
      manifest.piRange = next;
      rangeMap.set(prev, next);
      updatedContracts += 1;
    }
  }

  for (const ext of manifest?.extensions ?? []) {
    if (ext?.piRange && !satisfiesVersion(targetVersion, ext.piRange)) {
      const prev = ext.piRange;
      const next = expandPiRangeForVersion(prev, targetVersion);
      if (next !== prev) {
        ext.piRange = next;
        rangeMap.set(prev, next);
        updatedContracts += 1;
      }
    }
  }

  const changed = updatedContracts > 0;
  if (changed && !options.dryRun) {
    const serialized = JSON.stringify(manifest, null, 2).replace(/\n/g, eol) + eol;
    fs.writeFileSync(contractsPath, serialized, "utf8");
  }

  return {
    changed,
    updatedContracts,
    piRangeReplacements: [...rangeMap.entries()].map(([from, to]) => ({ from, to }))
  };
}

/**
 * 在 Markdown 文档内容中精确更新 Pi 内核版本与可选 `piRange` 引用（不误伤 Equaxis/Node/Electron 版本号）。
 *
 * @param {string} content
 * @param {string} targetVersion
 * @param {{ piRangeReplacements?: Array<{ from: string; to: string }> }} [options]
 */
export function updatePiVersionInMarkdownContent(content, targetVersion, options = {}) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const piRangeReplacements = options.piRangeReplacements ?? [];
  const lines = content.split(/\r?\n/);

  const updatedLines = lines.map((line) => {
    let next = line
      .replace(DOC_BADGE_RE, `$1${targetVersion}$2`)
      .replace(DOC_HTML_CODE_RE, `$1${targetVersion}$2`)
      .replace(DOC_PKG_VERSION_RE, `$1${targetVersion}$2`)
      .replace(DOC_PI_MENTION_RE, `$1${targetVersion}$2`);

    if (/(?:@earendil-works\/)?pi-(?:coding-agent|ai|tui)|check-pi-versions/.test(next)) {
      next = next.replace(DOC_CURRENT_PAREN_RE, `$1${targetVersion}$2`);
    }

    if (piRangeReplacements.length > 0 && next.includes("piRange")) {
      for (const { from, to } of piRangeReplacements) {
        if (from && to && next.includes(from)) {
          next = next.replaceAll(from, to);
        }
      }
    }
    return next;
  });

  return updatedLines.join(eol);
}

function collectPiDocFiles(resolvedRoot) {
  const candidates = [];
  for (const rootDoc of ["README.md", "README.zh-CN.md"]) {
    const abs = path.join(resolvedRoot, rootDoc);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      candidates.push(abs);
    }
  }

  const docsDir = path.join(resolvedRoot, "docs");
  if (fs.existsSync(docsDir) && fs.statSync(docsDir).isDirectory()) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          candidates.push(full);
        }
      }
    };
    walk(docsDir);
  }
  return candidates;
}

function syncPiReferencesInDocs(resolvedRoot, targetVersion, options = {}) {
  const updatedFiles = [];
  for (const absPath of collectPiDocFiles(resolvedRoot)) {
    const raw = fs.readFileSync(absPath, "utf8");
    const next = updatePiVersionInMarkdownContent(raw, targetVersion, {
      piRangeReplacements: options.piRangeReplacements
    });
    if (next !== raw) {
      if (!options.dryRun) {
        fs.writeFileSync(absPath, next, "utf8");
      }
      updatedFiles.push(path.relative(resolvedRoot, absPath).replace(/\\/g, "/"));
    }
  }
  return updatedFiles;
}

/**
 * 检查目标版本是否满足 `.pi/extensions/contracts.json` 声明的 `piRange` 并原子改写根 `package.json`、
 * `.pi/extensions/contracts.json` 与 README/docs 中的 Pi 版本引用。
 *
 * @param {string} projectRoot
 * @param {string} targetVersion
 * @param {{ dryRun?: boolean; allowOutOfRange?: boolean }} [options]
 */
export function applyPiVersionBumpToManifest(projectRoot, targetVersion, options = {}) {
  if (!isExactSemver(targetVersion)) {
    throw new Error(`Target Pi version must be exact SemVer; got ${JSON.stringify(targetVersion)}`);
  }
  const resolvedRoot = path.resolve(projectRoot ?? defaultProjectRoot);
  const contractsResult = syncExtensionContractsPiRange(resolvedRoot, targetVersion, options);

  const pkgPath = path.join(resolvedRoot, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing package.json at ${pkgPath}`);
  }
  const rawPkg = fs.readFileSync(pkgPath, "utf8");
  const eol = rawPkg.includes("\r\n") ? "\r\n" : "\n";
  const pkgJson = JSON.parse(rawPkg.replace(/^\uFEFF/, ""));

  const updatedPackages = [];
  const previousVersions = new Set();

  for (const pkgName of PI_ALIGNED_PACKAGES) {
    let matchedSection = null;
    for (const section of DEP_SECTIONS) {
      if (pkgJson[section] && typeof pkgJson[section] === "object" && Object.hasOwn(pkgJson[section], pkgName)) {
        matchedSection = section;
        break;
      }
    }
    if (!matchedSection) {
      throw new Error(`package.json is missing required Pi package "${pkgName}"`);
    }
    const prev = pkgJson[matchedSection][pkgName];
    previousVersions.add(prev);
    if (prev !== targetVersion) {
      pkgJson[matchedSection][pkgName] = targetVersion;
      updatedPackages.push({ name: pkgName, section: matchedSection, from: prev, to: targetVersion });
    }
  }

  const currentVersion = previousVersions.size === 1 ? [...previousVersions][0] : [...previousVersions].join(", ");
  const pkgChanged = updatedPackages.length > 0;
  if (pkgChanged && !options.dryRun) {
    const serialized = JSON.stringify(pkgJson, null, 2).replace(/\n/g, eol) + eol;
    fs.writeFileSync(pkgPath, serialized, "utf8");
  }

  const updatedFiles = [];
  if (pkgChanged) updatedFiles.push("package.json");
  if (contractsResult.changed) updatedFiles.push(".pi/extensions/contracts.json");
  updatedFiles.push(
    ...syncPiReferencesInDocs(resolvedRoot, targetVersion, {
      dryRun: options.dryRun,
      piRangeReplacements: contractsResult.piRangeReplacements
    })
  );

  const changed = pkgChanged || contractsResult.changed || updatedFiles.length > 0;
  return {
    currentVersion,
    targetVersion,
    changed,
    updatedPackages,
    updatedContracts: contractsResult.updatedContracts,
    updatedFiles
  };
}

function invokeNpm(projectRoot, args) {
  const npmCli = process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)
    ? process.env.npm_execpath
    : path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!fs.existsSync(npmCli)) {
    throw new Error(`Unable to locate npm-cli.js at ${npmCli}`);
  }
  // Windows Node 24 下避免直接 spawn npm.cmd 触发 EINVAL，统一经 node.exe 执行 npm-cli.js
  const result = spawnSync(process.execPath, [npmCli, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: "inherit",
    windowsHide: true
  });
  if (result.error) {
    throw new Error(`Failed to execute npm ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} exited with code ${result.status}`);
  }
}

/**
 * 执行完整的 Pi 版本检查、清单更新、依赖安装与严格锁文件校验流程。
 *
 * @param {ReturnType<typeof parseBumpPiArgs> & { fetchImpl?: typeof fetch; installImpl?: (root: string) => void; verifyImpl?: (root: string) => void }} [options]
 */
export async function runBumpPi(options = {}) {
  const opts = { ...parseBumpPiArgs([]), ...options };
  const resolvedRoot = path.resolve(opts.projectRoot ?? defaultProjectRoot);
  const currentCheck = assertPiPackageVersions(resolvedRoot, { strictLockfile: false });
  const currentVersion = currentCheck.version;

  const targetVersion = await fetchLatestAlignedPiVersion({
    registryUrl: opts.registryUrl,
    fetchImpl: opts.fetchImpl,
    targetVersion: opts.targetVersion
  });

  const explicitTarget = Boolean(opts.targetVersion);
  const hasUpdate = explicitTarget
    ? targetVersion !== currentVersion
    : compareSemver(targetVersion, currentVersion) > 0;

  if (opts.check || !hasUpdate) {
    return {
      ok: true,
      checkedOnly: Boolean(opts.check),
      dryRun: Boolean(opts.dryRun),
      hasUpdate,
      currentVersion,
      targetVersion,
      changed: false,
      installed: false,
      verified: false,
      updatedPackages: [],
      updatedContracts: 0,
      updatedFiles: []
    };
  }

  const bump = applyPiVersionBumpToManifest(resolvedRoot, targetVersion, {
    dryRun: opts.dryRun,
    allowOutOfRange: opts.allowOutOfRange
  });

  if (opts.dryRun) {
    return {
      ok: true,
      checkedOnly: false,
      dryRun: true,
      hasUpdate: true,
      currentVersion,
      targetVersion,
      changed: bump.changed,
      installed: false,
      verified: false,
      updatedPackages: bump.updatedPackages,
      updatedContracts: bump.updatedContracts,
      updatedFiles: bump.updatedFiles
    };
  }

  let installed = false;
  if (!opts.noInstall) {
    const installFn = opts.installImpl ?? ((root) => invokeNpm(root, ["install", "--no-audit", "--no-fund"]));
    installFn(resolvedRoot);
    installed = true;
  }

  assertPiPackageVersions(resolvedRoot, { strictLockfile: !opts.noInstall });

  let verified = false;
  if (opts.verify) {
    const verifyFn = opts.verifyImpl ?? ((root) => invokeNpm(root, ["run", "check"]));
    verifyFn(resolvedRoot);
    verified = true;
  }

  return {
    ok: true,
    checkedOnly: false,
    dryRun: false,
    hasUpdate: true,
    currentVersion,
    targetVersion,
    changed: bump.changed,
    installed,
    verified,
    updatedPackages: bump.updatedPackages,
    updatedContracts: bump.updatedContracts,
    updatedFiles: bump.updatedFiles
  };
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
  try {
    const cliOpts = parseBumpPiArgs(process.argv.slice(2));
    const report = await runBumpPi(cliOpts);
    if (cliOpts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (!report.hasUpdate) {
      console.log(`bump-pi: 已是最新对齐版本 (${report.currentVersion})，无需更新。`);
    } else if (report.checkedOnly || report.dryRun) {
      const modeLabel = report.checkedOnly ? "检查" : "演练";
      console.log(`bump-pi (${modeLabel}): 发现可用对齐版本 ${report.currentVersion} -> ${report.targetVersion}`);
    } else {
      console.log(
        `bump-pi: 已将 ${PI_ALIGNED_PACKAGES.join(", ")} 从 ${report.currentVersion} 更新至 ${report.targetVersion}` +
          `${report.installed ? "（已更新 lockfile 与 node_modules）" : "（已跳过 npm install）"}`
      );
    }
  } catch (error) {
    console.error(`bump-pi: FAILED - ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
