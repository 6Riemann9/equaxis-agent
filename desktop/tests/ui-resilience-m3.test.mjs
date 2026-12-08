import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-ui-resilience-m3-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时缓存目录失败时静默忽略
  }
});

let libBundlePromise = null;
async function loadLibModules() {
  if (!libBundlePromise) {
    libBundlePromise = (async () => {
      const outDir = path.join(cacheDir, "libs");
      fs.mkdirSync(outDir, { recursive: true });
      const res = await build({
        entryPoints: {
          ime: path.join(desktopRoot, "src", "renderer", "lib", "useImeSafeEnter.ts"),
          diffLimits: path.join(desktopRoot, "src", "renderer", "lib", "diff-limits.ts")
        },
        outdir: outDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*"],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      const [ime, diffLimits] = await Promise.all([
        import(pathToFileURL(path.join(outDir, "ime.mjs")).href),
        import(pathToFileURL(path.join(outDir, "diffLimits.mjs")).href)
      ]);
      return { ime, diffLimits };
    })();
  }
  return await libBundlePromise;
}

let uiBundlePromise = null;
async function loadUiBundle() {
  if (!uiBundlePromise) {
    uiBundlePromise = (async () => {
      const outfile = path.join(cacheDir, "ui-bundle.mjs");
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

      const xtermStubPlugin = {
        name: "xterm-ssr-stub",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^@xterm\// }, (args) => ({
            path: args.path,
            namespace: "xterm-ssr-stub"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "xterm-ssr-stub" }, () => ({
            contents: "export class Terminal {} export class FitAddon {} export class WebglAddon {}",
            loader: "js"
          }));
        }
      };

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { ComposerBox, executeComposerSubmit } from "./src/renderer/components/ComposerBox.tsx";',
            'export { ComposerQueueDock } from "./src/renderer/components/composer/ComposerQueueDock.tsx";',
            'export { MidTurnSendModeSetting } from "./src/renderer/components/settings/MidTurnSendModeSetting.tsx";',
            'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
            'export { ChatModeView } from "./src/renderer/components/ChatModeView.tsx";',
            'export { SessionSidebar } from "./src/renderer/components/SessionSidebar.tsx";',
            'export { MiniPaneRail } from "./src/renderer/components/MiniPaneRail.tsx";',
            'export { TerminalPane } from "./src/renderer/components/TerminalPane.tsx";',
            'export { App } from "./src/renderer/App.tsx";',
            'export { installGlobalRendererErrorHandlers, formatRendererGlobalError } from "./src/renderer/main.tsx";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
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
        plugins: [zustandWrapperPlugin, xtermStubPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0, "UI 模块编译应零报错");
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await uiBundlePromise;
}

let mainBundlePromise = null;
async function loadMainIndexModule() {
  if (!mainBundlePromise) {
    mainBundlePromise = (async () => {
      const outDir = path.join(cacheDir, "main");
      fs.mkdirSync(outDir, { recursive: true });
      const electronStubPlugin = {
        name: "mock-electron-m3",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^electron$/ }, () => ({
            path: "electron",
            namespace: "mock-electron-m3"
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "mock-electron-m3" }, () => ({
            contents: `
              const noop = () => {};
              const noopObj = new Proxy({}, { get: () => noop });
              export const app = noopObj;
              export const BrowserWindow = function() {};
              export const dialog = noopObj;
              export const globalShortcut = noopObj;
              export const ipcMain = noopObj;
              export const Menu = noopObj;
              export const nativeImage = noopObj;
              export const nativeTheme = noopObj;
              export const Notification = function() {};
              export const powerSaveBlocker = noopObj;
              export const protocol = noopObj;
              export const screen = noopObj;
              export const session = noopObj;
              export const shell = noopObj;
              export const Tray = function() {};
            `,
            loader: "js"
          }));
        }
      };

      const res = await build({
        entryPoints: [path.join(desktopRoot, "src", "main", "index.ts")],
        outdir: outDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["ws", "@earendil-works/*", "fsevents"],
        plugins: [electronStubPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);

      const prevSkip = process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
      process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = "1";
      try {
        return await import(pathToFileURL(path.join(outDir, "index.mjs")).href);
      } finally {
        if (prevSkip === undefined) delete process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
        else process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = prevSkip;
      }
    })();
  }
  return await mainBundlePromise;
}

function makeDiffHunk(lineCount, header = "@@ -1,1 +1,1 @@") {
  return {
    header,
    oldStart: 1,
    oldLines: lineCount,
    newStart: 1,
    newLines: lineCount,
    lines: Array.from({ length: lineCount }, (_, idx) => ({
      type: idx % 3 === 0 ? "add" : idx % 3 === 1 ? "del" : "context",
      oldLine: idx + 1,
      newLine: idx + 1,
      content: `line-${idx + 1}`
    }))
  };
}

// =====================================================================
// D5: IME 安全回车与 Esc-Blur 防护
// =====================================================================
test("D5: isImeComposingKeyEvent 准确识别 isComposing / keyCode 229 / Process，普通按键放行", async () => {
  const { ime } = await loadLibModules();
  const { isImeComposingKeyEvent } = ime;

  assert.equal(isImeComposingKeyEvent(null), false);
  assert.equal(isImeComposingKeyEvent({ key: "Enter" }), false);
  assert.equal(isImeComposingKeyEvent({ key: "Escape", keyCode: 27 }), false);

  assert.equal(isImeComposingKeyEvent({ key: "Enter", isComposing: true }), true);
  assert.equal(
    isImeComposingKeyEvent({ key: "Enter", nativeEvent: { isComposing: true } }),
    true
  );
  assert.equal(isImeComposingKeyEvent({ key: "Enter", keyCode: 229 }), true);
  assert.equal(
    isImeComposingKeyEvent({ key: "a", nativeEvent: { keyCode: 229 } }),
    true
  );
  assert.equal(isImeComposingKeyEvent({ key: "Process" }), true);
});

