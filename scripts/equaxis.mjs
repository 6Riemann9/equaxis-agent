#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRuntimeProfile, resolveEffectiveExtensionSelection, resolveRequiredExtensionsFromEnv, resolveSlimExtensionsState } from "../src/runtime-profiles.mjs";
import { createTerminalStyle, detectTerminalCapabilities, renderErrorBox } from "../src/cli-terminal.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_SUBCOMMAND_SET = new Set(["doctor", "status", "setup", "model", "teleport", "protocols", "config", "resources", "runtime", "diagnostics", "versions", "hub", "pa", "ext", "help"]);
const FLAGS_WITH_VALUE = new Set(["--prompt", "--mode", "--provider", "--model", "--thinking"]);

const sameFsPath = (a, b) => {
  const pa = path.resolve(a), pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
};

const isInsideDirectory = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

function readPackageVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version ?? "1.5.0"; } catch {
    // catch-ok: package.json 异常时安全回退默认版本号，避免帮助与诊断崩盘。
    return "1.5.0";
  }
}

const cliArgs = process.argv.slice(2);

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
        throw new Error("Equaxis: --profile requires a value (raw | minimal | full)");
      }
      if (!isRuntimeProfile(next)) {
        throw new Error(`Equaxis: invalid --profile "${next}" (expected raw | minimal | full)`);
      }
      cliProfile = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length);
      if (!value) throw new Error("Equaxis: --profile requires a value (raw | minimal | full)");
      if (!isRuntimeProfile(value)) {
        throw new Error(`Equaxis: invalid --profile "${value}" (expected raw | minimal | full)`);
      }
      cliProfile = value;
      continue;
    }
    restArgs.push(arg);
  }
  return { cliProfile, restArgs };
}

function resolveEffectiveProfile({ cliProfile, env = process.env, configProfile }) {
  if (cliProfile !== undefined) return { profile: cliProfile, source: "cli" };
  const envProfile = typeof env.EQUAXIS_PROFILE === "string" ? env.EQUAXIS_PROFILE.trim() : "";
  if (envProfile) {
    if (!isRuntimeProfile(envProfile)) {
      throw new Error(`Equaxis: invalid EQUAXIS_PROFILE "${envProfile}" (expected raw | minimal | full)`);
    }
    return { profile: envProfile, source: "env" };
  }
  return { profile: configProfile, source: "config" };
}

function applyEffectiveProfileToDoctorReport(report, profile, source, config) {
  const selection = resolveEffectiveExtensionSelection(profile, config?.extensions ?? {}, process.env);
  const slimState = resolveSlimExtensionsState(config?.extensions ?? {}, process.env);
  const slimNote = slimState.enabled && profile !== "raw" ? " [slim]" : "";
  const profileDetail = selection === null
    ? `${profile} (no Equaxis extensions loaded)`
    : `${profile} (${selection.enabled.length ? selection.enabled.join(", ") : "all manifest extensions"})${slimNote}`;
  const sourceNote = source === "config" ? "" : ` [via ${source}]`;
  const checks = Array.isArray(report.checks)
    ? report.checks.map((check) => {
        if (check.id === "runtime-profile") {
          return { ...check, ok: true, detail: `${profileDetail}${sourceNote}` };
        }
        if (check.id === "unified-config" && typeof check.detail === "string") {
          return { ...check, detail: check.detail.replace(/profile=[^;]+/, `profile=${profile}`) };
        }
        return check;
      })
    : report.checks;
  const nextUnifiedConfig = report.unifiedConfig
    ? { ...report.unifiedConfig, runtime: { ...report.unifiedConfig.runtime, profile } }
    : report.unifiedConfig;
  return { ...report, runtimeProfile: profile, profileSource: source, checks, unifiedConfig: nextUnifiedConfig };
}

const caps = detectTerminalCapabilities({ env: process.env, stream: process.stdout });
const errCaps = detectTerminalCapabilities({ env: process.env, stream: process.stderr });

let cliProfile;
let cliArgsWithoutProfile = cliArgs;
try {
  const parsed = parseProfileCliOption(cliArgs);
  cliProfile = parsed.cliProfile;
  cliArgsWithoutProfile = parsed.restArgs;
} catch (error) {
  process.stderr.write(`${renderErrorBox("Configuration Error", error.message, ["equaxis --help"], errCaps)}\n`);
  process.exit(1);
}

