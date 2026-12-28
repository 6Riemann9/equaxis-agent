import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveGitDirectoriesPure } from "#protocol/equaxis-paths";
import { assertSafePathSegments, isSameOrInside } from "#protocol/path-safety";

export function cleanAnchors(meta, cwd=process.cwd()) {
  const names=meta.relatedFiles??meta.related_files;
  const files=new Set();
  for(const raw of Array.isArray(names)?names:[]) {
    if(typeof raw!=="string" || raw.length>512)continue;
    const file=raw.trim().replaceAll("\\","/").replace(/^\.\//,"");
    if(!file || /^[-:]/.test(file) || file==="." || !isSameOrInside(cwd,path.resolve(cwd,file)))continue;
    try {assertSafePathSegments(file,{allowAbsolute:false,rejectTraversal:true});}
    catch { continue; }
    files.add(path.posix.normalize(file));
    if(files.size===16)break;
  }
  const sha=meta.anchorCommit??meta.anchor_commit;
  const rationale=typeof meta.rationale==="string"?meta.rationale.replace(/\s+/g," ").trim().slice(0,240):"";
  return {...(files.size?{relatedFiles:[...files]}:{}),
    ...(typeof sha==="string" && /^[0-9a-f]{4,40}$/i.test(sha)?{anchorCommit:sha}:{}),
    ...(rationale?{rationale}:{})};
}

function git(cwd,args,run) {
  try {
    return run("git",args,{cwd,timeout:2000,windowsHide:true,stdio:["ignore","pipe","pipe"],
      encoding:"utf8",env:{...process.env,GIT_LITERAL_PATHSPECS:"1",GIT_OPTIONAL_LOCKS:"0"}});
  } catch { return null; }
}

export function autoAnchor(cwd) {
  if(!resolveGitDirectoriesPure(cwd))return;
  return git(cwd,["rev-parse","--short","HEAD"],execFileSync)?.trim();
}

function normalizePathKey(p) {
  const clean = String(p ?? "").replaceAll("\\", "/");
  return process.platform === "win32" || process.platform === "darwin" ? clean.toLowerCase() : clean;
}

function changedPaths(raw, status = false, repoPrefix = "") {
  if (raw == null) return null;
  const result = new Set();
  const normPrefix = repoPrefix ? `${repoPrefix.replace(/\/+$/, "")}/` : "";
  const normPrefixKey = normalizePathKey(normPrefix);
  const stripPrefix = (p) => {
    const clean = String(p ?? "").replaceAll("\\", "/");
    const key = normalizePathKey(clean);
    if (normPrefixKey && key.startsWith(normPrefixKey)) return key.slice(normPrefixKey.length);
    return key;
  };
  const names = raw.split("\0");
  for (let i = 0; i < names.length; i += 1) {
    const row = names[i];
    if (!row) continue;
    result.add(stripPrefix(status ? row.slice(3) : row));
    if (status && /^[RC]|^.[RC]/.test(row)) result.add(stripPrefix(names[++i]));
  }
  return result;
}

// No process creation without file anchors. Exactly one status and at most one diff per revision.
export function detectMemoryDrift(notes, cwd, run = execFileSync) {
  if (!cwd || !notes.some((n) => n.relatedFiles?.length)) return notes;
  const anchored = notes.map((n) => cleanAnchors(n, cwd));
  const files = [...new Set(anchored.flatMap((n) => n.relatedFiles ?? []))];
  const gitInfo = files.length ? resolveGitDirectoriesPure(cwd) : null;
  const tracked = Boolean(gitInfo);
  const repoPrefix = gitInfo
    ? path.relative(gitInfo.repoRoot, path.resolve(cwd)).replaceAll("\\", "/").replace(/^\.$/, "")
    : "";
  const dirty = tracked
    ? changedPaths(
        git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...files], run),
        true,
        repoPrefix
      )
    : null;
  const changes=new Map();
  if(tracked) {
    for(const {anchorCommit:sha,relatedFiles} of anchored) {
      if(!sha || !relatedFiles || changes.has(sha) || changes.size>=32)continue;
      changes.set(sha,changedPaths(git(cwd,["diff","--name-only",sha+"..HEAD","-z","--no-renames","--relative","--",...files],run)));
    }
  }
  return notes.map((note,i)=>{
    const {relatedFiles:paths,anchorCommit:sha}=anchored[i];
    if(!paths)return note;
    let drift;
    const missing=paths.filter(name=>!fs.existsSync(path.resolve(cwd,name)));
    const changed=paths.filter(name=>{
      const key = normalizePathKey(name);
      return dirty?.has(key) || changes.get(sha)?.has(key);
    });
    if(missing.length)drift={status:"missing",stale:true,warning:"MISSING: "+missing.join(", ")};
    else if(changed.length)drift={status:"drifted",stale:true,warning:"DRIFTED: "+changed.join(", ")};
    else if(!tracked || !sha)return note;
    else if(!changes.has(sha))return note;
    else if(!dirty || !changes.get(sha))drift={status:"anchor_unreachable",stale:note.age?.stale??true,warning:"anchor_unreachable @"+sha};
    else drift={status:"verified",stale:false,warning:"verified @"+sha};
    return {...note,drift};
  });
}
