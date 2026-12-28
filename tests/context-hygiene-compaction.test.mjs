import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import contextHygieneExtension, {
  pruneOldCompactionOutputs,
  resolveSpillRelPath
} from "../.pi/extensions/context-hygiene.ts";
import equaxisGoalState from "../.pi/extensions/goal-state.ts";
import equaxisTaskTodos from "../.pi/extensions/task-todos.ts";
import {
  DEFAULT_IMAGE_TOTAL_BASE64_BYTES,
  clipLongLines,
  estimateMessagesPayloadBytes,
  inspectImageBlock,
  projectMultimodalContext,
  truncateToolCallArguments
} from "../src/context-hygiene-media.mjs";
import {
  buildWorkingStateCapsule,
  changeHygieneState,
  computeBranchTurnOffset,
  foldDiscarded,
  restoreHygieneState,
  stateType
} from "../src/context-hygiene-state.mjs";
import { BLIND_REVIEW, lockedCheck } from "../src/double-blind.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { createGoalStore } from "../src/goal-state.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-ctx-compact-home-");
});
test.after(async () => {
  await resetTelemetryHubs();
  await suiteHome?.restore();
});

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return dir;
}

function createFakePi() {
  const handlers = new Map();
  const tools = new Map();
  const entries = [];
  const eventListeners = new Map();
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => [],
    events: {
      on(name, fn) {
        if (!eventListeners.has(name)) eventListeners.set(name, new Set());
        eventListeners.get(name).add(fn);
        return () => eventListeners.get(name)?.delete(fn);
      },
      emit(name, payload) {
        for (const fn of [...(eventListeners.get(name) ?? [])]) fn(payload);
      }
    }
  };
  async function emit(eventName, event, ctx) {
    let last;
    for (const fn of handlers.get(eventName) ?? []) {
      last = await fn(event, ctx);
    }
    return last;
  }
  return { pi, handlers, tools, entries, eventListeners, emit };
}

function makeReadImagePair(id, filePath, base64Len, mimeType = "image/png") {
  const data = "A".repeat(base64Len);
  return [
    {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: filePath } }]
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [
        { type: "text", text: `Read image file [${mimeType}]` },
        { type: "image", data, mimeType }
      ]
    }
  ];
}

// ---------------------------------------------------------------------------
// 1. 多模态旧图投影淘汰 + 压缩摘要图片占位 & 巨型 toolCall 参数截断
// ---------------------------------------------------------------------------

test("Req 1A: projectMultimodalContext evicts stale turns and enforces 2.2 MiB base64 budget without mutating source", () => {
  const userImg = { type: "image", data: "U".repeat(50_000), mimeType: "image/jpeg" };
  const msgs = [
    { role: "user", content: [{ type: "text", text: "inspect screenshots" }, userImg] },
    ...makeReadImagePair("img-1", "assets\\shot1.png", 100_000, "image/png"),
    ...makeReadImagePair("img-2", "assets/shot2.png", 1_400_000, "image/png"),
    ...makeReadImagePair("img-3", "assets/shot3.png", 1_200_000, "image/webp")
  ];
  const snapshot = JSON.stringify(msgs);

  // 3 个工具回合：默认保留最近 2 回合 (img-2, img-3)，且默认总预算 2.2 MiB；
  // img-3 (1.2M) 保留；img-2 (1.4M) 加上 img-3 超 2.2 MiB -> 预算淘汰；img-1 超过 2 回合 -> 旧轮次淘汰
  const res = projectMultimodalContext(msgs);
  assert.equal(JSON.stringify(msgs), snapshot, "source messages must never be mutated");
  assert.equal(res.evictedCount, 2);
  assert.equal(res.keptImageCount, 1);
  assert.equal(res.keptImageBytes, 1_200_000);
  assert.ok(res.keptImageBytes <= DEFAULT_IMAGE_TOTAL_BASE64_BYTES);

  // 用户自身上传的图片必须原样保留
  assert.equal(res.messages[0].content[1].type, "image");
  assert.equal(res.messages[0].content[1].data.length, 50_000);

  // img-1：旧轮次淘汰，含规范化正斜杠路径、mime、bytes 与重 read 提示
  const img1Placeholder = res.messages[2].content[1];
  assert.equal(img1Placeholder.type, "text");
  assert.match(img1Placeholder.text, /path=assets\/shot1\.png/);
  assert.match(img1Placeholder.text, /mime=image\/png/);
  assert.match(img1Placeholder.text, /bytes=100000/);
  assert.match(img1Placeholder.text, /reason=stale_turn/);
  assert.match(img1Placeholder.text, /read\(\{ path: "assets\/shot1\.png" \}\)/);

  // img-2：在最近 2 回合内但超出 2.2 MiB 总预算被淘汰
  const img2Placeholder = res.messages[4].content[1];
  assert.equal(img2Placeholder.type, "text");
  assert.match(img2Placeholder.text, /path=assets\/shot2\.png/);
  assert.match(img2Placeholder.text, /reason=budget_exceeded/);

  // img-3：最新回合且在预算内，保留原图块
  assert.equal(res.messages[6].content[1].type, "image");
  assert.equal(res.messages[6].content[1].mimeType, "image/webp");

  // 追问同一张图（仅 2 个 user 回合且预算足够）不得误淘汰上一轮的图片
  const followupMsgs = [
    { role: "user", content: [{ type: "text", text: "open ui.png" }] },
    ...makeReadImagePair("f1", "ui.png", 50_000, "image/png"),
    { role: "assistant", content: [{ type: "text", text: "I see a red button" }] },
    { role: "user", content: [{ type: "text", text: "what color is its border?" }] }
  ];
  const followupRes = projectMultimodalContext(followupMsgs);
  assert.equal(followupRes.evictedCount, 0);
  assert.equal(followupRes.messages, followupMsgs, "unchanged projection must preserve input reference");
});

