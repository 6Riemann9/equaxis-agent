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
import { checkExtensionContracts } from "./extension-compat.mjs";
import { hasCredentials } from "./model-slots.mjs";
import { resolveCliHomeDir } from "./cli-subcommands.mjs";
import { discoverProtocolAdapters, summarizeProtocolAdapters } from "./protocol-adapters.mjs";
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
      // catch-ok: 尚未创建的 auth 目录解析真实路径失败时保留字面路径去重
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
      // catch-ok: 缺少或无法解析 auth.json 时继续探测其他本地凭证来源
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
      // catch-ok: 缺少或无法解析 models.json 时继续诊断流程
    }
  }

  return null;
}

function buildContext(options = {}) {
  return {
    ...buildPreflightContext(options),
    spawnSyncImpl: options.spawnSyncImpl ?? spawnSync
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

  registry.register(
    "project-auth-leak",
    "Workspace plaintext credentials",
    ({ cwd, projectRoot }) => {
      const safeCwd = path.resolve(cwd || process.cwd());
      const roots = Array.from(new Set([safeCwd, path.resolve(projectRoot || safeCwd)]));
      const candidates = [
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
          detail: `HIGH RISK: plaintext credential file in workspace (${leaked.join(", ")}); move to ~/.pi/agent/auth.json and rotate keys`
        };
      }
      return {
        ok: true,
        detail: "no workspace-local plaintext auth files detected"
      };
    },
    "credentials"
  );

  return { registry, ctx };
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
