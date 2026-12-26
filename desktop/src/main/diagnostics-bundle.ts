import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { NON_SECRET_TOKEN_COUNT_KEY_RE, SENSITIVE_KEY_RE, STRUCTURAL_METADATA_KEYS, redactSecretText } from "#protocol/secrets";
import type { DiagnosticBundleExportInput, DiagnosticBundleExportResult, DesktopSettings, StartupTraceSnapshot } from "../shared/protocol.js";
import { defaultEquaxisHomeDir, defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import { readHubLogTailSafe } from "./hub-daemon-fs-utils.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import { resolveDesktopProjectDataDir } from "./settings/shared.js";
import { defaultStartupTracer } from "./startup-trace.js";

export interface ZipArchiveEntryInput {
  name: string;
  content: string | Buffer;
  mtime?: Date;
}

export interface ExportDiagnosticBundleOptions extends DiagnosticBundleExportInput {
  equaxisHomeDir?: string;
  settingsPath?: string;
  settings?: DesktopSettings;
  appVersion?: string;
  piVersion?: string | null;
  repoRoot?: string;
  desktopRoot?: string;
  allowedOutputRoots?: readonly string[];
  startupTrace?: StartupTraceSnapshot;
  doctorReport?: Record<string, unknown>;
  recentLogs?: string | string[];
  now?: Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const dosTime = ((date.getUTCHours() & 0x1f) << 11) | ((date.getUTCMinutes() & 0x3f) << 5) | ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, date.getUTCFullYear()) - 1980) & 0x7f) << 9) | (((date.getUTCMonth() + 1) & 0x0f) << 5) | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(name: string): string {
  const segments = String(name ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");
  return segments.join("/") || "entry.txt";
}

export function buildPkzipArchive(entries: ZipArchiveEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(sanitizeZipEntryName(entry.name), "utf8");
    const rawBytes = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const compressedBytes = zlib.deflateRawSync(rawBytes);
    const crc = computeCrc32(rawBytes);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedBytes.length, 18);
    local.writeUInt32LE(rawBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, compressedBytes);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedBytes.length, 20);
    central.writeUInt32LE(rawBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(0x20, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressedBytes.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function isSensitiveFieldKey(key: string): boolean {
  return Boolean(key && !NON_SECRET_TOKEN_COUNT_KEY_RE.test(key) && SENSITIVE_KEY_RE.test(key));
}

const MAX_REDACT_DEPTH = 32;

function redactStructuredValue(
  value: unknown,
  counter: { count: number },
  keyHint?: string,
  forceRedact = false,
  ancestors: WeakSet<object> = new WeakSet(),
  depth = 0
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "object") {
    if (depth >= MAX_REDACT_DEPTH || ancestors.has(value)) {
      return "[TRUNCATED]";
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) =>
          redactStructuredValue(item, counter, keyHint, forceRedact, ancestors, depth + 1)
        );
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = redactStructuredValue(
          v,
          counter,
          k,
          forceRedact || isSensitiveFieldKey(k),
          ancestors,
          depth + 1
        );
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  if (forceRedact) {
    if (value !== "[REDACTED]") counter.count += 1;
    return "[REDACTED]";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    const cleaned = redactSecretText(value, { mode: "full", structuralKey: keyHint ? STRUCTURAL_METADATA_KEYS.has(keyHint) : false });
    if (cleaned !== value) counter.count += 1;
    return cleaned;
  }
  return value;
}

function serializeAndScrubJson(value: unknown, counter: { count: number }): string {
  const rawJson = JSON.stringify(redactStructuredValue(value, counter), null, 2);
  const finalJson = redactSecretText(rawJson, { mode: "full" });
  if (finalJson !== rawJson) counter.count += 1;
  return finalJson;
}

function scrubLogText(rawText: string, counter: { count: number }): string {
  return rawText.split(/\r?\n/).map((line) => {
    const scrubbed = redactSecretText(line, { mode: "full" })
      .replace(
        /("(?:api[-_]?key|apikey|token|secret|password|passwd|authorization)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
        "$1[REDACTED]$3"
      )
      .replace(
        /(\b(?:api[-_]?key|apikey|token|secret|password|passwd|authorization)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
        "$1[REDACTED]"
      );
    if (scrubbed !== line) counter.count += 1;
    return scrubbed;
  }).join("\n");
}

function resolveCanonicalNearestExisting(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isInsideRootPath(rootDir: string, candidatePath: string): boolean {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCand);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertSafeDiagnosticOutputDir(
  rawOutputDir: string,
  allowedRoots?: readonly string[]
): string {
  const trimmed = rawOutputDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid diagnostic export output directory");
  }
  const resolved = path.resolve(trimmed);
  if (path.dirname(resolved) === resolved) {
    throw new Error(`Refusing diagnostic export to filesystem root: ${resolved}`);
  }
  const canonical = resolveCanonicalNearestExisting(resolved);
  if (path.dirname(canonical) === canonical) {
    throw new Error(`Refusing diagnostic export to filesystem root: ${canonical}`);
  }
  if (allowedRoots && allowedRoots.length > 0) {
    const permitted = allowedRoots.some((root) => {
      if (!root || typeof root !== "string") return false;
      const canonicalRoot = resolveCanonicalNearestExisting(root);
      if (path.dirname(canonicalRoot) === canonicalRoot) return false;
      return isInsideRootPath(canonicalRoot, canonical);
    });
    if (!permitted) {
      throw new Error(
        `Unauthorized diagnostic export directory: ${rawOutputDir} (must be within an authorized workspace or safe diagnostics directory)`
      );
    }
  }
  return resolved;
}

function resolvePiVersion(
  desktopRoot?: string,
  explicitPiVersion?: string | null,
  repoRoot?: string
): string | null {
  if (explicitPiVersion !== undefined) return explicitPiVersion;
  const candidates = [
    repoRoot,
    desktopRoot,
    desktopRoot ? path.dirname(desktopRoot) : undefined,
    desktopRoot ? path.dirname(path.dirname(desktopRoot)) : undefined,
    process.cwd()
  ].filter((v): v is string => Boolean(v));
  const seenBases = new Set<string>();
  const searchBases = candidates.filter((base) => {
    const resolved = path.resolve(base);
    if (seenBases.has(resolved)) return false;
    seenBases.add(resolved);
    return true;
  });

  const pkgNames = ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"] as const;
  for (const pkgName of pkgNames) {
    const [scope, name] = pkgName.split("/");
    for (const base of searchBases) {
      const files = [
        path.join(base, "node_modules", scope, name, "package.json"),
        path.join(base, "package.json")
      ];
      for (const filePath of files) {
        try {
          if (!fs.existsSync(filePath)) continue;
          const pkg = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
            name?: string;
            version?: string;
            dependencies?: Record<string, string>;
          };
          if (pkg.name === pkgName && typeof pkg.version === "string" && pkg.version.trim()) {
            return pkg.version.trim();
          }
          const depVer = pkg.dependencies?.[pkgName];
          if (typeof depVer === "string" && depVer.trim()) {
            return depVer.trim();
          }
        } catch {
          // catch-ok: optional package metadata lookup falls back to next candidate
        }
      }
    }
  }
  return null;
}

function resolveAppVersion(desktopRoot?: string, explicitAppVersion?: string): string {
  if (explicitAppVersion) return explicitAppVersion;
  const pkgPath = desktopRoot ? path.join(desktopRoot, "package.json") : path.resolve(process.cwd(), "package.json");
  try {
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
    }
  } catch {
    // catch-ok: fallback version used if package.json cannot be read
  }
  return "0.0.0";
}

const MAX_DIAGNOSTIC_LOGS_BYTES = 256 * 1024;
const DIAGNOSTIC_LOG_TAIL_LINES = 150;

async function resolveProjectTelemetryFiles(
  homeDir: string,
  cwd: string | undefined,
  repoRoot: string | undefined
): Promise<Array<{ label: string; fullPath: string }>> {
  const targetCwd = cwd?.trim() || process.cwd();
  const normalizedHome = path.resolve(homeDir);
  const userHome =
    path.basename(normalizedHome).toLowerCase() === ".equaxis"
      ? path.dirname(normalizedHome)
      : normalizedHome;
  const dirs: string[] = [];
  try {
    const mod = await importRepoModule<{
      listTelemetryCandidateDirs?: (opts: { cwd?: string; homeDir?: string }) => string[];
    }>("packages/observability/index.mjs", repoRoot ?? resolveRepoRoot());
    if (typeof mod?.listTelemetryCandidateDirs === "function") {
      dirs.push(...mod.listTelemetryCandidateDirs({ cwd: targetCwd, homeDir: userHome }));
    }
  } catch {
    // catch-ok: packaged fallback uses local desktop project path helper
  }
  if (dirs.length === 0) {
    dirs.push(
      path.join(resolveDesktopProjectDataDir(targetCwd, userHome), "telemetry"),
      path.join(path.resolve(targetCwd), ".equaxis", "telemetry"),
      path.join(path.resolve(targetCwd), ".pi", "telemetry")
    );
  }
  if (path.basename(normalizedHome).toLowerCase() !== ".equaxis") {
    const slugDir = path.basename(resolveDesktopProjectDataDir(targetCwd, userHome));
    dirs.push(path.join(normalizedHome, "projects", slugDir, "telemetry"));
  }
  const seen = new Set<string>();
  const files: Array<{ label: string; fullPath: string }> = [];
  for (const dir of dirs) {
    const fullPath = path.resolve(dir, "events.jsonl");
    const key = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({
      label: `${path.basename(path.dirname(dir))}/${path.basename(dir)}/events.jsonl`,
      fullPath
    });
  }
  return files;
}

async function collectRecentLogs(
  homeDir: string,
  explicitLogs: string | string[] | undefined,
  startupTrace: StartupTraceSnapshot,
  options: { cwd?: string; repoRoot?: string } = {}
): Promise<string> {
  if (typeof explicitLogs === "string") return explicitLogs;
  if (Array.isArray(explicitLogs)) return explicitLogs.join("\n");

  const chunks: string[] = [];
  const seenFiles = new Set<string>();
  let totalBytes = 0;

  const appendTailSection = (label: string, fullPath: string): void => {
    if (totalBytes >= MAX_DIAGNOSTIC_LOGS_BYTES) return;
    const key = process.platform === "win32" ? path.resolve(fullPath).toLowerCase() : path.resolve(fullPath);
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    const tail = readHubLogTailSafe(fullPath, DIAGNOSTIC_LOG_TAIL_LINES).trim();
    if (!tail) return;
    let section = `=== ${label} ===\n${tail}`;
    const remaining = MAX_DIAGNOSTIC_LOGS_BYTES - totalBytes;
    if (Buffer.byteLength(section, "utf8") > remaining) {
      section = Buffer.from(section, "utf8").subarray(0, remaining).toString("utf8");
    }
    chunks.push(section);
    totalBytes += Buffer.byteLength(section, "utf8");
  };

  const runtimeLogs = [
    { label: "hub/hub.log", fullPath: path.join(homeDir, "hub", "hub.log") },
    { label: "pa-hub/hub.log", fullPath: path.join(homeDir, "pa-hub", "hub.log") },
    { label: "launcher/launcher.log", fullPath: path.join(homeDir, "launcher", "launcher.log") }
  ];
  for (const item of runtimeLogs) {
    appendTailSection(item.label, item.fullPath);
  }

  for (const dir of [path.join(homeDir, "logs"), path.join(homeDir, "telemetry")]) {
    try {
      if (!fs.existsSync(dir)) continue;
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:log|txt|jsonl)$/i.test(e.name))
        .map((e) => ({
          name: e.name,
          full: path.join(dir, e.name),
          mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs
        }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 3);
      for (const item of entries) {
        appendTailSection(item.name, item.full);
      }
    } catch {
      // catch-ok: missing or unreadable log files do not block diagnostic export
    }
  }

  const telemetryFiles = await resolveProjectTelemetryFiles(homeDir, options.cwd, options.repoRoot);
  for (const item of telemetryFiles) {
    appendTailSection(item.label, item.fullPath);
  }

  if (chunks.length === 0) {
    const traceLines = startupTrace.stages.map((s) => `[startup-trace] ${s.stage}: ${s.offsetMs}ms (+${s.deltaMs}ms)`).join("\n");
    return traceLines || "[diagnostics] No desktop log files found.";
  }
  return chunks.join("\n\n");
}

