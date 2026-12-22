import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore } from "zustand/vanilla";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-workbench-term-editor-${process.pid}-`)
);
const outfile = path.join(cacheDir, "bundle.mjs");

let compiledPromise = null;
async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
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

      const result = await build({
        stdin: {
          contents: [
            'export { createLayoutSlice } from "./src/renderer/store/slices/layout-slice.ts";',
            'export { createWorkspaceSlice } from "./src/renderer/store/slices/workspace-slice.ts";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { FilesEditorPane } from "./src/renderer/components/FilesEditorPane.tsx";',
            'export { MiniPaneRail } from "./src/renderer/components/MiniPaneRail.tsx";',
            'export { NetworkProfileBadgeView } from "./src/renderer/components/NetworkProfileBadge.tsx";',
            'export { PaneErrorBoundary } from "./src/renderer/components/ui/PaneErrorBoundary.tsx";'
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
          "shiki"
        ],
        logLevel: "silent"
      });
      assert.equal(result.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 忽略临时清理错误
  }
});

test("Terminal: restartTerminalTab 递增 restartEpoch、runCommandInTerminal 冷启动单开且同步清理 minimizedPanes", async () => {
  const { createLayoutSlice, createWorkspaceSlice } = await loadModules();
  const origWindow = globalThis.window;
  const killed = [];
  globalThis.window = {
    equaxis: {
      ptyKill: async ({ id }) => {
        killed.push(id);
      },
      gitStatus: async () => null,
      gitDiff: async () => null,
      gitWorktrees: async () => []
    }
  };

  try {
    const store = createStore((set, get, api) => ({
      ...createLayoutSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),
      settings: { code: { defaultPermissionMode: "default" }, shortcuts: {} }
    }));

    store.setState({ cwd: "D:\\proj\\app" });

    // 1. 冷启动调用 runCommandInTerminal 只开 1 个标签，绝不双开 Shell 1 + Shell 2
    store.getState().runCommandInTerminal("npm test");
    assert.equal(store.getState().terminalTabs.length, 1);
    assert.equal(store.getState().terminalTabs[0].title, "Shell 1");
    assert.equal(store.getState().terminalTabs[0].restartEpoch, 0);
    assert.equal(store.getState().pendingTerminalCommand, "npm test");

    // 2. 绑定 PTY 后退出并重启，restartEpoch 递增、ptyKill 被调用且状态复位为 connecting
    const tabId = store.getState().terminalTabs[0].id;
    assert.equal(store.getState().setTerminalTabPty(tabId, "pty-1", "pwsh", 0), true);
    store.getState().markTerminalTabExited("pty-1", 0);
    assert.equal(store.getState().terminalTabs[0].status, "exited");

    await store.getState().restartTerminalTab(tabId);
    assert.deepEqual(killed, ["pty-1"]);
    assert.equal(store.getState().terminalTabs[0].status, "connecting");
    assert.equal(store.getState().terminalTabs[0].ptyId, null);
    assert.equal(store.getState().terminalTabs[0].restartEpoch, 1);

    // 2b. 旧 restartEpoch 的迟到 spawn 必须被拒绝并立即回收，避免绑定过期 PTY
    assert.equal(store.getState().setTerminalTabPty(tabId, "pty-stale", "pwsh", 0), false);
    assert.deepEqual(killed, ["pty-1", "pty-stale"]);
    assert.equal(store.getState().terminalTabs[0].ptyId, null);

    // 2c. spawn 失败后必须退出 connecting 闪烁态进入 exited，以便展示重启按钮
    store.getState().markTerminalTabFailed(tabId);
    assert.equal(store.getState().terminalTabs[0].status, "exited");
    assert.equal(store.getState().terminalTabs[0].exitCode, null);

    // 3. 最小化后新建/关闭最后一个 tab 必须同步清理 minimizedPanes
    store.getState().minimizePane("terminal");
    assert.ok(store.getState().minimizedPanes.includes("terminal"));
    store.getState().addTerminalTab();
    assert.equal(store.getState().minimizedPanes.includes("terminal"), false);
    for (const tab of [...store.getState().terminalTabs]) {
      await store.getState().closeTerminalTab(tab.id);
    }
    assert.equal(store.getState().terminalTabs.length, 0);
    assert.equal(store.getState().minimizedPanes.includes("terminal"), false);
  } finally {
    globalThis.window = origWindow;
  }
});

test("FilesEditor & Workspace: 并发打开防串文、失败置只读错态、保存期间保护新输入、Discard 同步与切项目保留脏草稿", async () => {
  const { createLayoutSlice, createWorkspaceSlice } = await loadModules();
  const origWindow = globalThis.window;

  let resolveSlowA;
  let resolveWrite;
  let diskContent = "original A";
  globalThis.window = {
    equaxis: {
      fsRead: async ({ relPath }) => {
        if (relPath === "slow-a.ts") {
          return await new Promise((resolve) => {
            resolveSlowA = resolve;
          });
        }
        if (relPath === "missing.ts") {
          throw new Error("ENOENT: missing.ts");
        }
        return {
          relPath,
          absPath: `D:\\proj\\a\\${relPath}`,
          content: diskContent,
          size: diskContent.length,
          truncated: false,
          binary: false
        };
      },
      fsWrite: async ({ content }) => {
        await new Promise((resolve) => {
          resolveWrite = resolve;
        });
        diskContent = content;
        return { ok: true };
      },
      gitDiscard: async () => {
        diskContent = "restored from git";
        return { ok: true };
      },
      gitStatus: async () => null,
      gitDiff: async () => null,
      gitWorktrees: async () => [],
      fsTree: async () => [],
      sessionsList: async () => [],
      commandsList: async () => [],
      previewState: async () => null,
      projectConfigGet: async () => null,
      modelsList: async () => [],
      projectsList: async () => [],
      tasksList: async () => []
    }
  };

  try {
    const store = createStore((set, get, api) => ({
      ...createLayoutSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),
      settings: { code: { defaultPermissionMode: "default" }, shortcuts: {} },
      refreshModels: async () => {},
      refreshProjects: async () => {},
      refreshScheduled: async () => {},
      refreshGovernance: async () => {},
      setPermissionMode: async () => {}
    }));
    store.setState({ cwd: "D:\\proj\\a", topMode: "code" });

    // 1. 并发 openFileEditor：先点 slow-a.ts 后点 fast-b.ts，慢 A 返回不得反向覆盖 B
    const pSlow = store.getState().openFileEditor("slow-a.ts");
    const pFast = store.getState().openFileEditor("fast-b.ts");
    await pFast;
    assert.equal(store.getState().activeEditorPath, "fast-b.ts");
    resolveSlowA({
      relPath: "slow-a.ts",
      absPath: "D:\\proj\\a\\slow-a.ts",
      content: "stale A",
      size: 7,
      truncated: false,
      binary: false
    });
    await pSlow;
    assert.equal(store.getState().activeEditorPath, "fast-b.ts");
    assert.equal(store.getState().previewFile?.relPath, "fast-b.ts");

    // 2. 读取失败时记录 editorLoadError 并置 previewFile 为 null，避免渲染空可编辑文件
    await store.getState().openFileEditor("missing.ts");
    assert.equal(store.getState().previewFile, null);
    assert.match(store.getState().editorLoadError ?? "", /ENOENT/);

    // 3. 保存期间若用户继续键入新内容，落盘返回时必须保留 editorDirty: true
    await store.getState().openFileEditor("readme.md");
    store.getState().setEditorDraft("readme.md", "v1");
    const savePromise = store.getState().saveFileEditor("readme.md");
    store.getState().setEditorDraft("readme.md", "v1 + typing during write");
    resolveWrite();
    const ok = await savePromise;
    assert.equal(ok, true);
    assert.equal(store.getState().editorDirty["readme.md"], true);
    assert.equal(store.getState().editorDrafts["readme.md"], "v1 + typing during write");

    // 4. discardGitFile 同步清理脏标记并刷新 previewFile 为磁盘最新内容
    await store.getState().discardGitFile("readme.md");
    assert.equal(Boolean(store.getState().editorDirty["readme.md"]), false);
    assert.equal(store.getState().previewFile?.content, "restored from git");

    // 5. 存在未保存修改时切换项目再切回，脏草稿必须完整恢复
    store.getState().setEditorDraft("readme.md", "unsaved local work");
    await store.getState().switchWorkspace("D:\\proj\\b");
    assert.equal(store.getState().editorDrafts["readme.md"], undefined);
    await store.getState().switchWorkspace("D:\\proj\\a");
    assert.equal(store.getState().editorDrafts["readme.md"], "unsaved local work");
    assert.equal(store.getState().editorDirty["readme.md"], true);
  } finally {
    globalThis.window = origWindow;
  }
});

test("FilesEditorPane 在读取失败时不渲染空白 textarea，且 TerminalPane 源码接入 restartEpoch", async () => {
  const { useDesktopStore, FilesEditorPane } = await loadModules();
  useDesktopStore.setState({
    locale: "zh",
    activeEditorPath: "broken.ts",
    previewFile: null,
    previewFileLoading: false,
    editorLoadError: "EACCES: permission denied",
    editorDrafts: {},
    editorDirty: {}
  });
  const html = renderToStaticMarkup(React.createElement(FilesEditorPane));
  assert.match(html, /读取文件失败/);
  assert.match(html, /EACCES: permission denied/);
  assert.equal(html.includes("<textarea"), false, "读取失败时绝不可渲染可写空白 textarea");

  const termSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "TerminalPane.tsx"),
    "utf8"
  );
  assert.match(termSrc, /tab\.restartEpoch \?\? 0/);
});

test("FilesEditor 乐观锁冲突标记、跨项目保留基线哈希、强制覆盖与 discardDirty 重载", async () => {
  const { createLayoutSlice, createWorkspaceSlice, useDesktopStore, FilesEditorPane } = await loadModules();
  const origWindow = globalThis.window;
  let diskContent = "init";
  let diskHash = "a".repeat(64);
  const writeCalls = [];
  globalThis.window = {
    equaxis: {
      fsRead: async ({ relPath }) => ({
        relPath,
        absPath: `D:\\proj\\cas\\${relPath}`,
        content: diskContent,
        contentHash: diskHash,
        bytes: diskContent.length,
        lines: 1,
        truncated: false,
        binary: false
      }),
      fsWrite: async (params) => {
        writeCalls.push(params);
        if (params.expectedHash && params.expectedHash !== diskHash) {
          throw new Error(`FS_CONFLICT: File '${params.relPath}' was modified on disk`);
        }
        diskContent = params.content;
        diskHash = params.content === "mine" ? "c".repeat(64) : "d".repeat(64);
        return { ok: true, relPath: params.relPath, bytes: params.content.length, contentHash: diskHash };
      },
      gitStatus: async () => null,
      gitDiff: async () => null,
      gitWorktrees: async () => [],
      fsTree: async () => [],
      sessionsList: async () => [],
      commandsList: async () => [],
      previewState: async () => null,
      projectConfigGet: async () => null,
      modelsList: async () => [],
      projectsList: async () => [],
      tasksList: async () => []
    }
  };
  try {
    const store = createStore((set, get, api) => ({
      ...createLayoutSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),
      settings: { code: { defaultPermissionMode: "default" }, shortcuts: {} },
      refreshModels: async () => {},
      refreshProjects: async () => {},
      refreshScheduled: async () => {},
      refreshGovernance: async () => {},
      setPermissionMode: async () => {}
    }));
    store.setState({ cwd: "D:\\proj\\cas", topMode: "code" });

    await store.getState().openFileEditor("app.ts");
    assert.equal(store.getState().editorBaseHashes["app.ts"], "a".repeat(64));
    store.getState().setEditorDraft("app.ts", "mine");

    // 切走再切回，基线哈希必须随脏草稿保留，避免切回后丢失冲突保护
    await store.getState().switchWorkspace("D:\\proj\\other");
    await store.getState().switchWorkspace("D:\\proj\\cas");
    assert.equal(store.getState().editorBaseHashes["app.ts"], "a".repeat(64));

    // 模拟外部 Agent 修改磁盘
    diskContent = "agent-edit";
    diskHash = "b".repeat(64);
    const saved = await store.getState().saveFileEditor("app.ts");
    assert.equal(saved, false);
    assert.equal(store.getState().editorConflicts["app.ts"], true);
    assert.equal(store.getState().editorDirty["app.ts"], true);
    assert.equal(diskContent, "agent-edit");

    // 冲突横幅在 FilesEditorPane SSR 中正确渲染
    useDesktopStore.setState({
      locale: "zh",
      activeEditorPath: "app.ts",
      previewFile: { relPath: "app.ts", content: "init", bytes: 4, lines: 1, truncated: false, binary: false },
      previewFileLoading: false,
      editorLoadError: null,
      editorDrafts: { "app.ts": "mine" },
      editorDirty: { "app.ts": true },
      editorConflicts: { "app.ts": true }
    });
    const conflictHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.ok(conflictHtml.includes('data-testid="files-save-conflict-banner"'));
    assert.ok(conflictHtml.includes('data-testid="files-conflict-reload-btn"'));
    assert.ok(conflictHtml.includes('data-testid="files-conflict-overwrite-btn"'));

    // 强制覆盖保存会省略 expectedHash、清除冲突并更新基线哈希
    const forced = await store.getState().saveFileEditor("app.ts", { force: true });
    assert.equal(forced, true);
    assert.equal(writeCalls[writeCalls.length - 1].expectedHash, undefined);
    assert.equal(store.getState().editorConflicts["app.ts"], undefined);
    assert.equal(store.getState().editorBaseHashes["app.ts"], "c".repeat(64));
    assert.equal(diskContent, "mine");

    // 再次脏编辑后通过 discardDirty 重载，放弃本地草稿并同步新基线
    store.getState().setEditorDraft("app.ts", "discard-me");
    diskContent = "fresh-disk";
    diskHash = "e".repeat(64);
    await store.getState().openFileEditor("app.ts", { discardDirty: true });
    assert.equal(store.getState().editorDrafts["app.ts"], "fresh-disk");
    assert.equal(store.getState().editorDirty["app.ts"], false);
    assert.equal(store.getState().editorBaseHashes["app.ts"], "e".repeat(64));
  } finally {
    globalThis.window = origWindow;
  }
});

test("PR-5 主题对比度与 TopNavBar PR 竞态保护验证", async () => {
  const { NetworkProfileBadgeView, PaneErrorBoundary } = await loadModules();

  const lowBadgeHtml = renderToStaticMarkup(
    React.createElement(NetworkProfileBadgeView, { profile: "low-bandwidth", locale: "zh" })
  );
  assert.match(lowBadgeHtml, /var\(--status-warn\)/);
  assert.doesNotMatch(lowBadgeHtml, /amber-500/);

  const boundary = new PaneErrorBoundary({ paneId: "files", paneTitle: "Files", locale: "zh", children: null });
  boundary.state = { hasError: true, errorMessage: "render oops", copied: false, retryNonce: 0 };
  const errHtml = renderToStaticMarkup(boundary.render());
  assert.match(errHtml, /var\(--status-danger\)/);
  assert.doesNotMatch(errHtml, /--accent-danger/);

  const topNavSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "TopNavBar.tsx"), "utf8");
  assert.match(topNavSrc, /prEpochRef\.current !== epoch \|\| useDesktopStore\.getState\(\)\.cwd !== targetCwd/);
  assert.match(topNavSrc, /data-testid="pr-lifecycle-panel"[\s\S]*?max-h-\[calc\(100vh-80px\)\][\s\S]*?overflow-y-auto/);
});

test("Bug 3: runCommandInTerminal 遇到 exited 标签页时切换 ready 标签或重启当前标签；PTY bridge 按 epoch 加锁；surfaceSync 校验渲染器存活", async () => {
  const { createLayoutSlice, createWorkspaceSlice } = await loadModules();
  const origWindow = globalThis.window;
  const written = [];
  const killed = [];
  globalThis.window = {
    equaxis: {
      ptyWrite: async (p) => { written.push(p); },
      ptyKill: async (p) => { killed.push(p); }
    }
  };
  try {
    const store = createStore((set, get, api) => ({
      ...createLayoutSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),
      settings: { code: { defaultPermissionMode: "default" }, shortcuts: {} }
    }));

    // 1) activeTab 为 exited，存在另一 ready 标签 -> 切到 ready 标签并立即 ptyWrite
    store.setState({
      cwd: "/repo",
      terminalTabs: [
        { id: "t-exit", title: "sh1", cwd: "/repo", ptyId: "pty-old", status: "exited", exitCode: 1, recentOutput: "", restartEpoch: 0 },
        { id: "t-ready", title: "sh2", cwd: "/repo", ptyId: "pty-live", status: "ready", exitCode: null, recentOutput: "", restartEpoch: 0 }
      ],
      activeTerminalTabId: "t-exit",
      pendingTerminalCommand: null
    });
    store.getState().runCommandInTerminal("echo hi");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.getState().activeTerminalTabId, "t-ready");
    assert.equal(store.getState().pendingTerminalCommand, null);
    assert.equal(written.length, 1);
    assert.equal(written[0].id, "pty-live");

    // 2) 所有标签均为 exited -> 保留 pendingTerminalCommand 并重启 activeTab
    store.setState({
      terminalTabs: [
        { id: "t-exit", title: "sh1", cwd: "/repo", ptyId: "pty-old", status: "exited", exitCode: 0, recentOutput: "", restartEpoch: 2 }
      ],
      activeTerminalTabId: "t-exit",
      pendingTerminalCommand: null
    });
    store.getState().runCommandInTerminal("npm test");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getState().pendingTerminalCommand, "npm test");
    assert.deepEqual(killed, [{ id: "pty-old" }]);
    const restarted = store.getState().terminalTabs.find((t) => t.id === "t-exit");
    assert.equal(restarted?.status, "connecting");
    assert.equal(restarted?.ptyId, null);
    assert.equal(restarted?.restartEpoch, 3);
  } finally {
    globalThis.window = origWindow;
  }

  const bridgeSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "terminal", "terminal-pty-bridge.ts"),
    "utf8"
  );
  assert.match(bridgeSrc, /const spawnKey = `\$\{tab\.id\}:\$\{spawnEpoch\}`;/);
  assert.match(bridgeSrc, /\.finally\(\(\) => \{\s*pendingPtySpawns\.delete\(spawnKey\);\s*\}\)/);

  const syncSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "terminal", "useTerminalSurfaceSync.ts"),
    "utf8"
  );
  assert.match(syncSrc, /isXtermRendererAlive/);
  assert.match(syncSrc, /canTouchXtermRenderer\(term, disposedRef\.current\)/);
});
