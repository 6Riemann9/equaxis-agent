#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

const CYCLONEDX_SCHEMA = "http://cyclonedx.org/schema/bom-1.5.schema.json";
const CYCLONEDX_SERIAL_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALLOWED_HASH_ALGS = new Map([["SHA-1", 40], ["SHA-256", 64], ["SHA-384", 96], ["SHA-512", 128]]);
const SRI_ALG_MAP = new Map([["sha1", "SHA-1"], ["sha256", "SHA-256"], ["sha384", "SHA-384"], ["sha512", "SHA-512"]]);
const ABSOLUTE_PATH_LEAK_RE =
  /(?:^|[\s"'=])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\|\/(?:Users|home|root|tmp|var|private|opt|etc|mnt|srv|runner|workspace|github)\/)/;
const SECRET_LEAK_RES = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eqc1_[A-Za-z0-9_-]{8,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/i
];

const compareCodePoint = (a, b) => (a === b ? 0 : a < b ? -1 : 1);

function unquoteTomlString(raw) {
  const s = String(raw ?? "").trim();
  const isQuoted = (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"));
  return isQuoted && s.length >= 2 ? s.slice(1, -1) : s;
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** 构造符合 purl-spec 规范的 npm Package URL（scoped 包中的 `@` 编码为 `%40`）。 */
export function buildNpmPurl(name, version) {
  const pkgName = String(name ?? "").trim();
  const pkgVer = String(version ?? "").trim();
  if (!pkgName || !pkgVer) throw new Error(`Invalid npm package identifier: name="${pkgName}", version="${pkgVer}"`);
  if (pkgName.startsWith("@")) {
    const slashIdx = pkgName.indexOf("/");
    if (slashIdx <= 1 || slashIdx === pkgName.length - 1) throw new Error(`Invalid scoped npm package: "${pkgName}"`);
    return `pkg:npm/%40${encodeURIComponent(pkgName.slice(1, slashIdx))}/${encodeURIComponent(pkgName.slice(slashIdx + 1))}@${encodeURIComponent(pkgVer)}`;
  }
  return `pkg:npm/${encodeURIComponent(pkgName)}@${encodeURIComponent(pkgVer)}`;
}

/** 构造符合 purl-spec 规范的 Cargo Package URL。 */
export function buildCargoPurl(name, version) {
  const crateName = String(name ?? "").trim();
  const crateVer = String(version ?? "").trim();
  if (!crateName || !crateVer) throw new Error(`Invalid cargo crate identifier: name="${crateName}", version="${crateVer}"`);
  return `pkg:cargo/${encodeURIComponent(crateName)}@${encodeURIComponent(crateVer)}`;
}

/** 解析 Cargo.toml `[package]` 元数据与 `[dependencies]` 直接依赖列表（零外部依赖）。 */
export function parseCargoToml(tomlText) {
  if (typeof tomlText !== "string" || !tomlText.trim()) throw new Error("Cargo.toml 内容为空");
  const pkg = {};
  const directDependencies = [];
  let section = "";
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const secMatch = /^\[+([^\]]+)\]+$/.exec(line);
    if (secMatch) { section = secMatch[1].trim(); continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    if (section === "package") pkg[kv[1]] = unquoteTomlString(kv[2]);
    else if (section === "dependencies") directDependencies.push(kv[1]);
  }
  if (!pkg.name || !pkg.version) throw new Error("Cargo.toml 缺少 [package] name 或 version");
  return {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description || "",
    license: pkg.license || "",
    directDependencies: [...new Set(directDependencies)].sort(compareCodePoint)
  };
}

/** 解析 Cargo.lock 中全部 `[[package]]` 节点、SHA-256 checksum 与依赖边。 */
export function parseCargoLock(lockText) {
  if (typeof lockText !== "string" || !lockText.trim()) throw new Error("Cargo.lock 内容为空");
  const packages = [];
  let current = null;
  let inDepsArray = false;
  const extractQuoted = (frag) => [...frag.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  for (const rawLine of lockText.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (inDepsArray && current) {
      current.dependencies.push(...extractQuoted(line));
      if (line.includes("]")) inDepsArray = false;
      continue;
    }
    if (line === "[[package]]") {
      if (current) packages.push(current);
      current = { name: "", version: "", source: "", checksum: "", dependencies: [] };
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    if (key === "name" || key === "version" || key === "source") current[key] = unquoteTomlString(rawVal);
    else if (key === "checksum") current.checksum = unquoteTomlString(rawVal).toLowerCase();
    else if (key === "dependencies") {
      current.dependencies.push(...extractQuoted(rawVal));
      if (rawVal.startsWith("[") && !rawVal.includes("]")) inDepsArray = true;
    }
  }
  if (current) packages.push(current);
  if (packages.length === 0) throw new Error("Cargo.lock 未解析出任何 [[package]] 记录");
  for (const pkg of packages) {
    if (!pkg.name || !pkg.version) throw new Error(`Cargo.lock 条目缺少 name/version: ${JSON.stringify(pkg)}`);
    if (pkg.checksum && !/^[0-9a-f]{64}$/.test(pkg.checksum)) {
      throw new Error(`Cargo.lock ${pkg.name}@${pkg.version} checksum 格式非法`);
    }
  }
  return packages;
}

function parseIntegrityHashes(integrity) {
  if (typeof integrity !== "string" || !integrity.trim()) return [];
  const hashes = [];
  for (const token of integrity.trim().split(/\s+/)) {
    const dashIdx = token.indexOf("-");
    if (dashIdx <= 0) continue;
    const cdxAlg = SRI_ALG_MAP.get(token.slice(0, dashIdx).toLowerCase());
    const b64 = token.slice(dashIdx + 1);
    if (!cdxAlg || !b64) continue;
    const hex = Buffer.from(b64, "base64").toString("hex");
    if (hex.length === ALLOWED_HASH_ALGS.get(cdxAlg)) hashes.push({ alg: cdxAlg, content: hex });
  }
  return hashes.sort((a, b) => compareCodePoint(a.alg, b.alg));
}

function formatCycloneDxLicenses(rawLicense) {
  if (!rawLicense) return undefined;
  if (Array.isArray(rawLicense)) {
    const items = rawLicense.map((item) => formatCycloneDxLicenses(item)?.[0]).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  const licStr =
    typeof rawLicense === "string"
      ? rawLicense.trim()
      : typeof rawLicense === "object" && typeof rawLicense.type === "string"
        ? rawLicense.type.trim()
        : "";
  if (!licStr) return undefined;
  if (/^[A-Za-z0-9.-]+$/.test(licStr)) return [{ license: { id: licStr } }];
  if (/\b(?:OR|AND|WITH)\b/.test(licStr)) return [{ expression: licStr }];
  return [{ license: { name: licStr } }];
}

function resolveLockfileDepKey(fromKey, depName, availableKeys) {
  const segments = fromKey ? fromKey.split("/") : [];
  for (let len = segments.length; len >= 0; len -= 1) {
    if (len > 0 && segments[len - 1] === "node_modules") continue;
    const prefix = len > 0 ? `${segments.slice(0, len).join("/")}/node_modules/` : "node_modules/";
    const candidate = `${prefix}${depName}`;
    if (availableKeys.has(candidate)) return candidate;
  }
  return null;
}

/** 解析 npm v3 package-lock.json 为规范化组件记录与依赖图。 */
export function parseNpmLockfile(lockJson, pkgJson, { includeDev = true, origin = "npm" } = {}) {
  if (!lockJson || typeof lockJson !== "object" || !lockJson.packages || typeof lockJson.packages !== "object") {
    throw new Error("package-lock.json 缺少 packages 映射（需 lockfileVersion >= 2/3）");
  }
  if (!pkgJson?.name || !pkgJson?.version) throw new Error("package.json 缺少 name 或 version");
  const lockVersion = lockJson.packages[""]?.version ?? lockJson.version;
  if (lockVersion !== pkgJson.version) {
    throw new Error(`${pkgJson.name} 的 package.json (${pkgJson.version}) 与 package-lock.json (${lockVersion}) 版本不一致`);
  }

  const keyToRecord = new Map();
  for (const [lockKey, entry] of Object.entries(lockJson.packages)) {
    if (lockKey === "" || !entry || typeof entry !== "object" || entry.link) continue;
    const isDevOnly = Boolean(entry.dev || entry.devOptional);
    if (!includeDev && isDevOnly) continue;
    const markerIdx = lockKey.lastIndexOf("node_modules/");
    const name = (typeof entry.name === "string" && entry.name.trim()) ||
      (markerIdx !== -1 ? lockKey.slice(markerIdx + "node_modules/".length) : lockKey);
    const version = String(entry.version ?? "").trim();
    if (!name || !version) throw new Error(`package-lock.json 条目缺少 name 或 version: ${lockKey}`);
    const purl = buildNpmPurl(name, version);
    keyToRecord.set(lockKey, {
      lockKey,
      name,
      version,
      purl,
      bomRef: purl,
      scope: entry.optional ? "optional" : "required",
      devOnly: isDevOnly,
      hashes: parseIntegrityHashes(entry.integrity),
      licenses: formatCycloneDxLicenses(entry.license),
      origins: [origin],
      depNames: [...Object.keys(entry.dependencies ?? {}), ...Object.keys(entry.optionalDependencies ?? {})]
    });
  }

  const availableKeys = new Set(keyToRecord.keys());
  const edgesByRef = new Map();
  const rootRef = buildNpmPurl(pkgJson.name, pkgJson.version);
  const rootDeps = new Set();
  for (const depName of [
    ...Object.keys(pkgJson.dependencies ?? {}),
    ...Object.keys(pkgJson.optionalDependencies ?? {}),
    ...(includeDev ? Object.keys(pkgJson.devDependencies ?? {}) : [])
  ]) {
    const resolved = resolveLockfileDepKey("", depName, availableKeys);
    if (resolved) rootDeps.add(keyToRecord.get(resolved).bomRef);
  }
  edgesByRef.set(rootRef, rootDeps);

  for (const rec of keyToRecord.values()) {
    if (!edgesByRef.has(rec.bomRef)) edgesByRef.set(rec.bomRef, new Set());
    const targetSet = edgesByRef.get(rec.bomRef);
    for (const depName of rec.depNames) {
      const resolved = resolveLockfileDepKey(rec.lockKey, depName, availableKeys);
      if (resolved) targetSet.add(keyToRecord.get(resolved).bomRef);
    }
  }

  return { rootRef, records: [...keyToRecord.values()], edgesByRef };
}

/** 核对根 package.json、desktop/package.json 与 crates/equaxis-native/Cargo.toml（含各自 lockfile）版本完全对齐。 */
export function assertTriManifestVersionAlignment(repoRoot = defaultRepoRoot) {
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
  const rootPkg = readJson("package.json");
  const rootLock = readJson("package-lock.json");
  const desktopPkg = readJson(path.join("desktop", "package.json"));
  const desktopLock = readJson(path.join("desktop", "package-lock.json"));
  const cargoMeta = parseCargoToml(fs.readFileSync(path.join(repoRoot, "crates", "equaxis-native", "Cargo.toml"), "utf8"));
  const cargoPackages = parseCargoLock(fs.readFileSync(path.join(repoRoot, "crates", "equaxis-native", "Cargo.lock"), "utf8"));

  const rootVer = String(rootPkg.version ?? "").trim();
  const deskVer = String(desktopPkg.version ?? "").trim();
  const cargoVer = String(cargoMeta.version ?? "").trim();
  if (!rootVer || rootVer !== deskVer || rootVer !== cargoVer) {
    throw new Error(`三端清单版本未对齐: root=${rootVer || "<empty>"}, desktop=${deskVer || "<empty>"}, cargo=${cargoVer || "<empty>"}`);
  }
  const rootLockVer = rootLock.packages?.[""]?.version ?? rootLock.version;
  const deskLockVer = desktopLock.packages?.[""]?.version ?? desktopLock.version;
  if (rootLockVer !== rootVer) throw new Error(`根 package-lock.json 版本 (${rootLockVer}) 与 package.json (${rootVer}) 不一致`);
  if (deskLockVer !== deskVer) throw new Error(`desktop/package-lock.json 版本 (${deskLockVer}) 与 desktop/package.json (${deskVer}) 不一致`);
  const cargoRoot = cargoPackages.find((pkg) => pkg.name === cargoMeta.name && !pkg.source);
  if (!cargoRoot || cargoRoot.version !== cargoVer) {
    throw new Error(`Cargo.lock 中 ${cargoMeta.name} 版本 (${cargoRoot?.version ?? "<missing>"}) 与 Cargo.toml (${cargoVer}) 不一致`);
  }
  return { version: rootVer, rootPkg, rootLock, desktopPkg, desktopLock, cargoMeta, cargoPackages };
}

function resolveDeterministicTimestamp(repoRoot, explicitTimestamp) {
  if (typeof explicitTimestamp === "string" && explicitTimestamp.trim()) {
    const ms = Date.parse(explicitTimestamp.trim());
    if (!Number.isFinite(ms)) throw new Error(`Invalid explicit SBOM timestamp: ${explicitTimestamp}`);
    return new Date(ms).toISOString();
  }
  const epoch = process.env.SOURCE_DATE_EPOCH?.trim();
  if (epoch && /^\d+$/.test(epoch)) return new Date(Number(epoch) * 1000).toISOString();
  if (fs.existsSync(path.join(repoRoot, ".git"))) {
    try {
      const iso = execFileSync("git", ["-C", repoRoot, "log", "-1", "--format=%cI"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      const ms = Date.parse(iso);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    } catch {
      // catch-ok: 无可用 git 历史时回退固定 UTC 纪元时间
    }
  }
  return "1970-01-01T00:00:00.000Z";
}

function computeDeterministicSerialNumber(payloadForHash) {
  const bytes = Buffer.from(crypto.createHash("sha256").update(JSON.stringify(payloadForHash), "utf8").digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function mergeComponentRecords(records) {
  const byRef = new Map();
  for (const rec of records) {
    const cur = byRef.get(rec.bomRef);
    if (!cur) {
      byRef.set(rec.bomRef, {
        type: rec.type ?? "library",
        "bom-ref": rec.bomRef,
        name: rec.name,
        version: rec.version,
        scope: rec.scope ?? "required",
        purl: rec.purl,
        devOnly: Boolean(rec.devOnly),
        ecosystem: rec.ecosystem ?? "npm",
        description: rec.description || "",
        hashes: new Map((rec.hashes ?? []).map((h) => [`${h.alg}:${h.content}`, h])),
        licenses: rec.licenses,
        origins: new Set(rec.origins ?? [])
      });
      continue;
    }
    if (rec.scope === "required") cur.scope = "required";
    if (!rec.devOnly) cur.devOnly = false;
    for (const h of rec.hashes ?? []) cur.hashes.set(`${h.alg}:${h.content}`, h);
    if (!cur.licenses && rec.licenses) cur.licenses = rec.licenses;
    if (!cur.description && rec.description) cur.description = rec.description;
    for (const orig of rec.origins ?? []) cur.origins.add(orig);
  }

  return [...byRef.values()]
    .sort((a, b) => compareCodePoint(a["bom-ref"], b["bom-ref"]))
    .map((entry) => {
      const properties = [
        { name: "equaxis:ecosystem", value: entry.ecosystem },
        { name: "equaxis:origin", value: [...entry.origins].sort(compareCodePoint).join(",") },
        ...(entry.devOnly ? [{ name: "equaxis:npm:dev", value: "true" }] : [])
      ];
      const hashes = [...entry.hashes.values()].sort((a, b) => compareCodePoint(a.alg, b.alg));
      return {
        type: entry.type,
        "bom-ref": entry["bom-ref"],
        name: entry.name,
        version: entry.version,
        ...(entry.description ? { description: entry.description } : {}),
        scope: entry.scope,
        purl: entry.purl,
        ...(hashes.length > 0 ? { hashes } : {}),
        ...(entry.licenses ? { licenses: entry.licenses } : {}),
        properties
      };
    });
}

function buildFinalDependencyGraph(edgesByRef, validRefs) {
  return [...edgesByRef.keys()]
    .filter((ref) => validRefs.has(ref))
    .sort(compareCodePoint)
    .map((ref) => {
      const deps = [...new Set([...(edgesByRef.get(ref) ?? [])].filter((d) => validRefs.has(d) && d !== ref))].sort(compareCodePoint);
      return deps.length > 0 ? { ref, dependsOn: deps } : { ref };
    });
}

function mergeEdgeMaps(...maps) {
  const out = new Map();
  for (const map of maps) {
    for (const [ref, deps] of map.entries()) {
      if (!out.has(ref)) out.set(ref, new Set());
      const target = out.get(ref);
      for (const dep of deps) target.add(dep);
    }
  }
  return out;
}

function buildCargoComponentGraph(cargoMeta, cargoPackages) {
  const byName = new Map();
  const byNameVer = new Map();
  for (const pkg of cargoPackages) {
    const purl = buildCargoPurl(pkg.name, pkg.version);
    byNameVer.set(`${pkg.name} ${pkg.version}`, purl);
    if (!byName.has(pkg.name)) byName.set(pkg.name, []);
    byName.get(pkg.name).push({ pkg, purl });
  }
  const resolveDep = (spec) => {
    const s = String(spec ?? "").trim();
    if (!s) return null;
    if (s.includes(" ")) return byNameVer.get(s) ?? null;
    const list = (byName.get(s) ?? []).sort((a, b) => compareCodePoint(a.pkg.version, b.pkg.version));
    return list[0]?.purl ?? null;
  };

  const rootCrateRef = buildCargoPurl(cargoMeta.name, cargoMeta.version);
  const records = [];
  const edgesByRef = new Map();
  for (const pkg of cargoPackages) {
    const purl = buildCargoPurl(pkg.name, pkg.version);
    const isRoot = pkg.name === cargoMeta.name && !pkg.source;
    records.push({
      type: isRoot ? "application" : "library",
      bomRef: purl,
      name: pkg.name,
      version: pkg.version,
      description: isRoot ? cargoMeta.description : "",
      scope: "required",
      devOnly: false,
      ecosystem: "cargo",
      purl,
      hashes: pkg.checksum ? [{ alg: "SHA-256", content: pkg.checksum }] : [],
      licenses: isRoot ? formatCycloneDxLicenses(cargoMeta.license) : undefined,
      origins: ["cargo-lock"]
    });
    const deps = new Set();
    for (const spec of pkg.dependencies) {
      const target = resolveDep(spec);
      if (target) deps.add(target);
    }
    edgesByRef.set(purl, deps);
  }
  return { rootCrateRef, records, edgesByRef };
}

function makeRootComponentMeta(pkg, version) {
  const purl = buildNpmPurl(pkg.name, version);
  const licenses = formatCycloneDxLicenses(pkg.license);
  return {
    type: "application",
    "bom-ref": purl,
    name: pkg.name,
    version,
    ...(pkg.description ? { description: pkg.description } : {}),
    purl,
    ...(licenses ? { licenses } : {})
  };
}

/** 确定性生成指定目标（`npm` 或 `desktop`）的 CycloneDX 1.5 JSON SBOM 对象。 */
export function generateSbomDocument({ repoRoot = defaultRepoRoot, target, timestamp } = {}) {
  if (target !== "npm" && target !== "desktop") {
    throw new Error(`Unsupported SBOM target: "${String(target)}" (expected "npm" or "desktop")`);
  }
  const { version, rootPkg, rootLock, desktopPkg, desktopLock, cargoMeta, cargoPackages } =
    assertTriManifestVersionAlignment(repoRoot);
  const resolvedTimestamp = resolveDeterministicTimestamp(repoRoot, timestamp);

  let metadataComponent;
  let components;
  let dependencies;

  if (target === "npm") {
    metadataComponent = makeRootComponentMeta(rootPkg, version);
    const rootGraph = parseNpmLockfile(rootLock, rootPkg, { includeDev: true, origin: "npm-root" });
    components = mergeComponentRecords(rootGraph.records.map((rec) => ({ ...rec, ecosystem: "npm" })));
    const validRefs = new Set([metadataComponent["bom-ref"], ...components.map((c) => c["bom-ref"])]);
    dependencies = buildFinalDependencyGraph(rootGraph.edgesByRef, validRefs);
  } else {
    metadataComponent = makeRootComponentMeta(desktopPkg, version);
    const desktopPurl = metadataComponent["bom-ref"];
    const desktopGraph = parseNpmLockfile(desktopLock, desktopPkg, { includeDev: true, origin: "npm-desktop" });
    const runtimeGraph = parseNpmLockfile(rootLock, rootPkg, { includeDev: false, origin: "npm-runtime" });
    const cargoGraph = buildCargoComponentGraph(cargoMeta, cargoPackages);
    const runtimeAppRecord = {
      type: "application",
      bomRef: runtimeGraph.rootRef,
      name: rootPkg.name,
      version,
      description: rootPkg.description || "",
      scope: "required",
      devOnly: false,
      ecosystem: "npm",
      purl: runtimeGraph.rootRef,
      hashes: [],
      licenses: formatCycloneDxLicenses(rootPkg.license),
      origins: ["bundled-runtime"]
    };
    components = mergeComponentRecords([
      ...desktopGraph.records.map((rec) => ({ ...rec, ecosystem: "npm" })),
      runtimeAppRecord,
      ...runtimeGraph.records.map((rec) => ({ ...rec, ecosystem: "npm" })),
      ...cargoGraph.records
    ]);
    const topEdges = new Map([[
      desktopPurl,
      new Set([...(desktopGraph.edgesByRef.get(desktopPurl) ?? []), runtimeGraph.rootRef, cargoGraph.rootCrateRef])
    ]]);
    const combined = mergeEdgeMaps(desktopGraph.edgesByRef, runtimeGraph.edgesByRef, cargoGraph.edgesByRef, topEdges);
    const validRefs = new Set([desktopPurl, ...components.map((c) => c["bom-ref"])]);
    dependencies = buildFinalDependencyGraph(combined, validRefs);
  }

  const serialNumber = computeDeterministicSerialNumber({
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    metadataComponent,
    components,
    dependencies
  });
  const bom = {
    $schema: CYCLONEDX_SCHEMA,
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber,
    version: 1,
    metadata: {
      timestamp: resolvedTimestamp,
      tools: { components: [{ type: "application", name: "equaxis-sbom-generator", version }] },
      component: metadataComponent
    },
    components,
    dependencies
  };
  scanSbomForLeaks(bom);
  return bom;
}

/** 扫描生成的 SBOM 中是否意外混入宿主机绝对路径或敏感凭据片段。 */
export function scanSbomForLeaks(bom) {
  const visit = (value, jsonPath) => {
    if (typeof value === "string") {
      if (jsonPath !== "$.$schema" && ABSOLUTE_PATH_LEAK_RE.test(value)) {
        throw new Error(`SBOM 绝对路径泄漏拦截 (${jsonPath})`);
      }
      for (const re of SECRET_LEAK_RES) {
        if (re.test(value)) throw new Error(`SBOM 敏感凭据特征拦截 (${jsonPath})`);
      }
      return;
    }
    if (Array.isArray(value)) value.forEach((item, i) => visit(item, `${jsonPath}[${i}]`));
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) visit(v, `${jsonPath}.${k}`);
    }
  };
  visit(bom, "$");
}

const resolveOutputFilename = (target, version) =>
  target === "npm" ? `equaxis-agent-${version}.cdx.json` : `equaxis-desktop-${version}.cdx.json`;

/** 写入指定目标（`npm` / `desktop` / `all`）的 CycloneDX 1.5 SBOM 文件至输出目录。 */
export function writeSbomFiles({ repoRoot = defaultRepoRoot, target = "all", outDir = path.join(defaultRepoRoot, "release-assets"), timestamp } = {}) {
  const targets = target === "all" ? ["npm", "desktop"] : [target];
  if (targets.some((t) => t !== "npm" && t !== "desktop")) {
    throw new Error(`Invalid --target "${target}" (expected npm | desktop | all)`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  let version = "";
  for (const t of targets) {
    const bom = generateSbomDocument({ repoRoot, target: t, timestamp });
    version = bom.metadata.component.version;
    const fileName = resolveOutputFilename(t, version);
    const filePath = path.join(outDir, fileName);
    const jsonText = `${JSON.stringify(bom, null, 2)}\n`;
    fs.writeFileSync(filePath, jsonText, "utf8");
    files.push({
      target: t,
      fileName,
      filePath,
      sha256: crypto.createHash("sha256").update(jsonText, "utf8").digest("hex"),
      componentCount: bom.components.length,
      dependencyCount: bom.dependencies.length,
      serialNumber: bom.serialNumber
    });
  }
  return { ok: true, mode: "generate", version, files };
}

function validateSbomSchema(doc) {
  if (!doc || typeof doc !== "object") throw new Error("SBOM 根节点必须为 JSON 对象");
  if (doc.bomFormat !== "CycloneDX") throw new Error(`非法 bomFormat: ${String(doc.bomFormat)}（期望 "CycloneDX"）`);
  if (doc.specVersion !== "1.5") throw new Error(`非法 specVersion: ${String(doc.specVersion)}（期望 "1.5"）`);
  if (typeof doc.serialNumber !== "string" || !CYCLONEDX_SERIAL_RE.test(doc.serialNumber)) {
    throw new Error(`非法 CycloneDX serialNumber: ${String(doc.serialNumber)}`);
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) throw new Error(`非法 CycloneDX version 整数: ${String(doc.version)}`);
  if (!doc.metadata || typeof doc.metadata !== "object") throw new Error("SBOM 缺少 metadata 对象");
  if (typeof doc.metadata.timestamp !== "string" || !Number.isFinite(Date.parse(doc.metadata.timestamp))) {
    throw new Error(`非法 metadata.timestamp: ${String(doc.metadata.timestamp)}`);
  }
  const metaComp = doc.metadata.component;
  if (!metaComp || !metaComp.name || !metaComp.version || !metaComp.purl || !metaComp["bom-ref"]) {
    throw new Error("SBOM metadata.component 字段不完整");
  }
  if (!Array.isArray(doc.components) || doc.components.length === 0) throw new Error("SBOM components 必须为非空数组");
  if (!Array.isArray(doc.dependencies) || doc.dependencies.length === 0) throw new Error("SBOM dependencies 必须为非空数组");

  const knownRefs = new Set([metaComp["bom-ref"]]);
  for (let i = 0; i < doc.components.length; i += 1) {
    const c = doc.components[i];
    const ref = c?.["bom-ref"];
    if (typeof ref !== "string" || !ref) throw new Error(`components[${i}] 缺少 bom-ref`);
    if (knownRefs.has(ref)) throw new Error(`components[${i}] 存在重复 bom-ref: ${ref}`);
    knownRefs.add(ref);
    if (!c.name || !c.version) throw new Error(`components[${i}] 缺少 name 或 version`);
    if (typeof c.purl !== "string" || !/^pkg:(?:npm|cargo)\/[^@\s]+@[^\s]+$/.test(c.purl)) {
      throw new Error(`components[${i}] purl 格式非法: ${String(c.purl)}`);
    }
    if (c.name.startsWith("@") && c.purl.startsWith("pkg:npm/@")) {
      throw new Error(`components[${i}] scoped npm purl 必须编码 @ 为 %40: ${c.purl}`);
    }
    if (c.hashes !== undefined) {
      if (!Array.isArray(c.hashes)) throw new Error(`components[${i}].hashes 必须为数组`);
      for (const h of c.hashes) {
        const hexLen = ALLOWED_HASH_ALGS.get(h?.alg);
        if (!hexLen || typeof h?.content !== "string" || !new RegExp(`^[0-9a-f]{${hexLen}}$`, "i").test(h.content)) {
          throw new Error(`components[${i}] 存在非法哈希摘要: ${JSON.stringify(h)}`);
        }
      }
    }
  }

  const depRefs = new Set();
  for (let i = 0; i < doc.dependencies.length; i += 1) {
    const dep = doc.dependencies[i];
    if (!dep || typeof dep.ref !== "string" || !knownRefs.has(dep.ref)) {
      throw new Error(`dependencies[${i}] 引用了未知 ref: ${String(dep?.ref)}`);
    }
    if (depRefs.has(dep.ref)) throw new Error(`dependencies[${i}] 存在重复 ref: ${dep.ref}`);
    depRefs.add(dep.ref);
    if (dep.dependsOn !== undefined) {
      if (!Array.isArray(dep.dependsOn)) throw new Error(`dependencies[${i}].dependsOn 必须为数组`);
      for (const targetRef of dep.dependsOn) {
        if (typeof targetRef !== "string" || !knownRefs.has(targetRef)) {
          throw new Error(`dependencies[${i}] dependsOn 引用了未知 bom-ref: ${String(targetRef)}`);
        }
      }
    }
  }
  if (!depRefs.has(metaComp["bom-ref"])) throw new Error(`dependencies 缺少根组件节点: ${metaComp["bom-ref"]}`);
}

/** 校验 CycloneDX 1.5 SBOM 文件结构、版本对齐、防泄漏及与当前锁文件的一致性（拦截任何篡改或漂移）。 */
export function verifySbomFile({ filePath, repoRoot = defaultRepoRoot, target = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error(`SBOM 文件不存在: ${filePath}`);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`SBOM JSON 解析失败 (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
  validateSbomSchema(doc);
  scanSbomForLeaks(doc);

  const aligned = assertTriManifestVersionAlignment(repoRoot);
  const metaComp = doc.metadata.component;
  if (metaComp.version !== aligned.version) {
    throw new Error(`SBOM metadata.component.version (${metaComp.version}) 与当前仓库对齐版本 (${aligned.version}) 不匹配`);
  }
  let resolvedTarget = target;
  if (!resolvedTarget || resolvedTarget === "all") {
    if (metaComp.name === aligned.rootPkg.name) resolvedTarget = "npm";
    else if (metaComp.name === aligned.desktopPkg.name) resolvedTarget = "desktop";
    else throw new Error(`无法识别 SBOM metadata.component.name: ${metaComp.name}`);
  }

  const expected = generateSbomDocument({ repoRoot, target: resolvedTarget, timestamp: doc.metadata.timestamp });
  if (doc.serialNumber !== expected.serialNumber) {
    throw new Error(`SBOM 完整性/篡改校验失败: serialNumber 不匹配 (expected=${expected.serialNumber}, actual=${doc.serialNumber})`);
  }
  if (JSON.stringify(metaComp) !== JSON.stringify(expected.metadata.component)) {
    throw new Error("SBOM 完整性/篡改校验失败: metadata.component 与清单不匹配");
  }
  if (JSON.stringify(doc.components) !== JSON.stringify(expected.components)) {
    throw new Error("SBOM 完整性/篡改校验失败: components 与锁文件解析结果不匹配");
  }
  if (JSON.stringify(doc.dependencies) !== JSON.stringify(expected.dependencies)) {
    throw new Error("SBOM 完整性/篡改校验失败: dependencies 依赖图与锁文件解析结果不匹配");
  }
  return {
    ok: true,
    mode: "verify",
    target: resolvedTarget,
    filePath: path.basename(filePath),
    version: aligned.version,
    serialNumber: doc.serialNumber,
    componentCount: doc.components.length,
    dependencyCount: doc.dependencies.length
  };
}

/** 解析命令行参数。 */
export function parseSbomCliArgs(argv = []) {
  let target = "all";
  let outDir = path.join(defaultRepoRoot, "release-assets");
  let verifyFile = null;
  let repoRoot = defaultRepoRoot;
  let json = false;
  let explicitTarget = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") { json = true; continue; }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const val = eqIdx !== -1 ? arg.slice(eqIdx + 1) : argv[++i];
    if (!["--target", "--out-dir", "--verify", "--root"].includes(flag)) throw new Error(`Unknown argument: ${arg}`);
    if (val === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--target") { target = val; explicitTarget = true; }
    else if (flag === "--out-dir") outDir = path.resolve(val);
    else if (flag === "--verify") verifyFile = path.resolve(val);
    else if (flag === "--root") repoRoot = path.resolve(val);
  }
  if (target !== "npm" && target !== "desktop" && target !== "all") {
    throw new Error(`Invalid --target "${target}" (expected npm | desktop | all)`);
  }
  return { target, explicitTarget, outDir, verifyFile, repoRoot, json };
}

export function runSbomCli(argv = process.argv.slice(2)) {
  const opts = parseSbomCliArgs(argv);
  const result = opts.verifyFile
    ? verifySbomFile({ filePath: opts.verifyFile, repoRoot: opts.repoRoot, target: opts.explicitTarget ? opts.target : null })
    : writeSbomFiles({ repoRoot: opts.repoRoot, target: opts.target, outDir: opts.outDir });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.mode === "verify") {
    console.log(`sbom: OK (mode=verify, target=${result.target}, version=${result.version}, components=${result.componentCount}, deps=${result.dependencyCount}, file=${result.filePath})`);
  } else {
    const summary = result.files.map((f) => `${f.fileName} (${f.componentCount} components, sha256=${f.sha256.slice(0, 12)})`).join("; ");
    console.log(`sbom: OK (version=${result.version}, ${summary})`);
  }
  return result;
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runSbomCli();
  } catch (err) {
    console.error(`sbom: FAILED - ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