test("Req 1B: pruneOldCompactionOutputs strips all toolResult images and truncates giant toolCall.arguments in copies", () => {
  const hugeContent = "HEAD_MARKER_" + "x".repeat(25_000) + "_TAIL_MARKER";
  const hugeCmd = "echo START && " + "y".repeat(9_000) + " && echo END";
  const originalWriteCall = {
    type: "toolCall",
    id: "w1",
    name: "write",
    arguments: { path: "src/generated.ts", content: hugeContent }
  };
  const originalMultiEditCall = {
    type: "toolCall",
    id: "m1",
    name: "multi_edit",
    arguments: {
      files: [
        { path: "src/a.ts", edits: [{ oldText: "A".repeat(4000), newText: "B".repeat(4000) }] },
        { path: "src/b.ts", edits: [{ oldText: "old", newText: "new" }] }
      ]
    }
  };
  const originalBashCall = {
    type: "toolCall",
    id: "b1",
    name: "bash",
    arguments: { command: hugeCmd }
  };
  const originalImgResult = {
    role: "toolResult",
    toolCallId: "img-call",
    toolName: "read",
    content: [
      { type: "text", text: "A".repeat(40_000) },
      { type: "image", data: "Z".repeat(200_000), mimeType: "image/png" }
    ]
  };
  const prefixImgResult = {
    role: "toolResult",
    toolCallId: "prefix-img",
    toolName: "read",
    content: [{ type: "image", data: "P".repeat(120_000), mimeType: "image/jpeg" }]
  };

  // 即使只有 2 轮（< 6 轮 cutoff），摘要源中的图片和巨型 toolCall 参数也必须被安全裁剪
  const prep = {
    messagesToSummarize: [
      { role: "user", content: "edit files and inspect image" },
      { role: "assistant", content: [originalWriteCall, originalMultiEditCall, originalBashCall] },
      { role: "assistant", content: [{ type: "toolCall", id: "img-call", name: "read", arguments: { path: "docs/arch.png" } }] },
      originalImgResult
    ],
    turnPrefixMessages: [
      { role: "assistant", content: [{ type: "toolCall", id: "prefix-img", name: "read", arguments: { path: "docs/snap.jpg" } }] },
      prefixImgResult
    ]
  };

  const writeSnapshot = JSON.stringify(originalWriteCall);
  const imgSnapshot = JSON.stringify(originalImgResult);

  const res = pruneOldCompactionOutputs(prep, [], { keepRecentTurns: 6 });
  assert.ok(res.prunedImages >= 2, "must replace image blocks in both messagesToSummarize and turnPrefixMessages");
  assert.equal(res.prunedToolCalls, 3, "must truncate write, multi_edit, and bash oversized arguments");

  // 原对象绝不被就地篡改
  assert.equal(JSON.stringify(originalWriteCall), writeSnapshot);
  assert.equal(JSON.stringify(originalImgResult), imgSnapshot);

  // 截断后的 write 保留 path 及头尾标记，且总序列化长度受控
  const prunedWrite = prep.messagesToSummarize[1].content[0];
  assert.equal(prunedWrite.arguments.path, "src/generated.ts");
  assert.match(prunedWrite.arguments.content, /HEAD_MARKER_/);
  assert.match(prunedWrite.arguments.content, /_TAIL_MARKER/);
  assert.ok(JSON.stringify(prunedWrite.arguments).length <= 4000);

  // 截断后的 multi_edit 保留全部修改文件路径，确保 buildWorkingStateCapsule 不丢文件
  const prunedMulti = prep.messagesToSummarize[1].content[1];
  assert.deepEqual(prunedMulti.arguments.files.map((f) => f.path), ["src/a.ts", "src/b.ts"]);
  assert.ok(JSON.stringify(prunedMulti.arguments).length <= 4000);

  // 截断后的 bash 保留头尾命令
  const prunedBash = prep.messagesToSummarize[1].content[2];
  assert.match(prunedBash.arguments.command, /echo START/);
  assert.match(prunedBash.arguments.command, /echo END/);
  assert.ok(JSON.stringify(prunedBash.arguments).length <= 4000);

  // 两个 toolResult 中不再有任何 image 块，均被替换为带路径/mime/bytes 的轻量文本占位
  assert.equal(prep.messagesToSummarize[3].content.some((b) => b.type === "image"), false);
  assert.match(prep.messagesToSummarize[3].content[1].text, /path=docs\/arch\.png/);
  assert.match(prep.messagesToSummarize[3].content[1].text, /mime=image\/png/);

  assert.equal(prep.turnPrefixMessages[1].content.some((b) => b.type === "image"), false);
  assert.match(prep.turnPrefixMessages[1].content[0].text, /path=docs\/snap\.jpg/);
  assert.match(prep.turnPrefixMessages[1].content[0].text, /mime=image\/jpeg/);

  // 直接校验 truncateToolCallArguments 小参数返回 null 不做无谓拷贝
  assert.equal(truncateToolCallArguments("write", { path: "a.ts", content: "short" }), null);
});

// ---------------------------------------------------------------------------
// 2. buildWorkingStateCapsule 回补真实 Pi preparation.fileOps.edited 与活跃 Goal
// ---------------------------------------------------------------------------

test("Req 2: buildWorkingStateCapsule populates Pi fileOps.edited Set (without needing .modified) and reads active Goal", (t) => {
  const cwd = mkTempDir(t, "eq-capsule-fileops-");
  const goalStore = createGoalStore({ projectRoot: cwd });
  goalStore.activateGoal({ id: "g-ship", objective: "Stabilize compaction pipeline" });

  // 真实 Pi prepareCompaction 生成的 fileOps 仅有 { read, written, edited }，不存在 .modified
  const fileOps = { read: new Set(["src/multi.ts", "src/readonly.ts"]), written: new Set(["src/new.ts"]), edited: new Set() };

  const prep = {
    messagesToSummarize: [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "me1",
            name: "multi_edit",
            arguments: { files: [{ path: "src/multi.ts", edits: [] }, { path: "src/patch.ts", edits: [] }] }
          }
        ]
      }
    ],
    turnPrefixMessages: [],
    fileOps
  };

  const capsule = buildWorkingStateCapsule({ cwd, sessionId: "sess-ops", preparation: prep });
  assert.ok(capsule);
  assert.match(capsule.content, /src\/multi\.ts/);
  assert.match(capsule.content, /src\/patch\.ts/);
  assert.match(capsule.content, /Stabilize compaction pipeline/);

  assert.equal("modified" in fileOps, false);
  assert.equal(fileOps.edited.has("src/multi.ts"), true);
  assert.equal(fileOps.edited.has("src/patch.ts"), true);

  // 对齐 Pi compaction/utils.js computeFileLists 语义：modifiedFiles = edited ∪ written，readFiles = read \ modifiedFiles
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readOnly = [...fileOps.read].filter((f) => !modified.has(f)).sort();
  assert.deepEqual([...modified].sort(), ["src/multi.ts", "src/new.ts", "src/patch.ts"]);
  assert.deepEqual(readOnly, ["src/readonly.ts"]);
});