test("D5: createImeSafeEnterHandlers 与 createEscapeBlurGuard 阻止 IME 提交、支持 Shift+Enter、阻止 Esc 后 blur 误提交", async () => {
  const { ime } = await loadLibModules();
  const { createEscapeBlurGuard, createImeSafeEnterHandlers } = ime;

  const events = [];
  let preventCount = 0;
  let stopCount = 0;
  const guard = createEscapeBlurGuard();
  const handlers = createImeSafeEnterHandlers(
    () => ({
      allowShiftEnter: true,
      stopPropagation: true,
      onEnter: () => events.push("enter"),
      onEscape: () => events.push("escape"),
      onBlur: () => events.push("blur")
    }),
    guard
  );

  // 1. IME 选词回车（keyCode=229 / Process / isComposing）严禁触发提交或 preventDefault
  for (const imeEvt of [
    { key: "Enter", isComposing: true },
    { key: "Enter", nativeEvent: { isComposing: true } },
    { key: "Enter", keyCode: 229 },
    { key: "Process" }
  ]) {
    handlers.handleKeyDown({
      ...imeEvt,
      preventDefault: () => {
        preventCount += 1;
      },
      stopPropagation: () => {
        stopCount += 1;
      }
    });
  }
  assert.deepEqual(events, []);
  assert.equal(preventCount, 0);
  assert.equal(stopCount, 4);

  // 2. Shift+Enter 在 allowShiftEnter=true 时允许换行而不提交
  handlers.handleKeyDown({
    key: "Enter",
    shiftKey: true,
    preventDefault: () => {
      preventCount += 1;
    }
  });
  assert.deepEqual(events, []);
  assert.equal(preventCount, 0);

  // 3. 普通 Enter 提交
  handlers.handleKeyDown({
    key: "Enter",
    shiftKey: false,
    preventDefault: () => {
      preventCount += 1;
    }
  });
  assert.deepEqual(events, ["enter"]);
  assert.equal(preventCount, 1);

  // 4. 按下 Escape 取消后紧邻的 blur 必须被吞掉，不可再触发 blur 提交；再下一次正常 blur 才放行
  handlers.handleKeyDown({
    key: "Escape",
    preventDefault: () => {
      preventCount += 1;
    }
  });
  assert.equal(guard.isEscapeCancelled(), true);
  assert.equal(handlers.isEscapeCancelled(), true);
  handlers.handleBlur({});
  assert.equal(guard.isEscapeCancelled(), false);
  assert.deepEqual(events, ["enter", "escape"]);

  handlers.handleBlur({});
  assert.deepEqual(events, ["enter", "escape", "blur"]);
});

test("D5: 源码接入与组件 SSR 核验（SessionSidebar / MiniPaneRail / TerminalPane / ComposerBox 均使用 useImeSafeEnter 且保留 M2 特性）", async () => {
  for (const rel of [
    "SessionSidebar.tsx",
    "MiniPaneRail.tsx",
    "TerminalPane.tsx",
    "ComposerBox.tsx"
  ]) {
    const src = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", rel), "utf8");
    assert.match(src, /useImeSafeEnter/, `${rel} 必须接入 useImeSafeEnter`);
  }
  const terminalSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "TerminalPane.tsx"),
    "utf8"
  );
  assert.match(terminalSrc, /windowsPty:\s*\{\s*backend:\s*"conpty"\s*\}/);
  assert.match(terminalSrc, /TERMINAL_SHELL_OPTIONS/);

  const { useDesktopStore, ComposerBox, MiniPaneRail, TerminalPane } = await loadUiBundle();
  useDesktopStore.setState({
    locale: "zh",
    minimizedPanes: ["sidechat"],
    openPanes: ["chat"],
    sideChatMessages: [],
    terminalTabs: []
  });
  const composerHtml = renderToStaticMarkup(React.createElement(ComposerBox));
  assert.ok(composerHtml.includes('data-testid="composer-textarea"'));
  const miniRailHtml = renderToStaticMarkup(React.createElement(MiniPaneRail));
  assert.ok(miniRailHtml.includes('data-testid="mini-pane-card-sidechat"'));
  const termHtml = renderToStaticMarkup(React.createElement(TerminalPane, { compact: true }));
  assert.ok(termHtml.length > 0);
});

// =====================================================================
// D4: ComposerBox 草稿保留与 /compact 前置校验
// =====================================================================
test("D4: executeComposerSubmit 在 sendPrompt 抛错或返回 false 时完整保留草稿与附件并报错；成功才清空", async () => {
  const { executeComposerSubmit } = await loadUiBundle();

  const attachment = {
    id: "att-1",
    kind: "file",
    name: "notes.txt",
    mimeType: "text/plain",
    size: 5,
    content: "hello"
  };

  // Case 1: sendPrompt 返回 false
  let draft = "keep my important prompt";
  let attachments = [attachment];
  let submitError = null;
  let submittedCount = 0;

  const okFalse = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-1",
    activeMessagesCount: 1,
    composerDraft: draft,
    attachments,
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => false,
    compactSession: async () => true,
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submittedCount += 1;
    }
  });
  assert.equal(okFalse, false);
  assert.equal(draft, "keep my important prompt");
  assert.equal(attachments.length, 1);
  assert.ok(submitError && submitError.length > 0);
  assert.equal(submittedCount, 0);

  // Case 2: sendPrompt 抛错
  draft = "draft when rejected";
  attachments = [attachment];
  submitError = null;
  const okThrow = await executeComposerSubmit({
    mode: "chat",
    isZh: false,
    activeSessionId: "s-1",
    activeMessagesCount: 2,
    composerDraft: draft,
    attachments,
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => {
      throw new Error("RPC timeout");
    },
    compactSession: async () => true,
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submittedCount += 1;
    }
  });
  assert.equal(okThrow, false);
  assert.equal(draft, "draft when rejected");
  assert.equal(attachments.length, 1);
  assert.equal(submitError, "RPC timeout");
  assert.equal(submittedCount, 0);

  // Case 3: sendPrompt 成功 -> 清空草稿附件并调用 onSubmitted
  const okTrue = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-1",
    activeMessagesCount: 2,
    composerDraft: draft,
    attachments,
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => true,
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submittedCount += 1;
    }
  });
  assert.equal(okTrue, true);
  assert.equal(draft, "");
  assert.deepEqual(attachments, []);
  assert.equal(submitError, null);
  assert.equal(submittedCount, 1);
});

