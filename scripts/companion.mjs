#!/usr/bin/env node
/**
 * Companion CLI — persistent AI teammates for Equaxis (M0).
 *
 *   companion create <name> [--persona "..."] [--workspace dir] [--model id]
 *   companion list
 *   companion show <name>
 *   companion task <name> "<instruction>"
 *   companion status [--teammate <name>] [--all]
 *   companion feed [n]
 *   companion worker [--once] [--poll 2000]
 *
 * The worker is the runtime: it claims pending tasks FIFO and runs each as
 * a Pi JSON-mode subprocess inside the teammate's workspace, then notifies
 * (local feed always; Telegram / desktop when configured).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTaskPatch, revertTask } from "../src/companion-artifacts.mjs";
import { CompanionStore } from "../src/companion-store.mjs";
import { applyTemplate, buildTemplate, formatTemplateReport, parseTemplate } from "../src/companion-templates.mjs";
import { parseDurationMs } from "../src/duration.mjs";
import { teammateModelArgs } from "../src/model-slots.mjs";
import { resolveRuntimeRoot } from "../src/runtime-root.mjs";
import { listBackends, resolveBackend } from "./companion-cli/backends.mjs";
import { runWorkerOrServeCommand } from "./companion-cli/worker.mjs";
import {
  findEquaxisProjectRoot,
  listProjectCompanionCandidateDirs,
  resolveProjectCompanionDir
} from "#protocol/equaxis-paths";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findProjectRoot(start) {
  const explicitRoot = String(process.env.EQUAXIS_COMPANION_PROJECT_ROOT ?? "").trim();
  if (explicitRoot) return path.resolve(explicitRoot);
  const startResolved = path.resolve(start);
  if (
    fs.existsSync(path.join(startResolved, ".equaxis", "companion")) ||
    fs.existsSync(path.join(startResolved, ".pi", "companion"))
  ) {
    return startResolved;
  }
  return findEquaxisProjectRoot(startResolved, { fallbackRoot: startResolved });
}

const projectRoot = findProjectRoot(process.cwd());
const runtimeRoot = resolveRuntimeRoot(projectRoot, packageRoot);
const storeRoot = (() => {
  const primary = resolveProjectCompanionDir(projectRoot);
  if (fs.existsSync(primary)) return primary;
  for (const cand of listProjectCompanionCandidateDirs(projectRoot)) {
    if (fs.existsSync(path.join(cand, "teammates.json"))) return cand;
  }
  return primary;
})();

function fail(message) {
  console.error(`companion: ${message}`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printTeammate(teammate) {
  console.log(`@${teammate.name}${teammate.model ? ` (${teammate.model})` : ""}`);
  if (teammate.persona) console.log(`  persona: ${teammate.persona}`);
  if (teammate.hiredBy) console.log(`  hiredBy: @${teammate.hiredBy}`);
  console.log(`  workspace: ${teammate.workspace}`);
  console.log(`  tasks: ${teammate.stats.completed} done, ${teammate.stats.failed} failed`);
  console.log(`  context: ${teammate.sessionId ? `continuous (session ${teammate.sessionId.slice(0, 8)})` : "cold start per task"}`);
  if (teammate.stats.totalCostUsd || teammate.budgetUsd !== null) {
    const cap = teammate.budgetUsd !== null ? ` / cap $${Number(teammate.budgetUsd).toFixed(4)}` : "";
    console.log(`  spend: $${Number(teammate.stats.totalCostUsd ?? 0).toFixed(4)}${cap} / ${teammate.stats.totalTokens} tokens`);
  }
}

function parseBudgetFlag(raw) {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if (!normalized || normalized === "off" || normalized === "none" || normalized === "null" || normalized === "clear") {
    return null;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`invalid budget "${raw}" (use a non-negative USD number or "off")`);
  }
  return value;
}

function printTask(task, store) {
  const teammate = store.teammates.find((t) => t.id === task.teammateId);
  const name = teammate ? `@${teammate.name}` : task.teammateId.slice(0, 8);
  const badge = `[${task.status}]`;
  console.log(`${badge} ${name} ${task.id.slice(0, 8)} (attempt ${task.attempts}) — ${task.instruction.slice(0, 80)}${task.instruction.length > 80 ? "…" : ""}`);
  if (task.status === "done" && task.result) {
    console.log(`    result: ${task.result.split("\n").slice(0, 4).join("\n    ").slice(0, 400)}`);
  }
  if (task.error) console.log(`    error: ${task.error.slice(0, 200)}`);
  if (task.usage) console.log(`    usage: ${task.usage.totalTokens} tokens, $${Number(task.usage.costUsd).toFixed(5)}${task.usage.model ? ` (${task.usage.model})` : ""}`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  if (!command || command === "help" || command === "--help") {
    console.log(`Companion CLI — persistent AI teammates (Equaxis M0)

  create <name> [--persona "..."] [--workspace dir] [--model id] [--budget usd]
                                                                   create/update a teammate
  list                                                             list teammates
  show <name>                                                      show one teammate
  task <name> "<instruction>"                                      submit a task (queued FIFO)
  message <name> "<text>"                                          send a message to a teammate's inbox
  routine add <name> --every 30m "<instruction>"                   schedule a recurring task
  routine list | routine remove <id>                               manage routines
  export <name>... [--all] [--out file.json]                       write a template (no secrets)
  import <file.json> [--rename new-name] [--overwrite] [--dry-run]  create teammates from a template
  credentials issue <name> [--label "phone"] [--ttl 30d]           mint a scoped credential (shown once)
  credentials rotate <id-prefix> [--ttl 30d]                       revoke + reissue (new value shown once)
  credentials list | credentials revoke <id-prefix>                manage scoped credentials
  status [--teammate <name>] [--all]                               task queue status
  feed [n]                                                         last n feed entries (default 20)
  logs <task-id> [--lines 100]                                     stream log of a task (works while running)
  patch <task-id> [--out file.patch]                               unified diff of what the task changed (git apply-able)
  revert <task-id> [--force]                                       undo a task in its workspace (refuses if later work touched it)
  topology [--json]                                                show teammate collaboration graph (hires, delegations, messages)
  budget [team <usd|off> | <name> <usd|off>] [--team <usd|off>] [--teammate <name> --limit <usd|off>] [--json]
                                                                   inspect or configure team/teammate USD cost caps
  reset <name>                                                     forget the teammate's conversation (next task starts cold)
  worker [--once] [--poll <ms>] [--concurrency 2] [--context per-teammate|per-task]
         [--sandbox auto|directory|bwrap|container|ssh|off] [--ssh-host <alias>] [--home isolated|shared]
  backends                                                         show execution backends and their availability
                                                                   drain the queue (Ctrl-C to stop)
  serve [--port 7890] [--listen <host>] [--allow-host h:p[,...]] [--no-pwa]
                                                                   webhook ingress + worker + mobile dashboard

State lives in ${path.relative(process.cwd(), storeRoot) || storeRoot}`);
    return;
  }

function resolveTaskByIdOrPrefix(store, rawId) {
  const needle = String(rawId ?? "").trim();
  if (!needle) return { task: null, error: "task id or prefix is required" };
  const exact = store.getTask(needle);
  if (exact) return { task: exact };
  const matches = store.listTasks({}).filter((t) => t.id.startsWith(needle));
  if (matches.length === 0) return { task: null, error: `no task matches "${needle}"` };
  if (matches.length > 1) return { task: null, error: `ambiguous task prefix "${needle}" (${matches.length} matches)` };
  return { task: matches[0] };
}

  const isWorkerCommand = command === "worker" || command === "serve";
  const store = CompanionStore.open(storeRoot, { recoverRunning: isWorkerCommand });
  if (store.recoveredOnOpen.length) {
    console.error(`companion: recovered ${store.recoveredOnOpen.length} task(s) left running by a crashed worker`);
  }

  switch (command) {
    case "create": {
      const name = positional[0];
      if (!name) return fail("create requires <name> (kebab-case)");
      if (flags.model) {
        try {
          teammateModelArgs(String(flags.model));
        } catch (error) {
          return fail(`--model ${flags.model}: ${error.message}`);
        }
      }
      let budgetUsd;
      if (flags.budget !== undefined) {
        try {
          budgetUsd = parseBudgetFlag(flags.budget);
        } catch (error) {
          return fail(error.message);
        }
      }
      const input = {
        name,
        persona: flags.persona,
        workspace: flags.workspace,
        model: flags.model,
        ...(flags.budget !== undefined ? { budgetUsd } : {})
      };
      const existing = store.getTeammate(name);
      const teammate = existing ? store.updateTeammate(name, input) : store.createTeammate(input);
      console.log(existing ? `updated` : `created`);
      printTeammate(teammate);
      return;
    }
    case "list": {
      const teammates = store.listTeammates();
      if (!teammates.length) return console.log("no teammates yet — companion create <name>");
      for (const teammate of teammates) printTeammate(teammate);
      return;
    }
    case "show": {
      const teammate = store.getTeammate(positional[0] ?? "");
      if (!teammate) return fail(`teammate "${positional[0]}" not found`);
      printTeammate(teammate);
      const tasks = store.listTasks({ teammateId: teammate.id }).slice(-5);
      for (const task of tasks) printTask(task, store);
      return;
    }
    case "task": {
      const [name, ...instructionParts] = positional;
      const instruction = instructionParts.join(" ").trim();
      if (!name || !instruction) return fail('task requires <name> "<instruction>"');
      const task = store.enqueue(name, instruction);
      console.log(`queued ${task.id.slice(0, 8)} for @${name} — run "companion worker" to process (or companion worker --once)`);
      return;
    }
    case "export": {
      const names = flags.all ? null : positional.filter(Boolean);
      if (!flags.all && !names.length) return fail("export requires <name>... or --all");
      try {
        const template = buildTemplate(store.listTeammates(), { names });
        const text = `${JSON.stringify(template, null, 2)}\n`;
        if (flags.out) {
          const target = path.resolve(process.cwd(), String(flags.out));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, text, "utf8");
          console.log(`exported ${template.teammates.length} teammate(s) → ${target}`);
        } else {
          process.stdout.write(text);
        }
      } catch (error) {
        return fail(error.message);
      }
      return;
    }
    case "import": {
      const file = positional[0];
      if (!file) return fail("import requires <file.json>");
      let text;
      try {
        text = fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
      } catch (error) {
        return fail(`cannot read ${file}: ${error.message}`);
      }
      try {
        const parsed = parseTemplate(text);
        const report = applyTemplate(store, parsed, {
          rename: typeof flags.rename === "string" ? flags.rename : null,
          overwrite: flags.overwrite === true,
          dryRun: flags["dry-run"] === true
        });
        console.log(formatTemplateReport(report));
      } catch (error) {
        return fail(error.message);
      }
      return;
    }
    case "credentials": {
      const sub = positional[0];
      if (sub === "issue") {
        const name = positional[1];
        if (!name) return fail('credentials issue requires <name> [--label "..."]');
        try {
          const ttlMs = flags.ttl ? parseDurationMs(String(flags.ttl)) : null;
          if (flags.ttl && !Number.isFinite(ttlMs)) return fail(`cannot parse --ttl "${flags.ttl}" (use 30d, 12h, 90m)`);
          const { credential, mint } = store.issueTeammateCredential(name, { label: flags.label ?? "", ttlMs });
          console.log(`credential ${credential.id.slice(0, 8)} for @${name}${credential.label ? ` (${credential.label})` : ""}${credential.expiresAt ? ` — expires ${credential.expiresAt.slice(0, 10)}` : ""}`);
          console.log(`  bearer: ${mint}`);
          console.log("  shown once — store it now; it may only queue tasks for this teammate");
        } catch (error) {
          return fail(error.message);
        }
        return;
      }
      if (sub === "list" || !sub) {
        const credentials = store.listCredentials();
        if (!credentials.length) return console.log("no scoped credentials — companion credentials issue <name>");
        const day = 24 * 3600 * 1000;
        for (const entry of credentials) {
          const expiry = entry.expiresAt
            ? (() => {
                const left = Date.parse(entry.expiresAt) - Date.now();
                if (left <= 0) return `EXPIRED ${entry.expiresAt.slice(0, 10)}`;
                const days = Math.ceil(left / day);
                return days <= 7 ? `expires in ${days}d` : `expires ${entry.expiresAt.slice(0, 10)}`;
              })()
            : "no expiry";
          const state = entry.revokedAt
            ? `revoked ${entry.revokedAt.slice(0, 10)}`
            : entry.lastUsedAt
              ? `last used ${entry.lastUsedAt.slice(0, 10)}`
              : "never used";
          const rotated = entry.rotatedFromId ? ` rotated from ${entry.rotatedFromId.slice(0, 8)}` : "";
          console.log(`${entry.id.slice(0, 8)} @${entry.teammate.padEnd(12)} [${state}] ${expiry}${rotated}${entry.label ? ` ${entry.label}` : ""}`);
        }
        const expiring = store.expiringCredentials();
        if (expiring.length) {
          console.log(`\n${expiring.length} credential(s) expired or expiring within 7 days — rotate with: companion credentials rotate <id-prefix>`);
        }
        return;
      }
      if (sub === "rotate") {
        const id = positional[1];
        if (!id) return fail("credentials rotate requires <id-prefix>");
        const ttlMs = flags.ttl ? parseDurationMs(String(flags.ttl)) : null;
        if (flags.ttl && !Number.isFinite(ttlMs)) return fail(`cannot parse --ttl "${flags.ttl}"`);
        try {
          const { credential, mint, previous } = store.rotateCredential(id, { ttlMs });
          console.log(`rotated ${previous.id.slice(0, 8)} → ${credential.id.slice(0, 8)} (@${credential.teammate})`);
          console.log(`  bearer: ${mint}`);
          console.log("  shown once — the previous value is already revoked");
        } catch (error) {
          return fail(error.message);
        }
        return;
      }
      if (sub === "revoke") {
        const id = positional[1];
        if (!id) return fail("credentials revoke requires <id-prefix>");
        try {
          const record = store.revokeCredential(id);
          console.log(`revoked ${record.id.slice(0, 8)} (@${record.teammate})`);
        } catch (error) {
          return fail(error.message);
        }
        return;
      }
      return fail("credentials requires issue | list | revoke");
    }
    case "status": {
      const teammate = flags.teammate ? store.getTeammate(flags.teammate) : null;
      if (flags.teammate && !teammate) return fail(`teammate "${flags.teammate}" not found`);
      const tasks = store.listTasks(teammate ? { teammateId: teammate.id } : {});
      const visible = flags.all ? tasks : tasks.filter((t) => t.status !== "done" || Date.parse(t.finishedAt ?? "") > Date.now() - 24 * 3600 * 1000);
      const counts = {};
      for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
      console.log(`queue: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "empty"}`);
      const spend = store.listTeammates().reduce((sum, t) => sum + (t.stats.totalCostUsd ?? 0), 0);
      if (spend > 0) console.log(`spend: $${spend.toFixed(4)} total — ${store.listTeammates().filter((t) => t.stats.totalCostUsd).map((t) => `@${t.name} $${t.stats.totalCostUsd.toFixed(4)}`).join(", ")}`);
      for (const task of visible.slice(-20)) printTask(task, store);
      return;
    }
    case "reset": {
      const name = positional[0];
      if (!name) return fail("reset requires <name>");
      try {
        const previous = store.resetTeammateSession(name);
        console.log(previous
          ? `@${name}: conversation cleared (was ${previous.slice(0, 8)}) — the next task starts cold`
          : `@${name}: no conversation to clear`);
      } catch (error) {
        return fail(error.message);
      }
      return;
    }
    case "patch": {
      const taskId = positional[0];
      if (!taskId) return fail("patch requires <task-id>");
      const { task, error } = resolveTaskByIdOrPrefix(store, taskId);
      if (!task) return fail(error);
      const teammate = store.teammates.find((t) => t.id === task.teammateId);
      const workspace = teammate ? store.teammateDirectory(teammate, projectRoot) : projectRoot;
      const result = buildTaskPatch({ rootDir: store.rootDir, taskId: task.id, workspace });
      if (!result.ok) return fail(result.error);
      for (const entry of result.skipped) console.error(`companion: patch skipped ${entry.path} — ${entry.reason}`);
      if (!result.patch) return console.log("nothing to apply (no applicable text changes)");
      if (flags.out) {
        const target = path.resolve(process.cwd(), String(flags.out));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, result.patch, "utf8");
        console.log(`wrote ${target} (${result.counts.added} added, ${result.counts.modified} modified, ${result.counts.deleted} deleted)`);
      } else {
        process.stdout.write(result.patch);
      }
      return;
    }
    case "revert": {
      const taskId = positional[0];
      if (!taskId) return fail("revert requires <task-id>");
      const { task, error } = resolveTaskByIdOrPrefix(store, taskId);
      if (!task) return fail(error);
      const teammate = store.teammates.find((t) => t.id === task.teammateId);
      const workspace = teammate ? store.teammateDirectory(teammate, projectRoot) : projectRoot;
      const result = revertTask({
        rootDir: store.rootDir,
        taskId: task.id,
        workspace,
        tasks: store.listTasks({}),
        force: flags.force === true
      });
      if (!result.ok) return fail(result.error);
      console.log(`reverted ${task.id.slice(0, 8)}: restored ${result.restored.length}, removed ${result.removed.length}${result.forced ? " (forced)" : ""}`);
      for (const entry of result.skipped) console.log(`  could not revert ${entry.path} — ${entry.reason}`);
      return;
    }
    case "topology": {
      const topo = store.buildCollaborationTopology();
      if (flags.json === true) {
        console.log(JSON.stringify(topo, null, 2));
        return;
      }
      console.log(`topology: ${topo.nodes.length} teammate(s), ${topo.edges.length} edge(s) (delegations: ${topo.summary.delegations}, hires: ${topo.summary.hires}, messages: ${topo.summary.messages})`);
      if (topo.budget.teamBudgetUsd !== null) {
        console.log(`team budget: $${topo.budget.teamSpendUsd.toFixed(4)} / $${topo.budget.teamBudgetUsd.toFixed(4)}${topo.budget.teamExceeded ? " [EXCEEDED]" : ""}`);
      }
      for (const node of topo.nodes) {
        const cap = node.budgetUsd !== null ? ` / cap $${node.budgetUsd.toFixed(4)}` : "";
        const hired = node.hiredBy ? ` (hired by @${node.hiredBy})` : "";
        console.log(`  @${node.name}${hired} — $${node.spendUsd.toFixed(4)}${cap}, active ${node.activeTasks}, pending ${node.pendingTasks}`);
      }
      for (const edge of topo.edges) {
        console.log(`  @${edge.from} -> @${edge.to} [${edge.kind} x${edge.count}]`);
      }
      return;
    }
    case "budget": {
      try {
        const patch = {};
        if (flags.team !== undefined) patch.teamBudgetUsd = parseBudgetFlag(flags.team);
        if (typeof flags.teammate === "string" && flags.limit !== undefined) {
          patch.teammate = flags.teammate;
          patch.budgetUsd = parseBudgetFlag(flags.limit);
        }
        if (positional[0] === "team" && positional[1] !== undefined) {
          patch.teamBudgetUsd = parseBudgetFlag(positional[1]);
        } else if (positional[0] && positional[0] !== "show" && positional[1] !== undefined) {
          patch.teammate = positional[0];
          patch.budgetUsd = parseBudgetFlag(positional[1]);
        }
        const cfg = Object.keys(patch).length ? store.setBudgetConfig(patch) : store.getBudgetConfig();
        if (flags.json === true) {
          console.log(JSON.stringify(cfg, null, 2));
          return;
        }
        console.log(`team budget: $${cfg.teamSpendUsd.toFixed(4)} / ${cfg.teamBudgetUsd !== null ? `$${cfg.teamBudgetUsd.toFixed(4)}` : "unlimited"}${cfg.teamExceeded ? " [EXCEEDED]" : ""}`);
        for (const t of cfg.teammates) {
          console.log(`  @${t.name.padEnd(16)} $${t.spendUsd.toFixed(4)} / ${t.budgetUsd !== null ? `$${t.budgetUsd.toFixed(4)}` : "unlimited"}${t.exceeded ? " [EXCEEDED]" : ""}`);
        }
      } catch (error) {
        return fail(error.message);
      }
      return;
    }
    case "logs": {
      const taskId = positional[0];
      if (!taskId) return fail("logs requires <task-id>");
      const { task, error } = resolveTaskByIdOrPrefix(store, taskId);
      if (!task) return fail(error);
      const tail = store.readTaskLog(task.id, { lines: Number(flags.lines ?? 100) });
      if (!tail.exists) return console.log(`no log for ${task.id.slice(0, 8)} (${task.status})`);
      if (tail.truncated) console.log(`… (showing the last ${tail.lines.length} lines)`);
      console.log(tail.lines.join("\n"));
      return;
    }
    case "feed": {
      const limit = Number(positional[0] ?? 20);
      const entries = store.readFeed(Number.isFinite(limit) && limit > 0 ? limit : 20);
      if (!entries.length) return console.log("feed is empty");
      for (const entry of entries.reverse()) {
        console.log(`${entry.at} ${entry.kind} ${entry.teammate ? `@${entry.teammate}` : ""}`);
        console.log(`  ${String(entry.text ?? "").split("\n").slice(0, 3).join("\n  ").slice(0, 400)}`);
      }
      return;
    }
    case "message": {
      const [name, ...textParts] = positional;
      const text = textParts.join(" ").trim();
      if (!name || !text) return fail('message requires <name> "<text>"');
      try {
        store.sendMessage({ from: "human", to: name, text });
        console.log(`message delivered to @${name} (read on their next task)`);
      } catch (error) {
        return fail(error.message);
      }
      return;
    }
    case "routine": {
      const sub = positional[0];
      const name = positional[1];
      const instruction = positional.slice(2).join(" ").trim();
      if (sub === "add") {
        if (!name || !instruction || !flags.every) return fail('routine add requires <name> --every <30m|2h|1d> "<instruction>"');
        const everyMs = parseDurationMs(String(flags.every));
        if (!Number.isFinite(everyMs)) return fail(`cannot parse interval "${flags.every}" (use 30m, 2h, 1d, or milliseconds)`);
        try {
          const routine = store.addRoutine({ teammate: name, instruction, everyMs });
          console.log(`routine ${routine.id.slice(0, 8)} scheduled for @${name} every ${flags.every}`);
        } catch (error) {
          return fail(error.message);
        }
        return;
      }
      if (sub === "list" || !sub) {
        const routines = store.listRoutines();
        if (!routines.length) return console.log("no routines");
        for (const routine of routines) {
          const next = routine.lastRunAt
            ? new Date(Date.parse(routine.lastRunAt) + routine.everyMs).toISOString()
            : "due now";
          console.log(`${routine.id.slice(0, 8)} @${routine.teammate} every ${Math.round(routine.everyMs / 60000)}m [${routine.enabled ? "on" : "off"}] next: ${next} — ${routine.instruction.slice(0, 60)}`);
        }
        return;
      }
      if (sub === "remove") {
        try {
          const removed = store.removeRoutine(positional[1] ?? "");
          console.log(`removed routine ${removed.id.slice(0, 8)}`);
        } catch (error) {
          return fail(error.message);
        }
        return;
      }
      return fail("routine requires add | list | remove");
    }
    case "backends": {
      const entries = await listBackends();
      let chosen = null;
      try {
        chosen = await resolveBackend("auto", {
          ceiling: String(flags["sandbox-ceiling"] ?? "bwrap")
        });
      } catch {
        chosen = null;
      }
      for (const entry of entries) {
        const mark = entry.available ? "\u2713" : "\u2717";
        const current = chosen && chosen.backend.id === entry.id ? "  ← auto picks this" : "";
        console.log(`${mark} ${entry.id.padEnd(10)} ${entry.label.padEnd(22)} isolation: ${entry.isolation}`);
        console.log(`  ${entry.detail}${current}`);
      }
      return;
    }
    case "worker":
    case "serve":
      return await runWorkerOrServeCommand({ command, flags, projectRoot, runtimeRoot, store, fail });
    default:
      return fail(`unknown command "${command}" — try "companion help"`);
  }
}

main().catch((error) => {
  fail(error?.stack ?? String(error));
});
