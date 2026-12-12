/**
 * 零重依赖的 Equaxis CLI 启动预检模块：
 * 仅依赖 Node 内置模块与轻量配置/契约校验，避免在热启动路径拉入 #observability、#memory 或沙箱探针。
 */
import fs from "node:fs";
import path from "node:path";
import { loadEquaxisConfig } from "./equaxis-config.mjs";
import { checkExtensionContracts, readInstalledPiVersion } from "./extension-compat.mjs";
import { isRuntimeProfile, profileExtensionSelection } from "./runtime-profiles.mjs";
import { ownPackageRoot, resolveRuntimeRoot } from "./runtime-root.mjs";

/**
 * 构建预检与 Doctor 共用的基础上下文。
 * @param {Record<string, any>} [options]
 */
export function buildPreflightContext(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const cwd = path.resolve(options.cwd ?? projectRoot);
  const env = options.env ?? process.env;
  const packageRoot = ownPackageRoot(import.meta.url);
  const runtimeRoot = options.runtimeRoot
    ? path.resolve(options.runtimeRoot)
    : resolveRuntimeRoot(projectRoot, packageRoot);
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
    nodeVersion,
    piVersion,
    piEntryOverride: options.piEntry,
    preloadedUnifiedConfig: options.unifiedConfig ?? null,
    unifiedConfig: null,
    extensionContracts: null
  };
}

/**
 * 返回标准 7 项启动期预检探针（按既有 Doctor 顺序执行）。
 */
export function createPreflightProbes() {
  return [
    {
      id: "node-version",
      name: "Node.js",
      category: "runtime",
      checkFn(ctx = {}) {
        const ver = String(ctx.nodeVersion ?? process.versions.node);
        const [major, minor] = ver.split(".").map(Number);
        const ok = major > 22 || (major === 22 && minor >= 19);
        return {
          ok,
          detail: ok ? `v${ver}` : `v${ver}; requires >=22.19.0`
        };
      }
    },
    {
      id: "workspace-readable",
      name: "Workspace access",
      category: "runtime",
      checkFn(ctx = {}) {
        const target = path.resolve(ctx.cwd ?? ctx.projectRoot ?? process.cwd());
        try {
          fs.accessSync(target, fs.constants.R_OK);
          return { ok: true, detail: target };
        } catch (err) {
          return {
            ok: false,
            detail: err instanceof Error ? err.message : String(err)
          };
        }
      }
    },
    {
      id: "runtime-files",
      name: "Runtime files",
      category: "runtime",
      checkFn(c) {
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
      }
    },
    {
      id: "unified-config",
      name: "Unified config",
      category: "config",
      checkFn(c) {
        c.unifiedConfig = c.preloadedUnifiedConfig ?? loadEquaxisConfig(c.projectRoot);
        return {
          ok: true,
          detail: `schema=${c.unifiedConfig.schemaVersion}; profile=${c.unifiedConfig.runtime?.profile}; mode=${c.unifiedConfig.reliability?.mode}`
        };
      }
    },
    {
      id: "runtime-profile",
      name: "Runtime profile",
      category: "runtime",
      checkFn(c) {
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
      }
    },
    {
      id: "extension-contracts",
      name: "Extension contracts",
      category: "extensions",
      checkFn(c) {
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
          ? `Runtime ${report.piVersion ?? "unknown"}; ${report.contracts.length} contracts${warnings ? `; ${warnings} warnings` : ""}`
          : report.errors.map((e) => e.message).join("; ");
        return { ok: report.ok, detail };
      }
    },
    {
      id: "pi-dependency",
      name: "Core runtime dependency",
      category: "runtime",
      checkFn(c) {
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
      }
    }
  ];
}

function normalizeCheckOutcome(probe, raw) {
  if (raw && typeof raw === "object") {
    const ok = Boolean(raw.ok ?? raw.status);
    return {
      id: probe.id,
      name: String(raw.name ?? probe.name),
      status: ok,
      ok,
      detail: String(raw.detail ?? (ok ? "ok" : "failed")),
      category: String(raw.category ?? probe.category)
    };
  }
  const ok = Boolean(raw);
  return {
    id: probe.id,
    name: probe.name,
    status: ok,
    ok,
    detail: ok ? "ok" : "failed",
    category: probe.category
  };
}

/**
 * 同步启动预检（仅检查 Node、工作区、核心包与扩展契约、统一配置、Pi 依赖）。
 * @param {Record<string, any>} [options]
 */
export function runStartupPreflight(options = {}) {
  const ctx = buildPreflightContext(options);
  const checks = [];
  for (const probe of createPreflightProbes()) {
    try {
      const raw = probe.checkFn(ctx);
      checks.push(normalizeCheckOutcome(probe, raw));
    } catch (err) {
      checks.push({
        id: probe.id,
        name: probe.name,
        status: false,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        category: probe.category
      });
    }
  }
  return {
    ok: checks.every((c) => c.ok),
    projectRoot: ctx.projectRoot,
    runtimeRoot: ctx.runtimeRoot,
    cwd: ctx.cwd,
    checks,
    unifiedConfig: ctx.unifiedConfig,
    extensionContracts: ctx.extensionContracts
  };
}