// ---------------------------------------------------------------------------
// 3. Mid-Turn 压缩复诵持久保活（task-todos + goal-state）与 goal-state 禁用工作区解绑
// ---------------------------------------------------------------------------

test("Req 3: task-todos keeps mid-turn recitation alive across context calls until before_agent_start", async (t) => {
  const cwd = mkTempDir(t, "eq-midturn-todos-");
  const { pi, tools, entries, emit } = createFakePi();
  equaxisTaskTodos(pi);
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "sess-todo-mid", getBranch: () => entries },
    ui: { setStatus() {}, notify() {} }
  };

  await emit("session_start", { reason: "new" }, ctx);
  await tools.get("todo_write").execute(
    "tc1",
    { objective: "Ship Wave 1", items: [{ id: "t1", title: "Fix compaction", status: "in_progress" }] },
    undefined,
    undefined,
    ctx
  );

  await emit("session_compact", {}, ctx);

  // 第 1 次与第 2 次 context 投影均应持续补注 <equaxis_active_tasks>
  const c1 = await emit("context", { messages: [{ role: "user", content: "step 1" }] }, ctx);
  assert.equal(c1?.messages?.length, 2);
  assert.equal(c1.messages[1].customType, "equaxis-todo-recitation");
  assert.match(c1.messages[1].content, /Fix compaction/);

  const c2 = await emit("context", { messages: [{ role: "user", content: "step 2" }] }, ctx);
  assert.equal(c2?.messages?.length, 2);
  assert.match(c2.messages[1].content, /Fix compaction/);

  // 重复传入已投影消息不叠加
  const dedup = await emit("context", { messages: c2.messages }, ctx);
  assert.equal(dedup, undefined);

  // 进入下一用户轮次 before_agent_start 后持久化接棒并清零
  const nextTurn = await emit("before_agent_start", { messageType: "user", prompt: "next" }, ctx);
  assert.equal(nextTurn?.message?.customType, "equaxis-todo-recitation");
  const c3 = await emit("context", { messages: [{ role: "user", content: "next" }] }, ctx);
  assert.equal(c3, undefined);
});

test("Req 3: goal-state projects <equaxis_active_goal> via context after mid-turn compact and unsubscribes listener on disabled workspace", async (t) => {
  const wsEnabled = mkTempDir(t, "eq-goal-on-");
  const wsDisabled = mkTempDir(t, "eq-goal-off-");
  fs.mkdirSync(path.join(wsDisabled, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(wsDisabled, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, goalState: { enabled: false } }),
    "utf8"
  );

  const goalStore = createGoalStore({ projectRoot: wsEnabled });
  goalStore.activateGoal({ id: "g1", objective: "Keep goal visible mid-turn" });
  goalStore.setGate("g1", "qa", { kind: "quality_gate", question: "Tests green?", status: "open" });

  const { pi, emit } = createFakePi();
  equaxisGoalState(pi);
  const ctxOn = { cwd: wsEnabled, sessionManager: { getSessionId: () => "s-goal" }, ui: { setStatus() {}, notify() {} } };
  const ctxOff = { cwd: wsDisabled, sessionManager: { getSessionId: () => "s-goal-off" }, ui: { setStatus() {}, notify() {} } };

  await emit("session_start", {}, ctxOn);
  const firstStart = await emit("before_agent_start", { messageType: "user", prompt: "go" }, ctxOn);
  assert.equal(firstStart?.message?.customType, "equaxis-active-goal");
  assert.match(firstStart.message.content, /Keep goal visible mid-turn/);

  // 常规步骤无须重复投影
  assert.equal(await emit("context", { messages: [{ role: "user", content: "go" }] }, ctxOn), undefined);

  // Mid-turn 压缩后通过 context 持续投影 <equaxis_active_goal>
  await emit("session_compact", {}, ctxOn);
  const g1 = await emit("context", { messages: [{ role: "user", content: "step 1" }] }, ctxOn);
  assert.equal(g1?.messages?.length, 2);
  assert.equal(g1.messages[1].customType, "equaxis-active-goal");
  assert.match(g1.messages[1].content, /<equaxis_active_goal>/);
  assert.match(g1.messages[1].content, /Open gates: qa \(quality_gate\)/);

  const g2 = await emit("context", { messages: [{ role: "user", content: "step 2" }] }, ctxOn);
  assert.equal(g2?.messages?.length, 2);
  assert.equal(await emit("context", { messages: g2.messages }, ctxOn), undefined, "must not stack duplicate goal blocks");

  // 下一用户轮次 before_agent_start 接棒清零
  const secondStart = await emit("before_agent_start", { messageType: "user", prompt: "next" }, ctxOn);
  assert.equal(secondStart?.message?.customType, "equaxis-active-goal");
  assert.equal(await emit("context", { messages: [{ role: "user", content: "next" }] }, ctxOn), undefined);

  // 切换到 goalState.enabled=false 工作区前必须解绑 subagent:settled，绝不跨工作区串写证据到 wsEnabled
  const evidenceBefore = createGoalStore({ projectRoot: wsEnabled }).status().active.evidenceCount;
  await emit("session_start", {}, ctxOff);
  pi.events.emit("subagent:settled", { id: "sub-1", label: "worker-x", status: "completed" });
  const evidenceAfter = createGoalStore({ projectRoot: wsEnabled }).status().active.evidenceCount;
  assert.equal(evidenceAfter, evidenceBefore, "switching to disabled workspace must unsubscribe previous subagent:settled listener");
});

// ---------------------------------------------------------------------------
// 4. context-hygiene.ts 溢写 4 项 Bug 回归
// ---------------------------------------------------------------------------

