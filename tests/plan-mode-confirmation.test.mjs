import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  PLAN_MODE_SYSTEM_CONSTRAINT,
  buildPlanModeSystemConstraint,
  extractPlanConfirmationContextFromMessages,
  hasPlanOrChangeIntent,
  hasStructuredImplementationPlan,
  isReadOnlyQuestionPrompt,
  shouldRequestPlanConfirmation,
  stripPlanModePromptWrapper
} from "#protocol/plan-mode";
import { handlePlanModeAgentEnd } from "../src/harness/permission-cli.mjs";
import { buildMessageEndEventPayload } from "../src/hub-daemon/pi-rpc-backend-helpers.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";

function createFakeChildProcess(onCommand) {
  const child = new EventEmitter();
  child.pid = 777001;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  let buf = "";
  child.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        onCommand(JSON.parse(line), child);
      }
      nl = buf.indexOf("\n");
    }
  });
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", 0, null));
    return true;
  };
  return child;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

test("OBS-002 #protocol/plan-mode: 系统约束明确区分纯只读问答与实施规划", () => {
  assert.match(PLAN_MODE_SYSTEM_CONSTRAINT, /<equaxis_plan_mode>/);
  assert.match(PLAN_MODE_SYSTEM_CONSTRAINT, /<\/equaxis_plan_mode>/);
  assert.match(PLAN_MODE_SYSTEM_CONSTRAINT, /strict read-only/i);
  assert.match(PLAN_MODE_SYSTEM_CONSTRAINT, /Do NOT fabricate an implementation plan/i);
  assert.match(PLAN_MODE_SYSTEM_CONSTRAINT, /todo_write/);

  const withoutTodo = buildPlanModeSystemConstraint({ includeTodoHint: false });
  assert.doesNotMatch(withoutTodo, /todo_write/);
  assert.match(withoutTodo, /Do NOT fabricate an implementation plan/i);
});

test("OBS-002 #protocol/plan-mode: 纯只读问答不触发计划确认（中英文、代码块标识符、ACP 包装与边界输入）", () => {
  const readOnlyCases = [
    {
      userPrompt: "What does `src/runtime-profiles.mjs` do?",
      assistantText: "It defines the raw, minimal, and full profiles and merges slim extension presets."
    },
    {
      userPrompt: "Explain how `deleteSession` and `planRefactor` interact in hub-daemon.",
      assistantText: "`deleteSession` removes state from the registry while `planRefactor` is a test helper."
    },
    {
      userPrompt: "这个模块是怎么实现的？",
      assistantText: "它通过三层配置合并（默认、全局、项目）并在加载后做 schema 校验。"
    },
    {
      userPrompt: "这段代码为什么要重构权限判定？",
      assistantText: "因为原先桌面端与 CLI 各维护了一份规则表，合并到 #protocol/permission 后避免了漂移。"
    },
    {
      userPrompt: "帮我看看最近修改了哪些文件",
      assistantText: "当前工作区主要改动了 `packages/protocol/plan-mode.mjs` 与 `src/runtime-profiles.mjs`。"
    },
    {
      userPrompt: "在 src/config/defaults.mjs 里是怎么实现的？",
      assistantText: "默认配置在 `DEFAULT_EQUAXIS_CONFIG` 中声明，所有配置节均为冻结或校验后的基准值。"
    },
    {
      userPrompt: `${PLAN_MODE_SYSTEM_CONSTRAINT}\n\nUser request:\nExplain how warm-pool.mjs caches standby sessions`,
      assistantText: "Warm pool keeps idle Pi RPC processes keyed by cwd, env, and extension config fingerprint."
    },
    {
      userPrompt: "git status 当前状态是什么？",
      assistantText: "当前分支位于 `main`，没有未提交改动。"
    }
  ];

  for (const c of readOnlyCases) {
    assert.equal(
      shouldRequestPlanConfirmation({
        userPrompt: c.userPrompt,
        assistantText: c.assistantText,
        hasTodoPlan: false,
        aborted: false
      }),
      false,
      `expected read-only Q&A to skip confirmation: ${c.userPrompt}`
    );
    assert.equal(hasPlanOrChangeIntent(c.userPrompt), false, `unexpected change intent: ${c.userPrompt}`);
    assert.equal(isReadOnlyQuestionPrompt(c.userPrompt), true, `expected read-only question: ${c.userPrompt}`);
  }

  // stripPlanModePromptWrapper 正确剥离控制标签与 User request: 前缀
  assert.equal(
    stripPlanModePromptWrapper(`${PLAN_MODE_SYSTEM_CONSTRAINT}\n\nUser request:\nWhy is slim false by default?`),
    "Why is slim false by default?"
  );

  // 空回复、中止与异常输入一律安全返回 false
  assert.equal(shouldRequestPlanConfirmation(null), false);
  assert.equal(shouldRequestPlanConfirmation(undefined), false);
  assert.equal(shouldRequestPlanConfirmation({ userPrompt: 123, assistantText: { text: "x" } }), false);
  assert.equal(
    shouldRequestPlanConfirmation({
      userPrompt: "Plan changes to src/a.mjs",
      assistantText: "   \n  ",
      hasTodoPlan: true
    }),
    false
  );
  assert.equal(
    shouldRequestPlanConfirmation({
      userPrompt: "Plan changes to src/a.mjs",
      assistantText: "## Implementation Plan\n1. Edit `src/a.mjs`",
      hasTodoPlan: true,
      aborted: true
    }),
    false
  );
});

