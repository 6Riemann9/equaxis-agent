import { test } from "node:test";
import assert from "node:assert/strict";
import register from "../.pi/extensions/intent-gate.ts";
test("staged intent and a session flag inject a hidden directive, never a prompt rewrite",async()=>{
  const events={},commands={};
  register({on:(key,fn)=>events[key]=fn,registerCommand:(key,def)=>commands[key]=def});
  const ctx={cwd:process.cwd(),ui:{notify(){}}};
  await events.session_start({},ctx);
  const ask=prompt=>events.before_agent_start({prompt,systemPrompt:"constant"},ctx);
  const r=await ask("先试改一个样板文件");
  assert.equal(r.message.display,false);assert.match(r.message.content,/ask_user/);assert.equal(r.systemPrompt,undefined);
  await commands.staged.handler("on",ctx);assert.match((await ask("do work")).message.content,/ask_user/);
  await commands.staged.handler("off",ctx);assert.equal(await ask("do work"),undefined);
});