function extractLeadingMetaCommand(args) {
  let firstPositional = null;
  let wantsHelp = false;
  let wantsVersion = false;
  let wantsJson = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--") break;
    if (FLAGS_WITH_VALUE.has(token)) {
      i += 1;
      continue;
    }
    if (token === "--json") { wantsJson = true; continue; }
    if (token === "--help" || token === "-h") { wantsHelp = true; continue; }
    if (token === "--version" || token === "-v") { wantsVersion = true; continue; }
    if (!token.startsWith("-") && firstPositional === null) firstPositional = token;
  }
  if (firstPositional === "help") {
    const topicArg = args.slice(1).find((a) => !a.startsWith("-")) ?? null;
    return { kind: "help", topic: topicArg };
  }
  if (wantsHelp) {
    return {
      kind: "help",
      topic: firstPositional && KNOWN_SUBCOMMAND_SET.has(firstPositional) ? firstPositional : null
    };
  }
  if (wantsVersion && (!firstPositional || !KNOWN_SUBCOMMAND_SET.has(firstPositional))) {
    return { kind: "version", json: wantsJson };
  }
  return null;
}

const metaCommand = extractLeadingMetaCommand(cliArgsWithoutProfile);
if (metaCommand?.kind === "version") {
  const version = readPackageVersion();
  if (metaCommand.json) {
    const [{ findEquaxisProjectRoot }, { resolveRuntimeRoot }, { readInstalledPiVersion, resolveInvocationRoot }] = await Promise.all([
      import("#protocol/equaxis-paths"),
      import("../src/runtime-root.mjs"),
      import("../src/extension-compat.mjs")
    ]);
    const projRoot = findEquaxisProjectRoot(process.cwd(), { fallbackRoot: packageRoot, env: process.env });
    const runtimeVersion = readInstalledPiVersion(resolveRuntimeRoot(projRoot, packageRoot), { packageRoot, invocationRoot: resolveInvocationRoot() }) ?? null;
    process.stdout.write(`${JSON.stringify({ name: "equaxis", version, runtimeVersion, nodeVersion: process.versions.node }, null, 2)}\n`);
  } else {
    const s = createTerminalStyle(caps);
    const g = s.glyphs;
    process.stdout.write(`${s.accent(g.diamond)} ${s.bold("equaxis")} v${version} ${s.dim(g.dot)} ${s.dim(`node v${process.versions.node}`)}\n`);
  }
  process.exit(0);
}

const [
  { loadEquaxisConfig, loadEquaxisConfigLayers },
  { checkProviderCredentials, detectCliProviderCredentials, inspectCliSubcommandArgv, loadCliModelCatalog, resolveCliHomeDir, resolveCliPiAgentDir, translateEquaxisPromptArgs },
  { checkExtensionContracts, formatExtensionContractReport, resolveDegradeExtensionLaunchPlan, resolveInvocationRoot, resolvePiEntry },
  { resolveRuntimeRoot },
  { ensureGitInfoExcludeRules, findEquaxisProjectRoot, migrateLegacyPiAgentDirIfNeeded },
  { redactSecretText }
] = await Promise.all([
  import("../src/equaxis-config.mjs"), import("../src/cli-subcommands.mjs"), import("../src/extension-compat.mjs"),
  import("../src/runtime-root.mjs"), import("#protocol/equaxis-paths"), import("#protocol/secrets")
]);

const findProjectRoot = (start) => findEquaxisProjectRoot(start, { fallbackRoot: packageRoot, env: process.env });
const computeRuntimeRoot = () => resolveRuntimeRoot(findProjectRoot(process.cwd()), packageRoot);
const projectRoot = findProjectRoot(process.cwd());
const invocationRoot = resolveInvocationRoot();
let cachedPiEntry;
const getPiEntry = () => (cachedPiEntry ??= resolvePiEntry({ runtimeRoot: computeRuntimeRoot(), packageRoot, invocationRoot }) ?? "");

const rawPiDir = String(process.env.PI_CODING_AGENT_DIR ?? "").trim();
if (String(process.env.EQUAXIS_AGENT_DIR ?? "").trim() || !rawPiDir || /^~(?:$|[\\/])/.test(rawPiDir)) {
  process.env.PI_CODING_AGENT_DIR = resolveCliPiAgentDir(process.env);
}
const migrationResult = migrateLegacyPiAgentDirIfNeeded({ env: process.env });
if (migrationResult?.reason === "error") {
  const r = (v) => redactSecretText(String(v ?? ""), { mode: "full" });
  console.warn(`[equaxis] legacy agent dir migration failed (${r(migrationResult.legacyDir)} -> ${r(migrationResult.targetDir)}): ${r(migrationResult.error ?? "unknown error")}`);
}

