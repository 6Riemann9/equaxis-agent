import fs from "node:fs";
import path from "node:path";
import type { DesktopSettings } from "../../shared/protocol.js";
import {
  isExistingDirectory,
  isInternalWorktreePath,
  isRootFilesystemPath,
  normalizePathForCompare,
  readProjectRegistry,
  upsertProjectInRegistry
} from "../projects-service.js";

/**
 * 管理 DesktopRuntime 授权工作区白名单、受信任文件夹与最近工作区记录。
 */
export class WorkspaceAuthManager {
  readonly recentWorkspaces: string[] = [];
  readonly authorizedWorkspaces = new Set<string>();
  readonly registeredWorkspaceRoots = new Set<string>();
  private readonly coreAuthorizedRoots = new Set<string>();
  private readonly projectAuthorizedRoots = new Set<string>();
  private readonly coworkAuthorizedRoots = new Set<string>();
  private readonly projectsFile: string;
  private readonly scratchSessionsDir: string;
  private activeWorkspaceCwd: string;

  constructor(params: {
    defaultCwd: string;
    projectsFile: string;
    scratchSessionsDir: string;
  }) {
    this.activeWorkspaceCwd = params.defaultCwd;
    this.projectsFile = params.projectsFile;
    this.scratchSessionsDir = params.scratchSessionsDir;
  }

  private rebuildAuthorizedWorkspaces(): void {
    this.authorizedWorkspaces.clear();
    for (const r of this.coreAuthorizedRoots) this.authorizedWorkspaces.add(r);
    for (const r of this.projectAuthorizedRoots) this.authorizedWorkspaces.add(r);
    for (const r of this.coworkAuthorizedRoots) this.authorizedWorkspaces.add(r);
  }

  getActiveWorkspaceCwd(): string {
    return this.activeWorkspaceCwd;
  }

  setActiveWorkspaceCwd(cwd: string): void {
    this.activeWorkspaceCwd = cwd;
  }

