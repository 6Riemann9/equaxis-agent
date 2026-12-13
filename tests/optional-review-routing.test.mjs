import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyModelSlot, listModelSlots, readReviewRoutes } from "../src/model-slots.mjs";
import { reviewRouteSignals, selectReviewModel } from "../src/repair-review.mjs";
import { bindModelSlot, loadModelsCenterState, setDefaultThinkingLevel } from "../src/tui/models-center.mjs";
import { formatPrettyModelList } from "../src/cli-formatters.mjs";

function home(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(),"eq-review-roles-"));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  const dir=path.join(homeDir,".equaxis","agent");
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,"settings.json");
  const settings={defaultProvider:"owned",defaultModel:"local/first",other:{preserve:true}};
  fs.writeFileSync(file,JSON.stringify(settings));
  return {homeDir,env:{},cwd:homeDir,settings,file};
}

test("empty routing follows the active model and ignores project assignments",t=>{
  const cfg=home(t);
  const project={reviewRoutes:{critic:{provider:"external",model:"unrequested"}}};
  fs.writeFileSync(path.join(cfg.cwd,".equaxis/settings.json"),JSON.stringify(project));
  const rows=listModelSlots({...cfg,piSettings:project,effective:project});
  for (const slot of ["critic","challenge"]) {
    assert.equal(rows.find(x=>x.slot===slot).configured,false);
    const current={provider:"custom",id:"session-model"};
    assert.equal(selectReviewModel({model:current},slot,readReviewRoutes(cfg)).model,current);
  }
});

test("user may independently assign and clear any provider/model without touching main or project settings",t=>{
  const cfg=home(t);
  const options={...cfg,slotId:"critic",provider:"user-provider",model:"group/model-v2"};
  const result=applyModelSlot(options);
  assert.equal(result.scope,"user");
  assert.equal(result.file,cfg.file);
  const routes=readReviewRoutes(cfg);
  assert.deepEqual(routes.critic,{provider:options.provider,model:options.model});
  assert.equal(routes.challenge,undefined);
  const row=listModelSlots(cfg).find(x=>x.slot==="critic");
  assert.equal(row.resolved,"user-provider/group/model-v2");
  assert.equal(row.error,null);
  assert.equal(row.unverified,true);
  assert.throws(()=>applyModelSlot({...options,scope:"project"}),/user/i);
  assert.equal(fs.existsSync(path.join(cfg.cwd,".equaxis/settings.json")),false);
  applyModelSlot({...options,slotId:"challenge"});
  applyModelSlot({...options,clear:true});
  assert.deepEqual(readReviewRoutes(cfg),{challenge:routes.critic});
  applyModelSlot({...options,slotId:"challenge",clear:true});
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg.file,"utf8")),cfg.settings);
});

test("CLI round trip keeps the personal selection when project unset is requested",t=>{
  const cfg=home(t);
  const agentDir=path.dirname(cfg.file);
  const env={...process.env,HOME:cfg.homeDir,USERPROFILE:cfg.homeDir,EQUAXIS_HOME:cfg.homeDir,
    EQUAXIS_AGENT_DIR:agentDir,PI_CODING_AGENT_DIR:agentDir,NO_COLOR:"1"};
  const cli=fileURLToPath(new URL("../scripts/equaxis.mjs",import.meta.url));
  const cmd=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,"model",...args,"--json"],{
    cwd:cfg.cwd,env,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","pipe"]
  }));
  assert.equal(cmd("set","challenge","custom","group/id").scope,"user");
  assert.throws(()=>cmd("unset","challenge","--project"));
  assert.equal(cmd("list").find(s=>s.slot==="challenge").resolved,"custom/group/id");
  cmd("unset","challenge");
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg.file,"utf8")),cfg.settings);
});

test("a selected route cannot silently switch to the session model or another endpoint",()=>{
  const current={provider:"own",id:"active"};
  const other={provider:"different",model:"auto/custom-model"};
  assert.equal(selectReviewModel({model:current},"critic",{critic:other}).model,null);
  assert.equal(selectReviewModel({model:current},"challenge",{critic:other}).model,current);
  assert.equal(selectReviewModel({model:current},"challenge",{challenge:{model:"orphan"}}).model,null);
  assert.equal(selectReviewModel({model:current},"critic",{critic:{provider:"own",model:"active"}}).model,current);
});

test("TUI shows the active session when the saved main model differs",t=>{
  const cfg=home(t);
  const ctx={model:{provider:"live",id:"active"}};
  const {slots}=loadModelsCenterState({...cfg,ctx});
  assert.equal(slots.find(s=>s.id==="main").resolved,"owned/local/first");
  for(const id of ["critic","challenge"]) {
    assert.equal(slots.find(s=>s.id===id).effectiveLabel,"跟随会话 (live/active)");
  }
});

