import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { PERMISSION_MODES, projectReliabilityConfigForMode } from "#protocol/permission";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { initialHarnessState, stripEquaxisControlTags, updateMissionFromPrompt } from "../src/harness/session-state.mjs";
import {
  EQUAXIS_MODE_RESULT_STATUS_KEY,
  buildModeSelectOptions,
  buildPlanConfirmationOptions,
  buildPlanModeMessage,
  createPermissionModeController,
  formatPermissionModeStatus,
  normalizePermissionModeInput,
  parsePermissionModeSelection,
  registerPermissionModeCommand,
  resolvePermissionModeTransition
} from "../src/harness/permission-cli.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("resolvePermissionModeTransition validates all 6 modes and blocks bypass outside sandbox", () => {
  for (const modeInfo of PERMISSION_MODES) {
    if (modeInfo.id === "bypass") continue;
    const res = resolvePermissionModeTransition({
      currentMode: "default",
      targetMode: modeInfo.id,
      sandboxed: false
    });
    assert.equal(res.ok, true, `expected host transition to ${modeInfo.id} to succeed`);
    assert.equal(res.mode, modeInfo.id);
    assert.equal(res.meta.id, modeInfo.id);
    assert.deepEqual(res.projected, projectReliabilityConfigForMode({}, modeInfo.id, false));
    assert.match(res.summary, new RegExp(modeInfo.id));
    assert.equal(res.reason, undefined);
  }

  const hostBypass = resolvePermissionModeTransition({
    currentMode: "acceptEdits",
    targetMode: "bypass",
    sandboxed: false
  });
  assert.equal(hostBypass.ok, false);
  assert.equal(hostBypass.mode, "acceptEdits");
  assert.equal(hostBypass.meta.id, "acceptEdits");
  assert.match(hostBypass.reason ?? "", /sandbox/i);

  const sandboxBypass = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "bypass",
    sandboxed: true
  });
  assert.equal(sandboxBypass.ok, true);
  assert.equal(sandboxBypass.mode, "bypass");
  assert.equal(sandboxBypass.projected.mode, "audit");
  assert.equal(sandboxBypass.projected.desktopPermissionMode, "bypass");

  const invalidTarget = resolvePermissionModeTransition({
    currentMode: "plan",
    targetMode: "nonexistent",
    sandboxed: false
  });
  assert.equal(invalidTarget.ok, false);
  assert.equal(invalidTarget.mode, "plan");
  assert.match(invalidTarget.reason ?? "", /Unsupported permission mode/i);
});

test("formatPermissionModeStatus, buildPlanConfirmationOptions, and selection parsers work consistently", () => {
  const hostStatus = formatPermissionModeStatus("plan", false);
  assert.match(hostStatus, /Active permission mode: plan/);
  assert.match(hostStatus, /\* plan\b/);
  assert.match(hostStatus, /blocked on host: requires isolated sandbox/);
  for (const item of PERMISSION_MODES) {
    assert.ok(hostStatus.includes(item.id), `status should list ${item.id}`);
  }

  const hostPlanOptions = buildPlanConfirmationOptions(false);
  assert.deepEqual(
    hostPlanOptions.map((o) => o.mode),
    ["acceptEdits", "default", "auto", "plan"]
  );
  assert.equal(hostPlanOptions.some((o) => o.mode === "bypass"), false);
  assert.equal(hostPlanOptions.find((o) => o.mode === "plan")?.keepPlan, true);
  assert.equal(hostPlanOptions.find((o) => o.mode === "acceptEdits")?.keepPlan, false);

  const sandboxPlanOptions = buildPlanConfirmationOptions(true);
  assert.deepEqual(
    sandboxPlanOptions.map((o) => o.mode),
    ["acceptEdits", "default", "auto", "bypass", "plan"]
  );

  const selectOptions = buildModeSelectOptions("auto", false);
  assert.equal(selectOptions.length, 7);
  assert.match(selectOptions.find((o) => o.mode === "zen")?.label ?? "", /\[高危无限制\]/);
  assert.equal(
    resolvePermissionModeTransition({ currentMode: "default", targetMode: "zen", sandboxed: false }).ok,
    true
  );
  assert.match(
    resolvePermissionModeTransition({ currentMode: "default", targetMode: "zen", sandboxed: false }).summary,
    /风险提示/
  );
  assert.match(selectOptions.find((o) => o.mode === "auto")?.label ?? "", /\[current\]/);
  assert.match(selectOptions.find((o) => o.mode === "bypass")?.label ?? "", /\[sandbox required\]/);

  for (const opt of selectOptions) {
    assert.equal(parsePermissionModeSelection(opt.label), opt.mode);
  }
  assert.equal(parsePermissionModeSelection("acceptEdits"), "acceptEdits");
  assert.equal(normalizePermissionModeInput("acceptedits"), "acceptEdits");
  assert.equal(normalizePermissionModeInput("DONTASK"), "dontAsk");

  assert.equal(buildPlanModeMessage("acceptEdits", "hello"), undefined);
  assert.equal(buildPlanModeMessage("plan", "<equaxis_plan_mode>already</equaxis_plan_mode>"), undefined);
  const planMsg = buildPlanModeMessage("plan", "design a module");
  assert.equal(planMsg?.customType, "equaxis-plan-mode");
  assert.equal(planMsg?.display, false);
  assert.match(planMsg?.content ?? "", /<equaxis_plan_mode>/);
  assert.match(planMsg?.content ?? "", /todo_write/);
  assert.match(planMsg?.content ?? "", /verification criteria/i);

  let currentEnv = "plan";
  const ctrl = createPermissionModeController({ readEnvMode: () => currentEnv });
  assert.equal(ctrl.sync(), "plan");
  ctrl.set("acceptEdits");
  assert.equal(ctrl.sync(), "acceptEdits");
  currentEnv = "dontAsk";
  assert.equal(ctrl.sync(), "dontAsk");
});

