import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function refine(pi: ExtensionAPI) {
  const load = () => import("../../src/refine-store.mjs");
  pi.registerTool({
    name:"refine_propose",label:"Propose a change",defaultActive:false,
    description:"Draft a note, document, file or config proposal for human review. Provide the entire desired content, or dotPath and value for config. No target is written.",
    parameters:Type.Object({
      kind:Type.Union(["note","file","prompt","config"].map(k=>Type.Literal(k))),
      reason:Type.String({minLength:1,maxLength:1000}),target:Type.Optional(Type.String({maxLength:512})),
      content:Type.Optional(Type.String({maxLength:131072})),dotPath:Type.Optional(Type.String()),
      value:Type.Optional(Type.Union([Type.Boolean(),Type.Number(),Type.Array(Type.Number())]))
    },{additionalProperties:false}),
    async execute(_id,input,_signal,_update,ctx) {
      const row = (await load()).createProposal({...input,projectRoot:ctx.cwd});
      const details={id:row.id,status:row.status,target:row.target};
      return {content:[{type:"text" as const,text:JSON.stringify(details)}],details};
    }
  });

  pi.registerCommand("equaxis-refine",{
    description:"Review proposals: list | show <id> | propose/record <kind> <target> <text> | approve/reject/rollback <id>",
    async handler(args,ctx) {
      const [action="list",arg,target,...rest]=args.trim().split(/\s+/).filter(Boolean);
      const store=await load(), projectRoot=ctx.cwd;
      try {
        if (action==="record" || action==="propose") {
          const content=rest.join(" ");
          const row=store.createProposal({projectRoot,kind:arg,target,content,
            ...(arg==="config"?{dotPath:target,value:JSON.parse(content)}:{})});
          return ctx.ui.notify("Pending review " + row.id,"info");
        }
        const rows: Array<{id:string;status:string;target:string;reason:string;diff:string;kind:string}>=store.listProposals({projectRoot});
        if (action==="list") return ctx.ui.notify(rows.filter(r=>!arg||r.kind===arg)
          .map(r=>[r.id,r.status,r.kind,r.target].join(" ")).join("\n")||"No proposals","info");
        const matches=rows.filter(r=>arg&&r.id.startsWith(arg));
        if(matches.length!==1)throw new Error("Use a unique proposal ID");
        const row=matches[0], detail=[row.target,row.reason,row.diff].join("\n");
        if(action==="show")return ctx.ui.notify(detail,"info");
        const change=action==="approve"?store.approveAndApplyProposal:action==="reject"?store.rejectProposal:
          action==="rollback"?store.rollbackProposal:null;
        if(!change)throw new Error("Unknown proposal action");
        if(!ctx.hasUI || !await ctx.ui.confirm(action+" "+row.id,detail))return;
        const result=change({projectRoot,id:row.id,approvedBy:"human"});
        ctx.ui.notify(result.conflict?"File changed. Review a new proposal.":result.status,result.conflict?"warning":"info");
      } catch(error) { ctx.ui.notify(error instanceof Error?error.message:String(error),"error"); }
    }
  });
}
