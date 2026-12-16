import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-automation-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
function temp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eq-roadmap-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  return cwd;
}

import {manageSchedule} from "../src/scheduled-tasks-store.mjs";
import {notifyUser} from "../src/user-notifier.mjs";
import {classifyToolCall} from "../src/policy.mjs";
import {formatApprovalSummary} from "../src/harness/approval-rules.mjs";
test("agent schedules require approval, cadence and both limits, survive updates and respect workspace isolation",async t=>{
  const projectRoot=temp(t), home=temp(t);
  const base={projectRoot,home,approved:true};
  const create={action:"create",name:"test",schedule:"every 2m",prompt:"review",maxBudgetUsd:.1,maxTotalBudgetUsd:1};
  assert.equal(classifyToolCall("schedule_manage",create,{approval:{}},projectRoot).approval,true);
  assert.match(formatApprovalSummary("schedule_manage",create),/0\.1.*1/);
  for(const patch of [{maxBudgetUsd:0},{maxTotalBudgetUsd:0.09},{schedule:"every 2s"},{prompt:"sk-"+"x".repeat(48)}]){
    await assert.rejects(()=>manageSchedule(base,{...create,...patch}));
  }
  await assert.rejects(()=>manageSchedule({...base,approved:false},create));
  const task=await manageSchedule(base,create);
  assert.equal(task.createdBy,"agent");
  assert.equal((await manageSchedule(base,{action:"list"})).length,1);
  assert.equal((await manageSchedule({...base,projectRoot:temp(t)},{action:"list"})).length,0);
  assert.equal((await manageSchedule(base,{action:"pause",id:task.id})).enabled,false);
  assert.equal((await manageSchedule(base,{action:"resume",id:task.id})).enabled,true);
  await manageSchedule(base,{action:"delete",id:task.id});
  assert.equal((await manageSchedule(base,{action:"list"})).length,0);

  // 别名/符号链接路径指向同一工作区时应归属一致
  const aliasRoot=path.join(temp(t),"alias-project");
  let linkedAlias=false;
  try{fs.symlinkSync(projectRoot,aliasRoot,process.platform==="win32"?"junction":"dir");linkedAlias=true;}catch{/* catch-ok: 无 symlink 权限时跳过别名分支 */}
  if(linkedAlias){
    const viaReal=await manageSchedule(base,create);
    assert.equal(viaReal.cwd,fs.realpathSync.native(projectRoot));
    const listedViaAlias=await manageSchedule({...base,projectRoot:aliasRoot},{action:"list"});
    assert.equal(listedViaAlias.length,1);
    assert.equal(listedViaAlias[0].id,viaReal.id);
    await manageSchedule({...base,projectRoot:aliasRoot},{action:"delete",id:viaReal.id});
  }
});
test("notification deduplication, quiet window, injection rejection and audit",async t=>{
  const opts={projectRoot:temp(t),home:temp(t),localOnly:true};
  const msg={title:"QA",body:"ok",dedupKey:"test"};
  await assert.rejects(()=>notifyUser(opts,{...msg,url:"https://example.invalid"}));
  assert.equal((await notifyUser(opts,msg)).ok,true);
  assert.equal((await notifyUser(opts,msg)).suppressed,"deduplicated");
  for(let i=0;i<4;i++) await notifyUser(opts,{...msg,dedupKey:String(i)});
  assert.equal((await notifyUser(opts,{...msg,dedupKey:"overflow"})).suppressed,"rate_limit");
  assert.equal((await notifyUser(opts,{...msg,body:"sk-"+"x".repeat(48)})).suppressed,"secret");
});
import {evaluateDesktopPermissionMode} from "#protocol/permission";
import {grantScheduleChange,consumeScheduleChange} from "../src/harness/schedule-consent.mjs";
test("permission modes and single-use schedule approvals never reuse or broaden a grant",()=>{
  const ctx={cwd:process.cwd(),sessionManager:{getSessionId:()=>"one"}};
  const input={action:"pause",id:"first"};
  const permission=(mode,toolName="schedule_manage",action=input.action)=>
    evaluateDesktopPermissionMode({mode,toolName,input:{action},classification:classifyToolCall(toolName,{action},{approval:{}},ctx.cwd)}).decision;
  assert.equal(permission("plan","checkpoint_diff"),"allow");
  assert.equal(permission("plan","checkpoint_undo"),"deny");
  assert.equal(permission("plan","schedule_manage","list"),"allow");
  for(const mode of ["plan","dontAsk"])assert.equal(permission(mode),"deny");
  for(const mode of ["default","zen","acceptEdits","auto"])assert.equal(permission(mode),"ask");
  grantScheduleChange(ctx,"a",input);
  assert.equal(consumeScheduleChange(ctx,"a",{...input,id:"second"}),false);
  assert.equal(consumeScheduleChange(ctx,"a",input),true);
  assert.equal(consumeScheduleChange(ctx,"a",input),false);
});

test("quiet hours, critical ceiling and durable audit are applied before any delivery",async t=>{
  const home=path.join(temp(t),".equaxis"),projectRoot=temp(t);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home,"desktop-settings.json"),JSON.stringify({notifications:{
    quietHours:{start:"23:00",end:"06:00"},enabled:false}}));
  const opts={home,projectRoot,now:new Date(2026,11,12,0,20),localOnly:true};
  const msg={title:"Test",body:"File edited"};
  assert.equal((await notifyUser(opts,msg)).suppressed,"quiet_hours");
  for(let i=0;i<10;i++)assert.equal((await notifyUser(opts,{...msg,urgency:"critical",dedupKey:"critical"+i})).ok,true);
  assert.equal((await notifyUser(opts,{...msg,urgency:"critical",dedupKey:"over"})).suppressed,"rate_limit");
  const audit=fs.readdirSync(home,{recursive:true}).find(f=>f.endsWith("notification-audit.jsonl"));
  const rows=fs.readFileSync(path.join(home,audit),"utf8").trim().split("\n").map(l=>JSON.parse(l));
  assert.equal(rows.length,12);
  for(let i=1;i<rows.length;i++)assert.equal(rows[i].previous,rows[i-1].hash);
});