test("OBS-002 #protocol/plan-mode: 实施规划、todo_write 与明确改动意图稳定触发确认（绝不误杀真实计划）", () => {
  // 1) todo_write 强制视作实施计划
  assert.equal(
    shouldRequestPlanConfirmation({
      userPrompt: "看看怎么处理",
      assistantText: "已生成结构化待办步骤。",
      hasTodoPlan: true
    }),
    true
  );

  // 2) 明确实施计划结构（标题 / 编号改动步骤+文件路径 / 等待确认尾句）
  const structuredReplies = [
    "## Implementation Plan\n1. Update `src/config/defaults.mjs`\n2. Add tests",
    "### 实施方案\n- 修改 `packages/protocol/plan-mode.mjs`\n- 运行 `npm run check`",
    "1. 修改 `src/runtime-profiles.mjs` 的环境变量优先级\n2. 新增 `tests/extensions-slim-config.test.mjs` 回归测试",
    "分析完毕，建议按上述三点改动，请确认是否按此计划执行。"
  ];
  for (const reply of structuredReplies) {
    assert.equal(hasStructuredImplementationPlan(reply), true, `expected structured plan: ${reply}`);
    assert.equal(
      shouldRequestPlanConfirmation({
        userPrompt: "Explain what we should do",
        assistantText: reply
      }),
      true
    );
  }

  // 3) 显式改动/规划意图（即使助手回复较简短）
  const changePrompts = [
    "Plan changes for Plan Mode confirmation",
    "Refactor `src/config/merge.mjs` to support slim",
    "帮我修改 src/config.mjs 并补测试",
    "在 PluginsTab.tsx 里加一个 slim 开关",
    "帮我分析一下为什么会报错，并给出修复方案",
    "帮我看看这个报错并修复它"
  ];
  for (const prompt of changePrompts) {
    assert.equal(hasPlanOrChangeIntent(prompt), true, `expected change/plan intent: ${prompt}`);
    assert.equal(
      shouldRequestPlanConfirmation({
        userPrompt: prompt,
        assistantText: "Here is the proposed approach."
      }),
      true,
      `expected confirmation for prompt: ${prompt}`
    );
  }
});

test("OBS-002 extractPlanConfirmationContextFromMessages 支持多子回合文本累加、todo_write 与 aborted 提取", () => {
  const ctx = extractPlanConfirmationContextFromMessages([
    { type: "message", message: { role: "user", content: [{ type: "text", text: "旧回合" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "## Implementation Plan" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "帮我看看这段代码怎么工作的" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "它按顺序执行两个只读探针。" }] } }
  ]);
  assert.equal(ctx.userPrompt, "帮我看看这段代码怎么工作的");
  assert.equal(shouldRequestPlanConfirmation(ctx), false, "must only inspect the latest turn, not earlier turns");

  const multiSubturnPlan = extractPlanConfirmationContextFromMessages([
    { role: "user", content: "看看这个模块" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "## Implementation Plan\n1. Update `src/a.mjs`" },
        { type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } }
      ]
    },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "text", text: "核对完成。" }] }
  ]);
  assert.equal(shouldRequestPlanConfirmation(multiSubturnPlan), true);

  const todoSubturn = extractPlanConfirmationContextFromMessages([
    { role: "user", content: "梳理一下" },
    { role: "toolResult", toolName: "todo_write", content: [{ type: "text", text: "saved" }] },
    { role: "assistant", content: [{ type: "text", text: "已完成梳理。" }] }
  ]);
  assert.equal(todoSubturn.hasTodoPlan, true);
  assert.equal(shouldRequestPlanConfirmation(todoSubturn), true);
});

