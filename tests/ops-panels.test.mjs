import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Theme, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { buildModeSelectOptions, parsePermissionModeSelection, registerPermissionModeCommand } from "../src/harness/permission-cli.mjs";
import { visibleTuiWidth } from "../src/tui/equaxis-tui-view.mjs";
import { MemoryOverlayPanel, formatDreamFeedbackText, renderMemoryPanelLines } from "../src/tui/memory-panel.mjs";
import { SwarmOverlayPanel, renderSwarmPanelLines } from "../src/tui/swarm-panel.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeSandbox(t, prefix = "equaxis-ops-panels-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return dir;
}

function loadStrictPiTheme(themeId = "equaxis-twilight") {
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", `${themeId}.json`), "utf8"));
  const resolveVar = (val, vars, seen = new Set()) => {
    if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
    assert.ok(!seen.has(val));
    seen.add(val);
    return resolveVar(vars[val], vars, seen);
  };
  const fg = {};
  const bg = {};
  for (const [k, v] of Object.entries(raw.colors)) {
    const resolved = resolveVar(v, raw.vars ?? {});
    if (k.endsWith("Bg") || k === "selectedBg") bg[k] = resolved;
    else fg[k] = resolved;
  }
  const realTheme = new Theme(fg, bg, "truecolor", { name: raw.name, appearance: raw.appearance });
  const fgCalls = [];
  const strictProxy = new Proxy(realTheme, {
    get(target, prop, receiver) {
      if (prop === "fg") {
        return (color, text) => {
          fgCalls.push(color);
          assert.notEqual(color, "info", '绝不允许向 theme.fg 传入非法令牌 "info"');
          return target.fg(color, text);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  return { theme: strictProxy, fgCalls };
}

test("SwarmOverlayPanel renders with real Pi 1.8.0 Theme, supports compose, wake/kill confirmations, and mouse", async () => {
  const { theme, fgCalls } = loadStrictPiTheme("equaxis-twilight");

  // 1) 无活跃成员空态引导与双栏宽度约束
  const emptyView = renderSwarmPanelLines({
    overview: { swarmId: "demo", title: "测试蜂巢", workers: [], headSeq: 0 },
    board: [],
    width: 84,
    theme
  });
  assert.match(emptyView.lines.join("\n"), /当前尚未拉起任何命名 Worker/);
  for (const line of emptyView.lines) {
    assert.ok(visibleTuiWidth(line) <= 84, `swarm empty line overflow: ${line}`);
  }

  // 2) 含 Worker 与公共消息板交互
  const sentMessages = [];
  const wakeCalls = [];
  const killCalls = [];
  let dirtyRejectedOnce = false;

  const overview = {
    swarmId: "alpha",
    title: "核心面板联调",
    headSeq: 2,
    totalCostUsd: 0.0234,
    plan: { objective: "完成 CLI 与桌面端统一可视化" },
    workers: [
      { name: "scout-1", role: "worker", state: "waiting", model: "deepseek/deepseek-chat", workspaceMode: "inherit", taskSummary: "扫描测试契约", costUsd: 0.01 },
      { name: "coder-1", role: "helper", state: "stopped", model: "openai/gpt-5", workspaceMode: "worktree", worktreeBranch: "swarm/coder-1", taskSummary: "实现视图组件", costUsd: 0.0134 }
    ]
  };
  const board = [
    { seq: 1, agent: "coordinator", kind: "brief", ts: "2026-12-06T08:00:00Z", text: "@scout-1 请核对测试契约" },
    { seq: 2, agent: "scout-1", kind: "post", ts: "2026-12-06T08:01:00Z", text: "@coordinator 契约已确认" }
  ];

  let doneCalled = false;
  const panel = new SwarmOverlayPanel({
    overview,
    board,
    swarmId: "alpha",
    theme,
    done: () => { doneCalled = true; },
    requestRender: () => {},
    onSendMessage: async (text) => {
      sentMessages.push(text);
      const nextMsg = { seq: 3, agent: "human", kind: "post", ts: "2026-12-06T08:02:00Z", text };
      return { overview: { ...overview, headSeq: 3 }, board: [...board, nextMsg], wokeAgents: ["scout-1"] };
    },
    onWakeWorker: async (workerName) => {
      wakeCalls.push(workerName);
      return { overview, board };
    },
    onKillWorker: async (workerName, force) => {
      killCalls.push({ workerName, force });
      if (!force && !dirtyRejectedOnce) {
        dirtyRejectedOnce = true;
        throw new Error("dirty worktree has unmerged changes");
      }
      return { overview, board };
    }
  });

  for (const w of [88, 64]) {
    const out = panel.render(w);
    assert.match(out.join("\n"), /Equaxis Swarm 蜂巢协同看板/);
    assert.match(out.join("\n"), /@scout-1/);
    assert.match(out.join("\n"), /等待唤醒/);
    for (const line of out) {
      assert.ok(visibleTuiWidth(line) <= w, `swarm line overflow at ${w}: ${line}`);
    }
  }

  // Tab 切换并验证消息板视图
  panel.handleInput("\t");
  assert.equal(panel.activeTab, "roster");
  panel.handleInput("\t");
  assert.equal(panel.activeTab, "board");
  assert.match(panel.render(84).join("\n"), /契约已确认/);
  panel.handleInput("1");
  assert.equal(panel.activeTab, "overview");

  // 鼠标滚轮 & 点击 Tab
  const wheelRes = panel.handleMouse({ type: "wheel", wheelDelta: -3, x: 10, y: 5 });
  assert.equal(wheelRes?.handled, true);
  const tabHit = panel.lastLayout.tabHits.find((t) => t.id === "board");
  const clickTab = panel.handleMouse({ type: "press", button: "left", x: tabHit.startX + 1, y: panel.lastLayout.tabRowY });
  assert.equal(clickTab?.handled, true);
  assert.equal(panel.activeTab, "board");
  panel.handleInput("1");

  // 选中第二个 Worker 并测试唤醒二次确认
  panel.handleInput("j");
  assert.equal(panel.selectedWorker()?.name, "coder-1");
  panel.handleInput("w");
  assert.equal(panel.confirmAction?.type, "wake");
  panel.handleInput("n");
  assert.equal(panel.confirmAction, null);
  panel.handleInput("w");
  panel.handleInput("y");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(wakeCalls, ["coder-1"]);

  // 中止含未合入 Worktree 的 Worker：先安全拦截再二次确认强杀
  panel.handleInput("x");
  assert.equal(panel.confirmAction?.type, "kill");
  assert.equal(panel.confirmAction?.force, false);
  panel.handleInput("y");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(panel.confirmAction?.type, "kill");
  assert.equal(panel.confirmAction?.force, true);
  panel.handleInput("y");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(killCalls, [
    { workerName: "coder-1", force: false },
    { workerName: "coder-1", force: true }
  ]);

  // 内联 Input 发送消息
  panel.handleInput("m");
  assert.equal(panel.composing, true);
  for (const ch of "请汇报进度") panel.handleInput(ch);
  panel.handleInput("\r");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0], /请汇报进度/);

  panel.handleInput("q");
  assert.equal(doneCalled, true);
  assert.ok(fgCalls.length > 0);
});

test("swarm.ts loads 4 deferred tools (defaultActive=false) and /swarm opens centered overlay in TUI", async (t) => {
  const ws = makeSandbox(t, "equaxis-swarm-ext-");
  const { theme } = loadStrictPiTheme("equaxis-obsidian");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevHubDir = process.env.EQUAXIS_HUB_STATE_DIR;
  const prevSwarmId = process.env.EQUAXIS_SWARM_ID;
  const prevSwarmAgent = process.env.EQUAXIS_SWARM_AGENT;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  process.env.EQUAXIS_HUB_STATE_DIR = path.join(ws, ".hub-state");
  process.env.EQUAXIS_SWARM_ID = "test-swarm";
  process.env.EQUAXIS_SWARM_AGENT = "coordinator";
  t.after(async () => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevHubDir === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubDir;
    if (prevSwarmId === undefined) delete process.env.EQUAXIS_SWARM_ID;
    else process.env.EQUAXIS_SWARM_ID = prevSwarmId;
    if (prevSwarmAgent === undefined) delete process.env.EQUAXIS_SWARM_AGENT;
    else process.env.EQUAXIS_SWARM_AGENT = prevSwarmAgent;
  });

  const loaded = await discoverAndLoadExtensions([path.join(repoRoot, ".pi", "extensions", "swarm.ts")], ws, path.join(ws, ".pi", "agent"));
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  assert.equal(ext.tools.size, 4);
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    assert.equal(ext.tools.get(name)?.definition?.defaultActive, false, `${name} must remain defaultActive: false`);
  }

  const swarmCmd = ext.commands.get("swarm");
  const notices = [];
  let captured = null;
  const tuiCtx = {
    cwd: ws,
    mode: "tui",
    hasUI: true,
    ui: {
      theme,
      notify: (msg, level) => notices.push({ msg, level }),
      setStatus: () => {},
      custom: async (factory, opts) => {
        captured = { opts, comp: factory({ requestRender: () => {} }, theme, {}, () => {}) };
      }
    }
  };
  try {
    await swarmCmd.handler("", tuiCtx);
    assert.equal(captured?.opts?.overlay, true);
    assert.equal(captured?.opts?.overlayOptions?.anchor, "center");
    const lines = captured.comp.render(84);
    assert.match(lines.join("\n"), /Equaxis Swarm 蜂巢协同看板/);
    assert.match(lines.join("\n"), /当前尚未拉起任何命名 Worker/);
    for (const line of lines) assert.ok(visibleTuiWidth(line) <= 84);

    // 兼容子命令与非 TUI
    await swarmCmd.handler("title 测试标题", tuiCtx);
    assert.match(notices.at(-1).msg, /测试标题/);
    await swarmCmd.handler("", { ...tuiCtx, mode: "print", hasUI: false });
    assert.match(notices.at(-1).msg, /测试标题/);
  } finally {
    for (const h of ext.handlers.get("session_shutdown") ?? []) {
      await h({}, tuiCtx);
    }
  }
});

test("MemoryOverlayPanel & memory.ts support live Input search, Dream trigger without raw JSON, and backward compat", async (t) => {
  const ws = makeSandbox(t, "equaxis-mem-panel-");
  const { theme } = loadStrictPiTheme("equaxis-celadon");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  // 初始化沙箱工作区内存配置文件（workspace 存储以完全隔离在 tmpdir）
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory" } }),
    "utf8"
  );
  const memDir = path.join(ws, ".equaxis", "memory");
  fs.mkdirSync(path.join(memDir, "notes"), { recursive: true });
  fs.mkdirSync(path.join(memDir, "wiki"), { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "# 长期记忆索引\n- [架构决策](notes/arch.md)\n", "utf8");
  fs.writeFileSync(
    path.join(memDir, "notes", "arch.md"),
    "---\nname: 架构决策\ndescription: Equaxis 浮层设计原则\ntype: project\n---\n\n使用居中圆角发丝边框与主题色锚条。\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(memDir, "wiki", "kv-cache.md"),
    "---\nname: KV Cache 前缀稳定\ndescription: 禁止在动态钩子改写 systemPrompt\ntype: reference\n---\n\n保持 systemPrompt 逐字节稳定。\n",
    "utf8"
  );

  // 直接单元测试 MemoryOverlayPanel
  const dreamCalls = [];
  const searchQueries = [];
  const panel = new MemoryOverlayPanel({
    status: { backend: "file", notesCount: 1, wikiCount: 1, totalEntities: 2, newSessionsSinceDream: 1 },
    health: { ok: true, initialized: true, warnings: [] },
    items: [
      { id: "MEMORY.md", path: "MEMORY.md", name: "MEMORY.md（长期记忆索引）", area: "index", type: "index", content: "# 长期记忆索引" },
      { id: "notes/arch.md", path: "notes/arch.md", name: "架构决策", area: "notes", type: "project", content: "使用居中圆角发丝边框。" }
    ],
    theme,
    done: () => {},
    requestRender: () => {},
    onSearch: async (q) => {
      searchQueries.push(q);
      return q.includes("kv")
        ? [{ id: "wiki/kv-cache.md", path: "wiki/kv-cache.md", name: "KV Cache 前缀稳定", area: "wiki", type: "reference", content: "保持稳定" }]
        : [];
    },
    onTriggerDream: async () => {
      dreamCalls.push("dream");
      return { outcome: { ran: true, stats: { transcriptsScanned: 2, actions: 1 } } };
    }
  });

  const wideLines = panel.render(90);
  assert.match(wideLines.join("\n"), /Equaxis 记忆与知识库/);
  assert.match(wideLines.join("\n"), /架构决策/);
  for (const l of wideLines) assert.ok(visibleTuiWidth(l) <= 90);
  for (const l of panel.render(64)) assert.ok(visibleTuiWidth(l) <= 64);

  // `/` 激活顶部 Pi Input 即时检索
  panel.handleInput("/");
  assert.equal(panel.searchFocused, true);
  panel.handleInput("k");
  panel.handleInput("v");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(searchQueries.at(-1), "kv");
  assert.ok(panel.items.some((it) => it.path === "wiki/kv-cache.md"));
  panel.handleInput("\r");
  assert.equal(panel.searchFocused, false);

  // 按 D 触发 Dream 整理并在浮层内展示中文反馈
  panel.handleInput("D");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dreamCalls.length, 1);
  assert.match(panel.render(90).join("\n"), /Dream 整理完成/);
  assert.match(formatDreamFeedbackText({ ran: false, skippedReason: "dream_locked" }), /已加锁/);

  // 集成加载 .pi/extensions/memory.ts 验证 /memory TUI 浮层与非 TUI 无裸 JSON
  const loaded = await discoverAndLoadExtensions([path.join(repoRoot, ".pi", "extensions", "memory.ts")], ws, path.join(ws, ".pi", "agent"));
  assert.deepEqual(loaded.errors, []);
  const memExt = loaded.extensions[0];
  const memCmd = memExt.commands.get("memory");
  const searchCmd = memExt.commands.get("memory-search");
  const dreamCmd = memExt.commands.get("memory-dream");

  const notices = [];
  let customCaptured = null;
  const tuiCtx = {
    cwd: ws,
    mode: "tui",
    hasUI: true,
    ui: {
      theme,
      notify: (msg, level) => notices.push({ msg, level }),
      custom: async (factory, opts) => {
        customCaptured = { opts, comp: factory({ requestRender: () => {} }, theme, {}, () => {}) };
      }
    }
  };
  await memCmd.handler("", tuiCtx);
  assert.equal(customCaptured?.opts?.overlay, true);
  assert.equal(customCaptured?.opts?.overlayOptions?.anchor, "center");
  const renderedExt = customCaptured.comp.render(88).join("\n");
  assert.match(renderedExt, /KV Cache 前缀稳定/);

  // 非 TUI /memory 与 /memory-dream 不倾倒裸 JSON，/memory-search 兼容
  notices.length = 0;
  await memCmd.handler("", { cwd: ws, mode: "print", hasUI: false, ui: { notify: (msg, level) => notices.push({ msg, level }) } });
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0].msg, /^\s*\{/);
  assert.match(notices[0].msg, /Equaxis 记忆系统/);

  await searchCmd.handler("kv", { cwd: ws, mode: "print", hasUI: false, ui: { notify: (msg, level) => notices.push({ msg, level }) } });
  assert.match(notices.at(-1).msg, /wiki\/kv-cache\.md/);

  await dreamCmd.handler("--if-due", { cwd: ws, mode: "print", hasUI: false, ui: { notify: (msg, level) => notices.push({ msg, level }) } });
  assert.doesNotMatch(notices.at(-1).msg, /^\s*\{/);
});

