import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-ux-10-12-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理临时测试缓存目录失败时静默忽略
  }
});

let bundlePromise = null;
async function loadBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "ux-10-12-bundle.mjs");
      const res = await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/components/composer/composer-input-helpers.ts";',
            'export { createImeSafeEnterHandlers } from "./src/renderer/lib/useImeSafeEnter.ts";',
            'export { isSupportedImageMime } from "./src/renderer/lib/composer-attachments.ts";',
            'export { matchQuickInlineToken } from "./src/renderer/components/composer/SlashCommandPill.tsx";',
            'export { UserMessageContent } from "./src/renderer/components/chat/UserMessageContent.tsx";',
            'export { ComposerFileSearchMenu } from "./src/renderer/components/composer/ComposerFileSearchMenu.tsx";',
            'export { ComposerSlashMenu } from "./src/renderer/components/composer/ComposerSlashMenu.tsx";',
            'export { ComposerBox } from "./src/renderer/components/ComposerBox.tsx";'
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
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

function makeKeyEvent(overrides = {}) {
  let prevented = false;
  let stopped = false;
  return {
    event: {
      key: "Enter",
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      selectionStart: 0,
      selectionEnd: 0,
      ...overrides,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      }
    },
    wasPrevented: () => prevented,
    wasStopped: () => stopped
  };
}

function createFakeTextarea(initialValue = "", initialStart = 0, initialEnd = initialStart) {
  let value = initialValue;
  let selStart = initialStart;
  let selEnd = initialEnd;
  let focused = false;
  const undoStack = [];
  const selectionHistory = [];
  const el = {
    get value() {
      return value;
    },
    set value(v) {
      value = v;
    },
    get selectionStart() {
      return selStart;
    },
    set selectionStart(pos) {
      selStart = pos;
    },
    get selectionEnd() {
      return selEnd;
    },
    set selectionEnd(pos) {
      selEnd = pos;
    },
    focus: () => {
      focused = true;
    },
    isFocused: () => focused,
    setSelectionRange: (start, end) => {
      selStart = start;
      selEnd = end;
      selectionHistory.push([start, end]);
    },
    getSelectionHistory: () => selectionHistory,
    execInsertText: (inserted, onReactChange) => {
      undoStack.push({ value, selStart, selEnd });
      const next = `${value.slice(0, selStart)}${inserted}${value.slice(selEnd)}`;
      const caret = selStart + inserted.length;
      value = next;
      selStart = caret;
      selEnd = caret;
      onReactChange?.(next, caret);
      return true;
    },
    undo: (onReactChange) => {
      const prev = undoStack.pop();
      if (!prev) return false;
      value = prev.value;
      selStart = prev.selStart;
      selEnd = prev.selEnd;
      onReactChange?.(value, selEnd);
      return true;
    }
  };
  return el;
}

