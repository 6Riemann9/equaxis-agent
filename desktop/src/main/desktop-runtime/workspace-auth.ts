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
      return resolved;
    }
  }

  private isInsideAuthorizedRoot(authRoot: string, target: string): boolean {
    const rel = path.relative(authRoot, target);
    if (rel === "") return true;
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  isScratchWorkspace(cwd: string | undefined): boolean {
    if (!cwd) return false;
    return normalizePathForCompare(cwd) === normalizePathForCompare(this.scratchSessionsDir);
  }

  authorizeDirectoryOnly(cwd: string | undefined): string | null {
    if (!cwd) return null;
    const resolved = path.resolve(cwd);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    this.authorizedWorkspaces.add(resolved);
    this.authorizedWorkspaces.add(canonical);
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
      this.authorizedWorkspaces.add(resolved);
      this.authorizedWorkspaces.add(canonical);
      this.registeredWorkspaceRoots.add(resolved);
      if (this.recentWorkspaces.length < 8 && !this.recentWorkspaces.includes(resolved)) {
        this.recentWorkspaces.push(resolved);
      }
    }
  }

  authorizeWorkspace(cwd: string | undefined): string | null {
    if (!cwd) return null;
    if (this.isScratchWorkspace(cwd) || isInternalWorktreePath(cwd)) {
      return this.authorizeDirectoryOnly(cwd);
    }
    const resolved = path.resolve(cwd);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    this.authorizedWorkspaces.add(resolved);
    this.authorizedWorkspaces.add(canonical);
    if (isExistingDirectory(resolved) && !isRootFilesystemPath(resolved)) {
      this.registeredWorkspaceRoots.add(resolved);
    }
    this.recordWorkspace(resolved);
    return resolved;
  }

  private authorizeNonRootDirectoryIfExists(rawDir: string | undefined): void {
    const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
    if (!trimmed || trimmed.includes("\0")) return;
    const resolved = path.resolve(trimmed);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (path.dirname(canonical) === canonical) return;
    try {
      if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) return;
      this.authorizedWorkspaces.add(resolved);
      this.authorizedWorkspaces.add(canonical);
    } catch (err) {
      console.warn(
        "[desktop-runtime] skipping unreadable cowork directory:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  authorizeCoworkFoldersFromSettings(settings: DesktopSettings): void {
    this.authorizeNonRootDirectoryIfExists(settings.cowork.artifactsDir);
    for (const folder of settings.cowork.trustedFolders) {
      this.authorizeNonRootDirectoryIfExists(folder);
    }
  }

  getAuthorizedWorkspaceRoots(): string[] {
    return [...this.authorizedWorkspaces];
  }

  isAuthorizedPath(candidatePath: string): boolean {
    const resolved = path.resolve(candidatePath);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    for (const root of this.authorizedWorkspaces) {
      if (
        this.isInsideAuthorizedRoot(root, resolved) ||
        this.isInsideAuthorizedRoot(root, canonical)
      ) {
        return true;
      }
    }
    return false;
  }

  assertAuthorizedWorkspace(cwd: string | undefined, label: string = "cwd"): string {
    const raw = typeof cwd === "string" ? cwd.trim() : "";
    if (!raw) {
      throw new Error(`Missing workspace ${label}`);
    }
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    for (const root of this.authorizedWorkspaces) {
      if (
        this.isInsideAuthorizedRoot(root, resolved) ||
        this.isInsideAuthorizedRoot(root, canonical)
      ) {
        return resolved;
      }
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
    const idx = this.recentWorkspaces.indexOf(resolved);
    if (idx !== -1) this.recentWorkspaces.splice(idx, 1);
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
