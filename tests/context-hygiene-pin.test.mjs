import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-ctx-pin-home-");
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
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { changeHygieneState, restoreHygieneState, foldDiscarded, compactionDirectives } from "../src/context-hygiene-state.mjs";

test("pin eviction is byte-accurate, preserves critical, rejects secrets, restores only current branch",()=>{
  let state=restoreHygieneState([]);
  const limits={maxPins:2,maxPinTotalBytes:8};
  for (const [id,text,priority] of [["a","值","critical"],["b","01234"],["c","last"]]) {
    state=changeHygieneState(state,{action:"add",text,id,priority},limits);
  }
  assert.deepEqual(state.pins.map(p=>p.id),["a","c"]);
  assert.deepEqual(state.dropped,[{id:"b",reason:"maxPins",bytes:5}]);
  assert.throws(()=>changeHygieneState(state,{action:"add",text:"sk-"+"A".repeat(42)}),/secret/i);
  assert.equal(restoreHygieneState([{type:"custom",customType:"equaxis-context-hygiene-state",data:state}],{maxPins:1}).pins[0].id,"a");
});

test("real Pi serialization preserves custom directives beyond 2000 chars, folding keeps tool pairing and original entries",()=>{
  let state=restoreHygieneState([]);
  for(let i=0;i<3;i++)state=changeHygieneState(state,{action:"add",text:"Z".repeat(900)+"end-"+i,toolCallIds:["keep"]});
  state=changeHygieneState(state,{action:"discard",label:"experiment",conclusion:"use A",keywords:["discard-me"]});
  const call={type:"toolCall",id:"drop",name:"read",arguments:{}};
  const original=[{role:"assistant",content:[{type:"text",text:"discard-me"},call]},
    ...["drop","keep"].map(toolCallId=>({role:"toolResult",toolName:"read",toolCallId,content:[{type:"text",text:"discard-me"}]}))];
  const preparation={messagesToSummarize:original,turnPrefixMessages:[]};
  assert.equal(foldDiscarded(preparation,state),2);
  assert.ok(preparation.messagesToSummarize[0].content.includes(call));
  assert.equal(original[0].content[0].text,"discard-me");
  assert.equal(preparation.messagesToSummarize[2],original[2]);
  const wire=serializeConversation(convertToLlm([compactionDirectives(state)]));
  assert.match(wire,/end-2/);
  assert.match(wire,/use A/);
});