test("Req 4: spill fixes cross-drive relPath, forward-slash hint, omittedLines===0 slice hint, and session-prefixed filenames", async (t) => {
  // 4.1 跨盘符路径：Windows 上 D:\repo 与 C:\Users\...\a.log 的 path.relative 返回绝对路径，必须回退正斜杠 absPath
  if (process.platform === "win32") {
    const crossRel = resolveSpillRelPath("D:\\other-repo", "C:\\Users\\EDY\\tool-outputs\\s_1_call_1.log", "s_1_call_1.log");
    assert.equal(crossRel, "C:/Users/EDY/tool-outputs/s_1_call_1.log");
  }

  const cwd = mkTempDir(t, "eq-spill-fixes-");
  const { pi, emit } = createFakePi();
  contextHygieneExtension(pi);

  const ctxAlpha = {
    cwd,
    sessionManager: { getSessionId: () => "session-alpha-2026-12-15", getBranch: () => [] },
    ui: { setStatus() {}, notify() {} }
  };
  const ctxBeta = {
    cwd,
    sessionManager: { getSessionId: () => "session-beta-2026-12-15", getBranch: () => [] },
    ui: { setStatus() {}, notify() {} }
  };

  // 4.2 & 4.3: 10 行（3 < totalLines <= head+tail），每行 5000 字符 -> omittedLines === 0，
  // 绝不能提示 read({ offset: 1, limit: 200 }) 形成死循环，且提示中的路径必须使用正斜杠 /
  const tenLongLines = Array.from({ length: 10 }, (_, i) => `ROW_${i}_${"X".repeat(5000)}`).join("\n");
  const alphaRes = await emit(
    "tool_result",
    {
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: tenLongLines }],
      isError: false
    },
    ctxAlpha
  );
  assert.equal(alphaRes?.details?.contextHygieneSpilled, true);
  const alphaText = alphaRes.content[0].text;
  assert.doesNotMatch(alphaText, /read\(\{[\s\S]*offset:\s*1,\s*limit:\s*200/, "omittedLines===0 must not recommend read(offset:1,limit:200)");
  assert.match(alphaText, /bash 配合 node\/jq\/rg/);
  // 提示内双引号路径中不得包含 Windows 反斜杠
  const quotedHintPath = alphaText.match(/转储文件 "([^"]+)"/)?.[1] ?? "";
  assert.ok(quotedHintPath.length > 0);
  assert.equal(quotedHintPath.includes("\\"), false, "hint path must use forward slashes");

  // 4.4 多会话同 toolCallId="call_1" 不得互踩，文件名携带不同短 sessionId 前缀
  const betaPayload = Array.from({ length: 350 }, (_, i) => `BETA_LINE_${i + 1}`).join("\n");
  const betaRes = await emit(
    "tool_result",
    {
      toolCallId: "call_1",
      toolName: "bash",
      content: [{ type: "text", text: betaPayload }],
      isError: false
    },
    ctxBeta
  );
  assert.equal(betaRes?.details?.contextHygieneSpilled, true);
  assert.notEqual(alphaRes.details.spilledOutputPath, betaRes.details.spilledOutputPath);
  assert.equal(fs.readFileSync(alphaRes.details.spilledOutputPath, "utf8"), tenLongLines);
  assert.equal(fs.readFileSync(betaRes.details.spilledOutputPath, "utf8"), betaPayload);

  // 普通多行溢写的 read({ path: "..." }) 提示同样使用正斜杠
  const betaQuotedPath = betaRes.content[0].text.match(/read\(\{ path: "([^"]+)"/)?.[1] ?? "";
  assert.ok(betaQuotedPath.length > 0);
  assert.equal(betaQuotedPath.includes("\\"), false, "read continuation hint path must use forward slashes");
});

// ---------------------------------------------------------------------------
// 5. agent_before_settle 超时中止、无 ctx.signal 即时取消与 frozen 清理
// ---------------------------------------------------------------------------

test("Req 5: agent_settled & session_compact clear frozen, and activeReview aborts on timeout or input even when ctx.signal is undefined", async (t) => {
  const cwd = mkTempDir(t, "eq-settle-cancel-");
  const check = lockedCheck({
    runner: "node",
    case: "demo",
    test: 'import {test} from "node:test"; test("ok", () => {});'
  });
  assert.ok(check);

  // 5.1 frozen 在 agent_settled 与 session_compact 后必须被清除
  {
    const { pi, emit } = createFakePi();
    contextHygieneExtension(pi, {
      reviewRepairFn: async () => ({
        customType: BLIND_REVIEW,
        display: false,
        content: "blind check",
        details: { check, reviews: [] }
      })
    });
    const ctx = { cwd, sessionManager: { getSessionId: () => "s-frz", getBranch: () => [] }, ui: { setStatus() {}, notify() {} } };
    await emit("session_start", {}, ctx);
    const settled = await emit("agent_before_settle", { outcome: "completed", entries: [] }, ctx);
    assert.equal(settled?.continue, true);

    const blocked = await emit("tool_call", { toolCallId: "x1", toolName: "edit", input: { path: "a.ts" } }, ctx);
    assert.equal(blocked?.block, true, "frozen must block unrelated edits during verification");

    // agent_settled 强制清理 frozen
    await emit("agent_settled", { aborted: true }, ctx);
    const allowedAfterSettled = await emit("tool_call", { toolCallId: "x2", toolName: "edit", input: { path: "a.ts" } }, ctx);
    assert.equal(allowedAfterSettled, undefined, "agent_settled must clear frozen");

    // 再次进入 frozen，session_compact 也必须强制清理 frozen
    await emit("agent_before_settle", { outcome: "completed", entries: [] }, ctx);
    assert.equal((await emit("tool_call", { toolCallId: "x3", toolName: "edit", input: { path: "a.ts" } }, ctx))?.block, true);
    await emit("session_compact", {}, ctx);
    assert.equal(await emit("tool_call", { toolCallId: "x4", toolName: "edit", input: { path: "a.ts" } }, ctx), undefined);
  }

  // 5.2 Pi SDK 中 ctx.signal === undefined 且审查挂起时：安全超时立即中止，不挂载 frozen
  {
    let receivedSignal = null;
    const { pi, emit } = createFakePi();
    contextHygieneExtension(pi, {
      reviewTimeoutMs: 60,
      reviewRepairFn: async (_event, _ctx, signal) => {
        receivedSignal = signal;
        return await new Promise((resolve) => {
          setTimeout(() => resolve({ customType: BLIND_REVIEW, display: false, content: "late", details: { check } }), 5_000).unref();
        });
      }
    });
    const ctx = { cwd, signal: undefined, sessionManager: { getSessionId: () => "s-timeout", getBranch: () => [] }, ui: { setStatus() {}, notify() {} } };
    await emit("session_start", {}, ctx);
    const t0 = Date.now();
    const res = await emit("agent_before_settle", { outcome: "completed", entries: [] }, ctx);
    const elapsed = Date.now() - t0;
    assert.equal(res, undefined);
    assert.ok(elapsed < 1000, `expected review timeout abort quickly, took ${elapsed}ms`);
    assert.equal(receivedSignal?.aborted, true);
    assert.equal(await emit("tool_call", { toolCallId: "x5", toolName: "edit", input: { path: "a.ts" } }, ctx), undefined);
  }

  // 5.3 input / agent_settled / session_shutdown 在 ctx.signal === undefined 时立即打断在途审查
  {
    let reviewSignal = null;
    const { pi, emit } = createFakePi();
    contextHygieneExtension(pi, {
      reviewTimeoutMs: 10_000,
      reviewRepairFn: async (_event, _ctx, signal) => {
        reviewSignal = signal;
        return await new Promise(() => {});
      }
    });
    const ctx = { cwd, signal: undefined, sessionManager: { getSessionId: () => "s-abort", getBranch: () => [] }, ui: { setStatus() {}, notify() {} } };
    await emit("session_start", {}, ctx);
    const pending = emit("agent_before_settle", { outcome: "completed", entries: [] }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reviewSignal?.aborted, false);
    const t0 = Date.now();
    await emit("input", {}, ctx);
    const out = await pending;
    assert.equal(out, undefined);
    assert.equal(reviewSignal?.aborted, true);
    assert.ok(Date.now() - t0 < 500, "input must cancel activeReview immediately");
  }
});

