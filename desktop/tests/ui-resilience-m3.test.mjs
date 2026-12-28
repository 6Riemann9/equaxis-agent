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
            contents: "export class Terminal {} export class FitAddon {} export class WebglAddon {} export class SearchAddon {} export class WebLinksAddon {}",
            loader: "js"
          }));
        }
      };

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { ComposerBox, executeComposerSubmit } from "./src/renderer/components/ComposerBox.tsx";',
            'export { runInlineMessageEditSubmit } from "./src/renderer/store/slices/session-helpers.ts";',
            'export { submitComposerFromBox, createBoundComposerSubmitCallbacks, applyComposerAttachmentResult, readSessionAttachments, readSessionDraft } from "./src/renderer/components/composer/composer-submit.ts";',
            'export { getComposerUiEntry, setComposerAttachmentErrors, setComposerSubmitError, isComposerSubmitting, isComposerTargetStillActive, resetAllComposerUiState } from "./src/renderer/lib/composer-ui-state.ts";',
            'export { readBrowserFilesToAttachments, ingestDroppedDataTransfer, appendFolderAttachments } from "./src/renderer/lib/composer-attachments.ts";',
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

// =====================================================================
// UX-01 & UX-02 (#244): 会话归属、失败恢复、慢文件读取与跨会话隔离
// =====================================================================
test("UX-01 (#244): 异步提交失败/拒绝精确恢复到原会话并保留新输入；提交中与报错不跨会话阻塞或泄漏，删除后不留僵尸键", async () => {
  const {
    useDesktopStore,
    ComposerBox,
    submitComposerFromBox,
    getComposerUiEntry,
    isComposerSubmitting,
    resetAllComposerUiState
  } = await loadUiBundle();

  resetAllComposerUiState();
  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;

  const attA = { id: "att-a", kind: "file", name: "a.txt", mimeType: "text/plain", size: 4, content: "AAA" };
  const attB = { id: "att-b", kind: "file", name: "b.txt", mimeType: "text/plain", size: 4, content: "BBB" };

  let resolveSendA = null;
  let resolvePerm = null;
  const sendCalls = [];
  const createCalls = [];
  let failCreate = false;
  let createdSeq = 0;

  const mockWindow = {
    equaxis: {
      agentSend: (payload) => {
        sendCalls.push(payload);
        if (payload.sessionId === "s-a" && !resolveSendA) {
          return new Promise((resolve) => {
            resolveSendA = resolve;
          });
        }
        if (payload.sessionId === "s-plan-a") {
          return Promise.resolve({ accepted: false, disposition: "plan rejected A" });
        }
        if (payload.sessionId?.startsWith("s-created-")) {
          return Promise.resolve({ accepted: false, disposition: "created send rejected" });
        }
        return Promise.resolve({ accepted: false, disposition: "rejected " + payload.sessionId });
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: {
          id: sessionPath.includes("s-b") ? "s-b" : "s-a",
          path: sessionPath,
          cwd: repoRoot,
          name: sessionPath.includes("s-b") ? "Session B" : "Session A",
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
          messageCount: 1,
          permissionMode: "default"
        },
        messages: [{ id: "m1", role: "user", text: "init", timestamp: 1 }]
      }),
      sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
      sessionsCreate: async ({ cwd }) => {
        createCalls.push(cwd);
        if (failCreate) throw new Error("create boom");
        createdSeq += 1;
        const id = `s-created-${createdSeq}`;
        return {
          session: {
            id,
            path: `${id}.jsonl`,
            cwd,
            name: id,
            createdAt: "2026-12-17T00:00:00.000Z",
            updatedAt: "2026-12-17T00:00:00.000Z",
            messageCount: 0,
            permissionMode: "default"
          },
          messages: []
        };
      },
      setPermissionMode: () =>
        new Promise((resolve) => {
          resolvePerm = resolve;
        }),
      approvalsList: async () => [],
      projectsList: async () => [{ path: repoRoot, name: "repo", exists: true }],
      sessionMetaList: async () => ({}),
      sessionMetaSet: async () => ({})
    }
  };
  globalThis.window = mockWindow;

  const sA = {
    id: "s-a", path: "s-a.jsonl", cwd: repoRoot, name: "Session A",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: false, messageCount: 1, permissionMode: "default"
  };
  const sB = {
    id: "s-b", path: "s-b.jsonl", cwd: repoRoot, name: "Session B",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: false, messageCount: 1, permissionMode: "default"
  };

  try {
    // 1. A 带附件提交 -> 切到已有草稿与附件的 B -> A 在途期间不阻塞 B，A 拒绝后精确回到 A（且保留 B、保留 A 新输入）
    useDesktopStore.setState({
      locale: "zh",
      cwd: repoRoot,
      topMode: "code",
      registeredProjects: [{ path: repoRoot, name: "repo", exists: true }],
      sessions: [sA, sB],
      activeSessionId: "s-a",
      activeSessionPath: sA.path,
      activeSessionCwd: sA.cwd,
      composerDraft: "msg A",
      composerAttachments: [attA],
      composerDraftsBySession: { "s-a": "msg A", "s-b": "draft B" },
      composerAttachmentsBySession: { "s-a": [attA], "s-b": [attB] },
      messagesBySession: { "s-a": [{ id: "ma", role: "user", text: "init", timestamp: 1 }], "s-b": [] },
      reviewComments: [],
      permissionNotice: null
    });

    const pA = submitComposerFromBox({
      mode: "code",
      locale: "zh",
      fallbackSessionId: "s-a",
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 1,
      forceSteer: false,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      closeMenus: () => {}
    });

    // 等待 agentSend 启动
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(isComposerSubmitting("s-a"), true);
    assert.equal(isComposerSubmitting("s-b"), false);

    // 切到 B 并核对 B 可独立输入与提交（不阻塞）
    await useDesktopStore.getState().selectSession(sB);
    assert.equal(useDesktopStore.getState().activeSessionId, "s-b");
    assert.equal(useDesktopStore.getState().composerDraft, "draft B");
    assert.deepEqual(useDesktopStore.getState().composerAttachments.map((a) => a.id), ["att-b"]);
    const htmlB = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.equal(htmlB.includes('data-testid="composer-submit-error"'), false);

    // 模拟在 A 被异步拒绝前，A 后台又写入了增量输入（或先前切回时追加输入）
    useDesktopStore.getState().setComposerDraft("extra A", "s-a");

    resolveSendA({ accepted: false, disposition: "policy denied A" });
    await pA;

    const stAfter = useDesktopStore.getState();
    // B 完全不受污染
    assert.equal(stAfter.activeSessionId, "s-b");
    assert.equal(stAfter.composerDraft, "draft B");
    assert.equal(stAfter.composerDraftsBySession["s-b"], "draft B");
    assert.deepEqual(stAfter.composerAttachments.map((a) => a.id), ["att-b"]);
    assert.equal(stAfter.permissionNotice, null, "A 的失败不得覆盖激活会话 B 的 permissionNotice");
    assert.equal(getComposerUiEntry("s-b").submitError, null);

    // A 精确恢复原文+新输入+原附件+独立报错，且切回 A 后 ComposerBox 可见报错
    assert.equal(stAfter.composerDraftsBySession["s-a"], "msg A\nextra A");
    assert.deepEqual(stAfter.composerAttachmentsBySession["s-a"].map((a) => a.id), ["att-a"]);
    assert.equal(getComposerUiEntry("s-a").submitError, "policy denied A");
    await useDesktopStore.getState().selectSession(sA);
    const htmlA = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(htmlA.includes("policy denied A"));

    // 2. 删除异步提交中的会话 A，不留僵尸键；若移除的是激活会话则主草稿清空
    resolveSendA = null;
    useDesktopStore.setState({
      activeSessionId: "s-a",
      composerDraft: "will delete",
      composerAttachments: [attA],
      composerDraftsBySession: { "s-a": "will delete", "s-b": "draft B" },
      composerAttachmentsBySession: { "s-a": [attA], "s-b": [attB] }
    });
    const pDelete = submitComposerFromBox({
      mode: "code",
      locale: "zh",
      fallbackSessionId: "s-a",
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 1,
      forceSteer: false,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      closeMenus: () => {}
    });
    await new Promise((r) => setTimeout(r, 15));
    await useDesktopStore.getState().deleteSession("s-a");
    assert.equal(useDesktopStore.getState().composerDraft, "");
    assert.equal(useDesktopStore.getState().composerAttachments.length, 0);
    resolveSendA({ accepted: false, disposition: "deleted A error" });
    await pDelete;
    assert.equal(Object.hasOwn(useDesktopStore.getState().composerDraftsBySession, "s-a"), false);
    assert.equal(Object.hasOwn(useDesktopStore.getState().composerAttachmentsBySession, "s-a"), false);
    assert.equal(getComposerUiEntry("s-a").submitError, null);

    // 3. 欢迎页（null）createSession 失败期间切到 B -> B 无污染
    failCreate = true;
    useDesktopStore.setState({
      sessions: [sB],
      activeSessionId: null,
      activeSessionPath: null,
      composerDraft: "welcome draft",
      composerAttachments: [attA],
      composerDraftsBySession: { "s-b": "draft B" },
      composerAttachmentsBySession: { "s-b": [attB] },
      permissionNotice: null
    });
    // 切换 B 在 createSession await 期间发生（先直接同步切到 B 测 catch 后防护）
    const origCreate = mockWindow.equaxis.sessionsCreate;
    mockWindow.equaxis.sessionsCreate = async () => {
      await useDesktopStore.getState().selectSession(sB);
      throw new Error("create boom");
    };
    await submitComposerFromBox({
      mode: "code",
      locale: "zh",
      fallbackSessionId: null,
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 0,
      forceSteer: false,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      closeMenus: () => {}
    });
    assert.equal(useDesktopStore.getState().activeSessionId, "s-b");
    assert.equal(useDesktopStore.getState().composerDraft, "draft B");
    assert.deepEqual(useDesktopStore.getState().composerAttachments.map((a) => a.id), ["att-b"]);
    assert.equal(getComposerUiEntry("s-b").submitError, null);
    assert.equal(useDesktopStore.getState().permissionNotice, null);

    // 4. 欢迎页 createSession 成功建出 S1 但随后 agentSend 拒绝 -> 恢复到 S1，不污染 B
    failCreate = false;
    mockWindow.equaxis.sessionsCreate = origCreate;
    useDesktopStore.setState({
      sessions: [sB],
      activeSessionId: null,
      activeSessionPath: null,
      composerDraft: "new welcome task",
      composerAttachments: [attA],
      composerDraftsBySession: { "s-b": "draft B" },
      composerAttachmentsBySession: { "s-b": [attB] },
      permissionNotice: null
    });
    await submitComposerFromBox({
      mode: "code",
      locale: "zh",
      fallbackSessionId: null,
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 0,
      forceSteer: false,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      closeMenus: () => {}
    });
    assert.equal(useDesktopStore.getState().activeSessionId, "s-created-1");
    assert.equal(useDesktopStore.getState().composerDraft, "new welcome task");
    assert.deepEqual(useDesktopStore.getState().composerAttachments.map((a) => a.id), ["att-a"]);
    assert.equal(useDesktopStore.getState().composerDraftsBySession["s-b"], "draft B");

    // 5. /plan + body 在 A 提交、setPermissionMode 异步期间切到 B -> 发送仍归属 A 且绝不清空或发往 B
    const sPlanA = { ...sA, id: "s-plan-a", path: "s-plan-a.jsonl" };
    useDesktopStore.setState({
      sessions: [sPlanA, sB],
      activeSessionId: "s-plan-a",
      activeSessionPath: sPlanA.path,
      composerDraft: "/plan analyze carefully",
      composerAttachments: [],
      composerDraftsBySession: { "s-plan-a": "/plan analyze carefully", "s-b": "draft B" },
      composerAttachmentsBySession: { "s-plan-a": [], "s-b": [attB] },
      permissionMode: "default",
      permissionNotice: null
    });
    const sendLenBeforePlan = sendCalls.length;
    const pPlan = submitComposerFromBox({
      mode: "code",
      locale: "zh",
      fallbackSessionId: "s-plan-a",
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 1,
      forceSteer: false,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      closeMenus: () => {}
    });
    await new Promise((r) => setTimeout(r, 10));
    await useDesktopStore.getState().selectSession(sB);
    resolvePerm({ ok: true, mode: "plan" });
    await pPlan;
    assert.equal(sendCalls.length, sendLenBeforePlan + 1);
    assert.equal(sendCalls[sendLenBeforePlan].sessionId, "s-plan-a");
    assert.equal(useDesktopStore.getState().activeSessionId, "s-b");
    assert.equal(useDesktopStore.getState().composerDraft, "draft B");
    assert.equal(useDesktopStore.getState().composerDraftsBySession["s-plan-a"], "/plan analyze carefully");
  } finally {
    resetAllComposerUiState();
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      cwd: prevState.cwd,
      registeredProjects: prevState.registeredProjects,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      activeSessionPath: prevState.activeSessionPath,
      activeSessionCwd: prevState.activeSessionCwd,
      composerDraft: prevState.composerDraft,
      composerAttachments: prevState.composerAttachments,
      composerDraftsBySession: prevState.composerDraftsBySession,
      composerAttachmentsBySession: prevState.composerAttachmentsBySession,
      messagesBySession: prevState.messagesBySession,
      permissionMode: prevState.permissionMode,
      permissionNotice: prevState.permissionNotice
    });
  }
});

