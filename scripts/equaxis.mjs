#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDiagnosticBundle, openProjectTelemetryReadOnly } from "#observability";
import { formatDoctorReport, runDoctor, runStartupPreflight } from "../src/runtime-doctor.mjs";
import { loadEquaxisConfig, loadEquaxisConfigLayers } from "../src/equaxis-config.mjs";
import { applyModelSlot, describeProviderModels, listModelSlots, resolveDefaultMainModel } from "../src/model-slots.mjs";
import {
  checkProviderCredentials,
  detectCliProviderCredentials,
  inspectCliSubcommandArgv,
  loadCliModelCatalog,
  resolveCliHomeDir,
  resolveCliPiAgentDir,
  translateEquaxisPromptArgs
} from "../src/cli-subcommands.mjs";
import { runSetup } from "./setup.mjs";
import { isRuntimeProfile, profileExtensionSelection } from "../src/runtime-profiles.mjs";
import { formatProtocolRegressionReport, runProtocolRegression } from "../src/protocol-regression.mjs";
import { VersionStore } from "../src/version-store.mjs";
import { formatConfigMigrationReport, runConfigMigration } from "../src/config-migration.mjs";
import { createDefaultResourceProviderRegistry } from "../src/resource-provider-registry.mjs";
import { checkExtensionContracts, extensionPaths, formatExtensionContractReport } from "../src/extension-compat.mjs";
import { formatEquaxisBanner, shouldShowBanner } from "../src/cli-banner.mjs";
import { resolveRuntimeRoot } from "../src/runtime-root.mjs";
import { runTeleportCli } from "../src/session-teleport.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function computeRuntimeRoot() {
  // The project root is the nearest config carrier; the runtime root must
  // also carry .pi/extensions + scripts (repo checkout). Otherwise the
  // runtime comes from this installed package.
  return resolveRuntimeRoot(findProjectRoot(process.cwd()), packageRoot);
}

/**
 * The active Equaxis root: the nearest ancestor of the working directory with
 * a .pi/equaxis.json (a project configured to use Equaxis), falling back to
 * the package's own bundled template config. This lets a globally installed
 * `equaxis` command serve any project from anywhere.
 */
function findProjectRoot(start) {
  let current = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(current, ".pi", "equaxis.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return packageRoot;
    current = parent;
  }
}

const projectRoot = findProjectRoot(process.cwd());
const piEntry = (() => {
  try {
    // Resolves through the package's own dependency graph (works for global
    // installs where deps live in the global node_modules, not under the package).
    return createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent/dist/cli.js");
  } catch {
    return path.join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  }
})();
let unifiedConfig;
try {
  unifiedConfig = loadEquaxisConfig(projectRoot);
} catch (error) {
  console.error(`Failed to load unified Equaxis config: ${error.message}`);
  process.exit(1);
}
const cliArgs = process.argv.slice(2);
if (!String(process.env.PI_CODING_AGENT_DIR ?? "").trim()) {
  process.env.PI_CODING_AGENT_DIR = resolveCliPiAgentDir(process.env);
}

/**
 * 解析 --profile <raw|minimal|standard|full> 与 --profile=<name> 参数，并在参数缺失或非法时 fail-closed 报错退出。
 */
function parseProfileCliOption(args) {
  let cliProfile;
  const restArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      restArgs.push(...args.slice(i));
      break;
    }
    if (arg === "--profile") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Equaxis: --profile requires a value (raw | minimal | standard | full)");
      }
      if (!isRuntimeProfile(next)) {
        throw new Error(`Equaxis: invalid --profile "${next}" (expected raw | minimal | standard | full)`);
      }
      cliProfile = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length);
      if (!value) {
        throw new Error("Equaxis: --profile requires a value (raw | minimal | standard | full)");
      }
      if (!isRuntimeProfile(value)) {
        throw new Error(`Equaxis: invalid --profile "${value}" (expected raw | minimal | standard | full)`);
      }
      cliProfile = value;
      continue;
    }
    restArgs.push(arg);
  }
  return { cliProfile, restArgs };
}

/**
 * 按 --profile CLI > EQUAXIS_PROFILE 环境变量 > runtime.profile 配置优先级确定当前生效 profile。
 */
