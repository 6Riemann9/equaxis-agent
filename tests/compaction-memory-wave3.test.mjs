import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-wave3-compaction-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { createFileMemoryPort, runDreamCycle } from "#memory";
import { detectMemoryDrift } from "../packages/memory/drift.mjs";
import contextHygieneExtension, { pruneOldCompactionOutputs } from "../.pi/extensions/context-hygiene.ts";
import {
  buildWorkingStateCapsule,
  changeHygieneState,
  compactionDirectives,
  computeBranchTurnOffset,
  foldDiscarded,
  restoreHygieneState
} from "../src/context-hygiene-state.mjs";
import { saveTaskGraph, taskGraphPath } from "../src/task-store.mjs";

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Wave 3: Single-prompt autonomous run falls back to assistant-step boundary in pruneOldCompactionOutputs", () => {
  const msgs = [{ role: "user", content: [{ type: "text", text: "Optimize the entire codebase" }] }];
  const bigOutput = Array.from({ length: 420 }, (_, i) => `log line ${i + 1}`).join("\n");
  for (let step = 0; step < 10; step += 1) {
    msgs.push({ role: "assistant", content: [{ type: "toolCall", id: `call-${step}`, name: "bash", arguments: { command: "echo hi" } }] });
    msgs.push({
      role: "toolResult",
      toolCallId: `call-${step}`,
      toolName: "bash",
      content: [{ type: "text", text: step < 3 ? bigOutput : "ok" }]
    });
  }
  const prep = { messagesToSummarize: msgs, turnPrefixMessages: [] };
  const { prunedCount } = pruneOldCompactionOutputs(prep, [], { keepRecentTurns: 6 });
  assert.equal(prunedCount, 3, "old big tool outputs in single-prompt long run must be pruned by assistant step boundary");
  assert.match(prep.messagesToSummarize[2].content[0].text, /\[context-hygiene\] 已裁剪/);
});

test("Wave 3: foldDiscarded respects branch turnOffset, recite preserves discarded conclusions, and Working State Capsule populates fileOps.modified", (t) => {
  const cwd = mkTempDir(t, "eq-wave3-capsule-");
  const sessionId = "sess-wave3";
  saveTaskGraph(taskGraphPath(cwd, sessionId), {
    schemaVersion: 1,
    sessionId,
    revision: 1,
    objective: "Migrate storage engine",
    items: [
      { id: "t1", title: "Audit schema", status: "completed", blockedBy: [] },
      { id: "t2", title: "Update parser", status: "in_progress", blockedBy: ["t1"] }
    ]
  });

  // 构造 4 轮历史，第 3 轮的 branch 才进入第 2 次压缩
  const u1 = { role: "user", content: [{ type: "text", text: "turn 1" }] };
  const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }] };
  const u3 = { role: "user", content: [{ type: "text", text: "turn 3" }] };
  const a3 = {
    role: "assistant",
    content: [
      { type: "text", text: "trying dead end" },
      { type: "toolCall", id: "c3", name: "multi_edit", arguments: { files: [{ path: "src/parser.ts", edits: [] }] } }
    ]
  };
  const branchEntries = [
    { id: "e1", type: "message", message: u1 },
    { id: "e2", type: "message", message: u2 },
    { id: "e3", type: "message", message: u3 },
    { id: "e4", type: "message", message: a3 }
  ];
  const prep = {
    messagesToSummarize: [u3, a3],
    turnPrefixMessages: [],
    fileOps: { read: new Set(), written: new Set(), edited: new Set(), modified: new Set() }
  };

  let state = restoreHygieneState([]);
  state = changeHygieneState(state, { action: "add", id: "p1", text: "Keep API v2 stable", priority: "critical" });
  state = changeHygieneState(state, {
    action: "discard",
    id: "d1",
    label: "dead-end",
    conclusion: "Regex parser cannot handle nested generics",
    turnRange: [3, 3]
  });

  const offset = computeBranchTurnOffset(branchEntries, prep.messagesToSummarize);
  assert.equal(offset, 2);
  const folded = foldDiscarded(prep, state, { turnOffset: offset });
  assert.equal(folded, 1, "turnRange [3,3] must match absolute turn 3 via turnOffset");

  // recite=true 仍须保留已证伪结论
  const reciteDir = compactionDirectives(state, true);
  assert.ok(reciteDir);
  assert.match(reciteDir.content, /Keep API v2 stable/);
  assert.match(reciteDir.content, /Regex parser cannot handle nested generics/);

  // Working State Capsule 汇总 multi_edit 文件 + 活跃任务，并回补 fileOps.edited（同时兼容 modified）
  const capsule = buildWorkingStateCapsule({ cwd, sessionId, preparation: prep });
  assert.ok(capsule);
  assert.match(capsule.content, /src\/parser\.ts/);
  assert.match(capsule.content, /Update parser/);
  assert.ok(prep.fileOps.edited.has("src/parser.ts"));
  assert.ok(prep.fileOps.modified.has("src/parser.ts"));
});