test("UX-02 (#244): 慢文件读取/拖放/目录添加完成后切到他会话不串入附件、不覆盖错误、不抢焦点，原会话已删则丢弃", async () => {
  const {
    useDesktopStore,
    ComposerBox,
    applyComposerAttachmentResult,
    readSessionAttachments,
    readBrowserFilesToAttachments,
    getComposerUiEntry,
    setComposerAttachmentErrors,
    resetAllComposerUiState
  } = await loadUiBundle();

  resetAllComposerUiState();
  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;

  let focusCalls = 0;
  let scheduledRaf = null;
  globalThis.window = {
    equaxis: {
      sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
      projectsList: async () => [{ path: repoRoot, name: "repo", exists: true }],
      approvalsList: async () => []
    },
    requestAnimationFrame: (cb) => {
      scheduledRaf = cb;
      cb();
      return 1;
    }
  };

  const sA = {
    id: "att-sa", path: "att-sa.jsonl", cwd: repoRoot, name: "A",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: false, messageCount: 0, permissionMode: "default"
  };
  const sB = {
    id: "att-sb", path: "att-sb.jsonl", cwd: repoRoot, name: "B",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: false, messageCount: 0, permissionMode: "default"
  };

  try {
    useDesktopStore.setState({
      locale: "zh",
      sessions: [sA, sB],
      activeSessionId: "att-sa",
      composerAttachments: [],
      composerAttachmentsBySession: { "att-sa": [], "att-sb": [] }
    });
    setComposerAttachmentErrors("att-sb", ["existing B attach error"]);

    // 模拟在 A 投放文件并开始异步读取（包含一个可读文本文件与一个超限/错误文件触发 errors）
    const slowFile = {
      name: "slow.txt",
      type: "text/plain",
      size: 12,
      text: async () => {
        // 读取期间用户切到 B
        useDesktopStore.setState({
          activeSessionId: "att-sb",
          composerAttachments: useDesktopStore.getState().composerAttachmentsBySession["att-sb"] ?? []
        });
        return "slow content";
      }
    };
    const badFile = new File(["x"], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(badFile, "size", { value: 30 * 1024 * 1024 });

    const res = await readBrowserFilesToAttachments(
      [slowFile, badFile],
      readSessionAttachments(useDesktopStore.getState(), "att-sa"),
      "zh"
    );
    applyComposerAttachmentResult({
      res,
      originId: "att-sa",
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      focusTextarea: () => {
        focusCalls += 1;
      }
    });

    const st = useDesktopStore.getState();
    assert.equal(st.activeSessionId, "att-sb");
    assert.equal(st.composerAttachments.length, 0, "B 不得收到 A 的延迟附件");
    assert.equal((st.composerAttachmentsBySession["att-sb"] ?? []).length, 0);
    assert.deepEqual(
      getComposerUiEntry("att-sb").attachmentErrors,
      ["existing B attach error"],
      "A 的附件报错不得覆盖 B 原有报错"
    );
    assert.equal(focusCalls, 0, "切到 B 后不得触发抢焦点");
    assert.equal(scheduledRaf, null);

    // 验证 A 收到了附件和 A 自己的报错，切回 A 正确渲染
    assert.equal(st.composerAttachmentsBySession["att-sa"].length, 1);
    assert.equal(st.composerAttachmentsBySession["att-sa"][0].name, "slow.txt");
    assert.equal(getComposerUiEntry("att-sa").attachmentErrors.length, 1);
    useDesktopStore.setState({
      activeSessionId: "att-sa",
      composerAttachments: st.composerAttachmentsBySession["att-sa"]
    });
    const htmlBackA = renderToStaticMarkup(React.createElement(ComposerBox, {}));
    assert.ok(htmlBackA.includes("slow.txt"));
    assert.ok(htmlBackA.includes("huge.bin"));

    // 原会话 A 在读取完成前已关闭/删除：不得残留僵尸键
    await useDesktopStore.getState().deleteSession("att-sa");
    assert.equal(useDesktopStore.getState().composerAttachments.length, 0);
    applyComposerAttachmentResult({
      res: {
        added: [{ id: "att-late", kind: "file", name: "late.txt", mimeType: "text/plain", size: 4, content: "late" }],
        errors: ["late error"]
      },
      originId: "att-sa",
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => undefined,
      focusTextarea: () => {
        focusCalls += 1;
      }
    });
    assert.equal(Object.hasOwn(useDesktopStore.getState().composerAttachmentsBySession, "att-sa"), false);
    assert.equal(useDesktopStore.getState().composerAttachments.length, 0);
    assert.equal(focusCalls, 0);
  } finally {
    resetAllComposerUiState();
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      composerAttachments: prevState.composerAttachments,
      composerAttachmentsBySession: prevState.composerAttachmentsBySession
    });
  }
});

