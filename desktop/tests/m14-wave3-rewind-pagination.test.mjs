import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-m14-w3-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m14-w3-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试退出后最佳努力清理临时构建缓存
  }
});

let compiledPromise = null;

async function loadWave3Modules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const nodeOutDir = path.join(cacheDir, "node");
      const webOutFile = path.join(cacheDir, "renderer-w3.mjs");
      fs.mkdirSync(nodeOutDir, { recursive: true });

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") {
                  return (inner) => create(inner);
                }
                return realCreate((set, get, api) => {
                  api.getInitialState = () => api.getState();
                  return fn(set, get, api);
                });
              };
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          entryPoints: {
            "desktop-runtime": path.join(desktopRoot, "src", "main", "desktop-runtime.ts"),
            "agent-bridge": path.join(desktopRoot, "src", "main", "agent-bridge.ts"),
            "equaxis-services": path.join(desktopRoot, "src", "main", "equaxis-services.ts"),
            "native-client": path.join(desktopRoot, "src", "main", "native-client.ts"),
            "session-rewind-fork": path.join(
              desktopRoot,
              "src",
              "main",
              "agent-bridge",
              "session-rewind-fork.ts"
            )
          },
          outdir: nodeOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { ChatThreadPane } from "./src/renderer/components/ChatThreadPane.tsx";',
              'export { ChatModeView } from "./src/renderer/components/ChatModeView.tsx";',
              'export { LoadOlderMessagesBanner, computeAnchoredScrollTop } from "./src/renderer/components/chat/LoadOlderMessagesBanner.tsx";',
              'export { mergeOlderMessagesWindow, computeTrimmedWindowMeta } from "./src/renderer/store/session-retention.ts";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: webOutFile,
          bundle: true,
          splitting: false,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: [
            "react",
            "react/*",
            "react-dom",
            "react-dom/*",
            "lucide-react",
            "zustand",
            "zustand/*",
            "react-markdown",
            "remark-gfm",
            "shiki",
            "@tanstack/react-virtual"
          ],
          loader: { ".css": "empty" },
          logLevel: "silent"
        })
      ]);

      const [
        runtimeMod,
        bridgeMod,
        servicesMod,
        nativeMod,
        rewindMod,
        uiMod
      ] = await Promise.all([
        import(pathToFileURL(path.join(nodeOutDir, "desktop-runtime.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "agent-bridge.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "equaxis-services.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "native-client.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "session-rewind-fork.mjs")).href),
        import(pathToFileURL(webOutFile).href)
      ]);

      return { runtimeMod, bridgeMod, servicesMod, nativeMod, rewindMod, uiMod };
    })();
  }
  return await compiledPromise;
}

function createIsolatedRuntime(t, DesktopRuntime, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-w3-rt-"));
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  const piHome = path.join(root, "pi-home");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(piHome, ".pi", "agent", "sessions"), { recursive: true });

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(piHome, ".pi", "agent");

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspace,
    uiStateFile: path.join(stateDir, "ui-state.json"),
    schedulesFile: path.join(stateDir, "schedules.json"),
    connectorPoliciesFile: path.join(stateDir, "connector-policies.json"),
    settingsFile: path.join(stateDir, "settings.json"),
    mcpServersFile: path.join(stateDir, "mcp-servers.json"),
    userSkillsDir: path.join(stateDir, "skills"),
    projectsFile: path.join(stateDir, "projects.json"),
    scratchSessionsDir: path.join(stateDir, "scratch-sessions"),
    sessionIndexDbPath: path.join(stateDir, "session-index.sqlite"),
    piAgentHomeDir: piHome,
    autoStartScheduleRunner: false,
    autoStartSessionIndexWatcher: false,
    ...opts
  });

  t.after(async () => {
    try {
      await runtime.dispose();
    } catch {
      // catch-ok: 测试清理时容错关闭运行时
    }
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: Windows 测试目录清理最佳努力容错
    }
  });

  return { root, workspace, stateDir, piHome, runtime };
}

