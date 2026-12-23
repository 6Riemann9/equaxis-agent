import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import { normalizeOwnedPath } from "./path-ownership.mjs";

const MAX_RESOLUTION_PROMPT_CHARS = 4000;
const MAX_REPORT_FILES = 10;

function matchesOwnedRule(rule, fileKey) {
  if (rule.kind === "dirPrefix") return fileKey.startsWith(rule.key);
  if (rule.kind === "exact") return rule.key === fileKey;
  return path.posix.matchesGlob(fileKey, rule.key);
}

function resolvePeerOwnersForFiles(conflictedFiles, peerWorkers, workerName) {
  const activePeers = (Array.isArray(peerWorkers) ? peerWorkers : []).filter(
    (peer) => peer && peer.name && peer.name !== workerName && peer.state !== "killed"
  );
  const compiledPeers = activePeers.map((peer) => {
    const rules = [];
    for (const rawPath of Array.isArray(peer.ownedPaths) ? peer.ownedPaths : []) {
      try {
        rules.push(normalizeOwnedPath(rawPath));
      } catch {
        // catch-ok: 忽略非法的历史 ownedPaths 条目，避免阻断冲突诊断报告生成
      }
    }
    return {
      name: String(peer.name),
      hasWorktree: peer.workspaceMode === "worktree" && Boolean(peer.worktreePath),
      rules
    };
  });

  const peerOwnershipConflicts = [];
  for (const rawFile of conflictedFiles) {
    const owners = [];
    let fileKey = null;
    try {
      fileKey = normalizeOwnedPath(rawFile).key;
    } catch {
      // catch-ok: 特殊或非法 Git 路径跳过归属规则匹配，仍保留在 conflictedFiles 列表中
      continue;
    }
    for (const peer of compiledPeers) {
      if (peer.rules.some((rule) => matchesOwnedRule(rule, fileKey))) {
        owners.push(peer.name);
      }
    }
    if (owners.length > 0) {
      peerOwnershipConflicts.push({ path: rawFile, owners });
    }
  }

  const activeWorktreePeers = compiledPeers.filter((peer) => peer.hasWorktree).map((peer) => peer.name);
  return { peerOwnershipConflicts, activeWorktreePeers };
}

function sanitizeFileDetails(rawDetails) {
  if (!Array.isArray(rawDetails)) return [];
  return rawDetails.slice(0, MAX_REPORT_FILES).map((detail) => {
    const hunks = Array.isArray(detail?.hunks)
      ? detail.hunks.map((hunk) => ({
          startLine: Number.isFinite(hunk?.startLine) ? hunk.startLine : 0,
          endLine: Number.isFinite(hunk?.endLine) ? hunk.endLine : 0,
          snippet: redactSecretText(String(hunk?.snippet ?? ""), { mode: "full" })
        }))
      : [];
    const safeNote = detail?.note
      ? redactSecretText(String(detail.note), { mode: "full" })
      : undefined;
    return {
      path: String(detail?.path ?? ""),
      conflictType: String(detail?.conflictType ?? "both-modified"),
      hunkCount: Number.isFinite(detail?.hunkCount) ? detail.hunkCount : hunks.length,
      hunks,
      ...(safeNote ? { note: safeNote } : {})
    };
  });
}

function clampPrompt(text, maxChars = MAX_RESOLUTION_PROMPT_CHARS) {
  const safe = redactSecretText(String(text ?? ""), { mode: "full" });
  if (safe.length <= maxChars) return safe;
  const suffix = "\n... [truncated]";
  if (maxChars <= suffix.length) return safe.slice(0, maxChars);
  return `${safe.slice(0, maxChars - suffix.length)}${suffix}`;
}

/**
 * 构建脱敏后的 Swarm 合并冲突结构化诊断报告与面向 Worker 的引导式解决提示词。
 * 所有冲突 hunk 均经过 `#protocol/secrets` full 脱敏，防止密钥泄漏至公告板。
 */
export function buildSwarmConflictReport({
  swarmId = "default",
  workerName = "",
  targetBranch = "HEAD",
  sourceBranch = "",
  conflictInspection = {},
  peerWorkers = []
} = {}) {
  const conflictedFiles = Array.isArray(conflictInspection?.conflictedFiles)
    ? conflictInspection.conflictedFiles.map((file) => String(file))
    : [];
  const hasConflicts = Boolean(
    conflictInspection?.hasConflicts ?? conflictedFiles.length > 0
  );
  const rawDetails = Array.isArray(conflictInspection?.fileDetails)
    ? conflictInspection.fileDetails
    : Array.isArray(conflictInspection?.conflictDetails)
      ? conflictInspection.conflictDetails
      : [];
  const fileDetails = hasConflicts ? sanitizeFileDetails(rawDetails) : [];
  const { peerOwnershipConflicts, activeWorktreePeers } = hasConflicts
    ? resolvePeerOwnersForFiles(conflictedFiles, peerWorkers, workerName)
    : { peerOwnershipConflicts: [], activeWorktreePeers: [] };

  let resolutionPrompt = "";
  if (hasConflicts) {
    const safeTarget = String(targetBranch || "HEAD");
    const safeSource = String(sourceBranch || workerName || "worker-branch");
    const safeWorker = String(workerName || "worker");
    const lines = [
      `@${safeWorker} Merge conflict detected while integrating \`${safeSource}\` into \`${safeTarget}\` (swarm \`${swarmId}\`).`,
      "",
      `Conflicted files (${conflictedFiles.length}):`,
      ...conflictedFiles.slice(0, MAX_REPORT_FILES).map((file) => `- \`${file}\``)
    ];

    if (peerOwnershipConflicts.length > 0) {
      lines.push("", "Peer ownership conflicts:");
      for (const item of peerOwnershipConflicts) {
        lines.push(`- \`${item.path}\` owned by ${item.owners.map((name) => `@${name}`).join(", ")}`);
      }
    }
    if (activeWorktreePeers.length > 0) {
      lines.push("", `Peers with active worktrees: ${activeWorktreePeers.map((name) => `@${name}`).join(", ")}`);
    }

    if (fileDetails.length > 0) {
      lines.push("", "3-way conflict hunks (redacted):");
      for (const detail of fileDetails) {
        lines.push(`### ${detail.path} (${detail.conflictType})`);
        if (detail.note) lines.push(`Note: ${detail.note}`);
        for (const hunk of detail.hunks) {
          lines.push(`Lines ${hunk.startLine}-${hunk.endLine}:`);
          lines.push("```diff", hunk.snippet, "```");
        }
      }
    }

    lines.push(
      "",
      "Resolution steps:",
      `1. Inside your isolated worktree, sync with \`${safeTarget}\` (\`git rebase ${safeTarget}\` or \`git merge ${safeTarget}\`).`,
      "2. Resolve all conflict markers cleanly while preserving peer changes (coordinate via `post_message` if a conflicted file is owned by another peer).",
      "3. Run the relevant verification tests/checks in your worktree.",
      "4. Reply `@coordinator [done]` with a brief summary of the resolution."
    );

    resolutionPrompt = clampPrompt(lines.join("\n"), MAX_RESOLUTION_PROMPT_CHARS);
  }

  return {
    swarmId,
    workerName,
    targetBranch,
    sourceBranch,
    hasConflicts,
    conflictedFiles,
    peerOwnershipConflicts,
    fileDetails,
    resolutionPrompt
  };
}
