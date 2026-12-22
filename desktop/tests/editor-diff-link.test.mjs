import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

let cachedUiBundle = null;

async function loadUiModules() {
  if (cachedUiBundle) return cachedUiBundle;
  const cacheRoot = path.join(desktopRoot, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheRoot, `equaxis-editor-diff-link-${process.pid}-`));
  const outFile = path.join(tmpDir, "bundle.mjs");
  const portalPassthroughPlugin = {
    name: "portal-passthrough",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^react-dom$/ }, () => ({
        path: "react-dom",
        namespace: "portal-passthrough"
      }));
      buildApi.onLoad({ filter: /.*/, namespace: "portal-passthrough" }, () => ({
        contents: "export function createPortal(node) { return node; } export function flushSync(fn) { return fn(); }",
        loader: "js"
      }));
    }
  };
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
            if (typeof fn !== "function") return (inner) => create(inner);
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
  await esbuild({
    stdin: {
      contents: [
        'export { EditorState } from "@codemirror/state";',
        'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
        'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
        'export { FilesEditorPane } from "./src/renderer/components/FilesEditorPane.tsx";',
        'export { buildDiffHunkQuote, DiffHunkHeaderBar, DiffScopeSwitch } from "./src/renderer/components/changes/DiffHunkHeaderBar.tsx";',
        'export { resolveActiveScopedDiff } from "./src/renderer/components/changes/ChangesDiffHelpers.ts";',
        'export { buildCursorLineQuote, buildEditorSelectionQuote } from "./src/renderer/components/files/EditorSelectionActions.tsx";',
        'export { resolveEditorQuoteFromState } from "./src/renderer/components/files/EquaxisCodeEditor.tsx";',
        'export { FOCUS_COMPOSER_EVENT, dispatchFocusComposer, quoteToChatAndFocusComposer, mentionFileInChatAndFocusComposer, subscribeFocusComposer, resetPendingFocusComposerForTest } from "./src/renderer/components/files/editor-chat-link.ts";'
      ].join("\n"),
      resolveDir: desktopRoot,
      loader: "tsx"
    },
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    alias: {
      "@shared": path.join(desktopRoot, "src", "shared")
    },
    plugins: [portalPassthroughPlugin, zustandWrapperPlugin],
    logLevel: "silent"
  });
  process.on("exit", () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on exit
    }
  });
  cachedUiBundle = await import(pathToFileURL(outFile).href);
  return cachedUiBundle;
}

function createWindowEventShim() {
  const listeners = new Map();
  const dispatched = [];
  return {
    dispatched,
    win: {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event) {
        dispatched.push(event);
        const set = listeners.get(event.type);
        if (set) {
          for (const fn of [...set]) fn(event);
        }
        return true;
      }
    }
  };
}

