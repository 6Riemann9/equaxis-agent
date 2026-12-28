import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileMemoryPort } from "#memory";
import {
  createDoctorRegistry,
  formatDoctorReport,
  resolveOtlpConfig,
  resolveTelemetryRoot
} from "#observability";
import { detectCurrentSandbox } from "#sandbox/probe";
import { describeProcessCleanup } from "#sandbox/process-tree";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { resolveDefaultPowerShell, resolveWindowsNativePosixShell } from "#sandbox/windows-shell-hints";
import { resolveExplicitAgentDir } from "#protocol/equaxis-paths";
import { redactSecretText } from "#protocol/secrets";
import { inspectAuthEntry } from "#protocol/auth-entry";
import { checkExtensionContracts } from "./extension-compat.mjs";
import { hasCredentials } from "./model-slots.mjs";
import { resolveCliHomeDir } from "./cli-subcommands.mjs";
import {
  discoverProtocolAdapters,
  discoverProtocolAdaptersAsync,
  summarizeProtocolAdapters
} from "./protocol-adapters.mjs";
import { probePiKernelContract } from "./pi-kernel-adapter.mjs";
import { buildPreflightContext, createPreflightProbes, runStartupPreflight } from "./startup-preflight.mjs";

export { formatDoctorReport, runStartupPreflight };

const ENV_PROVIDER_KEYS = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY"
];

function piAuthRoots(env = process.env) {
  const explicitAgentDir = resolveExplicitAgentDir(env);
  if (explicitAgentDir) {
    return [explicitAgentDir];
  }
  const home = resolveCliHomeDir(env);
  const roots = [
    path.join(home, ".equaxis", "agent"),
    path.join(home, ".pi", "agent")
  ];
  const seen = new Set();
  return roots.filter((root) => {
    let key = root;
    try {
      key = fs.realpathSync.native(root);
    } catch {
      // catch-ok: 尚未创建的 auth 目录解析真实路径失败时保留字面路径去重
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function detectLocalCredentialSource(projectRoot, cwd, env = process.env, unifiedConfig = null) {
  const warnings = [];
  const lockedProviders = [];
  for (const keyName of ENV_PROVIDER_KEYS) {
    if (String(env[keyName] ?? "").trim()) {
      return { source: keyName, warnings, lockedProviders };
    }
  }

  const addLocked = (provider) => {
    if (provider && !lockedProviders.includes(provider)) {
      lockedProviders.push(provider);
    }
  };

  const defaultProvider = unifiedConfig?.providers?.default;
  if (defaultProvider && String(unifiedConfig?.providers?.[defaultProvider]?.apiKey ?? "").trim()) {
    return { source: `equaxis.json (providers.${defaultProvider}.apiKey)`, warnings, lockedProviders };
  }

  const keyFile = [cwd, projectRoot]
    .map((root) => path.join(root, ".equaxis", "credentials", "openai.key"))
    .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).size > 0);
  if (keyFile) return { source: path.basename(keyFile), warnings, lockedProviders };

  const homeDir = resolveCliHomeDir(env);
  const explicitAgentDir = resolveExplicitAgentDir(env);
  if (defaultProvider) {
    const slotCred = hasCredentials(defaultProvider, explicitAgentDir ? undefined : homeDir, env);
    if (slotCred.ok) return { source: `${defaultProvider} (${slotCred.source})`, warnings, lockedProviders };
    if (slotCred.locked) addLocked(defaultProvider);
  }

  for (const root of piAuthRoots(env)) {
    const authFile = path.join(root, "auth.json");
    try {
      const auth = JSON.parse(fs.readFileSync(authFile, "utf8").replace(/^\uFEFF/, ""));
      for (const [provider, entry] of Object.entries(auth ?? {})) {
        const inspected = inspectAuthEntry(entry, env);
        if (inspected.usable) {
          return { source: `${provider} (auth.json)`, warnings, lockedProviders };
        }
        if (inspected.locked) addLocked(provider);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        const msg = redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
        warnings.push(`${authFile}: ${msg}`);
      }
    }
    const modelsFile = path.join(root, "models.json");
    try {
      const models = JSON.parse(fs.readFileSync(modelsFile, "utf8").replace(/^\uFEFF/, ""));
      for (const [provider, def] of Object.entries(models?.providers ?? {})) {
        const key = String(def?.apiKey ?? "").trim();
        const loopback = /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)(?::\d+)?\b/i.test(
          String(def?.baseUrl ?? "")
        );
        if (key || loopback) return { source: `${provider} (models.json)`, warnings, lockedProviders };
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        const msg = redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
        warnings.push(`${modelsFile}: ${msg}`);
      }
    }
  }

  return { source: null, warnings, lockedProviders };
}

function buildContext(options = {}) {
  return {
    ...buildPreflightContext(options),
    platform: options.platform ?? process.platform,
    existsSyncImpl: options.existsSyncImpl ?? fs.existsSync,
    userExtensionsDir: options.userExtensionsDir,
    spawnSyncImpl: options.spawnSyncImpl ?? spawnSync,
    customSpawnSyncImpl: options.spawnSyncImpl,
    prefetchedProtocolAdapters: null
  };
}

function realpathKey(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 尚未创建的扩展目录解析 realpath 失败时回落字面规范路径去重
    return resolved;
  }
}