test("Wave 3: Mid-turn compaction recites capsule & pins via context hook and spilled bash attaches equaxisTestVerdict + head/tail highlights", async (t) => {
  const cwd = mkTempDir(t, "eq-wave3-ext-");
  const handlers = new Map();
  const tools = new Map();
  const entries = [];
  const fakePi = {
    on(event, fn) { handlers.set(event, fn); },
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    getActiveTools: () => []
  };
  const fakeCtx = {
    cwd,
    sessionManager: { getSessionId: () => "sess-mid", getBranch: () => entries },
    ui: { setStatus() {}, notify() {} }
  };

  contextHygieneExtension(fakePi);
  await handlers.get("session_start")({}, fakeCtx);

  // 添加一条 pin
  await tools.get("context_pin").execute("t1", { action: "add", text: "Never drop cacheWriteTokens", priority: "critical" });

  // 1) 验证大输出测试溢写前提取 equaxisTestVerdict + 头尾分桶高亮
  const noiseHead = Array.from({ length: 120 }, (_, i) => `src/head.ts(${i + 1},1): error TS2304: Cannot find name 'X${i}'.`).join("\n");
  const middleFiller = Array.from({ length: 300 }, (_, i) => `compiling module ${i}...`).join("\n");
  const tailFailure = [
    "✖ failing test case alpha (5.2ms)",
    "AssertionError: expected 1 to equal 2",
    "ℹ tests 10",
    "ℹ pass 9",
    "ℹ fail 1"
  ].join("\n");
  const fullOut = `${noiseHead}\n${middleFiller}\n${tailFailure}\n`;

  const spillRes = await handlers.get("tool_result")(
    {
      toolCallId: "tc-test-1",
      toolName: "bash",
      input: { command: "node --test tests/sample.test.mjs" },
      content: [{ type: "text", text: fullOut }],
      isError: true,
      details: { equaxisExecution: { exitCode: 1 } }
    },
    fakeCtx
  );
  assert.ok(spillRes?.details?.contextHygieneSpilled);
  assert.ok(spillRes?.details?.equaxisTestVerdict, "spilled test output must carry pre-spill equaxisTestVerdict");
  assert.equal(spillRes.details.equaxisTestVerdict.failed, true);
  assert.equal(spillRes.details.equaxisTestVerdict.exitCode, 1);
  assert.match(spillRes.content[0].text, /TS2304/, "head highlight preserved");
  assert.match(spillRes.content[0].text, /ℹ fail 1/, "tail failure summary preserved");

  // 2) 模拟 mid-turn 自动压缩（session_before_compact -> session_compact -> context，不走 before_agent_start）
  const prep = {
    messagesToSummarize: [
      { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/app.ts" } }] }
    ],
    turnPrefixMessages: [],
    fileOps: { modified: new Set() }
  };
  await handlers.get("session_before_compact")({ preparation: prep, branchEntries: [] }, fakeCtx);
  await handlers.get("session_compact")({}, fakeCtx);

  const ctxOut = await handlers.get("context")(
    { messages: [{ role: "user", content: [{ type: "text", text: "continue" }] }] },
    fakeCtx
  );
  assert.ok(ctxOut?.messages?.length === 2, "mid-turn context hook must inject post-compaction recite message immediately");
  const injectedText = ctxOut.messages[1].content;
  assert.match(injectedText, /Never drop cacheWriteTokens/);
  assert.match(injectedText, /src\/app\.ts/);

  // 同轮后续 LLM 步骤的 context 钩子应持续补注（因 context 投影不落盘），且若已含该消息不得重复叠加
  const ctxOut2 = await handlers.get("context")(
    { messages: [{ role: "user", content: [{ type: "text", text: "continue" }] }] },
    fakeCtx
  );
  assert.equal(ctxOut2?.messages?.length, 2, "mid-turn compaction recite must persist across remaining steps of the turn");
  assert.match(ctxOut2.messages[1].content, /Never drop cacheWriteTokens/);

  const ctxDedup = await handlers.get("context")({ messages: ctxOut2.messages }, fakeCtx);
  assert.equal(ctxDedup, undefined, "already-projected directives must not stack duplicates");

  // 进入下一用户轮次（before_agent_start）持久化接棒并清零 recite，之后 context 不再重复补注
  const handoff = await handlers.get("before_agent_start")({ prompt: "next turn", messageType: "user" }, fakeCtx);
  assert.equal(handoff?.message?.customType, "equaxis-compaction-directives");
  assert.match(handoff.message.content, /Never drop cacheWriteTokens/);

  const ctxAfterNextTurn = await handlers.get("context")(
    { messages: [{ role: "user", content: [{ type: "text", text: "next turn" }] }] },
    fakeCtx
  );
  assert.equal(ctxAfterNextTurn, undefined);
});

test("Wave 3: Memory drift works in monorepo subdirectory, store auto-anchors anchorCommit, and Dream marks drifted notes", async (t) => {
  const repoRoot = mkTempDir(t, "eq-wave3-mono-");
  const subDir = path.join(repoRoot, "packages", "web");
  const memRoot = mkTempDir(t, "eq-wave3-mem-");
  fs.mkdirSync(subDir, { recursive: true });

  const git = (...args) =>
    execFileSync("git", args, { cwd: repoRoot, windowsHide: true, stdio: "pipe", encoding: "utf8" }).trim();
  git("init");
  git("config", "user.name", "Equaxis");
  git("config", "user.email", "test@example.invalid");

  const targetFile = path.join(subDir, "index.ts");
  fs.writeFileSync(targetFile, "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "init");

  // 1) store.mjs create 含 relatedFiles 且未写 anchorCommit 时自动注入当前 HEAD short sha
  const port = createFileMemoryPort({ cwd: subDir, rootDir: memRoot });
  const createRes = port.executeToolCommand({
    command: "create",
    path: "notes/web-entry.md",
    file_text: "---\nname: web-entry\ndescription: Web entry point\ntype: project\nrelatedFiles: [\"index.ts\"]\n---\n\nEntry exports v.\n"
  });
  assert.equal(createRes.ok, true);
  const createdRaw = fs.readFileSync(path.join(memRoot, "notes", "web-entry.md"), "utf8");
  const headSha = git("rev-parse", "--short", "HEAD");
  assert.match(createdRaw, new RegExp(`anchorCommit:\\s*${headSha}`));

  // 2) 在 monorepo 子目录修改 index.ts（未提交脏工作区），detectMemoryDrift 必须剥离 packages/web/ 前缀精准命中 drifted
  fs.writeFileSync(targetFile, "export const v = 2;\n");
  const driftRes = detectMemoryDrift([{ relatedFiles: ["index.ts"], anchorCommit: headSha }], subDir);
  assert.equal(driftRes[0].drift.status, "drifted");

  // 3) Dream 消费漂移并在 MEMORY.md 与报告中标出 driftedNotes
  const dreamRes = await runDreamCycle(memRoot, { cwd: subDir, force: true });
  assert.equal(dreamRes.ran, true);
  assert.equal(dreamRes.phases.consolidate.driftedNotes.length, 1);
  assert.equal(dreamRes.phases.consolidate.driftedNotes[0].status, "drifted");
  const memIndex = fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8");
  assert.match(memIndex, /\[drifted\]/);
});
