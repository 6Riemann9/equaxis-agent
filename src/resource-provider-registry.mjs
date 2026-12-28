import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRoot } from "#memory";
import { resolveTelemetryRoot } from "#observability";
import { assertPathInsideBase, isSameOrInside } from "#protocol/path-safety";
import {
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { parseResourceUri } from "./resource-uri.mjs";
import { ownPackageRoot } from "./runtime-root.mjs";
import { runStartupPreflight } from "./startup-preflight.mjs";

function readEquaxisPackageVersion(packageRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    return typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function asList(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function normalizeProviderResult(value) {
  if (typeof value === "string") return { text: value, metadata: {} };
  if (!value || typeof value !== "object") return { text: String(value ?? ""), metadata: {} };
  return {
    text: String(value.text ?? value.content ?? ""),
    data: value.data,
    metadata: value.metadata && typeof value.metadata === "object" ? value.metadata : {}
  };
}

function mapLookup(resources, normalized) {
  if (!resources) return null;
  if (resources instanceof Map) return resources.get(normalized) ?? null;
  if (typeof resources === "object") return resources[normalized] ?? null;
  return null;
}

const RUNTIME_ARTIFACTS = new Map([
  ["release/manifest", "release-manifest.json"],
  ["eval/events", "eval-loop/events.jsonl"],
  ["subagents/events", "subagents/events.jsonl"]
]);

const LEGACY_RUNTIME_FALLBACKS = new Map([
  ["protocols/traces", "protocols/traces.jsonl"],
  ["memory/governance", "memory-governance/memories.jsonl"]
]);

function workspacePath(root, target, label) {
  try {
    return assertPathInsideBase(path.resolve(root, target), root).absPath;
  } catch {
    throw new Error(`${label} must stay inside artifact root: ${target}`);
  }
}

export class ResourceProviderRegistry {
  constructor(options = {}) {
    this.providers = new Map();
    this.trace = options.trace ?? (() => {});
  }

  register(scheme, provider, permissions = {}) {
    const normalizedScheme = String(scheme ?? "").toLowerCase();
    if (!normalizedScheme) throw new Error("resource provider scheme is required");
    if (!provider || typeof provider.read !== "function") {
      throw new Error(`resource provider ${normalizedScheme} must expose read(resource, context)`);
    }
    this.providers.set(normalizedScheme, {
      provider,
      permissions: {
        authorities: asList(permissions.authorities),
        enabled: permissions.enabled !== false
      }
    });
  }

  #authorize(resource, entry) {
    if (!entry.permissions.enabled) throw new Error(`resource provider disabled: ${resource.scheme}`);
    const authorities = entry.permissions.authorities;
    if (authorities.length && !authorities.includes(resource.authority)) {
      throw new Error(`resource authority not allowed: ${resource.authority || "<empty>"}`);
    }
  }

  async read(uri, context = {}) {
    const resource = parseResourceUri(uri);
    if (!resource.ok) throw new Error(`invalid resource URI: ${resource.reason}`);
    const entry = this.providers.get(resource.scheme);
    if (!entry) throw new Error(`no provider registered for resource scheme: ${resource.scheme}`);
    this.#authorize(resource, entry);
    const startedAt = new Date().toISOString();
    const value = await entry.provider.read(resource, context);
    const normalized = normalizeProviderResult(value);
    const result = {
      uri: resource.normalized,
      scheme: resource.scheme,
      authority: resource.authority,
      text: normalized.text,
      data: normalized.data,
      metadata: normalized.metadata,
      evidence: [{ uri: resource.normalized, scheme: resource.scheme, authority: resource.authority, provider: resource.scheme }]
    };
    this.trace("resource_read", {
      uri: resource.normalized,
      scheme: resource.scheme,
      authority: resource.authority,
      startedAt,
      bytes: Buffer.byteLength(result.text, "utf8")
    });
    return result;
  }
}

function resolveManagedArtifactPath(key, projectRoot, artifactRoot, options) {
  const resolveTelemetryEvents = () => {
    const telemetryDir = resolveTelemetryRoot({
      cwd: projectRoot,
      storage: options.observabilityStorage,
      rootDir: options.observabilityRootDir
    });
    return path.join(telemetryDir, "events.jsonl");
  };

  const resolveMemoryIndex = () => {
    const memoryDir = resolveMemoryRoot({
      cwd: projectRoot,
      storage: options.memoryStorage,
      rootDir: options.memoryRootDir
    });
    return path.join(memoryDir, "MEMORY.md");
  };

  if (key === "telemetry/events") return resolveTelemetryEvents();
  if (key === "memory/index") return resolveMemoryIndex();

  if (key === "protocols/traces") {
    const modern = resolveTelemetryEvents();
    if (fs.existsSync(modern)) return modern;
    const rel = LEGACY_RUNTIME_FALLBACKS.get(key);
    for (const dir of listProjectRuntimeCandidateDirs(projectRoot)) {
      const candidate = workspacePath(dir, rel, "runtime artifact", projectRoot);
      if (fs.existsSync(candidate)) return candidate;
    }
    return modern;
  }

  if (key === "memory/governance") {
    const modern = resolveMemoryIndex();
    if (fs.existsSync(modern)) return modern;
    const rel = LEGACY_RUNTIME_FALLBACKS.get(key);
    for (const dir of listProjectRuntimeCandidateDirs(projectRoot)) {
      const candidate = workspacePath(dir, rel, "runtime artifact", projectRoot);
      if (fs.existsSync(candidate)) return candidate;
    }
    return modern;
  }

  const mapped = RUNTIME_ARTIFACTS.get(key);
  if (mapped) {
    const candidates = listProjectRuntimeCandidateDirs(projectRoot);
    for (const dir of candidates) {
      const candidate = workspacePath(dir, mapped, "runtime artifact", projectRoot);
      if (fs.existsSync(candidate)) return candidate;
    }
    return workspacePath(candidates[0], mapped, "runtime artifact", projectRoot);
  }
  const relSegments = key.split("/").filter(Boolean);
  const relPath = relSegments.join(path.sep);
  const artifactCandidates = listProjectRuntimeCandidateDirs(projectRoot, {
    rawDir: options.artifactRoot,
    defaultSubdir: "artifacts"
  });
  let firstResolved = null;
  for (const dir of artifactCandidates) {
    const candidate = workspacePath(dir, relPath, "artifact resource", projectRoot);
    if (!firstResolved) firstResolved = candidate;
    if (fs.existsSync(candidate)) return candidate;
  }
  return firstResolved ?? workspacePath(artifactRoot, relPath, "artifact resource", projectRoot);
}

export function createDefaultResourceProviderRegistry(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const cwd = path.resolve(options.cwd ?? projectRoot);
  const env = options.env ?? process.env;
  const packageRoot = ownPackageRoot(import.meta.url);
  const artifactRoot = resolveProjectRuntimeDir(projectRoot, {
    rawDir: options.artifactRoot,
    defaultSubdir: "artifacts"
  });
  const registry = new ResourceProviderRegistry({ trace: options.trace });

  registry.register(
    "equaxis",
    {
      read: async (resource) => {
        const override = mapLookup(options.equaxisResources, resource.normalized);
        if (override !== null) return normalizeProviderResult(override);
        const key = [resource.authority, ...resource.segments].filter(Boolean).join("/").toLowerCase();
        if (key === "health" || key === "runtime/health") {
          const preflight = runStartupPreflight({
            projectRoot,
            runtimeRoot: options.runtimeRoot,
            cwd,
            env
          });
          const payload = {
            ok: preflight.ok,
            status: preflight.ok ? "healthy" : "degraded",
            version: readEquaxisPackageVersion(packageRoot),
            nodeVersion: process.versions.node,
            runtimeVersion: preflight.extensionContracts?.piVersion ?? null,
            profile: preflight.unifiedConfig?.runtime?.profile ?? null,
            projectRoot: preflight.projectRoot,
            runtimeRoot: preflight.runtimeRoot,
            checks: preflight.checks.map((check) => ({
              id: check.id,
              name: check.name,
              ok: check.ok,
              ...(check.warning ? { warning: true } : {}),
              detail: check.detail,
              category: check.category
            })),
            checkedAt: new Date().toISOString()
          };
          return {
            text: JSON.stringify(payload, null, 2),
            data: payload,
            metadata: {
              contentType: "application/json",
              resource: "health",
              ok: payload.ok
            }
          };
        }
        if (key === "version" || key === "runtime/version") {
          const preflight = runStartupPreflight({
            projectRoot,
            runtimeRoot: options.runtimeRoot,
            cwd,
            env
          });
          const payload = {
            name: "equaxis",
            version: readEquaxisPackageVersion(packageRoot),
            runtimeVersion: preflight.extensionContracts?.piVersion ?? null,
            nodeVersion: process.versions.node
          };
          return {
            text: JSON.stringify(payload, null, 2),
            data: payload,
            metadata: {
              contentType: "application/json",
              resource: "version"
            }
          };
        }
        throw new Error(`equaxis resource not found: ${resource.normalized}`);
      }
    },
    { authorities: options.equaxisAuthorities ?? [] }
  );

  registry.register(
    "agent",
    {
      read: async (resource) => {
        const value = mapLookup(options.agentResources, resource.normalized);
        if (value === null) throw new Error(`agent resource not found: ${resource.normalized}`);
        return normalizeProviderResult(value);
      }
    },
    { authorities: options.agentAuthorities ?? [] }
  );

  registry.register(
    "history",
    {
      read: async (resource) => {
        const value = mapLookup(options.historyResources, resource.normalized);
        if (value === null) throw new Error(`history resource not found: ${resource.normalized}`);
        return normalizeProviderResult(value);
      }
    },
    { authorities: options.historyAuthorities ?? [] }
  );

  registry.register(
    "artifact",
    {
      read: async (resource) => {
        const key = [resource.authority, ...resource.segments].filter(Boolean).join("/");
        const absolute = resolveManagedArtifactPath(key, projectRoot, artifactRoot, options);
        const text = fs.readFileSync(absolute, "utf8");
        const stat = fs.statSync(absolute);
        const displayPath = isSameOrInside(projectRoot, absolute)
          ? path.relative(projectRoot, absolute).replaceAll("\\", "/")
          : absolute.replaceAll("\\", "/");
        return {
          text,
          metadata: {
            path: displayPath,
            bytes: stat.size,
            modifiedAt: stat.mtime.toISOString()
          }
        };
      }
    },
    { authorities: options.artifactAuthorities ?? [] }
  );

  return registry;
}
