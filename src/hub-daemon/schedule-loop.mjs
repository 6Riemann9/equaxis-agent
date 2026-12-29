import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { acquireFileLease } from "#protocol/file-lease";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import { computeNextRunAt, isOneShotSchedule, isScheduleDue } from "#protocol/schedule-spec";
import { redactSecretText } from "#protocol/secrets";
import { killProcessTree } from "#sandbox/process-tree";
import { spawnManaged } from "#sandbox/spawn-managed";
import { createWorktree, removeWorktree } from "#sandbox/worktree";
import {
  buildHandoffPacket,
  formatHandoffContext,
  handoffPacketPath,
  loadHandoffPacket,
  saveHandoffPacket
} from "../handoff-packet.mjs";
import { editSchedules, readSchedules, scheduleGuard, validateAgentSchedule } from "../scheduled-tasks-store.mjs";

const MAX_SCHEDULE_STDOUT_BYTES = 16 * 1024 * 1024;

function isPersistentWorktreeTask(task) {
  return Boolean(
    (task.isolatedWorktree || task.enforceIsolatedWorktree) &&
      (task.worktreeBranchStrategy === "persistent" || task.persistentWorktree === true)
  );
}

function resolveWorktreeBranchName(task) {
  if (!(task.isolatedWorktree || task.enforceIsolatedWorktree)) return null;
  if (isPersistentWorktreeTask(task)) {
    const safeId = String(task.id ?? "task").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48);
    return `schedule-persistent-${safeId}`;
  }
  return "schedule-" + randomUUID();
}

export async function prepareScheduleWorktree(task, options = {}) {
  if (task?.scope === "personal" && !task?.enforceIsolatedWorktree) {
    fs.mkdirSync(task.cwd, { recursive: true });
    return { cwd: task.cwd, branch: null };
  }
  const branch = resolveWorktreeBranchName(task);
  if (!branch) {
    if (task?.cwd) fs.mkdirSync(task.cwd, { recursive: true });
    return { cwd: task.cwd, branch: null };
  }
  const persistent = isPersistentWorktreeTask(task);
  const cwd = await createWorktree(task.cwd, branch, {
    ...options,
    branch,
    reuseExisting: persistent
  });
  return { cwd, branch };
}

