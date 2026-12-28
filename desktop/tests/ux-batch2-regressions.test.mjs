import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createStore } from "zustand/vanilla";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-ux-batch2-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  } catch {
    // catch-ok: 测试进程退出清理临时缓存目录
  }
});

let bundlePromise = null;
async function loadBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "ux-batch2-bundle.mjs");
      const res = await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/components/files/files-editor-helpers.ts";',
            'export { attachTerminalPtyBridge, attachTerminalInputAndClipboard } from "./src/renderer/components/terminal/terminal-pty-bridge.ts";',
            'export { createWorkspaceSlice } from "./src/renderer/store/slices/workspace-slice.ts";',
            'export { createLayoutSlice } from "./src/renderer/store/slices/layout-slice.ts";',
            'export { createGovernanceSlice } from "./src/renderer/store/slices/governance-slice.ts";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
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
        alias: getProtocolEsbuildAlias(repoRoot),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "@xterm/xterm",
          "@xterm/addon-search"
        ],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

test("UX-B2-1: Editor draft flush guard blocks cross-workspace contamination & discardGitFile resurrection while preserving normal file switch", async () => {
  const m = await loadBundle();
  assert.equal(
    typeof m.shouldAcceptEditorDraftFlush,
    "function",
    "files-editor-helpers 必须导出 shouldAcceptEditorDraftFlush"
  );

  const origWindow = globalThis.window;
  let resolveDiscardRead;
  globalThis.window = {
    equaxis: {
      fsRead: async ({ relPath }) => {
        if (relPath === "discarded.ts") {
          return await new Promise((resolve) => {
            resolveDiscardRead = resolve;
          });
        }
        return {
          relPath,
          absPath: `D:\\proj\\a\\${relPath}`,
          content: "disk-v1",
          bytes: 7,
          lines: 1,
          truncated: false,
          binary: false
        };
      },
      gitDiscard: async () => ({ ok: true }),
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
      ...m.createLayoutSlice(set, get, api),
      ...m.createWorkspaceSlice(set, get, api),
      settings: { code: { defaultPermissionMode: "default" }, shortcuts: {} },
      refreshModels: async () => {},
      refreshProjects: async () => {},
      refreshScheduled: async () => {},
      refreshGovernance: async () => {},
      setPermissionMode: async () => {}
    }));
    store.setState({ cwd: "D:\\proj\\a", topMode: "code" });

    // 1) 切工作区后，旧工作区编辑器卸载/docKey 切换时的延迟 flush 不得污染新工作区 editorDrafts
    await store.getState().openFileEditor("app.ts");
    await store.getState().switchWorkspace("D:\\proj\\b");
    const allowCrossWorkspace = m.shouldAcceptEditorDraftFlush({
      boundPath: "app.ts",
      boundCwd: "D:\\proj\\a",
      liveState: store.getState()
    });
    assert.equal(allowCrossWorkspace, false, "切工作区后的卸载 flush 必须被拦截");

    // 2) discardGitFile 正在丢弃当前打开文件并清空 previewFile/editorDrafts 时，卸载 flush 绝不可复活脏稿
    await store.getState().switchWorkspace("D:\\proj\\a");
    store.setState({
      activeEditorPath: "discarded.ts",
      previewFile: {
        relPath: "discarded.ts",
        absPath: "D:\\proj\\a\\discarded.ts",
        content: "disk-v1",
        bytes: 7,
        lines: 1,
        truncated: false,
        binary: false
      },
      previewFileLoading: false,
      editorDrafts: { "discarded.ts": "disk-v1" },
      editorDirty: {}
    });
    const discardPromise = store.getState().discardGitFile("discarded.ts");
    // 等待 gitDiscard 完成并同步清空 editorDrafts / previewFile
    await new Promise((r) => setTimeout(r, 10));
    const allowPostDiscard = m.shouldAcceptEditorDraftFlush({
      boundPath: "discarded.ts",
      boundCwd: "D:\\proj\\a",
      liveState: store.getState()
    });
    assert.equal(allowPostDiscard, false, "discardGitFile 后的卸载 flush 不得复活已丢弃草稿");
    resolveDiscardRead({
      relPath: "discarded.ts",
      absPath: "D:\\proj\\a\\discarded.ts",
      content: "fresh-git-content",
      bytes: 17,
      lines: 1,
      truncated: false,
      binary: false
    });
    await discardPromise;
    assert.equal(store.getState().editorDrafts["discarded.ts"], "fresh-git-content");
    assert.equal(Boolean(store.getState().editorDirty["discarded.ts"]), false);

    // 3) 同一工作区内正常切换文件 a.ts -> b.ts 时，卸载 flush 必须放行以保住 180ms 防抖内的输入
    store.setState({
      activeEditorPath: "b.ts",
      previewFileLoading: true,
      previewFile: {
        relPath: "a.ts",
        absPath: "D:\\proj\\a\\a.ts",
        content: "disk-a",
        bytes: 6,
        lines: 1,
        truncated: false,
        binary: false
      },
      editorDrafts: { "a.ts": "disk-a" },
      editorDirty: {}
    });
    const allowNormalSwitch = m.shouldAcceptEditorDraftFlush({
      boundPath: "a.ts",
      boundCwd: "D:\\proj\\a",
      liveState: store.getState()
    });
    assert.equal(allowNormalSwitch, true, "同工作区正常切文件时必须保留防抖草稿 flush");
  } finally {
    globalThis.window = origWindow;
  }

  // 验证 EquaxisCodeEditor 暴露 discardPendingDraft 且支持 syncEpoch 强制重置，Controller 在 Reload 前调用它
  const editorSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "files", "EquaxisCodeEditor.tsx"),
    "utf8"
  );
  assert.match(editorSrc, /discardPendingDraft:\s*\(\)\s*=>\s*void/);
  assert.match(editorSrc, /syncEpoch\?:\s*number/);
  assert.match(editorSrc, /workspaceCwd\?:\s*string/);

  const ctrlSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "files", "useFilesEditorController.ts"),
    "utf8"
  );
  assert.match(ctrlSrc, /cmEditorRef\.current\?\.discardPendingDraft\(\)/);
  assert.match(ctrlSrc, /if \(!mountedRef\.current\) return ok;/);

  const paneSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "FilesEditorPane.tsx"),
    "utf8"
  );
  assert.match(paneSrc, /shouldAcceptEditorDraftFlush/);
});

