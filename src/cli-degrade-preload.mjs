import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PATCHED_SYMBOL = Symbol.for("equaxis.degradeReloadPatched");

function normalizePathKey(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "";
  const resolved = path.resolve(rawPath.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function registerDegradePathKeys(map, extPath, id) {
  const candidates = [extPath];
  try {
    candidates.push(fs.realpathSync.native(extPath));
  } catch {
    // catch-ok: 路径在预加载阶段可能为符号链接目标不可达或不存在，回退字面规范路径即可
  }
  const expanded = [];
  for (const cand of candidates) {
    expanded.push(cand);
    let isDir = false;
    try {
      isDir = fs.existsSync(cand) && fs.statSync(cand).isDirectory();
    } catch {
      // catch-ok: 无法读取 stat 时跳过目录入口展开
    }
    if (isDir || !/\.(?:ts|js|mjs|cjs)$/i.test(cand)) {
      expanded.push(path.join(cand, "index.ts"), path.join(cand, "index.js"), path.join(cand, "index.mjs"));
    }
  }
  for (const item of expanded) {
    const key = normalizePathKey(item);
    if (key && !map.has(key)) {
      map.set(key, id);
    }
  }
}

/**
 * 将 `extensionsResult.errors` 中属于 `failureMode: "degrade"` 的加载失败降级为 warnings，
 * 保留所有 `fatal` / `required` 扩展错误继续 fail-closed。
 * @param {any} extRes
 * @param {Map<string, string>} degradeIdByPath
 */
export function downgradeDegradeExtensionErrors(extRes, degradeIdByPath) {
  if (!extRes || !Array.isArray(extRes.errors) || extRes.errors.length === 0 || !degradeIdByPath?.size) {
    return extRes;
  }
  const remainingErrors = [];
  const warnings = Array.isArray(extRes.warnings) ? extRes.warnings : (extRes.warnings = []);
  for (const item of extRes.errors) {
    const rawPath = typeof item?.path === "string" ? item.path : "";
    const directKey = normalizePathKey(rawPath);
    let matchedId = directKey ? degradeIdByPath.get(directKey) : undefined;
    if (!matchedId && rawPath) {
      try {
        const realKey = normalizePathKey(fs.realpathSync.native(rawPath));
        if (realKey) matchedId = degradeIdByPath.get(realKey);
      } catch {
        // catch-ok: 错误条目路径不可解析 realpath 时按字面路径判定
      }
    }
    if (matchedId) {
      warnings.push({
        path: rawPath,
        warning: `degraded optional extension "${matchedId}" (failureMode=degrade): ${String(item?.error ?? "failed to load")}`
      });
    } else {
      remainingErrors.push(item);
    }
  }
  extRes.errors = remainingErrors;
  return extRes;
}

async function installDegradeExtensionGuard() {
  const rawEntries = process.env.EQUAXIS_DEGRADE_EXTENSION_PATHS;
  const piIndexPath = process.env.EQUAXIS_PI_PACKAGE_INDEX;
  if (!rawEntries || !piIndexPath || !fs.existsSync(piIndexPath)) return;

  let entries;
  try {
    entries = JSON.parse(rawEntries);
  } catch {
    return;
  }
  if (!Array.isArray(entries) || entries.length === 0) return;

  const degradeIdByPath = new Map();
  for (const entry of entries) {
    if (typeof entry === "string" && entry.trim()) {
      registerDegradePathKeys(degradeIdByPath, entry.trim(), path.basename(entry.trim()));
    } else if (entry && typeof entry === "object" && typeof entry.path === "string" && entry.path.trim()) {
      registerDegradePathKeys(
        degradeIdByPath,
        entry.path.trim(),
        typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : path.basename(entry.path.trim())
      );
    }
  }
  if (degradeIdByPath.size === 0) return;

  let piMod;
  try {
    piMod = await import(pathToFileURL(piIndexPath).href);
  } catch {
    return;
  }
  const Loader = piMod?.DefaultResourceLoader;
  if (!Loader?.prototype || typeof Loader.prototype.reload !== "function") return;
  if (Loader.prototype[PATCHED_SYMBOL]) return;

  const origReload = Loader.prototype.reload;
  Loader.prototype[PATCHED_SYMBOL] = true;
  Loader.prototype.reload = async function equaxisDegradeWrappedReload(...args) {
    const result = await origReload.apply(this, args);
    downgradeDegradeExtensionErrors(this.getExtensions?.(), degradeIdByPath);
    return result;
  };
}

await installDegradeExtensionGuard();