test("OBS-002 CLI handlePlanModeAgentEnd: 纯问答跳过 select，实施计划弹出确认并可切回 acceptEdits", async () => {
  const selectCalls = [];
  let mode = "plan";
  const ctx = {
    hasUI: true,
    ui: {
      select: async (title, options) => {
        selectCalls.push({ title, options });
        return options.find((o) => o.startsWith("acceptEdits "));
      },
      notify: () => {}
    }
  };

  const skipped = await handlePlanModeAgentEnd({
    ctx,
    activeMode: mode,
    setActiveMode: (next) => {
      mode = next;
    },
    userPrompt: "这个模块是怎么实现的？",
    assistantText: "它负责只读检查权限模式。"
  });
  assert.equal(skipped?.skipped, "read_only_qa");
  assert.equal(selectCalls.length, 0);
  assert.equal(mode, "plan");

  const confirmed = await handlePlanModeAgentEnd({
    ctx,
    activeMode: mode,
    setActiveMode: (next) => {
      mode = next;
    },
    userPrompt: "给我制定重构计划",
    assistantText: "## 实施计划\n1. 修改 `src/a.mjs`\n2. 运行 `npm run check`"
  });
  assert.equal(confirmed?.changed, true);
  assert.equal(selectCalls.length, 1);
  assert.equal(mode, "acceptEdits");
});

test("OBS-002 Hub Daemon 出口（buildMessageEndEventPayload + PiRpcSessionBackend）区分纯问答、实施计划与回合重置", async () => {
  // 1) 纯 helper 验证
  const qaPayload = buildMessageEndEventPayload({
    sessionId: "hub-helper-s1",
    messageId: "m1",
    msg: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "它通过单向依赖导入 #protocol。" }] },
    permissionMode: "plan",
    userPrompt: "解释一下微内核架构是怎么工作的",
    assistantText: "它通过单向依赖导入 #protocol。"
  });
  assert.equal(qaPayload.event.planPending, undefined);

  const planPayload = buildMessageEndEventPayload({
    sessionId: "hub-helper-s1",
    messageId: "m2",
    msg: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "## 实施计划\n1. 修改 `src/a.mjs`" }] },
    permissionMode: "plan",
    userPrompt: "帮我修改 src/a.mjs",
    assistantText: "## 实施计划\n1. 修改 `src/a.mjs`"
  });
  assert.equal(planPayload.event.planPending, true);

  // 2) 真实 PiRpcSessionBackend 模拟流：回合 1 纯问答 -> planPending undefined；回合 2 todo_write -> planPending true；回合 3 纯问答不串味
  let turnIndex = 0;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "fake-pi.mjs",
    isSandboxed: () => false,
    spawnImpl: () =>
      createFakeChildProcess((cmd, child) => {
        if (cmd.type === "get_state") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: "hub-plan-s1", isStreaming: false } })}\n`
          );
          return;
        }
        if (cmd.type === "get_commands") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [{ name: "mode" }] } })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { disposition: "started" } })}\n`);
          if (String(cmd.message).startsWith("/mode")) return;
          turnIndex += 1;
          child.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          if (turnIndex === 1) {
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "它只读取 contracts.json。" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          } else if (turnIndex === 2) {
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "t-todo", toolName: "todo_write", args: { items: [{ id: "1", title: "edit" }] } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "t-todo", toolName: "todo_write", result: { content: [{ type: "text", text: "ok" }] } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "已写入待办计划。" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          } else {
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "默认值为 false。" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          }
          child.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
        }
      })
  });

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({ sessionId: "hub-plan-s1", cwd: process.cwd(), permissionMode: "plan" });

  await backend.prompt({ message: "解释一下 contracts.json 是干什么的？" });
  await waitFor(() => events.filter((e) => e.type === "agent_end").length === 1);

  await backend.prompt({ message: "整理一下改造清单" });
  await waitFor(() => events.filter((e) => e.type === "agent_end").length === 2);

  await backend.prompt({ message: "extensions.slim 的默认值是什么？" });
  await waitFor(() => events.filter((e) => e.type === "agent_end").length === 3);

  const msgEnds = events.filter((e) => e.type === "message_end");
  assert.equal(msgEnds.length, 3);
  assert.equal(msgEnds[0].planPending, undefined, "turn 1 read-only Q&A must not set planPending");
  assert.equal(msgEnds[1].planPending, true, "turn 2 todo_write must set planPending");
  assert.equal(msgEnds[2].planPending, undefined, "turn 3 read-only Q&A must reset prior turnHasTodoPlan");

  await backend.stop();
});