test("dashboard-command.ts uses centered overlay, fixes render cache bug, renders 3 tabs & mouse with real Pi Theme", async (t) => {
  const ws = makeSandbox(t, "equaxis-dash-panel-");
  const { theme, fgCalls } = loadStrictPiTheme("equaxis-twilight");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const loaded = await discoverAndLoadExtensions([path.join(repoRoot, ".pi", "extensions", "dashboard-command.ts")], ws, path.join(ws, ".pi", "agent"));
  assert.deepEqual(loaded.errors, []);
  const dashCmd = loaded.extensions[0].commands.get("dashboard");
  assert.ok(dashCmd);

  let captured = null;
  const notices = [];
  const tuiCtx = {
    cwd: ws,
    mode: "tui",
    hasUI: true,
    model: { provider: "deepseek", id: "deepseek-chat" },
    getContextUsage: () => ({ tokens: 24000, contextWindow: 128000, percent: 18.75 }),
    sessionManager: {
      getEntries: () => [{ message: { role: "assistant", usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 400, totalTokens: 1900, cost: { total: 0.0042 } } } }]
    },
    ui: {
      theme,
      notify: (msg, level) => notices.push({ msg, level }),
      custom: async (factory, opts) => {
        const comp = factory({ requestRender: () => {} }, theme, {}, () => {});
        captured = { opts, comp };
      }
    }
  };

  await dashCmd.handler("", tuiCtx);
  assert.equal(captured?.opts?.overlay, true);
  assert.equal(captured?.opts?.overlayOptions?.anchor, "center");
  assert.equal(captured?.opts?.overlayOptions?.width, "88%");
  assert.equal(captured?.opts?.overlayOptions?.minWidth, 64);
  assert.equal(captured?.opts?.overlayOptions?.maxHeight, "86%");

  // 验证缓存 Bug 已修复：同宽同偏移同标签连续 render 返回相同数组引用
  const firstFrame = captured.comp.render(92);
  const secondFrame = captured.comp.render(92);
  assert.equal(firstFrame, secondFrame, "DashboardViewer render cache must hit on identical inputs");
  for (const line of firstFrame) {
    assert.ok(visibleTuiWidth(line) <= 92, `dashboard line overflow: ${line}`);
  }

  // Tab 1: 运行时概览包含全部 6 大扩展就绪状态
  const tab1Text = firstFrame.join("\n");
  for (const subName of ["CodeIntel", "Hygiene", "Memory", "Skills", "Sandbox", "Governance"]) {
    assert.ok(tab1Text.includes(subName), `Runtime overview missing ${subName}`);
  }

  // Tab 2: Doctor 体检与按 F 仅看警告/失败异常
  captured.comp.handleInput("\t");
  const doctorAll = captured.comp.render(92);
  assert.notEqual(doctorAll, firstFrame);
  assert.match(doctorAll.join("\n"), /Doctor 体检/);
  captured.comp.handleInput("f");
  const doctorProblems = captured.comp.render(92);
  assert.notEqual(doctorProblems, doctorAll);
  assert.match(doctorProblems.join("\n"), /\[● 开启\]/);

  // Tab 3: 会话费用与上下文
  captured.comp.handleInput("3");
  const usageLines = captured.comp.render(92).join("\n");
  assert.match(usageLines, /deepseek\/deepseek-chat/);
  assert.match(usageLines, /19%/);
  assert.match(usageLines, /\$0\.0042/);

  // handleMouse 滚轮与点击
  assert.equal(captured.comp.handleMouse({ type: "wheel", wheelDelta: 3, x: 5, y: 5 })?.handled, true);
  assert.equal(captured.comp.handleMouse({ type: "press", button: "left", x: 5, y: 1 })?.handled, true);
  assert.equal(fgCalls.includes("info"), false);

  // 向后兼容 --json 与 --plain
  await dashCmd.handler("--json", { cwd: ws, mode: "print", hasUI: false, ui: { notify: (msg, level) => notices.push({ msg, level }) } });
  assert.doesNotThrow(() => JSON.parse(notices.at(-1).msg));
  await dashCmd.handler("--plain", { cwd: ws, mode: "print", hasUI: false, ui: { notify: (msg, level) => notices.push({ msg, level }) } });
  assert.match(notices.at(-1).msg, /Equaxis Runtime Dashboard/);
});

