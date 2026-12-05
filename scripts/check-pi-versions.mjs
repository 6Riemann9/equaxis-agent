#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PI_ALIGNED_PACKAGES = Object.freeze([
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui"
]);

const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const EXACT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * 判断版本号字符串是否为严格精确 SemVer（禁止 ^ / ~ / >= / * 等范围前缀）。
 *
 * @param {unknown} version
 * @returns {boolean}
 */
export function isExactSemver(version) {
  if (typeof version !== "string") return false;
  const trimmed = version.trim();
  return trimmed.length > 0 && trimmed === version && EXACT_SEMVER_RE.test(trimmed);
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(
      `Failed to parse ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function extractLockPackageName(lockKey, entry) {
  if (typeof entry?.name === "string" && entry.name.trim()) {
    return entry.name.trim();
  }
  const marker = "node_modules/";
  const idx = lockKey.lastIndexOf(marker);
  if (idx === -1) return null;
  return lockKey.slice(idx + marker.length);
}

function collectPackageSpecFromManifest(manifest, pkgName, sourceLabel) {
  const hits = [];
  for (const section of DEP_SECTIONS) {
    const map = manifest?.[section];
    if (map && typeof map === "object" && Object.hasOwn(map, pkgName)) {
      hits.push({ section, spec: map[pkgName] });
    }
  }
  if (hits.length === 0) {
    throw new Error(`${sourceLabel} is missing required Pi package "${pkgName}".`);
  }
  const uniqueSpecs = [...new Set(hits.map((h) => h.spec))];
  if (uniqueSpecs.length > 1) {
    throw new Error(
      `${sourceLabel} declares conflicting versions for "${pkgName}": ${hits
        .map((h) => `${h.section}=${JSON.stringify(h.spec)}`)
        .join(", ")}`
    );
  }
  return { section: hits[0].section, spec: hits[0].spec };
}

/**
 * 核验根 package.json 中 `@earendil-works/pi-coding-agent`、`pi-ai`、`pi-tui`
 * 均为精确无范围前缀且完全一致的版本号；启用 `strictLockfile` 时同步核验 package-lock.json。
 *
 * @param {string} [projectRoot]
 * @param {{ strictLockfile?: boolean; checkLockfile?: boolean }} [options]
 */
export function assertPiPackageVersions(projectRoot = defaultProjectRoot, options = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? defaultProjectRoot);
  const strictLockfile = Boolean(options?.strictLockfile ?? options?.checkLockfile ?? false);

  const pkgPath = path.join(resolvedRoot, "package.json");
  const pkgJson = readJsonFile(pkgPath, "package.json");

  const resolvedPackages = {};
  const errors = [];

  for (const pkgName of PI_ALIGNED_PACKAGES) {
    try {
      const { section, spec } = collectPackageSpecFromManifest(pkgJson, pkgName, "package.json");
      if (!isExactSemver(spec)) {
        errors.push(
          `package.json ${section}["${pkgName}"] must use an exact version without range operators (^, ~, >=, etc.); got ${JSON.stringify(spec)}`
        );
      }
      resolvedPackages[pkgName] = { section, version: spec };
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const distinctVersions = [...new Set(Object.values(resolvedPackages).map((item) => item.version))];
  if (errors.length === 0 && distinctVersions.length !== 1) {
    const summary = PI_ALIGNED_PACKAGES.map(
      (name) => `${name}=${resolvedPackages[name]?.version ?? "<missing>"}`
    ).join(", ");
    errors.push(`Pi package versions in package.json must align to one exact version (${summary})`);
  }

  if (errors.length > 0) {
    throw new Error(`Pi version check failed:\n- ${errors.join("\n- ")}`);
  }

  const expectedVersion = distinctVersions[0];

  if (strictLockfile) {
    const lockPath = path.join(resolvedRoot, "package-lock.json");
    const lockJson = readJsonFile(lockPath, "package-lock.json");
    if (!lockJson?.packages || typeof lockJson.packages !== "object") {
      throw new Error(`package-lock.json missing "packages" map (${lockPath})`);
    }

    const lockErrors = [];
    const rootLockEntry = lockJson.packages[""];
    if (rootLockEntry && typeof rootLockEntry === "object") {
      for (const pkgName of PI_ALIGNED_PACKAGES) {
        try {
          const { section, spec } = collectPackageSpecFromManifest(
            rootLockEntry,
            pkgName,
            'package-lock.json packages[""]'
          );
          if (spec !== expectedVersion) {
            lockErrors.push(
              `package-lock.json packages[""].${section}["${pkgName}"] expected "${expectedVersion}", got ${JSON.stringify(spec)}`
            );
          }
        } catch (err) {
          lockErrors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }

    const alignedSet = new Set(PI_ALIGNED_PACKAGES);
    for (const pkgName of PI_ALIGNED_PACKAGES) {
      const topKey = `node_modules/${pkgName}`;
      const topEntry = lockJson.packages[topKey];
      if (!topEntry) {
        lockErrors.push(`package-lock.json missing top-level entry "${topKey}"`);
      } else if (topEntry.version !== expectedVersion) {
        lockErrors.push(
          `package-lock.json "${topKey}" version expected "${expectedVersion}", got ${JSON.stringify(topEntry.version)}`
        );
      }
    }

    for (const [lockKey, entry] of Object.entries(lockJson.packages)) {
      if (!lockKey || !entry || typeof entry !== "object") continue;
      const pkgName = extractLockPackageName(lockKey, entry);
      if (!pkgName || !alignedSet.has(pkgName)) continue;
      if (entry.version !== expectedVersion) {
        lockErrors.push(
          `package-lock.json "${lockKey}" (${pkgName}) has drifted version ${JSON.stringify(entry.version)} (expected "${expectedVersion}")`
        );
      }
    }

    if (lockErrors.length > 0) {
      throw new Error(`Pi lockfile version check failed:\n- ${lockErrors.join("\n- ")}`);
    }
  }

  // 当仓库下已安装 node_modules/@earendil-works 时，同步校验磁盘实际版本避免顶层旧包与嵌套新包分裂
  const diskErrors = [];
  for (const pkgName of PI_ALIGNED_PACKAGES) {
    const parts = pkgName.split("/");
    const topPkgJsonPath = path.join(resolvedRoot, "node_modules", ...parts, "package.json");
    if (fs.existsSync(topPkgJsonPath)) {
      const topPkg = readJsonFile(topPkgJsonPath, `installed ${pkgName}`);
      if (topPkg?.version !== expectedVersion) {
        diskErrors.push(
          `installed "node_modules/${pkgName}" version is ${JSON.stringify(topPkg?.version)} (expected "${expectedVersion}"; run npm ci)`
        );
      }
    }
    if (pkgName !== "@earendil-works/pi-coding-agent") {
      const nestedPkgJsonPath = path.join(
        resolvedRoot,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "node_modules",
        ...parts,
        "package.json"
      );
      if (fs.existsSync(nestedPkgJsonPath)) {
        const nestedPkg = readJsonFile(nestedPkgJsonPath, `nested ${pkgName}`);
        if (nestedPkg?.version !== expectedVersion) {
          diskErrors.push(
            `installed nested "${pkgName}" version is ${JSON.stringify(nestedPkg?.version)} (expected "${expectedVersion}"; run npm ci)`
          );
        }
      }
    }
  }
  if (diskErrors.length > 0) {
    throw new Error(`Pi installed node_modules version check failed:\n- ${diskErrors.join("\n- ")}`);
  }

  return {
    ok: true,
    version: expectedVersion,
    packages: resolvedPackages,
    strictLockfile
  };
}

/**
 * 解析 check-pi-versions CLI 参数。
 * @param {string[]} [argv]
 */
export function parseCheckPiVersionsArgs(argv = []) {
  let strictLockfile = false;
  let json = false;
  let projectRoot = defaultProjectRoot;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict-lockfile") {
      strictLockfile = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --root");
      }
      projectRoot = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (!val) throw new Error("Missing value for --root");
      projectRoot = path.resolve(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { strictLockfile, json, projectRoot };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  try {
    const cliOpts = parseCheckPiVersionsArgs(process.argv.slice(2));
    const report = assertPiPackageVersions(cliOpts.projectRoot, {
      strictLockfile: cliOpts.strictLockfile
    });
    if (cliOpts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `pi-versions: OK (${PI_ALIGNED_PACKAGES.join(", ")} @ ${report.version}${
          report.strictLockfile ? ", lockfile verified" : ""
        })`
      );
    }
  } catch (err) {
    console.error(`pi-versions: FAILED - ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
