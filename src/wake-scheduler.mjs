/**
 * Quota-aware auto-wake (huangruiteng/loopx quota should-run + scheduler
 * hint, Windows slice).
 *
 * The eligibility decision already lives in goal-state (shouldRunGoal:
 * gates first, then the token window). This module turns it into a wake
 * plan: a probe (scripts/equaxis-wake.mjs) answers "should this goal lane
 * act now", a schtasks builder registers the cadence, and — only when the
 * user opts in via goalState.autoWake.enabled — runScheduledWake launches
 * an Equaxis session with the goal's nextAction. Auto-execution is OFF by
 * default; the probe + scheduler registration are the default posture.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnManaged } from "#sandbox/spawn-managed";
import { shouldRunGoal } from "./goal-state.mjs";

const OWN_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveWakeScript(projectRoot) {
  const resolved = path.resolve(projectRoot);
  const localScript = path.join(resolved, "scripts", "equaxis-wake.mjs");
  if (fs.existsSync(localScript)) {
    return { script: localScript, externalCwdArg: null };
  }
  const ownScript = path.join(OWN_PACKAGE_ROOT, "scripts", "equaxis-wake.mjs");
  if (fs.existsSync(resolved) && fs.existsSync(ownScript)) {
    return { script: ownScript, externalCwdArg: resolved };
  }
  return { script: localScript, externalCwdArg: null };
}

function resolveEquaxisEntry(projectRoot) {
  const resolved = path.resolve(projectRoot);
  const localEntry = path.join(resolved, "scripts", "equaxis.mjs");
  if (fs.existsSync(localEntry)) return "scripts/equaxis.mjs";
  const ownEntry = path.join(OWN_PACKAGE_ROOT, "scripts", "equaxis.mjs");
  if (fs.existsSync(resolved) && fs.existsSync(ownEntry)) return ownEntry;
  return "scripts/equaxis.mjs";
}

/**
 * Combine the goal eligibility decision with the autoWake config into one
 * wake plan. `wouldRun` is true only when eligible AND autoWake is enabled
 * AND the goal has a nextAction — the three-way gate keeps scheduled
 * execution explicit.
 *
 * @param {{ goal?: object|null, config?: object, now?: () => string }} options
 */
export function buildWakePlan({ goal, config = {}, now = () => new Date().toISOString() } = {}) {
  if (!goal) {
    return { eligible: false, reason: "no_active_goal", gate: null, spent: null, budget: null, nextEligibleAt: null, nextAction: null, wouldRun: false };
  }
  const decision = shouldRunGoal(goal, { now });
  const autoWake = config.autoWake ?? {};
  const nextAction = String(goal.nextAction ?? "").trim() || null;
  return {
    eligible: decision.eligible,
    reason: decision.reason,
    gate: decision.gate ?? null,
    spent: decision.spent ?? null,
    budget: decision.budget ?? null,
    nextEligibleAt: decision.nextEligibleAt ?? null,
    nextAction,
    wouldRun: decision.eligible === true && autoWake.enabled === true && nextAction !== null
  };
}

/**
 * Windows Task Scheduler registration command for the wake probe:
 * runs scripts/equaxis-wake.mjs --scheduled every `intervalMinutes`.
 * Returns the schtasks create string (run it in an admin shell).
 *
 * On Linux the equivalent is a systemd user timer (no root needed):
 * `scheduledTaskCommand` returns the shell snippet that writes the service
 * and timer units to ~/.config/systemd/user/ and enables the timer. The
 * snippet only prints what to run — registration stays explicit.
 *
 * @param {{ projectRoot: string, intervalMinutes?: number, taskName?: string, nodeCmd?: string }} options
 */