  resolveCanonicalOrAbs(targetDir: string): string {
    const resolved = path.resolve(targetDir);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      // 目标路径尚未创建时，逐级向上追溯最近存在的祖先目录做 realpath 解析，阻断经已存在 symlink 祖先的逃逸
      let probe = resolved;
      const missingSegments: string[] = [];
      while (true) {
        const parent = path.dirname(probe);
        missingSegments.unshift(path.basename(probe));
        if (parent === probe) break;
        probe = parent;
        try {
          const realAncestor = fs.realpathSync.native(probe);
          return path.resolve(realAncestor, ...missingSegments);
        } catch {
          // catch-ok: 尚未创建的祖先目录继续向上回溯直至命中最近存在的真实父目录
        }
      }
      return resolved;
    }
  }

  private normalizeForCompare(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    const root = path.parse(resolved).root;
    const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  }

  private isInsideAuthorizedRoot(authRoot: string, target: string): boolean {
    const normRoot = this.normalizeForCompare(authRoot);
    const normTarget = this.normalizeForCompare(target);
    const rel = path.relative(normRoot, normTarget);
    if (rel === "") return true;
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  }

  isScratchWorkspace(cwd: string | undefined): boolean {
    if (!cwd) return false;
    return normalizePathForCompare(cwd) === normalizePathForCompare(this.scratchSessionsDir);
  }

  authorizeDirectoryOnly(cwd: string | undefined): string | null {
    if (!cwd || typeof cwd !== "string" || cwd.includes("\0")) return null;
    const trimmed = cwd.trim();
    if (!trimmed) return null;
    const resolved = path.resolve(trimmed);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (
      isRootFilesystemPath(resolved) ||
      isRootFilesystemPath(canonical) ||
      path.dirname(canonical) === canonical
    ) {
      return null;
    }
    this.coreAuthorizedRoots.add(resolved);
    this.coreAuthorizedRoots.add(canonical);
    this.rebuildAuthorizedWorkspaces();
    return resolved;
  }

  restoreSavedProjectsOnStartup(): void {
    const saved = readProjectRegistry(this.projectsFile);
    for (const project of saved) {
      if (!isExistingDirectory(project.path) || isRootFilesystemPath(project.path)) {
        continue;
      }
      const resolved = path.resolve(project.path);
      const canonical = this.resolveCanonicalOrAbs(resolved);
      this.projectAuthorizedRoots.add(resolved);
      this.projectAuthorizedRoots.add(canonical);
      this.registeredWorkspaceRoots.add(resolved);
      const resolvedKey = normalizePathForCompare(resolved);
      if (
        this.recentWorkspaces.length < 8 &&
        !this.recentWorkspaces.some((item) => normalizePathForCompare(item) === resolvedKey)
      ) {
        this.recentWorkspaces.push(resolved);
      }
    }
    this.rebuildAuthorizedWorkspaces();
  }

  authorizeWorkspace(cwd: string | undefined): string | null {
    if (!cwd || typeof cwd !== "string" || cwd.includes("\0")) return null;
    const trimmed = cwd.trim();
    if (!trimmed) return null;
    if (this.isScratchWorkspace(trimmed)) {
      return this.authorizeDirectoryOnly(trimmed);
    }
    const isInternalWt = isInternalWorktreePath(trimmed);
    const resolved = path.resolve(trimmed);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (
      isRootFilesystemPath(resolved) ||
      isRootFilesystemPath(canonical) ||
      path.dirname(canonical) === canonical
    ) {
      return null;
    }
    this.projectAuthorizedRoots.add(resolved);
    this.projectAuthorizedRoots.add(canonical);
    this.rebuildAuthorizedWorkspaces();
    if (!isInternalWt && isExistingDirectory(resolved)) {
      this.registeredWorkspaceRoots.add(resolved);
    }
    if (!isInternalWt) {
      this.recordWorkspace(resolved);
    }
    return resolved;
  }

  revokeProjectAuthorizations(removedPaths: Iterable<string>): void {
    const removedResolvedList: string[] = [];
    const removedKeys = new Set<string>();
    for (const raw of removedPaths) {
      const clean = typeof raw === "string" ? raw.trim() : "";
      if (!clean) continue;
      const resolved = path.resolve(clean);
      const canonical = this.resolveCanonicalOrAbs(resolved);
      removedResolvedList.push(resolved, canonical);
      removedKeys.add(normalizePathForCompare(resolved));
      removedKeys.add(normalizePathForCompare(canonical));
    }
    if (removedKeys.size === 0) return;

    const activeResolved = this.activeWorkspaceCwd ? path.resolve(this.activeWorkspaceCwd) : "";
    const activeKey = activeResolved ? normalizePathForCompare(activeResolved) : "";
    const activeCanonicalKey = activeResolved
      ? normalizePathForCompare(this.resolveCanonicalOrAbs(activeResolved))
      : "";

    for (const entry of [...this.projectAuthorizedRoots]) {
      const key = normalizePathForCompare(entry);
      const isDirectMatch = removedKeys.has(key);
      // 同步吊销隶属于被移除项目目录内部的隔离 worktree 授权，但保留当前仍在使用中的工作区
      const isNestedWorktree =
        isInternalWorktreePath(entry) &&
        removedResolvedList.some((removedRoot) => this.isInsideAuthorizedRoot(removedRoot, entry));
      if ((isDirectMatch || isNestedWorktree) && key !== activeKey && key !== activeCanonicalKey) {
        this.projectAuthorizedRoots.delete(entry);
      }
    }
    for (const entry of [...this.registeredWorkspaceRoots]) {
      if (removedKeys.has(normalizePathForCompare(entry))) {
        this.registeredWorkspaceRoots.delete(entry);
      }
    }
    for (let i = this.recentWorkspaces.length - 1; i >= 0; i -= 1) {
      if (removedKeys.has(normalizePathForCompare(this.recentWorkspaces[i]))) {
        this.recentWorkspaces.splice(i, 1);
      }
    }
    this.rebuildAuthorizedWorkspaces();
  }

  private authorizeCoworkDirectoryIfExists(rawDir: string | undefined): void {
    const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
    if (!trimmed || trimmed.includes("\0")) return;
    const resolved = path.resolve(trimmed);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (path.dirname(canonical) === canonical) return;
    try {
      if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) return;
      this.coworkAuthorizedRoots.add(resolved);
      this.coworkAuthorizedRoots.add(canonical);
    } catch (err) {
      console.warn(
        "[desktop-runtime] skipping unreadable cowork directory:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  authorizeCoworkFoldersFromSettings(settings: DesktopSettings): void {
    // 每次设置更新重建 cowork 授权集合，确保用户移除的 trustedFolders 立即丧失授权
    this.coworkAuthorizedRoots.clear();
    this.authorizeCoworkDirectoryIfExists(settings.cowork.artifactsDir);
    for (const folder of settings.cowork.trustedFolders) {
      this.authorizeCoworkDirectoryIfExists(folder);
    }
    this.rebuildAuthorizedWorkspaces();
  }

  getAuthorizedWorkspaceRoots(): string[] {
    return [...this.authorizedWorkspaces];
  }

  private matchAuthorizedCanonical(candidatePath: string): { resolved: string; canonical: string } | null {
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return null;
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (isRootFilesystemPath(canonical) || path.dirname(canonical) === canonical) {
      return null;
    }
    for (const root of this.authorizedWorkspaces) {
      const rootCanonical = this.resolveCanonicalOrAbs(root);
      if (isRootFilesystemPath(rootCanonical) || path.dirname(rootCanonical) === rootCanonical) {
        continue;
      }
      // 仅基于 canonical 边界校验，杜绝字面路径 || canonical 导致工作区内 symlink 指向外部被放行
      if (this.isInsideAuthorizedRoot(rootCanonical, canonical)) {
        return { resolved, canonical };
      }
    }
    return null;
  }

  isAuthorizedPath(candidatePath: string): boolean {
    return this.matchAuthorizedCanonical(candidatePath) !== null;
  }

  assertAuthorizedWorkspace(cwd: string | undefined, label: string = "cwd"): string {
    const raw = typeof cwd === "string" ? cwd.trim() : "";
    if (!raw) {
      throw new Error(`Missing workspace ${label}`);
    }
    if (raw.includes("\0")) {
      throw new Error(`Invalid workspace ${label}: NUL byte rejected`);
    }
    const matched = this.matchAuthorizedCanonical(raw);
    if (matched) {
      return matched.resolved;
    }
    throw new Error(
      `Unauthorized workspace ${label}: ${raw} (must belong to defaultCwd or an explicitly switched workspace)`
    );
  }

  switchWorkspace(params: { cwd: string }): { ok: boolean; cwd: string } {
    const raw = typeof params?.cwd === "string" ? params.cwd.trim() : "";
    if (!raw) {
      throw new Error("Workspace cwd is required");
    }
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${raw}`);
    }
    if (path.dirname(canonical) === canonical) {
      throw new Error(`Refusing to authorize filesystem root as workspace: ${raw}`);
    }
    this.authorizeWorkspace(resolved);
    this.activeWorkspaceCwd = resolved;
    return { ok: true, cwd: resolved };
  }

  recordWorkspace(cwd: string | undefined): void {
    if (!cwd) return;
    const resolved = path.resolve(cwd);
    if (
      this.isScratchWorkspace(resolved) ||
      isInternalWorktreePath(resolved) ||
      isRootFilesystemPath(resolved) ||
      !isExistingDirectory(resolved)
    ) {
      return;
    }
    const targetKey = normalizePathForCompare(resolved);
    for (let i = this.recentWorkspaces.length - 1; i >= 0; i -= 1) {
      if (normalizePathForCompare(this.recentWorkspaces[i]) === targetKey) {
        this.recentWorkspaces.splice(i, 1);
      }
    }
    this.recentWorkspaces.unshift(resolved);
    if (this.recentWorkspaces.length > 8) {
      this.recentWorkspaces.length = 8;
    }
    try {
      upsertProjectInRegistry({
        projectPath: resolved,
        touchLastOpened: true,
        requireExistingDir: true,
        projectsFile: this.projectsFile
      });
    } catch (err) {
      console.warn(
        "[desktop-runtime] project registry persistence skipped:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}