function buildDoctorReport(homeDir: string, settingsFile: string, startupTrace: StartupTraceSnapshot, cwd?: string, explicit?: Record<string, unknown>): Record<string, unknown> {
  if (explicit) return explicit;
  return {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    uptimeMs: Math.round(process.uptime() * 1000),
    cwd: cwd ?? null,
    checks: {
      equaxisHomeExists: fs.existsSync(homeDir),
      settingsFileExists: fs.existsSync(settingsFile),
      startupStageCount: startupTrace.stages.length,
      startupCompleted: startupTrace.stages.some((item) => item.stage === "windowReady")
    },
    startupTotalMs: startupTrace.totalElapsedMs
  };
}

function formatBundleTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export async function exportDiagnosticBundle(options: ExportDiagnosticBundleOptions = {}): Promise<DiagnosticBundleExportResult> {
  const now = options.now ?? new Date();
  const homeDir = options.equaxisHomeDir ?? defaultEquaxisHomeDir();
  const settingsFile = options.settingsPath ?? defaultSettingsPath();
  const rawOutputDir = options.outputDir?.trim() || path.join(homeDir, "diagnostics");
  const outputDir = assertSafeDiagnosticOutputDir(rawOutputDir, options.allowedOutputRoots);
  fs.mkdirSync(outputDir, { recursive: true });

  const settings = options.settings ?? readDesktopSettings(settingsFile);
  const startupTrace = options.startupTrace ?? defaultStartupTracer.snapshot();
  const versionInfo = {
    appVersion: resolveAppVersion(options.desktopRoot, options.appVersion),
    nodeVersion: process.version,
    electronVersion: process.versions.electron ?? null,
    piVersion: resolvePiVersion(options.desktopRoot, options.piVersion, options.repoRoot),
    platform: process.platform,
    arch: process.arch,
    exportedAt: now.toISOString()
  };
  const doctorReport = buildDoctorReport(homeDir, settingsFile, startupTrace, options.cwd, options.doctorReport);
  const rawLogs = await collectRecentLogs(homeDir, options.recentLogs, startupTrace, {
    cwd: options.cwd,
    repoRoot: options.repoRoot
  });

  const counter = { count: 0 };
  const archiveEntries: ZipArchiveEntryInput[] = [
    { name: "desktop-settings.json", content: serializeAndScrubJson(settings, counter), mtime: now },
    { name: "startup-trace.json", content: serializeAndScrubJson(startupTrace, counter), mtime: now },
    { name: "version-info.json", content: serializeAndScrubJson(versionInfo, counter), mtime: now },
    { name: "doctor-report.json", content: serializeAndScrubJson(doctorReport, counter), mtime: now },
    { name: "recent-logs.txt", content: scrubLogText(rawLogs, counter), mtime: now }
  ];

  const zipBuffer = buildPkzipArchive(archiveEntries);
  const fileName = `equaxis-diagnostics-${formatBundleTimestamp(now)}.zip`;
  const filePath = path.join(outputDir, fileName);
  fs.writeFileSync(filePath, zipBuffer);

  return {
    ok: true,
    filePath,
    fileName,
    byteLength: zipBuffer.length,
    entryCount: archiveEntries.length,
    entries: archiveEntries.map((item) => item.name),
    redactedCount: counter.count,
    generatedAt: now.toISOString()
  };
}