test("broken personal settings cannot trigger silent rerouting or get overwritten",async t=>{
  const cfg=home(t);
  const broken='{"reviewRoutes":{"critic":';
  fs.writeFileSync(cfg.file,broken);
  const routes=readReviewRoutes(cfg);
  assert.equal(routes,null);
  assert.equal(selectReviewModel({model:{provider:"live",id:"x"}},"critic",routes).model,null);
  assert.match(listModelSlots(cfg).find(s=>s.slot==="critic").error,/settings.json/);
  const options={...cfg,slotId:"main",provider:"live",model:"x"};
  assert.throws(()=>applyModelSlot({...options,runtimeModel:{provider:"live",id:"x"}}),/Unable to update/);
  await assert.rejects(bindModelSlot({...options,slotId:"challenge"}),/Unable to update/);
  assert.throws(()=>setDefaultThinkingLevel({...cfg,level:"low"}),/Unable to update/);
  assert.equal(fs.readFileSync(cfg.file,"utf8"),broken);
  fs.writeFileSync(cfg.file,'{"reviewRoutes":[]}');
  assert.equal(readReviewRoutes(cfg),null);
});

const rule={enabled:true,metric:"files",threshold:2,provider:"custom",model:"group/id"};

test("dynamic review is opt-in, personal, thresholded and independent per role",t=>{
  const cfg=home(t);
  const current={provider:"custom",id:"group/id"};
  const project={reviewRoutes:{dynamic:{critic:rule}}};
  fs.writeFileSync(path.join(cfg.cwd,".equaxis/settings.json"),JSON.stringify(project));
  const choose=(role,files)=>selectReviewModel({model:current},role,readReviewRoutes(cfg),{},{files});
  assert.equal(choose("critic",2).route,"session");
  const options={...cfg,slotId:"critic",reviewRule:rule};
  applyModelSlot(options);
  assert.deepEqual(listModelSlots(cfg).find(s=>s.slot==="critic").reviewRule,rule);
  assert.match(formatPrettyModelList({slots:listModelSlots(cfg)}),/dynamic · files >= 2/);
  assert.match(loadModelsCenterState(cfg).slots.find(s=>s.slot==="critic").effectiveLabel,/动态 · 文件 ≥ 2 → custom\/group\/id/);
  assert.deepEqual(choose("critic",1),{model:current,route:"session",routeReason:{metric:"files",actual:1,threshold:2}});
  assert.deepEqual(choose("critic",2),{model:current,route:"dynamic",routeReason:{metric:"files",actual:2,threshold:2}});
  assert.equal(choose("challenge",100).route,"session");
  const different={model:{provider:"custom",id:"other"}};
  assert.equal(selectReviewModel(different,"critic",readReviewRoutes(cfg),{},{files:5}).model,null);
  applyModelSlot({...options,reviewRule:{...rule,enabled:false}});
  assert.deepEqual(choose("critic",99),{model:current,route:"session"});
  applyModelSlot({...options,reviewRule:null});
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg.file,"utf8")),cfg.settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cfg.cwd,".equaxis/settings.json"),"utf8")),project);
});

test("fixed roles take priority and clearing a fixed role never reactivates old rules",t=>{
  const cfg=home(t);
  const settings={...cfg,slotId:"challenge"};
  applyModelSlot({...settings,reviewRule:rule});
  const current={provider:"personal",id:"active"};
  applyModelSlot({...settings,provider:current.provider,model:current.id});
  assert.equal(readReviewRoutes(cfg).dynamic.challenge.enabled,false);
  assert.throws(()=>applyModelSlot({...settings,reviewRule:rule}),/fixed/);
  const manual={...readReviewRoutes(cfg),dynamic:{challenge:rule}};
  assert.equal(selectReviewModel({model:current},"challenge",manual,{},{files:5}).route,"user");
  applyModelSlot({...settings,clear:true});
  assert.equal(selectReviewModel({model:current},"challenge",readReviewRoutes(cfg),{},{files:5}).route,"session");
});

test("invalid and mixed rule changes never mutate personal settings or redirect a request",t=>{
  const cfg=home(t);
  const params={...cfg,slotId:"critic",reviewRule:rule};
  for (const opts of [{scope:"project"},{slotId:"main"},{clear:true},{model:"x"}]) {
    assert.throws(()=>applyModelSlot({...params,...opts}));
  }
  for(const bad of [{metric:"file"},{threshold:0},{threshold:1.4},{threshold:"1"},{enabled:"yes"},{model:""},{provider:" "}]) {
    const invalid={...rule,...bad};
    assert.throws(()=>applyModelSlot({...params,reviewRule:invalid}));
    assert.equal(selectReviewModel({model:{id:"live"}},"critic",{dynamic:{critic:invalid}}).model,null);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg.file,"utf8")),cfg.settings);
});

test("route signals only count visible Git file headers and changed hunk lines",()=>{
  const body=["diff --git a/one b/one","--- a/one","+++ b/one","@@ -1 +1,2 @@","-old","+new","+++prefix",
    "diff --git a/two b/two","index abc..def","Binary files a/two and b/two differ"].join("\r\n");
  assert.deepEqual(reviewRouteSignals(body),{files:2,lines:3});
  assert.deepEqual(reviewRouteSignals('[{"path":"fake"}]'),{files:0,lines:0});
  assert.equal(selectReviewModel({model:{id:"other"}},"challenge",
    {dynamic:{challenge:{...rule,metric:"lines",threshold:3}}},{},reviewRouteSignals(body)).route,"dynamic");
});