test("UX-02 (#198): 空↔非空切换或分屏卸载后，滞后附件/提交回调不得跨会话抢焦点或触发菜单/滚动回调，同时保留分屏正常焦点", async () => {
  const {
    useDesktopStore,
    applyComposerAttachmentResult,
    createBoundComposerSubmitCallbacks,
    isComposerTargetStillActive,
    getComposerUiEntry,
    resetAllComposerUiState
  } = await loadUiBundle();

  resetAllComposerUiState();
  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;

  const pendingRafs = [];
  globalThis.window = {
    requestAnimationFrame: (cb) => {
      pendingRafs.push(cb);
      return pendingRafs.length;
    }
  };

  const sA = {
    id: "ux02-unmount-a", path: "ux02-a.jsonl", cwd: repoRoot, name: "A",
    createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
    isRunning: false, messageCount: 1, permissionMode: "default"
  };
  const sB = {
    id: "ux02-unmount-b", path: "ux02-b.jsonl", cwd: repoRoot, name: "B",
    createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z",
    isRunning: false, messageCount: 0, permissionMode: "default"
  };

  try {
    useDesktopStore.setState({
      locale: "zh",
      sessions: [sA, sB],
      activeSessionId: sB.id,
      composerAttachments: [],
      composerAttachmentsBySession: { [sA.id]: [], [sB.id]: [] }
    });

    // 1. 复现 #198：A 的 ComposerBox 已卸载（mounted=false），即便遗留冻结的 currentPropSessionId===sA.id，
    //    滞后附件失败/成功与提交回调均绝不可抢占 B 的焦点或触发 closeMenus/onSubmitted
    let mountedA = false;
    let focusCalls = 0;
    let closeMenusCalls = 0;
    let submittedCalls = 0;
    assert.equal(
      isComposerTargetStillActive(useDesktopStore.getState(), sA.id, sA.id, mountedA),
      false,
      "已卸载 ComposerBox 即使 prop 仍冻结为旧会话，也必须判定为非活跃"
    );

    applyComposerAttachmentResult({
      res: {
        added: [{ id: "att-a1", kind: "file", name: "slow-a.txt", mimeType: "text/plain", size: 6, content: "from-a" }],
        errors: ["slow-drop-err.txt failed"]
      },
      originId: sA.id,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => sA.id,
      isMounted: () => mountedA,
      focusTextarea: () => {
        focusCalls += 1;
      }
    });
    while (pendingRafs.length > 0) pendingRafs.shift()();
    assert.equal(focusCalls, 0, "已卸载 ComposerBox 的延迟附件回调不得抢焦点");
    assert.equal(useDesktopStore.getState().composerAttachments.length, 0, "B 不得收到 A 的附件");
    assert.equal(useDesktopStore.getState().composerAttachmentsBySession[sA.id]?.length, 1, "A 仍应保留归属附件");
    assert.deepEqual(getComposerUiEntry(sA.id).attachmentErrors, ["slow-drop-err.txt failed"]);
    assert.deepEqual(getComposerUiEntry(sB.id).attachmentErrors, []);

    const boundUnmounted = createBoundComposerSubmitCallbacks({
      initialSessionId: sA.id,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => sA.id,
      isMounted: () => mountedA,
      closeMenus: () => {
        closeMenusCalls += 1;
      },
      onSubmitted: () => {
        submittedCalls += 1;
      }
    });
    assert.equal(boundUnmounted.isStillActive(), false);
    boundUnmounted.closeMenus();
    boundUnmounted.onSubmitted();
    assert.equal(closeMenusCalls, 0, "已卸载 ComposerBox 不得向新会话泄漏 closeMenus");
    assert.equal(submittedCalls, 0, "已卸载 ComposerBox 不得向新会话泄漏 onSubmitted");

    // 2. RAF 竞态：排入 requestAnimationFrame 时仍挂载，但 RAF 执行前卸载 -> RAF 必须放弃聚焦
    let mountedSplit = true;
    applyComposerAttachmentResult({
      res: { added: [], errors: [] },
      originId: sA.id,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => sA.id,
      isMounted: () => mountedSplit,
      focusTextarea: () => {
        focusCalls += 1;
      }
    });
    assert.equal(pendingRafs.length, 1, "存活分屏 ComposerBox 应排入 RAF 聚焦");
    mountedSplit = false;
    while (pendingRafs.length > 0) pendingRafs.shift()();
    assert.equal(focusCalls, 0, "RAF 执行前组件已卸载时不得抢焦点");

    // 3. 合法副分屏非回归：副分屏固定 sessionId=sA 且仍挂载（即便主窗格 activeSessionId=sB），应正常聚焦与回调
    mountedSplit = true;
    assert.equal(
      isComposerTargetStillActive(useDesktopStore.getState(), sA.id, sA.id, mountedSplit),
      true,
      "仍挂载的副分屏固定会话应判定为活跃"
    );
    applyComposerAttachmentResult({
      res: { added: [], errors: [] },
      originId: sA.id,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => sA.id,
      isMounted: () => mountedSplit,
      focusTextarea: () => {
        focusCalls += 1;
      }
    });
    while (pendingRafs.length > 0) pendingRafs.shift()();
    assert.equal(focusCalls, 1, "存活副分屏自身附件完成后应正常聚焦自身输入框");

    const boundSplit = createBoundComposerSubmitCallbacks({
      initialSessionId: sA.id,
      getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => sA.id,
      isMounted: () => mountedSplit,
      closeMenus: () => {
        closeMenusCalls += 1;
      },
      onSubmitted: () => {
        submittedCalls += 1;
      }
    });
    assert.equal(boundSplit.isStillActive(), true);
    boundSplit.closeMenus();
    boundSplit.onSubmitted();
    assert.equal(closeMenusCalls, 1);
    assert.equal(submittedCalls, 1);

    // 4. 静态契约：主窗格 ChatThreadPane / ChatThreadEmptyPane 不得把 targetSessionId 当作固定分屏 prop 传给 ComposerBox
    const threadPaneSrc = fs.readFileSync(
      path.join(desktopRoot, "src", "renderer", "components", "ChatThreadPane.tsx"),
      "utf8"
    );
    const emptyPaneSrc = fs.readFileSync(
      path.join(desktopRoot, "src", "renderer", "components", "chat", "ChatThreadEmptyPane.tsx"),
      "utf8"
    );
    const composerBoxSrc = fs.readFileSync(
      path.join(desktopRoot, "src", "renderer", "components", "ComposerBox.tsx"),
      "utf8"
    );
    assert.equal(
      /<ComposerBox[\s\S]*?sessionId=\{targetSessionId\s*\?\?\s*undefined\}/.test(threadPaneSrc),
      false,
      "ChatThreadPane 不得将主窗格 targetSessionId 固化为 ComposerBox 的 sessionId prop"
    );
    assert.equal(
      /<ComposerBox[\s\S]*?sessionId=\{targetSessionId\s*\?\?\s*undefined\}/.test(emptyPaneSrc),
      false,
      "ChatThreadEmptyPane 不得将主窗格 targetSessionId 固化为 ComposerBox 的 sessionId prop"
    );
    assert.match(composerBoxSrc, /isMountedRef\.current\s*=\s*false/, "ComposerBox 卸载清理必须重置 isMountedRef");
    assert.match(composerBoxSrc, /containerRef\.current\.contains\(/, "ComposerBox 聚焦必须校验 textarea 仍属于当前容器");
  } finally {
    resetAllComposerUiState();
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      composerAttachments: prevState.composerAttachments,
      composerAttachmentsBySession: prevState.composerAttachmentsBySession
    });
  }
});