test("reliability-harness /mode hot-switches modes, guards writes/prompts, and handles Plan agent_end without blocking rpc", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-perm-cli-it-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevSandboxed = process.env.EQUAXIS_SANDBOXED;
  const prevBackend = process.env.EQUAXIS_SANDBOX_BACKEND;

  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({
      reliability: {
        mode: "enforce",
        protectPaths: [".env", ".git/", "node_modules/"],
        approval: { highRiskBash: true, writesOutsideWorkspace: true, externalEditPolicy: "prompt" }
      }
    }),
    "utf8"
  );

  process.env.EQUAXIS_HOME = path.join(workspace, ".equaxis-home");
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "default";
  delete process.env.EQUAXIS_SANDBOXED;
  delete process.env.EQUAXIS_SANDBOX_BACKEND;
  process.chdir(workspace);

  let harness;
  let activeCtx = { cwd: workspace, hasUI: false };

  t.after(async () => {
    for (const h of harness?.handlers?.get("session_shutdown") ?? []) {
      await h({}, activeCtx);
    }
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    if (prevSandboxed === undefined) delete process.env.EQUAXIS_SANDBOXED;
    else process.env.EQUAXIS_SANDBOXED = prevSandboxed;
    if (prevBackend === undefined) delete process.env.EQUAXIS_SANDBOX_BACKEND;
    else process.env.EQUAXIS_SANDBOX_BACKEND = prevBackend;
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(workspace, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  assert.ok(harness, "reliability-harness.ts must load");
  assert.ok(harness.commands.has("mode"), "/mode command must be registered");

  const modeCommand = harness.commands.get("mode");
  const completions = modeCommand.getArgumentCompletions?.("a") ?? [];
  assert.deepEqual(completions.map((c) => c.value), ["acceptEdits", "auto"]);

  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const beforeStart = (harness.handlers.get("before_agent_start") ?? [])[0];
  const messageStart = (harness.handlers.get("message_start") ?? [])[0];
  const toolCall = (harness.handlers.get("tool_call") ?? [])[0];
  const toolResult = (harness.handlers.get("tool_result") ?? [])[0];
  const agentEnd = (harness.handlers.get("agent_end") ?? [])[0];
  assert.ok(sessionStart && beforeStart && messageStart && toolCall && toolResult && agentEnd);

  const notifications = [];
  const statuses = new Map();
  const selectCalls = [];
  let nextSelectValue = undefined;

  const makeCtx = ({ hasUI = true, mode = "tui" } = {}) => ({
    cwd: workspace,
    hasUI,
    mode,
    sessionManager: {
      getSessionId: () => "perm-cli-it-sess",
      getBranch: () => [],
      getEntries: () => []
    },
    ui: {
      notify: (message, level = "info") => notifications.push({ message, level }),
      setStatus: (key, value) => statuses.set(key, value),
      select: async (title, options) => {
        selectCalls.push({ title, options });
        return typeof nextSelectValue === "function" ? nextSelectValue(title, options) : nextSelectValue;
      }
    }
  });

  const tuiCtx = makeCtx({ hasUI: true, mode: "tui" });
  activeCtx = tuiCtx;
  await sessionStart({ type: "session_start", reason: "startup" }, tuiCtx);
  assert.match(statuses.get("equaxis") ?? "", /\(default\)/);

  // 1) 无参 + 无 UI：输出格式化状态及 6 档选项
  notifications.length = 0;
  await modeCommand.handler("", makeCtx({ hasUI: false, mode: "print" }));
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /Active permission mode: default/);
  assert.match(notifications[0].message, /acceptEdits/);
  assert.match(notifications[0].message, /bypass/);

  // 2) 非沙箱拦截 /mode bypass，并保持原模式不变
  notifications.length = 0;
  await modeCommand.handler("bypass", tuiCtx);
  assert.equal(notifications[notifications.length - 1].level, "warning");
  assert.match(notifications[notifications.length - 1].message, /sandbox/i);

  // 3) 运行中 /mode plan：阻断 write 与变更 bash，放行 read，且 before_agent_start 注入只读约束同时保持 systemPrompt 逐字节稳定
  const baseUpstreamPrompt =
    "You are an expert coding assistant operating inside pi, a coding agent harness.\n<tools>\nread\nwrite\n</tools>";
  const baselineStart = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "inspect code", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  assert.equal(baselineStart?.message, undefined);

  await modeCommand.handler("plan", tuiCtx);
  assert.match(statuses.get("equaxis") ?? "", /\(plan\)/);

  const planStart = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "plan refactor", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  assert.equal(planStart?.systemPrompt, baselineStart?.systemPrompt, "systemPrompt prefix must stay byte-stable across mode switches");
  assert.doesNotMatch(planStart?.systemPrompt ?? "", /\bpi\b/i);
  assert.equal(planStart?.message?.customType, "equaxis-plan-mode");
  assert.match(planStart?.message?.content ?? "", /strict read-only exploration/i);

  const blockedWriteInPlan = await toolCall(
    { toolCallId: "tc-cli-plan-write", toolName: "write", input: { path: "src/demo.ts", content: "export const x = 1;\n" } },
    tuiCtx
  );
  assert.equal(blockedWriteInPlan?.block, true);
  assert.match(blockedWriteInPlan?.reason ?? "", /Plan Mode/i);

  const blockedBashInPlan = await toolCall(
    { toolCallId: "tc-cli-plan-bash", toolName: "bash", input: { command: "git commit -m test" } },
    tuiCtx
  );
  assert.equal(blockedBashInPlan?.block, true);

  const allowedReadInPlan = await toolCall(
    { toolCallId: "tc-cli-plan-read", toolName: "read", input: { path: "package.json" } },
    tuiCtx
  );
  assert.equal(allowedReadInPlan, undefined);

  // 4) --mode rpc 无头模式下 agent_end 绝不阻塞调用 ctx.ui.select
  const planMessages = [
    { role: "user", content: [{ type: "text", text: "plan refactor for src/demo.ts" }] },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "## Implementation Plan\n1. Update `src/demo.ts`\n2. Run `node --test tests/permission-cli.test.mjs`"
        }
      ]
    }
  ];
  selectCalls.length = 0;
  const rpcCtx = makeCtx({ hasUI: true, mode: "rpc" });
  await agentEnd({ type: "agent_end", messages: planMessages }, rpcCtx);
  assert.equal(selectCalls.length, 0, "agent_end must never block --mode rpc with interactive select");

  // 4b) OBS-002：Plan Mode 下空回复、纯只读问答与中止回合不弹出确认菜单
  await agentEnd({ type: "agent_end", messages: [] }, tuiCtx);
  assert.equal(selectCalls.length, 0, "empty Plan Mode reply must not prompt for confirmation");

  await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "Explain how `permission-cli.mjs` works", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  await agentEnd(
    {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "Explain how `permission-cli.mjs` works" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "It validates permission transitions and formats /mode selections." }]
        }
      ]
    },
    tuiCtx
  );
  assert.equal(selectCalls.length, 0, "read-only Q&A in Plan Mode must not prompt for confirmation");

  await agentEnd(
    {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "plan refactor" }] },
        {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "## Implementation Plan\n1. Partial..." }]
        }
      ]
    },
    tuiCtx
  );
  assert.equal(selectCalls.length, 0, "aborted Plan Mode turn must not prompt for confirmation");

  // 4c) P1-1: steer/followUp 后的最新纯问答消息不得被过时的 lastUserPrompt 或前序 todo_write 覆写；失败的 todo_write 也不触发确认
  await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "plan refactor", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  await toolResult(
    { toolCallId: "tc-todo-ok-before-steer", toolName: "todo_write", isError: false, content: [{ type: "text", text: "saved" }] },
    tuiCtx
  );
  await messageStart(
    { type: "message_start", message: { role: "user", content: [{ type: "text", text: "把这段代码的实现逻辑讲一下" }] } },
    tuiCtx
  );
  await toolResult(
    { toolCallId: "tc-todo-failed", toolName: "todo_write", isError: true, content: [{ type: "text", text: "validation error" }] },
    tuiCtx
  );
  await agentEnd(
    {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "plan refactor" }] },
        { role: "toolResult", toolName: "todo_write", isError: false, content: [{ type: "text", text: "saved" }] },
        { role: "user", content: [{ type: "text", text: "把这段代码的实现逻辑讲一下" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-todo-failed", name: "todo_write", arguments: { items: [] } }]
        },
        { role: "toolResult", toolCallId: "tc-todo-failed", toolName: "todo_write", isError: true, content: [{ type: "text", text: "err" }] },
        { role: "assistant", content: [{ type: "text", text: "它只读取配置并返回权限结果。" }] }
      ]
    },
    tuiCtx
  );
  assert.equal(selectCalls.length, 0, "steered read-only Q&A and failed todo_write must not prompt for confirmation");

  // 5) 交互 TUI 下 agent_end 产出实施计划时弹出 Plan Mode 确认菜单：选保持 plan 仍停留在 plan，选 acceptEdits 后放行写入
  await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "plan refactor", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  nextSelectValue = (_title, options) => options.find((opt) => opt.startsWith("plan "));
  await agentEnd({ type: "agent_end", messages: planMessages }, tuiCtx);
  assert.equal(selectCalls.length, 1);
  assert.equal(selectCalls[0].options.some((opt) => opt.startsWith("bypass ")), false);
  const stillBlockedWrite = await toolCall(
    { toolCallId: "tc-cli-still-plan", toolName: "write", input: { path: "src/demo.ts", content: "x" } },
    tuiCtx
  );
  assert.equal(stillBlockedWrite?.block, true);

  // 选 acceptEdits 退出 Plan Mode（包含 todo_write 计划清单同样触发确认）
  nextSelectValue = (_title, options) => options.find((opt) => opt.startsWith("acceptEdits "));
  await agentEnd(
    {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "总结一下接下来怎么改" }] },
        {
          role: "assistant",
          content: [
            { type: "toolCall", name: "todo_write", arguments: { items: [{ id: "1", title: "edit demo" }] } },
            { type: "text", text: "已整理好分步清单，待确认。" }
          ]
        }
      ]
    },
    tuiCtx
  );
  assert.equal(selectCalls.length, 2);
  assert.match(statuses.get("equaxis") ?? "", /\(acceptEdits\)/);

  const allowedWriteAfterExit = await toolCall(
    { toolCallId: "tc-cli-accept-write", toolName: "write", input: { path: "src/demo.ts", content: "export const ok = true;\n" } },
    tuiCtx
  );
  assert.equal(allowedWriteAfterExit, undefined);

  const acceptStart = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "apply edits", systemPrompt: baseUpstreamPrompt },
    tuiCtx
  );
  assert.equal(acceptStart?.systemPrompt, baselineStart?.systemPrompt);
  assert.equal(acceptStart?.message, undefined);

  // 非 plan 模式下 agent_end 不应弹出确认菜单
  await agentEnd({ type: "agent_end", messages: [] }, tuiCtx);
  assert.equal(selectCalls.length, 2);

  // 6) 无参 + 交互 UI /mode 弹出 7 档菜单并热更新至 dontAsk（随后直拒高风险 bash）
  nextSelectValue = (_title, options) => {
    assert.equal(options.length, 7);
    return options.find((opt) => opt.startsWith("dontAsk "));
  };
  await modeCommand.handler("", tuiCtx);
  assert.equal(selectCalls.length, 3);
  assert.match(statuses.get("equaxis") ?? "", /\(dontAsk\)/);

  const deniedHighBash = await toolCall(
    { toolCallId: "tc-cli-dontask-bash", toolName: "bash", input: { command: "rm -rf /tmp/equaxis-probe" } },
    tuiCtx
  );
  assert.equal(deniedHighBash?.block, true);
  assert.match(deniedHighBash?.reason ?? "", /Don't Ask/i);
  assert.equal(selectCalls.length, 3, "dontAsk must deny without interactive select");

  // 7) 切回 /mode plan 再直接通过 /mode acceptEdits 热更新放行写入
  await modeCommand.handler("plan", tuiCtx);
  const blockedAgain = await toolCall(
    { toolCallId: "tc-cli-plan-again", toolName: "write", input: { path: "src/demo2.ts", content: "1" } },
    tuiCtx
  );
  assert.equal(blockedAgain?.block, true);

  await modeCommand.handler("acceptEdits", tuiCtx);
  const allowedAgain = await toolCall(
    { toolCallId: "tc-cli-accept-again", toolName: "write", input: { path: "src/demo2.ts", content: "1" } },
    tuiCtx
  );
  assert.equal(allowedAgain, undefined);

  const events = getExtensionTelemetrySink("reliability", workspace)?.query() ?? [];
  assert.ok(
    events.some(
      (e) =>
        e.event === "permission_mode_changed" &&
        e.kind === "policy" &&
        e.data?.kind === undefined &&
        e.data?.permissionMode === "plan" &&
        e.data?.mode !== "plan"
    )
  );
  assert.ok(
    events.some(
      (e) =>
        e.event === "permission_mode_changed" &&
        e.kind === "policy" &&
        e.data?.kind === undefined &&
        e.data?.permissionMode === "acceptEdits" &&
        e.data?.mode !== "acceptEdits"
    )
  );
  assert.ok(
    events.some(
      (e) =>
        e.event === "permission_mode_rejected" &&
        e.kind === "policy" &&
        e.data?.kind === undefined
    )
  );

  // 8) /mode zen：在非 RPC TUI 下需 confirm 风险确认，取消则保持原模式；确认（或 headless/RPC）后切入 zen 并热同步环境变量
  const headlessCtx = makeCtx({ hasUI: false, mode: "print" });
  const confirmCalls = [];
  let confirmResult = false;
  const confirmCtx = {
    ...tuiCtx,
    ui: {
      ...tuiCtx.ui,
      confirm: async (title, message) => {
        confirmCalls.push({ title, message });
        return confirmResult;
      }
    }
  };
  await modeCommand.handler("zen", confirmCtx);
  assert.equal(confirmCalls.length, 1);
  assert.match(statuses.get("equaxis") ?? "", /\(acceptEdits\)/);

  confirmResult = true;
  await modeCommand.handler("zen", confirmCtx);
  assert.equal(confirmCalls.length, 2);
  assert.equal(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE, "zen");
  assert.match(statuses.get("equaxis") ?? "", /\(zen\)/);
  assert.equal(
    await toolCall({ toolCallId: "tc-cli-zen-env", toolName: "write", input: { path: ".env", content: `${"API" + "_TOKEN"}=${"supersecret123"}` } }, tuiCtx),
    undefined
  );
  assert.equal(
    await toolCall({ toolCallId: "tc-cli-zen-bash", toolName: "bash", input: { command: "rm -rf /" } }, tuiCtx),
    undefined
  );
  await modeCommand.handler("default", headlessCtx);
  assert.equal(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE, "default");
});

