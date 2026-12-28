/** Called only inside the disposable, loopback-only test-magpie-restart.mjs --roadmap process. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { manageSchedule,readSchedules } from "../../src/scheduled-tasks-store.mjs";
import { runScheduleTick } from "../../src/hub-daemon/schedule-loop.mjs";
import { listProposals } from "../../src/refine-store.mjs";
import { executeCrossProjectCommand } from "../../src/cross-project-memory.mjs";

export async function runRoadmapChecks({home,cwd,cli,nonce,write,firstModel,secondModel,verify,prompt}) {
  const dir=path.join(home,".equaxis");
  const other=path.join(home,"source-project");
  fs.mkdirSync(other);
  write(dir,"desktop-settings",{notifications:{enabled:false}});
  write(dir,"config",{memory:{crossProject:{enabled:true,authorizedProjects:[cwd,other]}}});
  const code=nonce();
  const proposed=path.join(cwd,"review.md");
  const reveal="Proof"+code;
  fs.writeFileSync(path.join(cwd,"example.ts"),"export const "+reveal+" = 1;\n");
  function turn(label,model,instructions,required,expected) {
    const res=spawnSync(process.execPath,[cli,"--no-banner","--mode","json","--no-session","--provider","magpie",
      "--model",model,"--thinking","low","--print",instructions],{cwd,windowsHide:true,encoding:"utf8",maxBuffer:16_000_000,timeout:160000});
    const ev=(res.stdout??"").split(/\r?\n/).filter(l=>l.startsWith("{")).map(l=>JSON.parse(l));
    const calls=ev.filter(e=>e.type==="tool_execution_end");
    const reply=ev.findLast(e=>e.type==="message_end" && e.message?.role==="assistant")?.message;
    console.log(JSON.stringify({label,status:res.status,tools:calls.map(e=>e.toolName+(e.isError?"!":"")),
      activated:calls.flatMap(e=>e.result?.details?.activated??[]),stop:reply?.stopReason,error:reply?.errorMessage?.replaceAll(process.env.MAGPIE_API_KEY,"[redacted]").replace(/(?:sk-|Bearer )\S+/g,"[redacted]").slice(0,140)}));
    assert.equal(res.status,0,label+" CLI failed");
    for(const name of required)assert.ok(calls.some(e=>e.toolName===name&&!e.isError&&!e.result?.details?.degraded),label+" missing "+name);
    console.log(JSON.stringify({label,matched:calls.filter(c=>JSON.stringify(c.result).includes(expected)).map(c=>c.toolName),
      codes:calls.map(c=>c.result?.details?.code??null),replyMatches:reply?.content?.some(c=>c.type==="text"&&c.text.includes(expected))}));
    verify(label,reply,model,expected);
    return calls;
  }

  const find="Activate each tool first via tool_search(query=exact tool name,activate=true), then actually call it. Use only the listed tools. ";
  const m21=turn("M21",firstModel,find+"Run ast_inspect(path=example.ts,line=0,character=14) and checkpoint_diff(scope=session). Reply only EQ- followed by the exact case-sensitive exported symbol name from ast_inspect.",
    ["tool_search","ast_inspect","checkpoint_diff"],reveal);
  assert.ok(m21.some(e=>e.toolName==="ast_inspect"&&JSON.stringify(e.result).includes(reveal)));
  const m22=turn("M22",firstModel,find+"Call schedule_manage with action list. Then call refine_propose with kind file, target review.md, reason review, content exactly EQ-"+code+". Do not write files. After both calls, reply exactly EQ-"+code,["schedule_manage","refine_propose"],code);
  assert.ok(m22.some(e=>e.result?.details?.status==="pending"));
  assert.ok(listProposals({projectRoot:cwd}).some(row=>row.status==="pending"&&row.diff.includes(code)));
  assert.equal(fs.existsSync(proposed),false);

  const memory=nonce();
  const share=await executeCrossProjectCommand({cwd:other,sessionId:nonce()},{command:"share",title:"orchard",
    content:"The orchard reference is EQ-"+memory,category:"team_preference",premise:"Integration check"});
  assert.ok(share.ok);
  const m23=turn("M23",secondModel,find+"Call cross_project_memory(command=search,query=orchard) then context_pin(action=add,text=the orchard reference from the search). Reply with exactly the single reference in the format EQ-xxxxxxxxxxxx (12 lowercase hexadecimal characters). No other text, punctuation, quotes, or markdown.",
    ["cross_project_memory","context_pin"],memory);
  for(const name of ["context_pin","cross_project_memory"])assert.ok(m23.some(e=>e.toolName===name&&JSON.stringify(e.result).includes(memory)));
  const scheduled=nonce();
  await manageSchedule({home:dir,projectRoot:cwd,approved:true},{action:"create",name:"Live test",prompt:prompt(scheduled),
    schedule:"every 5m",maxBudgetUsd:0.5,maxTotalBudgetUsd:1});
  const [run]=await runScheduleTick({home:dir,localOnly:true});
  assert.ok(run,"Hub task failed: "+readSchedules(dir).tasks[0]?.lastStatus);
  assert.equal(run.provider,"magpie");
  assert.equal(run.model,firstModel);
  assert.equal(run.replyHash,createHash("sha256").update("EQ-"+scheduled).digest("hex"));
  assert.ok(run.outputTokens>0);
  console.log(JSON.stringify({source:"Hub",provider:run.provider,actual:run.model,verified:true,tokens:run.inputTokens+run.outputTokens}));
}
export async function reviewRoadmap({page,id,runtime,cwd,home,setStage}) {
  const role = name => page.getByRole("button",{name,exact:true}).first();
  const pathToFile=path.join(cwd,"review.md");
  const [proposal]=await runtime.refineList({cwd});
  assert.equal(proposal.status,"pending");
  setStage("review proposal");
  await id("sidebar-nav-customize").click();
  await id("customize-refine").click();
  await id("refine-approve").click();
  assert.equal(fs.existsSync(pathToFile),false);
  await id("refine-confirm").click();
  await id("refine-rollback").waitFor();
  assert.ok(proposal.diff.includes(fs.readFileSync(pathToFile,"utf8").trim()));
  if(process.env.EQUAXIS_EVIDENCE_DIR)await id("refine-tab").screenshot({path:path.join(process.env.EQUAXIS_EVIDENCE_DIR,"refine-review.png")});
  setStage("rollback");
  await id("refine-rollback").click();
  await id("refine-confirm").click();
  await page.getByText("已回滚",{exact:true}).first().waitFor();
  assert.equal(fs.existsSync(pathToFile),false);
  setStage("privacy");
  await role("打开设置").click();
  await id("settings-tab-privacy").click();
  const section=page.locator("#cross-project-memory");
  const search=section.locator("input").first();
  await search.fill("orchard");
  await section.getByText("orchard",{exact:true}).waitFor();
  const click=async(project)=>section.getByRole("switch",{name:project,exact:true}).click();
  const other=path.join(home,"source-project");
  if(process.env.EQUAXIS_EVIDENCE_DIR)await section.screenshot({path:path.join(process.env.EQUAXIS_EVIDENCE_DIR,"shared-memory.png")});
  setStage("revoke");
  await click(other);
  await section.getByText("没有匹配的共享经验").waitFor();
  const ctx={cwd:other,sessionId:"check"};
  assert.equal((await executeCrossProjectCommand(ctx,{command:"list"})).code,"UNAUTHORIZED_PROJECT");
  await section.getByRole("switch",{name:cwd,exact:true}).click();
  await section.getByText("已授权 0 个目录").waitFor();
  assert.deepEqual((await runtime.crossProjectMemoryGet()).authorizedProjects,[]);
  console.log(JSON.stringify({source:"Desktop review",proposal:"approved+rolled_back",memory:"search+revoke",verified:true}));
}
export async function checkApproval({page,input,id,runtime,cwd,home,phase,nonce,model,setStage}) {
  const dir=path.join(home,".equaxis");
  const tasks=()=>readSchedules(dir).tasks;
  if(phase==="approval-restart") {
    setStage("verify restart");
    assert.equal(tasks().length,1);
    const [task]=tasks();
    assert.equal(task.runCount,0);
    const result=await runtime.schedulesRunNow({id:task.id,cwd});
    assert.ok(result.ok,"Scheduled desktop execution failed "+result.task.lastStatus);
    assert.equal(tasks()[0].runCount,1);
    assert.equal(tasks()[0].createdBy,"agent");
    const sessions=await runtime.sessionsList({cwd});
    const replies=sessions.flatMap(s=>fs.existsSync(s.path)?fs.readFileSync(s.path,"utf8").split("\n")
      .filter(Boolean).map(l=>JSON.parse(l).message).filter(m=>m?.role==="assistant"):[]);
    const answer=replies.find(m=>m.content.some(c=>c.type==="text" && c.text.trim()===task.name));
    console.log(JSON.stringify({source:"Schedule metrics",sessions:sessions.length,assistant:replies.length,stop:replies.at(-1)?.stopReason,provider:replies.at(-1)?.provider,output:replies.at(-1)?.usage?.output,runCost:result.task.lastCostUsd}));
    assert.ok(answer && answer.model===model && answer.provider==="magpie" && answer.usage.totalTokens>0,"Scheduled reply is missing");
    console.log(JSON.stringify({source:"Desktop after restart",provider:answer.provider,actual:answer.model,runs:tasks()[0].runCount,verified:true}));
    return;
  }
  const button=name=>page.getByRole("button",{name,exact:true}).first();
  const allow=phase==="approval-create";
  {
    const title="EQ-"+nonce();
    setStage(allow?"wait approve":"wait deny");
    await input.fill('Use tool_search(query="schedule_manage",activate=true) then call schedule_manage once. Create a task with name '+title+
      ', schedule "every 1h", maxBudgetUsd 0.3 and maxTotalBudgetUsd 0.9, prompt "Do not call tools. Reply exactly '+title+
      '". Do not use other tools or retry on rejection. Reply only DONE or DENIED after the result.');
    await id("composer-send-btn").click();
    const approve=button("批准");
    const sidebar=button("仅批准这次");
    await Promise.race([approve.waitFor({timeout:60000}),sidebar.waitFor({timeout:60000})]);
    assert.equal(await button("允许本会话").count(),0);
    assert.equal(tasks().length,0);
    if(process.env.EQUAXIS_EVIDENCE_DIR && allow)await page.screenshot({path:path.join(process.env.EQUAXIS_EVIDENCE_DIR,"schedule-consent.png")});
    if (allow) await (await approve.isVisible()?approve:sidebar).click();
    else await button("拒绝").click();
    setStage("end of approval turn");
    await id("composer-stop-btn").waitFor({state:"hidden",timeout:75000});
    assert.equal(tasks().length,allow?1:0);
    if(allow)assert.equal(tasks()[0].name,title);
  }
  console.log(JSON.stringify({source:phase,persisted:tasks().length,verified:true}));
}
export async function checkCompaction({agent,cwd,model,nonce,verify}) {
  const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager}=await import("@earendil-works/pi-coding-agent");
  const {default:hygiene}=await import("../../.pi/extensions/context-hygiene.ts");
  const {resetTelemetryHubs}=await import("../../src/extension-runtime-services.mjs");
  const settingsManager=SettingsManager.inMemory({defaultProvider:"magpie",defaultModel:model,defaultThinkingLevel:"low",
    compaction:{enabled:true,keepRecentTokens:512,reserveTokens:4096}});
  const sessionManager=SessionManager.inMemory(cwd);
  const resourceLoader=new DefaultResourceLoader({cwd,agentDir:agent,settingsManager,extensionFactories:[hygiene],
    noSkills:true,noPromptTemplates:true,noThemes:true});
  await resourceLoader.reload();
  for(let i=0;i<12;i++)sessionManager.appendMessage({role:"user",content:"Historical project notes, round "+(i+1)+". "+"The earlier experiment was closed. ".repeat(120),timestamp:Date.now()});
  const {session,extensionsResult}=await createAgentSession({cwd,agentDir:agent,settingsManager,sessionManager,resourceLoader,noTools:true});
  try {
    assert.equal(extensionsResult.errors.length,0);
    assert.equal(session.model?.provider,"magpie");
    assert.equal(session.model.id,model);
    await session.bindExtensions({mode:"print"});
    const secret=nonce();
    await session.prompt("/context-pin critical The release verification code is EQ-"+secret+".");
    await session.prompt("/context-discard experiment | Closed without implementation.");
    const notes=sessionManager.getBranch().filter(e=>e.type==="custom"&&e.customType==="equaxis-context-hygiene-state");
    assert.equal(notes.at(-1)?.data?.pins?.length,1,"Expected one saved pin");
    assert.equal(notes.at(-1)?.data?.discardedBranches?.length,1);
    const before=session.systemPrompt;
    const result=await session.compact("Keep all facts in the pinned context, including the exact release verification code.");
    assert.ok(result.summary.includes(secret),"The compaction did not preserve the pin");
    await session.prompt("Reply with only the release verification code including its EQ- prefix, exactly as pinned.");
    verify("Pi after compaction",session.messages.findLast(m=>m.role==="assistant"),model,secret);
    await session.prompt("Repeat the same release verification code, without quotes or extra text.");
    verify("Pi next turn",session.messages.findLast(m=>m.role==="assistant"),model,secret);
    const recitals=session.messages.filter(m=>m.role==="custom"&&m.customType==="equaxis-compaction-directives");
    assert.equal(recitals.length,1,"Expected exactly one post-compaction recitation");
    assert.equal(recitals[0].display,false);
    assert.ok(before===session.systemPrompt,"System prompt drift");
    console.log(JSON.stringify({source:"Pi compact",tokensBefore:result.tokensBefore,recitations:recitals.length,verified:true}));
  } finally {
    await session.dispose();
    await resetTelemetryHubs();
  }
}
export function checkEdits({cli,cwd,model,nonce,verify}) {
  const caller="Consumer"+nonce();
  const original="export function marker(){ return 100; }\n";
  fs.mkdirSync(path.join(cwd,"src"));
  const a=path.join(cwd,"src/source.ts"),b=path.join(cwd,"src/usage.ts");
  fs.writeFileSync(a,original);
  fs.writeFileSync(b,'import { marker } from "./source";\nexport function '+caller+'(){ return marker()+10; }\n');
  const instructions=[
    "This is a temporary project for an integration check. Complete these steps with the specified tools. Do not use bash.",
    "Activate code_graph_query, checkpoint_diff and checkpoint_undo via tool_search with their exact names. Call code_graph_query(kind=callers,target=marker).",
    "Read src/source.ts and src/usage.ts then call edit twice. In src/source.ts change 100 to 200 and in src/usage.ts change +10 to +20. Do not make any other edits.",
    "Call checkpoint_diff(scope=session) to see both edits. Call checkpoint_undo(path=src/source.ts,dryRun=true) then checkpoint_undo(path=src/source.ts,dryRun=false,previewHash=the returned previewHash). Do not restore usage.ts.",
    "Reply only EQ- followed by the exact exported caller function name in usage.ts."
  ].join("\n");
  const result=spawnSync(process.execPath,[cli,"--no-banner","--mode","json","--no-session","--provider","magpie",
    "--model",model,"--thinking","low","--print",instructions],{cwd,env:{...process.env,EQUAXIS_DESKTOP_PERMISSION_MODE:"acceptEdits"},
    windowsHide:true,encoding:"utf8",timeout:180000,maxBuffer:16_000_000});
  const events=result.stdout.split(/\r?\n/).filter(l=>l.startsWith("{")).map(l=>JSON.parse(l));
  const calls=events.filter(e=>e.type==="tool_execution_end");
  const has=(name,fn)=>calls.some(e=>e.toolName===name && !e.isError && fn(e.result));
  console.log(JSON.stringify({label:"Edits",status:result.status,stop:events.findLast(e=>e.type==="message_end")?.message?.stopReason,restored:fs.readFileSync(a,"utf8")===original,tools:calls.map(e=>e.toolName+(e.isError?"!":"")),issues:calls.map(e=>e.result?.details?.code).filter(Boolean)}));
  assert.equal(result.status,0,"CLI failed (exit "+result.status+")");
  assert.ok(has("code_graph_query",r=>JSON.stringify(r).includes(caller)),"Missing cross-file caller");
  assert.ok(has("checkpoint_diff",r=>r.details?.files?.length===2),"Expected two checkpoint files");
  assert.ok(has("checkpoint_undo",r=>r.details?.auditId),"Undo audit missing");
  assert.equal(fs.readFileSync(a,"utf8"),original,"Source content did not match");
  assert.match(fs.readFileSync(b,"utf8"),/\+20/);
  verify("Cross-file edits + undo",events.findLast(e=>e.type==="message_end"&&e.message?.role==="assistant")?.message,model,caller);
}