test("UX-10 (#244): Shift+Enter inserts newline with @ or / menu open; Enter/Tab confirm candidates without submit; Chinese IME guards hold", async () => {
  const m = await loadBundle();

  let submitCount = 0;
  const imeHandlers = m.createImeSafeEnterHandlers(() => ({
    allowShiftEnter: true,
    onEnter: () => {
      submitCount += 1;
    }
  }));

  let atOpen = true;
  let atSelectedIdx = 0;
  const atPicked = [];
  let slashOpen = false;
  let slashSelectedIdx = 0;
  const slashPicked = [];

  const runDispatch = (keyOverrides, dispatchOverrides = {}) => {
    const wrapped = makeKeyEvent(keyOverrides);
    const action = m.dispatchComposerKeyDown({
      event: wrapped.event,
      isComposing: false,
      atMenu: {
        open: atOpen,
        items: atOpen ? [{ relPath: "src/App.tsx" }, { relPath: "src/app-init.ts" }] : [],
        selectedIdx: atSelectedIdx,
        blockEmptyEnter: false,
        setSelectedIdx: (fn) => {
          atSelectedIdx = fn(atSelectedIdx);
        },
        onSelect: (item) => {
          atPicked.push(item.relPath);
          atOpen = false;
        },
        onClose: () => {
          atOpen = false;
        }
      },
      slashMenu: {
        open: slashOpen,
        items: slashOpen ? [{ name: "plan" }, { name: "btw" }] : [],
        selectedIdx: slashSelectedIdx,
        setSelectedIdx: (fn) => {
          slashSelectedIdx = fn(slashSelectedIdx);
        },
        onSelect: (item) => {
          slashPicked.push(item.name);
          slashOpen = false;
        },
        onClose: () => {
          slashOpen = false;
        }
      },
      onImeKeyDown: imeHandlers.handleKeyDown,
      ...dispatchOverrides
    });
    return { action, ...wrapped };
  };

  // 1) @app 候选开启时按 Shift+Enter：不选中候选、不阻断原生换行、不提交、收起菜单
  const shiftAt = runDispatch({ key: "Enter", shiftKey: true });
  assert.equal(shiftAt.action, "shift-enter-newline");
  assert.equal(shiftAt.wasPrevented(), false);
  assert.deepEqual(atPicked, []);
  assert.equal(atOpen, false);
  assert.equal(submitCount, 0);

  // 2) @app 加载空结果时按 Shift+Enter 同样必须允许换行
  const loadingShiftAt = runDispatch(
    { key: "Enter", shiftKey: true },
    {
      atMenu: {
        open: true,
        items: [],
        selectedIdx: 0,
        blockEmptyEnter: true,
        setSelectedIdx: () => {},
        onSelect: () => {
          atPicked.push("unexpected");
        },
        onClose: () => {
          atOpen = false;
        }
      }
    }
  );
  assert.equal(loadingShiftAt.action, "shift-enter-newline");
  assert.equal(loadingShiftAt.wasPrevented(), false);
  assert.equal(submitCount, 0);

  // 3) @app 候选开启时按 ArrowDown + Tab / Enter：确认候选且不误发送
  atOpen = true;
  atSelectedIdx = 0;
  const arrowRes = runDispatch({ key: "ArrowDown" });
  assert.equal(arrowRes.action, "popup-nav");
  assert.equal(arrowRes.wasPrevented(), true);
  assert.equal(atSelectedIdx, 1);

  const tabAt = runDispatch({ key: "Tab" });
  assert.equal(tabAt.action, "popup-select");
  assert.equal(tabAt.wasPrevented(), true);
  assert.deepEqual(atPicked, ["src/app-init.ts"]);
  assert.equal(atOpen, false);
  assert.equal(submitCount, 0);

  // Shift+Tab 不误选候选
  atOpen = true;
  atSelectedIdx = 0;
  const shiftTabAt = runDispatch({ key: "Tab", shiftKey: true });
  assert.equal(shiftTabAt.action, "passthrough");
  assert.equal(shiftTabAt.wasPrevented(), false);
  assert.equal(atPicked.length, 1);
  assert.equal(atOpen, true);

  // Escape 收起候选且不发送
  const escAt = runDispatch({ key: "Escape" });
  assert.equal(escAt.action, "popup-escape");
  assert.equal(escAt.wasPrevented(), true);
  assert.equal(escAt.wasStopped(), true);
  assert.equal(atOpen, false);
  assert.equal(submitCount, 0);

  // 4) /pla 斜杠候选开启时按 Shift+Enter vs Enter vs Tab
  atOpen = false;
  slashOpen = true;
  const shiftSlash = runDispatch({ key: "Enter", shiftKey: true });
  assert.equal(shiftSlash.action, "shift-enter-newline");
  assert.equal(shiftSlash.wasPrevented(), false);
  assert.deepEqual(slashPicked, []);
  assert.equal(slashOpen, false);
  assert.equal(submitCount, 0);

  slashOpen = true;
  const enterSlash = runDispatch({ key: "Enter" });
  assert.equal(enterSlash.action, "popup-select");
  assert.equal(enterSlash.wasPrevented(), true);
  assert.deepEqual(slashPicked, ["plan"]);
  assert.equal(submitCount, 0);

  // 5) 中文输入法组合态（isComposing ref / event.isComposing / keyCode:229 / Process）下 Enter 不误选也不提交
  atOpen = true;
  const imeComposing = runDispatch({ key: "Enter", isComposing: true });
  assert.equal(imeComposing.action, "ime-ignored");
  assert.equal(imeComposing.wasPrevented(), false);
  assert.equal(atPicked.length, 1);
  assert.equal(submitCount, 0);

  const imeRefComposing = runDispatch({ key: "Enter" }, { isComposing: true });
  assert.equal(imeRefComposing.action, "ime-ignored");
  assert.equal(imeRefComposing.wasPrevented(), false);
  assert.equal(submitCount, 0);

  const ime229 = runDispatch({ key: "Enter", keyCode: 229 });
  assert.equal(ime229.action, "ime-ignored");
  assert.equal(submitCount, 0);

  const imeProcess = runDispatch({ key: "Enter", key: "Process" });
  assert.equal(imeProcess.action, "ime-ignored");
  assert.equal(submitCount, 0);

  // 6) compositionend 结束后（isComposing: false）：Shift+Enter 换行不发；纯 Enter 立即正常提交 1 次
  atOpen = false;
  const plainShift = runDispatch({ key: "Enter", shiftKey: true }, { isComposing: false });
  assert.equal(plainShift.action, "shift-enter-newline");
  assert.equal(plainShift.wasPrevented(), false);
  assert.equal(submitCount, 0);

  const plainEnter = runDispatch({ key: "Enter" }, { isComposing: false });
  assert.equal(plainEnter.action, "ime-enter");
  assert.equal(plainEnter.wasPrevented(), true);
  assert.equal(submitCount, 1);

  // 7) 源码与菜单 SSR/无焦点丢失契约校验
  const composerSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ComposerBox.tsx"),
    "utf8"
  );
  assert.ok(composerSrc.includes("dispatchComposerKeyDown("));
  assert.ok(composerSrc.includes("onCompositionStart="));
  assert.ok(composerSrc.includes("onCompositionEnd="));

  const atMenuSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/composer/ComposerFileSearchMenu.tsx"),
    "utf8"
  );
  const slashMenuSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/composer/ComposerSlashMenu.tsx"),
    "utf8"
  );
  assert.ok(atMenuSrc.includes("onMouseDown={(e) => e.preventDefault()}"));
  assert.ok(slashMenuSrc.includes("onMouseDown={(e) => e.preventDefault()}"));

  const menuHtml = renderToStaticMarkup(
    React.createElement(m.ComposerFileSearchMenu, {
      open: true,
      query: "app",
      matches: [{ relPath: "src/App.tsx", score: 12.5 }],
      elapsedMs: 1.2,
      selectedIdx: 0,
      locale: "zh",
      onSelectMatch: () => {}
    })
  );
  assert.ok(menuHtml.includes("src/App.tsx"));
});