// ---------------------------------------------------------------------------
// 6. equaxis.json 压缩字节安全预算监控与保护性触发
// ---------------------------------------------------------------------------

test("Req 6: monitors projected payload bytes after media eviction, warns in UI/trace, and triggers safe ctx.compact when idle", async (t) => {
  const cwd = mkTempDir(t, "eq-budget-compact-");
  const { pi, emit } = createFakePi();
  contextHygieneExtension(pi, {
    maxProjectedPayloadBytes: 4096,
    safeCompactCooldownMs: 60_000
  });

  const notices = [];
  const compactCalls = [];
  let idle = false;
  const ctx = {
    cwd,
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ percent: 45, tokens: 45_000, contextWindow: 100_000 }),
    compact: (opts) => {
      compactCalls.push(opts);
      opts?.onComplete?.({ summary: "ok" });
    },
    sessionManager: { getSessionId: () => "s-budget", getBranch: () => [] },
    ui: {
      setStatus() {},
      notify(msg, level) { notices.push({ msg, level }); }
    }
  };

  await emit("session_start", {}, ctx);
  const bigMessages = [
    { role: "user", content: [{ type: "text", text: "M".repeat(6000) }] }
  ];
  assert.ok(estimateMessagesPayloadBytes(bigMessages) > 4096);

  // context 钩子监测超安全字节预算：记录告警与温和提示，不直接中途 abort
  await emit("context", { messages: bigMessages }, ctx);
  assert.equal(compactCalls.length, 0, "must not call ctx.compact during context hook");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");

  // turn_end 时若仍在活跃工具循环 (isIdle=false) 不中断当前回合
  await emit("turn_end", { toolResults: [{ role: "toolResult" }] }, ctx);
  assert.equal(compactCalls.length, 0, "must not abort active mid-turn loop via ctx.compact while !isIdle()");

  // agent_settled 空闲收口时安全触发 ctx.compact 一次，冷却期内不重复触发
  idle = true;
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(compactCalls.length, 1);

  await emit("context", { messages: bigMessages }, ctx);
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(compactCalls.length, 1, "cooldown must prevent repeated auto-compact loops");

  // 若工作区 equaxis.json 关闭 compaction.enabled=false，绝不调用 ctx.compact
  const cwdOff = mkTempDir(t, "eq-budget-off-");
  fs.mkdirSync(path.join(cwdOff, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(cwdOff, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, compaction: { enabled: false, strategy: "off" } }),
    "utf8"
  );
  const compactOffCalls = [];
  const ctxOff = {
    ...ctx,
    cwd: cwdOff,
    isIdle: () => true,
    compact: (opts) => compactOffCalls.push(opts)
  };
  const fake2 = createFakePi();
  contextHygieneExtension(fake2.pi, { maxProjectedPayloadBytes: 4096, safeCompactCooldownMs: 0 });
  await fake2.emit("session_start", {}, ctxOff);
  await fake2.emit("context", { messages: bigMessages }, ctxOff);
  await fake2.emit("agent_settled", { aborted: false }, ctxOff);
  assert.equal(compactOffCalls.length, 0, "disabled compaction in equaxis.json must not call ctx.compact");
});

test("All four modified extensions load cleanly via real Pi discoverAndLoadExtensions and stay <= 800 lines", async (t) => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const ws = mkTempDir(t, "eq-ext-load-");
  const relPaths = [
    ".pi/extensions/context-hygiene.ts",
    ".pi/extensions/goal-state.ts",
    ".pi/extensions/task-todos.ts",
    ".pi/extensions/memory.ts"
  ];
  for (const rel of relPaths) {
    const count = fs.readFileSync(path.join(repoRoot, rel), "utf8").split(/\r?\n/).length;
    assert.ok(count <= 800, `${rel} must be <= 800 lines (got ${count})`);
  }
  const loaded = await discoverAndLoadExtensions(
    relPaths.map((rel) => path.join(repoRoot, rel)),
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 4);
});

test("buildWorkingStateCapsule truncates multibyte CJK and emoji text strictly by UTF-8 byte budget", (t) => {
  const cwd = mkTempDir(t, "eq-capsule-utf8-");
  const store = createGoalStore({ projectRoot: cwd });
  store.activateGoal({ id: "g-utf8", objective: "中文目标🚀".repeat(200) });
  const capsule = buildWorkingStateCapsule({
    cwd,
    maxBytes: 256
  });
  assert.ok(capsule);
  const inner = capsule.content
    .replace(/^<equaxis_working_state_capsule>\n/, "")
    .replace(/\n<\/equaxis_working_state_capsule>$/, "");
  assert.ok(Buffer.byteLength(inner, "utf8") <= 256, `expected <= 256 UTF-8 bytes, got ${Buffer.byteLength(inner, "utf8")}`);
  assert.match(inner, /\[capsule truncated to budget\]$/);
  // 确保不含孤立 UTF-16 高/低代理项
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(inner), false);
});