test("D4 (BUG-007): executeComposerSubmit 校验通过后立即乐观清空并加锁防双发，sendPrompt 失败精确回滚且保留期间新输入", async () => {
  const { executeComposerSubmit } = await loadUiBundle();

  const attachment = {
    id: "att-opt-1",
    kind: "file",
    name: "spec.md",
    mimeType: "text/markdown",
    size: 12,
    content: "# spec"
  };

  // Case 1: 乐观清空在 sendPrompt 尚未返回前已生效；同会话互斥锁拦截冷启动并发双发；失败精确回滚
  let draft = "optimistic prompt";
  let attachments = [attachment];
  let submitError = null;
  let submittedCount = 0;
  let sendCalls = 0;
  let resolvePendingSend = null;

  const firstPromise = executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-opt-1",
    activeMessagesCount: 1,
    composerDraft: draft,
    attachments,
    reviewCommentsCount: 0,
    readComposerDraft: () => draft,
    readAttachments: () => attachments,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: () => {
      sendCalls += 1;
      return new Promise((resolve) => {
        resolvePendingSend = resolve;
      });
    },
    compactSession: async () => true,
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submittedCount += 1;
    }
  });

  // 在 sendPrompt 仍在等待冷启动返回期间，输入框与附件已立即清空
  assert.equal(draft, "");
  assert.deepEqual(attachments, []);
  assert.equal(sendCalls, 1);

  // 冷启动卡顿期并发重入提交（即使传入残留草稿闭包）必须被互斥锁拦截
  const duplicateRes = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-opt-1",
    activeMessagesCount: 1,
    composerDraft: "optimistic prompt",
    attachments: [attachment],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => {
      sendCalls += 1;
      return true;
    },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(duplicateRes, false);
  assert.equal(sendCalls, 1);

  // 首个请求最终失败返回 false -> 精确回滚原草稿与附件，不触发 onSubmitted
  resolvePendingSend(false);
  const firstRes = await firstPromise;
  assert.equal(firstRes, false);
  assert.equal(draft, "optimistic prompt");
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].id, "att-opt-1");
  assert.ok(submitError && submitError.length > 0);
  assert.equal(submittedCount, 0);

  // Case 2: 若等待 sendPrompt 返回期间用户又输入了新草稿，成功时绝不覆写新草稿
  draft = "first message";
  attachments = [];
  submitError = null;
  let resolveSecondSend = null;
  const secondPromise = executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-opt-2",
    activeMessagesCount: 1,
    composerDraft: draft,
    attachments,
    reviewCommentsCount: 0,
    readComposerDraft: () => draft,
    readAttachments: () => attachments,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: (u) => {
      attachments = typeof u === "function" ? u(attachments) : u;
    },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: () =>
      new Promise((resolve) => {
        resolveSecondSend = resolve;
      }),
    compactSession: async () => true,
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submittedCount += 1;
    }
  });
  assert.equal(draft, "");
  draft = "next thought typed while sending";
  resolveSecondSend(true);
  const secondRes = await secondPromise;
  assert.equal(secondRes, true);
  assert.equal(draft, "next thought typed while sending");
  assert.equal(submittedCount, 1);
});