export async function runScheduledCliProcess({ cli, cwd, prompt, signal, timeoutMs, maxBudgetUsd }) {
  if (signal?.aborted) {
    throw new Error("Scheduled task aborted");
  }
  const effectiveLimit = Number(maxBudgetUsd);
  const hasHardBudget = Number.isFinite(effectiveLimit) && effectiveLimit > 0;
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    EQUAXIS_DESKTOP_PERMISSION_MODE: "dontAsk",
    ...(hasHardBudget
      ? {
          EQUAXIS_MAX_SESSION_COST_USD: String(effectiveLimit),
          EQUAXIS_HARD_ABORT_ON_BUDGET: "1"
        }
      : {})
  };
  const child = spawnManaged(
    process.execPath,
    [cli, "--no-banner", "--no-session", "--mode", "json", "--print"],
    {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      trackProcessTree: true,
      processLabel: "schedule-task"
    }
  );
  let killPromise = null;
  const triggerKill = () => {
    if (!killPromise && child?.pid) {
      killPromise = killProcessTree(child.pid, { signal: "SIGKILL" }).catch(() => false);
    }
    return killPromise;
  };
  try {
    const outcome = await new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      let lineCarry = "";
      let observedCostUsd = 0;
      let budgetAborted = false;
      let settled = false;
      const done = (err, output) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(output);
      };
      const inspectStreamLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let parsed = null;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // catch-ok: 忽略非 JSON 日志行
          return;
        }
        if (parsed?.type === "message_end" && parsed.message?.role === "assistant") {
          const deltaCost = Number(parsed.message?.usage?.cost?.total ?? 0);
          if (Number.isFinite(deltaCost) && deltaCost > 0) {
            observedCostUsd += deltaCost;
            if (hasHardBudget && observedCostUsd > effectiveLimit + 1e-9 && !budgetAborted) {
              budgetAborted = true;
              void triggerKill();
            }
          }
        }
      };
      const onAbort = () => {
        void triggerKill();
        done(new Error("Scheduled task aborted"));
      };
      const timer = setTimeout(() => {
        void triggerKill();
        done(new Error(`Scheduled task timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      child.stdout?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_SCHEDULE_STDOUT_BYTES) {
          void triggerKill();
          done(new Error("Scheduled task output exceeded buffer limit"));
          return;
        }
        chunks.push(buf);
        if (hasHardBudget) {
          lineCarry += buf.toString("utf8");
          const lines = lineCarry.split(/\r?\n/);
          lineCarry = lines.pop() ?? "";
          for (const line of lines) inspectStreamLine(line);
        }
      });
      child.stderr?.on("data", () => {
        // Drain stderr so the child cannot deadlock on a full pipe.
      });
      child.once("error", (err) => done(err));
      child.once("close", (code, exitSignal) => {
        if (hasHardBudget && lineCarry.trim()) inspectStreamLine(lineCarry);
        const rawStdout = Buffer.concat(chunks).toString("utf8");
        if (budgetAborted) {
          done(null, { stdout: rawStdout, budgetAborted: true, observedCostUsd });
          return;
        }
        if (code !== 0) {
          done(new Error(`Scheduled CLI exited with code ${code ?? "null"}${exitSignal ? ` (${exitSignal})` : ""}`));
          return;
        }
        done(null, { stdout: rawStdout, budgetAborted: false, observedCostUsd });
      });
      // Pi waits for EOF in non-interactive mode. Stdin also keeps task text out of process listings.
      child.stdin?.on("error", () => {
        // catch-ok: child exit or spawn failure is reported via close/error handlers
      });
      child.stdin?.end(prompt);
    });
    return outcome;
  } finally {
    if (killPromise) {
      await killPromise;
    } else if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await triggerKill();
    }
  }
}

async function runTask(task, { signal, cliOverride } = {}) {
  const persistent = isPersistentWorktreeTask(task);
  let cwd = task.cwd;
  let branch = null;
  try {
    ({ cwd, branch } = await prepareScheduleWorktree(task));
    const cli = cliOverride ?? fileURLToPath(new URL("../../scripts/equaxis.mjs", import.meta.url));
    const timeoutMs = Number(task.timeoutMs) > 0 ? Math.min(Number(task.timeoutMs), 900_000) : 300_000;
    const { stdout, budgetAborted, observedCostUsd } = await runScheduledCliProcess({
      cli,
      cwd,
      prompt: task.effectivePrompt ?? task.prompt,
      signal,
      timeoutMs,
      maxBudgetUsd: task.maxBudgetUsd
    });
    const messages = stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => {
        try { return JSON.parse(line); } catch {
          // catch-ok: 忽略非 JSON 输出行
          return null;
        }
      })
      .filter((e) => e && e.type === "message_end" && e.message?.role === "assistant")
      .map((e) => e.message);
    if (!budgetAborted && (!messages.length || ["error", "aborted"].includes(messages.at(-1).stopReason))) {
      throw new Error("Scheduled model turn failed");
    }
    const sum = (pick) => messages.reduce((total, m) => total + Number(pick(m.usage ?? {}) ?? 0), 0);
    const parsedCostUsd = sum((u) => u.cost?.total);
    const costUsd = Math.max(parsedCostUsd, Number(observedCostUsd ?? 0));
    const lastMsg = messages.at(-1) ?? {};
    const lastReply = (lastMsg.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim();
    return {
      costUsd,
      budgetAborted,
      inputTokens: sum((u) => u.input),
      outputTokens: sum((u) => u.output),
      replyHash: createHash("sha256").update(lastReply).digest("hex"),
      summary: lastReply.slice(0, 1500),
      model: lastMsg.model,
      provider: lastMsg.provider,
      lastWorktreeBranch: branch
    };
  } finally {
    if (branch && !persistent) {
      await removeWorktree(task.cwd, branch, { force: true }).catch(() => null);
    }
  }
}

export async function runScheduleTick({
  home = resolveEquaxisHomeDir(),
  now = new Date(),
  executor = runTask,
  signal,
  localOnly
} = {}) {
  const release = acquireFileLease(path.join(home, "schedule-runner.lock"), { staleTtlMs: 30 * 60_000 });
  if (!release) return [];
  try {
    const results = [];
    const update = (id, patch) =>
      editSchedules(home, (tasks) => {
        const row = tasks.find((t) => t.id === id);
        if (row) Object.assign(row, patch);
        return row;
      });
    for (const task of readSchedules(home).tasks) {
      // Legacy desktop routines have no explicit consent to run without the desktop.
      if (signal?.aborted || task.createdBy !== "agent" || !task.enabled || !isScheduleDue(task.schedule, now, task.lastRunAt)) {
        continue;
      }
      const taskLease = acquireFileLease(
        path.join(home, `schedule-task-${String(task.id).replace(/[^A-Za-z0-9._-]+/g, "_")}.lock`),
        { staleTtlMs: 30 * 60_000 }
      );
      if (!taskLease) continue;
      const opts = { home, now, localOnly };
      try {
        validateAgentSchedule(task);
        const before = await scheduleGuard(task, opts);
        if (before.pauseReason) {
          await update(task.id, { pauseReason: before.pauseReason, ...(before.enabled === false ? { enabled: false } : {}) });
          continue;
        }
        const started = now.toISOString();
        const claimed = await editSchedules(home, (tasks) => {
          const current = tasks.find((t) => t.id === task.id);
          if (!current?.enabled || JSON.stringify(current) !== JSON.stringify(task)) return false;
          Object.assign(current, { lastStatus: "running", lastRunAt: started, pauseReason: undefined });
          return true;
        });
        if (!claimed) continue;

        // 读取上一轮结构化交接包拼接到本轮 prompt 前置，支持长程任务多轮无失忆续跑
        const handoffFile = handoffPacketPath(task.cwd, `schedule-${task.id}`);
        const prevHandoff = loadHandoffPacket(handoffFile);
        const handoffBlock = prevHandoff ? formatHandoffContext(prevHandoff) : "";
        const effectivePrompt = handoffBlock ? `${handoffBlock}\n\n${task.prompt}` : task.prompt;

        const result = await executor(
          { ...task, maxBudgetUsd: before.limit, effectivePrompt, previousHandoff: prevHandoff },
          { signal }
        );
        const finishedAt = new Date();
        const costUsd = Number(result.costUsd ?? 0);
        if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error("Invalid usage");
        const tokens = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
        const after = await scheduleGuard(task, { ...opts, tokens, costUsd });
        const nextTotalCostUsd = (task.totalCostUsd ?? 0) + costUsd;
        const maxTotalBudgetUsd = Number(task.maxTotalBudgetUsd ?? 0);
        const totalBudgetExhausted =
          Number.isFinite(maxTotalBudgetUsd) && maxTotalBudgetUsd > 0 && nextTotalCostUsd >= maxTotalBudgetUsd;
        // 修复致命 Bug：仅当达到累计预算/配额/目标终结或一次性任务完成时才停用；单次触发 maxBudgetUsd 但仍有累计预算时不误永久停用多轮任务
        const singleRunOverLimit =
          Boolean(result.budgetAborted) ||
          (Number.isFinite(before.limit) && before.limit > 0 && costUsd > before.limit);
        const oneShotCompleted = isOneShotSchedule(task.schedule) || task.oneShot === true;
        const pauseReason =
          after.pauseReason ??
          (totalBudgetExhausted ? "budget_exhausted" : oneShotCompleted ? "completed_once" : undefined);
        const shouldDisable = Boolean(pauseReason && pauseReason !== "gate_open");

        const nextRunCount = (task.runCount ?? 0) + 1;
        const nextStatus = result.budgetAborted ? "budget_aborted" : singleRunOverLimit ? "error" : "ok";
        await update(task.id, {
          runCount: nextRunCount,
          lastCostUsd: costUsd,
          totalCostUsd: nextTotalCostUsd,
          nextRunAt: oneShotCompleted ? null : computeNextRunAt(task.schedule, finishedAt, finishedAt.toISOString()),
          lastStatus: nextStatus,
          lastWorktreeBranch: result.lastWorktreeBranch,
          ...(pauseReason ? { pauseReason, ...(shouldDisable ? { enabled: false } : {}) } : {})
        });

        // 落盘本轮结构化交接包供下次调度接力
        try {
          const nextPacket = buildHandoffPacket({
            projectRoot: task.cwd,
            key: `schedule-${task.id}`,
            goalId: task.goalId ?? "",
            worktreeBranch: result.lastWorktreeBranch ?? task.lastWorktreeBranch ?? "",
            summary: result.summary ?? "",
            changedFiles: result.changedFiles ?? [],
            lastStatus: nextStatus,
            runCount: nextRunCount,
            now: () => now.toISOString()
          });
          saveHandoffPacket(handoffFile, nextPacket);
        } catch (err) {
          // 交接包写入失败不影响已完成的调度记账，记录脱敏告警便于排查
          console.warn(
            "[Equaxis Hub] failed to save handoff packet",
            task.id,
            redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })
          );
        }

        results.push({ id: task.id, ...result });
      } catch {
        // Never persist prompt or process stderr in a shared task record.
        await update(task.id, { lastRunAt: now.toISOString(), lastStatus: "error", lastError: "Scheduled execution failed" });
      } finally {
        taskLease();
      }
    }
    return results;
  } finally {
    release();
  }
}

export function startScheduleLoop() {
  const abort = new AbortController();
  let running = null;
  const timer = setInterval(() => {
    if (!running) {
      running = runScheduleTick({ signal: abort.signal })
        .catch(() => console.warn("Schedule tick failed"))
        .finally(() => { running = null; });
    }
  }, 15000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    abort.abort();
    await running;
  };
}
