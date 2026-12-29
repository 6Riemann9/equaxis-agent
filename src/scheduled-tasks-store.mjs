import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveEquaxisHomeDir, resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";
import {
  validateScheduleExpression,
  parseEveryIntervalMs,
  parseRelativeDelayMs,
  isOneShotSchedule,
  normalizeOneShotSchedule,
  computeNextRunAt
} from "#protocol/schedule-spec";
import { containsSecretInValue } from "#protocol/secrets";
import { withFileLease } from "#protocol/file-lease";
import { goalStatePath, loadGoalState, saveGoalState, shouldRunGoal, spendGoalTokens, openGates } from "./goal-state.mjs";
import { loadEquaxisConfig } from "./equaxis-config.mjs";
import { notifyUser } from "./user-notifier.mjs";

export const schedulesPath = (home = resolveEquaxisHomeDir()) => path.join(home,"desktop-schedules.json");
export function readSchedules(home) {
  const file=schedulesPath(home);
  if (!fs.existsSync(file)) return {version:1,tasks:[],overrides:{}};
  const data=JSON.parse(fs.readFileSync(file,"utf8"));
  if (Array.isArray(data)) return {version:1,tasks:data,overrides:{}};
  if (!Array.isArray(data?.tasks)) throw new Error("Invalid schedules file");
  return data;
}

export function editSchedules(home,fn) {
  const file=schedulesPath(home);
  return withFileLease(path.join(path.dirname(file),".desktop-schedules.lock"),()=>{
    const data=readSchedules(home);
    const result=fn(data.tasks);
    const tmp=file+"."+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify(data,null,2)+"\n",{mode:0o600,flag:"wx"});
    try {fs.renameSync(tmp,file);} finally {fs.rmSync(tmp,{force:true});}
    return result;
  });
}

export function validateAgentSchedule(input) {
  if (containsSecretInValue(input)) throw new Error("Credentials cannot be stored in a schedule");
  const {schedule,maxBudgetUsd:single,maxTotalBudgetUsd:total} = input;
  if (![input.name,input.prompt,schedule].every(v=>typeof v==="string" && v.trim())) throw new Error("Name, prompt and schedule required");
  if (!validateScheduleExpression(schedule, { allowOneShot: true }).ok) {
    throw new Error("Expected cron, interval of at least one minute, or one-shot schedule");
  }
  const everyMs = parseEveryIntervalMs(schedule);
  if (everyMs !== null && everyMs < 60000) {
    throw new Error("Expected cron or an interval of at least one minute");
  }
  const relMs = parseRelativeDelayMs(schedule);
  if (relMs !== null && relMs < 60000) {
    throw new Error("One-shot relative schedule must be at least one minute");
  }
  if (!Number.isFinite(single) || single<=0 || !Number.isFinite(total) || total<single) {
    throw new Error("Positive per-run and cumulative USD limits required");
  }
}

function canonicalPath(p, { lowercaseWin32 = false } = {}) {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目标路径不存在或无法解析真实路径时回退词法路径
  }
  return lowercaseWin32 && process.platform === "win32" ? real.toLowerCase() : real;
}

