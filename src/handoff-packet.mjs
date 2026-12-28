/**
 * Equaxis 结构化长程交接包（HandoffPacket）：
 * 供后台定时续跑（schedule-loop）与跨会话长任务恢复使用，零 LLM 成本确定性汇总当前进度、
 * 改动文件、未完成任务、近期结论与下一步行动，彻底告别“每次续跑失忆从零探索”。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { redactSecretText } from "#protocol/secrets";
import { redactWorkspaceText } from "#protocol/workspace-events";
import { goalStatePath, loadGoalState, openGates } from "./goal-state.mjs";

export const HANDOFF_PACKET_SCHEMA_VERSION = 1;

function loadTaskGraphSummaryReadOnly(projectRoot, sessionId) {
  const safeSession = String(sessionId ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!safeSession) return null;
  const tasksDir = resolveProjectRuntimeDir(projectRoot, { defaultSubdir: "tasks" });
  const filePath = path.join(tasksDir, `${safeSession}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && Array.isArray(parsed.items) ? parsed : null;
  } catch {
    // catch-ok: 任务图文件缺失或损坏时只读交接包返回 null
    return null;
  }
}

function sanitizeKey(raw) {
  const clean = String(raw ?? "default").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return (clean || "default").slice(0, 96);
}

/** 解析交接包落盘路径（位于隔离项目 runtime/handoffs/ 目录）。 */
export function handoffPacketPath(projectRoot, key = "default") {
  const dir = resolveProjectRuntimeDir(path.resolve(projectRoot), { defaultSubdir: "handoffs" });
  return path.join(dir, `${sanitizeKey(key)}.json`);
}

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

/** 原子持久化交接包（自动脱敏密钥，带 Windows 文件锁短暂重试）。 */
export function saveHandoffPacket(filePath, packet) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const payload = JSON.stringify(packet, null, 2) + "\n";
  try {
    fs.writeFileSync(tmp, payload, "utf8");
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return filePath;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
        try {
          Atomics.wait(SYNC_WAIT_BUF, 0, 0, attempt * 8);
        } catch {
          // catch-ok: 环境不支持 Atomics.wait 时直接重试
        }
      }
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* catch-ok: 清理临时交接文件容错 */ }
    throw err;
  }
  return filePath;
}

/** 安全加载交接包；缺失或损坏返回 null。 */
export function loadHandoffPacket(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || parsed.schemaVersion !== HANDOFF_PACKET_SCHEMA_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 构建确定性结构化长程交接包。
 */
export function buildHandoffPacket({
  projectRoot,
  key = "default",
  sessionId = "",
  goalId = "",
  worktreeBranch = "",
  summary = "",
  nextAction = "",
  changedFiles = [],
  lastStatus = "ok",
  runCount = 0,
  now = () => new Date().toISOString()
} = {}) {
  const root = path.resolve(projectRoot ?? process.cwd());
  let goalSummary = null;
  try {
    const goalData = loadGoalState(goalStatePath(root));
    const resolvedId = goalId || goalData?.activeGoalId || "";
    const g = resolvedId ? goalData?.goals?.[resolvedId] : null;
    if (g) {
      goalSummary = {
        id: g.id,
        objective: redactWorkspaceText(g.objective ?? "", 300),
        nextAction: redactWorkspaceText(g.nextAction ?? "", 240),
        openGates: openGates(g).map((gt) => gt.name),
        completedAt: g.completedAt ?? null
      };
    }
  } catch {
    // catch-ok: Goal 读取失败不阻断交接包生成
  }

  let activeTasks = [];
  if (sessionId) {
    try {
      const graph = loadTaskGraphSummaryReadOnly(root, sessionId);
      if (graph?.items?.length) {
        activeTasks = graph.items
          .filter((it) => it.status !== "completed" && it.status !== "cancelled")
          .slice(0, 12)
          .map((it) => ({
            id: it.id,
            title: redactWorkspaceText(it.title ?? "", 160),
            status: it.status,
            ...(it.acceptance?.result?.status ? { verifyStatus: it.acceptance.result.status } : {}),
            ...(it.acceptance?.blocker ? { blocker: redactWorkspaceText(it.acceptance.blocker, 160) } : {})
          }));
      }
    } catch {
      // catch-ok: TaskGraph 读取失败不阻断交接包生成
    }
  }

  const cleanSummary = redactSecretText(String(summary ?? "").trim(), { mode: "full" }).slice(0, 2000);
  const cleanNext = redactSecretText(String(nextAction || goalSummary?.nextAction || "").trim(), { mode: "full" }).slice(0, 400);
  const cleanFiles = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map((f) => String(f).trim()).filter(Boolean))].slice(0, 30);

  return {
    schemaVersion: HANDOFF_PACKET_SCHEMA_VERSION,
    key: sanitizeKey(key),
    updatedAt: typeof now === "function" ? now() : String(now),
    runCount: Number(runCount) || 0,
    lastStatus: String(lastStatus || "ok"),
    ...(worktreeBranch ? { worktreeBranch: String(worktreeBranch) } : {}),
    ...(goalSummary ? { goal: goalSummary } : {}),
    ...(activeTasks.length > 0 ? { activeTasks } : {}),
    ...(cleanFiles.length > 0 ? { changedFiles: cleanFiles } : {}),
    ...(cleanSummary ? { lastSummary: cleanSummary } : {}),
    ...(cleanNext ? { nextAction: cleanNext } : {})
  };
}

/** 将交接包渲染为紧凑的上下文前置块（受 3KB 预算限制）。 */
export function formatHandoffContext(packet) {
  if (!packet || typeof packet !== "object") return "";
  const lines = [];
  lines.push(`Previous run #${packet.runCount ?? 0} (${packet.lastStatus ?? "ok"} @ ${packet.updatedAt ?? "unknown"})`);
  if (packet.worktreeBranch) lines.push(`Persistent branch: ${packet.worktreeBranch}`);
  if (packet.goal) {
    lines.push(`Goal [${packet.goal.id}]: ${packet.goal.objective}`);
    if (packet.goal.openGates?.length) lines.push(`Open gates: ${packet.goal.openGates.join(", ")}`);
  }
  if (packet.activeTasks?.length) {
    lines.push("Unfinished tasks:");
    for (const t of packet.activeTasks.slice(0, 8)) {
      const v = t.verifyStatus ? ` [verify=${t.verifyStatus}]` : "";
      const b = t.blocker ? ` (blocker: ${t.blocker})` : "";
      lines.push(`- [${t.status}] ${t.id}: ${t.title}${v}${b}`);
    }
  }
  if (packet.changedFiles?.length) {
    lines.push(`Previously touched files: ${packet.changedFiles.slice(0, 15).join(", ")}`);
  }
  if (packet.lastSummary) {
    lines.push(`Last run conclusion:\n${packet.lastSummary.slice(0, 1200)}`);
  }
  if (packet.nextAction) {
    lines.push(`Recommended next action: ${packet.nextAction}`);
  }
  lines.push("Continue from this state without repeating already completed work.");
  const openTag = "<equaxis_handoff_packet>\n";
  const closeTag = "\n</equaxis_handoff_packet>";
  const body = lines.join("\n").slice(0, 3200 - openTag.length - closeTag.length);
  return `${openTag}${body}${closeTag}`;
}