test("OBS-002 P1-1: 代码块/行内代码去噪、未闭合围栏不吞文末、控制标签反向引用与中文意图精修", () => {
  // 1) 围栏代码块与行内代码中的计划标题/确认语不得误触发 hasStructuredImplementationPlan
  const quotedDocReply = [
    "`plan-mode.mjs` 通过以下格式识别实施计划：",
    "```markdown",
    "## Implementation Plan",
    "1. Modify `src/a.mjs`",
    "2. Add `tests/a.test.mjs`",
    "Waiting for your confirmation.",
    "```",
    "同时也会匹配 `### 实施方案` 与 `请确认是否按此计划执行`。"
  ].join("\n");
  assert.equal(hasStructuredImplementationPlan(quotedDocReply), false);
  assert.equal(
    shouldRequestPlanConfirmation({
      userPrompt: "把这段代码的实现逻辑讲一下",
      assistantText: quotedDocReply
    }),
    false
  );

  // 2) 未闭合围栏不得吞掉后续真正的实施计划
  const unclosedFenceRealPlan = [
    "下面是片段说明：",
    "```text",
    "## 实施方案",
    "1. 修改 `src/a.mjs`",
    "2. 运行 `npm run check`"
  ].join("\n");
  assert.equal(hasStructuredImplementationPlan(unclosedFenceRealPlan), true);

  // 3) EQUAXIS_CONTROL_TAG_RE 反向引用：不匹配的开闭标签不得跨标签吞噬正文
  assert.equal(
    stripPlanModePromptWrapper("<equaxis_plan_mode>inner</equaxis_other> keep me"),
    "<equaxis_plan_mode>inner</equaxis_other> keep me"
  );

  // 4) 中文纯问答不再误判为改动意图
  const zhPureQa = [
    "在 src/policy.mjs 里实现权限判定的逻辑是什么？",
    "把这段代码的实现逻辑讲一下",
    "我想知道文件删除后会发生什么"
  ];
  for (const q of zhPureQa) {
    assert.equal(hasPlanOrChangeIntent(q), false, `expected pure Q&A false: ${q}`);
    assert.equal(isReadOnlyQuestionPrompt(q), true, `expected read-only true: ${q}`);
    assert.equal(
      shouldRequestPlanConfirmation({
        userPrompt: q,
        assistantText: "这里只是读取并按策略表计算风险等级。"
      }),
      false,
      `expected no confirmation for Q&A: ${q}`
    );
  }

  // 5) 常见中文改动/优化请求稳定识别为改动意图
  const zhChangePrompts = [
    "帮我优化一下查询性能",
    "把超时时间改成 30 秒"
  ];
  for (const p of zhChangePrompts) {
    assert.equal(hasPlanOrChangeIntent(p), true, `expected change intent true: ${p}`);
    assert.equal(isReadOnlyQuestionPrompt(p), false, `expected read-only false: ${p}`);
    assert.equal(
      shouldRequestPlanConfirmation({
        userPrompt: p,
        assistantText: "建议调整索引与超时阈值。"
      }),
      true,
      `expected confirmation for change prompt: ${p}`
    );
  }

  // 6) extractPlanConfirmationContextFromMessages: 失败或中止的 todo_write 不置 hasTodoPlan
  const failedTodoCtx = extractPlanConfirmationContextFromMessages([
    { role: "user", content: "这个模块是怎么实现的？" },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc1", name: "todo_write", arguments: { items: [] } }]
    },
    { role: "toolResult", toolCallId: "tc1", toolName: "todo_write", isError: true, content: [{ type: "text", text: "invalid schema" }] },
    { role: "assistant", content: [{ type: "text", text: "它按顺序执行两个只读探针。" }] }
  ]);
  assert.equal(failedTodoCtx.hasTodoPlan, false);
  assert.equal(shouldRequestPlanConfirmation(failedTodoCtx), false);
});

