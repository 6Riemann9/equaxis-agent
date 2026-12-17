/**
 * Headless approval bridge for the reliability harness.
 *
 * High-risk tool calls in headless sessions (Equaxis Desktop, headless
 * --mode json, subagents) currently get blocked because there is no TUI to
 * confirm them. This module persists approval requests as files and lets a
 * controller panel (such as Equaxis Desktop) write decisions back; the harness
 * polls for the decision while the request is pending.
 *
 * Layout (under the reliability trace dir):
 *   approvals/requests/<requestId>.json   { requestId, toolName, summary, reason, requestedAt }
 *   approvals/decisions/<requestId>.json  { requestId, decision: "approve" | "deny", decidedAt }
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRotatingJsonlStore } from "#observability";
import {
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { renameSyncWithRetry } from "#sandbox/workspace-guard";

const DEFAULT_L1_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_L1_MAX_FILES = 3;

function safeId(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "_");
}

export function approvalRoot(projectRoot, traceDir = ".equaxis/runtime") {
  return resolveProjectRuntimeDir(projectRoot, {
    rawDir: traceDir,
    defaultSubdir: "approvals"
  });
}

export function approvalCandidateRoots(projectRoot, traceDir = ".equaxis/runtime") {
  return listProjectRuntimeCandidateDirs(projectRoot, {
    rawDir: traceDir,
    defaultSubdir: "approvals"
  });
}

export function approvalRequestPath(root, requestId) {
  return path.join(root, "requests", `${safeId(requestId)}.json`);
}

export function approvalDecisionPath(root, requestId) {
  return path.join(root, "decisions", `${safeId(requestId)}.json`);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson(path.join(dir, name)))
    .filter(Boolean);
}

function writeJsonAtomic(dirPath, filePath, payload, { exclusive = false, renameSyncImpl = null } = {}) {
  fs.mkdirSync(dirPath, { recursive: true });
  const tmpPath = path.join(dirPath, `.approval-${process.pid}-${crypto.randomUUID()}.tmp`);
  const renameOpts = renameSyncImpl ? { renameSyncImpl, baseDelayMs: 1 } : undefined;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", flag: "wx" });
    if (exclusive) {
      // 独占发布：linkSync 在目标已存在时原子抛 EEXIST，且避免 fs.watch 读到半截 JSON
      try {
        fs.linkSync(tmpPath, filePath);
        return filePath;
      } catch (err) {
        if (err?.code === "EEXIST") throw err;
        if (fs.existsSync(filePath)) {
          const existsErr = new Error(`EEXIST: file already exists, open '${filePath}'`);
          existsErr.code = "EEXIST";
          throw existsErr;
        }
        renameSyncWithRetry(tmpPath, filePath, renameOpts);
        return filePath;
      }
    }
    renameSyncWithRetry(tmpPath, filePath, renameOpts);
    return filePath;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // catch-ok: best-effort cleanup of temp approval file
    }
  }
}

export function writeApprovalRequest(projectRoot, traceDir, request) {
  const root = approvalRoot(projectRoot, traceDir);
  const requestsDir = path.join(root, "requests");
  const filePath = approvalRequestPath(root, request.requestId);
  const risk = typeof request.risk === "string" && request.risk.trim() ? request.risk.trim() : undefined;
  const sessionId =
    typeof request.sessionId === "string" && request.sessionId.trim()
      ? request.sessionId.trim()
      : undefined;
  const payload = JSON.stringify({
    requestId: request.requestId,
    ...(sessionId ? { sessionId } : {}),
    ...(typeof request.toolCallId === "string" && request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    toolName: request.toolName,
    summary: request.summary ?? "",
    reason: request.reason ?? "",
    ...(risk ? { risk } : {}),
    requestedAt: new Date().toISOString()
  }, null, 2);
  return writeJsonAtomic(requestsDir, filePath, payload);
}

export function writeApprovalDecision(projectRoot, traceDir, requestId, decision, meta = null) {
  if (decision !== "approve" && decision !== "deny") throw new Error("decision must be approve or deny");
  const root = approvalRoot(projectRoot, traceDir);
  const decisionsDir = path.join(root, "decisions");
  const filePath = approvalDecisionPath(root, requestId);
  const record = {
    requestId,
    decision,
    decidedAt: new Date().toISOString(),
    ...(meta && typeof meta.clientDecisionId === "string" && meta.clientDecisionId
      ? { clientDecisionId: meta.clientDecisionId }
      : {}),
    ...(meta && typeof meta.note === "string" && meta.note.trim()
      ? { note: meta.note.trim().slice(0, 500) }
      : {})
  };
  return writeJsonAtomic(decisionsDir, filePath, JSON.stringify(record, null, 2), {
    exclusive: Boolean(meta?.exclusive),
    renameSyncImpl: meta?.renameSyncImpl ?? null
  });
}

/** Pending requests = requests without a decision file. */
export function listPendingApprovals(projectRoot, traceDir = ".equaxis/runtime", maxAgeMs = 10 * 60 * 1000) {
  const pending = [];
  const seen = new Set();
  const roots = approvalCandidateRoots(projectRoot, traceDir);
  for (const root of roots) {
    for (const request of listJson(path.join(root, "requests"))) {
      if (!request?.requestId || seen.has(request.requestId)) continue;
      if (roots.some((cand) => fs.existsSync(approvalDecisionPath(cand, request.requestId)))) {
        seen.add(request.requestId);
        continue;
      }
      const ageMs = Date.now() - new Date(request.requestedAt ?? 0).getTime();
      if (!Number.isFinite(ageMs) || ageMs > maxAgeMs) continue;
      seen.add(request.requestId);
      pending.push({ ...request, ageMs });
    }
  }
  return pending.sort((left, right) => left.requestedAt.localeCompare(right.requestedAt));
}