test("DesktopRuntime + real equaxis-native: gitStageHunk 端到端局部暂存/取消暂存、权限校验与陈旧行号拦截", async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stage-hunk-rt-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stage-hunk-out-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stage-hunk-state-"));
  const runGit = (args) =>
    execFileSync("git", args, { cwd: repoDir, stdio: "pipe", encoding: "utf8" });

  runGit(["init", "-b", "main"]);
  runGit(["config", "user.email", "test@equaxis.dev"]);
  runGit(["config", "user.name", "Equaxis Test"]);
  runGit(["config", "core.autocrlf", "false"]);

  const baseLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
  fs.writeFileSync(path.join(repoDir, "app.ts"), `${baseLines.join("\n")}\n`, "utf8");
  runGit(["add", "app.ts"]);
  runGit(["commit", "-m", "init"]);

  const edited = [...baseLines];
  edited[1] = "line-2-changed";
  edited[27] = "line-28-changed";
  const editedText = `${edited.join("\n")}\n`;
  fs.writeFileSync(path.join(repoDir, "app.ts"), editedText, "utf8");

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoDir,
    projectsFile: path.join(stateDir, "projects.json"),
    settingsFile: path.join(stateDir, "settings.json"),
    uiStateFile: path.join(stateDir, "ui-state.json"),
    schedulesFile: path.join(stateDir, "schedules.json"),
    scheduleRunsFile: path.join(stateDir, "schedule-runs.json"),
    autoStartScheduleRunner: false,
    autoStartSessionIndexWatcher: false
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // 1) 未授权目录必须被 assertAuthorizedWorkspace 拒绝
  await assert.rejects(
    () =>
      runtime.invokeRpc("gitStageHunk", {
        cwd: outsideDir,
        filePath: "app.ts",
        hunkIndex: 0,
        staged: false
      }),
    /unauthorized|authorized|workspace/i
  );

  // 2) 读取未暂存 Diff，确认存在 2 个独立 Hunk
  const unstaged0 = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: false
  });
  assert.equal(unstaged0.files.length, 1);
  assert.equal(unstaged0.files[0].hunks.length, 2);

  // 3) 传入过期的 oldStart 必须拒绝且不得污染 index 或工作区
  const h1 = unstaged0.files[0].hunks[1];
  await assert.rejects(
    () =>
      runtime.invokeRpc("gitStageHunk", {
        cwd: repoDir,
        filePath: "app.ts",
        hunkIndex: 1,
        oldStart: h1.oldStart + 10,
        newStart: h1.newStart,
        staged: false
      }),
    /no longer matches/i
  );
  const stagedAfterStale = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: true
  });
  assert.equal(stagedAfterStale.files.length, 0);

  // 4) 仅暂存第 2 个 Hunk（index=1）：index 仅含 hunk 1，未暂存仅剩 hunk 0，工作区文件内容完整不变
  const stageRes = await runtime.invokeRpc("gitStageHunk", {
    cwd: repoDir,
    filePath: "app.ts",
    hunkIndex: 1,
    oldStart: h1.oldStart,
    newStart: h1.newStart,
    staged: false
  });
  assert.deepEqual(stageRes, { ok: true });

  const staged1 = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: true
  });
  assert.equal(staged1.files.length, 1);
  assert.equal(staged1.files[0].hunks.length, 1);
  assert.ok(staged1.files[0].hunks[0].lines.some((l) => l.content === "line-28-changed"));
  assert.equal(
    staged1.files[0].hunks[0].lines.some((l) => l.content === "line-2-changed"),
    false
  );

  const unstaged1 = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: false
  });
  assert.equal(unstaged1.files.length, 1);
  assert.equal(unstaged1.files[0].hunks.length, 1);
  assert.ok(unstaged1.files[0].hunks[0].lines.some((l) => l.content === "line-2-changed"));
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), editedText);

  // 5) 取消暂存已暂存的 Hunk（staged=true）：暂存区清空，未暂存恢复 2 个 Hunk，工作区保持不变
  const sh0 = staged1.files[0].hunks[0];
  const unstageRes = await runtime.invokeRpc("gitStageHunk", {
    cwd: repoDir,
    filePath: "app.ts",
    hunkIndex: 0,
    oldStart: sh0.oldStart,
    newStart: sh0.newStart,
    staged: true
  });
  assert.deepEqual(unstageRes, { ok: true });

  const stagedFinal = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: true
  });
  assert.equal(stagedFinal.files.length, 0);

  const unstagedFinal = await runtime.invokeRpc("gitDiff", {
    cwd: repoDir,
    filePath: "app.ts",
    staged: false
  });
  assert.equal(unstagedFinal.files[0].hunks.length, 2);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), editedText);
});

