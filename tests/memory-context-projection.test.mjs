import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertToLlm, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { executeMemoryCommand } from "#memory";
import { projectMemoryContextMessages } from "../.pi/extensions/memory.ts";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

test("Turn 0 [user, custom(equaxis-memory)] projects into single user message with memory before prompt", () => {
  const memoryXml = "<equaxis_memory>\n## MEMORY.md\n- Keep KV prefix stable.\n</equaxis_memory>";
  const userPrompt = "<equaxis_user_preferences>\n叫我主人。\n</equaxis_user_preferences>\n\n帮我查一下 DeepSeek 最新新闻";

  // 1) Pi agent-session 标准块数组形态
  const blockMessages = [
    {
      role: "user",
      content: [{ type: "text", text: userPrompt }],
      timestamp: 1700000001000
    },
    {
      role: "custom",
      customType: "equaxis-memory",
      content: memoryXml,
      display: false,
      details: { indexIncluded: true, relevantPaths: [] },
      timestamp: 1700000001005
    }
  ];
  const rawSnapshot = JSON.stringify(blockMessages);

  const projected = projectMemoryContextMessages(blockMessages);
  assert.equal(JSON.stringify(blockMessages), rawSnapshot, "projection must not mutate source messages");
  assert.equal(projected.length, 1);
  assert.equal(projected[0].role, "user");
  assert.equal(projected[0].timestamp, 1700000001000);

  const llmMessages = convertToLlm(projected);
  assert.equal(llmMessages.length, 1);
  assert.equal(llmMessages[0].role, "user");
  assert.equal(Array.isArray(llmMessages[0].content), true);
  assert.equal(llmMessages[0].content.length, 1);
  const mergedText = llmMessages[0].content[0].text;
  assert.equal(mergedText, `${memoryXml}\n\n${userPrompt}`);
  assert.ok(mergedText.indexOf("<equaxis_memory>") < mergedText.indexOf("帮我查一下 DeepSeek 最新新闻"));
  assert.equal(mergedText.endsWith("帮我查一下 DeepSeek 最新新闻"), true);
  assert.equal(mergedText.endsWith("</equaxis_memory>"), false);

  // 2) 字符串 content 的 user 消息与块数组 content 的 equaxis-memory 同样兼容
  const stringMessages = [
    { role: "user", content: "早安，今天有什么安排？", timestamp: 1700000002000 },
    {
      role: "custom",
      customType: "equaxis-memory",
      content: [{ type: "text", text: memoryXml }],
      display: false,
      timestamp: 1700000002001
    }
  ];
  const projectedStr = projectMemoryContextMessages(stringMessages);
  assert.equal(projectedStr.length, 1);
  assert.equal(projectedStr[0].role, "user");
  assert.equal(projectedStr[0].content, `${memoryXml}\n\n早安，今天有什么安排？`);
});