test("UX-B2-2: TerminalPane PTY bridge surfaceHandlers never crash when xterm renderer is uninitialized (0x0) or disposed", async () => {
  const { attachTerminalPtyBridge, attachTerminalInputAndClipboard } = await loadBundle();

  const origWindow = globalThis.window;
  globalThis.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    equaxis: {}
  };

  try {
    let disposed = false;
    const rendererDeadError = () => {
      throw new TypeError("Cannot read properties of undefined (reading 'dimensions')");
    };
    // 模拟尚未 open 或已销毁的 xterm 实例（无 _renderService，调用 DOM/渲染方法会抛出异常）
    const fakeTerm = {
      cols: 80,
      rows: 24,
      _core: { _renderService: undefined },
      hasSelection: () => false,
      getSelection: () => "",
      clearSelection: () => rendererDeadError(),
      selectAll: () => rendererDeadError(),
      focus: () => rendererDeadError(),
      clear: () => rendererDeadError(),
      write: () => rendererDeadError(),
      writeln: () => rendererDeadError(),
      paste: () => rendererDeadError(),
      attachCustomKeyEventHandler: () => {},
      onSelectionChange: () => ({ dispose: () => {} }),
      onData: () => ({ dispose: () => {} }),
      onResize: () => ({ dispose: () => {} })
    };
    const fakeSearchAddon = {
      findNext: () => rendererDeadError(),
      findPrevious: () => rendererDeadError(),
      clearDecorations: () => rendererDeadError()
    };
    const fakeApi = {
      onPtyData: () => () => {},
      onPtyExit: () => () => {},
      ptyResize: async () => {},
      ptyWrite: async () => {},
      ptySpawn: async () => ({ id: "pty-x", shell: "pwsh" })
    };

    const clipboard = attachTerminalInputAndClipboard({
      term: fakeTerm,
      api: fakeApi,
      platform: "win32",
      isDisposed: () => disposed,
      prefsRef: { current: { cursorStyle: "block", cursorBlink: true, copyOnSelect: false, scrollback: 4000, defaultShell: "" } },
      onCopiedRef: { current: () => {} },
      onOpenSearchRef: { current: () => {} }
    });

    const searchUpdates = [];
    const bridge = attachTerminalPtyBridge({
      tab: { id: "tab-dead-1", title: "Shell 1", cwd: "D:\\proj", ptyId: null, status: "connecting", recentOutput: "", outputCursor: 0, restartEpoch: 0 },
      compact: false,
      term: fakeTerm,
      searchAddon: fakeSearchAddon,
      api: fakeApi,
      el: { clientWidth: 0, clientHeight: 0 },
      ptyIdRef: { current: null },
      brandThemeRef: { current: "obsidian" },
      prefsRef: { current: { cursorStyle: "block", cursorBlink: true, copyOnSelect: false, scrollback: 4000, defaultShell: "" } },
      onSearchResultsChangeRef: { current: (_id, res) => searchUpdates.push(res) },
      clipboard,
      isDisposed: () => disposed,
      safeFit: () => {},
      safeScrollToBottom: () => {},
      setTerminalTabPty: () => true,
      markTerminalTabExited: () => {},
      markTerminalTabFailed: () => {},
      appendTerminalOutput: () => {}
    });

    // 渲染器未就绪时调用所有 surfaceHandlers 绝不可抛未捕获异常
    assert.doesNotThrow(() => bridge.surfaceHandlers.clear());
    assert.doesNotThrow(() => bridge.surfaceHandlers.selectAll());
    assert.doesNotThrow(() => bridge.surfaceHandlers.focus());
    assert.doesNotThrow(() => bridge.surfaceHandlers.findNext("err"));
    assert.doesNotThrow(() => bridge.surfaceHandlers.findPrevious("err"));
    assert.doesNotThrow(() => bridge.surfaceHandlers.clearSearch());

    disposed = true;
    bridge.dispose();
    assert.doesNotThrow(() => bridge.surfaceHandlers.clear());
    assert.doesNotThrow(() => bridge.surfaceHandlers.focus());
    assert.doesNotThrow(() => bridge.surfaceHandlers.findNext("after-dispose"));
    assert.ok(searchUpdates.length >= 1);
  } finally {
    globalThis.window = origWindow;
  }
});

