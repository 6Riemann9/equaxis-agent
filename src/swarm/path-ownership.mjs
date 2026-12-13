import path from "node:path";

export function normalizeOwnedPath(raw, { caseInsensitive = process.platform === "win32" } = {}) {
  if (typeof raw !== "string" || raw.length > 512 || /[\x00-\x1f:]/.test(raw)) throw new Error("Invalid owned path");
  const value = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!value || value.startsWith("/") || value.split("/").some(p => p === ".." || p === "." || /[. ]$/.test(p))) {
    throw new Error("Invalid owned path: " + value);
  }
  const pattern = value.replace(/\/+/g, "/");
  return { pattern, key: caseInsensitive ? pattern.toLowerCase() : pattern,
    kind: pattern.endsWith("/") ? "dirPrefix" : /[*?{[]/.test(pattern) ? "glob" : "exact" };
}

export function validatedOwnedPaths(paths) {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.length > 64) throw new Error("ownedPaths must be an array of up to 64 paths");
  return [...new Set(paths.map(p => normalizeOwnedPath(p).pattern))];
}

function matches(rule, file) {
  if (rule.kind === "dirPrefix") return file.startsWith(rule.key);
  if (rule.kind === "exact") return rule.key === file;
  return path.posix.matchesGlob(file, rule.key);
}

// A globstar can consume zero or more complete path segments. For two wildcard
// segments retain a conservative warning unless fixed prefixes or suffixes disagree.
function overlaps(a, b) {
  if (a.kind === "exact") return matches(b, a.key);
  if (b.kind === "exact") return matches(a, b.key);
  const parts = r => (r.kind === "dirPrefix" ? r.key + "**" : r.key).split("/");
  const left = parts(a), right = parts(b), memo = new Map();
  function visit(i,j) {
    const id = i + ":" + j;
    if (memo.has(id)) return memo.get(id);
    const x = left[i], y = right[j];
    let result;
    if (!x || !y) result = left.slice(i).concat(right.slice(j)).every(s => s === "**");
    else if (x === "**") result = visit(i+1,j) || visit(i,j+1);
    else if (y === "**") result = visit(i,j+1) || visit(i+1,j);
    else {
      const [xp, ...xs] = x.split(/[*?{[]/), [yp, ...ys] = y.split(/[*?{[]/);
      const suffixX = xs.at(-1) ?? "", suffixY = ys.at(-1) ?? "";
      const compatible = !xs.length ? path.posix.matchesGlob(x, y) : !ys.length ? path.posix.matchesGlob(y, x) :
        (xp.startsWith(yp) || yp.startsWith(xp)) && (/[}\]]/.test(x+y) ||
          suffixX.endsWith(suffixY) || suffixY.endsWith(suffixX));
      result = compatible && visit(i+1,j+1);
    }
    memo.set(id,result);
    return result;
  }
  return visit(0,0);
}

export function detectOwnedPathOverlaps(entries, opts = {}) {
  const workers = entries.filter(e => e.state !== "killed").map(e => ({
    ...e, rules: validatedOwnedPaths(e.ownedPaths).map(p => normalizeOwnedPath(p,opts))
  }));
  const conflicts = [];
  for (const [i,a] of workers.entries()) for (const b of workers.slice(i+1)) {
    if (a.name === b.name || (a.existingPeer && b.existingPeer)) continue;
    for (const x of a.rules) for (const y of b.rules) if (overlaps(x,y)) {
      conflicts.push({ workerA: a.name, patternA: x.pattern, workerB: b.name, patternB: y.pattern,
        reason: x.kind + "/" + y.kind, existingPeer: Boolean(a.existingPeer || b.existingPeer) });
      if (conflicts.length >= 128) return conflicts;
    }
  }
  return conflicts;
}

export function auditChangedPathsOwnership({ workerName, ownedPaths, changedFiles, peerOwnedPathsMap = {}, caseInsensitive }) {
  const outOfBoundsFiles = [], peerConflictFiles = [];
  if (!ownedPaths?.length) return { declared: false, outOfBoundsFiles, peerConflictFiles };
  const normalize = p => normalizeOwnedPath(p, { caseInsensitive });
  const rules = ownedPaths.map(normalize);
  const entries = peerOwnedPathsMap instanceof Map ? [...peerOwnedPathsMap] : Object.entries(peerOwnedPathsMap);
  const peers = entries.filter(([n]) => n !== workerName).flatMap(([,paths]) => paths ?? []).map(normalize);
  for (const file of new Set(changedFiles)) {
    const { key } = normalize(file);
    if (!rules.some(r => matches(r,key))) outOfBoundsFiles.push(file);
    if (peers.some(r => matches(r,key))) peerConflictFiles.push(file);
  }
  return { declared: true, outOfBoundsFiles, peerConflictFiles };
}
