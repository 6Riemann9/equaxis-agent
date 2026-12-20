import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { trustWorkspace } from "../../src/workspace-trust.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-plan-slim-desktop-");
});
after(async () => {
  await suiteHome?.restore();
});

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-plan-slim-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时编译目录清理失败时静默忽略
  }
});

let bundlePromise = null;
async function loadTestModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const protocolAlias = getProtocolEsbuildAlias(repoRoot);
      const piRpcOut = path.join(cacheDir, "pi-rpc-event-handler.mjs");
      const acpOut = path.join(cacheDir, "acp-adapter.mjs");
      const sigOut = path.join(cacheDir, "config-signature.mjs");
      const prewarmOut = path.join(cacheDir, "desktop-prewarm.mjs");
      const uiOut = path.join(cacheDir, "plugins-tab-bundle.mjs");

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
            args.namespace === "zustand-wrapper"
              ? { path: "zustand", external: true }
              : { path: "zustand", namespace: "zustand-wrapper" }
          );
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => typeof fn !== "function"
                ? (inner) => create(inner)
                : realCreate((set, get, api) => {
                    api.getInitialState = () => api.getState();
                    return fn(set, get, api);
                  });
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "pi-rpc", "pi-rpc-event-handler.ts")],
          outfile: piRpcOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: protocolAlias,
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "acp-adapter.ts")],
          outfile: acpOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: protocolAlias,
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "agent-bridge", "config-signature.ts")],
          outfile: sigOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: protocolAlias,
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "pa-fleet", "desktop-prewarm.ts")],
          outfile: prewarmOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: protocolAlias,
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { PluginsTab } from "./src/renderer/components/settings/customize/PluginsTab.tsx";',
              'export { ToggleSwitch } from "./src/renderer/components/settings/SettingsPrimitives.tsx";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: protocolAlias,
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          loader: { ".css": "empty" },
          logLevel: "silent"
        })
      ]);

      const [piRpcMod, acpMod, uiMod, settingsMod, servicesMod, catalogMod, permMod, sigMod, prewarmMod] = await Promise.all([
        import(pathToFileURL(piRpcOut).href),
        import(pathToFileURL(acpOut).href),
        import(pathToFileURL(uiOut).href),
        loadMainModule("desktop-settings"),
        loadMainModule("equaxis-services"),
        loadMainModule("agent-bridge/catalog-helpers"),
        loadMainModule("permission-modes"),
        import(pathToFileURL(sigOut).href),
        import(pathToFileURL(prewarmOut).href)
      ]);
      return {
        ...piRpcMod,
        ...acpMod,
        ...uiMod,
        ...settingsMod,
        ...servicesMod,
        ...catalogMod,
        ...permMod,
        ...sigMod,
        ...prewarmMod
      };
    })();
  }
  return await bundlePromise;
}

/**
 * 轻量 React 19 函数组件 Hook 运行时挂载器：
 * 在 Node 无头环境中真实执行 useState / useRef / useMemo / useCallback / useEffect / useSyncExternalStore，
 * 支持触发渲染树中的真实回调（如 ToggleSwitch.onChange）并校验异步状态流转与竞态防线。
 */
