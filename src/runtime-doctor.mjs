import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileMemoryPort } from "#memory";
import {
  createBasicRuntimeChecks,
  createDoctorRegistry,
  formatDoctorReport,
  resolveOtlpConfig,
  resolveTelemetryRoot
} from "#observability";
import { detectCurrentSandbox } from "#sandbox/probe";
import { describeProcessCleanup } from "#sandbox/process-tree";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { loadEquaxisConfig } from "./equaxis-config.mjs";
import { checkExtensionContracts, readInstalledPiVersion } from "./extension-compat.mjs";
import { hasCredentials } from "./model-slots.mjs";
import { resolveCliHomeDir } from "./cli-subcommands.mjs";
import { discoverProtocolAdapters, summarizeProtocolAdapters } from "./protocol-adapters.mjs";
import { isRuntimeProfile, profileExtensionSelection } from "./runtime-profiles.mjs";
import { ownPackageRoot, resolveRuntimeRoot } from "./runtime-root.mjs";

export { formatDoctorReport };

const ENV_PROVIDER_KEYS = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY"
];

function piAuthRoots(env = process.env) {
  const roots = [];
  if (env.PI_CODING_AGENT_DIR?.trim()) roots.push(env.PI_CODING_AGENT_DIR.trim());
  const home = resolveCliHomeDir(env);
  roots.push(path.join(home, ".pi", "agent"));
  const seen = new Set();
  return roots.filter((root) => {
    let key = root;
    try {
      key = fs.realpathSync.native(root);
    } catch {
      // keep literal
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function detectLocalCredentialSource(projectRoot, cwd, env = process.env, unifiedConfig = null) {
  for (const keyName of ENV_PROVIDER_KEYS) {
    if (String(env[keyName] ?? "").trim()) return keyName;
  }

  const defaultProvider = unifiedConfig?.providers?.default;
  if (defaultProvider && String(unifiedConfig?.providers?.[defaultProvider]?.apiKey ?? "").trim()) {
    return `equaxis.json (providers.${defaultProvider}.apiKey)`;
  }

  const keyFile = [cwd, projectRoot]
    .map((root) => path.join(root, ".equaxis", "credentials", "openai.key"))
    .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).size > 0);
  if (keyFile) return path.basename(keyFile);

  const homeDir = resolveCliHomeDir(env);
  if (defaultProvider) {
    const slotCred = hasCredentials(defaultProvider, homeDir);
    if (slotCred.ok) return `${defaultProvider} (${slotCred.source})`;
  }

  for (const root of piAuthRoots(env)) {
    try {
      const auth = JSON.parse(fs.readFileSync(path.join(root, "auth.json"), "utf8"));
      for (const [provider, entry] of Object.entries(auth ?? {})) {
        if (entry && typeof entry === "object" && String(entry.key ?? entry.token ?? "").trim()) {
          return `${provider} (auth.json)`;
        }
      }
    } catch {
      // ignore missing auth.json
    }
    try {
      const models = JSON.parse(fs.readFileSync(path.join(root, "models.json"), "utf8"));
      for (const [provider, def] of Object.entries(models?.providers ?? {})) {
        const key = String(def?.apiKey ?? "").trim();
        const loopback = /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)(?::\d+)?\b/i.test(
          String(def?.baseUrl ?? "")
        );
        if (key || loopback) return `${provider} (models.json)`;
      }
    } catch {
      // ignore missing models.json
    }
  }

  return null;
}

function buildContext(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const cwd = path.resolve(options.cwd ?? projectRoot);
  const env = options.env ?? process.env;
  const packageRoot = ownPackageRoot(import.meta.url);
  const runtimeRoot = options.runtimeRoot
    ? path.resolve(options.runtimeRoot)
    : resolveRuntimeRoot(projectRoot, packageRoot);
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const piVersion =
    options.piVersion ??
    readInstalledPiVersion(runtimeRoot) ??
    readInstalledPiVersion(packageRoot);

  return {
    projectRoot,
    cwd,
    env,
    packageRoot,
    runtimeRoot,
    spawnSyncImpl,
    nodeVersion,
    piVersion,
    piEntryOverride: options.piEntry,
    preloadedUnifiedConfig: options.unifiedConfig ?? null,
    unifiedConfig: null,
    extensionContracts: null
  };
}

function registerPreflightProbes(registry, ctx) {
  for (const probe of createBasicRuntimeChecks()) {
    registry.register(probe.id, probe.name, probe.checkFn, probe.category);
  }

  registry.register(
    "runtime-files",
    "Runtime files",
    (c) => {
      const missing = [];
      if (!fs.existsSync(path.join(c.runtimeRoot, ".pi", "extensions", "contracts.json"))) {
        missing.push(".pi/extensions/contracts.json");
      }
      for (const pkg of ["protocol", "sandbox", "observability", "memory"]) {
        if (!fs.existsSync(path.join(c.packageRoot, "packages", pkg, "index.mjs"))) {
          missing.push(`packages/${pkg}/index.mjs`);
        }
      }
      return {
        ok: missing.length === 0,
        detail: missing.length === 0 ? "contracts and core packages present" : `missing: ${missing.join(", ")}`
      };
    },
    "runtime"
  );

  registry.register(
    "unified-config",
    "Unified config",
    (c) => {
      c.unifiedConfig = c.preloadedUnifiedConfig ?? loadEquaxisConfig(c.projectRoot);
      return {
        ok: true,
        detail: `schema=${c.unifiedConfig.schemaVersion}; profile=${c.unifiedConfig.runtime?.profile}; mode=${c.unifiedConfig.reliability?.mode}`
      };
    },
    "config"
  );

  registry.register(
    "runtime-profile",
    "Runtime profile",
    (c) => {
      if (!c.unifiedConfig) return { ok: false, detail: "skipped because unified config failed" };
      const profile = c.unifiedConfig.runtime?.profile;
      if (!isRuntimeProfile(profile)) {
        return { ok: false, detail: `unknown profile: ${String(profile)}` };
      }
      const selection = profileExtensionSelection(profile, c.unifiedConfig.extensions ?? {});
      const detail =
        selection === null
          ? `${profile} (no Equaxis extensions loaded)`
          : `${profile} (${selection.enabled.length ? selection.enabled.join(", ") : "all manifest extensions"})`;
      return { ok: true, detail };
    },
    "runtime"
  );

  registry.register(
    "extension-contracts",
    "Extension contracts",
    (c) => {
      if (!c.unifiedConfig) return { ok: false, detail: "skipped because unified config failed" };
      const manifestRel = c.unifiedConfig.extensions?.manifest ?? ".pi/extensions/contracts.json";
      const report = checkExtensionContracts({
        projectRoot: c.runtimeRoot,
        manifestPath: path.resolve(c.runtimeRoot, manifestRel),
        piVersion: c.piVersion
      });
      c.extensionContracts = report;
      const warnings = report.warnings?.length ?? 0;
      const detail = report.ok
        ? `Pi ${report.piVersion ?? "unknown"}; ${report.contracts.length} contracts${warnings ? `; ${warnings} warnings` : ""}`
        : report.errors.map((e) => e.message).join("; ");
      return { ok: report.ok, detail };
    },
    "extensions"
  );

  registry.register(
    "pi-dependency",
    "Pi dependency",
    (c) => {
      const piEntry =
        c.piEntryOverride ??
        path.join(c.runtimeRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
      const fallbackEntry = path.join(
        c.packageRoot,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "cli.js"
      );
      const present = Boolean(c.piVersion) && (fs.existsSync(piEntry) || fs.existsSync(fallbackEntry));
      return {
        ok: present,
        detail: present ? `installed (${c.piVersion})` : "run npm install"
      };
    },
    "runtime"
  );

  void ctx;
}

/**
 * 构建 Equaxis Doctor 探针注册表，供 CLI、Desktop 与测试按需扩展或执行。
 */
export function createEquaxisDoctorRegistry(options = {}) {
  const registry = createDoctorRegistry();
  const ctx = buildContext(options);
  registerPreflightProbes(registry, ctx);

  registry.register(
    "provider-credentials",
    "Provider credentials",
    (c) => {
      const source = detectLocalCredentialSource(c.projectRoot, c.cwd, c.env, c.unifiedConfig);
      return {
        ok: true,
        detail: source
          ? `available via ${source}`
          : "none detected locally (set API key env var or run /login)"
      };
    },
    "credentials"
  );

  registry.register(
    "memory-port",
    "Memory port",
    (c) => {
      const port = createFileMemoryPort({
        cwd: c.projectRoot,
        storage: c.unifiedConfig?.memory?.storage,
        rootDir: c.unifiedConfig?.memory?.rootDir
      });
      const health = port.inspectHealth();
      return {
        ok: health.ok,
        detail: health.warnings.length
          ? `${health.detail} (warn: ${health.warnings.join("; ")})`
          : health.detail
      };
    },
    "memory"
  );

  registry.register(
    "protocol-adapters",
    "Protocol adapters",
    (c) => {
      if (!c.unifiedConfig) {
        return { ok: false, detail: "skipped because unified config failed" };
      }
      const discovery = discoverProtocolAdapters(c.unifiedConfig, {
        cwd: c.projectRoot,
        env: c.env,
        spawnSyncImpl: c.spawnSyncImpl
      });
      return { ok: true, detail: summarizeProtocolAdapters(discovery) };
    },
    "protocols"
  );

  registry.register(
    "reliability-cost-brake",
    "Cost brake",
    (c) => {
      const rel = c.unifiedConfig?.reliability;
      if (!rel) return { ok: false, detail: "missing reliability config" };
      const brake = rel.costBrake ?? {};
      const mode = String(rel.mode ?? "enforce");
      const maxUsd = Number(brake.maxSessionCostUsd ?? 0);
      const valid = !brake.enabled || (Number.isFinite(maxUsd) && maxUsd > 0);
      return {
        ok: valid,
        detail: brake.enabled
          ? `mode=${mode}; maxSessionCostUsd=${maxUsd}; warnAt=${brake.warnAtFraction ?? 0.8}`
          : `mode=${mode}; brake disabled`
      };
    },
    "governance"
  );

  registry.register(
    "sandbox-detection",
    "Sandbox environment",
    (c) => {
      const inside = detectCurrentSandbox(c.env);
      const cleanup = describeProcessCleanup();
      const sbxCfg = c.unifiedConfig?.sandbox ?? {};
      const nativeAcc = resolveNativeAccelerator({ repoRoot: c.packageRoot, env: c.env });
      const winNative = nativeAcc.available ? `ready (${nativeAcc.profile})` : "missing";
      return {
        ok: true,
        detail: `${inside ? "isolated" : "host"}; defaultTier=${sbxCfg.defaultTier ?? "os-sandbox"}; network=${sbxCfg.network?.policy ?? "allowlist"}; native-win-sandbox=${winNative}; process-cleanup=${cleanup.strategy} (registered=${cleanup.registered})`
      };
    },
    "sandbox"
  );

  registry.register(
    "observability",
    "Observability",
    (c) => {
      if (!c.unifiedConfig) {
        return { ok: false, detail: "skipped because unified config failed" };
      }
      const obs = c.unifiedConfig.observability ?? {};
      const dir = resolveTelemetryRoot({
        cwd: c.projectRoot,
        storage: obs.storage,
        rootDir: obs.rootDir,
        env: c.env
      });
      const otlp = resolveOtlpConfig(obs.otlp, c.env);
      const otlpEnvConfigured = Boolean(
        String(c.env?.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim() ||
        String(c.env?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "").trim()
      );
      const otlpEnabledExplicitly = Boolean(obs.otlp?.enabled) || otlpEnvConfigured;
      if (otlpEnabledExplicitly && !otlp.validUrl) {
        return {
          ok: false,
          detail: `invalid OTLP endpoint (${otlp.tracesUrl || "empty"})`
        };
      }
      const otlpLabel = otlp.active ? `otlp=active (${otlp.tracesUrl})` : "otlp=off";
      return {
        ok: true,
        detail: `storage=${obs.storage ?? "project-global"}; redact=${obs.redactionMode ?? "full"}; ${otlpLabel}; dir=${dir}`
      };
    },
    "observability"
  );

  return { registry, ctx };
}

/**
 * 同步启动预检（仅检查 Node、工作区、核心包与扩展契约、统一配置、Pi 依赖）。
 */
export function runStartupPreflight(options = {}) {
  const registry = createDoctorRegistry();
  const ctx = buildContext(options);
  registerPreflightProbes(registry, ctx);
  const report = registry.runAll(ctx);
  return {
    ...report,
    unifiedConfig: ctx.unifiedConfig,
    extensionContracts: ctx.extensionContracts
  };
}

/**
 * 同步完整自检报告（覆盖启动预检 + 凭据、MemoryPort、协议适配器、熔断器与沙箱环境）。
 */
export function runDoctor(options = {}) {
  const { registry, ctx } = createEquaxisDoctorRegistry(options);
  const report = registry.runAll(ctx);
  return {
    ...report,
    unifiedConfig: ctx.unifiedConfig,
    extensionContracts: ctx.extensionContracts
  };
}