function resolveEffectiveProfile({ cliProfile, env = process.env, configProfile }) {
  if (cliProfile !== undefined) {
    return { profile: cliProfile, source: "cli" };
  }
  const envProfile = typeof env.EQUAXIS_PROFILE === "string" ? env.EQUAXIS_PROFILE.trim() : "";
  if (envProfile) {
    if (!isRuntimeProfile(envProfile)) {
      throw new Error(`Equaxis: invalid EQUAXIS_PROFILE "${envProfile}" (expected raw | minimal | standard | full)`);
    }
    return { profile: envProfile, source: "env" };
  }
  return { profile: configProfile, source: "config" };
}

function applyEffectiveProfileToDoctorReport(report, profile, source, config) {
  const selection = profileExtensionSelection(profile, config?.extensions ?? {});
  const profileDetail = selection === null
    ? `${profile} (no Equaxis extensions loaded)`
    : `${profile} (${selection.enabled.length ? selection.enabled.join(", ") : "all manifest extensions"})`;
  const sourceNote = source === "config" ? "" : ` [via ${source}]`;
  const checks = Array.isArray(report.checks)
    ? report.checks.map((check) => {
        if (check.id === "runtime-profile") {
          return { ...check, ok: true, detail: `${profileDetail}${sourceNote}` };
        }
        if (check.id === "unified-config" && typeof check.detail === "string") {
          return {
            ...check,
            detail: check.detail.replace(/profile=[^;]+/, `profile=${profile}`)
          };
        }
        return check;
      })
    : report.checks;
  const nextUnifiedConfig = report.unifiedConfig
    ? {
        ...report.unifiedConfig,
        runtime: {
          ...report.unifiedConfig.runtime,
          profile
        }
      }
    : report.unifiedConfig;
  return {
    ...report,
    runtimeProfile: profile,
    profileSource: source,
    checks,
    unifiedConfig: nextUnifiedConfig
  };
}

