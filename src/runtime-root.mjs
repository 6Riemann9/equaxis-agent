import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWorkspaceTrusted, normalizeWorkspaceTrustPath } from "./workspace-trust.mjs";

/**
 * Runtime root vs project root.
 *
 * The PROJECT root (nearest ancestor with .pi/equaxis.json) holds config and
 * state. The RUNTIME root carries the executable surface: .pi/extensions/,
 * packages/, scripts/, src/. A repo checkout is both; a global install
 * serves data-only workspaces (e.g. the user's home) whose .pi/equaxis.json
 * must NOT shadow the package's runtime — otherwise extension loading and
 * doctor checks look for code in the workspace and break.
 */

export function hasRuntimeMarkers(root) {
  if (!root) return false;
  return fs.existsSync(path.join(root, ".pi", "extensions", "contracts.json"));
}

/** The equaxis-agent package this module belongs to (src/.. or scripts/..). */
export function ownPackageRoot(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..");
}

/**
 * 解析当前工作区生效的运行时根目录：
 * 非安装包自身的外来项目即便伪造了 `.pi/extensions/contracts.json`，也必须经用户信任后方可执行其扩展与脚本，否则强制回退至受信任安装包根目录。
 */
export function resolveRuntimeRoot(projectRoot, packageRoot, options = {}) {
  const resolvedPkg = path.resolve(packageRoot);
  if (hasRuntimeMarkers(projectRoot)) {
    const resolvedProj = path.resolve(projectRoot);
    const sameRoot =
      normalizeWorkspaceTrustPath(resolvedProj).storageKey ===
      normalizeWorkspaceTrustPath(resolvedPkg).storageKey;
    if (
      sameRoot ||
      options.trusted === true ||
      isWorkspaceTrusted(resolvedProj, {
        homeDir: options.homeDir,
        trustFile: options.trustFile
      }).trusted
    ) {
      return resolvedProj;
    }
  }
  return resolvedPkg;
}