// =====================================================================
// UX-03 ~ UX-06 (#244): 队列/历史编辑重建指令、首条 /compact 防清空、拒发改稿保护
// =====================================================================
test("UX-03 (#244): 排队 /learn 编辑为普通问题/其他命令后插队与自动出队均按最终文本重建指令并保留附件", async () => {
  const {
    useDesktopStore,
    ComposerQueueDock,
    executeComposerSubmit
  } = await loadUiBundle();

  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;
  const sentCalls = [];
  globalThis.window = {
    equaxis: {
      agentSend: async (payload) => {
        sentCalls.push(payload);
        return { accepted: true, disposition: "started" };
      }
    }
  };

  const session = {
    id: "ux03-s1",
    path: "ux03-s1.jsonl",
    cwd: repoRoot,
    name: "UX03",
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: true,
    messageCount: 1,
    permissionMode: "default"
  };

  try {
    useDesktopStore.setState({
      locale: "zh",
      cwd: repoRoot,
      sessions: [session],
      activeSessionId: session.id,
      streamingSessionIds: [session.id],
      queuedPromptsBySession: {},
      queueHolds: {},
      approvals: [],
      backgroundTasks: null,
      backgroundTasksStale: false,
      queueRecoveryEnabled: null,
      queueRecoveryFailed: false,
      reviewComments: [],
      settings: { ...prevState.settings, code: { ...prevState.settings.code, midTurnSendMode: "queue" } }
    });

    // 1. 携带图片+文本附件入队 /learn OLD_ACTION，生成完整 promptPrefix
    await executeComposerSubmit({
      mode: "code",
      locale: "zh",
      isRunning: true,
      midTurnSendMode: "queue",
      activeSessionId: session.id,
      activeMessagesCount: 1,
      composerDraft: "/learn OLD_ACTION",
      attachments: [
        { id: "f1", kind: "file", name: "note.txt", mimeType: "text/plain", size: 5, content: "NOTES" },
        { id: "img1", kind: "image", name: "p.png", mimeType: "image/png", size: 4, data: "QUJD", previewUrl: "data:image/png;base64,QUJD" }
      ],
      reviewCommentsCount: 0,
      setComposerDraft: () => {},
      setAttachments: () => {},
      setAttachmentErrors: () => {},
      setSubmitError: () => {},
      closeMenus: () => {},
      sendPrompt: useDesktopStore.getState().sendPrompt,
      enqueuePrompt: useDesktopStore.getState().enqueuePrompt,
      compactSession: useDesktopStore.getState().compactSession,
      setPermissionMode: useDesktopStore.getState().setPermissionMode
    });

    const qItem = useDesktopStore.getState().queuedPromptsBySession[session.id][0];
    assert.ok(qItem.promptPrefix.includes("<equaxis_command_instruction>"));
    assert.ok(qItem.promptPrefix.includes("OLD_ACTION"));
    assert.ok(qItem.promptPrefix.includes('<attached_file name="note.txt"'));

    // 渲染态校验（image 附件计入 extras，/learn 被改为普通问题）
    const dockHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: session.id,
        items: [qItem],
        isRunning: true,
        locale: "zh",
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.ok(dockHtml.includes(`data-testid="composer-queue-item-${qItem.id}"`));
    assert.ok(dockHtml.includes("附件"));

    useDesktopStore.getState().updateQueuedPrompt(session.id, qItem.id, "NEW_QUESTION");
    const edited = useDesktopStore.getState().queuedPromptsBySession[session.id][0];
    assert.equal(edited.text, "NEW_QUESTION");
    assert.equal(edited.promptPrefix.includes("OLD_ACTION"), false);
    assert.equal(edited.promptPrefix.includes("<equaxis_command_instruction>"), false);
    assert.ok(edited.promptPrefix.includes('<attached_file name="note.txt"'));

    // 2. 插队 steer 发送 -> 请求不得含旧命令模板或 OLD_ACTION，但必须保留附件与图片
    const steerOk = await useDesktopStore.getState().steerQueuedPrompt(session.id, qItem.id);
    assert.equal(steerOk, true);
    assert.equal(sentCalls[0].message.includes("OLD_ACTION"), false);
    assert.equal(sentCalls[0].message.includes("<equaxis_command_instruction>"), false);
    assert.ok(sentCalls[0].message.includes("NEW_QUESTION"));
    assert.ok(sentCalls[0].message.includes('<attached_file name="note.txt"'));
    assert.equal(sentCalls[0].images?.[0]?.data, "QUJD");

    // 3. 排队 /learn OLD_2 后改为 /grill-me NEW_TOPIC，回合结束后自动出队应发新命令
    const q2 = useDesktopStore.getState().enqueuePrompt({
      text: "/learn OLD_2",
      promptPrefix: "<equaxis_command_instruction>\nOLD_2\n</equaxis_command_instruction>"
    });
    useDesktopStore.getState().updateQueuedPrompt(session.id, q2.id, "/grill-me NEW_TOPIC");
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: session.id });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].message.includes("OLD_2"), false);
    assert.ok(sentCalls[1].message.includes("NEW_TOPIC"));
    assert.ok(sentCalls[1].message.includes("<equaxis_command_instruction>"));
  } finally {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      cwd: prevState.cwd,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      streamingSessionIds: prevState.streamingSessionIds,
      queuedPromptsBySession: prevState.queuedPromptsBySession,
      queueHolds: prevState.queueHolds,
      approvals: prevState.approvals,
      backgroundTasks: prevState.backgroundTasks,
      backgroundTasksStale: prevState.backgroundTasksStale,
      queueRecoveryEnabled: prevState.queueRecoveryEnabled,
      queueRecoveryFailed: prevState.queueRecoveryFailed,
      settings: prevState.settings
    });
  }
});

