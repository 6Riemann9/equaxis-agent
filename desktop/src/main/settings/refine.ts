import type { RefineAction, RefineProposal, RefineResult } from "../../shared/protocol.js";
import type { SettingsOpsContext } from "../desktop-runtime/settings-ops.js";
import { importRepoModule } from "../paths.js";

type Action = "approveAndApplyProposal" | "rejectProposal" | "rollbackProposal";
type Review = (input:{projectRoot:string; id:string; approvedBy:"human"}) => {conflict?:boolean};
type Store = Record<Action,Review> & {listProposals(input:{projectRoot:string}):RefineProposal[]};

export async function listRefineProposals(ctx:SettingsOpsContext,cwd:string) {
  const projectRoot=ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store=await importRepoModule<Store>("src/refine-store.mjs",ctx.repoRoot);
  return store.listProposals({projectRoot});
}

export async function reviewRefineProposal(ctx:SettingsOpsContext,{cwd,id}:RefineAction,action:Action):Promise<RefineResult> {
  const projectRoot=ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store=await importRepoModule<Store>("src/refine-store.mjs",ctx.repoRoot);
  const result=store[action]({projectRoot,id,approvedBy:"human"});
  if (!result.conflict && action !== "rejectProposal") ctx.agentBridge.invalidateIdleRuntimes?.();
  return {conflict:!!result.conflict,proposals:store.listProposals({projectRoot})};
}
