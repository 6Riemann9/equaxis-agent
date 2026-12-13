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

const configFile=(ctx:SettingsOpsContext)=>path.join(path.dirname(ctx.settingsFile),"config.json");

async function load(ctx:SettingsOpsContext) {
  const file=configFile(ctx);
  const [config,memory]=await Promise.all([
    importRepoModule<ConfigModule>("src/equaxis-config.mjs",ctx.repoRoot),
    importRepoModule<MemoryModule>("packages/memory/index.mjs",ctx.repoRoot)
  ]);
  const raw=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"")):{};
  const validate=()=>config.validateEquaxisConfig(config.mergeConfig(config.DEFAULT_EQUAXIS_CONFIG,
    config.migrateEquaxisConfig(structuredClone(raw),file)),file).memory.crossProject;
  const cfg=validate();
  const dir=memory.resolveCrossProjectMemoryRoot({homeDir:path.dirname(path.dirname(file)),storeDir:cfg.storeDir});
  return {raw,cfg,dir,memory,validate};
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
      const root=change.authorized?memory.resolveMemoryProjectRoot(input):path.resolve(input);
      if(path.parse(root).root===root)throw new Error("A drive root cannot be authorized");
      const index=projects.findIndex(p=>path.relative(p,root)==="");
      if(change.authorized && index<0)projects.push(root);
      if(!change.authorized && index>=0)projects.splice(index,1);
    }
    raw.memory??={};
    raw.memory.crossProject={...raw.memory.crossProject,enabled:change.enabled??cfg.enabled,authorizedProjects:projects};
    validate();
    atomicWriteJsonFile(file,raw);
    ctx.agentBridge.invalidateIdleRuntimes?.();
    return getCrossProjectMemoryOverview(ctx);
  });
}

export async function forgetCrossProjectMemoryEntity(ctx:SettingsOpsContext,id:string) {
  const {dir}=await load(ctx);
  return withFileLease(path.join(dir,".graph.lock"),async()=>{
    const state=await load(ctx);
    if(dir!==state.dir || !overview(state).entries.some(n=>n.id===id))throw new Error("Unknown or unauthorized entry");
    if(!state.memory.forgetEntity(dir,id,state.cfg).ok)throw new Error("Unable to forget entry");
    ctx.agentBridge.invalidateIdleRuntimes?.();
    return overview(state);
  });
}