function mountHookComponent(Component) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals, "React 19 client internals required for hook harness");

  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const effectCleanups = [];
  const pendingEffects = [];
  let tree = null;

  const sameDeps = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  };

  function render() {
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    pendingEffects.length = 0;

    const dispatcher = {
      useState(initial) {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === "function" ? initial() : initial;
        }
        const setState = (next) => {
          states[idx] = typeof next === "function" ? next(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useReducer(reducer, initialArg, init) {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof init === "function" ? init(initialArg) : initialArg;
        }
        const dispatch = (action) => {
          states[idx] = reducer(states[idx], action);
        };
        return [states[idx], dispatch];
      },
      useRef(initial) {
        const idx = refIdx++;
        if (!(idx in refs)) {
          refs[idx] = { current: initial };
        }
        return refs[idx];
      },
      useMemo(factory, deps) {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || !sameDeps(prev.deps, deps)) {
          memos[idx] = { value: factory(), deps };
        }
        return memos[idx].value;
      },
      useCallback(fn, deps) {
        return dispatcher.useMemo(() => fn, deps);
      },
      useEffect(create, deps) {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
          effects[idx] = { deps };
          pendingEffects.push({ idx, create });
        }
      },
      useLayoutEffect(create, deps) {
        return dispatcher.useEffect(create, deps);
      },
      useSyncExternalStore(_subscribe, getSnapshot) {
        return getSnapshot();
      },
      useContext(ctx) {
        return ctx._currentValue;
      },
      useDebugValue() {},
      useId() {
        return "test-id";
      }
    };

    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      tree = Component({});
    } finally {
      internals.H = prevH;
    }

    const toRun = pendingEffects.splice(0, pendingEffects.length);
    for (const item of toRun) {
      if (typeof effectCleanups[item.idx] === "function") {
        effectCleanups[item.idx]();
      }
      const cleanup = item.create();
      effectCleanups[item.idx] = typeof cleanup === "function" ? cleanup : null;
    }
    return tree;
  }

  function unmount() {
    for (let i = 0; i < effectCleanups.length; i += 1) {
      if (typeof effectCleanups[i] === "function") {
        effectCleanups[i]();
        effectCleanups[i] = null;
      }
    }
  }

  return { render, unmount, getTree: () => tree };
}

function findReactNode(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findReactNode(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props) {
    for (const value of Object.values(node.props)) {
      if (value && typeof value === "object") {
        const found = findReactNode(value, predicate);
        if (found) return found;
      }
    }
  }
  return null;
}

test("OBS-002 Desktop Direct Pi RPC (handlePiRpcEvent): 纯问答不置 planPending，todo_write/实施计划置 true 且跨回合重置", async () => {
  const { handlePiRpcEvent } = await loadTestModules();
  const emitted = [];
  const state = {
    isRunning: false,
    currentMessageId: null,
    lastAssistantMessageId: null,
    agentStartCounter: 0,
    settledCounter: 0
  };
  const ctx = {
    sessionId: "rpc-plan-test",
    permissionMode: "plan",
    isSandboxed: () => false,
    pendingApprovalDialogs: new Map(),
    stagedStructuredEvents: [],
    sessionApprovalRules: [],
    sendExtensionUiResponse: () => {},
    emit: (ev) => emitted.push(ev),
    streamState: state,
    activeTools: new Map(),
    toolMessageByCallId: new Map()
  };

  // 回合 1：Plan Mode 纯只读问答 -> planPending 必须保持 undefined
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "解释一下 runtime-profiles.mjs 是干什么的？" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "它维护 raw/minimal/full 三档扩展与 slim 预设。" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  // 回合 2：Plan Mode 调用 todo_write -> planPending === true
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "帮我整理改造清单" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_start",
    toolCallId: "tc-todo-1",
    toolName: "todo_write",
    args: { items: [{ id: "1", title: "edit config" }] }
  });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_end",
    toolCallId: "tc-todo-1",
    toolName: "todo_write",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false
  });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "已完成计划清单。" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  // 回合 3：切回纯问答，验证上一轮 turnHasTodoPlan 已被彻底清空
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "What is the default of extensions.slim?" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "The default value is false." }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  // 回合 4：明确计划文本但被中止（stopReason: "aborted"）-> planPending 必须为 undefined
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "Plan changes to src/a.mjs" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "## Implementation Plan\n1. Update `src/a.mjs`" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "aborted" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  // 回合 5：跨助手消息累加 turnAssistantText（消息 1 输出计划并 toolUse -> 工具结束 -> 消息 2 简短收尾 -> 仍置 planPending）
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "看看这个模块" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "## Implementation Plan\n1. Update `src/a.mjs`" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "toolUse" }
  });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_start",
    toolCallId: "tc-read-1",
    toolName: "read",
    args: { path: "src/a.mjs" }
  });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_end",
    toolCallId: "tc-read-1",
    toolName: "read",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "核对完成。" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  // 回合 6：todo_write 执行失败（isError: true）不得提前置 planPending
  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "把这段代码的实现逻辑讲一下" }] }
  });
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_start",
    toolCallId: "tc-todo-err",
    toolName: "todo_write",
    args: { items: [] }
  });
  handlePiRpcEvent(ctx, {
    type: "tool_execution_end",
    toolCallId: "tc-todo-err",
    toolName: "todo_write",
    result: { content: [{ type: "text", text: "validation error" }] },
    isError: true
  });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "这段代码仅读取配置并做校验。" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "endTurn" }
  });
  handlePiRpcEvent(ctx, { type: "agent_settled" });

  const msgEnds = emitted.filter((e) => e.type === "message_end");
  assert.equal(msgEnds.length, 7);
  assert.equal(msgEnds[0].planPending, undefined, "turn 1 read-only Q&A must not trigger planPending");
  assert.equal(msgEnds[1].planPending, true, "turn 2 todo_write must trigger planPending");
  assert.equal(msgEnds[2].planPending, undefined, "turn 3 read-only Q&A must not inherit previous turnHasTodoPlan");
  assert.equal(msgEnds[3].planPending, undefined, "turn 4 aborted plan must not trigger planPending");
  assert.equal(msgEnds[4].planPending, undefined, "turn 5 intermediate toolUse message must not trigger planPending");
  assert.equal(msgEnds[5].planPending, true, "turn 5 final message must accumulate turnAssistantText across assistant messages");
  assert.equal(msgEnds[6].planPending, undefined, "turn 6 failed todo_write must NOT trigger planPending");
});