test("D4: 运行中支持排队/插队双模式切换、设置项渲染与排队列表修改/取消/插队及自动出队", async () => {
  const {
    useDesktopStore,
    ComposerBox,
    ComposerQueueDock,
    MidTurnSendModeSetting,
    executeComposerSubmit
  } = await loadUiBundle();

  // 1. 设置项渲染验证：包含“排队 / 插队”分段按钮
  const settingHtml = renderToStaticMarkup(
    React.createElement(MidTurnSendModeSetting, {
      isZh: true,
      value: "queue",
      onChange: () => {}
    })
  );
  assert.ok(settingHtml.includes('data-testid="setting-mid-turn-send-mode"'));
  assert.ok(settingHtml.includes("排队") && settingHtml.includes("插队"));

  // 2. executeComposerSubmit：steer 模式透传 streamingBehavior='steer'
  let capturedOpts = null;
  let steerDraft = "请优先检查边界条件";
  const okSteer = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    isRunning: true,
    midTurnSendMode: "steer",
    activeSessionId: "s-running-1",
    activeMessagesCount: 2,
    composerDraft: steerDraft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => { steerDraft = v; },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async (_text, _comments, opts) => { capturedOpts = opts; return true; },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(okSteer, true);
  assert.equal(steerDraft, "");
  assert.equal(capturedOpts?.streamingBehavior, "steer");

  // 3. executeComposerSubmit：queue 模式走 enqueuePrompt，不直接调用 sendPrompt
  let queueDraft = "先记入排队队列";
  let sendCalled = 0;
  let enqueuedPayload = null;
  const okQueue = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    isRunning: true,
    midTurnSendMode: "queue",
    activeSessionId: "s-running-1",
    activeMessagesCount: 2,
    composerDraft: queueDraft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => { queueDraft = v; },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async () => { sendCalled += 1; return true; },
    enqueuePrompt: (p) => { enqueuedPayload = p; return { ...p, id: "q-1", sessionId: "s-running-1", createdAt: 1 }; },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(okQueue, true);
  assert.equal(queueDraft, "");
  assert.equal(sendCalled, 0);
  assert.equal(enqueuedPayload?.text, "先记入排队队列");

  // 4. executeComposerSubmit：queue 模式 + forceSteer (Ctrl+Enter) 直接插队发送
  capturedOpts = null;
  const okForceSteer = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    isRunning: true,
    midTurnSendMode: "queue",
    forceSteer: true,
    activeSessionId: "s-running-1",
    activeMessagesCount: 2,
    composerDraft: "紧急插队",
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: () => {},
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async (_t, _c, opts) => { capturedOpts = opts; return true; },
    enqueuePrompt: () => { throw new Error("should not enqueue on forceSteer"); },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(okForceSteer, true);
  assert.equal(capturedOpts?.streamingBehavior, "steer");

  // 5. SSR 渲染 + Zustand 队列状态机验证（入队/编辑/取消/插队回滚/自然结束自动出队/手动停止不自动出队）
  const sentCalls = [];
  let rejectNextSend = false;
  let abortCalls = 0;
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: {
      agentSend: async (payload) => {
        sentCalls.push(payload);
        if (rejectNextSend) {
          rejectNextSend = false;
          return { accepted: false, disposition: "rejected for test" };
        }
        return { accepted: true, disposition: "accepted" };
      },
      agentAbort: async () => { abortCalls += 1; }
    }
  };
  const prevState = useDesktopStore.getState();
  try {
    const runningSession = {
      id: "s-running-ui",
      path: "/tmp/s-running-ui.jsonl",
      cwd: repoRoot,
      name: "运行中测试会话",
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:01:00Z",
      isRunning: true,
      messageCount: 1
    };
    // 5a. 运行中空草稿仅显示停止按钮
    useDesktopStore.setState({
      locale: "zh",
      sessions: [runningSession],
      activeSessionId: runningSession.id,
      activeSessionPath: runningSession.path,
      activeSessionCwd: runningSession.cwd,
      composerDraft: "",
      queuedPromptsBySession: {},
      streamingSessionIds: [runningSession.id],
      settings: { ...prevState.settings, code: { ...prevState.settings.code, midTurnSendMode: "queue" } }
    });
    const emptyRunningHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(emptyRunningHtml.includes('data-testid="composer-stop-btn"'));
    assert.equal(emptyRunningHtml.includes('data-testid="composer-steer-btn"'), false);
    assert.equal(emptyRunningHtml.includes('data-testid="composer-queue-btn"'), false);
    assert.equal(emptyRunningHtml.includes('data-testid="composer-send-btn"'), false);

    // 5b. 排队模式下非空草稿显示加入排队按钮；切换到 steer 模式显示插队发送按钮
    useDesktopStore.setState({ composerDraft: "补充一点需求" });
    const draftQueueHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(draftQueueHtml.includes('data-testid="composer-queue-btn"'));
    assert.ok(draftQueueHtml.includes('data-testid="composer-stop-btn"'));
    assert.equal(draftQueueHtml.includes('data-testid="composer-steer-btn"'), false);

    useDesktopStore.setState({
      settings: { ...prevState.settings, code: { ...prevState.settings.code, midTurnSendMode: "steer" } }
    });
    const draftSteerHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(draftSteerHtml.includes('data-testid="composer-steer-btn"'));
    assert.equal(draftSteerHtml.includes('data-testid="composer-queue-btn"'), false);

    // 5c. Store 队列操作：入队、修改（含空文本防呆）、渲染右侧三按钮、插队失败回滚、取消与插队
    const q1 = useDesktopStore.getState().enqueuePrompt({ text: "第一条排队消息" });
    const q2 = useDesktopStore.getState().enqueuePrompt({ text: "第二条排队消息" });
    assert.ok(q1 && q2);
    useDesktopStore.getState().updateQueuedPrompt(runningSession.id, q1.id, "  第一条已修改  ");
    useDesktopStore.getState().updateQueuedPrompt(runningSession.id, q1.id, "   ");
    assert.equal(useDesktopStore.getState().queuedPromptsBySession[runningSession.id][0].text, "第一条已修改");

    const dockHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(dockHtml.includes('data-testid="composer-queue-dock"'));
    assert.ok(dockHtml.includes("第一条已修改") && dockHtml.includes("第二条排队消息"));
    assert.ok(dockHtml.includes(`data-testid="queue-edit-btn-${q1.id}"`));
    assert.ok(dockHtml.includes(`data-testid="queue-cancel-btn-${q1.id}"`));
    assert.ok(dockHtml.includes(`data-testid="queue-steer-btn-${q1.id}"`) && dockHtml.includes("插队"));

    // 空闲态下 ComposerQueueDock 显示“立即发送”
    const idleDockHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: runningSession.id,
        items: [q1],
        isRunning: false,
        isZh: true,
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.ok(idleDockHtml.includes("立即发送"));

    // 插队失败时回滚保留到队首
    rejectNextSend = true;
    const failedSteer = await useDesktopStore.getState().steerQueuedPrompt(runningSession.id, q1.id);
    assert.equal(failedSteer, false);
    assert.equal(useDesktopStore.getState().queuedPromptsBySession[runningSession.id]?.[0]?.id, q1.id);

    // 成功插队 q2：移出队列并向 agentSend 透传 streamingBehavior='steer'
    const sentLenBeforeSteer = sentCalls.length;
    const okQueueSteer = await useDesktopStore.getState().steerQueuedPrompt(runningSession.id, q2.id);
    assert.equal(okQueueSteer, true);
    assert.equal(sentCalls[sentLenBeforeSteer]?.streamingBehavior, "steer");
    assert.equal(sentCalls[sentLenBeforeSteer]?.message, "第二条排队消息");
    assert.deepEqual(
      useDesktopStore.getState().queuedPromptsBySession[runningSession.id].map((x) => x.id),
      [q1.id]
    );

    // 移除并重新入队一条待自动发送的消息
    useDesktopStore.getState().removeQueuedPrompt(runningSession.id, q1.id);
    assert.equal(useDesktopStore.getState().queuedPromptsBySession[runningSession.id], undefined);
    const q3 = useDesktopStore.getState().enqueuePrompt({ text: "自然结束后自动发送" });
    assert.ok(q3);

    // 5d. 回合自然结束（status isRunning: false）自动出队并直接发出（不传 streamingBehavior）
    const sentBeforeAuto = sentCalls.length;
    useDesktopStore.getState().handleAgentEvent({
      type: "status",
      sessionId: runningSession.id,
      isRunning: false
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentCalls.length, sentBeforeAuto + 1);
    assert.equal(sentCalls[sentBeforeAuto]?.message, "自然结束后自动发送");
    assert.equal(sentCalls[sentBeforeAuto]?.streamingBehavior, undefined);
    assert.equal(useDesktopStore.getState().queuedPromptsBySession[runningSession.id], undefined);

    // 5e. 用户手动 abortAgent 停止后，随后到达 status(false)/agent_end 不应自动出队
    const q4 = useDesktopStore.getState().enqueuePrompt({ text: "手动停止后应保留待处理" });
    assert.ok(q4);
    await useDesktopStore.getState().abortAgent();
    assert.equal(abortCalls, 1);
    useDesktopStore.getState().handleAgentEvent({
      type: "agent_end",
      sessionId: runningSession.id
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(useDesktopStore.getState().queuedPromptsBySession[runningSession.id]?.[0]?.id, q4.id);
  } finally {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      activeSessionPath: prevState.activeSessionPath,
      activeSessionCwd: prevState.activeSessionCwd,
      composerDraft: prevState.composerDraft,
      queuedPromptsBySession: prevState.queuedPromptsBySession,
      streamingSessionIds: prevState.streamingSessionIds,
      messagesBySession: prevState.messagesBySession,
      settings: prevState.settings
    });
  }
});