test("resolvePermissionModeTransition enforces organization-level allowedPermissionModes, disableZen, and disableBypass locks", () => {
  const blockedZen = resolvePermissionModeTransition({
    currentMode: "zen",
    targetMode: "zen",
    sandboxed: false,
    disableZen: true
  });
  assert.equal(blockedZen.ok, false);
  assert.equal(blockedZen.mode, "default");
  assert.match(blockedZen.reason ?? "", /disableZen=true/);

  const blockedBypassInSandbox = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "bypass",
    sandboxed: true,
    disableBypass: true
  });
  assert.equal(blockedBypassInSandbox.ok, false);
  assert.equal(blockedBypassInSandbox.mode, "default");
  assert.match(blockedBypassInSandbox.reason ?? "", /disableBypass=true/);

  const allowlistedPlan = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "plan",
    sandboxed: false,
    baseConfig: { permissionModeConstraints: { allowedPermissionModes: ["plan", "default"], disableZen: true } }
  });
  assert.equal(allowlistedPlan.ok, true);
  assert.equal(allowlistedPlan.mode, "plan");

  const blockedAuto = resolvePermissionModeTransition({
    currentMode: "plan",
    targetMode: "auto",
    sandboxed: false,
    baseConfig: { permissionModeConstraints: { allowedPermissionModes: ["plan", "default"], disableZen: true } }
  });
  assert.equal(blockedAuto.ok, false);
  assert.equal(blockedAuto.mode, "plan");
});