test("UX-11 (#244): mid-text @file completion places cursor right after mention across English, Chinese, multiline, selection replacement and undo", async () => {
  const m = await loadBundle();

  // 1) 英文中段补全："Hello @app tail" -> "Hello @src/App.tsx tail"，光标在 19（tail 正前方）
  const midEn = m.computeMentionInsertResult({
    draft: "Hello @app tail",
    triggerStart: 6,
    triggerEnd: 10,
    relPath: "src/App.tsx",
    selectionStart: 10,
    selectionEnd: 10
  });
  assert.equal(midEn.nextDraft, "Hello @src/App.tsx tail");
  assert.equal(midEn.cursor, "Hello @src/App.tsx ".length);
  const typedAfterEn = `${midEn.nextDraft.slice(0, midEn.cursor)}plus ${midEn.nextDraft.slice(midEn.cursor)}`;
  assert.equal(typedAfterEn, "Hello @src/App.tsx plus tail");

  // 2) 无尾随空格紧邻 tail："Hello @apptail" -> 插入空格并紧接在后
  const tightEn = m.computeMentionInsertResult({
    draft: "Hello @apptail",
    triggerStart: 6,
    triggerEnd: 10,
    relPath: "src/App.tsx"
  });
  assert.equal(tightEn.nextDraft, "Hello @src/App.tsx tail");
  assert.equal(tightEn.cursor, "Hello @src/App.tsx ".length);

  // 3) 中文上下文："请检查 @app 的实现" -> 光标停在 "@src/App.tsx " 后、"的实现"前
  const zhEdit = m.computeMentionInsertResult({
    draft: "请检查 @app 的实现",
    triggerStart: 4,
    triggerEnd: 8,
    relPath: "src/App.tsx",
    selectionStart: 8,
    selectionEnd: 8
  });
  assert.equal(zhEdit.nextDraft, "请检查 @src/App.tsx 的实现");
  assert.equal(zhEdit.cursor, "请检查 @src/App.tsx ".length);
  assert.equal(zhEdit.nextDraft.slice(zhEdit.cursor), "的实现");

  // 4) 多行保留换行："第一行\n请看 @app\n第三行" -> 插入到第二行，第三行 "\n第三行" 完整保留且光标仍在第二行
  const multiEdit = m.computeMentionInsertResult({
    draft: "第一行\n请看 @app\n第三行",
    triggerStart: 7,
    triggerEnd: 11,
    relPath: "src/App.tsx",
    selectionStart: 11,
    selectionEnd: 11
  });
  assert.equal(multiEdit.nextDraft, "第一行\n请看 @src/App.tsx \n第三行");
  assert.equal(multiEdit.cursor, "第一行\n请看 @src/App.tsx ".length);
  assert.equal(multiEdit.nextDraft.slice(multiEdit.cursor), "\n第三行");

  // 5) 非空选区替换（重叠选区与纯选区）
  const overlapSel = m.computeMentionInsertResult({
    draft: "Hello @app_old tail",
    triggerStart: 6,
    triggerEnd: 10,
    relPath: "src/App.tsx",
    selectionStart: 6,
    selectionEnd: 14
  });
  assert.equal(overlapSel.nextDraft, "Hello @src/App.tsx tail");
  assert.equal(overlapSel.cursor, "Hello @src/App.tsx ".length);

  const rangeOnlySel = m.computeMentionInsertResult({
    draft: "Hello[bad]tail",
    triggerStart: 5,
    triggerEnd: 5,
    relPath: "src/App.tsx",
    selectionStart: 5,
    selectionEnd: 10
  });
  assert.equal(rangeOnlySel.nextDraft, "Hello @src/App.tsx tail");
  assert.equal(rangeOnlySel.cursor, "Hello @src/App.tsx ".length);

  // 6) /cmd 触发清理保持多行语义并定位到清理点（不再跳回末尾）
  const cmdMulti = m.computeTriggerSpliceResult("第一行\n/pla\n第三行", 4, 8);
  assert.equal(cmdMulti.nextDraft, "第一行\n\n第三行");
  assert.equal(cmdMulti.cursor, 4);

  // 7) 仿真 textarea 原生插入（含撤销栈、不误转胶囊）与降级赋值路径的选区恢复
  const taNative = createFakeTextarea("Hello @app tail", 10, 10);
  let draftState = "Hello @app tail";
  let quickTokenIntercepts = 0;
  const suppressQuickRef = { current: false };
  const suppressDetectRef = { current: false };
  let detectCalls = 0;
  const guards = m.buildProgrammaticEditGuards(suppressQuickRef, suppressDetectRef);

  m.applyTextareaRangeEdit(taNative, midEn, {
    updateDraft: (v) => {
      draftState = v;
    },
    execInsertText: (inserted) =>
      taNative.execInsertText(inserted, (val) => {
        if (!suppressQuickRef.current && m.matchQuickInlineToken(val, [])) {
          quickTokenIntercepts += 1;
        }
        if (!suppressDetectRef.current) {
          detectCalls += 1;
        }
        draftState = val;
      }),
    ...guards,
    scheduleFrame: (fn) => fn()
  });

  assert.equal(taNative.isFocused(), true);
  assert.equal(draftState, "Hello @src/App.tsx tail");
  assert.equal(taNative.selectionStart, midEn.cursor);
  assert.equal(taNative.selectionEnd, midEn.cursor);
  assert.equal(quickTokenIntercepts, 0);
  assert.equal(detectCalls, 0);

  // 验证 Undo 恢复原草稿及原光标
  assert.equal(taNative.undo((val) => { draftState = val; }), true);
  assert.equal(draftState, "Hello @app tail");
  assert.equal(taNative.selectionEnd, 10);

  // 验证降级路径（无 execCommand）同样恢复光标到 midEn.cursor
  const taFallback = createFakeTextarea("Hello @app tail", 15, 15);
  let fallbackDraft = "Hello @app tail";
  const pendingFrames = [];
  m.applyTextareaRangeEdit(taFallback, midEn, {
    updateDraft: (v) => {
      fallbackDraft = v;
      taFallback.value = v;
      taFallback.setSelectionRange(v.length, v.length);
    },
    execInsertText: () => false,
    scheduleFrame: (fn) => pendingFrames.push(fn)
  });
  assert.equal(fallbackDraft, "Hello @src/App.tsx tail");
  for (const fn of pendingFrames) fn();
  assert.equal(taFallback.isFocused(), true);
  assert.equal(taFallback.selectionStart, midEn.cursor);
  assert.equal(taFallback.selectionEnd, midEn.cursor);

  // 8) 发送气泡内行内 @文件引用渲染为胶囊
  const bubbleHtml = renderToStaticMarkup(
    React.createElement(m.UserMessageContent, {
      text: zhEdit.nextDraft,
      locale: "zh"
    })
  );
  assert.ok(bubbleHtml.includes('data-testid="message-mention-pill"'));
  assert.ok(bubbleHtml.includes("src/App.tsx"));
});