function loadContractEntrySet(extDir, fallbackContracts = null) {
  const manifestPath = path.join(extDir, "contracts.json");
  if (!fs.existsSync(manifestPath)) return fallbackContracts ?? new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const map = new Map();
    for (const item of raw?.extensions ?? []) {
      const entry = String(item?.entry ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
      if (entry) map.set(entry, String(item?.id ?? entry));
    }
    return map;
  } catch {
    // catch-ok: contracts.json 解析失败时返回空映射，由 extension-contracts 探针报错并标出未签约扩展
    return new Map();
  }
}

function collectExtensionFilesInDir(extDir) {
  const results = [];
  if (!fs.existsSync(extDir)) return results;
  for (const entry of fs.readdirSync(extDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "vendor" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(extDir, entry.name);
    if (entry.isFile() && /\.(?:ts|js|mjs)$/i.test(entry.name) && !/\.test\.(?:ts|js|mjs)$/i.test(entry.name)) {
      results.push({ absFile: full, relEntry: entry.name });
    } else if (entry.isDirectory()) {
      for (const sub of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!sub.isFile() || /\.test\.(?:ts|js|mjs)$/i.test(sub.name)) continue;
        if (/^index\.(?:ts|js|mjs)$/i.test(sub.name) || new RegExp(`^${entry.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(?:ts|js|mjs)$`, "i").test(sub.name)) {
          results.push({ absFile: path.join(full, sub.name), relEntry: `${entry.name}/${sub.name}`, dirKey: entry.name });
        }
      }
    }
  }
  return results;
}

function findUserExtensionContract(absFile) {
  const dir = path.dirname(absFile);
  const stem = path.basename(absFile, path.extname(absFile));
  const candidates = [path.join(dir, `${stem}.contract.json`), path.join(dir, "contract.json")];
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      return JSON.parse(fs.readFileSync(c, "utf8"));
    } catch {
      // catch-ok: 用户扩展契约 JSON 损坏时视为未签约扩展
      return null;
    }
  }
  return null;
}

/**
 * 审计工作区/运行时 `.pi/extensions` 与用户级 `~/.equaxis/extensions` 的扩展信任级别。
 */