let cliProfile;
let cliArgsWithoutProfile = cliArgs;
let runtimeProfile = unifiedConfig.runtime.profile;
let profileSource = "config";
try {
  const parsed = parseProfileCliOption(cliArgs);
  cliProfile = parsed.cliProfile;
  cliArgsWithoutProfile = parsed.restArgs;
  const resolved = resolveEffectiveProfile({
    cliProfile,
    env: process.env,
    configProfile: unifiedConfig.runtime.profile
  });
  runtimeProfile = resolved.profile;
  profileSource = resolved.source;
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

function parseJsonArg(value, fallback = {}) {
  if (!value) return fallback;
  const source = value.startsWith("@")
    ? fs.readFileSync(path.resolve(process.cwd(), value.slice(1)), "utf8")
    : value;
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Expected JSON argument: ${error.message}`);
  }
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function handleLocalCommand(args) {
  const [group, command, payload] = args;
  if (group === "doctor") {
    const rawReport = runDoctor({ projectRoot, runtimeRoot: computeRuntimeRoot(), cwd: process.cwd(), env: process.env, piEntry });
    const report = applyEffectiveProfileToDoctorReport(rawReport, runtimeProfile, profileSource, unifiedConfig);
    if (args.includes("--json")) printJson(report);
    else console.log(formatDoctorReport(report));
    process.exit(report.ok ? 0 : 1);
  }
  if (group === "setup") {
    const setupResult = runSetup({ projectRoot: packageRoot, json: args.includes("--json"), env: process.env });
    process.exit(setupResult.ok ? 0 : 1);
  }
  if (group === "teleport") {
    const wantsJson = args.includes("--json");
    try {
      const result = await runTeleportCli(args.slice(1));
      if (result.json) printJson(result.payload);
      else console.log(result.text);
      return true;
    } catch (error) {
      if (wantsJson) {
        printJson({
          ok: false,
          code: error?.code ?? "TELEPORT_ERROR",
          error: error instanceof Error ? error.message : String(error),
          ...(error?.expectedSeq !== undefined ? { expectedSeq: error.expectedSeq } : {}),
          ...(error?.actualSeq !== undefined ? { actualSeq: error.actualSeq } : {}),
          ...(error?.lock ? { lock: error.lock } : {})
        });
        process.exit(1);
      }
      throw error;
    }
  }
  if (group === "model") {
    const configLayers = loadEquaxisConfigLayers(projectRoot);
    let piSettings = {};
    const piSettingsPath = path.join(projectRoot, ".pi", "settings.json");
    try {
      piSettings = JSON.parse(fs.readFileSync(piSettingsPath, "utf8"));
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.warn(
          `[equaxis] ignoring unreadable ${piSettingsPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    const homeDir = resolveCliHomeDir(process.env);
    const agentDir = resolveCliPiAgentDir(process.env);
    const catalog = loadCliModelCatalog({ homeDir, agentDir, env: process.env });
    const asJson = args.includes("--json");
    if (command === "list" || !command) {
      const slots = listModelSlots({
        effective: configLayers.effective,
        piSettings,
        cwd: projectRoot,
        homeDir,
        env: process.env,
        catalog
      });
      if (asJson) { printJson(slots); return true; }
      const fallbackNote = {
        true: "falls back to the main model",
        false: "no fallback (this IS the main model)"
      };
      for (const slot of slots) {
        const status = !slot.configured
          ? "not configured — uses the session model"
          : slot.error
            ? `BROKEN: ${slot.error}`
            : slot.unverified
              ? "set (not in local catalog — built-in or remote?)"
              : "ok";
        console.log(`${slot.slot.padEnd(8)} ${String(slot.resolved ?? "-").padEnd(42)} ${status}`);
        console.log(`         ${slot.label}; ${fallbackNote[String(slot.fallback !== "none")]}`);
      }
      console.log(`\ncatalog: ${catalog.size} provider(s) from ${agentDir} (models.json + models-store.json)`);
      return true;
    }
    if (command === "set" || command === "main") {
      // `model main <provider> <model>` is shorthand for `model set main …`
      const [slotId, provider, model] = command === "main"
        ? ["main", args[2], args[3]]
        : [args[2], args[3], args[4]];
      if (!slotId || !provider || !model) {
        throw new Error("usage: equaxis model set <slot> <provider> <model> | main <provider> <model>  (slots: main, dream, advisor)");
      }
      const result = applyModelSlot({ slotId, provider, model, cwd: projectRoot, layers: configLayers, homeDir, env: process.env });
      if (asJson) { printJson(result); return true; }
      const relTarget = path.relative(projectRoot, result.file);
      const displayTarget = relTarget && !relTarget.startsWith("..") ? relTarget : result.file;
      console.log(`${result.slot}: ${provider}/${model} → ${displayTarget}`);
      if (result.unverified) console.log("  (not in the local catalog — accepted as a built-in/provider; verify the id)");
      return true;
    }
    if (command === "unset") {
      const slotId = args[2];
      if (!slotId) throw new Error("usage: equaxis model unset <slot>");
      const result = applyModelSlot({ slotId, clear: true, cwd: projectRoot, layers: configLayers, homeDir, env: process.env });
      if (asJson) { printJson(result); return true; }
      const relTarget = path.relative(projectRoot, result.file);
      const displayTarget = relTarget && !relTarget.startsWith("..") ? relTarget : result.file;
      console.log(`${result.slot}: cleared → falls back to the session model (${displayTarget})`);
      return true;
    }
    if (command === "catalog") {
      const credOpts = {
        homeDir,
        agentDir,
        cwd: process.cwd(),
        projectRoot,
        env: process.env,
        unifiedConfig
      };
      const providerName = args[2];
      if (!providerName) {
        const providers = [...catalog.entries()]
          .map(([name, models]) => ({ name, count: models.size, creds: checkProviderCredentials(name, credOpts) }))
          .sort((a, b) => (b.creds.ok - a.creds.ok) || a.name.localeCompare(b.name));
        if (asJson) { printJson(providers); return true; }
        console.log("providers (usable first — \u2713 = local key found):\n");
        for (const p of providers) {
          console.log(`  ${p.name.padEnd(24)} ${String(p.count).padStart(3)} models  ${p.creds.ok ? "\u2713 " + p.creds.source : "no local key"}`);
        }
        console.log("\npick with: equaxis model catalog <provider>   then: equaxis model set <slot> <provider> <model>");
        return true;
      }
      const models = describeProviderModels(catalog, providerName);
      if (!models) {
        throw new Error(`unknown provider "${providerName}" — try: equaxis model catalog`);
      }
      const creds = checkProviderCredentials(providerName, credOpts);
      if (asJson) { printJson({ provider: providerName, creds, models }); return true; }
      console.log(`${providerName} — ${models.length} models  ${creds.ok ? "\u2713 key via " + creds.source : "no local key (env vars may still apply)"}\n`);
      for (const model of models) {
        console.log(`  ${model.id.padEnd(36)} ${model.name ?? ""}`);
      }
      console.log(`\nset with: equaxis model set <slot> ${providerName} <model-id>`);
      return true;
    }
    throw new Error("usage: equaxis model [list|set|main|unset|catalog] [--json]");
  }
  if (group === "protocols" && command === "verify") {
    const report = runProtocolRegression({ projectRoot, config: unifiedConfig });
    console.log(formatProtocolRegressionReport(report));
    process.exit(report.ok ? 0 : report.status || 1);
  }
  if (group === "eval" || (group === "gates" && command === "check") || (group === "memory" && (command === "audit" || command === "apply"))) {
    const notice = {
      ok: true,
      status: "rebuilding",
      subsystem: group,
      message: `Subsystem "${group}" is undergoing clean-room kernel rebuild; legacy offline ledger removed.`
    };
    if (args.includes("--json")) printJson(notice);
    else console.log(`[equaxis] ${notice.message}`);
    return true;
  }
  if (group === "config" && command === "migrate") {
    const report = runConfigMigration({ projectRoot, dryRun: !args.includes("--write") });
    if (args.includes("--json")) { printJson(report); return true; }
    console.log(formatConfigMigrationReport(report));
    return true;
  }
  if (group === "resources" && command === "read") {
    const registry = createDefaultResourceProviderRegistry({ projectRoot });
    const result = await registry.read(payload);
    if (args.includes("--json")) { printJson(result); return true; }
    console.log(result.text);
    return true;
  }
  if (group === "runtime" && (command === "dashboard" || command === "status")) {
    const rawReport = runDoctor({ projectRoot, runtimeRoot: computeRuntimeRoot(), cwd: process.cwd(), env: process.env, piEntry });
    const report = applyEffectiveProfileToDoctorReport(rawReport, runtimeProfile, profileSource, unifiedConfig);
    if (args.includes("--json")) { printJson(report); return true; }
    console.log(formatDoctorReport(report));
    return true;
  }
  if (group === "diagnostics") {
    const bundle = buildDiagnosticReport();
    if (args.includes("--json")) { printJson(bundle); return true; }
    console.log(formatDiagnosticSummary(bundle));
    return true;
  }
  if (group === "versions") {
    const store = new VersionStore({ projectRoot });
    if (command === "add") { printJson(store.writeCandidate(parseJsonArg(payload))); return true; }
    if (command === "list") { printJson(store.list(payload)); return true; }
  }
  return false;
}

function readPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
}