test("task-todos.ts /tasks opens centered Chinese progress overlay in TUI and preserves non-TUI/subcommands", async (t) => {
  const ws = makeSandbox(t, "equaxis-tasks-panel-");
  const { theme } = loadStrictPiTheme("equaxis-twilight");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const loaded = await discoverAndLoadExtensions([path.join(repoRoot, ".pi", "extensions", "task-todos.ts")], ws, path.join(ws, ".pi", "agent"));
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};
  const ext = loaded.extensions[0];
  const todoWrite = ext.tools.get("todo_write").definition;
  const tasksCmd = ext.commands.get("tasks");

  const notices = [];
  let captured = null;
  const tuiCtx = {
    cwd: ws,
    mode: "tui",
    hasUI: true,
    sessionManager: { getSessionId: () => "tasks-ui-s1", getBranch: () => [] },
    ui: {
      theme,
      notify: (msg, level) => notices.push({ msg, level }),
      setStatus: () => {},
      custom: async (factory, opts) => {
        captured = { opts, comp: factory({ requestRender: () => {} }, theme, {}, () => {}) };
      }
    }
  };

  await todoWrite.execute("tw-1", {
    objective: "重构运维交互看板",
    focus: "验证 Tasks 浮层",
    items: [
      { id: "t1", title: "完成 Swarm 浮层", status: "completed", evidence: "ok" },
      { id: "t2", title: "完成 Tasks 浮层", status: "in_progress" },
      { id: "t3", title: "全量测试验收", status: "blocked", blockedBy: ["t2"] }
    ]
  }, undefined, undefined, tuiCtx);

  await tasksCmd.handler("", tuiCtx);
  assert.equal(captured?.opts?.overlay, true);
  assert.equal(captured?.opts?.overlayOptions?.anchor, "center");
  const lines = captured.comp.render(84);
  const text = lines.join("\n");
  assert.match(text, /Equaxis 任务进度看板/);
  assert.match(text, /1\/3 已完成/);
  assert.match(text, /完成 Tasks 浮层/);
  assert.match(text, /前置:t2/);
  for (const line of lines) {
    assert.ok(visibleTuiWidth(line) <= 84, `tasks line overflow: ${line}`);
  }

  // 非 TUI 与带参数保持原样
  await tasksCmd.handler("status", tuiCtx);
  assert.match(notices.at(-1).msg, /Tasks \(1\/3 completed/);
  await tasksCmd.handler("", { ...tuiCtx, mode: "print", hasUI: false });
  assert.match(notices.at(-1).msg, /Tasks \(1\/3 completed/);
});

test("permission-cli.mjs /mode interactive selector displays Simplified Chinese options and bypass policy reason", async () => {
  const hostChoices = buildModeSelectOptions("auto", false, { allowBypassInSandbox: false });
  assert.equal(hostChoices.length, 7);
  const autoOpt = hostChoices.find((c) => c.mode === "auto");
  const bypassOpt = hostChoices.find((c) => c.mode === "bypass");
  const zenOpt = hostChoices.find((c) => c.mode === "zen");
  assert.match(autoOpt.label, /受控自治/);
  assert.match(autoOpt.label, /\[current\]/);
  assert.match(bypassOpt.label, /沙箱跳过/);
  assert.match(bypassOpt.label, /\[sandbox required\]/);
  assert.match(bypassOpt.label, /非隔离沙箱/);
  assert.match(bypassOpt.label, /allowBypassInSandbox/);
  assert.match(zenOpt?.label ?? "", /\[高危无限制\]/);

  for (const opt of hostChoices) {
    assert.equal(parsePermissionModeSelection(opt.label), opt.mode);
  }

  const sandboxChoices = buildModeSelectOptions("bypass", true, { allowBypassInSandbox: true });
  const sbxBypass = sandboxChoices.find((c) => c.mode === "bypass");
  assert.match(sbxBypass.label, /隔离沙箱可用/);
  assert.doesNotMatch(sbxBypass.label, /\[sandbox required\]/);

  // 验证 /mode 交互选择器标题与选择生效
  const commands = new Map();
  let activeMode = "default";
  const selectCalls = [];
  const notices = [];
  registerPermissionModeCommand(
    { registerCommand: (name, def) => commands.set(name, def) },
    {
      getActiveMode: () => activeMode,
      setActiveMode: (m) => { activeMode = m; },
      getConfig: () => ({ reliability: { allowBypassInSandbox: false } }),
      isSandboxed: () => false,
      trace: () => {},
      updateStatus: () => {}
    }
  );
  const modeCmd = commands.get("mode");
  await modeCmd.handler("", {
    hasUI: true,
    mode: "tui",
    ui: {
      notify: (msg, level) => notices.push({ msg, level }),
      select: async (title, options) => {
        selectCalls.push({ title, options });
        return options.find((o) => o.startsWith("plan "));
      }
    }
  });
  assert.equal(selectCalls.length, 1);
  assert.match(selectCalls[0].title, /选择 Equaxis 权限模式/);
  assert.equal(selectCalls[0].options.length, 7);
  assert.equal(activeMode, "plan");
});

test("ops panels respect line-count caps and zero spawnSync / zero theme.fg('info')", () => {
  const swarmLines = fs.readFileSync(path.join(repoRoot, "src/tui/swarm-panel.mjs"), "utf8").split(/\r?\n/).length;
  const memLines = fs.readFileSync(path.join(repoRoot, "src/tui/memory-panel.mjs"), "utf8").split(/\r?\n/).length;
  assert.ok(swarmLines <= 360, `swarm-panel.mjs (${swarmLines}) must be <= 360 lines`);
  assert.ok(memLines <= 360, `memory-panel.mjs (${memLines}) must be <= 360 lines`);

  for (const rel of [
    "src/tui/swarm-panel.mjs",
    "src/tui/memory-panel.mjs",
    ".pi/extensions/swarm.ts",
    ".pi/extensions/memory.ts",
    ".pi/extensions/dashboard-command.ts",
    ".pi/extensions/task-todos.ts",
    "src/harness/permission-cli.mjs"
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const count = src.split(/\r?\n/).length;
    assert.ok(count <= 800, `${rel} (${count}) must be <= 800 lines`);
    assert.doesNotMatch(src, /spawnSync/, `${rel} must not use spawnSync`);
    assert.doesNotMatch(src, /\.fg\(\s*["']info["']/, `${rel} must not pass "info" to theme.fg`);
  }
});