test("BUG-018: stripEquaxisControlTags & updateMissionFromPrompt strip <equaxis_plan_mode> template before recording objective", () => {
  const wrappedPrompt = [
    "<equaxis_plan_mode>",
    "You are currently in **Plan Mode** (strict read-only exploration).",
    "Rules:",
    "- Do NOT modify files.",
    "</equaxis_plan_mode>",
    "",
    "User request:",
    "请排查 src/policy.mjs 的凭据目录放行漏洞并修复"
  ].join("\n");

  assert.equal(
    stripEquaxisControlTags(wrappedPrompt),
    "请排查 src/policy.mjs 的凭据目录放行漏洞并修复"
  );
  assert.equal(stripEquaxisControlTags("<equaxis_plan_mode>unclosed control tag only"), "");

  const state = initialHarnessState("enforce");
  updateMissionFromPrompt(state, wrappedPrompt);
  assert.equal(state.mission.objective, "请排查 src/policy.mjs 的凭据目录放行漏洞并修复");
  assert.equal(state.mission.objective.includes("<equaxis_plan_mode>"), false);
  assert.equal(state.mission.status, "active");

  const plainUserRequest = "User request: keep explicit user prefix when no control tags present";
  assert.equal(stripEquaxisControlTags(plainUserRequest), plainUserRequest);

  // 短续行词（retry / 继续 / 好的）不得覆盖已有的任务目标
  for (const shortCmd of ["retry", "Retry!", "继续", "好的", "ok"]) {
    updateMissionFromPrompt(state, shortCmd);
    assert.equal(
      state.mission.objective,
      "请排查 src/policy.mjs 的凭据目录放行漏洞并修复",
      `expected "${shortCmd}" not to overwrite existing objective`
    );
    assert.equal(state.mission.status, "active");
  }

  // 新的实质性需求仍正常更新任务目标
  updateMissionFromPrompt(state, "再帮我顺便优化一下 trace 分析性能");
  assert.equal(state.mission.objective, "再帮我顺便优化一下 trace 分析性能");
});