function encodePiDirName(cwd) {
  let resolved = path.resolve(cwd);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: realpath 解析失败时回退到绝对路径
  }
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function writeLargeSessionJsonl(piHome, cwd, sessionId, count) {
  const dir = path.join(piHome, ".pi", "agent", "sessions", encodePiDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `2026-12-06T00-00-00-000Z_${sessionId}.jsonl`);
  const baseMs = Date.parse("2026-12-06T00:00:00.000Z");
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date(baseMs).toISOString(),
      cwd
    })
  ];
  let parentId = null;
  for (let i = 0; i < count; i += 1) {
    const id = `entry-${i}`;
    const role = i % 2 === 0 ? "user" : "assistant";
    const ts = baseMs + (i + 1) * 1000;
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(ts).toISOString(),
        message:
          role === "user"
            ? {
                role: "user",
                content: [{ type: "text", text: `User turn message #${i}` }],
                timestamp: ts
              }
            : {
                role: "assistant",
                content: [{ type: "text", text: `Assistant reply message #${i}` }],
                provider: "mock",
                model: "mock-1",
                stopReason: "stop",
                timestamp: ts
              }
      })
    );
    parentId = id;
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return { filePath, lastTimestampMs: baseMs + (count + 1) * 1000, lastEntryId: parentId };
}

