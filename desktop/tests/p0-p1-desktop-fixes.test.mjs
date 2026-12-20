import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-p0-p1-fixes-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时编译目录清理失败时静默忽略
  }
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createReactHookHarness() {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals && "H" in internals, "必须存在 React 19 dispatcher 槽位");

  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  };

  const findReactNodes = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findReactNodes(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props && "children" in node.props) {
      findReactNodes(node.props.children, pred, out);
    }
    return out;
  };

  const findReactNode = (node, pred) => findReactNodes(node, pred)[0] ?? null;

  const mountHookComponent = (Component, initProps) => {
    const hooks = [];
    let idx = 0;
    let dirty = false;
    let idSeq = 0;
    const pendingEffects = [];
    const storeUnsubs = new Map();
    let currentProps = initProps;
    let lastTree = null;
    let unmounted = false;

    const dispatcher = {
      useState(init) {
        const i = idx++;
        if (!(i in hooks)) hooks[i] = typeof init === "function" ? init() : init;
        const set = (updater) => {
          const next = typeof updater === "function" ? updater(hooks[i]) : updater;
          if (!Object.is(next, hooks[i])) {
            hooks[i] = next;
            dirty = true;
          }
        };
        return [hooks[i], set];
      },
      useRef(init) {
        const i = idx++;
        if (!(i in hooks)) hooks[i] = { current: init };
        return hooks[i];
      },
      useEffect(cb, deps) {
        const i = idx++;
        const prev = hooks[i];
        if (!prev || depsChanged(prev.deps, deps)) {
          hooks[i] = { deps, cleanup: prev?.cleanup };
          pendingEffects.push({ index: i, cb, deps });
        }
      },
      useLayoutEffect(cb, deps) {
        this.useEffect(cb, deps);
      },
      useMemo(fn, deps) {
        const i = idx++;
        const prev = hooks[i];
        if (!prev || depsChanged(prev.deps, deps)) hooks[i] = { deps, val: fn() };
        return hooks[i].val;
      },
      useCallback(fn, deps) {
        return this.useMemo(() => fn, deps);
      },
      useId() {
        const i = idx++;
        if (!(i in hooks)) hooks[i] = `r19-${++idSeq}`;
        return hooks[i];
      },
      useContext(ctx) {
        return ctx?._currentValue;
      },
      useDebugValue() {},
      useSyncExternalStore(subscribe, getSnap) {
        const i = idx++;
        if (!storeUnsubs.has(i) && typeof subscribe === "function") {
          const unsub = subscribe(() => {
            dirty = true;
          });
          if (typeof unsub === "function") storeUnsubs.set(i, unsub);
        }
        return getSnap();
      }
    };

    const settle = (nextProps = currentProps) => {
      if (unmounted) return lastTree;
      currentProps = nextProps;
      const prevH = internals.H;
      internals.H = dispatcher;
      try {
        let guard = 0;
        do {
          dirty = false;
          idx = 0;
          lastTree = Component(currentProps);
          const fxList = pendingEffects.splice(0);
          for (const fx of fxList) {
            if (typeof hooks[fx.index]?.cleanup === "function") hooks[fx.index].cleanup();
            hooks[fx.index] = { deps: fx.deps, cleanup: fx.cb() };
          }
          guard += 1;
        } while (dirty && guard < 24);
      } finally {
        internals.H = prevH;
      }
      return lastTree;
    };

    settle(initProps);
    return {
      render: (nextProps) => settle(nextProps),
      flush: () => settle(currentProps),
      tree: () => lastTree,
      unmount: () => {
        unmounted = true;
        for (const unsub of storeUnsubs.values()) unsub();
        storeUnsubs.clear();
        for (const h of hooks) {
          if (h && typeof h.cleanup === "function") h.cleanup();
        }
      }
    };
  };

  return { flushMicrotasks, findReactNode, findReactNodes, mountHookComponent };
}