test("D4: /compact 前置校验无活跃会话或空会话不发请求并保留草稿；compactSession 失败也保留草稿", async () => {
  const { executeComposerSubmit } = await loadUiBundle();

  let compactCalls = 0;
  let draft = "/compact";
  let submitError = null;
  let submitted = 0;

  // 1. 无活跃会话
  const noSessionRes = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: null,
    activeMessagesCount: 0,
    composerDraft: draft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => {
      compactCalls += 1;
      return true;
    },
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submitted += 1;
    }
  });
  assert.equal(noSessionRes, false);
  assert.equal(compactCalls, 0);
  assert.equal(draft, "/compact");
  assert.match(submitError, /活跃会话/);

  // 2. 有会话但消息为空
  submitError = null;
  const emptyMsgRes = await executeComposerSubmit({
    mode: "code",
    isZh: false,
    activeSessionId: "s-empty",
    activeMessagesCount: 0,
    composerDraft: draft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => {
      compactCalls += 1;
      return true;
    },
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submitted += 1;
    }
  });
  assert.equal(emptyMsgRes, false);
  assert.equal(compactCalls, 0);
  assert.equal(draft, "/compact");
  assert.match(submitError, /no messages/i);

  // 3. compactSession 失败（抛错 / 返回 false）保留 /compact
  const failCompactRes = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-1",
    activeMessagesCount: 3,
    composerDraft: draft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => {
      compactCalls += 1;
      return false;
    },
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submitted += 1;
    }
  });
  assert.equal(failCompactRes, false);
  assert.equal(compactCalls, 1);
  assert.equal(draft, "/compact");
  assert.equal(submitted, 0);

  // 4. compactSession 成功清空 /compact 并触发 onSubmitted
  const okCompactRes = await executeComposerSubmit({
    mode: "code",
    isZh: true,
    activeSessionId: "s-1",
    activeMessagesCount: 3,
    composerDraft: draft,
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (v) => {
      draft = v;
    },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: (e) => {
      submitError = e;
    },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => {
      compactCalls += 1;
      return true;
    },
    setPermissionMode: async () => {},
    onSubmitted: () => {
      submitted += 1;
    }
  });
  assert.equal(okCompactRes, true);
  assert.equal(compactCalls, 2);
  assert.equal(draft, "");
  assert.equal(submitted, 1);
});

// =====================================================================
// D7: 大 Diff 自动折叠 + 行数截断 + ChatModeView 虚拟化
// =====================================================================
test("D7: diff-limits 常量、超过 400 行自动折叠判定与 buildLimitedDiffHunks 500 行截断", async () => {
  const { diffLimits } = await loadLibModules();
  const {
    LARGE_DIFF_AUTO_COLLAPSE_LINES,
    DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT,
    countDiffFileLines,
    shouldAutoCollapseDiffFile,
    buildLimitedDiffHunks
  } = diffLimits;

  assert.equal(LARGE_DIFF_AUTO_COLLAPSE_LINES, 400);
  assert.equal(DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT, 500);

  const file400 = {
    path: "exact400.ts",
    status: "modified",
    added: 200,
    removed: 200,
    binary: false,
    hunks: [makeDiffHunk(400)]
  };
  const file401 = {
    path: "over400.ts",
    status: "modified",
    added: 401,
    removed: 0,
    binary: false,
    hunks: [makeDiffHunk(401)]
  };
  const binaryLarge = {
    path: "blob.bin",
    status: "modified",
    added: 500,
    removed: 0,
    binary: true,
    hunks: []
  };

  assert.equal(countDiffFileLines(file400), 400);
  assert.equal(shouldAutoCollapseDiffFile(file400), false);
  assert.equal(countDiffFileLines(file401), 401);
  assert.equal(shouldAutoCollapseDiffFile(file401), true);
  assert.equal(shouldAutoCollapseDiffFile(binaryLarge), false);

  // 多 hunk 截断：300 + 350 = 650 行，上限 500 -> 第 1 个完整 300，第 2 个截断至 200，保留扩展字段 rawHunkIndex
  const hunks = [
    { ...makeDiffHunk(300, "@@ -1,300 +1,300 @@"), rawHunkIndex: 0 },
    { ...makeDiffHunk(350, "@@ -400,350 +400,350 @@"), rawHunkIndex: 1 }
  ];
  const limited = buildLimitedDiffHunks(hunks, DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT);
  assert.equal(limited.truncated, true);
  assert.equal(limited.renderedLines, 500);
  assert.equal(limited.totalLines, 650);
  assert.equal(limited.hunks.length, 2);
  assert.equal(limited.hunks[0].lines.length, 300);
  assert.equal(limited.hunks[1].lines.length, 200);
  assert.equal(limited.hunks[1].rawHunkIndex, 1);

  const unlimited = buildLimitedDiffHunks([makeDiffHunk(500)], 500);
  assert.equal(unlimited.truncated, false);
  assert.equal(unlimited.renderedLines, 500);
  assert.equal(unlimited.totalLines, 500);
});