function buildDiagnosticReport() {
  const cwd = process.cwd();
  const rRoot = computeRuntimeRoot();
  const rawDoctor = runDoctor({ projectRoot, runtimeRoot: rRoot, cwd, env: process.env, piEntry });
  const doctor = applyEffectiveProfileToDoctorReport(rawDoctor, runtimeProfile, profileSource, unifiedConfig);
  const obs = unifiedConfig.observability ?? {};
  const telemetry = openProjectTelemetryReadOnly({
    cwd: projectRoot,
    storage: obs.storage,
    rootDir: obs.rootDir,
    env: process.env,
    limit: 200
  });
  return createDiagnosticBundle({
    projectRoot,
    cwd,
    config: unifiedConfig,
    doctorReport: doctor,
    events: telemetry.events,
    metrics: telemetry.metrics,
    versions: { equaxis: readPackageVersion() },
    redactionMode: obs.redactionMode === "preview" ? "preview" : "full"
  });
}

function formatDiagnosticSummary(bundle) {
  const m = bundle.metrics;
  return [
    `Equaxis Diagnostics Bundle (${bundle.generatedAt})`,
    `Project: ${bundle.projectRoot}`,
    `Doctor: ${bundle.doctor?.ok ? "READY" : "NOT READY"} (${bundle.doctor?.checks?.length ?? 0} checks)`,
    `Telemetry: ${m.totalEvents} events · errors=${m.errorCount} · blocked=${m.blockedCount} · tools=${m.toolCalls} · cost=$${m.costUsd.toFixed(4)}`,
    `Redactions applied: ${bundle.redactions?.total ?? 0}`,
    "Use --json to export the full redacted JSON diagnostic bundle."
  ].join("\n");
}

