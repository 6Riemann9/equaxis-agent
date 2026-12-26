import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function writeAtomicJsonWithRetry(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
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
    try { fs.rmSync(tmp, { force: true }); } catch { /* catch-ok: 尽力清理临时快照文件 */ }
    throw err;
  }
}

function safeTaskFile(id) {
  return `${String(id).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`;
}

function ensureWorkspacePath(projectRoot, relativePath) {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return target;
  throw new Error(`subagent state path must stay inside the workspace: ${relativePath}`);
}

function publicStatus(task) {
  return {
    id: task.id,
    label: task.label,
    status: task.status,
    dependencies: [...(task.dependencies ?? [])],
    traceId: task.traceId,
    timeoutMs: task.timeoutMs,
    maxRetries: task.maxRetries,
    attempts: task.attempts,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    result: task.result,
    error: task.error,
    errorCode: task.errorCode ?? null,
    failurePhase: task.failurePhase ?? null,
    failureKind: task.failureKind ?? null,
    evidence: task.evidence ?? null
  };
}

export class SubagentStateStore {
  constructor(options = {}) {
    this.projectRoot = path.resolve(options.projectRoot ?? process.cwd());
    this.requestedRootDir = options.rootDir ?? ".equaxis/runtime/subagents";
    const resolved = resolveProjectRuntimeDir(this.projectRoot, {
      rawDir: this.requestedRootDir,
      defaultSubdir: "subagents"
    });
    const normRel = String(this.requestedRootDir).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const isDefault =
      !normRel ||
      normRel === ".equaxis/runtime" ||
      normRel === ".pi/runtime" ||
      normRel === ".equaxis/runtime/subagents" ||
      normRel === ".pi/runtime/subagents" ||
      normRel === "subagents";
    if (!isDefault && !path.isAbsolute(String(this.requestedRootDir))) {
      ensureWorkspacePath(this.projectRoot, this.requestedRootDir);
    }
    this.rootDir = assertPathInsideProjectOrRuntime(resolved, this.projectRoot).absPath;
    this.snapshotDir = path.join(this.rootDir, "snapshots");
    this.eventFile = path.join(this.rootDir, "events.jsonl");
  }

  ensure() {
    fs.mkdirSync(this.snapshotDir, { recursive: true });
  }

  record(event, task) {
    this.ensure();
    const status = publicStatus(task);
    const entry = JSON.stringify({ ts: new Date().toISOString(), event, task: status });
    fs.appendFileSync(this.eventFile, `${entry}\n`, "utf8");
    writeAtomicJsonWithRetry(path.join(this.snapshotDir, safeTaskFile(task.id)), JSON.stringify(status, null, 2));
  }

  loadSnapshots() {
    const snapshots = [];
    const seenIds = new Set();
    const candidateDirs = listProjectRuntimeCandidateDirs(this.projectRoot, {
      rawDir: this.requestedRootDir,
      defaultSubdir: "subagents"
    });
    for (const rootDir of candidateDirs) {
      const snapDir = path.join(rootDir, "snapshots");
      if (!fs.existsSync(snapDir)) continue;
      for (const name of fs.readdirSync(snapDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const value = JSON.parse(fs.readFileSync(path.join(snapDir, name), "utf8"));
          if (value?.id && typeof value.id === "string" && !seenIds.has(value.id)) {
            seenIds.add(value.id);
            snapshots.push(value);
          }
        } catch {
          // catch-ok: Ignore corrupt historical snapshots; runtime execution should not fail because recovery data is stale.
        }
      }
    }
    return snapshots;
  }
}

/**
 * MARC v1 (arXiv 2608.13476) stage-level failure attribution over persisted
 * subagent events. Input rows are state-store entries ({ event, task });
 * failed/cancelled tasks are aggregated by (failurePhase, failureKind) and
 * by errorCode, returning the dominant failure stage/kind for triage.
 */
export function attributeFailures(rows) {
  const failed = rows.filter((row) => {
    const task = row?.task ?? row;
    return task && ["failed", "cancelled"].includes(task.status);
  });
  const byPhase = {};
  const byKind = {};
  const byCode = {};
  for (const row of failed) {
    const task = row?.task ?? row;
    const phase = task.failurePhase ?? "unknown";
    const kind = task.failureKind ?? "unknown";
    const code = task.errorCode ?? null;
    byPhase[phase] = (byPhase[phase] ?? 0) + 1;
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    if (code) byCode[code] = (byCode[code] ?? 0) + 1;
  }
  const topPhase = Object.entries(byPhase).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const topKind = Object.entries(byKind).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    total: failed.length,
    byPhase,
    byKind,
    byCode,
    topPhase,
    topKind,
    triage: topPhase && topKind ? `dominant failure: ${topPhase}/${topKind}` : "no failures"
  };
}