test("reliability-harness.ts stays within <= 350 lines architecture gate", () => {
  const lines = fs
    .readFileSync(path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts"), "utf8")
    .split(/\r?\n/).length;
  assert.ok(lines <= 350, `expected reliability-harness.ts <= 350 lines, got ${lines}`);
});

test("interactive /mode reads top-level/approval allowBypassInSandbox and skips zen confirm when disableZen=true", async () => {
  const commands = new Map();
  let activeMode = "default";
  let confirmCalls = 0;
  let capturedOptions = [];
  let configObj = {
    allowBypassInSandbox: true,
    permissionModeConstraints: { disableZen: true }
  };
  registerPermissionModeCommand(
    { registerCommand: (name, def) => commands.set(name, def) },
    {
      getActiveMode: () => activeMode,
      setActiveMode: (m) => { activeMode = m; },
      getConfig: () => configObj,
      isSandboxed: () => false,
      trace: () => {},
      updateStatus: () => {}
    }
  );
  const modeCmd = commands.get("mode");
  const statuses = new Map();
  await modeCmd.handler("", {
    hasUI: true,
    mode: "tui",
    ui: {
      setStatus: (k, v) => statuses.set(k, v),
      notify: () => {},
      confirm: async () => { confirmCalls += 1; return true; },
      select: async (_title, items) => {
        capturedOptions = items;
        return items.find((item) => item.startsWith("zen "));
      }
    }
  });
  const bypassOpt = capturedOptions.find((item) => item.startsWith("bypass "));
  assert.ok(bypassOpt && !bypassOpt.includes("未启用 allowBypassInSandbox"));
  assert.equal(confirmCalls, 0, "disableZen=true must skip confirmation prompt in interactive /mode");
  assert.equal(activeMode, "default");
  assert.equal(JSON.parse(statuses.get(EQUAXIS_MODE_RESULT_STATUS_KEY)).ok, false);

  configObj = { approval: { allowBypassInSandbox: true } };
  await modeCmd.handler("", {
    hasUI: true,
    mode: "tui",
    ui: {
      setStatus: () => {},
      notify: () => {},
      select: async (_title, items) => { capturedOptions = items; return undefined; }
    }
  });
  const bypassOptApproval = capturedOptions.find((item) => item.startsWith("bypass "));
  assert.ok(bypassOptApproval && !bypassOptApproval.includes("未启用 allowBypassInSandbox"));
});