test("UX-B2-3: UI-05 Settings save failures surface errors without false Saved state; Ctrl+F focuses search; IME/Esc/A11y/Split guards enforced", () => {
  const generalSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "preferences", "GeneralTab.tsx"),
    "utf8"
  );
  assert.match(generalSrc, /updateSettings\(\{\s*profile:\s*patch\s*\},\s*\{\s*throwOnError:\s*true\s*\}\)/);
  assert.match(generalSrc, /role="alert"/);
  assert.match(generalSrc, /profileError/);

  const systemSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "system", "SystemTab.tsx"),
    "utf8"
  );
  assert.match(systemSrc, /updateSettings\(\{\s*system:\s*\{\s*proxyMode:\s*mode\s*\}\s*\},\s*\{\s*throwOnError:\s*true\s*\}\)/);
  // proxyError 必须在 custom 条件分支外即可展示，避免 system/direct 切换失败被隐藏
  const proxySectionIdx = systemSrc.indexOf('id="sys-proxy"');
  const proxyErrIdx = systemSrc.indexOf("{proxyError &&", proxySectionIdx);
  const customBranchIdx = systemSrc.indexOf('{proxyModeDraft === "custom" &&', proxySectionIdx);
  assert.ok(proxyErrIdx > proxySectionIdx && proxyErrIdx < customBranchIdx, "proxyError 必须在 custom 区块外渲染以覆盖 system/direct 保存失败");

  const settingsModalSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "SettingsModal.tsx"),
    "utf8"
  );
  assert.match(settingsModalSrc, /searchRef\.current\?\.focus\(\);\s*searchRef\.current\?\.select\(\);/);
  assert.match(settingsModalSrc, /data-testid="settings-add-project-input"[\s\S]*?aria-label=/);
  assert.match(settingsModalSrc, /data-testid="settings-save-error-banner"/);

  const appearanceSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "preferences", "AppearanceTab.tsx"),
    "utf8"
  );
  assert.match(appearanceSrc, /updateSettings\(\{\s*appearance:\s*patch\s*\},\s*\{\s*throwOnError:\s*true\s*\}\)/);
  assert.match(appearanceSrc, /data-testid="appearance-save-error"/);
  assert.match(appearanceSrc, /role="alert"/);

  const shortcutsSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "system", "ShortcutsTab.tsx"),
    "utf8"
  );
  assert.match(shortcutsSrc, /DEFAULT_WORKBENCH_SHORTCUTS[\s\S]{0,100}throwOnError:\s*true/);
  assert.match(shortcutsSrc, /shortcut-clear-[\s\S]{0,450}setRecorderHint\(null\)/);
  assert.match(shortcutsSrc, /shortcut-reset-[\s\S]{0,450}setRecorderHint\(null\)/);
  assert.match(shortcutsSrc, /role="alert"/);

  const modelControlsSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "composer", "ComposerModelControls.tsx"),
    "utf8"
  );
  assert.match(modelControlsSrc, /isImeComposingKeyEvent\(e\)/);
  assert.doesNotMatch(modelControlsSrc, /if \(e\.nativeEvent\.isComposing\) return;/);

  const lightboxSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ImageLightbox.tsx"),
    "utf8"
  );
  assert.match(lightboxSrc, /isImeComposingKeyEvent\(e\)/);

  const extIdeSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ui", "ExternalIdeOpenButton.tsx"),
    "utf8"
  );
  assert.match(extIdeSrc, /useMenuNavigation/);
  assert.match(extIdeSrc, /isImeComposingKeyEvent/);
  assert.match(extIdeSrc, /ArrowDown/);

  const changesSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChangesPane.tsx"),
    "utf8"
  );
  assert.match(changesSrc, /diffDiscard[\s\S]{0,300}focus-visible:opacity-100/);

  const envSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "composer", "ComposerEnvControls.tsx"),
    "utf8"
  );
  assert.match(envSrc, /removeWorktree[\s\S]{0,300}focus-visible:opacity-100/);

  const rowMenusSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "sidebar", "SessionRowMenus.tsx"),
    "utf8"
  );
  assert.match(rowMenusSrc, /useFocusTrap/);

  const chatSplitSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "workspace", "ChatSplitWorkspace.tsx"),
    "utf8"
  );
  assert.match(chatSplitSrc, /clampSplitRatioForSize/);
  assert.match(chatSplitSrc, /computeSplitAriaBounds/);
});
