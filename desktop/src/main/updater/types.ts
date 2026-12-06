/** 支持的桌面端自动更新发布通道 */
export const UPDATE_CHANNELS = ["stable", "beta"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** GitHub Releases 默认可信托管主机白名单 */
export const DEFAULT_TRUSTED_UPDATE_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "api.github.com"
] as const;

export const DEFAULT_GITHUB_OWNER = "6Riemann9";
export const DEFAULT_GITHUB_REPO = "equaxis-agent";
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_BLOCKMAP_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_BLOCKMAP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export type AutoUpdaterErrorCode =
  | "ERR_INVALID_CHANNEL"
  | "ERR_INVALID_SEMVER"
  | "ERR_DOWNGRADE_BLOCKED"
  | "ERR_CHANNEL_MISMATCH"
  | "ERR_UNTRUSTED_ORIGIN"
  | "ERR_SSRF_BLOCKED"
  | "ERR_REDIRECT_BLOCKED"
  | "ERR_INVALID_MANIFEST"
  | "ERR_ARTIFACT_NOT_FOUND"
  | "ERR_CHECKSUM_MISMATCH"
  | "ERR_SIZE_MISMATCH"
  | "ERR_DELTA_BLOCK_MISMATCH"
  | "ERR_INVALID_BLOCKMAP"
  | "ERR_HTTP_STATUS"
  | "ERR_SIGNATURE_MISMATCH";

export class AutoUpdaterError extends Error {
  readonly code: AutoUpdaterErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AutoUpdaterErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AutoUpdaterError";
    this.code = code;
    this.details = details;
  }
}

export interface ParsedSemVer {
  raw: string;
  normalized: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
}

export interface UpdateArtifactEntry {
  url: string;
  sha512: string;
  size?: number;
  blockMapSize?: number;
}

export interface UpdateManifest {
  version: string;
  files: UpdateArtifactEntry[];
  path: string;
  sha512: string;
  releaseDate?: string;
}

export interface BlockmapFileEntry {
  name: string;
  offset: number;
  sizes: number[];
  checksums: string[];
}

export interface ParsedBlockmap {
  version: string;
  files: BlockmapFileEntry[];
}

export interface DifferentialBlockPlan {
  totalBytes: number;
  totalBlocks: number;
  reusedBlocks: number;
  downloadBlocks: number;
  reusedBytes: number;
  downloadBytes: number;
  blockOffsets: Array<{ index: number; start: number; end: number; size: number; checksum: string; reused: boolean }>;
  downloadRanges: Array<{ start: number; end: number; blockIndices: number[] }>;
}

export interface DnsAddressRecord {
  address: string;
  family?: number;
}

export type ResolveHostFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean }
) => Promise<DnsAddressRecord[]>;

export type FetchLikeFn = (
  url: string,
  init?: RequestInit
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}>;

export interface TrustedOriginOptions {
  owner?: string;
  repo?: string;
  allowedHosts?: readonly string[];
  allowGithubReleasesPathOnly?: boolean;
}

export interface AutoUpdaterOptions {
  currentVersion: string;
  channel?: UpdateChannel;
  owner?: string;
  repo?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  downloadDir?: string;
  allowedHosts?: readonly string[];
  fetchImpl?: FetchLikeFn;
  resolveHostImpl?: ResolveHostFn;
  now?: () => Date;
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  channel: UpdateChannel;
  currentVersion: string;
  latestVersion: string;
  metadataUrl: string;
  sha256SumsUrl: string;
  artifact: UpdateArtifactEntry;
  artifactUrl: string;
  blockmapUrl: string | null;
  expectedSha256Hex: string | null;
  expectedSha512Base64: string;
  releaseDate?: string;
}

export interface DownloadedUpdateResult {
  version: string;
  channel: UpdateChannel;
  filePath: string;
  byteLength: number;
  sha256Hex: string;
  sha512Base64: string;
  differentialUsed: boolean;
  reusedBytes: number;
  downloadedBytes: number;
}

export interface AutoUpdaterState {
  status: "idle" | "checking" | "available" | "up-to-date" | "downloading" | "verified" | "error";
  channel: UpdateChannel;
  currentVersion: string;
  availableVersion: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  stagedFilePath: string | null;
  lastKnownGoodVersion: string;
}