test("M14-6: sessionsReadRange 端到端对 650 条消息无断层向上分页直达第 1 条且缓存随修改失效，越界路径拒绝", async (t) => {
  const { runtimeMod, uiMod } = await loadWave3Modules();
  const { DesktopRuntime } = runtimeMod;
  const { mergeOlderMessagesWindow } = uiMod;
  const { root, workspace, piHome, runtime } = createIsolatedRuntime(t, DesktopRuntime);

  const sessionId = "sess-long-650";
  const { filePath, lastTimestampMs, lastEntryId } = writeLargeSessionJsonl(
    piHome,
    workspace,
    sessionId,
    650
  );

  // 1) 首次全量读取 + 模拟前端 400 条窗口裁切（保留后 400 条，windowStart = 250）
  const full = await runtime.invokeRpc("sessionsRead", { sessionPath: filePath });
  assert.equal(full.messages.length, 650);
  let windowMsgs = full.messages.slice(-400);
  let windowStart = full.messages.length - windowMsgs.length;
  assert.equal(windowStart, 250);
  assert.equal(windowMsgs[0].text, "User turn message #250");

  // 2) 连续向上分页：beforeIndex 250 -> 150 -> 50 -> 0
  const collectedOlderChunks = [];
  while (windowStart > 0) {
    const page = await runtime.invokeRpc("sessionsReadRange", {
      sessionPath: filePath,
      beforeIndex: windowStart,
      limit: 100
    });
    assert.equal(page.totalMessages, 650);
    assert.ok(page.messages.length > 0);
    assert.equal(page.offset + page.messages.length, windowStart);
    collectedOlderChunks.unshift(...page.messages);

    const merged = mergeOlderMessagesWindow({
      currentMessages: windowMsgs,
      olderMessages: page.messages,
      olderOffset: page.offset,
      totalMessages: page.totalMessages,
      maxMessages: 400
    });
    windowMsgs = merged.messages;
    assert.ok(windowMsgs.length <= 400, "任意翻页后内存消息数必须严格 <= 400");
    windowStart = merged.meta.windowStart;
    if (windowStart === 0) {
      assert.equal(page.hasMoreBefore, false);
      assert.equal(merged.meta.hasMoreBefore, false);
      assert.equal(merged.meta.hasMoreAfter, true);
    } else {
      assert.equal(page.hasMoreBefore, true);
    }
  }

  assert.equal(windowStart, 0);
  assert.equal(windowMsgs[0].text, "User turn message #0");
  const stitched = [...collectedOlderChunks, ...full.messages.slice(-400)];
  assert.equal(stitched.length, 650);
  assert.equal(new Set(stitched.map((m) => m.id)).size, 650);
  for (let i = 0; i < 650; i += 1) {
    assert.ok(stitched[i].text.endsWith(`#${i}`), `第 ${i} 条消息应连续无断层`);
  }

  // 3) 向磁盘追加第 651 条消息后，sessionsReadRange LRU 缓存必须基于 mtimeMs/size 自动失效
  const appendedId = "entry-650";
  const appendedTs = lastTimestampMs + 2000;
  fs.appendFileSync(
    filePath,
    `${JSON.stringify({
      type: "message",
      id: appendedId,
      parentId: lastEntryId,
      timestamp: new Date(appendedTs).toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "User turn message #650" }],
        timestamp: appendedTs
      }
    })}\n`,
    "utf8"
  );
  const futureTime = new Date(Date.now() + 2000);
  fs.utimesSync(filePath, futureTime, futureTime);

  const afterAppendPage = await runtime.invokeRpc("sessionsReadRange", {
    sessionPath: filePath,
    offset: 649,
    limit: 10
  });
  assert.equal(afterAppendPage.totalMessages, 651);
  assert.equal(afterAppendPage.messages.length, 2);
  assert.equal(afterAppendPage.messages[1].text, "User turn message #650");

  // 4) 未授权目录 / 非 .jsonl / 越界 symlink 必须严格拒绝
  const unauthorizedFile = path.join(root, "outside.jsonl");
  fs.writeFileSync(unauthorizedFile, `${JSON.stringify({ type: "session", version: 3, id: "x", cwd: workspace })}\n`, "utf8");
  await assert.rejects(
    () => runtime.invokeRpc("sessionsReadRange", { sessionPath: unauthorizedFile, offset: 0, limit: 10 }),
    /Refusing to access session outside authorized Equaxis storage/
  );
  await assert.rejects(
    () => runtime.invokeRpc("sessionsReadRange", { sessionPath: path.join(root, "bad.txt"), offset: 0, limit: 10 }),
    /non-jsonl/
  );

  const symlinkPath = path.join(path.dirname(filePath), "escape-link.jsonl");
  try {
    fs.symlinkSync(unauthorizedFile, symlinkPath, "file");
  } catch {
    // catch-ok: Windows 非管理员环境无权限创建 symlink 时跳过符号链接越界子断言
    return;
  }
  await assert.rejects(
    () => runtime.invokeRpc("sessionsReadRange", { sessionPath: symlinkPath, offset: 0, limit: 10 }),
    /Refusing to access symlinked session outside authorized (?:Equaxis )?storage/
  );
});

