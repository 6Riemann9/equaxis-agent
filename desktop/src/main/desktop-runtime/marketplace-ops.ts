import path from "node:path";
import type * as P from "../../shared/protocol.js";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
import { importRepoModule } from "../paths.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

interface MarketplaceRegistryData {
  schemaVersion: 1;
  registryId: string;
  publisher: string;
  publicKeys: Record<string, string>;
  packages: P.MarketplacePackageManifest[];
}

interface ExtensionMarketplaceModule {
  loadMarketplaceRegistry: (opts: {
    projectRoot?: string;
    registryPath?: string;
    registryUrl?: string;
    allowBuiltinFallback?: boolean;
  }) => Promise<{ source: "project" | "url" | "builtin"; registryPath?: string; registry: MarketplaceRegistryData }>;
  readMarketplaceLock: (projectRoot: string) => P.MarketplaceInstalledLock;
  searchMarketplaceCatalog: (opts: {
    registry: MarketplaceRegistryData;
    query?: string;
    kind?: string;
    installedLock?: P.MarketplaceInstalledLock;
  }) => P.MarketplacePackageSummary[];
  verifyMarketplacePackageSignature: (
    pkg: unknown,
    opts?: { publicKeys?: Record<string, string> }
  ) => P.MarketplaceSignatureReport;
  auditPackagePermissionSurface: (pkg: unknown) => P.MarketplacePermissionAuditReport;
  dryRunMarketplacePackage: (opts: {
    pkg: unknown;
    registry?: MarketplaceRegistryData;
  }) => P.MarketplaceReviewResult;
  installMarketplacePackage: (opts: {
    projectRoot: string;
    pkg: unknown;
    registry?: MarketplaceRegistryData;
  }) => P.MarketplaceInstallResult;
  rollbackMarketplacePackage: (opts: {
    projectRoot: string;
    packageId: string;
    targetVersion?: string;
  }) => P.MarketplaceRollbackResult;
}

export interface MarketplaceOpsContext {
  repoRoot: string;
  defaultCwd: string;
  workspaceAuth: WorkspaceAuthManager;
}

function resolveProjectRoot(ctx: MarketplaceOpsContext, rawCwd?: string): string {
  const candidate = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : ctx.defaultCwd;
  return ctx.workspaceAuth.assertAuthorizedWorkspace(candidate, "cwd");
}

function resolveSafeRegistryPath(ctx: MarketplaceOpsContext, projectRoot: string, rawPath?: string): string | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  const resolved = path.resolve(projectRoot, rawPath.trim());
  const normResolved = normalizeFsPath(resolved);
  const normRoot = normalizeFsPath(projectRoot);
  const inProject =
    isSameFsPath(resolved, projectRoot) || normResolved.startsWith(`${normRoot}${path.sep}`);
  if (!inProject && !ctx.workspaceAuth.isAuthorizedPath(resolved)) {
    throw new Error(`Unauthorized registryPath outside workspace: ${rawPath}`);
  }
  return resolved;
}

function selectPackageFromRegistry(
  registry: MarketplaceRegistryData,
  packageId?: string,
  version?: string
): P.MarketplacePackageManifest | undefined {
  const cleanId = typeof packageId === "string" ? packageId.trim() : "";
  if (!cleanId) return undefined;
  const matches = registry.packages.filter((item) => item?.id === cleanId);
  if (matches.length === 0) return undefined;
  if (typeof version === "string" && version.trim()) {
    return matches.find((item) => item?.version === version.trim());
  }
  return matches[0];
}

async function loadMarketplaceBundle(
  ctx: MarketplaceOpsContext,
  params: { cwd?: string; registryPath?: string; registryUrl?: string }
) {
  const projectRoot = resolveProjectRoot(ctx, params?.cwd);
  const registryPath = resolveSafeRegistryPath(ctx, projectRoot, params?.registryPath);
  const registryUrl = typeof params?.registryUrl === "string" && params.registryUrl.trim() ? params.registryUrl.trim() : undefined;
  const mod = await importRepoModule<ExtensionMarketplaceModule>("src/extension-marketplace.mjs", ctx.repoRoot);
  const loaded = await mod.loadMarketplaceRegistry({
    projectRoot,
    registryPath,
    registryUrl,
    allowBuiltinFallback: !registryPath && !registryUrl
  });
  return { mod, projectRoot, loaded };
}

