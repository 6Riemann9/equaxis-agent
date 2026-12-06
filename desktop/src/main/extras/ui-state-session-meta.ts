import os from "node:os";
import path from "node:path";
import type { ExecutionEnv, SessionMetaOverride } from "../../shared/protocol.js";
import { atomicWriteJsonFile, readJsonObjectSafe } from "./shared.js";

const VALID_EXECUTION_ENVS = new Set<ExecutionEnv>(["local", "cloud", "ssh"]);

export interface PersistedUiStateDoc {
  version: number;
  sessionMeta: Record<string, SessionMetaOverride>;
  [extraKey: string]: unknown;
}

export function defaultUiStatePath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-ui-state.json");
}

function sanitizeSessionMetaEntry(raw: unknown): SessionMetaOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: SessionMetaOverride = {};

  if (typeof rec.pinned === "boolean") {
    out.pinned = rec.pinned;
  }
  if (typeof rec.archived === "boolean") {
    out.archived = rec.archived;
  }
  if (typeof rec.customName === "string" && rec.customName.trim().length > 0) {
    out.customName = rec.customName.trim();
  }
  if (typeof rec.env === "string" && VALID_EXECUTION_ENVS.has(rec.env as ExecutionEnv)) {
    out.env = rec.env as ExecutionEnv;
  }
  if (typeof rec.sshHost === "string" && rec.sshHost.trim().length > 0) {
    out.sshHost = rec.sshHost.trim();
  }

  return Object.keys(out).length > 0 ? out : null;
}

function readUiStateDoc(filePath: string): PersistedUiStateDoc {
  const rawDoc = readJsonObjectSafe(filePath);
  if (!rawDoc) {
    return { version: 1, sessionMeta: {} };
  }

  let candidateMap: Record<string, unknown> = {};
  if (rawDoc.sessionMeta && typeof rawDoc.sessionMeta === "object" && !Array.isArray(rawDoc.sessionMeta)) {
    candidateMap = rawDoc.sessionMeta as Record<string, unknown>;
  } else if (rawDoc.sessions && typeof rawDoc.sessions === "object" && !Array.isArray(rawDoc.sessions)) {
    candidateMap = rawDoc.sessions as Record<string, unknown>;
  } else if (!("version" in rawDoc)) {
    candidateMap = rawDoc;
  }

  const sessionMeta: Record<string, SessionMetaOverride> = {};
  for (const [id, entry] of Object.entries(candidateMap)) {
    const cleanId = id.trim();
    if (!cleanId) continue;
    const sanitized = sanitizeSessionMetaEntry(entry);
    if (sanitized) {
      sessionMeta[cleanId] = sanitized;
    }
  }

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawDoc)) {
    if (k === "version" || k === "sessionMeta" || k === "sessions") continue;
    if ("version" in rawDoc || "sessionMeta" in rawDoc || "sessions" in rawDoc) {
      extra[k] = v;
    }
  }

  return {
    ...extra,
    version: 1,
    sessionMeta
  };
}

export function listSessionMeta(filePath: string = defaultUiStatePath()): Record<string, SessionMetaOverride> {
  const doc = readUiStateDoc(filePath);
  const clone: Record<string, SessionMetaOverride> = {};
  for (const [k, v] of Object.entries(doc.sessionMeta)) {
    clone[k] = { ...v };
  }
  return clone;
}

export function updateSessionMeta(
  params: { sessionId: string; patch: SessionMetaOverride },
  filePath: string = defaultUiStatePath()
): Record<string, SessionMetaOverride> {
  const sessionId = String(params?.sessionId ?? "").trim();
  if (!sessionId) {
    throw new Error("sessionId is required");
  }

  const patch = (params?.patch && typeof params.patch === "object" ? params.patch : {}) as Record<
    string,
    unknown
  >;
  const doc = readUiStateDoc(filePath);
  const current: SessionMetaOverride = { ...(doc.sessionMeta[sessionId] ?? {}) };

  if ("pinned" in patch) {
    if (typeof patch.pinned === "boolean") {
      current.pinned = patch.pinned;
    } else if (patch.pinned === null) {
      delete current.pinned;
    }
  }

  if ("archived" in patch) {
    if (typeof patch.archived === "boolean") {
      current.archived = patch.archived;
    } else if (patch.archived === null) {
      delete current.archived;
    }
  }

  if ("customName" in patch) {
    if (patch.customName === null) {
      delete current.customName;
    } else if (typeof patch.customName === "string") {
      const trimmed = patch.customName.trim();
      if (trimmed) {
        current.customName = trimmed;
      } else {
        delete current.customName;
      }
    }
  }

  if ("env" in patch) {
    if (patch.env === null || patch.env === "") {
      delete current.env;
    } else if (typeof patch.env === "string") {
      if (!VALID_EXECUTION_ENVS.has(patch.env as ExecutionEnv)) {
        throw new Error(`Invalid execution environment: "${patch.env}"`);
      }
      current.env = patch.env as ExecutionEnv;
    }
  }

  if ("sshHost" in patch) {
    if (patch.sshHost === null) {
      delete current.sshHost;
    } else if (typeof patch.sshHost === "string") {
      const trimmed = patch.sshHost.trim();
      if (trimmed) {
        current.sshHost = trimmed;
      } else {
        delete current.sshHost;
      }
    }
  }

  if (Object.keys(current).length === 0) {
    delete doc.sessionMeta[sessionId];
  } else {
    doc.sessionMeta[sessionId] = current;
  }

  atomicWriteJsonFile(filePath, doc);
  return listSessionMeta(filePath);
}

/**
 * 在永久删除会话后清理 ui-state 中的关联元数据条目。
 */
export function removeSessionMetaEntries(
  sessionIds: string[],
  filePath: string = defaultUiStatePath()
): Record<string, SessionMetaOverride> {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    return listSessionMeta(filePath);
  }
  const doc = readUiStateDoc(filePath);
  let changed = false;
  for (const rawId of sessionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (id && id in doc.sessionMeta) {
      delete doc.sessionMeta[id];
      changed = true;
    }
  }
  if (changed) {
    atomicWriteJsonFile(filePath, doc);
  }
  return listSessionMeta(filePath);
}