test("Real Pi 1.8.0 AgentSession.compact clamps thinkingLevel=max/xhigh during summarization and restores on success, failure, abort, and cancel", async (t) => {
  const {
    SessionManager,
    SettingsManager,
    createAgentSessionFromServices,
    createAgentSessionServices
  } = await import("@earendil-works/pi-coding-agent");

  const repoRoot = path.resolve(import.meta.dirname, "..");
  const ws = mkTempDir(t, "eq-compact-thinking-");
  const agentDir = path.join(ws, ".agent");

  const createSessionWithModel = async (model, extraExtPaths = []) => {
    const sm = SettingsManager.inMemory(
      { quietStartup: true, compaction: { enabled: true, keepRecentTokens: 100, reserveTokens: 1000 } },
      { projectTrusted: false }
    );
    const services = await createAgentSessionServices({
      cwd: ws,
      agentDir,
      settingsManager: sm,
      modelRuntimeSignal: AbortSignal.timeout(5000),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: [
          path.join(repoRoot, ".pi", "extensions", "context-hygiene.ts"),
          ...extraExtPaths
        ]
      }
    });
    const sessMgr = SessionManager.inMemory(ws);
    const { session } = await createAgentSessionFromServices({ services, sessionManager: sessMgr });
    await session.bindExtensions({ mode: "rpc" });
    session.agent.state.model = model;
    for (let i = 0; i < 6; i += 1) {
      sessMgr.appendMessage({ role: "user", content: [{ type: "text", text: `Turn ${i}: ` + "x".repeat(400) }], timestamp: Date.now() + i * 2 });
      sessMgr.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: `Reply ${i}: ` + "y".repeat(400) }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now() + i * 2 + 1
      });
    }
    return { session, services, sessMgr };
  };

  const solModel = {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    api: "openai-responses",
    provider: "openai-inprior",
    baseUrl: "http://127.0.0.1:1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 128000,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" }
  };

  // 1) Success path: max -> clamped to medium during summarization -> restored to max
  {
    const { session, services } = await createSessionWithModel(solModel);
    try {
      session.setThinkingLevel("max");
      assert.equal(session.thinkingLevel, "max");
      const seenReasoning = [];
      session.agent.streamFunction = async (_model, _context, options) => {
        seenReasoning.push(options?.reasoning);
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "## Goal\nTest\n## Constraints & Preferences\n- (none)\n## Progress\n### Done\n- [x] ok\n### In Progress\n- [ ] none\n### Blocked\n- none\n## Key Decisions\n- none\n## Next Steps\n1. done\n## Critical Context\n- none" }],
            api: solModel.api,
            provider: solModel.provider,
            model: solModel.id,
            usage: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now()
          })
        };
      };
      await session.compact("test success");
      assert.ok(seenReasoning.length >= 1);
      assert.ok(seenReasoning.every((r) => r === "medium"), `expected compaction reasoning="medium", got ${JSON.stringify(seenReasoning)}`);
      assert.equal(session.thinkingLevel, "max", "thinkingLevel must be restored to max after compaction completes");
    } finally {
      await session.dispose();
      await services.modelRuntime.dispose?.();
    }
  }

  // 2) Failure & Abort paths: error or abortCompaction must restore thinkingLevel=max
  {
    const { session, services } = await createSessionWithModel(solModel);
    try {
      session.setThinkingLevel("max");
      session.agent.streamFunction = async () => ({
        result: async () => ({
          role: "assistant",
          content: [],
          api: solModel.api,
          provider: solModel.provider,
          model: solModel.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: "upstream gateway 502",
          timestamp: Date.now()
        })
      });
      await assert.rejects(() => session.compact("test error"), /502|failed/i);
      assert.equal(session.thinkingLevel, "max", "thinkingLevel must be restored after compaction error");

      session.setThinkingLevel("xhigh");
      session.agent.streamFunction = async (_m, _c, opts) => ({
        result: () => new Promise((_resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (opts?.signal?.aborted) onAbort();
          else opts?.signal?.addEventListener("abort", onAbort, { once: true });
        })
      });
      const p = session.compact("test abort");
      setTimeout(() => session.abortCompaction(), 25);
      await assert.rejects(() => p, /abort|cancel/i);
      assert.equal(session.thinkingLevel, "xhigh", "thinkingLevel must be restored after compaction abort");
    } finally {
      await session.dispose();
      await services.modelRuntime.dispose?.();
    }
  }

  // 2b) Extension cancel path: a later session_before_compact returning { cancel: true } must also restore thinkingLevel=max
  {
    const cancelExtPath = path.join(ws, "cancel-compact-ext.ts");
    fs.writeFileSync(
      cancelExtPath,
      'export default function(pi: any) { pi.on("session_before_compact", () => ({ cancel: true })); }\n',
      "utf8"
    );
    const { session, services } = await createSessionWithModel(solModel, [cancelExtPath]);
    try {
      session.setThinkingLevel("max");
      await assert.rejects(() => session.compact("test cancel"), /cancel/i);
      assert.equal(session.thinkingLevel, "max", "thinkingLevel must be restored when a later extension cancels compaction");
    } finally {
      await session.dispose();
      await services.modelRuntime.dispose?.();
    }
  }

  // 3) Model with medium: null must clamp max -> low (not stay on max)
  {
    const noMediumModel = {
      ...solModel,
      id: "custom-no-medium",
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" }
    };
    const { session, services } = await createSessionWithModel(noMediumModel);
    try {
      session.setThinkingLevel("max");
      const seenReasoning = [];
      session.agent.streamFunction = async (_model, _context, options) => {
        seenReasoning.push(options?.reasoning);
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "## Goal\nOK" }],
            api: noMediumModel.api,
            provider: noMediumModel.provider,
            model: noMediumModel.id,
            usage: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now()
          })
        };
      };
      await session.compact("test no medium");
      assert.ok(seenReasoning.every((r) => r === "low"), `expected reasoning="low" when medium=null, got ${JSON.stringify(seenReasoning)}`);
      assert.equal(session.thinkingLevel, "max");
    } finally {
      await session.dispose();
      await services.modelRuntime.dispose?.();
    }
  }
});

