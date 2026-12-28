import fs from "node:fs";
import path from "node:path";
import { withFileLease } from "#protocol/file-lease";
import type { CrossProjectChange, CrossProjectEntry, CrossProjectOverview } from "../../shared/protocol.js";
import type { SettingsOpsContext } from "../desktop-runtime/settings-ops.js";
import { atomicWriteJsonFile } from "../extras/shared.js";
import { importRepoModule } from "../paths.js";

interface Config {
  enabled: boolean;
  authorizedProjects: string[];
  storeDir: string;
  halfLifeDays: number;
  minConfidence: number;
}
interface ConfigModule {
  DEFAULT_EQUAXIS_CONFIG: unknown;
  mergeConfig(base:unknown,layer:unknown):unknown;
  migrateEquaxisConfig(raw:unknown,file:string):unknown;
  validateEquaxisConfig(raw:unknown,file:string):{memory:{crossProject:Config}};
}
interface MemoryModule {
  resolveMemoryProjectRoot(input:string):string;
  resolveCrossProjectMemoryRoot(opts:{homeDir:string;storeDir:string}):string;
  readCrossProjectGraph(dir:string,opts:Config):{nodes?:Array<CrossProjectEntry & {evidence:unknown[]}>};
  forgetEntity(dir:string,id:string,opts:Config):{ok:boolean};
}

const GRAPH_LOCK_TIMEOUT_MS = 10_000;
const GRAPH_LOCK_STALE_TTL_MS = 30_000;

const configFile=(ctx:SettingsOpsContext)=>path.join(path.dirname(ctx.settingsFile),"config.json");

async function loadModules(ctx:SettingsOpsContext) {
  const [config,memory]=await Promise.all([
    importRepoModule<ConfigModule>("src/equaxis-config.mjs",ctx.repoRoot),
    importRepoModule<MemoryModule>("packages/memory/index.mjs",ctx.repoRoot)
  ]);
  return {config,memory};
}

function readState(ctx:SettingsOpsContext,config:ConfigModule,memory:MemoryModule) {
  const file=configFile(ctx);
  const raw=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"")):{};
  const validate=()=>config.validateEquaxisConfig(config.mergeConfig(config.DEFAULT_EQUAXIS_CONFIG,
    config.migrateEquaxisConfig(structuredClone(raw),file)),file).memory.crossProject;
  const cfg=validate();
  const dir=memory.resolveCrossProjectMemoryRoot({homeDir:path.dirname(path.dirname(file)),storeDir:cfg.storeDir});
  return {raw,cfg,dir,memory,validate};
}

async function load(ctx:SettingsOpsContext) {
  const {config,memory}=await loadModules(ctx);
  return readState(ctx,config,memory);
}

function overview({cfg,dir,memory}:Awaited<ReturnType<typeof load>>):CrossProjectOverview {
  const {enabled,authorizedProjects}=cfg;
  const rows=enabled && authorizedProjects.length ? memory.readCrossProjectGraph(dir,cfg).nodes ?? [] : [];
  return {enabled,authorizedProjects,entries:rows.map(({id,title,content,category,premise,projectRoot,status,decayedConfidence,observedAt,evidence})=>
    ({id,title,content,category,premise,projectRoot,status,decayedConfidence,observedAt,evidenceCount:evidence.length}))};
}

export async function getCrossProjectMemoryOverview(ctx:SettingsOpsContext) {
  return overview(await load(ctx));
}

export async function updateCrossProjectMemorySettings(ctx:SettingsOpsContext,change:CrossProjectChange) {
  const file=configFile(ctx);
  return withFileLease(file+".lock",async()=>{
    const {raw,cfg,validate,memory}=await load(ctx);
    const projects=cfg.authorizedProjects.slice();
    if(change.project!==undefined) {
      const input=change.project;
      if(!path.isAbsolute(input) || typeof change.authorized!=="boolean")throw new Error("Expected a project directory");
      if(change.authorized && !fs.statSync(input).isDirectory())throw new Error("Project must be a directory");
      const rawResolved=path.resolve(input);
      let root:string;
      if(change.authorized){
        root=memory.resolveMemoryProjectRoot(input);
      }else{
        // 撤销授权时与授权期对齐真实根路径，同时兼容匹配未规范化历史条目
        try{
          root=memory.resolveMemoryProjectRoot(input);
        }catch{
          root=rawResolved;
        }
      }
      if(path.parse(root).root===root || path.parse(rawResolved).root===rawResolved)throw new Error("A drive root cannot be authorized");
      const matchesPath=(existing:string,candidate:string)=>{
        const left=path.resolve(existing);
        const right=path.resolve(candidate);
        return path.relative(left,right)==="" || (process.platform==="win32" && left.toLowerCase()===right.toLowerCase());
      };
      if(change.authorized){
        if(!projects.some(p=>matchesPath(p,root)))projects.push(root);
      }else{
        for(let i=projects.length-1;i>=0;i--){
          if(matchesPath(projects[i],root) || matchesPath(projects[i],rawResolved)){
            projects.splice(i,1);
          }
        }
      }
    }
    raw.memory??={};
    raw.memory.crossProject={...raw.memory.crossProject,enabled:change.enabled??cfg.enabled,authorizedProjects:projects};
    validate();
    atomicWriteJsonFile(file,raw);
    ctx.agentBridge.invalidateIdleRuntimes?.();
    return getCrossProjectMemoryOverview(ctx);
  },GRAPH_LOCK_TIMEOUT_MS,{staleTtlMs:GRAPH_LOCK_STALE_TTL_MS});
}

export async function forgetCrossProjectMemoryEntity(ctx:SettingsOpsContext,id:string) {
  const {config,memory}=await loadModules(ctx);
  const {dir}=readState(ctx,config,memory);
  return withFileLease(path.join(dir,".graph.lock"),async()=>{
    const state=readState(ctx,config,memory);
    if(dir!==state.dir || !overview(state).entries.some(n=>n.id===id))throw new Error("Unknown or unauthorized entry");
    if(!state.memory.forgetEntity(dir,id,state.cfg).ok)throw new Error("Unable to forget entry");
    ctx.agentBridge.invalidateIdleRuntimes?.();
    return overview(state);
  },GRAPH_LOCK_TIMEOUT_MS,{staleTtlMs:GRAPH_LOCK_STALE_TTL_MS});
}
