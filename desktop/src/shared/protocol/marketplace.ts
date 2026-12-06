/**
 * 可信签名扩展市场（.equaxis-registry.json）协议契约：
 * 包含包元数据、Ed25519 验签报告、安装前权限面审阅报告、版本锁及 RPC 入出参。
 */

export type MarketplacePackageKind = "skill" | "mcp" | "hook" | "mcp-app";
export type MarketplaceCapability = "fsRead" | "fsWrite" | "network" | "shell" | "hooks" | "env";

export interface MarketplaceDeclaredPermissions {
  fsRead?: boolean; fsWrite?: boolean; network?: boolean;
  shell?: boolean; hooks?: boolean; env?: boolean;
}

export interface MarketplacePackageManifest {
  id: string; kind: MarketplacePackageKind; version: string; summary: string; tags: string[];
  publisher?: string; keyId: string; sha256: string; signature: string;
  declaredPermissions: MarketplaceDeclaredPermissions;
  files: Record<string, string>;
}

export interface MarketplacePackageSummary {
  id: string; kind: MarketplacePackageKind; version: string; summary: string; tags: string[];
  publisher: string; keyId: string; sha256: string; signature: string;
  declaredPermissions: Required<MarketplaceDeclaredPermissions>;
  fileCount: number; files?: Record<string, string>;
  signatureVerified: boolean; signatureCode: string; signatureReason?: string; keyFingerprint?: string;
  installedVersion: string | null; rollbackAvailable: boolean; historyVersions: string[];
}

export interface MarketplaceSignatureReport {
  ok: boolean;
  code: "OK" | "UNTRUSTED_PUBLISHER" | "HASH_MISMATCH" | "SIGNATURE_INVALID" | "INVALID_PACKAGE";
  reason?: string; keyId?: string; keyFingerprint?: string; computedSha256?: string;
}

export interface MarketplacePermissionFinding {
  capability: MarketplaceCapability; file: string; line: number; pattern: string; snippet: string;
}

export interface MarketplacePermissionAuditReport {
  ok: boolean;
  declaredPermissions: Required<MarketplaceDeclaredPermissions>;
  detectedCapabilities: MarketplaceCapability[];
  undeclaredCapabilities: MarketplaceCapability[];
  unusedDeclaredCapabilities: MarketplaceCapability[];
  findings: MarketplacePermissionFinding[];
  summary: string;
}

export interface MarketplaceLockVersionRecord {
  version: string; installDir: string; sha256: string; keyId: string;
  publisher: string; installedAt: string; declaredPermissions: Required<MarketplaceDeclaredPermissions>;
}

export interface MarketplaceLockEntry extends Omit<MarketplaceLockVersionRecord, "version"> {
  id: string; kind: MarketplacePackageKind; activeVersion: string;
  history: MarketplaceLockVersionRecord[];
}

export interface MarketplaceInstalledLock {
  schemaVersion: 1; updatedAt: string; packages: Record<string, MarketplaceLockEntry>;
}

export interface MarketplaceCatalogParams {
  cwd: string; query?: string; kind?: MarketplacePackageKind | "all";
  registryPath?: string; registryUrl?: string;
}

export interface MarketplaceCatalogResult {
  ok: boolean; registryId: string; publisher: string; source: "project" | "url" | "builtin";
  packages: MarketplacePackageSummary[]; lock: MarketplaceInstalledLock; error?: string;
}

export interface MarketplaceReviewParams {
  cwd: string; packageId?: string; version?: string; pkg?: unknown;
  registryPath?: string; registryUrl?: string; dryRun?: boolean;
}

export interface MarketplaceReviewResult {
  ok: boolean; code: string; reason?: string; dryRun: boolean;
  packageId?: string; version?: string; kind?: MarketplacePackageKind;
  verification?: MarketplaceSignatureReport; auditReport?: MarketplacePermissionAuditReport;
  filesWritten?: string[];
}

export interface MarketplaceInstallParams {
  cwd: string; packageId?: string; version?: string; pkg?: unknown;
  registryPath?: string; registryUrl?: string;
}

export interface MarketplaceInstallResult {
  ok: boolean; code: string; reason?: string; packageId?: string; version?: string;
  installPath?: string; verification?: MarketplaceSignatureReport;
  auditReport?: MarketplacePermissionAuditReport; lock?: MarketplaceInstalledLock;
}

export interface MarketplaceRollbackParams {
  cwd: string; packageId: string; targetVersion?: string;
}

export interface MarketplaceRollbackResult {
  ok: boolean; code: string; reason?: string; packageId: string;
  previousVersion?: string; activeVersion?: string; lock?: MarketplaceInstalledLock;
}
