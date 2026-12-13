import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { acquireFileLease } from "#protocol/file-lease";
import { createCheckpoint } from "#sandbox/workspace-guard";
import { containsSecretLikeInput } from "./policy/input-validation.mjs";
import { safeMutationTarget } from "./session-checkpoint.mjs";
import { diffBuffersSimple } from "./checkpoint-fallback.mjs";
import { loadEquaxisConfig, mergeConfig, validateEquaxisConfig } from "./equaxis-config.mjs";
import { redactSecretText } from "#protocol/secrets";

const digest = buf => buf === null ? null : createHash("sha256").update(buf).digest("hex");
const configTarget = ".equaxis/equaxis.json";
const denied = /^(?:src\/(?:policy|harness|config|equaxis-config|session-checkpoint|refine-store|scheduled-tasks-store|user-notifier)|packages\/(?:protocol|sandbox)\/|\.pi\/|\.equaxis\/(?!instructions\.md$)|\.github\/workflows\/|desktop\/src\/main\/|package(?:-lock)?\.json$)/i;
const doc = /^(?:AGENTS\.md|CLAUDE\.md|EQUAXIS\.md|\.equaxis\/instructions\.md|docs\/(?:[^/]+\/)*[^/]+\.md)$/;
const allowedConfig = /^(?:memory\.(?:recallLimit|maxContextChars|autoRecall)|compaction\.contextHygiene\.(?:maxPins|maxPinItemBytes|maxPinTotalBytes|maxDiscardedBranches|spillLineLimit|spillByteLimit|headLines|tailLines)|reliability\.costBrake\.(?:warnThresholds|slowToolThresholdMs))$/;
function write(file, bytes, mode = 0o600, check = () => true) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(tmp,bytes,{ flag:"wx",mode });
  try {
    if (!check()) throw new Error("File changed during approval");
    fs.renameSync(tmp,file);
  } finally { fs.rmSync(tmp,{force:true}); }
}
const save = (file, data) => write(file,JSON.stringify(data,null,2)+"\n");
function read(file) {
  const stat = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  if (stat.nlink !== 1 || !stat.isFile() || stat.size > 512*1024) throw new Error("Unsafe or oversized file");
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes)) throw new Error("Only UTF-8 text files are supported");
  return bytes;
}
function store(opts, mutate) {
  const root = fs.realpathSync(opts.projectRoot);
  const cfg = loadEquaxisConfig(root);
  if (cfg.refine?.enabled === false) throw new Error("Proposals disabled");
  const dir = resolveProjectRuntimeDir(root,{rawDir:cfg.refine?.rootDir,defaultSubdir:"refine"});
  const normal = resolveProjectRuntimeDir(root,{defaultSubdir:"refine"});
  if (dir !== normal) safeMutationTarget(root, path.join(dir,"proposals.json"));
  const file = path.join(dir,"proposals.json");
  const load = () => {
    if (!fs.existsSync(file)) return [];
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid ledger");
    const rows = JSON.parse(fs.readFileSync(file,"utf8"));
    if (!Array.isArray(rows)) throw new Error("Invalid proposal ledger");
    return rows;
  };
  if (!mutate) return load();
  const release = acquireFileLease(path.join(dir,".refine.lock"));
  if (!release) throw new Error("Another proposal is being reviewed");
  try {
    const rows = load();
    const result = mutate({rows,root,dir,cfg});
    if (!result.conflict) save(file,rows);
    return result;
  } finally { release(); }
}
function validate(root,cfg,row) {
  const {kind,target,content,reason,dotPath,value} = row;
  if (containsSecretLikeInput({target,content,reason,dotPath,value})) throw new Error("Credentials are not allowed in proposals");
  if (!["note","prompt","file","config"].includes(kind) || typeof target !== "string" || !target.trim()) throw new Error("Invalid proposal");
  if (kind !== "config" && (typeof content !== "string" || Buffer.byteLength(content)>131072)) throw new Error("Expected text up to 128 KiB");
  if (kind === "note") return null;
  if (kind === "config" && (target !== configTarget || !allowedConfig.test(dotPath))) throw new Error("Configuration setting is not editable here");
  const { absPath,relPath } = safeMutationTarget(root,target,cfg.reliability.protectPaths);
  if (relPath.replaceAll("\\","/") !== target || /(^|\/)\.env(?:\.|$)/i.test(target) ||
      (kind !== "config" && denied.test(target)) || (kind === "prompt" && !doc.test(target))) throw new Error("Protected proposal target");
  return absPath;
}

