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

test("P2-7: intent-gate ignores non-user custom runs, syncs stagedMode on session_tree, and strips <skill>/<attached_file> blocks", async () => {
  const { stripEquaxisControlBlocks } = await import("../src/pi-event-utils.mjs");

  // stripEquaxisControlBlocks 剥离 <skill>、<attached_file> 及自闭合附件，不误伤正常正文
  const wrapped =
    '<equaxis_user_preferences>\n叫我主人\n</equaxis_user_preferences>\n' +
    '<skill name="demo" location="/a/SKILL.md">\nUse staged pilot mode and quick fixes.\n</skill>\n' +
    '<attached_file name="notes.md">\nThis file mentions staged and ultrawork.\n</attached_file>\n' +
    '<attached_folder path="src" />\n\n' +
    "User request:\nExplain the module architecture";
  assert.equal(stripEquaxisControlBlocks(wrapped), "Explain the module architecture");

  const events = {};
  const commands = {};
  let branch = [];
  register({
    on: (key, fn) => { events[key] = fn; },
    registerCommand: (key, def) => { commands[key] = def; },
    appendEntry: (customType, data) => { branch.push({ type: "custom", customType, data }); }
  });
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getBranch: () => branch },
    ui: { notify() {} }
  };
  await events.session_start({}, ctx);

  // 1) 非用户 custom run（如子代理/定时/系统触发）绝不注入 STAGED
  await commands.staged.handler("on", ctx);
  const customRun = await events.before_agent_start(
    { messageType: "custom", message: { content: "先试改一个样板文件 staged pilot" } },
    ctx
  );
  assert.equal(customRun, undefined, "custom runs must not be injected by intent-gate");

  // 2) session_tree 切到未开启 staged 的分支时必须同步重置 stagedMode
  branch = [];
  await events.session_tree({}, ctx);
  const afterTreeReset = await events.before_agent_start(
    { messageType: "user", prompt: "normal work" },
    ctx
  );
  assert.equal(afterTreeReset, undefined, "session_tree must reset stagedMode to target branch state");

  // 3) <skill> 与 <attached_file> 正文里的 staged/quick 关键词绝不能误触发 intent-gate
  const withSkillAndFile = await events.before_agent_start(
    {
      messageType: "user",
      prompt:
        '<skill name="review">\nRun staged pilot and quick checks.\n</skill>\n' +
        '<attached_file name="a.ts">\nconst mode = "staged quick ultrawork";\n</attached_file>\n\n' +
        "Review this module carefully"
    },
    ctx
  );
  assert.equal(withSkillAndFile, undefined, "keywords inside <skill> or <attached_file> must not trigger intent-gate");
});