test("Multimodal user messages (text + image / image + text / image-only) preserve all image blocks", () => {
  const memoryXml = "<equaxis_memory>\n## MEMORY.md\n- UI uses Tailwind.\n</equaxis_memory>";
  const pngBlock = { type: "image", data: "iVBORw0KGgoAAAANSUhEUg==", mimeType: "image/png" };
  const jpgBlock = { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" };

  // 1) text 在前、image 在后（Pi agent-session 默认顺序）
  const textFirst = projectMemoryContextMessages([
    {
      role: "user",
      content: [{ type: "text", text: "这张截图里的报错怎么修？" }, pngBlock],
      timestamp: 1700000010000
    },
    {
      role: "custom",
      customType: "equaxis-memory",
      content: memoryXml,
      display: false,
      timestamp: 1700000010002
    }
  ]);
  assert.equal(textFirst.length, 1);
  assert.equal(textFirst[0].content.length, 2);
  assert.equal(textFirst[0].content[0].type, "text");
  assert.equal(textFirst[0].content[0].text, `${memoryXml}\n\n这张截图里的报错怎么修？`);
  assert.deepEqual(textFirst[0].content[1], pngBlock);

  // 2) image 在前、text 在后
  const imageFirst = projectMemoryContextMessages([
    {
      role: "user",
      content: [pngBlock, { type: "text", text: "帮我解释上面这张图" }, jpgBlock],
      timestamp: 1700000011000
    },
    {
      role: "custom",
      customType: "equaxis-memory",
      content: memoryXml,
      display: false,
      timestamp: 1700000011002
    }
  ]);
  assert.equal(imageFirst.length, 1);
  assert.equal(imageFirst[0].content.length, 4);
  assert.deepEqual(imageFirst[0].content[0], { type: "text", text: memoryXml });
  assert.deepEqual(imageFirst[0].content[1], pngBlock);
  assert.deepEqual(imageFirst[0].content[2], { type: "text", text: "帮我解释上面这张图" });
  assert.deepEqual(imageFirst[0].content[3], jpgBlock);

  // 3) 空文本 + 纯图片附件
  const imageOnly = projectMemoryContextMessages([
    {
      role: "user",
      content: [{ type: "text", text: "" }, pngBlock],
      timestamp: 1700000012000
    },
    {
      role: "custom",
      customType: "equaxis-memory",
      content: memoryXml,
      display: false,
      timestamp: 1700000012002
    }
  ]);
  assert.equal(imageOnly.length, 1);
  assert.equal(imageOnly[0].content.length, 2);
  assert.deepEqual(imageOnly[0].content[0], { type: "text", text: memoryXml });
  assert.deepEqual(imageOnly[0].content[1], pngBlock);
});

test("Multi-turn projection is deterministic, idempotent, and byte-identical on shared KV prefixes", () => {
  const memTurn0 = "<equaxis_memory>\n## MEMORY.md\n- Project uses Node 24.\n</equaxis_memory>";
  const memTurn2 = "<equaxis_memory>\n## Relevant Notes\n- Sandbox details.\n</equaxis_memory>";

  const user0 = { role: "user", content: [{ type: "text", text: "第一轮提问" }], timestamp: 1700000100000 };
  const custom0 = {
    role: "custom",
    customType: "equaxis-memory",
    content: memTurn0,
    display: false,
    timestamp: 1700000100005
  };
  const assistant0 = {
    role: "assistant",
    content: [{ type: "text", text: "第一轮回答" }],
    timestamp: 1700000101000
  };
  const user1 = { role: "user", content: [{ type: "text", text: "第二轮追问" }], timestamp: 1700000102000 };
  const assistant1 = {
    role: "assistant",
    content: [{ type: "text", text: "第二轮回答" }],
    timestamp: 1700000103000
  };
  const user2 = { role: "user", content: [{ type: "text", text: "第三轮看 sandbox" }], timestamp: 1700000104000 };
  const custom2 = {
    role: "custom",
    customType: "equaxis-memory",
    content: memTurn2,
    display: false,
    timestamp: 1700000104005
  };

  const turn0Projected = projectMemoryContextMessages([user0, custom0]);
  const turn1Projected = projectMemoryContextMessages([user0, custom0, assistant0, user1]);
  const turn2Projected = projectMemoryContextMessages([
    user0,
    custom0,
    assistant0,
    user1,
    assistant1,
    user2,
    custom2
  ]);

  // Turn 0 与 Turn 1 首条消息逐字节一致（保护服务端 KV Prefix Cache）
  assert.equal(JSON.stringify(turn0Projected[0]), JSON.stringify(turn1Projected[0]));
  // Turn 1 与 Turn 2 共享前缀逐字节一致
  assert.equal(JSON.stringify(turn1Projected), JSON.stringify(turn2Projected.slice(0, 3)));

  // 对已投影结果二次投影严格幂等且返回原引用
  assert.equal(projectMemoryContextMessages(turn0Projected), turn0Projected);
  assert.equal(projectMemoryContextMessages(turn2Projected), turn2Projected);

  // 经 Pi convertToLlm 后严格保持 user / assistant 交替
  assert.deepEqual(
    convertToLlm(turn2Projected).map((m) => m.role),
    ["user", "assistant", "user", "assistant", "user"]
  );
  assert.equal(turn2Projected[4].content[0].text, `${memTurn2}\n\n第三轮看 sandbox`);
});

test("Non-equaxis-memory messages and non-adjacent equaxis-memory messages remain untouched", () => {
  const userMsg = { role: "user", content: [{ type: "text", text: "检查技能" }], timestamp: 1700000200000 };
  const skillsCustom = {
    role: "custom",
    customType: "equaxis-skills",
    content: "<equaxis_skills>...</equaxis_skills>",
    display: false,
    timestamp: 1700000200001
  };
  const goalCustom = {
    role: "custom",
    customType: "equaxis-active-goal",
    content: "<equaxis_active_goal>...</equaxis_active_goal>",
    display: false,
    timestamp: 1700000200002
  };
  const assistantMsg = {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "README.md" } }],
    timestamp: 1700000200003
  };
  const toolResultMsg = {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text: "# README" }],
    timestamp: 1700000200004
  };
  const midTurnMemory = {
    role: "custom",
    customType: "equaxis-memory",
    content: "<equaxis_memory>\nMid-turn reinject\n</equaxis_memory>",
    display: false,
    timestamp: 1700000200005
  };

  // 非 equaxis-memory 自定义消息原样返回原引用
  const withOtherCustom = [userMsg, skillsCustom, goalCustom];
  assert.equal(projectMemoryContextMessages(withOtherCustom), withOtherCustom);

  // 中间间隔 assistant / toolResult 的 equaxis-memory 不得倒合并回前面的 user 消息
  const withToolGap = [userMsg, assistantMsg, toolResultMsg, midTurnMemory];
  assert.equal(projectMemoryContextMessages(withToolGap), withToolGap);

  // 独立的 equaxis-memory 消息不受影响
  const standalone = [midTurnMemory];
  assert.equal(projectMemoryContextMessages(standalone), standalone);

  // user 后紧邻 equaxis-memory 再跟 equaxis-skills：只合并 equaxis-memory，保留 equaxis-skills 原样
  const mixed = [userMsg, midTurnMemory, skillsCustom];
  const mixedProjected = projectMemoryContextMessages(mixed);
  assert.equal(mixedProjected.length, 2);
  assert.equal(mixedProjected[0].role, "user");
  assert.equal(mixedProjected[0].content[0].text, `${midTurnMemory.content}\n\n检查技能`);
  assert.equal(mixedProjected[1], skillsCustom);
});