/** All decisions, newest first (history for the web panel). */
export function listApprovalHistory(projectRoot, traceDir = ".equaxis/runtime", limit = 50) {
  const merged = [];
  const seen = new Set();
  for (const root of approvalCandidateRoots(projectRoot, traceDir)) {
    for (const entry of listJson(path.join(root, "decisions"))) {
      if (!entry?.requestId || (entry.decision !== "approve" && entry.decision !== "deny")) continue;
      if (seen.has(entry.requestId)) continue;
      seen.add(entry.requestId);
      merged.push(entry);
    }
  }
  return merged
    .sort((left, right) => String(right.decidedAt ?? "").localeCompare(String(left.decidedAt ?? "")))
    .slice(0, limit);
}

export function readApprovalDecision(projectRoot, traceDir, requestId) {
  for (const root of approvalCandidateRoots(projectRoot, traceDir)) {
    const decision = readJson(approvalDecisionPath(root, requestId));
    if (decision && decision.requestId === requestId) return decision;
  }
  return null;
}

/** Remove stale request files (decided or expired). Call at session start. */
export function cleanupApprovals(projectRoot, traceDir = ".equaxis/runtime", maxAgeMs = 10 * 60 * 1000) {
  let removed = 0;
  const roots = approvalCandidateRoots(projectRoot, traceDir);
  for (const root of roots) {
    const requestsDir = path.join(root, "requests");
    if (!fs.existsSync(requestsDir)) continue;
    for (const name of fs.readdirSync(requestsDir)) {
      if (!name.endsWith(".json")) continue;
      const requestId = name.slice(0, -5);
      const filePath = path.join(requestsDir, name);
      const decided = roots.some((cand) => fs.existsSync(approvalDecisionPath(cand, requestId)));
      const request = readJson(filePath);
      const ageMs = request?.requestedAt ? Date.now() - new Date(request.requestedAt).getTime() : Infinity;
      if (decided || !Number.isFinite(ageMs) || ageMs > maxAgeMs) {
        try {
          fs.unlinkSync(filePath);
          removed += 1;
        } catch (err) {
          if (err?.code !== "ENOENT") {
            console.warn(
              `[approval-queue] failed to remove stale approval file ${name}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }
    }
  }
  return removed;
}

/**
 * L1 gate audit — automatic (approval-free) policy decisions, recorded with
 * the rule version that produced them.
 *
 * GUIDE (arXiv 2608.12133) separates L1 (automatic rule validation) from L2
 * (human escalation) and keeps provenance for both. The harness records every
 * automatic pass-through here so the full decision chain — including the rule
 * fingerprint (policyRuleVersion) — is auditable after rule changes.
 * Append-only JSONL under approvals/l1-decisions.jsonl.
 */
export function recordL1Decision(projectRoot, traceDir, entry, options = {}) {
  const root = approvalRoot(projectRoot, traceDir);
  const maxFileBytes =
    Number.isInteger(options?.maxFileBytes) && options.maxFileBytes >= 4096
      ? options.maxFileBytes
      : DEFAULT_L1_MAX_FILE_BYTES;
  const maxFiles =
    Number.isInteger(options?.maxFiles) && options.maxFiles >= 1
      ? options.maxFiles
      : DEFAULT_L1_MAX_FILES;
  const store = createRotatingJsonlStore({
    dir: root,
    fileName: "l1-decisions.jsonl",
    maxFileBytes,
    maxFiles
  });
  const record = {
    toolCallId: entry.toolCallId ?? "",
    toolName: entry.toolName ?? "",
    risk: entry.risk ?? "unknown",
    reason: entry.reason ?? "",
    ruleVersion: entry.ruleVersion ?? "unversioned",
    ...(entry.sessionId ? { sessionId: String(entry.sessionId) } : {}),
    ...(entry.decision ? { decision: String(entry.decision) } : {}),
    ...(entry.traceId ? { traceId: String(entry.traceId) } : {}),
    ...(entry.spanId ? { spanId: String(entry.spanId) } : {}),
    decidedAt: new Date().toISOString()
  };
  const res = store.append(record);
  if (!res.ok) {
    throw new Error(res.error || "Failed to append L1 decision");
  }
  return store.filePath;
}

/** Read L1 audit trail, newest first. */
export function listL1Decisions(projectRoot, traceDir = ".equaxis/runtime", limit = 50) {
  const entries = [];
  for (const root of approvalCandidateRoots(projectRoot, traceDir)) {
    const store = createRotatingJsonlStore({
      dir: root,
      fileName: "l1-decisions.jsonl",
      maxFileBytes: DEFAULT_L1_MAX_FILE_BYTES,
      maxFiles: DEFAULT_L1_MAX_FILES
    });
    const parsed = store.readEvents({ includeArchives: true });
    if (parsed.length > 0) entries.push(...parsed);
  }
  // 先按追加顺序反转再按时间戳降序，确保同一毫秒内的两条记录依然严格“最新在前”
  return entries
    .reverse()
    .sort((a, b) => String(b?.decidedAt ?? "").localeCompare(String(a?.decidedAt ?? "")))
    .slice(0, limit);
}