export function scheduledTaskCommand({ projectRoot, intervalMinutes = 30, taskName = "EquaxisWake", nodeCmd = process.execPath, platform = process.platform } = {}) {
  const safeTaskName = String(taskName ?? "EquaxisWake").replace(/[\r\n"]/g, "").trim() || "EquaxisWake";
  const { script, externalCwdArg } = resolveWakeScript(projectRoot);
  const cwdFlag = externalCwdArg ? ` --cwd "${externalCwdArg}"` : "";
  if (platform !== "win32") {
    return systemdUserTimerSnippet({ projectRoot, intervalMinutes, taskName: safeTaskName, nodeCmd, script: `${script}${cwdFlag}` });
  }
  const winPath = (value) => String(value).replace(/[\r\n"]/g, "").replaceAll("/", "\\");
  const winCwdFlag = externalCwdArg ? ` --cwd "${winPath(externalCwdArg)}"` : "";
  const task = `"${winPath(nodeCmd)}" "${winPath(script)}" --scheduled${winCwdFlag}`;
  const quotedTr = `"${task.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return `schtasks /Create /TN "${safeTaskName}" /TR ${quotedTr} /SC MINUTE /MO ${Math.max(1, Math.floor(intervalMinutes))} /F`;
}

/** Linux/macOS slice: systemd --user oneshot service + calendar timer.
 * Returns a single copy-pasteable shell snippet (heredoc writes both unit
 * files, then daemon-reload + enable --now). Unit names are derived from the
 * task name (lowercased, sanitized) so several projects can register their
 * own wake timers side by side. */
function systemdUserTimerSnippet({ projectRoot, intervalMinutes, taskName, nodeCmd, script }) {
  const safeTaskName = String(taskName ?? "EquaxisWake").replace(/[\r\n]/g, " ").trim() || "EquaxisWake";
  const unit = safeTaskName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "equaxis-wake";
  const minutes = Math.max(1, Math.floor(intervalMinutes));
  // OnCalendar=*:0/N fires every N minutes on the wall clock.
  const service = [
    "[Unit]",
    `Description=Equaxis scheduled wake probe (${safeTaskName})`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${nodeCmd} ${script} --scheduled`,
    `WorkingDirectory=${path.resolve(projectRoot)}`
  ].join("\n");
  const timer = [
    "[Unit]",
    `Description=Run the Equaxis wake probe every ${minutes} minutes`,
    "",
    "[Timer]",
    `OnCalendar=*:0/${minutes}`,
    "Persistent=true",
    "Unit=" + unit + ".service",
    "",
    "[Install]",
    "WantedBy=timers.target"
  ].join("\n");
  const base = "~/.config/systemd/user";
  const asPrintf = (content) => content
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "%%")
    .replaceAll("\n", "\\n")
    .replaceAll("'", "'\\''");
  return [
    "# Linux wake registration (systemd user timer, no root needed):",
    `mkdir -p ${base} \\`,
    `&& printf '${asPrintf(service)}' > ${base}/${unit}.service \\`,
    `&& printf '${asPrintf(timer)}' > ${base}/${unit}.timer \\`,
    "&& systemctl --user daemon-reload \\",
    `&& systemctl --user enable --now ${unit}.timer`,
    "",
    `# verify: systemctl --user list-timers ${unit}.timer; journalctl --user -u ${unit}.service -f`,
    `# remove: systemctl --user disable --now ${unit}.timer && rm ${base}/${unit}.{service,timer} && systemctl --user daemon-reload`
  ].join("\n");
}

/**
 * Run the scheduled wake: when the plan says wouldRun, spawn an Equaxis
 * session (json mode, nextAction as the prompt) with the configured
 * provider/model (autoWake.provider/model — required when autoWake is
 * enabled; no vendor default is assumed). Returns the plan + started
 * flag; never spawns when not wouldRun.
 */
export async function runScheduledWake({ projectRoot, config = {}, goal, spawnImpl, log = () => {} } = {}) {
  const plan = buildWakePlan({ goal, config });
  if (!plan.wouldRun) {
    log(`wake skipped: ${plan.reason}`);
    return { ...plan, started: false, args: null };
  }
  const autoWake = config.autoWake ?? {};
  const provider = String(autoWake.provider ?? "").trim();
  const model = String(autoWake.model ?? "").trim();
  if (!provider || !model) {
    const error = "autoWake is enabled but goalState.autoWake.provider/model is not set — configure them in .equaxis/equaxis.json";
    log(`wake skipped: ${error}`);
    return { ...plan, started: false, args: null, error };
  }
  const entryScript = spawnImpl ? "scripts/equaxis.mjs" : resolveEquaxisEntry(projectRoot);
  const args = [entryScript, "--mode", "json", "--thinking", "off", "--provider", provider, "--model", model, String(plan.nextAction)];
  const launch = spawnImpl ?? ((cmd, argv) => new Promise((resolve, reject) => {
    let settled = false;
    const child = spawnManaged(cmd, argv, {
      cwd: path.resolve(projectRoot),
      stdio: "inherit",
      windowsHide: true,
      trackProcessTree: true,
      processLabel: "equaxis-wake"
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal: sig });
    });
  }));
  let launchOutcome = null;
  try {
    launchOutcome = await launch(process.execPath, args);
  } catch (error) {
    log(`wake spawn failed: ${String(error?.message ?? error)}`);
    return { ...plan, started: false, args };
  }
  if (!spawnImpl && launchOutcome && (launchOutcome.code !== 0 || launchOutcome.signal)) {
    log(`wake exited unsuccessfully: code=${launchOutcome.code ?? "null"} signal=${launchOutcome.signal ?? "none"}`);
    return {
      ...plan,
      started: false,
      args,
      exitCode: launchOutcome.code ?? null,
      ...(launchOutcome.signal ? { signal: launchOutcome.signal } : {})
    };
  }
  log(`wake launched: ${provider}/${model} — ${plan.nextAction}`);
  return { ...plan, started: true, args };
}