test("M14-4: sessionRewind 对活跃运行中 Runtime 先停机、保留配对 toolCall/toolResult 并修复孤儿 parentId 链", async (t) => {
  const { bridgeMod, servicesMod, nativeMod, rewindMod } = await loadWave3Modules();
  const { AgentBridge } = bridgeMod;
  const { EquaxisServices } = servicesMod;
  const { NativeClient } = nativeMod;
  const { parseSessionJsonlContent, repairParentChain } = rewindMod;

  // 1) repairParentChain 孤儿与越界 compaction.firstKeptEntryId 修复验证
  const brokenParsed = parseSessionJsonlContent(
    [
      JSON.stringify({ type: "session", version: 3, id: "s-repair", timestamp: "2026-12-06T00:00:00.000Z", cwd: repoRoot }),
      JSON.stringify({ type: "message", id: "e1", parentId: "missing-root", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1000 } }),
      JSON.stringify({ type: "compaction", id: "e2", parentId: "missing-mid", firstKeptEntryId: "missing-root", summary: "sum", tokensBefore: 10 }),
      "not-valid-json-line"
    ].join("\n")
  );
  const repaired = repairParentChain(brokenParsed.entries);
  assert.equal(repaired[0].parentId, null);
  assert.equal(repaired[1].parentId, "e1");
  assert.equal(repaired[1].firstKeptEntryId, "e2");

  // 2) 活跃运行中会话回滚停机顺序 + 配对 toolCall/toolResult 保留验证
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-w3-bridge-"));
  const workspace = path.join(tmpDir, "repo");
  const piHome = path.join(tmpDir, "pi-home");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(piHome, ".pi", "agent", "sessions"), { recursive: true });

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(piHome, ".pi", "agent");

  let stoppedCount = 0;
  let disposed = false;
  const listeners = new Set();
  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(tmpDir, "nonexistent-native.exe")
  });
  const bridge = new AgentBridge({
    repoRoot,
    piAgentHomeDir: piHome,
    nativeClient,
    services: new EquaxisServices({ repoRoot }),
    settingsFile: path.join(tmpDir, "settings.json"),
    connectorPoliciesFile: path.join(tmpDir, "policies.json"),
    mcpServersFile: path.join(tmpDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tmpDir, "hooks.json"),
    userSkillsDir: path.join(tmpDir, "skills"),
    runtimeSweepIntervalMs: 0,
    backendFactory: () => {
      let alive = true;
      return {
        kind: "pi",
        async start() {},
        async prompt() {
          for (const fn of listeners) fn({ sessionId: "sess-active-tool-rewind", type: "status", isRunning: true });
          return { disposition: "started" };
        },
        async abort() {},
        async compact() {},
        async setModel() {},
        async setThinkingLevel() {},
        async setPermissionMode() {},
        async getState() {
          return { isRunning: true };
        },
        getPendingApprovals: () => [],
        isAlive: () => alive,
        async stop() {
          alive = false;
          stoppedCount += 1;
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onExit() {
          return () => {};
        }
      };
    }
  });

  t.after(async () => {
    if (!disposed) {
      await bridge.dispose();
    }
    await nativeClient.dispose();
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const sid = "sess-active-tool-rewind";
  const dir = path.join(piHome, ".pi", "agent", "sessions", encodePiDirName(workspace));
  fs.mkdirSync(dir, { recursive: true });
  const sessionPath = path.join(dir, `2026-12-06T00-00-00-000Z_${sid}.jsonl`);
  fs.writeFileSync(
    sessionPath,
    [
      JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-06T00:00:00.000Z", cwd: workspace }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-06T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Turn 1" }], timestamp: 1000 } }),
      JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-06T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }], timestamp: 2000 } }),
      JSON.stringify({ type: "message", id: "tr1", parentId: "a1", timestamp: "2026-12-06T00:00:03.000Z", message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok-content" }], isError: false, timestamp: 3000 } }),
      JSON.stringify({ type: "message", id: "u2", parentId: "tr1", timestamp: "2026-12-06T00:00:04.000Z", message: { role: "user", content: [{ type: "text", text: "Turn 2 should be removed" }], timestamp: 4000 } })
    ].join("\n") + "\n",
    "utf8"
  );

  // 拉起活跃 runtime，使其进入 active runtimes 表
  await bridge.agentSend({
    sessionId: sid,
    cwd: workspace,
    sessionFile: sessionPath,
    message: "keep alive",
    permissionMode: "default"
  });
  assert.equal(bridge.getActiveRuntimeCount(), 1);

  const rewindRes = await bridge.sessionRewind({
    sessionId: sid,
    sessionPath,
    targetMessageId: "a1",
    checkpointId: "chk_tool_pair"
  });
  assert.equal(stoppedCount, 1, "执行 sessionRewind 前必须先停止活跃子进程 Runtime");
  assert.equal(bridge.getActiveRuntimeCount(), 0);
  assert.ok(rewindRes.backupPath && fs.existsSync(rewindRes.backupPath), "应创建 .bak 持久化备份");
  assert.equal(rewindRes.detail.messages.length, 2, "应保留 u1 与带配对 toolResult 的 a1");
  assert.equal(rewindRes.detail.messages[1].tools?.[0]?.output, "ok-content");

  await bridge.dispose();
  disposed = true;
});