test("Redline #15 & boundaries: user/custom images pruned in compaction, user image bytes budgeted in context, truncateToolCallArguments strictly caps maxChars, and zero lone UTF-16 surrogates", () => {
  const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  // 1) Compaction must strip user and custom base64 image blocks (4 MiB gateway limit repro)
  const userImgPrep = {
    messagesToSummarize: [
      {
        role: "user",
        content: [
          { type: "text", text: "see screenshots" },
          { type: "image", data: "A".repeat(2_000_000), mimeType: "image/png" },
          { type: "image_url", image_url: "data:image/jpeg;base64," + "B".repeat(2_000_000) }
        ]
      }
    ],
    turnPrefixMessages: [
      {
        role: "custom",
        customType: "custom-shot",
        content: [{ type: "image", data: "C".repeat(500_000), mimeType: "image/webp" }]
      }
    ]
  };
  const origSnapshot = JSON.stringify(userImgPrep.messagesToSummarize[0]);
  const pruned = pruneOldCompactionOutputs(userImgPrep, []);
  assert.equal(pruned.prunedImages, 3, "must prune user and custom image blocks in compaction preparation");
  assert.equal(userImgPrep.messagesToSummarize[0].content.some((b) => b.type === "image" || b.type === "image_url"), false);
  assert.equal(userImgPrep.turnPrefixMessages[0].content.some((b) => b.type === "image"), false);
  assert.ok(estimateMessagesPayloadBytes(userImgPrep.messagesToSummarize) < 10_000);
  assert.equal(origSnapshot.length > 4_000_000, true);

  // inspectImageBlock handles shorthand string image_url
  const strImgInfo = inspectImageBlock({ type: "image_url", image_url: "data:image/png;base64,ABCDEFGH" });
  assert.deepEqual(strImgInfo, { mimeType: "image/png", base64Bytes: 8 });

  // 2) projectMultimodalContext counts user image bytes toward total 2.2 MiB budget when deciding toolResult image eviction
  const nearLimitMsgs = [
    { role: "user", content: [{ type: "text", text: "compare with screenshot" }, { type: "image", data: "U".repeat(2_000_000), mimeType: "image/png" }] },
    ...makeReadImagePair("t-img-1", "out/rendered.png", 1_800_000, "image/png")
  ];
  const proj = projectMultimodalContext(nearLimitMsgs);
  assert.equal(proj.evictedCount, 1, "toolResult 1.8 MiB image must be evicted when combined with 2.0 MiB user image exceeds 2.2 MiB budget");
  assert.equal(proj.messages[0].content[1].type, "image", "user image remains intact");
  assert.equal(proj.messages[2].content[1].type, "text");
  assert.match(proj.messages[2].content[1].text, /reason=budget_exceeded/);

  // 3) truncateToolCallArguments strictly respects maxChars even for giant paths/files/expectedHashes/deep nesting
  const giantPaths = truncateToolCallArguments(
    "multi_edit",
    { paths: ["a".repeat(50_000)], files: [{ path: "b".repeat(50_000), edits: [{ oldText: "x", newText: "y" }] }] },
    4000
  );
  assert.ok(giantPaths && giantPaths.truncated);
  assert.ok(JSON.stringify(giantPaths.arguments).length <= 4000, `expected <= 4000 chars, got ${giantPaths.finalChars}`);

  const manyFiles = truncateToolCallArguments(
    "multi_edit",
    { files: Array.from({ length: 300 }, (_, i) => ({ path: `src/module_${i}/component_${i}.ts`, edits: [{ oldText: "a", newText: "b" }] })) },
    4000
  );
  assert.ok(manyFiles && manyFiles.truncated);
  assert.ok(JSON.stringify(manyFiles.arguments).length <= 4000, `expected <= 4000 chars for 300 files, got ${manyFiles.finalChars}`);

  const deepNested = truncateToolCallArguments(
    "custom",
    { l1: { l2: { l3: { l4: { l5: "z".repeat(20_000) } } } } },
    1200
  );
  assert.ok(deepNested && deepNested.truncated);
  assert.ok(JSON.stringify(deepNested.arguments).length <= 1200, `expected <= 1200 chars for deep object, got ${deepNested.finalChars}`);

  // 4) Zero lone UTF-16 surrogates from clipLongLines and truncateToolCallArguments
  const clipped = clipLongLines(["a".repeat(511) + "🚀" + "z".repeat(20)], 512)[0];
  assert.equal(LONE_SURROGATE_RE.test(clipped), false, "clipLongLines must never emit lone UTF-16 surrogates");

  const truncatedStr = truncateToolCallArguments(
    "bash",
    "a".repeat(549) + "🚀" + "b".repeat(5000) + "🚀" + "c".repeat(299),
    1000
  );
  assert.equal(LONE_SURROGATE_RE.test(String(truncatedStr.arguments)), false, "truncateHeadTailText must never emit lone UTF-16 surrogates");

  // Heavy JSON-escaping string (every quote doubles in JSON) must still respect maxChars
  const escapedStr = truncateToolCallArguments("bash", '"'.repeat(5000), 200);
  assert.ok(escapedStr && escapedStr.truncated);
  assert.ok(JSON.stringify(escapedStr.arguments).length <= 200, `expected <= 200 escaped JSON chars, got ${escapedStr.finalChars}`);

  // Null-prototype objects with BigInt / circular refs / throwing toJSON must never crash or underestimate size
  const nullProtoBigInt = Object.create(null);
  nullProtoBigInt.pad = "x".repeat(5000);
  nullProtoBigInt.n = 1n;
  const truncatedNullProto = truncateToolCallArguments("edit", nullProtoBigInt, 300);
  assert.ok(truncatedNullProto && truncatedNullProto.truncated);
  assert.ok(truncatedNullProto.finalChars <= 300, `expected <= 300 chars for null-proto BigInt, got ${truncatedNullProto.finalChars}`);
  assert.ok(
    estimateMessagesPayloadBytes([{ role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: nullProtoBigInt }] }]) >= 5000,
    "estimateMessagesPayloadBytes must not crash or underestimate null-proto BigInt payloads"
  );

  const nullProtoCyclic = Object.create(null);
  nullProtoCyclic.self = nullProtoCyclic;
  nullProtoCyclic.pad = "y".repeat(5000);
  const truncatedCyclic = truncateToolCallArguments("edit", nullProtoCyclic, 300);
  assert.ok(truncatedCyclic && truncatedCyclic.truncated);
  assert.ok(truncatedCyclic.finalChars <= 300, `expected <= 300 chars for null-proto cyclic, got ${truncatedCyclic.finalChars}`);
  assert.ok(
    estimateMessagesPayloadBytes([{ role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: nullProtoCyclic }] }]) >= 5000,
    "estimateMessagesPayloadBytes must not crash or underestimate null-proto cyclic payloads"
  );

  const throwingNullProto = Object.create(null);
  Object.defineProperty(throwingNullProto, "toJSON", { value() { throw new Error("boom"); } });
  assert.doesNotThrow(() =>
    estimateMessagesPayloadBytes([{ role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: throwingNullProto }] }])
  );
});