export async function marketplaceCatalogOperation(
  ctx: MarketplaceOpsContext,
  params: P.MarketplaceCatalogParams
): Promise<P.MarketplaceCatalogResult> {
  const { mod, projectRoot, loaded } = await loadMarketplaceBundle(ctx, params);
  const lock = mod.readMarketplaceLock(projectRoot);
  const packages = mod.searchMarketplaceCatalog({
    registry: loaded.registry,
    query: params?.query ?? "",
    kind: params?.kind ?? "all",
    installedLock: lock
  });
  return {
    ok: true,
    registryId: loaded.registry.registryId,
    publisher: loaded.registry.publisher,
    source: loaded.source,
    packages,
    lock
  };
}

export async function marketplaceReviewOperation(
  ctx: MarketplaceOpsContext,
  params: P.MarketplaceReviewParams
): Promise<P.MarketplaceReviewResult> {
  const { mod, loaded } = await loadMarketplaceBundle(ctx, params);
  const targetPkg = params?.pkg ?? selectPackageFromRegistry(loaded.registry, params?.packageId, params?.version);
  if (!targetPkg) {
    return {
      ok: false,
      code: "PACKAGE_NOT_FOUND",
      reason: `Package not found in marketplace: ${String(params?.packageId ?? "<unspecified>")}`,
      dryRun: params?.dryRun !== false,
      packageId: params?.packageId
    };
  }
  if (params?.dryRun === false) {
    const verification = mod.verifyMarketplacePackageSignature(targetPkg, { publicKeys: loaded.registry.publicKeys });
    if (!verification.ok) {
      return {
        ok: false,
        code: verification.code,
        reason: verification.reason,
        dryRun: false,
        packageId: (targetPkg as { id?: string }).id,
        version: (targetPkg as { version?: string }).version,
        verification
      };
    }
    const auditReport = mod.auditPackagePermissionSurface(targetPkg);
    return {
      ok: auditReport.ok,
      code: auditReport.ok ? "OK" : "UNDECLARED_PERMISSION",
      ...(auditReport.ok ? {} : { reason: auditReport.summary }),
      dryRun: false,
      packageId: (targetPkg as { id?: string }).id,
      version: (targetPkg as { version?: string }).version,
      kind: (targetPkg as { kind?: P.MarketplacePackageKind }).kind,
      verification,
      auditReport
    };
  }
  return mod.dryRunMarketplacePackage({ pkg: targetPkg, registry: loaded.registry });
}

export async function marketplaceInstallOperation(
  ctx: MarketplaceOpsContext,
  params: P.MarketplaceInstallParams
): Promise<P.MarketplaceInstallResult> {
  const { mod, projectRoot, loaded } = await loadMarketplaceBundle(ctx, params);
  const targetPkg = params?.pkg ?? selectPackageFromRegistry(loaded.registry, params?.packageId, params?.version);
  if (!targetPkg) {
    return {
      ok: false,
      code: "PACKAGE_NOT_FOUND",
      reason: `Package not found in marketplace: ${String(params?.packageId ?? "<unspecified>")}`,
      packageId: params?.packageId
    };
  }
  return mod.installMarketplacePackage({
    projectRoot,
    pkg: targetPkg,
    registry: loaded.registry
  });
}

export async function marketplaceRollbackOperation(
  ctx: MarketplaceOpsContext,
  params: P.MarketplaceRollbackParams
): Promise<P.MarketplaceRollbackResult> {
  const projectRoot = resolveProjectRoot(ctx, params?.cwd);
  const mod = await importRepoModule<ExtensionMarketplaceModule>("src/extension-marketplace.mjs", ctx.repoRoot);
  return mod.rollbackMarketplacePackage({
    projectRoot,
    packageId: String(params?.packageId ?? "").trim(),
    targetVersion: typeof params?.targetVersion === "string" && params.targetVersion.trim() ? params.targetVersion.trim() : undefined
  });
}