test("workspace-slice stageGitHunk: 并发互斥锁、错误透传、刷新 Git 与切工作区世代保护", async () => {
  const { useDesktopStore } = await loadUiModules();
  const prevWindow = globalThis.window;

  let resolveFirstStage;
  const stageCalls = [];
  const refreshCalls = [];
  let failNext = false;

  globalThis.window = {
    equaxis: {
      gitStageHunk: async (params) => {
        stageCalls.push(params);
        if (failNext) {
          throw new Error("Hunk no longer matches current diff; please refresh");
        }
        if (resolveFirstStage === undefined) {
          await new Promise((resolve) => {
            resolveFirstStage = resolve;
          });
        }
        return { ok: true };
      },
      gitStatus: async ({ cwd }) => {
        refreshCalls.push(cwd);
        return { isRepo: true, branch: "main", ahead: 0, behind: 0, added: 1, removed: 0, dirty: true, files: [], elapsedMs: 1 };
      },
      gitDiff: async ({ cwd }) => ({ cwd, files: [], added: 0, removed: 0, elapsedMs: 1 }),
      gitWorktrees: async () => []
    }
  };

  try {
    useDesktopStore.setState({ cwd: "D:/repo-stage-lock" });

    // 1) 发起第 1 次操作（挂起中），并发第 2 次必须立刻被互斥锁拒绝
    const p1 = useDesktopStore.getState().stageGitHunk({
      filePath: "src/app.ts",
      hunkIndex: 1,
      oldStart: 20,
      newStart: 20,
      staged: false
    });

    await assert.rejects(
      () =>
        useDesktopStore.getState().stageGitHunk({
          filePath: "src/app.ts",
          hunkIndex: 0,
          oldStart: 1,
          newStart: 1,
          staged: false
        }),
      /already in progress/i
    );

    resolveFirstStage();
    await p1;

    assert.equal(stageCalls.length, 1);
    assert.deepEqual(stageCalls[0], {
      cwd: "D:/repo-stage-lock",
      filePath: "src/app.ts",
      hunkIndex: 1,
      oldStart: 20,
      newStart: 20,
      staged: false
    });
    assert.deepEqual(refreshCalls, ["D:/repo-stage-lock"]);

    // 2) 失败时抛出清晰错误且释放锁，允许后续重试
    failNext = true;
    await assert.rejects(
      () =>
        useDesktopStore.getState().stageGitHunk({
          filePath: "src/app.ts",
          hunkIndex: 0,
          staged: true
        }),
      /no longer matches/i
    );

    // 3) 若请求在途时工作区切换，完成后不得回刷旧工作区
    failNext = false;
    resolveFirstStage = undefined;
    refreshCalls.length = 0;
    const p2 = useDesktopStore.getState().stageGitHunk({
      filePath: "src/app.ts",
      hunkIndex: 0,
      staged: true
    });
    useDesktopStore.setState({ cwd: "D:/repo-other" });
    resolveFirstStage();
    await p2;
    assert.deepEqual(refreshCalls, []);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("buildDiffHunkQuote、resolveActiveScopedDiff 与 ChangesPane / DiffHunkHeaderBar 双视图渲染", async () => {
  const {
    useDesktopStore,
    ChangesPane,
    buildDiffHunkQuote,
    DiffHunkHeaderBar,
    resolveActiveScopedDiff
  } = await loadUiModules();

  const sampleHunk = {
    header: "@@ -10,3 +10,4 @@ export function run() {",
    oldStart: 10,
    oldLines: 3,
    newStart: 10,
    newLines: 4,
    rawHunkIndex: 0,
    lines: [
      { type: "context", oldLine: 10, newLine: 10, content: "const a = 1;" },
      { type: "del", oldLine: 11, newLine: null, content: "const b = 2;" },
      { type: "add", oldLine: null, newLine: 11, content: "const b = 20;" },
      { type: "add", oldLine: null, newLine: 12, content: "const c = 30;" },
      { type: "context", oldLine: 12, newLine: 13, content: "return a + b;" }
    ]
  };

  const quote = buildDiffHunkQuote({ filePath: "src\\core\\run.ts", hunk: sampleHunk });
  assert.ok(quote);
  assert.equal(quote.locationLabel, "src/core/run.ts:L10-L13");
  assert.match(quote.quoteText, /^src\/core\/run\.ts:L10-L13\n```diff\n@@ -10,3 \+10,4 @@/);
  assert.ok(quote.quoteText.includes("-const b = 2;"));
  assert.ok(quote.quoteText.includes("+const b = 20;"));

  // 纯删除 hunk 回退旧行号，含 ``` 的 hunk 自动升级为四反引号围栏
  const delOnlyQuote = buildDiffHunkQuote({
    filePath: "docs/note.md",
    hunk: {
      header: "@@ -4,2 +4,0 @@",
      oldStart: 4,
      oldLines: 2,
      newStart: 4,
      newLines: 0,
      lines: [
        { type: "del", oldLine: 4, newLine: null, content: "```ts" },
        { type: "del", oldLine: 5, newLine: null, content: "```" }
      ]
    }
  });
  assert.ok(delOnlyQuote);
  assert.equal(delOnlyQuote.locationLabel, "docs/note.md:L4-L5");
  assert.match(delOnlyQuote.quoteText, /^docs\/note\.md:L4-L5\n````diff\n/);

  // 空 hunk 返回 null
  assert.equal(
    buildDiffHunkQuote({
      filePath: "empty.ts",
      hunk: { header: "", oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [] }
    }),
    null
  );

  // resolveActiveScopedDiff 隔离不同工作区的旧 scopedDiff，且在 staged 模式未拿到权威结果前绝不以混合 HEAD..worktree 冒充
  const baseDiff = {
    cwd: "D:/repo",
    added: 2,
    removed: 1,
    elapsedMs: 1,
    files: [
      { path: "src/staged.ts", status: "modified", added: 1, removed: 0, binary: false, hunks: [sampleHunk] },
      { path: "src/unstaged.ts", status: "modified", added: 1, removed: 1, binary: false, hunks: [sampleHunk] }
    ]
  };
  const baseStatus = {
    isRepo: true,
    branch: "main",
    ahead: 0,
    behind: 0,
    added: 2,
    removed: 1,
    dirty: true,
    elapsedMs: 1,
    files: [
      { path: "src/staged.ts", status: "M", staged: true, added: 1, removed: 0 },
      { path: "src/unstaged.ts", status: "M", staged: false, added: 1, removed: 1 }
    ]
  };
  const stagedPending = resolveActiveScopedDiff({
    cwd: "D:/repo",
    diffScope: "staged",
    gitDiff: baseDiff,
    gitStatus: baseStatus,
    scopedDiff: { cwd: "D:/other-repo", scope: "staged", result: { cwd: "D:/other-repo", files: [], added: 0, removed: 0, elapsedMs: 1 } }
  });
  assert.equal(stagedPending.hasMatchingScopedDiff, false);
  assert.equal(stagedPending.pending, true);
  assert.deepEqual(stagedPending.activeDiff?.files, []);

  const stagedReady = resolveActiveScopedDiff({
    cwd: "D:/repo",
    diffScope: "staged",
    gitDiff: baseDiff,
    gitStatus: baseStatus,
    scopedDiff: {
      cwd: "D:/repo",
      scope: "staged",
      result: {
        cwd: "D:/repo",
        added: 1,
        removed: 0,
        elapsedMs: 1,
        files: [baseDiff.files[0]]
      }
    },
    scopeLoading: false
  });
  assert.equal(stagedReady.hasMatchingScopedDiff, true);
  assert.equal(stagedReady.pending, false);
  assert.deepEqual(
    stagedReady.activeDiff?.files.map((f) => f.path),
    ["src/staged.ts"]
  );

  const unstagedLeakGuard = resolveActiveScopedDiff({
    cwd: "D:/repo",
    diffScope: "unstaged",
    gitDiff: baseDiff,
    gitStatus: baseStatus,
    scopedDiff: null,
    scopeLoading: false
  });
  assert.equal(unstagedLeakGuard.hasMatchingScopedDiff, false);
  assert.equal(unstagedLeakGuard.pending, true);
  assert.deepEqual(unstagedLeakGuard.activeDiff?.files, []);

  // ChangesPane SSR: 有已暂存文件且无匹配 scopedDiff 时 unstaged 也进入 pending 防止混合 diff 泄露；纯 unstaged 展示禁用态暂存按钮直到 authoritative scopedDiff 返回
  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:/repo",
    gitStatus: baseStatus,
    gitDiff: baseDiff,
    reviewComments: []
  });
  const unstagedPendingHtml = renderToStaticMarkup(React.createElement(ChangesPane, { initialDiffScope: "unstaged" }));
  assert.match(unstagedPendingHtml, /data-testid="changes-scope-loading"/);
  assert.equal(unstagedPendingHtml.includes("src/staged.ts"), false);

  const unstagedOnlyStatus = {
    ...baseStatus,
    files: [{ path: "src/unstaged.ts", status: "M", staged: false, added: 1, removed: 1 }]
  };
  useDesktopStore.setState({ gitStatus: unstagedOnlyStatus });
  const unstagedHtml = renderToStaticMarkup(React.createElement(ChangesPane, { initialDiffScope: "unstaged" }));
  assert.match(unstagedHtml, /data-testid="changes-scope-unstaged-btn"/);
  assert.match(unstagedHtml, /data-testid="changes-scope-staged-btn"/);
  assert.match(unstagedHtml, /data-testid="diff-hunk-stage-btn"[^>]*data-stage-mode="stage"[^>]*disabled=""/);
  assert.match(unstagedHtml, /暂存此块/);
  assert.match(unstagedHtml, /data-testid="diff-hunk-quote-btn"/);
  assert.match(unstagedHtml, /引用到对话/);
  assert.match(unstagedHtml, /data-testid="diff-hunk-discard-btn-0"/);

  useDesktopStore.setState({ gitStatus: baseStatus });
  const stagedLoadingHtml = renderToStaticMarkup(React.createElement(ChangesPane, { initialDiffScope: "staged" }));
  assert.match(stagedLoadingHtml, /data-testid="changes-scope-loading"/);
  assert.equal(stagedLoadingHtml.includes("src/unstaged.ts"), false);
  assert.equal(stagedLoadingHtml.includes("diff-hunk-discard-btn-0"), false);

  // DiffHunkHeaderBar staged 视图仅保留「引用到对话」与「取消暂存」，绝不渲染误导性的红色「撤销此块」按钮
  const stagedBarHtml = renderToStaticMarkup(
    React.createElement(DiffHunkHeaderBar, {
      filePath: "src/staged.ts",
      fileStatus: "modified",
      hunk: sampleHunk,
      locale: "zh",
      staged: true,
      canStageHunk: true,
      isStaging: false,
      isConfirmingDiscard: true,
      isDiscarding: false,
      onStageHunk() {},
      onQuoteHunk() {},
      onRequestDiscard() {},
      onConfirmDiscard() {},
      onCancelDiscard() {}
    })
  );
  assert.match(stagedBarHtml, /data-testid="diff-hunk-stage-btn"[^>]*data-stage-mode="unstage"/);
  assert.match(stagedBarHtml, /取消暂存/);
  assert.match(stagedBarHtml, /data-testid="diff-hunk-quote-btn"/);
  assert.equal(stagedBarHtml.includes("diff-hunk-discard-btn-0"), false);
  assert.equal(stagedBarHtml.includes("diff-hunk-confirm-btn-0"), false);

  // DiffHunkHeaderBar 加载态禁用按钮防双击竞态
  const busyHtml = renderToStaticMarkup(
    React.createElement(DiffHunkHeaderBar, {
      filePath: "src/staged.ts",
      fileStatus: "modified",
      hunk: sampleHunk,
      locale: "en",
      staged: false,
      canStageHunk: true,
      isStaging: true,
      isConfirmingDiscard: false,
      isDiscarding: false,
      onStageHunk() {},
      onQuoteHunk() {},
      onRequestDiscard() {},
      onConfirmDiscard() {},
      onCancelDiscard() {}
    })
  );
  assert.match(busyHtml, /data-testid="diff-hunk-stage-btn"[^>]*disabled=""/);
  assert.match(busyHtml, /aria-busy="true"/);
  assert.match(busyHtml, /Staging…/);
  assert.match(busyHtml, /data-testid="diff-hunk-discard-btn-0"[^>]*disabled=""/);
});

test("buildCursorLineQuote 与真实 CM6 EditorState 的 Mod-l 选区/光标行解析", async () => {
  const { EditorState, buildCursorLineQuote, resolveEditorQuoteFromState } = await loadUiModules();

  const crlfDoc = "export const a = 1;\r\n  const secret = a + 2;\r\n\r\nreturn secret;\r\n";
  const lineQuote = buildCursorLineQuote({
    fullText: crlfDoc,
    line: 2,
    filePath: "src/calc.ts",
    lang: "ts"
  });
  assert.ok(lineQuote);
  assert.equal(lineQuote.startLine, 2);
  assert.equal(lineQuote.endLine, 2);
  assert.equal(lineQuote.lineRangeLabel, "2");
  assert.equal(lineQuote.locationLabel, "src/calc.ts:L2");
  assert.equal(lineQuote.text, "  const secret = a + 2;");
  assert.equal(
    lineQuote.quoteText,
    "src/calc.ts:L2\n```ts\n  const secret = a + 2;\n```"
  );

  // 空行与越界行号返回 null
  assert.equal(buildCursorLineQuote({ fullText: crlfDoc, line: 3, filePath: "src/calc.ts" }), null);
  assert.equal(buildCursorLineQuote({ fullText: crlfDoc, line: 0, filePath: "src/calc.ts" }), null);
  assert.equal(buildCursorLineQuote({ fullText: crlfDoc, line: 99, filePath: "src/calc.ts" }), null);
  assert.equal(buildCursorLineQuote({ fullText: crlfDoc, line: Number.NaN, filePath: "src/calc.ts" }), null);

  // 真实 CM6 EditorState：无选区光标在第 2 行时自动引用光标行 src/calc.ts:L2
  const doc = "const x = 1;\nconst y = x * 2;\n\nconsole.log(y);";
  const line2From = doc.indexOf("const y");
  const cursorOnlyState = EditorState.create({
    doc,
    selection: { anchor: line2From + 6 }
  });
  const fromCursor = resolveEditorQuoteFromState(cursorOnlyState, "src/calc.ts", "ts");
  assert.ok(fromCursor);
  assert.equal(fromCursor.locationLabel, "src/calc.ts:L2");
  assert.equal(fromCursor.text, "const y = x * 2;");

  // 真实 CM6 EditorState：有选区时优先引用选区
  const selState = EditorState.create({
    doc,
    selection: { anchor: 0, head: doc.indexOf("console.log") }
  });
  const fromSel = resolveEditorQuoteFromState(selState, "src/calc.ts", "ts");
  assert.ok(fromSel);
  assert.equal(fromSel.startLine, 1);
  assert.equal(fromSel.endLine, 2);
  assert.equal(fromSel.lineRangeLabel, "1-2");

  // 真实 CM6 EditorState：光标在空行返回 null（避免劫持快捷键）
  const blankLinePos = doc.indexOf("\n\n") + 1;
  const blankState = EditorState.create({
    doc,
    selection: { anchor: blankLinePos }
  });
  assert.equal(resolveEditorQuoteFromState(blankState, "src/calc.ts", "ts"), null);
});

test("编辑器/Diff ↔ 对话深度联动: appendQuote + openPane('chat') + equaxis:focus-composer 聚焦与光标移至末尾", async () => {
  const {
    useDesktopStore,
    FilesEditorPane,
    FOCUS_COMPOSER_EVENT,
    quoteToChatAndFocusComposer,
    subscribeFocusComposer,
    resetPendingFocusComposerForTest
  } = await loadUiModules();

  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const { win, dispatched } = createWindowEventShim();
  globalThis.window = win;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    resetPendingFocusComposerForTest();
    useDesktopStore.setState({
      locale: "zh",
      topMode: "code",
      sidebarView: "observability",
      paneLayout: { type: "leaf", id: "leaf-files", pane: "files" },
      openPanes: ["files"],
      minimizedPanes: [],
      maximizedPane: "files",
      composerDraft: "请帮我审查这段改动：",
      composerAttachments: [],
      cwd: "D:/repo",
      activeEditorPath: "src/app.ts",
      previewFile: {
        relPath: "src/app.ts",
        absPath: "D:/repo/src/app.ts",
        content: "const alpha = 1;\nconst beta = 2;\n",
        size: 34,
        binary: false,
        truncated: false
      },
      previewFileLoading: false,
      editorLoadError: null
    });

    // 1) FilesEditorPane 无选区时工具栏渲染「引用当前行」快捷按钮
    const editorHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.match(editorHtml, /data-testid="files-toolbar-quote-line-btn"/);
    assert.match(editorHtml, /aria-label="引用当前行"/);

    // 2) chat 窗格原本关闭、且 Files 最大化、且在观测视图：触发引用后自动切回 sessions、打开 chat 窗格、取消最大化并追加 quote
    const ok = quoteToChatAndFocusComposer("src/app.ts:L10-L25\n```diff\n+const ok = true;\n```", {
      reason: "diff-hunk"
    });
    assert.equal(ok, true);

    const st = useDesktopStore.getState();
    assert.equal(st.sidebarView, "sessions");
    assert.ok(st.openPanes.includes("chat"), "引用代码后必须确保 chat 窗格可见");
    assert.equal(st.maximizedPane, null, "其他窗格最大化时必须自动解除以露出 chat 窗格");
    assert.equal(st.composerAttachments.length, 1);
    assert.equal(st.composerAttachments[0].kind, "quote");
    assert.ok(st.composerAttachments[0].content.startsWith("src/app.ts:L10-L25"));
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, FOCUS_COMPOSER_EVENT);

    // 3) 模拟刚因 openPane('chat') 挂载的 ComposerBox：挂载时立刻消费 pending 聚焦并把光标移到末尾
    const focusCalls = [];
    const selectionCalls = [];
    const fakeTextarea = {
      value: "请帮我审查这段改动：",
      focus() {
        focusCalls.push(Date.now());
      },
      setSelectionRange(start, end) {
        selectionCalls.push([start, end]);
      }
    };
    const unsubscribe = subscribeFocusComposer(
      () => fakeTextarea,
      true,
      () => true
    );
    assert.equal(focusCalls.length, 1, "首次挂载 ComposerBox 应消费挂起聚焦请求");
    assert.deepEqual(selectionCalls[0], [fakeTextarea.value.length, fakeTextarea.value.length]);

    // 4) 已挂载状态下再次引用：实时事件驱动聚焦并将光标移至新草稿末尾
    fakeTextarea.value = "请解释第 2 行";
    quoteToChatAndFocusComposer("src/app.ts:L2\n```ts\nconst beta = 2;\n```", {
      reason: "editor-quote"
    });
    assert.equal(focusCalls.length, 2);
    assert.deepEqual(selectionCalls[1], [fakeTextarea.value.length, fakeTextarea.value.length]);

    // 4.5) mentionFileInChatAndFocusComposer 同样追加 @mention 附件、保持 chat 可见并聚焦输入框
    const { mentionFileInChatAndFocusComposer } = await loadUiModules();
    const mentioned = mentionFileInChatAndFocusComposer("src/app.ts");
    assert.equal(mentioned, true);
    assert.ok(
      useDesktopStore.getState().composerAttachments.some((a) => a.kind === "mention" && a.path === "src/app.ts")
    );
    assert.equal(focusCalls.length, 3);

    // 5) 弹窗打开（canFocus=false）或分屏次级 Composer（enabled=false）均不得抢焦点
    unsubscribe();
    const blockedFocus = [];
    const unsubBlocked = subscribeFocusComposer(
      () => ({
        value: "x",
        focus() {
          blockedFocus.push("blocked");
        },
        setSelectionRange() {}
      }),
      true,
      () => false
    );
    const unsubExternal = subscribeFocusComposer(
      () => ({
        value: "x",
        focus() {
          blockedFocus.push("external");
        },
        setSelectionRange() {}
      }),
      false,
      () => true
    );
    quoteToChatAndFocusComposer("src/app.ts:L1\n```ts\nconst alpha = 1;\n```");
    assert.deepEqual(blockedFocus, []);
    unsubBlocked();
    unsubExternal();
  } finally {
    resetPendingFocusComposerForTest();
    globalThis.window = prevWindow;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});