test("OBS-002 P1-1: Hub Daemon 跨助手消息累加 turnAssistantText，且仅在 todo_write 成功完成后置 planPending", async () => {
  let turnIndex = 0;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "fake-pi.mjs",
    isSandboxed: () => false,
    spawnImpl: () =>
      createFakeChildProcess((cmd, child) => {
        if (cmd.type === "get_state") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: "hub-p1-s1", isStreaming: false } })}\n`
          );
          return;
        }
        if (cmd.type === "get_commands") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [{ name: "mode" }] } })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { disposition: "started" } })}\n`);
          if (String(cmd.message).startsWith("/mode")) return;
          turnIndex += 1;
          child.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          if (turnIndex === 1) {
            // 回合 1：子消息 1 输出实施计划并调用只读工具，子消息 2 仅输出简短收尾 -> 必须跨消息累加并置 planPending: true
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "## Implementation Plan\n1. Update `src/a.mjs`" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "t-read", toolName: "read", args: { path: "src/a.mjs" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "t-read", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "核对完成。" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          } else {
            // 回合 2：todo_write 执行失败（isError: true）-> 绝不可提前置 turnHasTodoPlan
            child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "t-todo-fail", toolName: "todo_write", args: { items: [] } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "t-todo-fail", toolName: "todo_write", result: { content: [{ type: "text", text: "failed" }] }, isError: true })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "它只读取默认配置。" } })}\n`);
            child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          }
          child.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
        }
      })
  });

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({ sessionId: "hub-p1-s1", cwd: process.cwd(), permissionMode: "plan" });

  await backend.prompt({ message: "看看这个模块" });
  await waitFor(() => events.filter((e) => e.type === "agent_end").length === 1);

  await backend.prompt({ message: "这个模块是怎么实现的？" });
  await waitFor(() => events.filter((e) => e.type === "agent_end").length === 2);

  const msgEnds = events.filter((e) => e.type === "message_end");
  assert.equal(msgEnds.length, 3);
  assert.equal(msgEnds[0].planPending, undefined, "intermediate toolUse message must not set planPending");
  assert.equal(msgEnds[1].planPending, true, "final message must preserve accumulated turnAssistantText from earlier assistant message");
  assert.equal(msgEnds[2].planPending, undefined, "failed todo_write must NOT set planPending");

  await backend.stop();
});

test("OBS-002 P1-1: CLI handlePlanModeAgentEnd 在 steer/followUp 后优先采用 messages 末条真实 user 消息", async () => {
  const selectCalls = [];
  const ctx = {
    hasUI: true,
    ui: {
      select: async (title, options) => {
        selectCalls.push({ title, options });
        return options[0];
      },
      notify: () => {}
    }
  };

  // 即使传入过时的改动型 lastUserPrompt，只要 messages 末条是 steer/followUp 后的纯问答，必须以末条真实 user 消息为准
  const res = await handlePlanModeAgentEnd({
    ctx,
    activeMode: "plan",
    setActiveMode: () => {},
    userPrompt: "帮我重构 src/policy.mjs",
    messages: [
      { role: "user", content: [{ type: "text", text: "帮我重构 src/policy.mjs" }] },
      { role: "assistant", content: [{ type: "text", text: "先读取文件。" }] },
      { role: "user", content: [{ type: "text", text: "在 src/policy.mjs 里实现权限判定的逻辑是什么？" }] },
      { role: "assistant", content: [{ type: "text", text: "它通过规则表计算风险级别并返回审批标志。" }] }
    ]
  });
  assert.equal(res?.skipped, "read_only_qa");
  assert.equal(selectCalls.length, 0);
});

test("handlePlanModeAgentEnd returns null without prompting when event.willRetry is true", async () => {
  let selectCalls = 0;
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: {
      select: async () => { selectCalls += 1; return undefined; },
      setStatus: () => {},
      notify: () => {}
    }
  };
  const res = await handlePlanModeAgentEnd({
    ctx,
    activeMode: "plan",
    setActiveMode: () => {},
    event: { willRetry: true },
    userPrompt: "请重构 src/policy.mjs 并输出实施方案",
    assistantText: "## 实施方案\n1. 修改 `src/policy.mjs`\n2. 运行 `npm run check`",
    hasTodoPlan: true
  });
  assert.equal(res, null);
  assert.equal(selectCalls, 0);
});