test("memory.ts extension context hook projects before_agent_start memory and mid-turn compact reinject end-to-end", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mem-proj-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, "home");

  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  const ws = path.join(root, "ws");
  const wsMemRoot = path.join(ws, ".equaxis", "memory");
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory", autoRecall: true }
    }),
    "utf8"
  );
  executeMemoryCommand(wsMemRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Equaxis Memory Index\n- [Guide](notes/guide.md)\n"
  });
  executeMemoryCommand(wsMemRoot, {
    command: "create",
    path: "notes/guide.md",
    file_text: "---\nname: Guide\ndescription: Release verification guide\ntype: project\n---\nAlways verify release checks."
  });

  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(REPO_ROOT, ".pi", "extensions", "memory.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const memExt = loaded.extensions.find((ext) => path.basename(ext.path) === "memory.ts");
  assert.ok(memExt);

  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "mem-proj-sess",
      getBranch: () => []
    },
    ui: { setStatus() {}, notify() {} }
  };

  for (const h of memExt.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
  const beforeStart = (memExt.handlers.get("before_agent_start") ?? [])[0];
  const onContext = (memExt.handlers.get("context") ?? [])[0];
  const onCompact = (memExt.handlers.get("session_compact") ?? [])[0];

  // 1) Turn 0: before_agent_start 仍返回 custom_message 且不改写 systemPrompt
  const turn0Prompt = "<equaxis_user_preferences>\n叫我主人。\n</equaxis_user_preferences>\n\n早上好，帮我查下最新新闻";
  const r0 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: turn0Prompt, systemPrompt: "static-system-prompt" },
    ctx
  );
  assert.ok(r0?.message?.content);
  assert.equal(r0.message.customType, "equaxis-memory");
  assert.equal("systemPrompt" in r0, false, "memory extension must never mutate systemPrompt");

  const user0 = { role: "user", content: [{ type: "text", text: turn0Prompt }], timestamp: 1700000300000 };
  const custom0 = {
    role: "custom",
    customType: r0.message.customType,
    content: r0.message.content,
    display: r0.message.display,
    details: r0.message.details,
    timestamp: 1700000300005
  };

  const turn0CtxRes = await onContext({ type: "context", messages: [user0, custom0] }, ctx);
  assert.ok(turn0CtxRes?.messages);
  const turn0Llm = convertToLlm(turn0CtxRes.messages);
  assert.equal(turn0Llm.length, 1);
  assert.equal(turn0Llm[0].role, "user");
  const turn0Text = turn0Llm[0].content[0].text;
  assert.ok(turn0Text.startsWith("<equaxis_memory>"));
  assert.ok(turn0Text.endsWith("早上好，帮我查下最新新闻"));

  // 2) Turn 1: 同历史消息再次投影，首条消息与 Turn 0 逐字节一致
  const assistant0 = { role: "assistant", content: [{ type: "text", text: "好的主人，我来查一下。" }], timestamp: 1700000301000 };
  const user1 = { role: "user", content: [{ type: "text", text: "谢谢" }], timestamp: 1700000302000 };
  const turn1CtxRes = await onContext({ type: "context", messages: [user0, custom0, assistant0, user1] }, ctx);
  assert.ok(turn1CtxRes?.messages);
  const turn1Llm = convertToLlm(turn1CtxRes.messages);
  assert.deepEqual(
    turn1Llm.map((m) => m.role),
    ["user", "assistant", "user"]
  );
  assert.equal(JSON.stringify(turn1Llm[0]), JSON.stringify(turn0Llm[0]));

  // 3) 无 equaxis-memory 的上下文返回 undefined（不触发额外改写）
  const plainCtxRes = await onContext({ type: "context", messages: [user1] }, ctx);
  assert.equal(plainCtxRes, undefined);

  // 4) mid-turn compaction 后：本轮多次 context 持续补注（且不污染持久化去重闭包），直到下次 before_agent_start 接棒
  await onCompact({}, ctx);
  const afterToolRes = await onContext(
    {
      type: "context",
      messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], timestamp: 1700000303000 },
        { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }], timestamp: 1700000303001 }
      ]
    },
    ctx
  );
  assert.equal(afterToolRes?.messages?.length, 3);
  assert.equal(afterToolRes.messages[2].role, "custom");
  assert.equal(afterToolRes.messages[2].customType, "equaxis-memory");

  // 同一轮的下一步 LLM 请求仍应持续补注（不因首次临时 context 调用而清零）
  const afterToolRes2 = await onContext(
    {
      type: "context",
      messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "read", arguments: {} }], timestamp: 1700000303010 },
        { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: "ok2" }], timestamp: 1700000303011 }
      ]
    },
    ctx
  );
  assert.equal(afterToolRes2?.messages?.length, 3);
  assert.equal(afterToolRes2.messages[2].customType, "equaxis-memory");

  // 重复传入已投影数组不得叠加
  const dedupTool = await onContext({ type: "context", messages: afterToolRes2.messages }, ctx);
  assert.equal(dedupTool, undefined);

  // 末尾是 user 时同样即时合并，且再次传入已合并 user 不得重复叠加
  const afterUserRes = await onContext(
    {
      type: "context",
      messages: [{ role: "user", content: [{ type: "text", text: "继续刚才的工作" }], timestamp: 1700000304000 }]
    },
    ctx
  );
  assert.equal(afterUserRes?.messages?.length, 1);
  assert.equal(afterUserRes.messages[0].role, "user");
  assert.ok(afterUserRes.messages[0].content[0].text.startsWith("<equaxis_memory>"));
  assert.ok(afterUserRes.messages[0].content[0].text.endsWith("继续刚才的工作"));
  const dedupUser = await onContext({ type: "context", messages: afterUserRes.messages }, ctx);
  assert.equal(dedupUser, undefined);

  // 5) 关键回归：临时 context 补注绝不能污染 loadedMemoryPaths / injectedIndexHash；
  // 进入下一用户轮次 before_agent_start 时必须仍能完整持久化注入 MEMORY.md 与相关笔记，且之后清零 mid-turn 补注标志
  const nextTurnStart = await beforeStart(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "帮我看下 release verification guide",
      systemPrompt: "static-system-prompt"
    },
    ctx
  );
  assert.ok(nextTurnStart?.message?.content, "next turn after mid-turn compaction must still inject memory persistently");
  assert.match(nextTurnStart.message.content, /MEMORY\.md/);
  assert.match(nextTurnStart.message.content, /Always verify release checks/);

  const afterNextTurnPlain = await onContext(
    { type: "context", messages: [{ role: "user", content: [{ type: "text", text: "plain followup" }], timestamp: 1700000305000 }] },
    ctx
  );
  assert.equal(afterNextTurnPlain, undefined, "mid-turn reinject flag must be cleared after before_agent_start");

  // 6) agent_end(willRetry: true) preserves mid-turn compact reinject, while final agent_end clears it
  const onAgentEnd = (memExt.handlers.get("agent_end") ?? [])[0];
  await onCompact({}, ctx);
  await onAgentEnd({ type: "agent_end", willRetry: true, messages: [] }, ctx);
  const duringRetry = await onContext(
    { type: "context", messages: [{ role: "user", content: [{ type: "text", text: "retry step" }], timestamp: 1700000306000 }] },
    ctx
  );
  assert.ok(duringRetry?.messages?.[0]?.content?.[0]?.text?.startsWith("<equaxis_memory>"));

  await onAgentEnd({ type: "agent_end", willRetry: false, messages: [] }, ctx);
  const afterFinalEnd = await onContext(
    { type: "context", messages: [{ role: "user", content: [{ type: "text", text: "post-turn internal" }], timestamp: 1700000307000 }] },
    ctx
  );
  assert.equal(afterFinalEnd, undefined, "final agent_end must clear pendingMidTurnCompactReinject");

  // 7) /memory-search syncs ctx.cwd when called on a different workspace
  const ws2 = path.join(root, "ws2");
  const ws2MemRoot = path.join(ws2, ".equaxis", "memory");
  fs.mkdirSync(path.join(ws2, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws2, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory", autoRecall: true }
    }),
    "utf8"
  );
  executeMemoryCommand(ws2MemRoot, {
    command: "create",
    path: "notes/ws2-unique.md",
    file_text: "---\nname: WS2 Marker\ndescription: Distinct ws2 marker\ntype: project\n---\nUnique marker: orion_ws2_search_token."
  });
  const notifications = [];
  const ws2Ctx = {
    cwd: ws2,
    hasUI: true,
    sessionManager: { getSessionId: () => "ws2-sess", getBranch: () => [] },
    ui: { setStatus() {}, notify(msg, level) { notifications.push({ msg, level }); } }
  };
  const searchCmd = memExt.commands.get("memory-search");
  await searchCmd.handler("orion_ws2_search_token", ws2Ctx);
  assert.match(notifications.at(-1)?.msg ?? "", /ws2-unique\.md/, "/memory-search must sync ctx.cwd before searching");

  // 8) Switched ctx.cwd with autoRecall: false must still write agent_end transcript into the NEW workspace
  const ws3 = path.join(root, "ws3");
  const ws3MemRoot = path.join(ws3, ".equaxis", "memory");
  fs.mkdirSync(path.join(ws3, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws3, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory", autoRecall: false }
    }),
    "utf8"
  );
  const ws3Ctx = {
    cwd: ws3,
    hasUI: false,
    sessionManager: { getSessionId: () => "ws3-no-recall-sess", getBranch: () => [] },
    ui: { setStatus() {}, notify() {} }
  };
  await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "ws3 task prompt", systemPrompt: "static" },
    ws3Ctx
  );
  await onAgentEnd(
    {
      type: "agent_end",
      willRetry: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "ws3 task prompt" }] },
        { role: "assistant", content: [{ type: "text", text: "ws3 assistant reply" }] }
      ]
    },
    ws3Ctx
  );
  assert.equal(
    fs.existsSync(path.join(ws3MemRoot, "transcripts", "ws3-no-recall-sess.jsonl")),
    true,
    "agent_end must write transcript to switched ctx.cwd workspace even when autoRecall is false"
  );
  assert.equal(
    fs.existsSync(path.join(ws2MemRoot, "transcripts", "ws3-no-recall-sess.jsonl")),
    false,
    "agent_end must not write ws3 transcript into previous ws2 memory store"
  );

  // Switch AGAIN from ws3 (where autoRecall is ALREADY false!) to ws4:
  // before_agent_start would hit early return before syncing ctx.cwd unless synced upfront and in agent_end
  const ws4 = path.join(root, "ws4");
  const ws4MemRoot = path.join(ws4, ".equaxis", "memory");
  fs.mkdirSync(path.join(ws4, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws4, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory", autoRecall: false }
    }),
    "utf8"
  );
  const ws4Ctx = {
    cwd: ws4,
    hasUI: false,
    sessionManager: { getSessionId: () => "ws4-no-recall-sess", getBranch: () => [] },
    ui: { setStatus() {}, notify() {} }
  };
  await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "ws4 task prompt", systemPrompt: "static" },
    ws4Ctx
  );
  await onAgentEnd(
    {
      type: "agent_end",
      willRetry: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "ws4 task prompt" }] },
        { role: "assistant", content: [{ type: "text", text: "ws4 assistant reply" }] }
      ]
    },
    ws4Ctx
  );
  assert.equal(
    fs.existsSync(path.join(ws4MemRoot, "transcripts", "ws4-no-recall-sess.jsonl")),
    true,
    "agent_end must write ws4 transcript into ws4 when switching away from a workspace with autoRecall=false"
  );
  assert.equal(
    fs.existsSync(path.join(ws3MemRoot, "transcripts", "ws4-no-recall-sess.jsonl")),
    false,
    "agent_end must not leak ws4 transcript into ws3 memory store"
  );

  for (const h of memExt.handlers.get("session_shutdown") ?? []) await h({}, ctx);
});