export function auditExtensionTrust({
  projectRoot,
  runtimeRoot,
  env = process.env,
  userExtensionsDir
} = {}) {
  const resolvedProject = path.resolve(projectRoot || process.cwd());
  const resolvedRuntime = path.resolve(runtimeRoot || resolvedProject);
  const resolvedUserDir = userExtensionsDir
    ? path.resolve(userExtensionsDir)
    : env?.EQUAXIS_EXTENSIONS_DIR?.trim()
      ? path.resolve(env.EQUAXIS_EXTENSIONS_DIR.trim())
      : path.join(resolveCliHomeDir(env), ".equaxis", "extensions");

  const scanTargets = [
    { dir: path.join(resolvedProject, ".pi", "extensions"), source: "workspace" },
    { dir: path.join(resolvedRuntime, ".pi", "extensions"), source: "runtime" },
    { dir: resolvedUserDir, source: "user" }
  ];

  const seenDirs = new Set();
  const scannedDirs = [];
  const extensions = [];

  for (const target of scanTargets) {
    const key = realpathKey(target.dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    scannedDirs.push(target.dir);

    const files = collectExtensionFilesInDir(target.dir);
    if (files.length === 0) continue;

    if (target.source === "user") {
      for (const item of files) {
        const contract = findUserExtensionContract(item.absFile);
        const trustLevel = !contract
          ? "third-party-uncontracted"
          : contract.signature
            ? "signed-third-party"
            : "unsigned-third-party";
        extensions.push({
          id: contract?.id ?? path.basename(item.absFile, path.extname(item.absFile)),
          name: item.relEntry,
          file: item.absFile,
          source: "user",
          trustLevel,
          contracted: Boolean(contract),
          trusted: trustLevel === "signed-third-party"
        });
      }
      continue;
    }

    const contractMap = loadContractEntrySet(target.dir);
    for (const item of files) {
      const matchedId = contractMap.get(item.relEntry) ?? (item.dirKey ? contractMap.get(item.dirKey) : undefined);
      const contracted = Boolean(matchedId);
      const trustLevel = contracted ? "core-contracted" : "third-party-uncontracted";
      extensions.push({
        id: matchedId ?? path.basename(item.absFile, path.extname(item.absFile)),
        name: item.relEntry,
        file: item.absFile,
        source: target.source,
        trustLevel,
        contracted,
        trusted: contracted
      });
    }
  }

  const uncontracted = extensions.filter((item) => item.trustLevel === "third-party-uncontracted");
  const unsigned = extensions.filter((item) => item.trustLevel === "unsigned-third-party");
  const untrusted = extensions.filter((item) => !item.trusted);
  const coreContractedCount = extensions.filter((item) => item.trustLevel === "core-contracted").length;

  return {
    scannedDirs,
    total: extensions.length,
    coreContractedCount,
    thirdPartyUncontractedCount: uncontracted.length,
    unsignedThirdPartyCount: unsigned.length,
    uncontracted,
    untrusted,
    extensions
  };
}

/**
 * 构建 Equaxis Doctor 探针注册表，供 CLI、Desktop 与测试按需扩展或执行。
 */
export function createEquaxisDoctorRegistry(options = {}) {
  const registry = createDoctorRegistry();
  const ctx = buildContext(options);
  for (const probe of createPreflightProbes()) {
    registry.register(probe.id, probe.name, probe.checkFn, probe.category);
  }

  if (ctx.platform === "win32") {
    registry.register(
      "windows-shell",
      "Windows sandbox shell",
      ({ env, packageRoot, existsSyncImpl }) => {
        const bb = resolveWindowsNativePosixShell({
          platform: "win32",
          env,
          repoRoot: packageRoot,
          existsSyncImpl
        });
        if (bb) {
          return { ok: true, detail: `Native Win32 POSIX sh (busybox) at ${bb.shell}` };
        }
        const { kind } = resolveDefaultPowerShell({ env, existsSyncImpl });
        if (kind === "pwsh") return { ok: true, detail: "PowerShell 7 (pwsh) found on PATH" };
        return {
          ok: true,
          warning: true,
          detail:
            "Using Windows PowerShell 5.1. For faster native POSIX sh, place busybox.exe in ~/.equaxis/agent/bin (or install PowerShell 7 with winget install Microsoft.PowerShell)"
        };
      },
      "sandbox"
    );
  }

  registry.register(
    "provider-credentials",
    "Provider credentials",
    (c) => {
      const { source, warnings = [], lockedProviders = [] } = detectLocalCredentialSource(
        c.projectRoot,
        c.cwd,
        c.env,
        c.unifiedConfig
      );
      const warnSuffix = warnings.length > 0 ? ` (warn: ${warnings.join("; ")})` : "";
      const lockedNote = lockedProviders.length > 0
        ? `${lockedProviders.join(", ")} locked by Desktop safeStorage (not readable by standalone CLI; set provider API key env var or run in Equaxis Desktop)`
        : "";
      if (warnings.length > 0) {
        console.warn(`[doctor] unreadable credential config: ${warnings.join("; ")}`);
      }
      const detailBase = source
        ? `available via ${source}${lockedNote ? `; ${lockedNote}` : ""}`
        : lockedNote || "none detected locally (set API key env var or run /login)";
      return {
        ok: true,
        warning: !source || warnings.length > 0 || lockedProviders.length > 0,
        detail: `${detailBase}${warnSuffix}`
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
    options.asyncProtocolProbes
      ? async (c) => {
          if (!c.unifiedConfig) {
            return { ok: false, detail: "skipped because unified config failed" };
          }
          const discovery =
            c.prefetchedProtocolAdapters && c.unifiedConfig === c.preloadedUnifiedConfig
              ? await c.prefetchedProtocolAdapters
              : await discoverProtocolAdaptersAsync(c.unifiedConfig, {
                  cwd: c.projectRoot,
                  env: c.env,
                  spawnSyncImpl: c.customSpawnSyncImpl
                });
          return {
            ok: true,
            warning: Object.values(discovery).some((adapter) => !adapter.available),
            detail: summarizeProtocolAdapters(discovery)
          };
        }
      : (c) => {
          if (!c.unifiedConfig) {
            return { ok: false, detail: "skipped because unified config failed" };
          }
          const discovery = discoverProtocolAdapters(c.unifiedConfig, {
            cwd: c.projectRoot,
            env: c.env,
            spawnSyncImpl: c.spawnSyncImpl
          });
          return {
            ok: true,
            warning: Object.values(discovery).some((adapter) => !adapter.available),
            detail: summarizeProtocolAdapters(discovery)
          };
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

  registry.register(
    "project-auth-leak",
    "Workspace plaintext credentials",
    ({ cwd, projectRoot }) => {
      const safeCwd = path.resolve(cwd || process.cwd());
      const roots = Array.from(new Set([safeCwd, path.resolve(projectRoot || safeCwd)]));
      const candidates = [
        path.join(".equaxis", "auth.json"),
        path.join(".pi", "auth.json"),
        path.join(".equaxis", "credentials", "openai.key")
      ];
      const leaked = [];
      for (const root of roots) {
        for (const rel of candidates) {
          const full = path.join(root, rel);
          try {
            if (fs.existsSync(full) && fs.statSync(full).isFile() && fs.statSync(full).size > 0) {
              const raw = fs.readFileSync(full, "utf8").trim();
              if (raw && raw !== "{}") {
                leaked.push(rel.replace(/\\/g, "/"));
              }
            }
          } catch {
            // catch-ok: 无法读取的文件不误报泄漏，由常规权限检查处理。
          }
        }
      }
      if (leaked.length > 0) {
        return {
          ok: false,
          detail: `HIGH RISK: plaintext credential file in workspace (${leaked.join(", ")}); move to ~/.equaxis/agent/auth.json and rotate keys`
        };
      }
      return {
        ok: true,
        detail: "no workspace-local plaintext auth files detected"
      };
    },
    "credentials"
  );

  registry.register(
    "extension-trust",
    "Extension trust",
    (c) => {
      const trust = auditExtensionTrust({
        projectRoot: c.projectRoot,
        runtimeRoot: c.runtimeRoot,
        env: c.env,
        userExtensionsDir: c.userExtensionsDir
      });
      c.extensionTrust = trust;
      if (trust.untrusted.length > 0) {
        const list = trust.untrusted.map((item) => `${item.name} [${item.trustLevel}]`).join(", ");
        return {
          ok: true,
          warning: true,
          detail: `warning: ${trust.untrusted.length} third-party extension(s) require review: ${list} (core-contracted=${trust.coreContractedCount})`
        };
      }
      return {
        ok: true,
        detail: `core-contracted=${trust.coreContractedCount}; third-party-uncontracted=0`
      };
    },
    "extensions"
  );

  registry.register(
    "pi-kernel-contract",
    "Pi kernel contract",
    (c) => {
      // 探测上游 Pi 关键导出与事件锚点契约；仅在缺失或漂移时发 WARN，不阻断既有 doctor 流程
      const piPkgDir = c.piResolution?.packages?.["@earendil-works/pi-coding-agent"]?.packageDir;
      const probe = probePiKernelContract({
        repoRoot: c.runtimeRoot,
        ...(piPkgDir ? { packageDir: piPkgDir } : {}),
        expectedVersion: c.piResolution?.expectedVersion ?? c.expectedPiVersion ?? undefined
      });
      c.piKernelContract = probe;
      if (probe.status === "pass") {
        return {
          ok: true,
          detail: probe.summary
        };
      }
      return {
        ok: true,
        warning: true,
        detail: probe.summary
      };
    },
    "runtime"
  );

  return { registry, ctx };
}

/**
 * 同步完整自检报告（覆盖启动预检 + 凭据、MemoryPort、协议适配器、熔断器、沙箱与扩展信任审计）。
 */
export function runDoctor(options = {}) {
  const { registry, ctx } = createEquaxisDoctorRegistry(options);
  const report = registry.runAll(ctx);
  return {
    ...report,
    unifiedConfig: ctx.unifiedConfig,
    extensionContracts: ctx.extensionContracts,
    extensionTrust: ctx.extensionTrust ?? null,
    piKernelContract: ctx.piKernelContract ?? null
  };
}

/**
 * 异步并发版完整自检报告：与 `runDoctor` 契约完全一致，并将 LSP/DAP 子进程探测并发化、
 * 且在调用方已预加载 unifiedConfig 时与其余同步探针重叠执行以压缩 CLI `--doctor` 延迟。
 */
export async function runDoctorAsync(options = {}) {
  const { registry, ctx } = createEquaxisDoctorRegistry({ ...options, asyncProtocolProbes: true });
  if (ctx.preloadedUnifiedConfig && !ctx.customSpawnSyncImpl) {
    ctx.prefetchedProtocolAdapters = discoverProtocolAdaptersAsync(ctx.preloadedUnifiedConfig, {
      cwd: ctx.projectRoot,
      env: ctx.env
    });
    ctx.prefetchedProtocolAdapters.catch(() => {
      // catch-ok: 预取协议探测异常将在 protocol-adapters 探针 await 时统一归并
    });
  }
  const report = await registry.runAllAsync(ctx);
  return {
    ...report,
    unifiedConfig: ctx.unifiedConfig,
    extensionContracts: ctx.extensionContracts,
    extensionTrust: ctx.extensionTrust ?? null,
    piKernelContract: ctx.piKernelContract ?? null
  };
}