let bundlePromise = null;
async function loadBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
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
        name: "zustand-live-state",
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

      const outfile = path.join(cacheDir, "p0-p1-bundle.mjs");
      const res = await esbuild({
        stdin: {
          contents: [
            'export { EditorState } from "@codemirror/state";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { storeEpochs } from "./src/renderer/store/slices/types.ts";',
            'export { MAX_SAVED_EDITOR_WORKSPACES } from "./src/renderer/store/slices/workspace-slice.ts";',
            'export { useFilesEditorController } from "./src/renderer/components/files/useFilesEditorController.ts";',
            'export { ensureChatPaneVisible } from "./src/renderer/components/files/editor-chat-link.ts";',
            'export { createEquaxisEditorKeymapBindings } from "./src/renderer/components/files/EquaxisCodeEditor.tsx";',
            'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
            'export { DiffHunkHeaderBar } from "./src/renderer/components/changes/DiffHunkHeaderBar.tsx";',
            'export { resolveActiveScopedDiff } from "./src/renderer/components/changes/ChangesDiffHelpers.ts";',
            'export { SkillsTab } from "./src/renderer/components/settings/customize/SkillsTab.tsx";',
            'export { useModelsTabController } from "./src/renderer/components/settings/models/useModelsTabController.ts";',
            'export { useTraceDetailLoaders, TRACE_TRANSCRIPT_CACHE_MAX, TRACE_PAYLOADS_CACHE_MAX, TRACE_ANALYSIS_CACHE_MAX } from "./src/renderer/components/observability/regression/useTraceDetailLoaders.ts";',
            'export { paLoadRemoteModels, paLoadRemoteDiff, paLoadRemoteDiffFile, paLoadRemoteHistory, paLoadRemoteFiles, makePaThreadKey, makePaDiffKey, MAX_PA_THREADS_CACHE_ENTRIES, MAX_PA_DIFF_CACHE_ENTRIES, MAX_PA_FILES_CACHE_ENTRIES } from "./src/renderer/store/slices/pa-remote-runtime.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: {
          ...getProtocolEsbuildAlias(repoRoot),
          "@shared": path.join(desktopRoot, "src", "shared")
        },
        plugins: [portalPassthroughPlugin, zustandWrapperPlugin],
        packages: "external",
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

function makeSampleHunk(header, lineText, rawHunkIndex = 0) {
  return {
    header,
    oldStart: 10,
    oldLines: 2,
    newStart: 10,
    newLines: 3,
    rawHunkIndex,
    lines: [
      { type: "context", oldLine: 10, newLine: 10, content: "const base = 1;" },
      { type: "add", oldLine: null, newLine: 11, content: lineText }
    ]
  };
}

function makeWindowMock(equaxisApi) {
  const timers = new Map();
  let nextTimerId = 1;
  const clearedTimers = [];
  return {
    clearedTimers,
    timers,
    win: {
      equaxis: equaxisApi,
      innerWidth: 1280,
      innerHeight: 800,
      location: { search: "" },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      matchMedia: () => ({ matches: true, addEventListener: () => {} }),
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id) => {
        clearedTimers.push(id);
        timers.delete(id);
      }
    }
  };
}

test("P0-5: useFilesEditorController 默认工作区模式支持第 4/5 层目录懒展开，且 treeOpSeqRef 拦截刷新与切目录/切项目竞态", async () => {
  const { useDesktopStore, useFilesEditorController } = await loadBundle();
  const { mountHookComponent, flushMicrotasks } = createReactHookHarness();
  const prevWindow = globalThis.window;

  const pendingByRelPath = new Map();
  const pendingCustomByRoot = new Map();
  const { win } = makeWindowMock({
    fsTree: async (params) => {
      if (params.relPath) {
        const key = `${params.root}::${params.relPath}`;
        const d = createDeferred();
        pendingByRelPath.set(key, d);
        return await d.promise;
      }
      const key = `${params.root}::${params.includeAll ? "all" : "default"}`;
      const d = createDeferred();
      pendingCustomByRoot.set(key, d);
      return await d.promise;
    }
  });
  globalThis.window = win;

  try {
    const initialTree = [
      {
        name: "lvl1",
        relPath: "lvl1",
        kind: "dir",
        children: [
          {
            name: "lvl2",
            relPath: "lvl1/lvl2",
            kind: "dir",
            children: [
              { name: "lvl3", relPath: "lvl1/lvl2/lvl3", kind: "dir" }
            ]
          }
        ]
      }
    ];

    useDesktopStore.setState({
      locale: "zh",
      cwd: "D:/ws-deep-tree",
      permissionMode: "default",
      fileTree: initialTree,
      treeLoading: false,
      activeEditorPath: null,
      previewFile: null
    });

    let latestCtrl = null;
    const Harness = () => {
      latestCtrl = useFilesEditorController();
      return null;
    };
    const mounted = mountHookComponent(Harness, {});

    // 1) 默认工作区模式（!usingCustomTree）展开第 3 层目录 -> 第 4 层节点写入并可见
    latestCtrl.handleExpandTreeDir("lvl1/lvl2/lvl3");
    const expand3 = pendingByRelPath.get("D:/ws-deep-tree::lvl1/lvl2/lvl3");
    assert.ok(expand3, "点击第 3 层目录必须发起 fsTree 懒展开请求");
    expand3.resolve([
      { name: "lvl4", relPath: "lvl1/lvl2/lvl3/lvl4", kind: "dir" },
      { name: "leaf4.ts", relPath: "lvl1/lvl2/lvl3/leaf4.ts", kind: "file" }
    ]);
    await flushMicrotasks();
    mounted.flush();

    const lvl3After = latestCtrl.displayedTreeNodes[0].children[0].children[0];
    assert.deepEqual(
      lvl3After.children?.map((n) => n.relPath),
      ["lvl1/lvl2/lvl3/lvl4", "lvl1/lvl2/lvl3/leaf4.ts"],
      "默认工作区模式下第 4 层子节点必须回写到 displayedTreeNodes"
    );

    // 2) 继续展开第 4 层目录 -> 第 5 层节点也能继续懒展开
    latestCtrl.handleExpandTreeDir("lvl1/lvl2/lvl3/lvl4");
    const expand4 = pendingByRelPath.get("D:/ws-deep-tree::lvl1/lvl2/lvl3/lvl4");
    assert.ok(expand4);
    expand4.resolve([{ name: "deep5.ts", relPath: "lvl1/lvl2/lvl3/lvl4/deep5.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();

    const lvl4After = latestCtrl.displayedTreeNodes[0].children[0].children[0].children[0];
    assert.deepEqual(lvl4After.children?.map((n) => n.relPath), ["lvl1/lvl2/lvl3/lvl4/deep5.ts"]);

    // 3) 竞态保护 A：懒展开未返回前触发 handleRefreshTree() -> 旧懒展开晚到不得覆盖新树
    latestCtrl.handleExpandTreeDir("lvl1/lvl2/lvl3/lvl4");
    const staleExpand = pendingByRelPath.get("D:/ws-deep-tree::lvl1/lvl2/lvl3/lvl4");
    latestCtrl.handleRefreshTree();
    const freshRoot = pendingCustomByRoot.get("D:/ws-deep-tree::default");
    assert.ok(freshRoot);
    freshRoot.resolve([{ name: "fresh-root.ts", relPath: "fresh-root.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();
    staleExpand.resolve([{ name: "stale-ghost.ts", relPath: "lvl1/lvl2/lvl3/lvl4/stale-ghost.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();
    assert.deepEqual(
      latestCtrl.displayedTreeNodes.map((n) => n.relPath),
      ["fresh-root.ts"],
      "刷新树后晚到的旧懒展开响应必须被 treeOpSeqRef 丢弃"
    );

    // 4) 竞态保护 B：自定义 browseRoot 刷新期间快切目录 -> 旧目录晚到响应不得覆盖新目录树
    latestCtrl.setBrowseRoot("D:/ext-root-a");
    mounted.flush();
    const loadA = pendingCustomByRoot.get("D:/ext-root-a::default");
    assert.ok(loadA);
    latestCtrl.handleRefreshTree();
    const refreshA = pendingCustomByRoot.get("D:/ext-root-a::default");
    latestCtrl.setBrowseRoot("D:/ext-root-b");
    mounted.flush();
    const loadB = pendingCustomByRoot.get("D:/ext-root-b::default");
    assert.ok(loadB);
    loadB.resolve([{ name: "from-b.ts", relPath: "from-b.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();
    refreshA.resolve([{ name: "from-a-stale.ts", relPath: "from-a-stale.ts", kind: "file" }]);
    loadA.resolve([{ name: "from-a-older.ts", relPath: "from-a-older.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();
    assert.deepEqual(
      latestCtrl.displayedTreeNodes.map((n) => n.relPath),
      ["from-b.ts"],
      "切换目录后旧 browseRoot 的晚到刷新不得覆盖新目录树"
    );

    // 5) 竞态保护 C：切工作区 cwd 后旧项目晚到懒展开不得写入新项目 fileTree
    useDesktopStore.setState({
      cwd: "D:/ws-project-one",
      fileTree: [{ name: "dir", relPath: "dir", kind: "dir" }]
    });
    mounted.flush();
    latestCtrl.handleExpandTreeDir("dir");
    const staleProjectExpand = pendingByRelPath.get("D:/ws-project-one::dir");
    assert.ok(staleProjectExpand);
    useDesktopStore.setState({
      cwd: "D:/ws-project-two",
      fileTree: [{ name: "dir", relPath: "dir", kind: "dir" }]
    });
    mounted.flush();
    staleProjectExpand.resolve([{ name: "leak-from-one.ts", relPath: "dir/leak-from-one.ts", kind: "file" }]);
    await flushMicrotasks();
    mounted.flush();
    assert.equal(
      useDesktopStore.getState().fileTree[0].children,
      undefined,
      "切工作区后旧项目的晚到懒展开绝不可写入新项目的同名目录"
    );

    mounted.unmount();
  } finally {
    globalThis.window = prevWindow;
  }
});

test("P0-6 + P1-1: ChangesPane 运行态 staged 加载期不泄露混合 Diff、不渲染 Discard hunk、单次操作不重复 3x gitDiff、切 cwd 重置状态且 /code-review 与 /ultrareview 绑定活跃会话并展示聊天窗格", async () => {
  const { useDesktopStore, ChangesPane } = await loadBundle();
  const { mountHookComponent, flushMicrotasks, findReactNode, findReactNodes } = createReactHookHarness();
  const prevWindow = globalThis.window;

  const gitDiffCalls = [];
  const pendingDiffResolvers = [];
  const promptCalls = [];

  const mixedHunk = makeSampleHunk("@@ -10,2 +10,3 @@ mixed", "const unstagedOnly = true;", 0);
  const stagedOnlyHunk = makeSampleHunk("@@ -20,2 +20,3 @@ staged", "const stagedOnly = true;", 0);

  const mixedDiff = {
    cwd: "D:/repo-changes-1",
    added: 2,
    removed: 0,
    elapsedMs: 1,
    files: [
      { path: "src/mixed.ts", status: "modified", added: 1, removed: 0, binary: false, hunks: [mixedHunk] },
      { path: "src/unstaged-only.ts", status: "modified", added: 1, removed: 0, binary: false, hunks: [mixedHunk] }
    ]
  };
  const stagedAuthoritativeDiff = {
    cwd: "D:/repo-changes-1",
    added: 1,
    removed: 0,
    elapsedMs: 1,
    files: [
      { path: "src/mixed.ts", status: "modified", added: 1, removed: 0, binary: false, hunks: [stagedOnlyHunk] }
    ]
  };
  const statusRepo1 = {
    isRepo: true,
    branch: "main",
    ahead: 0,
    behind: 0,
    added: 2,
    removed: 0,
    dirty: true,
    elapsedMs: 1,
    files: [
      { path: "src/mixed.ts", status: "M", staged: true, added: 1, removed: 0 },
      { path: "src/unstaged-only.ts", status: "M", staged: false, added: 1, removed: 0 }
    ]
  };

  let deferStagedDiff = false;
  const { win } = makeWindowMock({
    gitStatus: async ({ cwd }) => ({ ...statusRepo1, branch: cwd.endsWith("2") ? "dev" : "main" }),
    gitWorktrees: async () => [],
    gitStageHunk: async () => ({ ok: true }),
    gitDiscardHunk: async () => ({ ok: true }),
    gitDiff: async (params) => {
      gitDiffCalls.push(params);
      if (params.staged === true && deferStagedDiff) {
        const d = createDeferred();
        pendingDiffResolvers.push(d);
        return await d.promise;
      }
      if (params.staged === true) {
        return { ...stagedAuthoritativeDiff, cwd: params.cwd };
      }
      return { ...mixedDiff, cwd: params.cwd };
    }
  });
  globalThis.window = win;

  const origSendPrompt = useDesktopStore.getState().sendPrompt;
  try {
    useDesktopStore.setState({
      locale: "zh",
      cwd: "D:/repo-changes-1",
      activeSessionId: "sess-review-42",
      topMode: "code",
      sidebarView: "observability",
      paneLayout: { type: "leaf", id: "leaf-diff", pane: "diff" },
      openPanes: ["diff"],
      minimizedPanes: [],
      maximizedPane: "diff",
      gitStatus: statusRepo1,
      gitDiff: mixedDiff,
      reviewComments: [],
      sendPrompt: async (text, comments, opts) => {
        promptCalls.push({ text, comments, opts });
        return true;
      }
    });

    const mounted = mountHookComponent(ChangesPane, { initialDiffScope: "unstaged" });
    await flushMicrotasks();
    mounted.flush();

    // 1) 切到 staged 视图时，在权威 staged gitDiff 返回前必须展示 loading 且绝不泄露混合 HEAD..worktree Hunk
    deferStagedDiff = true;
    const scopeSwitch = findReactNode(mounted.tree(), (n) => n.props?.diffScope !== undefined && typeof n.props?.onChange === "function");
    assert.ok(scopeSwitch, "应挂载 DiffScopeSwitch");
    scopeSwitch.props.onChange("staged");
    mounted.flush();

    const loadingEl = findReactNode(mounted.tree(), (n) => n.props?.["data-testid"] === "changes-scope-loading");
    assert.ok(loadingEl, "staged 权威 Diff 加载中必须展示加载指示器");
    const leakedBarsWhileLoading = findReactNodes(mounted.tree(), (n) => n.type?.name === "DiffHunkHeaderBar");
    assert.equal(leakedBarsWhileLoading.length, 0, "staged 加载期绝不得渲染混合 HEAD..worktree 的 hunk");

    // 2) 解析权威 staged Diff 后：展示真实 staged hunk、仅保留 Unstage hunk，绝不渲染 Discard hunk
    assert.equal(pendingDiffResolvers.length, 1);
    pendingDiffResolvers.shift().resolve(stagedAuthoritativeDiff);
    await flushMicrotasks();
    mounted.flush();

    assert.equal(
      findReactNode(mounted.tree(), (n) => n.props?.["data-testid"] === "changes-scope-loading"),
      null,
      "staged 权威 Diff 返回后应退出加载态"
    );
    const stagedBar = findReactNode(mounted.tree(), (n) => n.props?.staged === true && typeof n.props?.onStageHunk === "function");
    assert.ok(stagedBar, "staged 视图必须渲染 DiffHunkHeaderBar");
    const mountedBar = mountHookComponent(stagedBar.type, stagedBar.props);
    assert.ok(
      findReactNode(mountedBar.tree(), (n) => n.props?.["data-testid"] === "diff-hunk-stage-btn" && n.props?.["data-stage-mode"] === "unstage"),
      "staged 视图必须保留 Unstage hunk 按钮"
    );
    assert.equal(
      findReactNode(mountedBar.tree(), (n) => n.props?.["data-testid"] === "diff-hunk-discard-btn-0"),
      null,
      "staged 视图严禁渲染误导性的 Discard hunk 按钮"
    );
    mountedBar.unmount();

    // 3) 单次 Unstage hunk 操作不得级联发出 3 次 gitDiff（refreshGit 1 次 + ChangesPane scoped effect 最多 1 次）
    deferStagedDiff = false;
    gitDiffCalls.length = 0;
    await stagedBar.props.onStageHunk();
    await flushMicrotasks();
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();
    const scopedCallsAfterStage = gitDiffCalls.filter((c) => c.staged !== undefined);
    assert.equal(scopedCallsAfterStage.length, 1, `单次 Hunk 暂存/取消暂存仅允许触发 1 次分区 gitDiff，实际: ${scopedCallsAfterStage.length}`);
    assert.ok(gitDiffCalls.length <= 2, `单次 Hunk 操作总 gitDiff 次数必须 <= 2（消除 3x 重复），实际: ${gitDiffCalls.length}`);

    // 3.5) 切回 unstaged 后 Discard hunk 按钮正常渲染，且单次 Discard hunk 同样仅触发 1 次分区 gitDiff
    const scopeSwitchBack = findReactNode(mounted.tree(), (n) => n.props?.diffScope !== undefined && typeof n.props?.onChange === "function");
    scopeSwitchBack.props.onChange("unstaged");
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();
    const unstagedBar = findReactNode(mounted.tree(), (n) => n.props?.staged === false && typeof n.props?.onConfirmDiscard === "function");
    assert.ok(unstagedBar, "unstaged 视图必须渲染 DiffHunkHeaderBar");
    const mountedUnstagedBar = mountHookComponent(unstagedBar.type, unstagedBar.props);
    assert.ok(
      findReactNode(mountedUnstagedBar.tree(), (n) => n.props?.["data-testid"] === "diff-hunk-discard-btn-0"),
      "unstaged 视图必须保留 Discard hunk 按钮"
    );
    mountedUnstagedBar.unmount();
    gitDiffCalls.length = 0;
    await unstagedBar.props.onConfirmDiscard();
    await flushMicrotasks();
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();
    assert.equal(
      gitDiffCalls.filter((c) => c.staged !== undefined).length,
      1,
      "单次 Discard hunk 仅允许触发 1 次分区 gitDiff"
    );
    assert.ok(gitDiffCalls.length <= 2, "单次 Discard hunk 总 gitDiff 次数必须 <= 2");

    // 切回 staged 以便后续测试切 cwd 时 diffScope 从 staged 重置回 unstaged
    findReactNode(mounted.tree(), (n) => n.props?.diffScope !== undefined && typeof n.props?.onChange === "function").props.onChange("staged");
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();

    // 4) /code-review 与 /ultrareview 按钮必须唤起 chat 窗格（解除最大化并切回 sessions）且透传 targetSessionId
    const codeReviewBtn = findReactNode(mounted.tree(), (n) => n.type === "button" && n.props?.title === "/code-review");
    const ultraReviewBtn = findReactNode(mounted.tree(), (n) => n.type === "button" && n.props?.title === "/ultrareview");
    assert.ok(codeReviewBtn && ultraReviewBtn);

    codeReviewBtn.props.onClick();
    assert.equal(useDesktopStore.getState().sidebarView, "sessions");
    assert.ok(useDesktopStore.getState().openPanes.includes("chat"));
    assert.equal(useDesktopStore.getState().maximizedPane, null);
    assert.equal(promptCalls[0]?.opts?.targetSessionId, "sess-review-42");

    useDesktopStore.setState({ maximizedPane: "diff", sidebarView: "customize" });
    ultraReviewBtn.props.onClick();
    assert.equal(useDesktopStore.getState().sidebarView, "sessions");
    assert.equal(useDesktopStore.getState().maximizedPane, null);
    assert.equal(promptCalls[1]?.opts?.targetSessionId, "sess-review-42");

    // 5) 切换 cwd 时必须重置 diffScope、findQuery、confirmDiscardPath、hunkDiscardError
    const findBtn = findReactNode(mounted.tree(), (n) => n.type === "button" && n.props?.["aria-label"] === "在变更中搜索");
    assert.ok(findBtn);
    findBtn.props.onClick();
    mounted.flush();
    const findInput = findReactNode(mounted.tree(), (n) => n.type === "input" && typeof n.props?.onChange === "function");
    assert.ok(findInput);
    findInput.props.onChange({ target: { value: "stale-filter" } });
    mounted.flush();
    assert.equal(
      findReactNode(mounted.tree(), (n) => n.type === "input")?.props?.value,
      "stale-filter"
    );

    useDesktopStore.setState({
      cwd: "D:/repo-changes-2",
      gitDiff: { ...mixedDiff, cwd: "D:/repo-changes-2" },
      gitStatus: { ...statusRepo1, branch: "dev" }
    });
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();

    const scopeAfterSwitch = findReactNode(mounted.tree(), (n) => n.props?.diffScope !== undefined && typeof n.props?.onChange === "function");
    assert.equal(scopeAfterSwitch?.props?.diffScope, "unstaged", "切换 cwd 必须将 diffScope 重置为 unstaged");
    assert.equal(
      findReactNode(mounted.tree(), (n) => n.type === "input")?.props?.value,
      "",
      "切换 cwd 必须清空 findQuery"
    );

    mounted.unmount();
  } finally {
    useDesktopStore.setState({ sendPrompt: origSendPrompt });
    globalThis.window = prevWindow;
  }
});

test("P1-2 & P1-5: ensureChatPaneVisible 解除 chatMaximizedPane、EquaxisCodeEditor Mod-l preventDefault、空会话切项目隔离代码引用与 savedEditorByWorkspace 仅留脏稿且上限 12 工作区", async () => {
  const {
    EditorState,
    useDesktopStore,
    ensureChatPaneVisible,
    createEquaxisEditorKeymapBindings,
    MAX_SAVED_EDITOR_WORKSPACES
  } = await loadBundle();
  const prevWindow = globalThis.window;

  // 1) ensureChatPaneVisible 在 topMode === "chat" 时保持 chat 模式并解除 chatMaximizedPane
  useDesktopStore.setState({
    topMode: "chat",
    sidebarView: "customize",
    chatMaximizedPane: "session:compare-2"
  });
  ensureChatPaneVisible();
  assert.equal(useDesktopStore.getState().topMode, "chat");
  assert.equal(useDesktopStore.getState().sidebarView, "sessions");
  assert.equal(useDesktopStore.getState().chatMaximizedPane, null);

  // 2) EquaxisCodeEditor Mod-l 快捷键绑定必须声明 preventDefault: true 且正确引用光标行/空行返回 false
  const quoted = [];
  const bindings = createEquaxisEditorKeymapBindings({
    getCallbacks: () => ({
      filePath: "src/mod.ts",
      lang: "ts",
      readOnly: false,
      onSaveRequest: () => {},
      onQuoteSelection: (q) => quoted.push(q)
    }),
    flushPendingDraft: () => "",
    computeSelectionQuote: () => null
  });
  const modL = bindings.find((b) => b.key === "Mod-l");
  assert.ok(modL, "必须注册 Mod-l 快捷键");
  assert.equal(modL.preventDefault, true, "Mod-l 必须设置 preventDefault: true 防止浏览器地址栏抢焦");
  const docState = EditorState.create({ doc: "const a = 1;\n\nconst b = 2;", selection: { anchor: 3 } });
  assert.equal(modL.run({ state: docState }), true);
  assert.equal(quoted.length, 1);
  assert.equal(quoted[0].locationLabel, "src/mod.ts:L1");
  const blankState = EditorState.create({ doc: "const a = 1;\n\nconst b = 2;", selection: { anchor: 13 } });
  assert.equal(modL.run({ state: blankState }), false);

  // 3) workspace-slice: !activeSessionId 切项目清空项目 A 的代码引用（quote/mention），且 savedEditorByWorkspace 仅存脏文件+上限 12
  const { win } = makeWindowMock({
    switchWorkspace: async ({ cwd }) => ({ ok: true, cwd }),
    projectConfigGet: async () => null,
    modelsList: async () => [],
    projectsList: async () => [],
    gitStatus: async () => ({ isRepo: false, branch: "", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [], elapsedMs: 1 }),
    gitDiff: async () => null,
    gitWorktrees: async () => [],
    fsTree: async () => [],
    sessionsList: async () => [],
    commandsList: async () => [],
    previewState: async () => null,
    scheduledList: async () => [],
    harnessSnapshot: async () => null,
    memoryStats: async () => null,
    memoryGraph: async () => null,
    approvalsList: async () => [],
    sessionApprovalRulesList: async () => [],
    companionOverview: async () => null,
    fsRead: async ({ root, relPath }) => ({
      relPath,
      absPath: `${root}/${relPath}`,
      content: `disk:${relPath}`,
      contentHash: `hash-${relPath}`,
      bytes: 12,
      lines: 1,
      truncated: false,
      binary: false
    })
  });
  globalThis.window = win;

  try {
    useDesktopStore.setState({
      topMode: "code",
      cwd: "D:/ws-leak-a",
      activeSessionId: null,
      composerDraft: "",
      composerAttachments: [
        { id: "q-1", kind: "quote", name: "a.ts:1", content: "a.ts:L1\n```ts\nconst a = 1;\n```" },
        { id: "m-1", kind: "mention", name: "a.ts", path: "src/a.ts" }
      ],
      editorDrafts: {
        "dirty.ts": "unsaved-edit-a",
        "clean-big.ts": "x".repeat(4096)
      },
      editorDirty: {
        "dirty.ts": true,
        "clean-big.ts": false
      },
      editorBaseHashes: {
        "dirty.ts": "h-dirty",
        "clean-big.ts": "h-clean"
      },
      editorConflicts: {},
      activeEditorPath: "dirty.ts"
    });

    await useDesktopStore.getState().switchWorkspace("D:/ws-leak-b");
    assert.deepEqual(
      useDesktopStore.getState().composerAttachments,
      [],
      "空会话切工作区时必须清空项目 A 的代码引用附件，防止跨项目泄漏"
    );

    // 切回 D:/ws-leak-a：脏文件草稿与基线哈希完整恢复，未脏大文件不得被锁入 savedEditorByWorkspace
    await useDesktopStore.getState().switchWorkspace("D:/ws-leak-a");
    assert.equal(useDesktopStore.getState().editorDrafts["dirty.ts"], "unsaved-edit-a");
    assert.equal(useDesktopStore.getState().editorDirty["dirty.ts"], true);
    assert.equal(useDesktopStore.getState().editorBaseHashes["dirty.ts"], "h-dirty");
    assert.equal(
      useDesktopStore.getState().editorDrafts["clean-big.ts"],
      undefined,
      "未脏的非活跃文件绝不可锁入 savedEditorByWorkspace 内存"
    );
    assert.equal(useDesktopStore.getState().editorBaseHashes["clean-big.ts"], undefined);

    // 连续切换超过 MAX_SAVED_EDITOR_WORKSPACES (12) 个带脏草稿的工作区 -> 最早工作区被 LRU 淘汰，最近工作区保留
    assert.equal(MAX_SAVED_EDITOR_WORKSPACES, 12);
    const totalWs = MAX_SAVED_EDITOR_WORKSPACES + 3;
    for (let i = 0; i < totalWs; i += 1) {
      const wsPath = `D:/ws-lru-${i}`;
      await useDesktopStore.getState().switchWorkspace(wsPath);
      useDesktopStore.getState().setEditorDraft(`file-${i}.ts`, `dirty-${i}`);
    }
    await useDesktopStore.getState().switchWorkspace("D:/ws-lru-sink");

    // 最旧的 ws-lru-0（已被淘汰）切回后不应恢复脏草稿
    await useDesktopStore.getState().switchWorkspace("D:/ws-lru-0");
    assert.equal(useDesktopStore.getState().editorDrafts["file-0.ts"], undefined, "超出 12 个工作区上限的最旧草稿必须被淘汰");

    // 最近的 ws-lru-(totalWs-1) 切回后仍完整保留脏草稿
    const newestIdx = totalWs - 1;
    await useDesktopStore.getState().switchWorkspace(`D:/ws-lru-${newestIdx}`);
    assert.equal(useDesktopStore.getState().editorDrafts[`file-${newestIdx}.ts`], `dirty-${newestIdx}`);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("P1-3: SkillsTab runImmediately 尊重 Chat 模式并解除最大化，且 refreshSlashCommands 在切 cwd 与卸载后丢弃过期响应", async () => {
  const { useDesktopStore, SkillsTab } = await loadBundle();
  const { mountHookComponent, flushMicrotasks, findReactNode } = createReactHookHarness();
  const prevWindow = globalThis.window;

  const sentPrompts = [];
  let pendingCommandsDeferred = null;
  const { win } = makeWindowMock({
    skillsList: async () => [
      {
        name: "my-skill",
        scope: "project",
        filePath: "D:/repo-skill-a/.equaxis/skills/my-skill/SKILL.md",
        description: "desc",
        category: "ops",
        triggers: [],
        body: "body",
        updatedAt: "2026-12-20T00:00:00Z"
      }
    ],
    skillsDelete: async () => [],
    commandsList: async () => {
      pendingCommandsDeferred = createDeferred();
      return await pendingCommandsDeferred.promise;
    }
  });
  globalThis.window = win;

  const origSendPrompt = useDesktopStore.getState().sendPrompt;
  try {
    useDesktopStore.setState({
      locale: "zh",
      cwd: "D:/repo-skill-a",
      topMode: "chat",
      sidebarView: "customize",
      settingsOpen: true,
      chatMaximizedPane: "session:other",
      activeSessionId: "chat-sess-9",
      slashCommands: [{ name: "deploy", source: "skill", description: "Deploy service" }],
      sendPrompt: async (text, comments, opts) => {
        sentPrompts.push({ text, comments, opts });
        return true;
      }
    });

    const mounted = mountHookComponent(SkillsTab, {});
    await flushMicrotasks();
    mounted.flush();

    // 1) Chat 模式下点击 Run：不强切 code 模式，解除 chatMaximizedPane 并发送到当前 chat 会话
    const runBtn = findReactNode(mounted.tree(), (n) => n.props?.["data-command-execute"] === "deploy");
    assert.ok(runBtn, "应找到 /deploy 立即运行按钮");
    runBtn.props.onClick();
    assert.equal(useDesktopStore.getState().settingsOpen, false);
    assert.equal(useDesktopStore.getState().sidebarView, "sessions");
    assert.equal(useDesktopStore.getState().topMode, "chat", "runImmediately 在 Chat 模式下不得强切回 code");
    assert.equal(useDesktopStore.getState().chatMaximizedPane, null, "runImmediately 必须解除 chatMaximizedPane");
    assert.deepEqual(sentPrompts[0], {
      text: "/deploy",
      comments: [],
      opts: { targetSessionId: "chat-sess-9" }
    });

    // 2) 删除技能触发 refreshSlashCommands -> 在响应返回前切 cwd -> 过期命令不得覆写新工作区 slashCommands
    const deleteBtn = findReactNode(mounted.tree(), (n) => n.type === "button" && n.props?.["aria-label"] === "删除");
    assert.ok(deleteBtn);
    deleteBtn.props.onClick();
    mounted.flush();
    const confirmDeleteBtn = findReactNode(mounted.tree(), (n) => n.type === "button" && n.props?.children === "确认删除");
    assert.ok(confirmDeleteBtn);
    await confirmDeleteBtn.props.onClick();
    await flushMicrotasks();
    assert.ok(pendingCommandsDeferred, "删除技能后应发起 commandsList 刷新");

    const repoBCommands = [{ name: "from-b", source: "builtin", description: "B" }];
    useDesktopStore.setState({ cwd: "D:/repo-skill-b", slashCommands: repoBCommands });
    mounted.flush();

    pendingCommandsDeferred.resolve([{ name: "stale-from-a", source: "skill", description: "A" }]);
    await flushMicrotasks();
    assert.deepEqual(
      useDesktopStore.getState().slashCommands,
      repoBCommands,
      "切换 cwd 后旧工作区晚到的 commandsList 不得覆写新工作区 slashCommands"
    );

    // 3) 卸载后晚到的 commandsList 也不得回写 Store
    pendingCommandsDeferred = null;
    mounted.render({ refreshNonce: 1 });
    await flushMicrotasks();
    assert.ok(pendingCommandsDeferred);
    const staleAfterUnmount = pendingCommandsDeferred;
    mounted.unmount();
    staleAfterUnmount.resolve([{ name: "ghost-after-unmount", source: "skill", description: "ghost" }]);
    await flushMicrotasks();
    assert.deepEqual(useDesktopStore.getState().slashCommands, repoBCommands);
  } finally {
    useDesktopStore.setState({ sendPrompt: origSendPrompt });
    globalThis.window = prevWindow;
  }
});

test("P1-3: useModelsTabController 防跨 Provider 连接测试串写、防切工作区/并发刷新覆写快照、清理 toastTimerRef", async () => {
  const { useDesktopStore, useModelsTabController } = await loadBundle();
  const { mountHookComponent, flushMicrotasks } = createReactHookHarness();
  const prevWindow = globalThis.window;

  const makeSnap = (tag) => ({
    cwd: `D:/repo-${tag}`,
    mainSource: "user",
    fallbackProvider: "",
    fallbackModel: "",
    providers: [
      { id: "prov-a", name: `Provider A (${tag})`, api: "openai-completions", baseUrl: "https://a.test/v1", configured: true, hasApiKey: true, headers: {}, models: [{ id: `a-${tag}`, name: `a-${tag}` }] },
      { id: "prov-b", name: `Provider B (${tag})`, api: "openai-completions", baseUrl: "https://b.test/v1", configured: true, hasApiKey: true, headers: {}, models: [{ id: `b-${tag}`, name: `b-${tag}` }] }
    ],
    slots: [
      { slot: "main", configured: true, provider: "prov-a", model: `a-${tag}`, resolved: `prov-a/a-${tag}`, error: null }
    ],
    availableModels: [
      { provider: "prov-a", id: `a-${tag}`, name: `a-${tag}` },
      { provider: "prov-b", id: `b-${tag}`, name: `b-${tag}` }
    ]
  });

  let testConnDeferred = null;
  let upsertDeferred = null;
  let slotDeferred = null;
  let deleteDeferred = null;
  let configGetCalls = 0;

  const { win, clearedTimers, timers } = makeWindowMock({
    modelsConfigGet: async ({ cwd }) => {
      configGetCalls += 1;
      const tag = cwd.split("-").pop() || "init";
      return makeSnap(`${tag}-${configGetCalls}`);
    },
    modelsProviderTest: async () => {
      testConnDeferred = createDeferred();
      return await testConnDeferred.promise;
    },
    modelsProviderUpsert: async () => {
      upsertDeferred = createDeferred();
      return await upsertDeferred.promise;
    },
    modelsSlotUpdate: async () => {
      slotDeferred = createDeferred();
      return await slotDeferred.promise;
    },
    modelsProviderDelete: async () => {
      deleteDeferred = createDeferred();
      return await deleteDeferred.promise;
    },
    modelsList: async () => []
  });
  globalThis.window = win;

  try {
    useDesktopStore.setState({
      cwd: "D:/repo-alpha",
      activeModel: { provider: "prov-a", id: "a-alpha-1" }
    });

    let ctrl = null;
    const Harness = () => {
      ctrl = useModelsTabController();
      return null;
    };
    const mounted = mountHookComponent(Harness, {});
    await flushMicrotasks();
    mounted.flush();
    assert.equal(ctrl.selectedId, "prov-a");

    // 1) handleTestConnection 切 Provider 时丢弃慢响应，防止将 A 的模型导入 B
    const testPromise = ctrl.handleTestConnection();
    mounted.flush();
    assert.equal(ctrl.testingConn, true);

    const provB = ctrl.snapshot.providers.find((p) => p.id === "prov-b");
    ctrl.handleSelectProvider(provB);
    mounted.flush();
    assert.equal(ctrl.selectedId, "prov-b");
    assert.equal(ctrl.testingConn, false, "切换 Provider 后 testingConn 必须立即复位");

    testConnDeferred.resolve({ ok: true, latencyMs: 50, discoveredModels: ["leaked-from-a"] });
    await testPromise;
    await flushMicrotasks();
    mounted.flush();
    assert.equal(ctrl.testResult, null, "旧 Provider A 的慢速测试结果绝不得写入 Provider B");
    ctrl.handleImportDiscoveredModels();
    mounted.flush();
    assert.equal(
      ctrl.draft.models.some((m) => m.id === "leaked-from-a"),
      false,
      "不得把 Provider A 的模型导入 Provider B"
    );

    // 2) handleSaveProvider 在切 cwd 后晚到，不得覆写新工作区快照
    const savePromise = ctrl.handleSaveProvider();
    mounted.flush();
    useDesktopStore.setState({ cwd: "D:/repo-beta" });
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();
    const betaSnapCwd = ctrl.snapshot.cwd;
    assert.match(betaSnapCwd, /beta/);

    upsertDeferred.resolve(makeSnap("stale-alpha-save"));
    await savePromise;
    await flushMicrotasks();
    mounted.flush();
    assert.equal(ctrl.snapshot.cwd, betaSnapCwd, "旧工作区晚到的 handleSaveProvider 响应不得覆写新工作区快照");

    // 3) handleSlotChange 发起后被更新的 loadSnapshot 抢先，晚到 slot 响应不得倒灌
    const slotPromise = ctrl.handleSlotChange("main", "prov-b/b-beta-2");
    mounted.flush();
    const newerLoad = ctrl.loadSnapshot();
    await newerLoad;
    await flushMicrotasks();
    mounted.flush();
    const newerSnap = ctrl.snapshot;
    slotDeferred.resolve(makeSnap("stale-slot-update"));
    await slotPromise;
    await flushMicrotasks();
    mounted.flush();
    assert.equal(ctrl.snapshot, newerSnap, "被更新的 loadSnapshot 淘汰的 handleSlotChange 不得倒灌快照");

    // 4) handleDeleteProvider 在切 cwd 后晚到，不得覆写新工作区快照
    const delPromise = ctrl.handleDeleteProvider();
    mounted.flush();
    useDesktopStore.setState({ cwd: "D:/repo-gamma" });
    mounted.flush();
    await flushMicrotasks();
    mounted.flush();
    const gammaSnapCwd = ctrl.snapshot.cwd;
    deleteDeferred.resolve(makeSnap("stale-delete-beta"));
    await delPromise;
    await flushMicrotasks();
    mounted.flush();
    assert.equal(ctrl.snapshot.cwd, gammaSnapCwd, "旧工作区晚到的 handleDeleteProvider 响应不得覆写新工作区快照");

    // 5) showToast 连续触发必须清理旧 toastTimerRef，且卸载时清理活动定时器
    ctrl.handleAddModel(); // no-op when empty
    // 通过两次 handleSaveProvider 成功触发两次 showToast 验证定时器清理
    const save1 = ctrl.handleSaveProvider();
    mounted.flush();
    upsertDeferred.resolve(makeSnap("gamma-t1"));
    await save1;
    await flushMicrotasks();
    mounted.flush();
    const firstTimerIds = [...timers.keys()];
    assert.equal(firstTimerIds.length, 1);

    const save2 = ctrl.handleSaveProvider();
    mounted.flush();
    upsertDeferred.resolve(makeSnap("gamma-t2"));
    await save2;
    await flushMicrotasks();
    mounted.flush();
    assert.ok(clearedTimers.includes(firstTimerIds[0]), "新 toast 必须清理旧 toastTimerRef");
    const secondTimerIds = [...timers.keys()];
    assert.equal(secondTimerIds.length, 1);

    mounted.unmount();
    assert.ok(clearedTimers.includes(secondTimerIds[0]), "卸载时必须清理挂起的 toastTimerRef");
  } finally {
    globalThis.window = prevWindow;
  }
});

test("P1-4: governance-slice refreshSessionApprovalRules 与 revokeSessionApprovalRule 校验 workspace epoch 与 activeSessionId", async () => {
  const { useDesktopStore, storeEpochs } = await loadBundle();
  const prevWindow = globalThis.window;

  let listDeferred = null;
  let revokeDeferred = null;
  const { win } = makeWindowMock({
    sessionApprovalRulesList: async () => {
      listDeferred = createDeferred();
      return await listDeferred.promise;
    },
    sessionApprovalRulesRevoke: async () => {
      revokeDeferred = createDeferred();
      return await revokeDeferred.promise;
    }
  });
  globalThis.window = win;

  try {
    const ruleA = { id: "r-a", signature: "bash:npm test", tool: "bash", summary: "npm test", createdAt: "2026-12-20T00:00:00Z" };
    const ruleB = { id: "r-b", signature: "bash:git status", tool: "bash", summary: "git status", createdAt: "2026-12-20T00:00:00Z" };

    // 1) refreshSessionApprovalRules 期间切换 activeSessionId -> 晚到旧会话规则必须丢弃
    useDesktopStore.setState({ cwd: "D:/repo-gov", activeSessionId: "sess-a", sessionApprovalRules: [ruleB] });
    const pList = useDesktopStore.getState().refreshSessionApprovalRules("D:/repo-gov", "sess-a");
    useDesktopStore.setState({ activeSessionId: "sess-b", sessionApprovalRules: [ruleB] });
    listDeferred.resolve([ruleA]);
    await pList;
    assert.deepEqual(
      useDesktopStore.getState().sessionApprovalRules,
      [ruleB],
      "切换会话后旧会话的 refreshSessionApprovalRules 响应不得覆写当前会话规则"
    );

    // 2) revokeSessionApprovalRule 期间切换 activeSessionId -> 晚到撤权结果不得覆盖新会话规则
    useDesktopStore.setState({ cwd: "D:/repo-gov", activeSessionId: "sess-a", sessionApprovalRules: [ruleA] });
    const pRevoke = useDesktopStore.getState().revokeSessionApprovalRule({ id: "r-a" });
    useDesktopStore.setState({ activeSessionId: "sess-b", sessionApprovalRules: [ruleB] });
    revokeDeferred.resolve({ ok: true, rules: [] });
    await pRevoke;
    assert.deepEqual(
      useDesktopStore.getState().sessionApprovalRules,
      [ruleB],
      "切换会话后旧会话的 revokeSessionApprovalRule 响应不得清空新会话规则"
    );

    // 3) 即使 cwd 与 activeSessionId 切回原值，storeEpochs.workspace 递增后旧请求仍必须丢弃
    useDesktopStore.setState({ cwd: "D:/repo-gov", activeSessionId: "sess-a", sessionApprovalRules: [ruleB] });
    const pEpoch = useDesktopStore.getState().refreshSessionApprovalRules("D:/repo-gov", "sess-a");
    storeEpochs.workspace += 1;
    listDeferred.resolve([ruleA]);
    await pEpoch;
    assert.deepEqual(
      useDesktopStore.getState().sessionApprovalRules,
      [ruleB],
      "workspace epoch 变更后旧 refreshSessionApprovalRules 响应必须丢弃"
    );
  } finally {
    globalThis.window = prevWindow;
  }
});

test("P1-4 & P1-5: pa-remote-runtime paLoadRemoteModels/paLoadRemoteDiffFile epoch 守卫与三缓存有界 LRU 淘汰（豁免活跃节点/会话）", async () => {
  const {
    useDesktopStore,
    paLoadRemoteModels,
    paLoadRemoteDiff,
    paLoadRemoteDiffFile,
    paLoadRemoteHistory,
    paLoadRemoteFiles,
    makePaThreadKey,
    makePaDiffKey,
    MAX_PA_THREADS_CACHE_ENTRIES,
    MAX_PA_DIFF_CACHE_ENTRIES,
    MAX_PA_FILES_CACHE_ENTRIES
  } = await loadBundle();
  const prevWindow = globalThis.window;

  const modelDeferreds = [];
  const diffFileDeferreds = [];
  const { win } = makeWindowMock({
    paRemoteGetModels: async () => {
      const d = createDeferred();
      modelDeferreds.push(d);
      return await d.promise;
    },
    paRemoteGetDiff: async ({ cwd }) => ({
      ok: true,
      cwd,
      branch: "main",
      files: [{ path: "fresh.ts", status: "M", added: 1, removed: 0 }]
    }),
    paRemoteGetDiffFile: async ({ filePath }) => {
      if (filePath === "race.ts") {
        const d = createDeferred();
        diffFileDeferreds.push(d);
        return await d.promise;
      }
      return { ok: true, patch: `patch:${filePath}`, truncated: false, totalBytes: 12 };
    },
    paRemoteReadHistory: async ({ sessionId, sessionFile }) => ({
      sessionId,
      sessionFile,
      cwd: "/remote/proj",
      messages: [],
      total: 0,
      hasMore: false
    }),
    paRemoteListFiles: async ({ cwd }) => ({
      ok: true,
      root: cwd,
      nodes: [{ name: "index.ts", relPath: "index.ts", kind: "file" }],
      truncated: false
    })
  });
  globalThis.window = win;

  const ctx = {
    set: (partial) => useDesktopStore.setState(partial),
    get: () => useDesktopStore.getState()
  };

  try {
    useDesktopStore.setState({
      paActiveNodeId: "node-1",
      paSelectedProjectByNode: { "node-1": "/proj-active" },
      paActiveSessionByNode: { "node-1": { sessionId: "sess-0", sessionFile: "s0.jsonl", cwd: "/proj-active" } },
      paThreadsByKey: {},
      paDiffByKey: {},
      paFilesByKey: {},
      paModelsByNode: {},
      paSelectedModelByNode: {}
    });

    // 1) paLoadRemoteModels epoch 守卫：后发先至不被旧请求覆写
    const m1 = paLoadRemoteModels(ctx, "node-1", "/proj-old");
    const m2 = paLoadRemoteModels(ctx, "node-1", "/proj-new");
    assert.equal(modelDeferreds.length, 2);
    modelDeferreds[1].resolve({ models: [{ provider: "p-new", id: "m-new", name: "New" }], defaultProvider: "p-new", defaultModel: "m-new" });
    await m2;
    modelDeferreds[0].resolve({ models: [{ provider: "p-old", id: "m-old", name: "Old" }], defaultProvider: "p-old", defaultModel: "m-old" });
    await m1;
    assert.deepEqual(
      useDesktopStore.getState().paModelsByNode["node-1"].models.map((m) => m.id),
      ["m-new"],
      "旧 paLoadRemoteModels 响应不得覆盖更新的模型列表"
    );

    // 2) paLoadRemoteDiffFile epoch 守卫：同文件切 staged 竞态 + 整库 diff 刷新后旧文件 patch 丢弃
    const df1 = paLoadRemoteDiffFile(ctx, "node-1", "/proj-active", "race.ts", false);
    const df2 = paLoadRemoteDiffFile(ctx, "node-1", "/proj-active", "race.ts", true);
    assert.equal(diffFileDeferreds.length, 2);
    diffFileDeferreds[1].resolve({ ok: true, patch: "staged-fresh", truncated: false, totalBytes: 12 });
    await df2;
    diffFileDeferreds[0].resolve({ ok: true, patch: "unstaged-stale", truncated: false, totalBytes: 14 });
    await df1;
    const activeDiffKey = makePaDiffKey("node-1", "/proj-active");
    assert.equal(
      useDesktopStore.getState().paDiffByKey[activeDiffKey].patches["race.ts"].patch,
      "staged-fresh",
      "旧 paLoadRemoteDiffFile 响应不得覆盖新 patch"
    );

    const dfBeforeRefresh = paLoadRemoteDiffFile(ctx, "node-1", "/proj-active", "race.ts", false);
    await paLoadRemoteDiff(ctx, "node-1", "/proj-active");
    diffFileDeferreds[2].resolve({ ok: true, patch: "ghost-pre-refresh", truncated: false, totalBytes: 17 });
    await dfBeforeRefresh;
    assert.equal(
      useDesktopStore.getState().paDiffByKey[activeDiffKey].patches["race.ts"],
      undefined,
      "整库 paLoadRemoteDiff 刷新后旧单文件 patch 必须被丢弃"
    );

    // 3) paThreadsByKey 有界 LRU 淘汰（上限 16），豁免活跃节点活跃会话 node-1:sess-0
    for (let i = 0; i < MAX_PA_THREADS_CACHE_ENTRIES + 6; i += 1) {
      await paLoadRemoteHistory(ctx, "node-1", { sessionId: `sess-${i}`, sessionFile: `s${i}.jsonl` });
    }
    const threadKeys = Object.keys(useDesktopStore.getState().paThreadsByKey);
    assert.ok(threadKeys.length <= MAX_PA_THREADS_CACHE_ENTRIES, `paThreadsByKey 应受限于 ${MAX_PA_THREADS_CACHE_ENTRIES}，实际 ${threadKeys.length}`);
    assert.ok(threadKeys.includes(makePaThreadKey("node-1", "sess-0")), "活跃节点活跃会话必须豁免 LRU 淘汰");
    assert.equal(threadKeys.includes(makePaThreadKey("node-1", "sess-1")), false, "最久未用非活跃会话必须被淘汰");

    // 4) paDiffByKey 有界 LRU 淘汰（上限 8），豁免当前活跃节点工作区
    await paLoadRemoteDiff(ctx, "node-1", "/proj-active");
    for (let i = 0; i < MAX_PA_DIFF_CACHE_ENTRIES + 4; i += 1) {
      await paLoadRemoteDiff(ctx, "node-1", `/proj-diff-${i}`);
    }
    const diffKeys = Object.keys(useDesktopStore.getState().paDiffByKey);
    assert.ok(diffKeys.length <= MAX_PA_DIFF_CACHE_ENTRIES, `paDiffByKey 应受限于 ${MAX_PA_DIFF_CACHE_ENTRIES}，实际 ${diffKeys.length}`);
    assert.ok(diffKeys.includes(activeDiffKey), "活跃节点当前工作区 Diff 必须豁免 LRU 淘汰");
    assert.equal(diffKeys.includes(makePaDiffKey("node-1", "/proj-diff-0")), false);

    // 5) paFilesByKey 有界 LRU 淘汰（上限 8），豁免当前活跃节点工作区
    await paLoadRemoteFiles(ctx, "node-1", "/proj-active");
    for (let i = 0; i < MAX_PA_FILES_CACHE_ENTRIES + 4; i += 1) {
      await paLoadRemoteFiles(ctx, "node-1", `/proj-files-${i}`);
    }
    const fileKeys = Object.keys(useDesktopStore.getState().paFilesByKey);
    assert.ok(fileKeys.length <= MAX_PA_FILES_CACHE_ENTRIES, `paFilesByKey 应受限于 ${MAX_PA_FILES_CACHE_ENTRIES}，实际 ${fileKeys.length}`);
    assert.ok(fileKeys.includes(activeDiffKey), "活跃节点当前工作区 Files 必须豁免 LRU 淘汰");
    assert.equal(fileKeys.includes(makePaDiffKey("node-1", "/proj-files-0")), false);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("P1-5: useTraceDetailLoaders 三 Map 有界 LRU（24/16/24）且 handleRunDeepAiAnalysis 切走切回防并发重入", async () => {
  const {
    useTraceDetailLoaders,
    TRACE_TRANSCRIPT_CACHE_MAX,
    TRACE_PAYLOADS_CACHE_MAX,
    TRACE_ANALYSIS_CACHE_MAX
  } = await loadBundle();
  const { mountHookComponent, flushMicrotasks } = createReactHookHarness();
  const prevWindow = globalThis.window;

  const transcriptCalls = new Map();
  const payloadsCalls = new Map();
  const localAnalyzeCalls = new Map();
  let deepAiCallCount = 0;
  let pendingDeepAiDeferred = null;

  const { win } = makeWindowMock({
    observabilityTraceTranscript: async ({ sessionId }) => {
      transcriptCalls.set(sessionId, (transcriptCalls.get(sessionId) ?? 0) + 1);
      return { found: true, sessionId, messages: [], toolIoByCallId: {} };
    },
    observabilityTracePayloads: async ({ traceId }) => {
      payloadsCalls.set(traceId, (payloadsCalls.get(traceId) ?? 0) + 1);
      return { found: true, traceId, systemPrompts: {}, exchanges: [] };
    },
    observabilityTraceAnalyze: async ({ traceId, deepAi }) => {
      if (deepAi) {
        deepAiCallCount += 1;
        pendingDeepAiDeferred = createDeferred();
        return await pendingDeepAiDeferred.promise;
      }
      localAnalyzeCalls.set(traceId, (localAnalyzeCalls.get(traceId) ?? 0) + 1);
      return { traceId, summary: `local:${traceId}`, findings: [] };
    }
  });
  globalThis.window = win;

  const makeTrace = (idx) => ({
    traceId: `trace-${idx}`,
    runId: `trace-${idx}@1`,
    sessionId: `sess-${idx}`,
    projectCwd: "D:/repo-obs",
    startedAt: `2026-12-20T00:${String(idx).padStart(2, "0")}:00.000Z`,
    endedAt: `2026-12-20T00:${String(idx).padStart(2, "0")}:05.000Z`,
    objective: `obj-${idx}`
  });

  try {
    let loader = null;
    const Harness = (props) => {
      loader = useTraceDetailLoaders(props);
      return null;
    };

    const traceA = makeTrace(0);
    const traceB = makeTrace(1);
    const mounted = mountHookComponent(Harness, {
      cwd: "D:/repo-obs",
      generatedAt: "2026-12-20T01:00:00Z",
      activeTrace: traceA
    });
    await flushMicrotasks();
    mounted.flush();

    // 1) handleRunDeepAiAnalysis 切走切回不可并发重入
    const deepPromise1 = loader.handleRunDeepAiAnalysis();
    mounted.flush();
    assert.equal(deepAiCallCount, 1);
    assert.equal(loader.deepAiLoading, true);

    // 切到 traceB：deepAiLoading 应为 false
    mounted.render({ cwd: "D:/repo-obs", generatedAt: "2026-12-20T01:00:00Z", activeTrace: traceB });
    await flushMicrotasks();
    mounted.flush();
    assert.equal(loader.deepAiLoading, false);

    // 切回 traceA（首次 Deep AI 仍在途）：deepAiLoading 必须恢复 true，且再次点击不发第 2 次 RPC
    mounted.render({ cwd: "D:/repo-obs", generatedAt: "2026-12-20T01:00:00Z", activeTrace: traceA });
    await flushMicrotasks();
    mounted.flush();
    assert.equal(loader.deepAiLoading, true, "切回仍在途 Deep AI 分析的 Trace 时必须维持加载态");
    await loader.handleRunDeepAiAnalysis();
    assert.equal(deepAiCallCount, 1, "inFlightAnalysisKeysRef 必须阻止切走切回后并发重入 Deep AI");

    pendingDeepAiDeferred.resolve({ traceId: "trace-0@1", summary: "deep-ai-done", findings: [] });
    await deepPromise1;
    await flushMicrotasks();
    mounted.flush();
    assert.equal(loader.deepAiLoading, false);
    assert.equal(loader.analysis?.summary, "deep-ai-done");

    // 2) 验证三张缓存 Map 的 LRU 上限（transcript 24 / payloads 16 / analysis 24）
    assert.equal(TRACE_TRANSCRIPT_CACHE_MAX, 24);
    assert.equal(TRACE_PAYLOADS_CACHE_MAX, 16);
    assert.equal(TRACE_ANALYSIS_CACHE_MAX, 24);

    // 连续访问 trace-2 .. trace-29（共 28 条新 trace，使 trace-0 超出 24 上限，trace-10 位于 24 内但超出 16 上限）
    for (let i = 2; i < 30; i += 1) {
      mounted.render({
        cwd: "D:/repo-obs",
        generatedAt: "2026-12-20T01:00:00Z",
        activeTrace: makeTrace(i)
      });
      await flushMicrotasks();
      mounted.flush();
    }

    // 重访最近 MRU trace-28：三项全部命中缓存（调用次数保持 1）
    mounted.render({ cwd: "D:/repo-obs", generatedAt: "2026-12-20T01:00:00Z", activeTrace: makeTrace(28) });
    await flushMicrotasks();
    mounted.flush();
    assert.equal(transcriptCalls.get("sess-28"), 1);
    assert.equal(payloadsCalls.get("trace-28"), 1);
    assert.equal(localAnalyzeCalls.get("trace-28@1"), 1);

    // 重访 trace-10（距 MRU 约 19 步：在 24 以内，但超出 payloads 的 16 上限）：transcript/analysis 命中，payloads 已淘汰重拉
    mounted.render({ cwd: "D:/repo-obs", generatedAt: "2026-12-20T01:00:00Z", activeTrace: makeTrace(10) });
    await flushMicrotasks();
    mounted.flush();
    assert.equal(transcriptCalls.get("sess-10"), 1, "trace-10 应在 transcript 24 项 LRU 内命中缓存");
    assert.equal(localAnalyzeCalls.get("trace-10@1"), 1, "trace-10 应在 analysis 24 项 LRU 内命中缓存");
    assert.equal(payloadsCalls.get("trace-10"), 2, "trace-10 超出 payloads 16 项 LRU 上限，重访必须重新拉取");

    // 重访最老 trace-2（超出 24 项上限）：三项均已被 LRU 淘汰，重访均需重新拉取
    mounted.render({ cwd: "D:/repo-obs", generatedAt: "2026-12-20T01:00:00Z", activeTrace: makeTrace(2) });
    await flushMicrotasks();
    mounted.flush();
    assert.equal(transcriptCalls.get("sess-2"), 2, "trace-2 超出 transcript 24 项 LRU，重访必须重新拉取");
    assert.equal(payloadsCalls.get("trace-2"), 2, "trace-2 超出 payloads 16 项 LRU，重访必须重新拉取");
    assert.equal(localAnalyzeCalls.get("trace-2@1"), 2, "trace-2 超出 analysis 24 项 LRU，重访必须重新拉取");

    mounted.unmount();
  } finally {
    globalThis.window = prevWindow;
  }
});
