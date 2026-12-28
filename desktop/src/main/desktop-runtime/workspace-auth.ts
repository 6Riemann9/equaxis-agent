import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveExplicitAgentDir } from "#protocol/equaxis-paths";
import type { DesktopSettings } from "../../shared/protocol.js";
import {
  isExistingDirectory,
  isInternalCompanionWorkspacePath,
  isInternalWorktreePath,
  isRootFilesystemPath,
  normalizePathForCompare,
  readProjectRegistry,
  touchRegisteredProject
} from "../projects-service.js";
import { defaultEquaxisHomeDir, ensureDesktopGitInfoExcludeRules } from "../settings/shared.js";

/**
 * 管理 DesktopRuntime 授权工作区白名单、受信任文件夹与最近工作区记录。
 */
export class WorkspaceAuthManager {
  readonly recentWorkspaces: string[] = [];
  readonly authorizedWorkspaces = new Set<string>();
  readonly registeredWorkspaceRoots = new Set<string>();
  private readonly unavailableRegisteredRoots = new Set<string>();
  private readonly coreAuthorizedRoots = new Set<string>();
  private readonly projectAuthorizedRoots = new Set<string>();
  private readonly coworkAuthorizedRoots = new Set<string>();
  private readonly readOnlyPreviewFiles = new Set<string>();
  private readonly readOnlyPreviewDirs = new Set<string>();
  private readonly zenSessionIds = new Set<string>();
  private readonly projectsFile: string;
  private readonly scratchSessionsDir: string;
  private readonly repoRoot?: string;
  private activeWorkspaceCwd: string;