test("UX-04, UX-05 & UX-06 (#244): 历史编辑重建指令、首条 /compact 不清空会话、拒发/失败/超时保留改稿", async () => {
  const {
    useDesktopStore,
    runInlineMessageEditSubmit
  } = await loadUiBundle();

  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;

  const sentCalls = [];
  const rewindCalls = [];
  const abortCalls = [];
  const compactCalls = [];
  const permCalls = [];
  let rejectSendDisposition = null;
  let sendThrowError = null;
  let permModeError = null;
  let rewindThrow = false;
  let fullHistoryFromDisk = null;
  let onBeforeAgentSend = null;

  globalThis.window = {
    equaxis: {
      agentAbort: async (p) => {
        abortCalls.push(p);
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: {
          id: "ux04-s1", path: sessionPath, cwd: repoRoot, name: "UX04",
          createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
          messageCount: (fullHistoryFromDisk ?? []).length, permissionMode: "default"
        },
        messages: fullHistoryFromDisk ?? []
      }),
      sessionRewind: async (params) => {
        rewindCalls.push(params);
        if (rewindThrow) throw new Error("rewind io failed");
        const cur = fullHistoryFromDisk ?? useDesktopStore.getState().messagesBySession[params.sessionId] ?? [];
        const kept = params.targetMessageId
          ? cur.slice(0, cur.findIndex((m) => m.entryId === params.targetMessageId) + 1)
          : [];
        return {
          detail: {
            session: {
              id: params.sessionId, path: "ux04-s1.jsonl", cwd: repoRoot, name: "UX04",
              createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
              messageCount: kept.length, permissionMode: "default"
            },
            messages: kept
          }
        };
      },
      agentCompact: async (p) => {
        compactCalls.push(p);
        return { ok: true };
      },
      setPermissionMode: async ({ mode }) => {
        permCalls.push(mode);
        if (permModeError) {
          const reason = permModeError;
          permModeError = null;
          return { ok: false, mode, reason };
        }
        return { ok: true, mode };
      },
      agentSend: async (p) => {
        sentCalls.push(p);
        if (onBeforeAgentSend) {
          const cb = onBeforeAgentSend;
          onBeforeAgentSend = null;
          cb();
        }
        if (sendThrowError) {
          const err = sendThrowError;
          sendThrowError = null;
          throw err;
        }
        if (rejectSendDisposition) {
          const msg = rejectSendDisposition;
          rejectSendDisposition = null;
          return { accepted: false, disposition: msg };
        }
        return { accepted: true, disposition: "started" };
      }
    }
  };

  const session = {
    id: "ux04-s1", path: "ux04-s1.jsonl", cwd: repoRoot, name: "UX04",
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    isRunning: false, messageCount: 2, permissionMode: "default"
  };
  const learnCmdPrefix = "<equaxis_command_instruction>\nlearn template\n\nOLD_PARAM\n</equaxis_command_instruction>";
  const fileAttachPrefix = '<attached_file name="demo.ts" path="demo.ts" reference="local_path" />';

  try {
    // -------- UX-05: 首条消息改为 /compact（含运行中、/learn 首条、带前置瞬态 system 提示） --------
    const learnUser1 = {
      id: "u1", entryId: "e-u1", role: "user", text: "/learn foo",
      promptPrefix: learnCmdPrefix, timestamp: 100
    };
    const asst1 = { id: "a1", entryId: "e-a1", role: "assistant", text: "ans 1", timestamp: 200 };
    const sysLocalNotice = { id: "sys-local", role: "system", text: "transient notice", timestamp: 50 };

    for (const msgs of [
      [{ id: "u1", entryId: "e-u1", role: "user", text: "hello", timestamp: 100 }, asst1],
      [learnUser1, asst1],
      [sysLocalNotice, { id: "u1", entryId: "e-u1", role: "user", text: "hello", timestamp: 100 }, asst1]
    ]) {
      const runningSess = { ...session, isRunning: true };
      useDesktopStore.setState({
        locale: "zh",
        cwd: repoRoot,
        sessions: [runningSess],
        activeSessionId: session.id,
        streamingSessionIds: [session.id],
        messagesBySession: { [session.id]: msgs },
        messageWindowBySession: { [session.id]: { hasMoreBefore: false, hasMoreAfter: false } },
        permissionNotice: null
      });
      const ok = await useDesktopStore.getState().rewindAndResendMessage(session.id, "u1", "/compact");
      assert.equal(ok, false);
      assert.equal(abortCalls.length, 0, "空历史 /compact 拦截不应提前中止运行中回合");
      assert.equal(rewindCalls.length, 0, "空历史 /compact 不得调用 sessionRewind");
      assert.equal(compactCalls.length, 0);
      assert.equal(useDesktopStore.getState().messagesBySession[session.id].length, msgs.length);
      assert.match(useDesktopStore.getState().permissionNotice ?? "", /暂无消息记录/);
    }

    // 对照：第二条消息或分页前置确有历史时，/compact 正常回退并执行压缩
    const u2 = { id: "u2", entryId: "e-u2", role: "user", text: "second", timestamp: 300 };
    const a2 = { id: "a2", entryId: "e-a2", role: "assistant", text: "ans 2", timestamp: 400 };
    fullHistoryFromDisk = [learnUser1, asst1, u2, a2];
    useDesktopStore.setState({
      sessions: [session],
      streamingSessionIds: [],
      messagesBySession: { [session.id]: [u2, a2] },
      messageWindowBySession: { [session.id]: { hasMoreBefore: true, hasMoreAfter: false } },
      permissionNotice: null
    });
    const pagedCompactOk = await useDesktopStore.getState().rewindAndResendMessage(session.id, "u2", "/compact");
    assert.equal(pagedCompactOk, true);
    assert.equal(rewindCalls.length, 1);
    assert.equal(rewindCalls[0].targetMessageId, "e-a1");
    assert.equal(compactCalls.length, 1);
    assert.equal(useDesktopStore.getState().messagesBySession[session.id].length, 2);

    // 即使标记 hasMoreBefore=true 但磁盘全量确无前置消息时，sessionsRead 核对后仍拦截在 sessionRewind 之前
    fullHistoryFromDisk = [learnUser1, asst1];
    useDesktopStore.setState({
      sessions: [session],
      messagesBySession: { [session.id]: [learnUser1, asst1] },
      messageWindowBySession: { [session.id]: { hasMoreBefore: true, hasMoreAfter: false } },
      permissionNotice: null
    });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u1", "/compact"), false);
    assert.equal(rewindCalls.length, 1);
    assert.match(useDesktopStore.getState().permissionNotice ?? "", /暂无消息记录/);

    // -------- UX-04: 编辑历史 /learn 的 5 种场景与空校验 --------
    rewindCalls.length = 0;
    sentCalls.length = 0;
    permCalls.length = 0;
    const baseMsgs = () => [
      { id: "u-pre", entryId: "e-pre", role: "user", text: "pre", timestamp: 10 },
      { id: "a-pre", entryId: "e-apre", role: "assistant", text: "a-pre", timestamp: 20 },
      {
        id: "u-learn", entryId: "e-learn", role: "user", text: "/learn OLD_PARAM",
        promptPrefix: `${learnCmdPrefix}\n\n${fileAttachPrefix}`,
        attachments: [{ kind: "file", name: "demo.ts", path: "demo.ts", referenceOnly: true }],
        timestamp: 30
      }
    ];
    fullHistoryFromDisk = baseMsgs();
    useDesktopStore.setState({
      sessions: [session],
      messagesBySession: { [session.id]: baseMsgs() },
      messageWindowBySession: { [session.id]: { hasMoreBefore: false, hasMoreAfter: false } }
    });

    // 无附件 /learn 改空应被拒
    const emptyOnlyMsgs = [
      { id: "u-plain-learn", entryId: "e-pl", role: "user", text: "/learn ONLY", promptPrefix: learnCmdPrefix, timestamp: 30 }
    ];
    useDesktopStore.setState({ messagesBySession: { [session.id]: emptyOnlyMsgs } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-plain-learn", "   "), false);
    assert.equal(rewindCalls.length, 0);

    // 1) 删除命令 -> 清除旧命令块，保留文件附件
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-learn", "PLAIN_QUESTION"), true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: session.id, type: "status", isRunning: false });
    assert.equal(sentCalls[0].message.includes("OLD_PARAM"), false);
    assert.equal(sentCalls[0].message.includes("<equaxis_command_instruction>"), false);
    assert.ok(sentCalls[0].message.includes("PLAIN_QUESTION"));
    assert.ok(sentCalls[0].message.includes(fileAttachPrefix));

    // 2) 换无前缀命令 /plan -> 清除旧 /learn 并切 plan
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-learn", "/plan NEW_PLAN"), true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: session.id, type: "status", isRunning: false });
    assert.deepEqual(permCalls, ["plan"]);
    assert.equal(sentCalls[1].message.includes("OLD_PARAM"), false);
    assert.equal(sentCalls[1].message.includes("<equaxis_command_instruction>"), false);
    assert.ok(sentCalls[1].message.includes("/plan NEW_PLAN"));

    // 3) 换为 /grill-me NEW_TOPIC -> 新命令块替换旧块
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-learn", "/grill-me NEW_TOPIC"), true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: session.id, type: "status", isRunning: false });
    assert.equal(sentCalls[2].message.includes("OLD_PARAM"), false);
    assert.ok(sentCalls[2].message.includes("NEW_TOPIC"));
    assert.ok(sentCalls[2].message.includes("<equaxis_command_instruction>"));

    // 4) 只改参数 /learn UPDATED_PARAM
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-learn", "/learn UPDATED_PARAM"), true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: session.id, type: "status", isRunning: false });
    assert.equal(sentCalls[3].message.includes("OLD_PARAM"), false);
    assert.ok(sentCalls[3].message.includes("UPDATED_PARAM"));

    // 5) 原样重试
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    assert.equal(await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-learn", "/learn OLD_PARAM"), true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: session.id, type: "status", isRunning: false });
    assert.ok(sentCalls[4].message.includes("OLD_PARAM"));
    assert.ok(sentCalls[4].message.includes("<equaxis_command_instruction>"));

    // -------- UX-06: 被拒绝 / 失败 / 超时时保留改稿和恢复入口且绝不自动重发 --------
    // 6a) 消息仍在时（如首条 /compact 拦截或 rewind 抛出） -> 保持 editingMessageId 不关闭
    let editingId = "u1";
    let settledCount = 0;
    useDesktopStore.setState({
      messagesBySession: { [session.id]: [{ id: "u1", entryId: "e-u1", role: "user", text: "hi", timestamp: 1 }] }
    });
    const rejectedBeforeRewind = await runInlineMessageEditSubmit({
      sessionId: session.id,
      messageId: "u1",
      nextText: "/compact",
      rewindAndResendMessage: useDesktopStore.getState().rewindAndResendMessage,
      getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
      setEditingMessageId: (upd) => { editingId = upd(editingId); },
      onSettled: () => { settledCount += 1; }
    });
    assert.equal(rejectedBeforeRewind, false);
    assert.equal(settledCount, 1);
    assert.equal(editingId, "u1", "拦截返回 false 且消息未删除时不得关闭行内编辑器");

    const thrownRes = await runInlineMessageEditSubmit({
      sessionId: session.id,
      messageId: "u1",
      nextText: "timeout draft",
      rewindAndResendMessage: async () => { throw new Error("timeout"); },
      getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
      setEditingMessageId: (upd) => { editingId = upd(editingId); },
      onSettled: () => { settledCount += 1; }
    });
    assert.equal(thrownRes, false);
    assert.equal(settledCount, 2);
    assert.equal(editingId, "u1", "异常/超时且消息仍在时不得关闭行内编辑器");

    // 6a-2) sessionRewind 自身抛错（未回滚） -> 真实 rewindAndResendMessage 返回 false 且保留编辑框
    rewindThrow = true;
    editingId = "u-learn";
    useDesktopStore.setState({ messagesBySession: { [session.id]: baseMsgs() } });
    const rewindFailRes = await runInlineMessageEditSubmit({
      sessionId: session.id,
      messageId: "u-learn",
      nextText: "DRAFT_BEFORE_REWIND_FAIL",
      rewindAndResendMessage: useDesktopStore.getState().rewindAndResendMessage,
      getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
      setEditingMessageId: (upd) => { editingId = upd(editingId); },
      onSettled: () => { settledCount += 1; }
    });
    rewindThrow = false;
    assert.equal(rewindFailRes, false);
    assert.equal(editingId, "u-learn");

    // 6b) sessionRewind 成功删掉消息后，agentSend 被 policy 拒绝 -> 改稿回填到底部草稿框，不得自动重发
    const sentBeforeDeny = sentCalls.length;
    editingId = "u-learn";
    rejectSendDisposition = "denied after rewind";
    useDesktopStore.setState({
      composerDraft: "",
      composerDraftsBySession: {},
      messagesBySession: { [session.id]: baseMsgs() }
    });
    const deniedAfterRewind = await runInlineMessageEditSubmit({
      sessionId: session.id,
      messageId: "u-learn",
      nextText: "REVISED_MUST_SURVIVE",
      rewindAndResendMessage: useDesktopStore.getState().rewindAndResendMessage,
      getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
      setEditingMessageId: (upd) => { editingId = upd(editingId); },
      onSettled: () => { settledCount += 1; }
    });
    assert.equal(deniedAfterRewind, false);
    assert.equal(sentCalls.length, sentBeforeDeny + 1, "不得自动重发");
    assert.equal(editingId, null, "气泡已回退移除时清理悬空编辑态并退回到底部草稿");
    assert.equal(useDesktopStore.getState().composerDraft, "REVISED_MUST_SURVIVE");
    assert.equal(useDesktopStore.getState().composerDraftsBySession[session.id], "REVISED_MUST_SURVIVE");

    // 6c) UX-06 回归：带附件/图片/引用/文件引用/代码评审批注的消息在 rewind 后遭拒发 -> 全部附件与改稿完整恢复，且不清空独立草稿/附件/批注
    const keepAttachment = {
      id: "att-keep-independent",
      kind: "file",
      name: "keep-independent.txt",
      mimeType: "text/plain",
      size: 9,
      content: "KEEP_BODY"
    };
    const keepComment = {
      id: "rc-keep-independent",
      filePath: "src/keep.ts",
      side: "new",
      line: 7,
      body: "keep independent comment",
      createdAt: 10
    };
    const origComment = {
      id: "rc-orig-rewind",
      filePath: "src/app.ts",
      side: "new",
      line: 42,
      body: "fix edge case",
      createdAt: 20
    };
    const richUserMsg = {
      id: "u-rich",
      entryId: "e-u-rich",
      role: "user",
      text: "original text",
      attachments: [
        { kind: "file", name: "ux06-attach.txt" },
        { kind: "image", name: "shot.png", mimeType: "image/png", previewUrl: "data:image/png;base64,QUJD" },
        { kind: "folder", name: "docs", path: "C:\\repo\\docs" },
        { kind: "quote", name: "quoted snippet", content: "quoted snippet\nline 2" },
        { kind: "file", name: "big.bin", mimeType: "application/octet-stream", size: 2048, path: "C:\\repo\\big.bin", referenceOnly: true }
      ],
      images: [{ type: "image", data: "QUJD", mimeType: "image/png", name: "shot.png" }],
      reviewComments: [origComment],
      promptPrefix: [
        '<attached_file name="ux06-attach.txt" size="18 B">\nUX06_BODY_1\nline2\n</attached_file>',
        '<attached_folder path="C:\\repo\\docs" />',
        "<equaxis_quote>\nquoted snippet\nline 2\n</equaxis_quote>",
        '<attached_file name="big.bin" path="C:\\repo\\big.bin" size="2.0 KB" mime="application/octet-stream" reference="local_path" />'
      ].join("\n\n"),
      timestamp: 400
    };
    const richMsgs = () => [
      { id: "u0", entryId: "e-u0", role: "user", text: "first", timestamp: 100 },
      { id: "a0", entryId: "e-a0", role: "assistant", text: "ok", timestamp: 200 },
      richUserMsg
    ];

    const sentBefore6c = sentCalls.length;
    rejectSendDisposition = "UX06_POLICY_REJECTED";
    useDesktopStore.setState({
      activeSessionId: session.id,
      composerDraft: "INDEPENDENT_DRAFT_KEEP",
      composerDraftsBySession: { [session.id]: "INDEPENDENT_DRAFT_KEEP" },
      composerAttachments: [keepAttachment],
      composerAttachmentsBySession: { [session.id]: [keepAttachment] },
      reviewComments: [keepComment],
      reviewCommentsBySession: { [session.id]: [keepComment] },
      messagesBySession: { [session.id]: richMsgs() }
    });
    const res6c = await useDesktopStore
      .getState()
      .rewindAndResendMessage(session.id, "u-rich", "EDITED_WITH_ATTACH");
    assert.equal(res6c, false);
    assert.equal(sentCalls.length, sentBefore6c + 1, "6c 不得自动重发");
    const st6c = useDesktopStore.getState();
    assert.equal(st6c.composerDraft, "EDITED_WITH_ATTACH\nINDEPENDENT_DRAFT_KEEP");
    const restoredFile = st6c.composerAttachments.find(
      (a) => a.kind === "file" && a.name === "ux06-attach.txt"
    );
    assert.ok(restoredFile, "6c 必须恢复原文本文件附件芯片");
    assert.equal(restoredFile.content, "UX06_BODY_1\nline2", "6c 必须无损恢复内联文本附件正文");
    assert.ok(
      st6c.composerAttachments.some((a) => a.kind === "image" && a.name === "shot.png" && a.data === "QUJD"),
      "6c 必须恢复图片附件与 base64 载荷"
    );
    assert.ok(
      st6c.composerAttachments.some((a) => a.kind === "folder" && a.path === "C:\\repo\\docs"),
      "6c 必须恢复文件夹附件"
    );
    assert.ok(
      st6c.composerAttachments.some((a) => a.kind === "quote" && a.content === "quoted snippet\nline 2"),
      "6c 必须恢复引用卡片"
    );
    assert.ok(
      st6c.composerAttachments.some((a) => a.kind === "file-ref" && a.path === "C:\\repo\\big.bin"),
      "6c 必须恢复本地路径大文件/二进制引用附件"
    );
    assert.ok(
      st6c.composerAttachments.some((a) => a.id === "att-keep-independent"),
      "6c 必须保留原有独立附件"
    );
    assert.deepEqual(
      st6c.reviewComments.map((c) => c.id),
      ["rc-orig-rewind", "rc-keep-independent"],
      "6c 必须恢复原消息 reviewComments 并保留独立批注"
    );

    // 6d) 纯附件（无文字）消息在 rewind 后遭遇网络超时抛错 -> 保留原独立草稿不篡改，并恢复附件芯片
    const pureAttachMsg = {
      id: "u-pure-img",
      entryId: "e-u-pure-img",
      role: "user",
      text: "",
      images: [{ type: "image", data: "WFlZ", mimeType: "image/png", name: "pure.png" }],
      attachments: [{ kind: "image", name: "pure.png", mimeType: "image/png", previewUrl: "data:image/png;base64,WFlZ" }],
      timestamp: 450
    };
    sendThrowError = new Error("Failed to fetch");
    useDesktopStore.setState({
      activeSessionId: session.id,
      composerDraft: "KEEP_PURE_DRAFT",
      composerDraftsBySession: { [session.id]: "KEEP_PURE_DRAFT" },
      composerAttachments: [],
      composerAttachmentsBySession: { [session.id]: [] },
      reviewComments: [],
      reviewCommentsBySession: {},
      messagesBySession: { [session.id]: [richMsgs()[0], richMsgs()[1], pureAttachMsg] }
    });
    const res6d = await useDesktopStore.getState().rewindAndResendMessage(session.id, "u-pure-img", "");
    assert.equal(res6d, false);
    const st6d = useDesktopStore.getState();
    assert.equal(st6d.composerDraft, "KEEP_PURE_DRAFT", "6d 空改稿不应污染既有独立草稿");
    assert.ok(
      st6d.composerAttachments.some((a) => a.kind === "image" && a.name === "pure.png" && a.data === "WFlZ"),
      "6d 纯附件消息超时失败也必须恢复图片附件"
    );

    // 6e) 异步重发期间切换活跃会话后失败 -> 恢复的草稿、附件、批注必须仅写入原会话，零串写到新会话
    const otherSession = {
      id: "ux06-other", path: "ux06-other.jsonl", cwd: repoRoot, name: "OTHER",
      createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
      isRunning: false, messageCount: 0, permissionMode: "default"
    };
    sendThrowError = new Error("timeout after switch");
    onBeforeAgentSend = () => {
      useDesktopStore.setState({
        activeSessionId: otherSession.id,
        composerDraft: "OTHER_DRAFT",
        composerAttachments: [],
        reviewComments: []
      });
    };
    useDesktopStore.setState({
      sessions: [session, otherSession],
      activeSessionId: session.id,
      composerDraft: "ORIG_INDEP",
      composerDraftsBySession: { [session.id]: "ORIG_INDEP", [otherSession.id]: "OTHER_DRAFT" },
      composerAttachments: [keepAttachment],
      composerAttachmentsBySession: { [session.id]: [keepAttachment], [otherSession.id]: [] },
      reviewComments: [],
      reviewCommentsBySession: {},
      messagesBySession: { [session.id]: richMsgs(), [otherSession.id]: [] }
    });
    const res6e = await useDesktopStore
      .getState()
      .rewindAndResendMessage(session.id, "u-rich", "BG_REVISED");
    assert.equal(res6e, false);
    const st6e = useDesktopStore.getState();
    assert.equal(st6e.activeSessionId, otherSession.id);
    assert.equal(st6e.composerDraft, "OTHER_DRAFT", "6e 不得串写当前已切换会话的草稿");
    assert.equal(st6e.composerAttachments.length, 0, "6e 不得串写当前已切换会话的附件");
    assert.equal(st6e.reviewComments.length, 0, "6e 不得串写当前已切换会话的批注");
    assert.equal(st6e.composerDraftsBySession[session.id], "BG_REVISED\nORIG_INDEP");
    assert.ok(
      st6e.composerAttachmentsBySession[session.id]?.some((a) => a.name === "ux06-attach.txt"),
      "6e 原会话后台附件必须恢复"
    );
    assert.ok(
      st6e.composerAttachmentsBySession[session.id]?.some((a) => a.id === "att-keep-independent"),
      "6e 原会话原有独立附件必须保留"
    );
    assert.deepEqual(
      st6e.reviewCommentsBySession[session.id]?.map((c) => c.id),
      ["rc-orig-rewind"],
      "6e 原会话后台批注必须恢复"
    );

    // 6f) rewind 成功后 /plan 切换失败（planNotice） -> 改稿与原附件同样必须恢复
    permModeError = "plan mode rejected";
    useDesktopStore.setState({
      sessions: [session],
      activeSessionId: session.id,
      composerDraft: "",
      composerDraftsBySession: {},
      composerAttachments: [],
      composerAttachmentsBySession: {},
      reviewComments: [],
      reviewCommentsBySession: {},
      permissionNotice: null,
      messagesBySession: { [session.id]: richMsgs() }
    });
    const res6f = await useDesktopStore
      .getState()
      .rewindAndResendMessage(session.id, "u-rich", "/plan PLAN_WITH_ATT");
    assert.equal(res6f, false);
    const st6f = useDesktopStore.getState();
    assert.equal(st6f.composerDraft, "/plan PLAN_WITH_ATT");
    assert.ok(
      st6f.composerAttachments.some((a) => a.kind === "file" && a.name === "ux06-attach.txt"),
      "6f /plan 失败也必须恢复附件"
    );
  } finally {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      cwd: prevState.cwd,
      sessions: prevState.sessions,
      activeSessionId: prevState.activeSessionId,
      streamingSessionIds: prevState.streamingSessionIds,
      messagesBySession: prevState.messagesBySession,
      messageWindowBySession: prevState.messageWindowBySession,
      composerDraft: prevState.composerDraft,
      composerDraftsBySession: prevState.composerDraftsBySession,
      composerAttachments: prevState.composerAttachments,
      composerAttachmentsBySession: prevState.composerAttachmentsBySession,
      reviewComments: prevState.reviewComments,
      reviewCommentsBySession: prevState.reviewCommentsBySession,
      permissionMode: prevState.permissionMode,
      permissionNotice: prevState.permissionNotice
    });
  }
});