test("OBS-002 Desktop ACP (AcpAdapter) + buildPlanModeSystemConstraint: 剥离控制标签后区分纯问答与实施计划", async (t) => {
  const { AcpAdapter, buildPlanModeSystemConstraint } = await loadTestModules();

  const constraint = buildPlanModeSystemConstraint();
  assert.match(constraint, /<equaxis_plan_mode>/);
  assert.match(constraint, /Do NOT fabricate an implementation plan/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-plan-qa-"));
  const harnessPath = path.join(tmpDir, "acp-plan-harness.mjs");
  const acpServerMod = path.join(repoRoot, "src", "acp", "acp-server.mjs");

  fs.writeFileSync(
    harnessPath,
    `
import { pathToFileURL } from "node:url";
const { runAcpStdioServer } = await import(${JSON.stringify(pathToFileURL(acpServerMod).href)});
runAcpStdioServer({
  runner: {
    async setMode() {},
    async cancel() {},
    async runPrompt({ text, emit }) {
      if (text.includes("[QA-EXPLAIN]")) {
        emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It delegates rules to #protocol/permission." } });
        return { stopReason: "end_turn" };
      }
      if (text.includes("[TODO-FAIL]")) {
        emit({ sessionUpdate: "tool_call", toolCallId: "tc-acp-todo-fail", title: "todo_write", status: "in_progress" });
        emit({ sessionUpdate: "tool_call_update", toolCallId: "tc-acp-todo-fail", title: "todo_write", status: "failed" });
        emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It only reads config." } });
        return { stopReason: "end_turn" };
      }
      if (text.includes("[TODO-PLAN]")) {
        emit({ sessionUpdate: "tool_call", toolCallId: "tc-acp-todo", title: "todo_write", status: "in_progress" });
        emit({ sessionUpdate: "tool_call_update", toolCallId: "tc-acp-todo", title: "todo_write", status: "completed" });
        emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checklist created." } });
        return { stopReason: "end_turn" };
      }
      emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "## Implementation Plan\\n1. Update src/config/defaults.mjs\\n2. Run npm run check" }
      });
      return { stopReason: "end_turn" };
    }
  }
});
`,
    "utf8"
  );

  const adapter = new AcpAdapter({
    command: process.execPath,
    args: [harnessPath]
  });
  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  t.after(async () => {
    await adapter.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await adapter.start({ sessionId: "acp-plan-qa", cwd: tmpDir, permissionMode: "plan" });

  // 1) 带 <equaxis_plan_mode> 包装的纯只读问答 -> planPending 必须为 undefined
  await adapter.prompt({
    message: `${constraint}\n\nUser request:\nExplain how permission-modes works [QA-EXPLAIN]`
  });
  // 2) 结构化实施计划 -> planPending === true
  await adapter.prompt({
    message: `${constraint}\n\nUser request:\n帮我制定修改方案`
  });
  // 3) todo_write -> planPending === true
  await adapter.prompt({
    message: `${constraint}\n\nUser request:\n梳理一下 [TODO-PLAN]`
  });
  // 4) 再次纯问答 -> planPending === undefined（跨回合重置）
  await adapter.prompt({
    message: `${constraint}\n\nUser request:\nWhat does warm-pool.mjs do? [QA-EXPLAIN]`
  });
  // 5) todo_write 失败 -> planPending 必须为 undefined（不得在 tool_call 开始时提前置位）
  await adapter.prompt({
    message: `${constraint}\n\nUser request:\nExplain config defaults [TODO-FAIL]`
  });

  const msgEnds = events.filter((e) => e.type === "message_end");
  assert.equal(msgEnds.length, 5);
  assert.equal(msgEnds[0].planPending, undefined, "ACP wrapped read-only Q&A must not set planPending");
  assert.equal(msgEnds[1].planPending, true, "ACP structured implementation plan must set planPending");
  assert.equal(msgEnds[2].planPending, true, "ACP todo_write must set planPending");
  assert.equal(msgEnds[3].planPending, undefined, "ACP subsequent read-only Q&A must reset turn state");
  assert.equal(msgEnds[4].planPending, undefined, "ACP failed todo_write must NOT set planPending");
});

test("extensions.slim 桌面端全栈（settings/extensions + catalog-helpers + EquaxisServices）持久化、命令过滤与 env 覆写", async (t) => {
  const {
    EquaxisServices,
    listExtensionsAndProfile,
    updateExtensionsOrProfile,
    commandsListOperation
  } = await loadTestModules();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desktop-slim-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const wsDir = path.join(tmpDir, "ws");
  const globalCfg = path.join(tmpDir, "global-config.json");
  fs.mkdirSync(path.join(wsDir, ".equaxis"), { recursive: true });
  trustWorkspace(wsDir);

  const prevEnv = process.env.EQUAXIS_SLIM_EXTENSIONS;
  delete process.env.EQUAXIS_SLIM_EXTENSIONS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.EQUAXIS_SLIM_EXTENSIONS;
    else process.env.EQUAXIS_SLIM_EXTENSIONS = prevEnv;
  });

  const services = new EquaxisServices({ repoRoot });
  const before = await listExtensionsAndProfile(wsDir, services, { repoRoot, globalConfigPath: globalCfg });
  assert.equal(before.slim, false);
  assert.equal(before.slimConfigured, false);
  assert.equal(before.slimSource, "default");
  assert.deepEqual(before.slimExtensionIds, [
    "companion",
    "protocol-tools",
    "doc-wiki",
    "refine",
    "automation-tools"
  ]);
  const fullActiveCount = before.extensions.filter((e) => e.active).length;

  // 开启 slim（通过现有 extensionsUpdate 参数结构持久化写入）
  const afterOn = await updateExtensionsOrProfile(
    wsDir,
    { slim: true, scope: "global" },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(afterOn.slim, true);
  assert.equal(afterOn.slimConfigured, true);
  assert.equal(afterOn.slimSource, "config");
  assert.equal(JSON.parse(fs.readFileSync(globalCfg, "utf8")).extensions.slim, true);
  for (const id of afterOn.slimExtensionIds) {
    const item = afterOn.extensions.find((e) => e.id === id);
    assert.equal(item?.active, false, `slim=true must pause ${id}`);
    assert.equal(item?.disabledBySlim, true, `slim=true must mark ${id} disabledBySlim`);
    assert.equal(item?.slimPresetManaged, true);
  }
  assert.equal(afterOn.extensions.filter((e) => e.active).length, fullActiveCount - 5);

  // 项目层写入 slim: true 验证 commandsListOperation 与 harnessSnapshot 联动
  fs.writeFileSync(
    path.join(wsDir, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: true } }),
    "utf8"
  );
  const slimCommands = await commandsListOperation(
    { repoRoot, services, runtimes: new Map() },
    { cwd: wsDir }
  );
  const slimCmdNames = new Set(slimCommands.map((c) => c.name));
  assert.equal(slimCmdNames.has("companion"), false, "slim=true must hide /companion");
  assert.equal(slimCmdNames.has("equaxis-wiki"), false, "slim=true must hide /equaxis-wiki");
  assert.equal(slimCmdNames.has("equaxis-refine"), false, "slim=true must hide /equaxis-refine");

  const slimSnap = await services.harnessSnapshot(wsDir);
  assert.equal(slimSnap.runtime.activeExtensions, fullActiveCount - 5);

  // slim=true 下单独恢复 companion -> companion 激活且其余 4 项仍停用
  const overrideCompanion = await updateExtensionsOrProfile(
    wsDir,
    { extensionId: "companion", enabled: true },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(overrideCompanion.extensions.find((e) => e.id === "companion")?.active, true);
  assert.equal(overrideCompanion.extensions.find((e) => e.id === "companion")?.disabledBySlim, false);
  assert.equal(overrideCompanion.extensions.find((e) => e.id === "doc-wiki")?.active, false);
  assert.equal(overrideCompanion.extensions.find((e) => e.id === "doc-wiki")?.disabledBySlim, true);

  // 环境变量 EQUAXIS_SLIM_EXTENSIONS=0 强制覆写配置 slim: true
  process.env.EQUAXIS_SLIM_EXTENSIONS = "0";
  const envOff = await listExtensionsAndProfile(wsDir, services, { repoRoot, globalConfigPath: globalCfg });
  assert.equal(envOff.slim, false);
  assert.equal(envOff.slimConfigured, true);
  assert.equal(envOff.slimSource, "env");
  assert.equal(envOff.extensions.find((e) => e.id === "doc-wiki")?.active, true);
});

test("PluginsTab 真实 Hook 挂载与状态流转：展示 5 项瘦身扩展、切换 slim 持久化及切工作区异步竞态防覆写", async (t) => {
  const { PluginsTab, ToggleSwitch, useDesktopStore } = await loadTestModules();

  const prevWindow = globalThis.window;
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const slimIds = ["companion", "protocol-tools", "doc-wiki", "refine", "automation-tools"];
  const makeSnapshot = (slim, extras = {}) => ({
    profile: "full",
    manifestPath: ".pi/extensions/contracts.json",
    slim,
    slimConfigured: slim,
    slimSource: slim ? "config" : "default",
    slimExtensionIds: slimIds,
    extensions: [
      {
        id: "reliability",
        entry: "reliability-harness.ts",
        failureMode: "fatal",
        provides: ["tool:permission"],
        enabled: true,
        active: true,
        slimPresetManaged: false,
        disabledBySlim: false
      },
      {
        id: "companion",
        entry: "companion.ts",
        failureMode: "degrade",
        provides: ["command:companion"],
        enabled: !slim,
        active: !slim,
        slimPresetManaged: true,
        disabledBySlim: slim
      }
    ],
    ...extras
  });

  const updateCalls = [];
  const governanceRefreshes = [];
  let deferredUpdateResolve = null;

  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      extensionsList: async ({ cwd }) => {
        if (cwd === "/ws-b") return makeSnapshot(true);
        return makeSnapshot(false);
      },
      extensionsUpdate: async (params) => {
        updateCalls.push(params);
        if (params.cwd === "/ws-a" && params.slim === false) {
          return await new Promise((resolve) => {
            deferredUpdateResolve = () => resolve(makeSnapshot(false));
          });
        }
        return makeSnapshot(Boolean(params.slim));
      }
    }
  };

  const prevState = useDesktopStore.getState();
  useDesktopStore.setState({
    cwd: "/ws-a",
    settings: { ...prevState.settings, appearance: { ...prevState.settings.appearance, locale: "zh" } },
    refreshGovernance: async (targetCwd) => {
      governanceRefreshes.push(targetCwd);
    }
  });
  t.after(() => {
    useDesktopStore.setState(prevState);
  });

  const mounted = mountHookComponent(PluginsTab);
  t.after(() => mounted.unmount());

  // 1) 初次挂载并等待 extensionsList Promise 结算
  mounted.render();
  await new Promise((r) => setTimeout(r, 15));
  const loadedTree = mounted.render();

  const htmlBefore = renderToStaticMarkup(loadedTree);
  assert.ok(htmlBefore.includes('data-testid="plugins-slim-section"'));
  for (const id of slimIds) {
    assert.ok(htmlBefore.includes(id), `PluginsTab must display slim extension id ${id}`);
  }
  const slimToggleWrapBefore = findReactNode(
    loadedTree,
    (node) => node.props?.["data-testid"] === "plugins-slim-toggle"
  );
  const slimToggleBefore = findReactNode(slimToggleWrapBefore, (node) => node.type === ToggleSwitch);
  assert.ok(slimToggleBefore, "slim ToggleSwitch must be rendered");
  assert.equal(slimToggleBefore.props.checked, false);
  assert.equal(slimToggleBefore.props.disabled, false);

  // 2) 真实触发 ToggleSwitch.onChange(true) -> 调用 extensionsUpdate({ cwd: "/ws-a", slim: true }) 并刷新状态
  slimToggleBefore.props.onChange(true);
  await new Promise((r) => setTimeout(r, 15));
  const afterTree = mounted.render();

  assert.deepEqual(updateCalls[0], { cwd: "/ws-a", slim: true });
  assert.deepEqual(governanceRefreshes, ["/ws-a"]);

  const slimToggleWrapAfter = findReactNode(
    afterTree,
    (node) => node.props?.["data-testid"] === "plugins-slim-toggle"
  );
  const slimToggleAfter = findReactNode(slimToggleWrapAfter, (node) => node.type === ToggleSwitch);
  assert.equal(slimToggleAfter.props.checked, true);

  const htmlAfter = renderToStaticMarkup(afterTree);
  assert.ok(htmlAfter.includes("瘦身停用"), "companion row must display slimDisabledBadge when slim is ON");

  // 3) 异步切工作区竞态：在 /ws-a 发起挂起的 slim=false 更新，中途切换到 /ws-b（slim=true），随后 /ws-a 晚到返回不得覆写 /ws-b
  slimToggleAfter.props.onChange(false);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(typeof deferredUpdateResolve, "function");

  useDesktopStore.setState({ cwd: "/ws-b" });
  mounted.render();
  await new Promise((r) => setTimeout(r, 15));
  mounted.render();

  // 释放 /ws-a 的晚到 Promise
  deferredUpdateResolve();
  await new Promise((r) => setTimeout(r, 15));
  const wsBTree = mounted.render();

  const wsBToggleWrap = findReactNode(wsBTree, (node) => node.props?.["data-testid"] === "plugins-slim-toggle");
  const wsBToggle = findReactNode(wsBToggleWrap, (node) => node.type === ToggleSwitch);
  assert.equal(wsBToggle.props.checked, true, "stale /ws-a update must NOT overwrite /ws-b slim=true state");
  assert.equal(wsBToggle.props.disabled, false, "ws-b toggle must stay interactive after stale /ws-a settles");
});