  constructor(params: {
    defaultCwd: string;
    projectsFile: string;
    scratchSessionsDir: string;
    repoRoot?: string;
  }) {
    this.activeWorkspaceCwd = params.defaultCwd;
    this.projectsFile = params.projectsFile;
    this.scratchSessionsDir = params.scratchSessionsDir;
    this.repoRoot = params.repoRoot;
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

  private isInsideAuthorizedRoot(authRoot: string, target: string): boolean {
    const normRoot = normalizePathForCompare(authRoot);
    const normTarget = normalizePathForCompare(target);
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

  private removeUnavailableRoots(targetKeys: Set<string>): void {
    for (const entry of [...this.unavailableRegisteredRoots]) {
      if (targetKeys.has(normalizePathForCompare(entry))) {
        this.unavailableRegisteredRoots.delete(entry);
      }
    }
  }

  restoreSavedProjectsOnStartup(): void {
    const saved = readProjectRegistry(this.projectsFile);
    for (const project of saved) {
      if (isRootFilesystemPath(project.path)) {
        continue;
      }
      const resolved = path.resolve(project.path);
      const canonical = this.resolveCanonicalOrAbs(resolved);
      if (!isExistingDirectory(project.path)) {
        // 目录已删除或卸载时记录到不可用已注册工作区，避免启动恢复静音丢弃后派发误报未授权
        this.unavailableRegisteredRoots.add(resolved);
        this.unavailableRegisteredRoots.add(canonical);
        continue;
      }
      this.removeUnavailableRoots(
        new Set([normalizePathForCompare(resolved), normalizePathForCompare(canonical)])
      );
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

  authorizeWorkspace(cwd: string | undefined, options?: { initialWorkspace?: boolean }): string | null {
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
    this.removeUnavailableRoots(
      new Set([normalizePathForCompare(resolved), normalizePathForCompare(canonical)])
    );
    this.projectAuthorizedRoots.add(resolved);
    this.projectAuthorizedRoots.add(canonical);
    this.rebuildAuthorizedWorkspaces();
    if (!isInternalWt && this.recordWorkspace(resolved, options?.initialWorkspace)) {
      if (isExistingDirectory(canonical)) {
        ensureDesktopGitInfoExcludeRules(canonical, { ownPackageRoot: this.repoRoot });
      }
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
    this.removeUnavailableRoots(removedKeys);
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

  private matchPathAgainstRoots(
    candidatePath: string,
    roots: Iterable<string>
  ): { resolved: string; canonical: string } | null {
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return null;
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (isRootFilesystemPath(canonical) || path.dirname(canonical) === canonical) {
      return null;
    }
    for (const root of roots) {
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

  private matchAuthorizedCanonical(candidatePath: string): { resolved: string; canonical: string } | null {
    return this.matchPathAgainstRoots(candidatePath, this.authorizedWorkspaces);
  }

  private matchUnavailableRegisteredCanonical(
    candidatePath: string
  ): { resolved: string; canonical: string } | null {
    return this.matchPathAgainstRoots(candidatePath, this.unavailableRegisteredRoots);
  }

  private isSensitiveExternalPath(canonicalPath: string): boolean {
    const rawNorm = normalizePathForCompare(canonicalPath);
    const norm =
      process.platform === "win32"
        ? rawNorm.replace(/^\\\\[?.]\\unc\\/i, "\\\\").replace(/^\\\\[?.]\\/, "")
        : rawNorm;
    if (
      process.platform === "win32" &&
      (/^\\\\[?.]\\(?!unc\\|[a-z]:\\)/i.test(rawNorm) ||
        /^\\\\[^\\]+\\(?:[a-z]\$|admin\$|ipc\$)(?:\\|$)/i.test(norm))
    ) {
      return true;
    }
    if (isRootFilesystemPath(norm) || path.dirname(norm) === norm) {
      return true;
    }
    const homeNorm = normalizePathForCompare(this.resolveCanonicalOrAbs(os.homedir()));
    const homeParentNorm = normalizePathForCompare(path.dirname(this.resolveCanonicalOrAbs(os.homedir())));
    if (norm === homeNorm || norm === homeParentNorm) {
      return true;
    }
    if (
      process.platform === "win32" &&
      /^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata\\microsoft\\crypto)(?:\\|$)/i.test(
        norm
      )
    ) {
      return true;
    }
    const systemRoots =
      process.platform === "win32"
        ? Array.from(
            new Set(
              [
                "c:\\windows",
                "c:\\program files",
                "c:\\program files (x86)",
                process.env.SystemRoot,
                process.env.WINDIR,
                process.env.ProgramFiles,
                process.env["ProgramFiles(x86)"]
              ]
                .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                .map((v) =>
                  normalizePathForCompare(this.resolveCanonicalOrAbs(v))
                    .replace(/^\\\\[?.]\\unc\\/i, "\\\\")
                    .replace(/^\\\\[?.]\\/, "")
                )
            )
          )
        : ["/etc", "/proc", "/sys", "/dev"];
    for (const sysRoot of systemRoots) {
      if (norm === sysRoot || norm.startsWith(`${sysRoot}${path.sep}`)) {
        return true;
      }
    }
    // 阻断外部 Equaxis / Pi 全局状态与凭据目录（已授权项目工作区内部路径由 isReadOnlyPreviewPath 提前放行，不受影响）
    const sensitiveRoots = [defaultEquaxisHomeDir()];
    const explicitAgentDir = resolveExplicitAgentDir(process.env);
    if (explicitAgentDir) sensitiveRoots.push(explicitAgentDir);
    for (const rawRoot of sensitiveRoots) {
      const rootCanon = this.resolveCanonicalOrAbs(rawRoot);
      if (this.isInsideAuthorizedRoot(rootCanon, norm)) {
        return true;
      }
    }
    const segments = norm.split(/[/\\]+/).filter(Boolean);
    const sensitiveDirs = new Set([
      ".ssh",
      ".gnupg",
      ".aws",
      ".kube",
      ".docker",
      ".azure",
      ".gcloud",
      ".equaxis",
      ".pi"
    ]);
    if (segments.some((seg) => sensitiveDirs.has(seg.toLowerCase()))) {
      return true;
    }
    const base = path.basename(norm).toLowerCase();
    const parentBase = segments.length >= 2 ? segments[segments.length - 2].toLowerCase() : "";
    if (
      base === ".env" ||
      base.startsWith(".env.") ||
      base === ".netrc" ||
      base === ".npmrc" ||
      base === ".pypirc" ||
      base.endsWith(".pem") ||
      base.endsWith(".key") ||
      base.endsWith(".p12") ||
      base.endsWith(".pfx") ||
      base.endsWith(".kdbx") ||
      base.startsWith("id_rsa") ||
      base.startsWith("id_ed25519") ||
      base === "auth.json" ||
      base === "vault.json" ||
      base === "magpie.json" ||
      base === "pa-node.json" ||
      base === "pa-fleet.json" ||
      base === "pa-config.json" ||
      base === "trust.json" ||
      base === "desktop-pending-queues.json" ||
      base === "hub.token" ||
      base === "token.json" ||
      (base === "token" && parentBase === "hub") ||
      base === "credentials.json" ||
      base === "credentials.enc"
    ) {
      return true;
    }
    return false;
  }

  private isSafeReadOnlyPreviewDir(dirCanonical: string): boolean {
    if (isRootFilesystemPath(dirCanonical) || path.dirname(dirCanonical) === dirCanonical) {
      return false;
    }
    if (this.isSensitiveExternalPath(dirCanonical)) {
      return false;
    }
    const norm = normalizePathForCompare(dirCanonical);
    const homeNorm = normalizePathForCompare(this.resolveCanonicalOrAbs(os.homedir()));
    const homeParentNorm = normalizePathForCompare(path.dirname(this.resolveCanonicalOrAbs(os.homedir())));
    return norm !== homeNorm && norm !== homeParentNorm;
  }

  /** 注册当前会话工具调用真实访问过的非敏感外部文件/目录，仅用于只读预览 */
  authorizeReadOnlyPreviewPath(candidatePath: string | undefined): string | null {
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return null;
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (this.isSensitiveExternalPath(canonical)) return null;
    try {
      if (!fs.existsSync(canonical)) return null;
      const st = fs.statSync(canonical);
      if (st.isFile()) {
        this.readOnlyPreviewFiles.add(normalizePathForCompare(canonical));
        const fileDir = path.dirname(canonical);
        if (this.isSafeReadOnlyPreviewDir(fileDir)) {
          this.readOnlyPreviewDirs.add(fileDir);
        }
        const projectMarkers = [
          ".git",
          "CMakeLists.txt",
          "package.json",
          "Cargo.toml",
          "pyproject.toml",
          "go.mod"
        ];
        let foundProjectRoot = false;
        let probe = fileDir;
        for (let depth = 0; depth < 4; depth += 1) {
          if (!this.isSafeReadOnlyPreviewDir(probe)) break;
          if (projectMarkers.some((marker) => fs.existsSync(path.join(probe, marker)))) {
            this.readOnlyPreviewDirs.add(probe);
            foundProjectRoot = true;
            break;
          }
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
        if (!foundProjectRoot) {
          const knownSubdirs = new Set([
            "src",
            "include",
            "docs",
            "test",
            "tests",
            "lib",
            "scripts",
            "samples",
            "benchmark",
            "packages",
            "shared",
            "desktop",
            "assets"
          ]);
          const genericContainers = new Set([
            "users",
            "home",
            "tmp",
            "temp",
            "desktop",
            "documents",
            "downloads",
            "scratch",
            "repos",
            "projects",
            "workspaces"
          ]);
          const dirBase = path.basename(fileDir).toLowerCase();
          const parentDir = path.dirname(fileDir);
          const parentBase = path.basename(parentDir).toLowerCase();
          if (
            knownSubdirs.has(dirBase) &&
            !genericContainers.has(parentBase) &&
            this.isSafeReadOnlyPreviewDir(parentDir)
          ) {
            this.readOnlyPreviewDirs.add(parentDir);
          }
        }
        return canonical;
      }
      if (st.isDirectory() && this.isSafeReadOnlyPreviewDir(canonical)) {
        this.readOnlyPreviewDirs.add(canonical);
        return canonical;
      }
    } catch {
      // catch-ok: 无法读取的外部路径忽略注册，保持只读白名单安全收敛
    }
    return null;
  }

  /** 判定路径是否在只读外部预览白名单或已授权工作区内 */
  isReadOnlyPreviewPath(candidatePath: string): boolean {
    if (this.isAuthorizedPath(candidatePath)) return true;
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return false;
    const canonical = this.resolveCanonicalOrAbs(path.resolve(raw));
    if (this.isSensitiveExternalPath(canonical)) return false;
    if (this.readOnlyPreviewFiles.has(normalizePathForCompare(canonical))) return true;
    for (const dir of this.readOnlyPreviewDirs) {
      if (this.isInsideAuthorizedRoot(dir, canonical)) return true;
    }
    return false;
  }

  /** 返回当前会话只读外部预览白名单目录（按登记顺序） */
  getReadOnlyPreviewDirs(): string[] {
    return [...this.readOnlyPreviewDirs];
  }

  /** 判断目标路径是否命中系统敏感目录或凭据文件 */
  isSensitivePath(candidatePath: string): boolean {
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return true;
    const canonical = this.resolveCanonicalOrAbs(path.resolve(raw));
    return this.isSensitiveExternalPath(canonical);
  }

  /** 更新指定会话是否处于 Zen 无限制只读预览状态 */
  setSessionZenMode(sessionId: string, enabled: boolean): void {
    const id = String(sessionId ?? "").trim();
    if (!id) return;
    if (enabled) this.zenSessionIds.add(id);
    else this.zenSessionIds.delete(id);
  }

  /** 判断当前是否有激活中的 Zen 会话 */
  isZenActive(): boolean {
    return this.zenSessionIds.size > 0;
  }

  /** 查找覆盖目标路径的最具体已授权工作区根目录（未命中返回 null） */
  findMatchingAuthorizedRoot(candidatePath: string): string | null {
    const raw = typeof candidatePath === "string" ? candidatePath.trim() : "";
    if (!raw || raw.includes("\0")) return null;
    const canonical = this.resolveCanonicalOrAbs(path.resolve(raw));
    if (isRootFilesystemPath(canonical) || path.dirname(canonical) === canonical) return null;
    let bestRoot: string | null = null;
    let bestLen = -1;
    for (const root of this.authorizedWorkspaces) {
      const rootCanonical = this.resolveCanonicalOrAbs(root);
      if (isRootFilesystemPath(rootCanonical) || path.dirname(rootCanonical) === rootCanonical) {
        continue;
      }
      if (this.isInsideAuthorizedRoot(rootCanonical, canonical) && rootCanonical.length > bestLen) {
        bestRoot = path.resolve(root);
        bestLen = rootCanonical.length;
      }
    }
    return bestRoot;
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
    const unavailable = this.matchUnavailableRegisteredCanonical(raw);
    if (unavailable) {
      throw new Error(
        `workspace_unavailable: Workspace directory does not exist or is unavailable: ${unavailable.resolved}`
      );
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

  recordWorkspace(cwd: string | undefined, initialWorkspace = false): boolean {
    if (!cwd) return false;
    const resolved = path.resolve(cwd);
    if (
      this.isScratchWorkspace(resolved) ||
      isInternalCompanionWorkspacePath(resolved) ||
      isInternalWorktreePath(resolved) ||
      isRootFilesystemPath(resolved) ||
      !isExistingDirectory(resolved)
    ) {
      return false;
    }
    try {
      if (!touchRegisteredProject(resolved, this.projectsFile, initialWorkspace)) return false;
    } catch (err) {
      console.warn(
        "[desktop-runtime] project registry persistence skipped:",
        err instanceof Error ? err.message : String(err)
      );
      return false;
    }
    this.registeredWorkspaceRoots.add(resolved);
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
    return true;
  }
}