function prepare(root,cfg,row) {
  const file = validate(root,cfg,row);
  const original = file ? read(file) : null;
  if (original && containsSecretLikeInput(original.toString())) throw new Error("Target contains credentials");
  let text = row.content;
  if (row.kind === "config") {
    const layer = original ? JSON.parse(original.toString().replace(/^\uFEFF/,"")) : {schemaVersion:1};
    const parts = row.dotPath.split(".");
    const key = parts.pop();
    let node=layer;
    for(const part of parts) node=node[part] ??= {};
    if (row.value === undefined) throw new Error("A setting value is required");
    node[key]=row.value;
    validateEquaxisConfig(mergeConfig(cfg,layer),file);
    text=JSON.stringify(layer,null,2)+"\n";
  }
  const after=Buffer.from(text);
  const diff=redactSecretText(diffBuffersSimple(row.target,original,after)?.patch ?? "",{mode:"full"});
  return { file, original, after, diff, baseSha256:digest(original) };
}

export function listProposals(opts) {
  return store(opts).map(({content,value,...row})=>row);
}
export function createProposal(opts) {
  return store(opts,({root,cfg,rows})=>{
    const {kind,dotPath,value,reason="",content} = opts;
    const target = kind==="config" ? configTarget : String(opts.target ?? "").replaceAll("\\","/");
    const row={id:randomUUID(),kind,target,content,reason,dotPath,value,status:"pending",createdAt:new Date().toISOString()};
    const {baseSha256,diff}=prepare(root,cfg,row);
    Object.assign(row,{baseSha256,diff});
    rows.unshift(row);
    return row;
  });
}

function review(opts, next) {
  if (opts.approvedBy !== "human") throw new Error("Human review required");
  return store(opts,({root,cfg,rows,dir})=>{
    if (!/^[0-9a-f-]{36}$/.test(opts.id)) throw new Error("Invalid proposal ID");
    const row=rows.find(r=>r.id===opts.id);
    const rollback = next==="rolled_back";
    if (!row || row.status !== (rollback?"applied":"pending")) throw new Error("Proposal state changed");
    if (next!=="rejected" && row.kind!=="note") {
      const file=validate(root,cfg,row);
      const expected=rollback ? row.appliedSha256 : row.baseSha256;
      const matches=()=> validate(root,cfg,row)===file && digest(read(file))===expected;
      if (!matches()) return {conflict:true};
      const backup=path.join(dir,"backups",row.id+".json");
      if (fs.lstatSync(path.dirname(backup),{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error("Linked backup directory");
      let bytes;
      if (rollback) {
        const saved=JSON.parse(fs.readFileSync(backup,"utf8"));
        bytes=saved.data===null ? null : Buffer.from(saved.data,"base64");
        if (digest(bytes)!==row.baseSha256) throw new Error("Backup changed");
      } else {
        const prepared=prepare(root,cfg,row);
        if (prepared.diff!==row.diff || prepared.baseSha256!==expected) return {conflict:true};
        save(backup,{data:prepared.original?.toString("base64") ?? null});
        bytes=prepared.after;
      }
      createCheckpoint({projectRoot:root,files:[row.target],reason:"refine "+next+" "+row.id});
      if (!matches()) return {conflict:true};
      if (bytes===null) fs.unlinkSync(file);
      else write(file,bytes,fs.statSync(file,{throwIfNoEntry:false})?.mode,matches);
      if (!rollback) row.appliedSha256=digest(bytes);
    }
    row.status=next;
    row.reviewedAt=new Date().toISOString();
    return row;
  });
}
export const approveAndApplyProposal = opts => review(opts,"applied");
export const rejectProposal = opts => review(opts,"rejected");
export const rollbackProposal = opts => review(opts,"rolled_back");