test("P1-2: raw/minimal/fatal 一致性、未受信任项目 scope=auto 写全局不回弹、config-signature 与 DesktopPrewarmManager 指纹对齐", async (t) => {
  const {
    EquaxisServices,
    listExtensionsAndProfile,
    updateExtensionsOrProfile,
    commandsListOperation,
    computeRuntimeConfigSignature,
    DesktopPrewarmManager,
    computePrewarmExtensionFingerprint
  } = await loadTestModules();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-p12-desktop-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  const trustedWs = path.join(tmpDir, "trusted-ws");
  const subDir = path.join(trustedWs, "apps", "web");
  const globalCfg = path.join(tmpDir, "global-config.json");
  fs.mkdirSync(path.join(trustedWs, ".equaxis"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  trustWorkspace(trustedWs);

  const prevSlim = process.env.EQUAXIS_SLIM_EXTENSIONS;
  const prevProfile = process.env.EQUAXIS_PROFILE;
  const prevReq = process.env.EQUAXIS_REQUIRED_EXTENSIONS;
  delete process.env.EQUAXIS_SLIM_EXTENSIONS;
  delete process.env.EQUAXIS_PROFILE;
  delete process.env.EQUAXIS_REQUIRED_EXTENSIONS;
  t.after(() => {
    if (prevSlim === undefined) delete process.env.EQUAXIS_SLIM_EXTENSIONS;
    else process.env.EQUAXIS_SLIM_EXTENSIONS = prevSlim;
    if (prevProfile === undefined) delete process.env.EQUAXIS_PROFILE;
    else process.env.EQUAXIS_PROFILE = prevProfile;
    if (prevReq === undefined) delete process.env.EQUAXIS_REQUIRED_EXTENSIONS;
    else process.env.EQUAXIS_REQUIRED_EXTENSIONS = prevReq;
  });

  // 1) profile === "raw": 0 active 扩展（连 fatal 也不 active），commandsListOperation 不返回任何 extension 命令
  fs.writeFileSync(
    path.join(trustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "raw" } }),
    "utf8"
  );
  const rawList = await listExtensionsAndProfile(trustedWs, services, { repoRoot, globalConfigPath: globalCfg });
  assert.equal(rawList.profile, "raw");
  assert.equal(rawList.extensions.filter((e) => e.active).length, 0, "raw profile must have 0 active extensions");
  const rawCmds = await commandsListOperation({ repoRoot, services, runtimes: new Map() }, { cwd: trustedWs });
  assert.equal(rawCmds.filter((c) => c.source === "extension").length, 0, "raw profile must expose 0 extension commands");

  // 2) minimal + 禁用默认扩展导致 enabledSet 为空 -> 仅保留 fatal，绝不退化放行全部扩展
  fs.writeFileSync(
    path.join(trustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "minimal" },
      extensions: { disabled: ["harness-panel", "dashboard-command", "reliability"] }
    }),
    "utf8"
  );
  const minEmptyList = await listExtensionsAndProfile(trustedWs, services, { repoRoot, globalConfigPath: globalCfg });
  const activeIds = minEmptyList.extensions.filter((e) => e.active).map((e) => e.id).sort();
  const fatalIds = minEmptyList.extensions.filter((e) => e.failureMode === "fatal").map((e) => e.id).sort();
  assert.deepEqual(activeIds, fatalIds, "minimal with empty enabledSet must keep only fatal extensions and never hide fatal");
  const minCmds = await commandsListOperation({ repoRoot, services, runtimes: new Map() }, { cwd: trustedWs });
  const minExtCmdNames = new Set(minCmds.filter((c) => c.source === "extension").map((c) => c.name));
  assert.equal(minExtCmdNames.has("companion"), false, "minimal empty enabledSet must NOT leak companion command");
  assert.equal(minExtCmdNames.has("mode"), true, "disabled list must NOT hide fatal reliability /mode command");

  // 3) 未受信任项目下 scope="auto" 切换 extensions.slim 直接写用户级配置，不写脏项目文件且不回弹
  const untrustedWs = path.join(tmpDir, "untrusted-ws");
  const untrustedGlobalCfg = path.join(tmpDir, "untrusted-global.json");
  fs.mkdirSync(path.join(untrustedWs, ".equaxis"), { recursive: true });
  const untrustedProjPath = path.join(untrustedWs, ".equaxis", "equaxis.json");
  const originalUntrustedProj = JSON.stringify({
    schemaVersion: 1,
    runtime: { profile: "full" },
    extensions: { slim: false }
  });
  fs.writeFileSync(untrustedProjPath, originalUntrustedProj, "utf8");

  const untrustedUpdated = await updateExtensionsOrProfile(
    untrustedWs,
    { slim: true },
    services,
    { repoRoot, globalConfigPath: untrustedGlobalCfg }
  );
  assert.equal(untrustedUpdated.slim, true, "untrusted project auto scope must persist slim=true without bouncing back");
  assert.equal(JSON.parse(fs.readFileSync(untrustedGlobalCfg, "utf8")).extensions.slim, true);
  assert.equal(fs.readFileSync(untrustedProjPath, "utf8"), originalUntrustedProj, "untrusted project file must remain untouched");

  // 4) config-signature 与 DesktopPrewarmManager 统一使用 findEquaxisProjectRoot 并追踪 env & manifest
  fs.writeFileSync(
    path.join(trustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: false } }),
    "utf8"
  );
  const sigBase = computeRuntimeConfigSignature({ cwd: subDir, globalEquaxisConfigFile: globalCfg, env: {} });
  const sigEnvSlim = computeRuntimeConfigSignature({
    cwd: subDir,
    globalEquaxisConfigFile: globalCfg,
    env: { EQUAXIS_SLIM_EXTENSIONS: "1" }
  });
  const sigEnvProf = computeRuntimeConfigSignature({
    cwd: subDir,
    globalEquaxisConfigFile: globalCfg,
    env: { EQUAXIS_PROFILE: "minimal" }
  });
  const sigEnvReq = computeRuntimeConfigSignature({
    cwd: subDir,
    globalEquaxisConfigFile: globalCfg,
    env: { EQUAXIS_REQUIRED_EXTENSIONS: "swarm" }
  });
  assert.notEqual(sigEnvSlim, sigBase);
  assert.notEqual(sigEnvProf, sigBase);
  assert.notEqual(sigEnvReq, sigBase);

  const customManifestPath = path.join(trustedWs, "alt-manifest.json");
  fs.writeFileSync(customManifestPath, JSON.stringify({ schemaVersion: 1, extensions: [] }), "utf8");
  fs.writeFileSync(
    path.join(trustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { slim: false, manifest: "alt-manifest.json" }
    }),
    "utf8"
  );
  const sigManifestA = computeRuntimeConfigSignature({ cwd: subDir, globalEquaxisConfigFile: globalCfg, env: {} });
  assert.notEqual(sigManifestA, sigBase);
  fs.writeFileSync(customManifestPath, JSON.stringify({ schemaVersion: 1, extensions: [{ id: "x" }] }), "utf8");
  const sigManifestB = computeRuntimeConfigSignature({ cwd: subDir, globalEquaxisConfigFile: globalCfg, env: {} });
  assert.notEqual(sigManifestB, sigManifestA, "editing extensions.manifest file must invalidate runtime signature");

  // DesktopPrewarmManager 子目录预热 + 修改父项目配置后 claim 必须失效
  const envBox = {};
  let createSeq = 0;
  const prewarmMgr = new DesktopPrewarmManager({
    host: {
      sessionsCreate: async ({ cwd, permissionMode }) => {
        createSeq += 1;
        return {
          session: {
            id: `warm-s-${createSeq}`,
            path: path.join(tmpDir, `warm-${createSeq}.jsonl`),
            cwd,
            permissionMode: permissionMode ?? "default"
          }
        };
      }
    },
    globalConfigPath: globalCfg,
    env: envBox,
    refillDelayMs: 60_000
  });
  t.after(() => prewarmMgr.dispose());

  const preRes = await prewarmMgr.prewarm({ cwd: subDir, permissionMode: "default" });
  assert.equal(preRes.ok, true);
  const fpPreA = computePrewarmExtensionFingerprint(subDir, { globalConfigPath: globalCfg, env: envBox });
  // 父项目开启 slim -> 子目录预热槽位指纹失配，claim 拒绝复用
  fs.writeFileSync(
    path.join(trustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: true } }),
    "utf8"
  );
  const fpPreB = computePrewarmExtensionFingerprint(subDir, { globalConfigPath: globalCfg, env: envBox });
  assert.notEqual(fpPreB, fpPreA);
  assert.equal(prewarmMgr.claim({ cwd: subDir, permissionMode: "default" }), null);

  // 重新预热后切换 EQUAXIS_PROFILE -> 再次失效
  await prewarmMgr.prewarm({ cwd: subDir, permissionMode: "default" });
  envBox.EQUAXIS_PROFILE = "minimal";
  assert.equal(prewarmMgr.claim({ cwd: subDir, permissionMode: "default" }), null);
});