test("UI-05: 设置保存失败时无条件回滚主题/DOM/localStorage/快捷键并暴露可见错误（含并发写回滚基线）", async () => {
  const { useDesktopStore } = await loadUiBundle();
  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;

  const lsMap = new Map([
    ["equaxis.desktop.theme", "dark"],
    ["equaxis.desktop.brandTheme", "obsidian"],
    ["equaxis.desktop.locale", "zh"]
  ]);
  const dataset = { brand: "obsidian" };
  const classSet = new Set(["dark"]);
  const styleProps = new Map();

  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: (k) => { lsMap.delete(k); }
  };
  globalThis.document = {
    documentElement: {
      dataset,
      lang: "zh-CN",
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => (force ? classSet.add(c) : classSet.delete(c))
      },
      style: {
        setProperty: (k, v) => styleProps.set(k, String(v)),
        removeProperty: (k) => styleProps.delete(k)
      }
    }
  };

  let failWrite = true;
  let writeHandler = null;
  globalThis.window = {
    matchMedia: () => ({ matches: true }),
    equaxis: {
      settingsUpdate: async ({ patch }) => {
        if (writeHandler) return await writeHandler(patch);
        if (failWrite) {
          throw new Error("EACCES: simulated disk write failure for UI-05");
        }
        const cur = useDesktopStore.getState().settings;
        return {
          ...cur,
          ...(patch.appearance ? { appearance: { ...cur.appearance, ...patch.appearance } } : {}),
          ...(patch.shortcuts ? { shortcuts: { ...cur.shortcuts, ...patch.shortcuts } } : {})
        };
      }
    }
  };

  try {
    const baseSettings = {
      ...prevState.settings,
      appearance: {
        ...prevState.settings.appearance,
        theme: "dark",
        brandTheme: "obsidian",
        accentColor: "teal",
        locale: "zh"
      }
    };
    useDesktopStore.setState({
      settings: baseSettings,
      theme: "dark",
      brandTheme: "obsidian",
      themePreference: "dark",
      locale: "zh"
    });

    // 1) 未传 throwOnError 的 setBrandTheme / updateSettings 遇到保存失败时也必须回滚并记录 settingsSaveError
    useDesktopStore.getState().setBrandTheme("atelier");
    await new Promise((r) => setTimeout(r, 30));
    const stAfterSetBrandFail = useDesktopStore.getState();
    assert.equal(stAfterSetBrandFail.brandTheme, "obsidian", "setBrandTheme 保存失败必须回滚 brandTheme");
    assert.equal(stAfterSetBrandFail.settings.appearance.brandTheme, "obsidian");
    assert.equal(dataset.brand, "obsidian", "DOM data-brand 必须回滚为 obsidian");
    assert.equal(lsMap.get("equaxis.desktop.brandTheme"), "obsidian", "localStorage brandTheme 必须回滚为 obsidian");
    assert.match(
      String(stAfterSetBrandFail.settingsSaveError ?? ""),
      /EACCES: simulated disk write failure/,
      "未传 throwOnError 时必须填充 settingsSaveError 供 SettingsModal 展示告警"
    );

    // 2) 传入 throwOnError: true 时既回滚又抛错供 AppearanceTab/ShortcutsTab 展示内联告警
    await assert.rejects(
      () =>
        useDesktopStore
          .getState()
          .updateSettings({ appearance: { brandTheme: "celadon", theme: "light" } }, { throwOnError: true }),
      /EACCES: simulated disk write failure/
    );
    assert.equal(useDesktopStore.getState().brandTheme, "obsidian");
    assert.equal(dataset.brand, "obsidian");
    assert.equal(lsMap.get("equaxis.desktop.brandTheme"), "obsidian");

    // 3) 连续两次并发写入均失败时，必须回滚到最初持久化基线（obsidian + teal），不得停留在第一次失败的乐观状态（celadon）
    const p1 = useDesktopStore
      .getState()
      .updateSettings({ appearance: { brandTheme: "celadon", theme: "light" } });
    const p2 = useDesktopStore
      .getState()
      .updateSettings({ appearance: { accentColor: "cobalt" } });
    await Promise.all([p1, p2]);
    assert.equal(useDesktopStore.getState().brandTheme, "obsidian", "连续两次失败必须回滚到最初持久化基线");
    assert.equal(useDesktopStore.getState().settings.appearance.accentColor, "teal");

    // 4) 故障恢复后重新保存成功，清除错误并更新状态
    failWrite = false;
    await useDesktopStore
      .getState()
      .updateSettings({ appearance: { brandTheme: "celadon", theme: "light" } }, { throwOnError: true });
    assert.equal(useDesktopStore.getState().brandTheme, "celadon");
    assert.equal(dataset.brand, "celadon");
    assert.equal(lsMap.get("equaxis.desktop.brandTheme"), "celadon");
    assert.equal(useDesktopStore.getState().settingsSaveError, null);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.localStorage = prevLocalStorage;
    useDesktopStore.setState({
      settings: prevState.settings,
      theme: prevState.theme,
      brandTheme: prevState.brandTheme,
      themePreference: prevState.themePreference,
      locale: prevState.locale,
      ...(typeof prevState.clearSettingsSaveError === "function" ? { settingsSaveError: null } : {})
    });
  }
});