test("Compaction ordering, split-turn offset/attachment, failed-compaction isolation, resume recite, stale budget reset, and spill I/O fallback", async (t) => {
  const cwd = mkTempDir(t, "eq-compact-integrity-");

  // 1) Split-turn computeBranchTurnOffset falls back to turnPrefixMessages when messagesToSummarize is empty
  const u1 = { role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: 100 };
  const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: 200 };
  const a2 = { role: "assistant", content: [{ type: "text", text: "dead end" }], timestamp: 201 };
  const branchEntries = [
    { id: "e1", type: "message", message: u1 },
    { id: "e2", type: "message", message: u2 },
    { id: "e3", type: "message", message: a2 }
  ];
  const splitOffset = computeBranchTurnOffset(branchEntries, [], [u2, a2]);
  assert.equal(splitOffset, 1, "split-turn offset must count prior user turns before turnPrefixMessages[0]");
  let hygieneState = changeHygieneState(restoreHygieneState([]), {
    action: "discard",
    label: "dead",
    conclusion: "skip approach B",
    turnRange: [2, 2]
  });
  const splitPrep = { isSplitTurn: true, messagesToSummarize: [], turnPrefixMessages: [u2, a2] };
  assert.equal(foldDiscarded(splitPrep, hygieneState, { turnOffset: splitOffset }), 1);

  // 2) session_before_compact extracts all 35 multi_edit files into fileOps.edited BEFORE truncating toolCall args,
  //    attaches capsule/directives to turnPrefixMessages on empty-history split-turn, and does not corrupt lastCapsuleContent on failure
  const { pi, tools, entries, emit } = createFakePi();
  let compactCalls = 0;
  const ctx = {
    cwd,
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ percent: 20, tokens: 20_000, contextWindow: 100_000 }),
    compact: (opts) => { compactCalls += 1; opts?.onComplete?.({ summary: "ok" }); },
    sessionManager: { getSessionId: () => "sess-integrity", getBranch: () => entries },
    ui: { setStatus() {}, notify() {} }
  };
  contextHygieneExtension(pi, { maxProjectedPayloadBytes: 2048, safeCompactCooldownMs: 0 });
  await emit("session_start", { reason: "new" }, ctx);
  await tools.get("context_pin").execute("pin1", { action: "add", text: "Preserve API contract", priority: "critical" }, undefined, undefined, ctx);

  const manyFilesPrep = {
    isSplitTurn: true,
    messagesToSummarize: [],
    turnPrefixMessages: [
      { role: "user", content: [{ type: "text", text: "batch edit" }] },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "me-35",
            name: "multi_edit",
            arguments: {
              files: Array.from({ length: 35 }, (_, i) => ({
                path: `src/file_${String(i + 1).padStart(2, "0")}.ts`,
                edits: [{ oldText: "A".repeat(400), newText: "B".repeat(400) }]
              }))
            }
          }
        ]
      }
    ],
    fileOps: { read: new Set(), written: new Set(), edited: new Set() }
  };

  await emit("session_before_compact", { preparation: manyFilesPrep, branchEntries: [] }, ctx);
  assert.equal(manyFilesPrep.fileOps.edited.has("src/file_35.ts"), true, "all 35 multi_edit files must be captured in fileOps.edited before argument truncation");
  assert.equal(manyFilesPrep.messagesToSummarize.length, 0, "empty-history split-turn must not populate messagesToSummarize and trigger extra LLM call");
  assert.ok(
    manyFilesPrep.turnPrefixMessages.some((m) => m?.customType === "equaxis-working-state-capsule"),
    "capsule must attach to turnPrefixMessages on empty-history split-turn"
  );

  // If compaction fails (session_compact_failed), capsule must NOT be promoted into recite state
  await emit("session_compact_failed", { reason: "manual", aborted: false, errorMessage: "network error" }, ctx);
  const afterFail = await emit("context", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, ctx);
  assert.equal(afterFail, undefined, "failed compaction must not arm mid-turn recite");

  // 3) Resume / session_tree immediately after a compaction entry must re-arm recite so pinned context is not lost
  entries.push({ type: "compaction", id: "cmp-1", summary: "compacted summary" });
  await emit("session_tree", {}, ctx);
  const resumedStart = await emit("before_agent_start", { messageType: "user", prompt: "continue" }, ctx);
  assert.equal(resumedStart?.message?.customType, "equaxis-compaction-directives");
  assert.match(resumedStart.message.content, /Preserve API contract/);

  // 4) Stale pendingSafeCompact must clear when payload drops back below budget
  await emit("context", { messages: [{ role: "user", content: [{ type: "text", text: "M".repeat(3000) }] }] }, ctx);
  await emit("context", { messages: [{ role: "user", content: [{ type: "text", text: "small" }] }] }, ctx);
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(compactCalls, 0, "stale pendingSafeCompact must clear once projected bytes drop under budget");

  // 5) Disk spill write failure (e.g. unwritable path containing $& / $' / $$) must degrade cleanly without
  //    JS String.replace dollar-pattern expansion or clobbering matching text inside headLines
  const prevHome = process.env.EQUAXIS_HOME;
  const blockedHome = path.join(cwd, "blocked-$&-$'-$$-home-file");
  fs.writeFileSync(blockedHome, "cannot-mkdir", "utf8");
  process.env.EQUAXIS_HOME = blockedHome;
  try {
    const decoyHead = "完整原文已转储至:\n完整路径: /decoy/head.log\n相对路径: decoy.log\n[提示：head-decoy]";
    const bigLines = [decoyHead, ...Array.from({ length: 400 }, (_, i) => `LINE_${i + 1}_${"Z".repeat(120)}`)].join("\n");
    const spillRes = await emit(
      "tool_result",
      {
        toolCallId: "spill-io-fail",
        toolName: "bash",
        content: [{ type: "text", text: bigLines }],
        isError: false
      },
      ctx
    );
    const fallbackText = spillRes?.content?.[0]?.text ?? "";
    assert.ok(fallbackText, "must still return bounded preview when disk spill fails");
    assert.ok(fallbackText.length < bigLines.length * 0.5, "fallback preview must remain bounded");
    assert.equal(spillRes.details?.spilledOutputPath, undefined, "must not claim spilledOutputPath when write failed");
    const hygieneNoticeLine = fallbackText.split("\n").find((l) => l.includes("[context-hygiene] 工具输出超限"));
    assert.ok(hygieneNoticeLine, "must contain context-hygiene overflow notice");
    assert.match(hygieneNoticeLine, /完整原文转储失败/);
    assert.equal(hygieneNoticeLine.includes("完整原文已转储至"), false, "must not expand $& and splice spilled path notice back in");
    assert.equal(hygieneNoticeLine.includes("$&"), true, "must preserve literal $& from error path verbatim");
    assert.equal(fallbackText.includes("完整路径: /decoy/head.log"), true, "headLines content must not be rewritten by notice fallback");
  } finally {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  }
});