export async function manageSchedule({projectRoot,home=resolveEquaxisHomeDir(),approved=false},input) {
  const scope = input?.scope === "personal" ? "personal" : "project";
  const effectiveRoot = projectRoot || (scope === "personal" ? resolvePersonalWorkspaceDir(path.dirname(home)) : process.cwd());
  const cwd=canonicalPath(effectiveRoot);
  const cwdKey=canonicalPath(cwd,{lowercaseWin32:true});
  const owned=t=>typeof t.cwd==="string" && canonicalPath(t.cwd,{lowercaseWin32:true})===cwdKey;
  if (input.action==="list") return readSchedules(home).tasks.filter(owned).map(({prompt,...task})=>task);
  if (approved!==true) throw new Error("A fresh approval is required for every schedule mutation");
  return editSchedules(home,tasks=>{
    if (input.action==="create") {
      validateAgentSchedule(input);
      const {name,prompt,schedule:rawSchedule,maxBudgetUsd,maxTotalBudgetUsd,goalId}=input;
      const schedule = isOneShotSchedule(rawSchedule)
        ? (normalizeOneShotSchedule(rawSchedule) ?? rawSchedule)
        : rawSchedule;
      const enforceIsolated = scope === "personal" ? false : !!input.enforceIsolatedWorktree;
      const isolated = scope === "personal" ? false : !!(enforceIsolated || input.isolatedWorktree);
      const task={id:"sched-"+randomUUID(),cwd,scope,source:"desktop",createdBy:"agent",enabled:true,
        name,prompt,schedule,oneShot:isOneShotSchedule(schedule),maxBudgetUsd,maxTotalBudgetUsd,goalId,
        totalCostUsd:0,runCount:0,enforceIsolatedWorktree:enforceIsolated,isolatedWorktree:isolated,
        nextRunAt:computeNextRunAt(schedule)};
      tasks.push(task);
      return task;
    }
    const index=tasks.findIndex(t=>t.id===input.id && owned(t));
    if(index<0)throw new Error("No such schedule in this project");
    const task=tasks[index];
    if (input.action==="delete") {tasks.splice(index,1);return {id:task.id,deleted:true};}
    if (input.action==="pause") {task.enabled=false;task.pauseReason="manual";}
    else if (input.action==="resume") {
      if (task.createdBy==="agent") validateAgentSchedule(task);
      if (task.totalCostUsd>=task.maxTotalBudgetUsd) throw new Error("Cumulative budget exhausted");
      task.enabled=true;delete task.pauseReason;
    } else throw new Error("Unknown action");
    return task;
  });
}

// Used before and after both runners. A gate suspends one run and is checked again next tick.
export async function scheduleGuard(task,{costUsd=0,tokens=0,now=new Date(),home,localOnly,dispatch}={}) {
  let reason, detail="";
  const remaining=task.maxTotalBudgetUsd==null?Infinity:task.maxTotalBudgetUsd-(task.totalCostUsd??0)-costUsd;
  if (task.goalId) {
    const cfg = loadEquaxisConfig(task.cwd);
    const file = goalStatePath(task.cwd, cfg.goalState?.rootDir);
    const leaseFile = `${file}.lock`;
    const checkGoal = () => {
      const state = loadGoalState(file);
      const goal = state?.goals?.[task.goalId];
      if (!goal?.quota) {
        reason = "gate_open";
        detail = "Goal unavailable";
        return;
      }
      const at = { now: () => now.toISOString() };
      if (tokens > 0) {
        spendGoalTokens(goal, tokens, at);
        saveGoalState(file, state);
      }
      const check = shouldRunGoal(goal, at);
      if (goal.completedAt) reason = "goal_completed";
      else if (!check.eligible) {
        reason = check.reason;
        detail = [check.gate, openGates(goal)[0]?.question].filter(Boolean).join(" ");
      }
    };
    if (fs.existsSync(file) || fs.existsSync(leaseFile) || fs.existsSync(path.dirname(file))) {
      await withFileLease(leaseFile, checkGoal, 3000, { staleTtlMs: 30_000 });
    } else {
      reason = "gate_open";
      detail = "Goal unavailable";
    }
  }
  if (remaining<=0 && reason!=="goal_completed") reason="budget_exhausted";
  if (!reason) return {limit:Math.min(task.maxBudgetUsd??Infinity,remaining)};
  await notifyUser({projectRoot:task.cwd,home,localOnly,dispatch},{
    title:task.name,body:[reason,detail].filter(Boolean).join(" "),dedupKey:task.id+"-"+reason
  }).catch(()=>undefined);
  return {pauseReason:reason, ...(reason!=="gate_open"?{enabled:false}:{}),detail};
}