test("M14-6 UI: ChatThreadPane 与 ChatModeView 顶部分页哨兵 SSR 渲染验证", async () => {
  const { uiMod } = await loadWave3Modules();
  const { ChatThreadPane, ChatModeView, useDesktopStore } = uiMod;

  const sampleMessages = Array.from({ length: 6 }, (_, i) => ({
    id: `ssr-msg-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    text: `Message body ${i}`,
    timestamp: 1_700_000_000_000 + i * 1000
  }));

  useDesktopStore.setState({
    cwd: repoRoot,
    locale: "zh",
    activeSessionId: "sess-ssr-paginated",
    sessions: [
      {
        id: "sess-ssr-paginated",
        path: "/tmp/sess-ssr-paginated.jsonl",
        cwd: repoRoot,
        name: "长会话分页 SSR 测试",
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:05:00.000Z",
        messageCount: 256,
        firstMessage: "Message body 0",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    messagesBySession: {
      "sess-ssr-paginated": sampleMessages
    },
    messageWindowBySession: {
      "sess-ssr-paginated": {
        windowStart: 250,
        totalMessages: 256,
        hasMoreBefore: true,
        hasMoreAfter: false,
        loadingOlder: false
      }
    }
  });

  const threadHtml = renderToStaticMarkup(React.createElement(ChatThreadPane));
  assert.ok(threadHtml.includes('data-testid="load-older-sentinel"'));
  assert.ok(threadHtml.includes('data-testid="load-older-messages-btn"'));
  assert.ok(threadHtml.includes("顶部还有 250 条"));

  const chatModeHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(chatModeHtml.includes('data-testid="load-older-sentinel"'));
  assert.ok(chatModeHtml.includes('data-testid="load-older-messages-btn"'));
  assert.ok(chatModeHtml.includes("顶部还有 250 条"));

  // 验证 plan / bypass 模式下 ChatThreadPane 顶部常驻状态横幅与一键退出按钮（含中英文词条），zen 与 default 模式不显示顶部告警横幅
  for (const [mode, loc, expectedTitle, expectedExit] of [
    ["plan", "zh", "只读规划护栏已开启", "退出规划"],
    ["bypass", "zh", "沙箱免审批已开启", "退出 Bypass"],
    ["bypass", "en", "Sandbox Bypass Active", "Exit Bypass"]
  ]) {
    useDesktopStore.setState({ locale: loc, permissionMode: mode });
    const bannerHtml = renderToStaticMarkup(React.createElement(ChatThreadPane));
    assert.ok(bannerHtml.includes('data-testid="permission-mode-banner"'));
    assert.ok(bannerHtml.includes(`data-permission-mode="${mode}"`));
    assert.ok(bannerHtml.includes('data-testid="exit-permission-mode-btn"'));
    assert.ok(bannerHtml.includes(expectedTitle), `${mode}/${loc} 应渲染横幅标题`);
    assert.ok(bannerHtml.includes(expectedExit), `${mode}/${loc} 应渲染退出按钮文案`);
  }
  for (const [mode, loc] of [
    ["zen", "zh"],
    ["zen", "en"],
    ["default", "zh"]
  ]) {
    useDesktopStore.setState({ locale: loc, permissionMode: mode });
    const hiddenHtml = renderToStaticMarkup(React.createElement(ChatThreadPane));
    assert.equal(hiddenHtml.includes('data-testid="permission-mode-banner"'), false, `${mode}/${loc} 不应渲染顶部告警横幅`);
  }
});

test("sessionForkOperation clamps zen and unauthorized bypass to default while keeping valid inherited modes", async (t) => {
  const forkOutDir = path.join(cacheDir, "fork-perm");
  await build({
    entryPoints: [
      path.join(repoRoot, "desktop/src/main/agent-bridge/session-rewind-fork.ts"),
      path.join(repoRoot, "desktop/src/main/equaxis-services.ts")
    ],
    outbase: path.join(repoRoot, "desktop/src/main"),
    outdir: forkOutDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  const { sessionForkOperation } = await import(
    pathToFileURL(path.join(forkOutDir, "agent-bridge", "session-rewind-fork.mjs")).href
  );
  const { EquaxisServices } = await import(
    pathToFileURL(path.join(forkOutDir, "equaxis-services.mjs")).href
  );
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-fork-perm-"));
  const settingsFile = path.join(tempDir, "desktop-settings.json");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const makeCtx = (parentId, parentMode, { sandboxed, allowBypass }) => {
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ version: 1, code: { allowBypassInSandbox: allowBypass } }),
      "utf8"
    );
    const sessionPath = path.join(tempDir, `${parentId}.jsonl`);
    const nowIso = new Date().toISOString();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: nowIso, cwd: tempDir }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: nowIso, message: { role: "user", content: [{ type: "text", text: "hi" }] } })
    ];
    fs.writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
    const authorizedSessionPaths = new Set([sessionPath]);
    const sessionFiles = new Map([[parentId, sessionPath]]);
    const sessionModes = new Map([[parentId, parentMode]]);
    const services = new EquaxisServices({ repoRoot });
    services.isSandboxed = () => sandboxed;
    const ctx = {
      repoRoot,
      settingsFile,
      services,
      loadPiModule: async () => ({ SessionManager }),
      inMemorySessions: new Map(),
      authorizedSessionPaths,
      sessionFiles,
      sessionModes,
      getSessionPermissionMode: (id) => sessionModes.get(id) ?? "default",
      stopSessionRuntime: async () => {},
      sessionsRead: async ({ sessionPath: p }) => {
        const first = JSON.parse(fs.readFileSync(p, "utf8").split("\n")[0]);
        return {
          session: {
            id: first.id,
            path: p,
            cwd: tempDir,
            permissionMode: sessionModes.get(first.id) ?? "default",
            name: "fork",
            createdAt: nowIso,
            updatedAt: nowIso,
            messageCount: 1,
            firstMessage: "hi",
            isRunning: false
          },
          messages: []
        };
      }
    };
    return { ctx, sessionPath, sessionModes };
  };

  const zenFork = makeCtx("p-zen", "zen", { sandboxed: true, allowBypass: true });
  const zenRes = await sessionForkOperation(zenFork.ctx, { sessionPath: zenFork.sessionPath });
  assert.equal(zenFork.sessionModes.get(zenRes.session.id), "default");

  const bypassUnsandboxed = makeCtx("p-b1", "bypass", { sandboxed: false, allowBypass: true });
  const b1Res = await sessionForkOperation(bypassUnsandboxed.ctx, { sessionPath: bypassUnsandboxed.sessionPath });
  assert.equal(bypassUnsandboxed.sessionModes.get(b1Res.session.id), "default");

  const bypassSettingOff = makeCtx("p-b2", "bypass", { sandboxed: true, allowBypass: false });
  const b2Res = await sessionForkOperation(bypassSettingOff.ctx, { sessionPath: bypassSettingOff.sessionPath });
  assert.equal(bypassSettingOff.sessionModes.get(b2Res.session.id), "default");

  const bypassAllowed = makeCtx("p-b3", "bypass", { sandboxed: true, allowBypass: true });
  const b3Res = await sessionForkOperation(bypassAllowed.ctx, { sessionPath: bypassAllowed.sessionPath });
  assert.equal(bypassAllowed.sessionModes.get(b3Res.session.id), "bypass");

  const planFork = makeCtx("p-plan", "plan", { sandboxed: false, allowBypass: false });
  const planRes = await sessionForkOperation(planFork.ctx, { sessionPath: planFork.sessionPath });
  assert.equal(planFork.sessionModes.get(planRes.session.id), "plan");
});