test("D7: ChangesPane 对超过 400 行的 Diff 文件默认折叠，小文件正常展开；ChatModeView 接入 useVirtualizer 并正常 SSR 渲染", async () => {
  const { useDesktopStore, ChangesPane, ChatModeView, executeComposerSubmit } = await loadUiBundle();

  useDesktopStore.setState({
    locale: "zh",
    gitStatus: {
      isRepo: true,
      branch: "main",
      ahead: 0,
      behind: 0,
      added: 452,
      removed: 0,
      dirty: true,
      files: [],
      elapsedMs: 1
    },
    gitDiff: {
      cwd: "D:\\repo",
      added: 452,
      removed: 0,
      elapsedMs: 2,
      files: [
        {
          path: "src/small.ts",
          status: "modified",
          added: 2,
          removed: 0,
          binary: false,
          hunks: [
            {
              header: "@@ -1,2 +1,2 @@",
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 2,
              lines: [
                { type: "add", oldLine: null, newLine: 1, content: "SMALL_DIFF_SENTINEL" }
              ]
            }
          ]
        },
        {
          path: "src/huge.ts",
          status: "modified",
          added: 450,
          removed: 0,
          binary: false,
          hunks: [makeDiffHunk(450)]
        }
      ]
    },
    reviewComments: []
  });

  const changesHtml = renderToStaticMarkup(React.createElement(ChangesPane));
  assert.ok(changesHtml.includes("SMALL_DIFF_SENTINEL"), "小文件 Diff 应默认展开渲染内容");
  assert.ok(
    changesHtml.includes('data-testid="diff-auto-collapsed-badge-src/huge.ts"'),
    "超过 400 行的大文件应默认折叠并展示折叠提示徽标"
  );
  assert.equal(
    changesHtml.includes("line-449"),
    false,
    "默认折叠的大文件不得把内部 diff 行直接渲染到 DOM"
  );

  // 验证 ChangesPane 包含截断上限与「已截断显示 ... / ... 行 · 显示全部」按钮文案
  const changesSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChangesPane.tsx"),
    "utf8"
  );
  assert.match(changesSrc, /buildLimitedDiffHunks/);
  assert.match(changesSrc, /DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT/);
  assert.match(changesSrc, /t\("ccs\.changes\.truncatedLines",\s*\{[\s\S]*rendered:\s*limitedResult\.renderedLines[\s\S]*total:\s*limitedResult\.totalLines/);
  const zhCcsChatSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "lib", "locales", "zh", "ccs-chat.ts"),
    "utf8"
  );
  const enCcsChatSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "lib", "locales", "en", "ccs-chat.ts"),
    "utf8"
  );
  assert.match(zhCcsChatSrc, /"ccs\.changes\.truncatedLines":\s*"已截断显示 \{rendered\} \/ \{total\} 行 · 显示全部"/);
  assert.match(enCcsChatSrc, /"ccs\.changes\.truncatedLines":\s*"Showing \{rendered\} \/ \{total\} lines · Show all"/);

  // 验证 ChatModeView 已接入 useVirtualizer 与 measureElement，且空态/消息态 SSR 均不报错
  const chatModeSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatModeView.tsx"),
    "utf8"
  );
  assert.match(chatModeSrc, /useVirtualizer/);
  assert.match(chatModeSrc, /measureElement/);
  assert.equal(/messages\.map\(/.test(chatModeSrc), false, "ChatModeView 不应再直接 messages.map 全量渲染");

  useDesktopStore.setState({
    activeSessionId: "s-chat-1",
    sessions: [
      {
        id: "s-chat-1",
        path: "s-chat-1.jsonl",
        cwd: "D:\\repo",
        name: "Chat",
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T10:00:00.000Z",
        messageCount: 1,
        firstMessage: "hi",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    messagesBySession: {
      "s-chat-1": [
        { id: "m1", role: "user", text: "hi", timestamp: 1 }
      ]
    }
  });
  const chatHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(chatHtml.includes('data-testid="chat-mode-scroll"'));

  // 验证 ChatModeView 在有消息态与空态下开启 splitSessionId 均渲染右侧对照面板
  useDesktopStore.setState({
    topMode: "chat",
    activeSessionId: "s-chat-1",
    splitSessionId: "s-chat-2",
    sessions: [
      {
        id: "s-chat-1",
        path: "s-chat-1.jsonl",
        cwd: "D:\\repo",
        name: "Chat 1",
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T10:00:00.000Z",
        messageCount: 1,
        firstMessage: "hi",
        isRunning: false,
        permissionMode: "default"
      },
      {
        id: "s-chat-2",
        path: "s-chat-2.jsonl",
        cwd: "D:\\repo",
        name: "Chat 2",
        createdAt: "2026-12-05T10:01:00.000Z",
        updatedAt: "2026-12-05T10:01:00.000Z",
        messageCount: 1,
        firstMessage: "compare",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    messagesBySession: {
      "s-chat-1": [{ id: "m1", role: "user", text: "hi", timestamp: 1 }],
      "s-chat-2": [{ id: "m2", role: "user", text: "右边对照内容", timestamp: 2 }]
    }
  });
  const streamSplitHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(streamSplitHtml.includes('data-testid="chat-mode-split-compare"'));
  assert.ok(streamSplitHtml.includes("对比会话"));
  assert.ok(streamSplitHtml.includes("Chat 2"));
  assert.ok(streamSplitHtml.includes('aria-label="关闭分屏对比"'));
  assert.equal(
    streamSplitHtml.split('data-testid="composer-textarea"').length - 1,
    2,
    "开启分屏对比后左右两个对话窗口都应直接拥有可发送输入框，不能设成只读"
  );

  useDesktopStore.setState({
    splitCompareSide: "top",
    messagesBySession: {
      "s-chat-1": [],
      "s-chat-2": [{ id: "m2", role: "user", text: "右边对照内容", timestamp: 2 }]
    }
  });
  const emptySplitHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(emptySplitHtml.includes('data-testid="chat-mode-split-compare"'));
  assert.ok(emptySplitHtml.includes("Chat 2"));
  assert.ok(emptySplitHtml.includes("flex-col"));
  assert.equal(
    emptySplitHtml.split('data-testid="composer-textarea"').length - 1,
    2,
    "欢迎态开启分屏对比也应各自显示独立输入框"
  );

  // 验证 Chat 模式多会话平铺树同时渲染 3 个独立会话窗格
  useDesktopStore.setState({
    topMode: "chat",
    activeSessionId: "s-chat-1",
    splitSessionId: null,
    splitCompareSide: "right",
    chatMaximizedPane: null,
    chatPaneLayout: {
      type: "split",
      id: "split:horizontal:chat__session:s-chat-2+session:s-chat-3",
      direction: "horizontal",
      ratio: 0.5,
      first: { type: "leaf", id: "leaf:chat", pane: "chat" },
      second: {
        type: "split",
        id: "split:vertical:session:s-chat-2__session:s-chat-3",
        direction: "vertical",
        ratio: 0.5,
        first: { type: "leaf", id: "leaf:session:s-chat-2", pane: "session:s-chat-2" },
        second: { type: "leaf", id: "leaf:session:s-chat-3", pane: "session:s-chat-3" }
      }
    },
    sessions: [
      ...useDesktopStore.getState().sessions,
      {
        id: "s-chat-3",
        path: "s-chat-3.jsonl",
        cwd: "D:\\repo",
        name: "Chat 3",
        createdAt: "2026-12-05T10:02:00.000Z",
        updatedAt: "2026-12-05T10:02:00.000Z",
        messageCount: 0,
        firstMessage: "third",
        isRunning: false,
        permissionMode: "default"
      }
    ]
  });
  const chatMultiHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(chatMultiHtml.includes('data-testid="chat-multi-split-root"'));
  assert.ok(chatMultiHtml.includes('data-testid="chat-split-leaf-chat"'));
  assert.ok(chatMultiHtml.includes('data-testid="chat-split-leaf-session:s-chat-2"'));
  assert.ok(chatMultiHtml.includes('data-testid="chat-split-leaf-session:s-chat-3"'));
  assert.ok(chatMultiHtml.includes("Chat 3"));
  assert.equal(
    chatMultiHtml.split('data-testid="composer-textarea"').length - 1,
    3,
    "3 个并存对话窗格必须同时渲染 3 个等高对齐的独立输入框，无需先点击激活"
  );
  assert.equal(chatMultiHtml.includes("tile-activate-session-"), false);

  // 验证按 sessionId 隔离的草稿与定向直发（不污染主会话草稿）
  useDesktopStore.setState({
    activeSessionId: "s-chat-1",
    composerDraft: "main-draft",
    composerDraftsBySession: { "s-chat-1": "main-draft" }
  });
  useDesktopStore.getState().setComposerDraft("hello-tile-2", "s-chat-2");
  assert.equal(useDesktopStore.getState().composerDraft, "main-draft");
  assert.equal(useDesktopStore.getState().composerDraftsBySession["s-chat-2"], "hello-tile-2");

  const recordedSends = [];
  const submitTargetOk = await executeComposerSubmit({
    mode: "code",
    locale: "zh",
    activeSessionId: "s-chat-2",
    targetSessionId: "s-chat-2",
    activeMessagesCount: 1,
    composerDraft: "direct message",
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (val) => useDesktopStore.getState().setComposerDraft(val, "s-chat-2"),
    setAttachments: (upd) => useDesktopStore.getState().setComposerAttachments(upd, "s-chat-2"),
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async (text, _comments, opts) => {
      recordedSends.push({ text, opts });
      return true;
    },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(submitTargetOk, true);
  assert.equal(recordedSends.length, 1);
  assert.equal(recordedSends[0]?.text, "direct message");
  assert.equal(recordedSends[0]?.opts?.targetSessionId, "s-chat-2");

  useDesktopStore.setState({
    composerDraft: "",
    composerDraftsBySession: {},
    splitCompareSide: "right",
    splitSessionId: null,
    chatPaneLayout: { type: "leaf", id: "leaf:chat", pane: "chat" },
    chatMaximizedPane: null
  });
});

// =====================================================================
// D8: 主进程 & 渲染层全局异常兜底 + Bootstrap 重试与横幅展示
// =====================================================================
test("D8: installGlobalProcessErrorHandlers 幂等注册、脱敏输出 stderr 并通知渲染层，dispose 后完整清理", async () => {
  const { installGlobalProcessErrorHandlers, sanitizeProcessErrorText } =
    await loadMainIndexModule();

  const redacted = sanitizeProcessErrorText(
    "Fetch failed Bearer abc.def.ghi apiKey=sk-1234567890abcdef token=mysecret123 https://user:pass@example.com/api"
  );
  assert.equal(redacted.includes("abc.def.ghi"), false);
  assert.equal(redacted.includes("sk-1234567890abcdef"), false);
  assert.equal(redacted.includes("mysecret123"), false);
  assert.equal(redacted.includes("user:pass"), false);
  assert.ok(redacted.includes("[REDACTED]"));

  const mockProc = new EventEmitter();
  const stderrLines = [];
  const notifications = [];

  const h1 = installGlobalProcessErrorHandlers({
    proc: mockProc,
    writeStderr: (line) => stderrLines.push(line),
    notifyRenderer: (ev) => notifications.push(ev)
  });
  assert.equal(h1.installed, true);
  assert.equal(h1.alreadyInstalled, false);

  // 重复安装必须幂等，不重复挂载监听器
  const h2 = installGlobalProcessErrorHandlers({
    proc: mockProc,
    writeStderr: (line) => stderrLines.push(line),
    notifyRenderer: (ev) => notifications.push(ev)
  });
  assert.equal(h2.alreadyInstalled, true);
  assert.equal(mockProc.listenerCount("unhandledRejection"), 1);
  assert.equal(mockProc.listenerCount("uncaughtException"), 1);

  mockProc.emit("unhandledRejection", new Error("Failed with Bearer secretTokenValue999"));
  mockProc.emit("uncaughtException", new Error("Boom with sk-secretKey987654321"));

  assert.equal(stderrLines.length, 2);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].kind, "unhandledRejection");
  assert.equal(notifications[0].message.includes("secretTokenValue999"), false);
  assert.ok(notifications[0].message.includes("[REDACTED]"));
  assert.equal(notifications[1].kind, "uncaughtException");
  assert.equal(notifications[1].message.includes("sk-secretKey987654321"), false);

  h1.dispose();
  assert.equal(mockProc.listenerCount("unhandledRejection"), 0);
  assert.equal(mockProc.listenerCount("uncaughtException"), 0);
});

test("D8: Store initDesktop 失败重置 initializedOnce 并记录 bootstrapError；retryBootstrap 恢复成功且不重复绑定监听；App 展示横幅", async () => {
  const { useDesktopStore, App, installGlobalRendererErrorHandlers } = await loadUiBundle();

  let bootstrapAttempts = 0;
  let onAgentEventCount = 0;
  let onPreviewEventCount = 0;
  let agentListener = null;

  const mockApi = {
    isElectron: false,
    platform: "win32",
    onAgentEvent: (fn) => {
      onAgentEventCount += 1;
      agentListener = fn;
      return () => {};
    },
    onPreviewEvent: () => {
      onPreviewEventCount += 1;
      return () => {};
    },
    getBootstrap: async () => {
      bootstrapAttempts += 1;
      if (bootstrapAttempts === 1) {
        throw new Error("Bridge server unreachable");
      }
      return {
        defaultCwd: "",
        recentWorkspaces: [],
        sandboxed: false
      };
    },
    modelsList: async () => [],
    sessionMetaList: async () => ({}),
    sshHostsList: async () => [],
    settingsGet: async () => null,
    projectsList: async () => []
  };

  const prevWindow = globalThis.window;
  const mockWindow = new EventEmitter();
  mockWindow.innerWidth = 1280;
  mockWindow.equaxis = mockApi;
  mockWindow.addEventListener = (type, fn) => mockWindow.on(type, fn);
  mockWindow.removeEventListener = (type, fn) => mockWindow.off(type, fn);
  mockWindow.matchMedia = () => ({ addEventListener: () => {} });
  globalThis.window = mockWindow;

  try {
    // 1. 首次 initDesktop 失败 -> bootstrapping=false, bootstrapError 可读, 允许重试
    await useDesktopStore.getState().initDesktop();
    let state = useDesktopStore.getState();
    assert.equal(state.bootstrapping, false);
    assert.equal(state.bootstrapError, "Bridge server unreachable");

    // 验证 App 渲染 bootstrapError 与「重试初始化」按钮
    const errHtml = renderToStaticMarkup(React.createElement(App));
    assert.ok(errHtml.includes('data-testid="bootstrap-error-banner"'));
    assert.ok(errHtml.includes("Bridge server unreachable"));
    assert.ok(errHtml.includes('data-testid="retry-bootstrap-btn"'));
    assert.ok(errHtml.includes("重试初始化") || errHtml.includes("Retry Initialization"));

    // 2. 调用 retryBootstrap 恢复成功，清空 bootstrapError，且事件监听器仅绑定一次
    await useDesktopStore.getState().retryBootstrap();
    state = useDesktopStore.getState();
    assert.equal(bootstrapAttempts, 2);
    assert.equal(state.bootstrapping, false);
    assert.equal(state.bootstrapError, null);
    assert.ok(state.bootstrap);
    assert.equal(onAgentEventCount, 1);
    assert.equal(onPreviewEventCount, 1);
    assert.equal(mockWindow.listenerCount("equaxis:ws-reconnected"), 1);

    // 3. 测试全局错误横幅：通过 main.tsx 的全局 window 监听器 + 主进程 system_notice
    const rendererErrHandle = installGlobalRendererErrorHandlers({
      win: mockWindow,
      reportError: (msg) => useDesktopStore.getState().reportGlobalError(msg)
    });
    assert.equal(rendererErrHandle.installed, true);
    assert.equal(
      installGlobalRendererErrorHandlers({ win: mockWindow }).alreadyInstalled,
      true
    );

    mockWindow.emit("unhandledrejection", { reason: new Error("Async UI Boom") });
    assert.equal(useDesktopStore.getState().globalErrorBanner, "Async UI Boom");

    const bannerHtml = renderToStaticMarkup(React.createElement(App));
    assert.ok(bannerHtml.includes('data-testid="global-error-banner"'));
    assert.ok(bannerHtml.includes("Async UI Boom"));
    assert.ok(bannerHtml.includes('data-testid="dismiss-global-error-btn"'));

    useDesktopStore.getState().dismissGlobalError();
    assert.equal(useDesktopStore.getState().globalErrorBanner, null);

    // 主进程兜底转发的 system_notice 也写入 globalErrorBanner
    agentListener?.({
      sessionId: "__desktop_main__",
      type: "system_notice",
      level: "error",
      message: "[unhandledRejection] Main boom"
    });
    assert.equal(useDesktopStore.getState().globalErrorBanner, "[unhandledRejection] Main boom");

    // 忽略 ResizeObserver 浏览器噪声
    useDesktopStore.getState().dismissGlobalError();
    mockWindow.emit("error", { message: "ResizeObserver loop limit exceeded" });
    assert.equal(useDesktopStore.getState().globalErrorBanner, null);

    mockWindow.emit("error", { error: new Error("Sync Window Error") });
    assert.equal(useDesktopStore.getState().globalErrorBanner, "Sync Window Error");

    rendererErrHandle.dispose();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