test("UX-12 (#244): clipboard mixed paste keeps both image and standalone text, drops redundant filename/HTML image duplicate", async () => {
  const m = await loadBundle();

  const makeFile = (name, type = "image/png") =>
    new File([new Uint8Array([137, 80, 78, 71])], name, { type });

  const makeClipboard = ({ items = [], files = [], textPlain = "", textHtml = "" }) => ({
    items: items.map((img) => ({
      kind: "file",
      type: img.type,
      getAsFile: () => img
    })),
    files,
    getData: (fmt) => {
      if (fmt === "text/plain") return textPlain;
      if (fmt === "text/html") return textHtml;
      return "";
    }
  });

  // 1) 纯文本：放行浏览器原生粘贴
  const pureText = m.extractClipboardPastePayload(
    makeClipboard({ textPlain: "screenshot.png" }),
    m.isSupportedImageMime
  );
  assert.equal(pureText.shouldPreventDefault, false);
  assert.equal(pureText.images.length, 0);

  // 2) 纯图片：仅附加图片
  const imgA = makeFile("image.png");
  const pureImg = m.extractClipboardPastePayload(
    makeClipboard({ items: [imgA], textPlain: "" }),
    m.isSupportedImageMime
  );
  assert.equal(pureImg.shouldPreventDefault, true);
  assert.equal(pureImg.images.length, 1);
  assert.equal(pureImg.standaloneText, null);

  // 3) 图片 + 冗余文件名/路径/通用占位符/纯 img HTML 描述：屏蔽冗余文本
  const redundantPayloads = [
    makeClipboard({ items: [makeFile("shot.png")], textPlain: "shot.png" }),
    makeClipboard({
      items: [makeFile("shot.png")],
      textPlain: "C:\\Users\\Alice\\Pictures\\shot.png"
    }),
    makeClipboard({
      items: [makeFile("shot.png")],
      textPlain: "file:///tmp/shot.png"
    }),
    makeClipboard({
      items: [makeFile("a.png"), makeFile("b.png")],
      textPlain: "a.png\nb.png"
    }),
    makeClipboard({
      items: [makeFile("image.png")],
      textPlain: "架构示意图",
      textHtml: '<meta charset="utf-8"><img src="https://cdn.example.com/diag.png" alt="架构示意图">'
    }),
    makeClipboard({
      items: [makeFile("image.png")],
      textPlain: "[图片]",
      textHtml: '<img src="file:///tmp/x.png">'
    }),
    makeClipboard({
      items: [makeFile("image.png")],
      textPlain: "\uFFFC",
      textHtml: '<p><img src="file:///tmp/x.png"></p>'
    })
  ];
  for (const cb of redundantPayloads) {
    const parsed = m.extractClipboardPastePayload(cb, m.isSupportedImageMime);
    assert.equal(parsed.shouldPreventDefault, true);
    assert.ok(parsed.images.length >= 1);
    assert.equal(parsed.standaloneText, null);
  }

  // 4) 图片 + 独立正文（纯text/plain、含文件名的自然句、富文本段落+\uFFFC）：双保留
  const mixedPlain = m.extractClipboardPastePayload(
    makeClipboard({ items: [makeFile("image.png")], textPlain: "请看下方报错堆栈并定位锁竞争" }),
    m.isSupportedImageMime
  );
  assert.equal(mixedPlain.images.length, 1);
  assert.equal(mixedPlain.standaloneText, "请看下方报错堆栈并定位锁竞争");

  const sentenceMentioningFilename = m.extractClipboardPastePayload(
    makeClipboard({ items: [makeFile("image.png")], textPlain: "请对比 image.png 里的两栏差异" }),
    m.isSupportedImageMime
  );
  assert.equal(sentenceMentioningFilename.images.length, 1);
  assert.equal(sentenceMentioningFilename.standaloneText, "请对比 image.png 里的两栏差异");

  const mixedOfficeHtml = m.extractClipboardPastePayload(
    makeClipboard({
      files: [makeFile("office.png")],
      textPlain: "第一段说明\n\uFFFC\n第二段结论",
      textHtml: '<p>第一段说明</p><img src="cid:1" alt="office.png"><p>第二段结论</p>'
    }),
    m.isSupportedImageMime
  );
  assert.equal(mixedOfficeHtml.images.length, 1);
  assert.equal(mixedOfficeHtml.standaloneText, "第一段说明\n\n第二段结论");

  // 5) 完整 applyComposerClipboardPaste 行为链路：混合粘贴插入到光标处并同步调用 ingestFiles
  const ta = createFakeTextarea("前文 后文", 3, 3);
  let draft = "前文 后文";
  const ingested = [];
  let prevented = false;
  const suppressQuickRef = { current: false };
  const detectCalls = [];

  const handledMixed = m.applyComposerClipboardPaste({
    clipboardData: makeClipboard({
      items: [makeFile("error.png")],
      textPlain: "@README.md "
    }),
    preventDefault: () => {
      prevented = true;
    },
    isSupportedImage: m.isSupportedImageMime,
    ingestFiles: (files) => ingested.push(...files),
    el: ta,
    draft,
    updateDraft: (next) => {
      draft = next;
    },
    detectTriggers: (val, cursor) => detectCalls.push({ val, cursor }),
    suppressQuickTokenRef: suppressQuickRef
  });

  assert.equal(handledMixed, true);
  assert.equal(prevented, true);
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].name, "error.png");
  assert.equal(draft, "前文 @README.md 后文");
  assert.equal(ta.selectionStart, 3 + "@README.md ".length);
  assert.equal(detectCalls.length, 1);
  assert.equal(suppressQuickRef.current, false);

  // 6) ComposerBox 组件真实 SSR 渲染与 800 行软门禁检查
  const composerHtml = renderToStaticMarkup(React.createElement(m.ComposerBox));
  assert.ok(composerHtml.includes('data-testid="composer-textarea"'));
  const composerBoxSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ComposerBox.tsx"),
    "utf8"
  );
  assert.ok(composerBoxSrc.includes("applyComposerClipboardPaste("));
  const lineCount = composerBoxSrc.split("\n").length - (composerBoxSrc.endsWith("\n") ? 1 : 0);
  assert.ok(lineCount <= 800, `ComposerBox.tsx 超过 800 行上限 (${lineCount})`);
});