function parseAcpCliFlag(args) {
  let enabled = false;
  const passthroughArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      passthroughArgs.push(...args.slice(i));
      break;
    }
    if (arg === "--acp") {
      enabled = true;
      continue;
    }
    if (arg.startsWith("--acp=")) {
      const transport = arg.slice("--acp=".length).trim().toLowerCase();
      if (transport && transport !== "stdio" && transport !== "true" && transport !== "1") {
        throw new Error(`Equaxis: unsupported --acp transport "${transport}" (expected stdio)`);
      }
      enabled = true;
      continue;
    }
    if (arg !== "--no-banner") {
      passthroughArgs.push(arg);
    }
  }
  return { enabled, passthroughArgs };
}

try {
  const acpCli = parseAcpCliFlag(cliArgsWithoutProfile);
  if (acpCli.enabled) {
    const { runAcpStdioServer } = await import("../src/acp/acp-server.mjs");
    const acpRuntime = runAcpStdioServer({
      projectRoot,
      runtimeRoot: computeRuntimeRoot(),
      runtimeProfile,
      piEntry,
      cliPath: fileURLToPath(import.meta.url),
      cliArgs: acpCli.passthroughArgs
    });
    await acpRuntime.closed;
    process.exit(0);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const subcommandCheck = inspectCliSubcommandArgv(cliArgsWithoutProfile);
if (subcommandCheck.didYouMean) {
  process.stderr.write(`${subcommandCheck.hint}\n`);
  process.exit(2);
}

try {
  const handled = await handleLocalCommand(cliArgsWithoutProfile);
  if (handled !== false) process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// Data-only project roots (a workspace with just .pi/equaxis.json, e.g. the
// user's home) borrow the runtime — extensions, scripts, settings template —
// from the installed package; the project root still supplies config/state.
const runtimeRoot = computeRuntimeRoot();

const startup = runStartupPreflight({ projectRoot, runtimeRoot, cwd: process.cwd(), env: process.env, piEntry });
if (!startup.ok) {
  const rawReport = runDoctor({ projectRoot, runtimeRoot, cwd: process.cwd(), env: process.env, piEntry });
  const report = applyEffectiveProfileToDoctorReport(rawReport, runtimeProfile, profileSource, unifiedConfig);
  if (cliArgsWithoutProfile.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else console.error(formatDoctorReport(report));
  process.exit(1);
}
const extensionContracts = startup.extensionContracts ?? checkExtensionContracts({
  projectRoot: runtimeRoot,
  manifestPath: path.resolve(runtimeRoot, unifiedConfig.extensions.manifest)
});
if (!extensionContracts.ok) {
  console.error(formatExtensionContractReport(extensionContracts));
  process.exit(1);
}
const profileSelection = profileExtensionSelection(runtimeProfile, unifiedConfig.extensions);
const extensionArgs = profileSelection === null
  ? []
  : extensionPaths(runtimeRoot, extensionContracts.manifest, profileSelection).flatMap((extensionPath) => [
      "--extension",
      extensionPath
    ]);

if (shouldShowBanner({ args: cliArgsWithoutProfile })) {
  process.stdout.write(formatEquaxisBanner({ color: !process.env.NO_COLOR }));
  if (!cliArgsWithoutProfile.includes("--json")) {
    process.stdout.write(`profile: ${runtimeProfile} (${profileSource})\n`);
  }
}

if (cliArgsWithoutProfile.includes("--doctor")) {
  const rawReport = runDoctor({ projectRoot, runtimeRoot, cwd: process.cwd(), env: process.env, piEntry });
  const report = applyEffectiveProfileToDoctorReport(rawReport, runtimeProfile, profileSource, unifiedConfig);
  if (cliArgsWithoutProfile.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDoctorReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (cliArgsWithoutProfile.includes("--diagnostics")) {
  const bundle = buildDiagnosticReport();
  if (cliArgsWithoutProfile.includes("--json")) console.log(JSON.stringify(bundle, null, 2));
  else console.log(formatDiagnosticSummary(bundle));
  process.exit(bundle.doctor?.ok ? 0 : 1);
}

const hasOption = (name) => {
  for (const arg of cliArgsWithoutProfile) {
    if (arg === "--") break;
    if (arg === name || arg.startsWith(`${name}=`)) return true;
  }
  return false;
};
const hasExplicitToolsOption = (args) => {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--tools" ||
      arg.startsWith("--tools=") ||
      arg === "-t" ||
      arg === "--no-tools" ||
      arg === "-nt" ||
      arg === "--no-builtin-tools" ||
      arg === "-nbt"
    ) {
      return true;
    }
  }
  return false;
};
// 按「当前工作区 <cwd>/.pi/settings.json 优先、用户级 Pi settings.json 兜底」同源解析主默认模型；
// 完全移除 runtimeRoot/.pi/settings.json 回退，防止跨工作区启动误继承运行时目录默认模型。
const defaultMain = resolveDefaultMainModel({ cwd: process.cwd(), env: process.env });
const modelArgs = [];
// 仅在明确配置了默认模型时注入参数；未配置时交由 Pi 展示完整模型选择器或引导 /login。
if (!hasOption("--provider") && defaultMain?.provider) modelArgs.push("--provider", defaultMain.provider);
if (!hasOption("--model") && defaultMain?.model) modelArgs.push("--model", defaultMain.model);
if (!hasOption("--thinking") && defaultMain?.thinkingLevel) modelArgs.push("--thinking", defaultMain.thinkingLevel);
if (
  !hasOption("--model") &&
  !hasOption("--provider") &&
  !cliArgsWithoutProfile.includes("--offline") &&
  !cliArgsWithoutProfile.includes("--list-models") &&
  !cliArgsWithoutProfile.includes("--help") &&
  !cliArgsWithoutProfile.includes("-h") &&
  !cliArgsWithoutProfile.includes("--version") &&
  !cliArgsWithoutProfile.includes("-v")
) {
  const credCheck = detectCliProviderCredentials({
    defaultMain,
    cwd: process.cwd(),
    projectRoot,
    env: process.env,
    homeDir: resolveCliHomeDir(process.env),
    agentDir: resolveCliPiAgentDir(process.env),
    unifiedConfig
  });
  if (!credCheck.ok) {
    process.stderr.write("Equaxis: no provider key found — run /login inside the agent (or the Models picker in Equaxis Desktop) to pick a provider.\n");
  }
}

// 过滤 Equaxis 私有 CLI 标志并展开 --prompt，避免透传给底层 Pi 触发 Unknown option 报错
let forwardedCliArgs;
try {
  forwardedCliArgs = translateEquaxisPromptArgs(cliArgsWithoutProfile);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const defaultToolArgs = hasExplicitToolsOption(forwardedCliArgs)
  ? []
  : ["--tools", "+grep,+find,+ls"];

const resolvedPiEntry = process.env.EQUAXIS_PI_ENTRY?.trim() || piEntry;
const result = spawnSync(
  process.execPath,
  // --no-extensions disables Pi's auto-discovery of .pi/extensions/*.ts
  // so that only the explicit --extension paths from the manifest filter
  // are loaded. Without this, runtime.profile and extensions.disabled
  // have no effect on direct-mount extensions.
  [resolvedPiEntry, "--no-extensions", ...extensionArgs, ...defaultToolArgs, ...modelArgs, ...forwardedCliArgs],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    windowsHide: true
  }
);

if (result.error) {
  console.error(`Failed to start Equaxis: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