let unifiedConfig;
try {
  unifiedConfig = loadEquaxisConfig(projectRoot);
} catch (error) {
  console.error(`Failed to load unified Equaxis config: ${error.message}`);
  process.exit(1);
}

let runtimeProfile = unifiedConfig.runtime.profile;
let profileSource = "config";
try {
  const resolved = resolveEffectiveProfile({ cliProfile, env: process.env, configProfile: unifiedConfig.runtime.profile });
  runtimeProfile = resolved.profile;
  profileSource = resolved.source;
} catch (error) {
  process.stderr.write(`${renderErrorBox("Configuration Error", error.message, ["equaxis --help"], errCaps)}\n`);
  process.exit(1);
}

if (metaCommand?.kind === "help") {
  const { HELP_TOPICS, renderCliHelp } = await import("../src/cli-help.mjs");
  const topic = metaCommand.topic;
  if (topic && !HELP_TOPICS[String(topic).toLowerCase()]) {
    process.stderr.write(renderCliHelp(topic, { caps: errCaps }));
    process.exit(2);
  }
  process.stdout.write(renderCliHelp(topic, { version: readPackageVersion(), profile: runtimeProfile, caps }));
  process.exit(0);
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

const flushStreamWrite = (stream, text) => new Promise((r) => (!stream || stream.writableEnded || stream.writableDestroyed ? r() : stream.write(text, () => r())));
const printJson = (value) => flushStreamWrite(process.stdout, `${JSON.stringify(value, null, 2)}\n`);
async function writeFormatted(wantsJson, value, formatterName, { stream = process.stdout, streamCaps = caps } = {}) {
  const text = wantsJson ? `${JSON.stringify(value, null, 2)}\n` : (await import("../src/cli-formatters.mjs"))[formatterName](value, { caps: streamCaps });
  await flushStreamWrite(stream, text);
}

async function buildDoctorReportNow() {
  const { runDoctorAsync } = await import("../src/runtime-doctor.mjs");
  const rawReport = await runDoctorAsync({
    projectRoot,
    runtimeRoot: computeRuntimeRoot(),
    cwd: process.cwd(),
    env: process.env,
    invocationRoot,
    piEntry: getPiEntry() || undefined,
    unifiedConfig
  });
  return applyEffectiveProfileToDoctorReport(rawReport, runtimeProfile, profileSource, unifiedConfig);
}

async function buildDiagnosticReport() {
  const [{ createDiagnosticBundle, openProjectTelemetryReadOnly }, doctor] = await Promise.all([
    import("#observability"),
    buildDoctorReportNow()
  ]);
  const cwd = process.cwd();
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

function resolveModelScopeRoot() {
  if (projectRoot === packageRoot && !isInsideDirectory(process.cwd(), packageRoot)) {
    return process.cwd();
  }
  return projectRoot;
}

function resolveSetupScopeRoot() {
  if (fs.existsSync(path.join(projectRoot, "package.json")) && fs.existsSync(path.join(projectRoot, "scripts", "setup.mjs"))) {
    return projectRoot;
  }
  return packageRoot;
}

async function failSubcommandUsage(topic, detail, wantsJson = false) {
  if (wantsJson) {
    await printJson({ ok: false, code: "INVALID_USAGE", topic, error: detail });
  } else {
    const { renderSubcommandUsageError } = await import("../src/cli-help.mjs");
    process.stderr.write(renderSubcommandUsageError(topic, detail, { caps: errCaps }));
  }
  process.exit(2);
}

async function handleModelCommand(args) {
  const { applyModelSlot, describeProviderModels, listModelSlots } = await import("../src/model-slots.mjs");
  const asJson = args.includes("--json");
  const pos = args.slice(1).filter((a) => !a.startsWith("-"));
  const command = pos[0] ?? "list";
  const modelRoot = resolveModelScopeRoot();
  const configLayers = loadEquaxisConfigLayers(modelRoot);
  let piSettings = {};
  const eqSettingsPath = path.join(modelRoot, ".equaxis", "settings.json");
  const legacySettingsPath = path.join(modelRoot, ".pi", "settings.json");
  const piSettingsPath = fs.existsSync(eqSettingsPath) ? eqSettingsPath : legacySettingsPath;
  try {
    piSettings = JSON.parse(fs.readFileSync(piSettingsPath, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn(`[equaxis] ignoring unreadable ${piSettingsPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const homeDir = resolveCliHomeDir(process.env);
  const agentDir = resolveCliPiAgentDir(process.env);
  const catalog = loadCliModelCatalog({ homeDir, agentDir, env: process.env });
  const credOpts = { homeDir, agentDir, cwd: process.cwd(), projectRoot: modelRoot, env: process.env, unifiedConfig };

  if (command === "list") {
    const slots = listModelSlots({ effective: configLayers.effective, piSettings, cwd: modelRoot, homeDir, env: process.env, catalog });
    if (asJson) { await printJson(slots); return true; }
    const credsByProvider = new Map();
    for (const s of slots) {
      if (s.provider && !credsByProvider.has(s.provider)) {
        credsByProvider.set(s.provider, checkProviderCredentials(s.provider, credOpts));
      }
    }
    await writeFormatted(false, { slots, catalogSize: catalog.size, agentDir, credsByProvider, caps }, "formatPrettyModelList");
    return true;
  }
  if (command === "set" || command === "main") {
    const [slotId, provider, model] = command === "main" ? ["main", pos[1], pos[2]] : [pos[1], pos[2], pos[3]];
    if (!slotId || !provider || !model) {
      await failSubcommandUsage("model", "Missing <slot>, <provider>, or <model>.", asJson);
    }
    const result = applyModelSlot({
      slotId,
      provider,
      model,
      cwd: modelRoot,
      layers: configLayers,
      homeDir,
      env: process.env,
      scope: args.includes("--project") ? "project" : undefined
    });
    if (asJson) { await printJson(result); return true; }
    const relTarget = path.relative(modelRoot, result.file);
    const displayTarget = relTarget && !relTarget.startsWith("..") ? relTarget : result.file;
    console.log(`${result.slot}: ${provider}/${model} → ${displayTarget}`);
    if (result.unverified) console.log("  (not in local catalog — accepted as built-in/custom id)");
    return true;
  }
  if (command === "unset") {
    const slotId = pos[1];
    if (!slotId) await failSubcommandUsage("model", "Missing <slot> to clear.", asJson);
    const result = applyModelSlot({ slotId, clear: true, cwd: modelRoot, layers: configLayers, homeDir, env: process.env,
      scope: args.includes("--project") ? "project" : undefined });
    if (asJson) { await printJson(result); return true; }
    const relTarget = path.relative(modelRoot, result.file);
    const displayTarget = relTarget && !relTarget.startsWith("..") ? relTarget : result.file;
    console.log(`${result.slot}: cleared → falls back to session model (${displayTarget})`);
    return true;
  }
  if (command === "catalog") {
    const providerName = pos[1];
    if (!providerName) {
      const providers = [...catalog.entries()]
        .map(([name, models]) => ({ name, count: models.size, creds: checkProviderCredentials(name, credOpts) }))
        .sort((a, b) => (Number(b.creds.ok) - Number(a.creds.ok)) || a.name.localeCompare(b.name));
      if (asJson) { await printJson(providers); return true; }
      const { formatPrettyModelCatalog } = await import("../src/cli-formatters.mjs");
      process.stdout.write(formatPrettyModelCatalog(providers, { caps }));
      return true;
    }
    const models = describeProviderModels(catalog, providerName);
    if (!models) throw new Error(`Unknown provider "${providerName}" — run: equaxis model catalog`);
    const creds = checkProviderCredentials(providerName, credOpts);
    if (asJson) { await printJson({ provider: providerName, creds, models }); return true; }
    const { formatPrettyProviderModels } = await import("../src/cli-formatters.mjs");
    process.stdout.write(formatPrettyProviderModels(providerName, creds, models, { caps }));
    return true;
  }
  return await failSubcommandUsage("model", `Unknown model action "${command}".`, asJson);
}

async function handleStatusCommand(args) {
  const asJson = args.includes("--json");
  const [{ listModelSlots, resolveDefaultMainModel }, doctor] = await Promise.all([
    import("../src/model-slots.mjs"),
    buildDoctorReportNow()
  ]);
  let hub = { running: false };
  try {
    const { createHubDaemonManager, resolveDefaultHubStateDir } = await import("../src/hub-daemon.mjs");
    hub = await createHubDaemonManager({ stateDir: resolveDefaultHubStateDir(process.env) }).status();
  } catch (error) {
    hub = { running: false, error: error instanceof Error ? error.message : String(error) };
  }
  const homeDir = resolveCliHomeDir(process.env);
  const agentDir = resolveCliPiAgentDir(process.env);
  const catalog = loadCliModelCatalog({ homeDir, agentDir, env: process.env });
  const configLayers = loadEquaxisConfigLayers(resolveModelScopeRoot());
  const modelSlots = listModelSlots({ effective: configLayers.effective, cwd: process.cwd(), homeDir, env: process.env, catalog });
  const defaultMain = resolveDefaultMainModel({ cwd: process.cwd(), env: process.env });
  const credCheck = detectCliProviderCredentials({
    defaultMain,
    cwd: process.cwd(),
    projectRoot,
    env: process.env,
    homeDir,
    agentDir,
    unifiedConfig
  });
  const payload = {
    ok: doctor.ok,
    version: readPackageVersion(),
    profile: runtimeProfile,
    profileSource,
    projectRoot,
    runtimeRoot: computeRuntimeRoot(),
    doctor,
    hub,
    modelSlots,
    credCheck,
    agentDir
  };
  await writeFormatted(asJson, payload, "formatPrettyStatusReport");
  return true;
}

async function handleLocalCommand(args) {
  const [group, command, payload] = args;
  const wantsJson = args.includes("--json");
  if (!group) return false;

  if (group === "doctor") { const r = await buildDoctorReportNow(); await writeFormatted(wantsJson, r, "formatPrettyDoctorReport"); process.exit(r.ok ? 0 : 1); }
  if (group === "status") return handleStatusCommand(args);
  if (group === "setup") { const { runSetup } = await import("./setup.mjs"); process.exit(runSetup({ projectRoot: resolveSetupScopeRoot(), json: wantsJson, env: process.env }).ok ? 0 : 1); }
  if (group === "model") return handleModelCommand(args);
  if (group === "hub") { try { const { runHubDaemonCli } = await import("./hub-daemon.mjs"); await runHubDaemonCli(args.slice(1), process.env); return true; } catch (e) { await failSubcommandUsage("hub", e instanceof Error ? e.message : String(e), wantsJson); } }
  if (group === "pa") return (await import("../src/cli-pa.mjs")).runCliPaCommand(args.slice(1), { cwd: process.cwd(), env: process.env });
  if (group === "teleport") {
    try {
      const { runTeleportCli } = await import("../src/session-teleport.mjs");
      const result = await runTeleportCli(args.slice(1));
      if (result.json) await printJson(result.payload);
      else console.log(result.text);
      return true;
    } catch (error) {
      if (wantsJson) {
        await printJson({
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
  if (group === "config") {
    if (command === "migrate") {
      const { formatConfigMigrationReport, runConfigMigration } = await import("../src/config-migration.mjs");
      const report = runConfigMigration({ projectRoot, dryRun: !args.includes("--write") });
      if (wantsJson) { await printJson(report); return true; }
      console.log(formatConfigMigrationReport(report));
      return true;
    }
    if (command === "view") {
      const layers = loadEquaxisConfigLayers(resolveModelScopeRoot());
      const viewPayload = {
        schemaVersion: layers.effective.schemaVersion,
        paths: { bundled: layers.bundledPath, global: layers.globalPath, project: layers.projectPath },
        effective: layers.effective
      };
      await writeFormatted(wantsJson, viewPayload, "formatPrettyConfigView");
      return true;
    }
    return await failSubcommandUsage("config", command ? `Unknown config action "${command}".` : "Missing config action (view | migrate).", wantsJson);
  }
  if (group === "protocols") {
    if (command === "verify") {
      const { formatProtocolRegressionReport, runProtocolRegression } = await import("../src/protocol-regression.mjs");
      const report = runProtocolRegression({ projectRoot, config: unifiedConfig });
      console.log(formatProtocolRegressionReport(report));
      process.exit(report.ok ? 0 : report.status || 1);
    }
    return await failSubcommandUsage("protocols", command ? `Unknown protocols action "${command}".` : "Missing action: verify.", wantsJson);
  }
  if (group === "resources") {
    if (command === "read" && payload && !payload.startsWith("-")) {
      const { createDefaultResourceProviderRegistry } = await import("../src/resource-provider-registry.mjs");
      const result = await createDefaultResourceProviderRegistry({ projectRoot, runtimeRoot: computeRuntimeRoot(), cwd: process.cwd(), env: process.env }).read(payload);
      if (wantsJson) await printJson(result);
      else console.log(result.text);
      return true;
    }
    return await failSubcommandUsage("resources", "Expected `equaxis resources read <uri>`.", wantsJson);
  }
  if (group === "runtime") {
    if (command === "dashboard" || command === "status") { await writeFormatted(wantsJson, await buildDoctorReportNow(), "formatPrettyDoctorReport"); return true; }
    if (command === "ssh") {
      const { inspectRemoteWorkspaceConnection } = await import("../src/ssh-remote-workspace.mjs");
      const dirFlag = args.find((a) => a.startsWith("--dir="))?.slice("--dir=".length);
      await printJson(await inspectRemoteWorkspaceConnection({ host: payload && !payload.startsWith("-") ? payload : "", remoteDir: dirFlag, dryRun: true }));
      return true;
    }
    if (command === "pr") {
      const { fetchCurrentBranchPrStatus } = await import("../src/pr-autofix.mjs");
      await printJson(await fetchCurrentBranchPrStatus({ cwd: projectRoot, branch: payload && !payload.startsWith("-") ? payload : undefined }));
      return true;
    }
    return await failSubcommandUsage("runtime", command ? `Unknown runtime action "${command}".` : "Missing action (dashboard | status | ssh | pr).", wantsJson);
  }
  if (group === "diagnostics") { await writeFormatted(wantsJson, await buildDiagnosticReport(), "formatPrettyDiagnosticSummary"); return true; }
  if (group === "versions") {
    const { VersionStore } = await import("../src/version-store.mjs");
    const store = new VersionStore({ projectRoot });
    if (command === "add" && payload) { await printJson(store.writeCandidate(parseJsonArg(payload))); return true; }
    if (command === "list") { await printJson(store.list(payload && !payload.startsWith("-") ? payload : undefined)); return true; }
    return await failSubcommandUsage("versions", "Expected `equaxis versions list` or `versions add <json|@file>`.", wantsJson);
  }
  if (group === "ext") {
    const { runCliExtCommand } = await import("../src/cli-ext.mjs");
    const extRes = await runCliExtCommand(args.slice(1), { projectRoot, runtimeRoot: computeRuntimeRoot(), caps, errCaps });
    process.exit(extRes.exitCode ?? (extRes.ok ? 0 : 1));
  }
  return false;
}

function parseAcpCliFlag(args) {
  let enabled = false;
  const passthroughArgs = [];
  for (const arg of args) {
    if (arg === "--acp") { enabled = true; continue; }
    if (arg.startsWith("--acp=")) {
      const transport = arg.slice("--acp=".length).trim().toLowerCase();
      if (transport && transport !== "stdio" && transport !== "true" && transport !== "1") {
        throw new Error(`Equaxis: unsupported --acp transport "${transport}" (expected stdio)`);
      }
      enabled = true;
      continue;
    }
    if (arg !== "--no-banner") passthroughArgs.push(arg);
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
      piEntry: getPiEntry() || undefined,
      cliPath: fileURLToPath(import.meta.url),
      cliArgs: acpCli.passthroughArgs
    });
    await acpRuntime.closed;
    process.exit(0);
  }
} catch (error) {
  process.stderr.write(`${renderErrorBox("ACP Server Error", error.message, [], errCaps)}\n`);
  process.exit(1);
}

const subcommandCheck = inspectCliSubcommandArgv(cliArgsWithoutProfile);
if (subcommandCheck.didYouMean) {
  process.stderr.write(`${renderErrorBox(`Unknown subcommand "${subcommandCheck.input}"`, subcommandCheck.hint, [`equaxis ${subcommandCheck.didYouMean}`, `equaxis --prompt "${subcommandCheck.input}"`], errCaps)}\n`);
  process.exit(2);
}

try {
  const handled = await handleLocalCommand(cliArgsWithoutProfile);
  if (handled !== false) process.exit(0);
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  if (cliArgsWithoutProfile.includes("--json")) await printJson({ ok: false, error: msg });
  else process.stderr.write(`${renderErrorBox("Command Failed", msg, ["equaxis --help"], errCaps)}\n`);
  process.exit(1);
}

const hasFlag = (name) => {
  for (const arg of cliArgsWithoutProfile) {
    if (arg === "--") break;
    if (arg === name) return true;
  }
  return false;
};
const hasOption = (name) => {
  for (const arg of cliArgsWithoutProfile) {
    if (arg === "--") break;
    if (arg === name || arg.startsWith(`${name}=`)) return true;
  }
  return false;
};

if (hasFlag("--doctor")) {
  const report = await buildDoctorReportNow();
  await writeFormatted(cliArgsWithoutProfile.includes("--json"), report, "formatPrettyDoctorReport");
  process.exit(report.ok ? 0 : 1);
}
if (hasFlag("--diagnostics")) {
  const bundle = await buildDiagnosticReport();
  await writeFormatted(cliArgsWithoutProfile.includes("--json"), bundle, "formatPrettyDiagnosticSummary");
  process.exit(bundle.doctor?.ok ? 0 : 1);
}

const runtimeRoot = computeRuntimeRoot();
const piEntry = getPiEntry() || undefined;
const { runStartupPreflight } = await import("../src/startup-preflight.mjs");
const startup = runStartupPreflight({ projectRoot, runtimeRoot, cwd: process.cwd(), env: process.env, invocationRoot, piEntry, unifiedConfig });
if (!startup.ok) {
  await writeFormatted(cliArgsWithoutProfile.includes("--json"), await buildDoctorReportNow(), "formatPrettyDoctorReport", { stream: process.stderr, streamCaps: errCaps });
  process.exit(1);
}

const extensionContracts = startup.extensionContracts ?? checkExtensionContracts({
  projectRoot: runtimeRoot,
  packageRoot,
  invocationRoot,
  manifestPath: path.resolve(runtimeRoot, unifiedConfig.extensions.manifest)
});
if (!extensionContracts.ok) {
  console.error(formatExtensionContractReport(extensionContracts));
  process.exit(1);
}

const modeFlagIdx = cliArgsWithoutProfile.indexOf("--mode");
const modeValue = hasOption("--mode")
  ? (cliArgsWithoutProfile.find((a) => a.startsWith("--mode="))?.slice(7) ?? (modeFlagIdx !== -1 ? cliArgsWithoutProfile[modeFlagIdx + 1] : ""))
  : "";
const normalizedModeValue = String(modeValue).toLowerCase();
const isHeadlessBatchLaunch =
  ["json", "print"].includes(normalizedModeValue) ||
  cliArgsWithoutProfile.some((a) => ["-p", "--print"].includes(a));
const isStructuredLaunch =
  ["json", "rpc", "acp", "print"].includes(normalizedModeValue) ||
  cliArgsWithoutProfile.some((a) => ["-p", "--print", "--doctor", "--diagnostics", "--list-models", "--json"].includes(a));
const profileSelection = resolveEffectiveExtensionSelection(runtimeProfile, unifiedConfig.extensions, process.env, { headless: isHeadlessBatchLaunch });
const required = resolveRequiredExtensionsFromEnv(process.env);
const resolvedPiEntry = process.env.EQUAXIS_PI_ENTRY?.trim() || piEntry || "";
const launchExtPlan = resolveDegradeExtensionLaunchPlan({
  runtimeRoot,
  manifest: extensionContracts.manifest,
  selection: profileSelection,
  required,
  piEntry: resolvedPiEntry,
  preloadUrl: pathToFileURL(path.join(packageRoot, "src", "cli-degrade-preload.mjs")).href
});
for (const skipped of launchExtPlan.skippedMissing) {
  process.stderr.write(`[equaxis] Warning: degraded optional extension "${skipped.id}" (missing file: .pi/extensions/${skipped.entry})\n`);
}
const extensionArgs = launchExtPlan.extensionArgs;
const loadsEquaxisTui = extensionArgs.some((p) => p.includes("equaxis-tui"));

if (!(loadsEquaxisTui && !isStructuredLaunch)) {
  const { formatEquaxisBanner, shouldShowBanner } = await import("../src/cli-banner.mjs");
  if (shouldShowBanner(cliArgsWithoutProfile, { suppressForTui: false })) {
    process.stdout.write(formatEquaxisBanner({ caps, version: readPackageVersion(), profile: runtimeProfile }));
  }
}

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
const { resolveDefaultMainModel } = await import("../src/model-slots.mjs");
const defaultMain = resolveDefaultMainModel({ cwd: process.cwd(), env: process.env });
const isResumingSession = ["--continue", "-c", "--resume", "-r", "--session"].some((flag) => hasOption(flag));
const hasExplicitProvider = hasOption("--provider");
const hasExplicitModel = hasOption("--model");
const modelArgs = [];
if (!isResumingSession) {
  if (!hasExplicitProvider && !hasExplicitModel && defaultMain?.provider) modelArgs.push("--provider", defaultMain.provider);
  if (!hasExplicitModel && !hasExplicitProvider && defaultMain?.model) modelArgs.push("--model", defaultMain.model);
  if (!hasOption("--thinking") && defaultMain?.thinkingLevel) modelArgs.push("--thinking", defaultMain.thinkingLevel);
}

if (
  !hasOption("--model") &&
  !hasOption("--provider") &&
  !cliArgsWithoutProfile.includes("--offline") &&
  !cliArgsWithoutProfile.includes("--list-models") &&
  !cliArgsWithoutProfile.includes("--pi-help")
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
    const { formatMissingCredentialNotice } = await import("../src/cli-formatters.mjs");
    process.stderr.write(`${formatMissingCredentialNotice(credCheck, { isTTY: Boolean(process.stderr.isTTY), isStructuredLaunch, caps: errCaps })}\n`);
  }
}

let forwardedCliArgs;
try {
  forwardedCliArgs = translateEquaxisPromptArgs(cliArgsWithoutProfile);
} catch (error) {
  process.stderr.write(`${renderErrorBox("Argument Error", error instanceof Error ? error.message : String(error), ["equaxis --help"], errCaps)}\n`);
  process.exit(1);
}

const agentDir = resolveCliPiAgentDir(process.env);
let externalUiResult = { resolved: [], unresolved: [] };
if (!isStructuredLaunch && profileSelection !== null) {
  const { resolveExternalUiExtensions } = await import("../src/tui/equaxis-tui-plugins.mjs");
  const { isWorkspaceTrusted } = await import("../src/workspace-trust.mjs");
  const cwdTrusted =
    sameFsPath(projectRoot, packageRoot) || isWorkspaceTrusted(process.cwd()).trusted;
  externalUiResult = resolveExternalUiExtensions({
    unifiedConfig,
    env: process.env,
    cwd: process.cwd(),
    agentDir,
    allowProjectExtensions: cwdTrusted
  });
}
if (externalUiResult.unresolved.length > 0 && !isStructuredLaunch) {
  process.stderr.write(`[equaxis-tui] 未找到外部 UI 扩展：${externalUiResult.unresolved.join(", ")}\n`);
}
const externalUiArgs = externalUiResult.resolved.flatMap((extPath) => ["--extension", extPath]);
let themeArgs = [];
if (loadsEquaxisTui && !isStructuredLaunch) {
  const { resolveCliThemeArgs } = await import("../src/tui/equaxis-tui-view.mjs");
  themeArgs = resolveCliThemeArgs({ runtimeRoot, cliArgs: cliArgsWithoutProfile, loadsEquaxisTui, isStructuredLaunch, env: process.env, agentDir, configTheme: unifiedConfig?.ui?.theme });
}

const defaultToolArgs = hasExplicitToolsOption(forwardedCliArgs) ? [] : ["--tools", "+grep,+find,+ls"];

let titlePreloadArgs = [];
if (!isStructuredLaunch) {
  const { applyInitialEquaxisTitle } = await import("../src/tui/equaxis-terminal-title.mjs");
  applyInitialEquaxisTitle({ cwd: process.cwd(), isTTY: Boolean(process.stdout.isTTY), isStructuredLaunch });
  titlePreloadArgs = ["--import", pathToFileURL(path.join(packageRoot, "src", "tui", "equaxis-title-preload.mjs")).href];
}

if (!resolvedPiEntry) {
  process.stderr.write(`${renderErrorBox("Failed to start Equaxis", "Missing @earendil-works/pi-coding-agent CLI entry.", ["equaxis doctor"], errCaps)}\n`);
  process.exit(1);
}
if (!cliArgsWithoutProfile.includes("--pi-help") && !cliArgsWithoutProfile.includes("--list-models")) {
  ensureGitInfoExcludeRules(process.cwd(), { ownPackageRoot: packageRoot });
  ensureGitInfoExcludeRules(projectRoot, { ownPackageRoot: packageRoot });
}
const builtinMcpArgs = profileSelection === null || hasOption("--no-mcp") ? [] : ["--extension", "builtin:mcp", "--extension", "builtin:codemode"];
const piChildArgs = [...titlePreloadArgs, ...launchExtPlan.preloadArgs, resolvedPiEntry, "--no-extensions", ...builtinMcpArgs, ...extensionArgs, ...externalUiArgs, ...themeArgs, ...defaultToolArgs, ...modelArgs, ...forwardedCliArgs];
const { launchPiChild } = await import("../src/cli-json-exit.mjs");
process.exit(await launchPiChild(piChildArgs, {
  jsonMode: String(modeValue).toLowerCase() === "json",
  cwd: process.cwd(),
  env: { ...process.env, ...launchExtPlan.envPatch },
  onSpawnError: (error) => process.stderr.write(`${renderErrorBox("Failed to start Equaxis", error.message, ["equaxis doctor"], errCaps)}\n`)
}));
