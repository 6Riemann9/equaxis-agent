import assert from "node:assert/strict";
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
  path.join(cacheBaseDir, `equaxis-focus-trap-test-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试进程退出后最佳努力清理临时 esbuild 编译缓存
  }
});

let bundlePromise = null;

async function loadModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const focusTrapOut = path.join(cacheDir, "useFocusTrap.mjs");
      const uiOut = path.join(cacheDir, "ui-dialogs.mjs");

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

      const [trapRes, uiRes] = await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "useFocusTrap.ts")],
          outfile: focusTrapOut,
          bundle: true,
          platform: "neutral",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          external: ["react", "react/*"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { CommandPalette } from "./src/renderer/components/CommandPalette.tsx";',
              'export { ShortcutCheatsheetModal } from "./src/renderer/components/ShortcutCheatsheetModal.tsx";',
              'export { ProjectCreateModal } from "./src/renderer/components/ProjectCreateModal.tsx";',
              'export { ZenModeConfirmModal } from "./src/renderer/components/ZenModeConfirmModal.tsx";',
              'export { ComposerBox } from "./src/renderer/components/ComposerBox.tsx";',
              'export { WorktreeExitModal } from "./src/renderer/components/WorktreeExitModal.tsx";',
              'export { MiniPaneRail } from "./src/renderer/components/MiniPaneRail.tsx";',
              'export { CodeWorkspace } from "./src/renderer/components/CodeWorkspace.tsx";'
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
          alias: getProtocolEsbuildAlias(repoRoot),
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
        })
      ]);

      assert.equal(trapRes.errors.length, 0);
      assert.equal(uiRes.errors.length, 0);

      const [trapMod, uiMod] = await Promise.all([
        import(pathToFileURL(focusTrapOut).href),
        import(pathToFileURL(uiOut).href)
      ]);
      return { trapMod, uiMod };
    })();
  }
  return await bundlePromise;
}

function makeMockElement(id, opts = {}) {
  let focusedCount = 0;
  const attrs = new Map(Object.entries(opts.attrs ?? {}));
  return {
    id,
    disabled: Boolean(opts.disabled),
    hidden: Boolean(opts.hidden),
    tabIndex: opts.tabIndex ?? 0,
    isConnected: opts.isConnected ?? true,
    get focusedCount() {
      return focusedCount;
    },
    focus() {
      focusedCount += 1;
      if (opts.onFocus) opts.onFocus(this);
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    closest(selector) {
      if (opts.closestMatches?.some((s) => selector.includes(s))) {
        return {};
      }
      return null;
    }
  };
}

test("useFocusTrap 纯辅助函数在无 DOM 环境下安全降级并正确筛选可聚焦元素", async () => {
  const { trapMod } = await loadModules();
  const {
    isElementFocusable,
    getFocusableElements,
    computeNextFocusIndex,
    resolveTabNavigationTarget
  } = trapMod;

  // 非 DOM / 空容器安全降级
  assert.deepEqual(getFocusableElements(null), []);
  assert.deepEqual(getFocusableElements(undefined), []);
  assert.equal(isElementFocusable(null), false);
  assert.equal(computeNextFocusIndex(0, 0, false), -1);
  assert.equal(computeNextFocusIndex(0, 0, true), -1);
  assert.equal(resolveTabNavigationTarget([], null, false), null);

  // 过滤 disabled / hidden / aria-hidden / tabindex=-1 / inert
  const btnOk = makeMockElement("btn-ok");
  const btnDisabled = makeMockElement("btn-disabled", { disabled: true });
  const btnHidden = makeMockElement("btn-hidden", { hidden: true });
  const btnAriaHidden = makeMockElement("btn-aria-hidden", {
    attrs: { "aria-hidden": "true" }
  });
  const divNegTab = makeMockElement("div-neg-tab", {
    tabIndex: -1,
    attrs: { tabindex: "-1" }
  });
  const btnInertAncestor = makeMockElement("btn-inert", {
    closestMatches: ["[inert]"]
  });
  const inputOk = makeMockElement("input-ok");

  const container = {
    querySelectorAll: () => [
      btnOk,
      btnDisabled,
      btnHidden,
      btnAriaHidden,
      divNegTab,
      btnInertAncestor,
      inputOk
    ]
  };
  const focusables = getFocusableElements(container);
  assert.deepEqual(
    focusables.map((el) => el.id),
    ["btn-ok", "input-ok"]
  );
});

test("computeNextFocusIndex 与 handleFocusTrapKeyDown 精确处理 Tab/Shift+Tab 循环、Esc 与 IME 守卫", async () => {
  const { trapMod } = await loadModules();
  const { computeNextFocusIndex, handleFocusTrapKeyDown } = trapMod;

  // 正向 Tab 尾->首循环
  assert.equal(computeNextFocusIndex(3, 0, false), 1);
  assert.equal(computeNextFocusIndex(3, 1, false), 2);
  assert.equal(computeNextFocusIndex(3, 2, false), 0);
  assert.equal(computeNextFocusIndex(3, -1, false), 0);

  // 反向 Shift+Tab 首->尾循环
  assert.equal(computeNextFocusIndex(3, 2, true), 1);
  assert.equal(computeNextFocusIndex(3, 1, true), 0);
  assert.equal(computeNextFocusIndex(3, 0, true), 2);
  assert.equal(computeNextFocusIndex(3, -1, true), 2);

  let currentActive = null;
  const first = makeMockElement("first", { onFocus: (el) => (currentActive = el) });
  const middle = makeMockElement("middle", { onFocus: (el) => (currentActive = el) });
  const last = makeMockElement("last", { onFocus: (el) => (currentActive = el) });
  const container = {
    querySelectorAll: () => [first, middle, last],
    contains: (el) => el === first || el === middle || el === last
  };

  // 从最后一个元素按 Tab -> 回到 first
  currentActive = last;
  let prevented = false;
  let handled = handleFocusTrapKeyDown({
    event: {
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      }
    },
    container,
    activeElement: currentActive
  });
  assert.equal(handled, true);
  assert.equal(prevented, true);
  assert.equal(currentActive, first);

  // 从第一个元素按 Shift+Tab -> 回到 last
  prevented = false;
  handled = handleFocusTrapKeyDown({
    event: {
      key: "Tab",
      shiftKey: true,
      preventDefault: () => {
        prevented = true;
      }
    },
    container,
    activeElement: currentActive
  });
  assert.equal(handled, true);
  assert.equal(prevented, true);
  assert.equal(currentActive, last);

  // IME 组合输入态下的 Esc/Tab 必须忽略
  let escapeCalls = 0;
  const imeSkipped = handleFocusTrapKeyDown({
    event: {
      key: "Escape",
      isComposing: true,
      preventDefault: () => {},
      stopPropagation: () => {}
    },
    container,
    activeElement: first,
    onEscape: () => {
      escapeCalls += 1;
    }
  });
  assert.equal(imeSkipped, false);
  assert.equal(escapeCalls, 0);

  // 非 IME 态按 Esc 触发关闭并阻断冒泡
  let stopped = false;
  prevented = false;
  const escHandled = handleFocusTrapKeyDown({
    event: {
      key: "Escape",
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      }
    },
    container,
    activeElement: first,
    onEscape: () => {
      escapeCalls += 1;
    }
  });
  assert.equal(escHandled, true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(escapeCalls, 1);

  // containFocusOutside: false 时容器外焦点不拦截 Tab / Esc
  const outsideHandled = handleFocusTrapKeyDown({
    event: { key: "Escape", preventDefault: () => {}, stopPropagation: () => {} },
    container,
    activeElement: makeMockElement("outside"),
    containFocusOutside: false,
    onEscape: () => {
      escapeCalls += 1;
    }
  });
  assert.equal(outsideHandled, false);
  assert.equal(escapeCalls, 1);
});

test("已接入 useFocusTrap 的弹窗组件在 SSR 渲染无报错且具备 role=dialog 与 aria-modal=true", async () => {
  const { uiMod } = await loadModules();
  const {
    useDesktopStore,
    CommandPalette,
    ShortcutCheatsheetModal,
    ProjectCreateModal,
    WorktreeExitModal,
    MiniPaneRail,
    CodeWorkspace
  } = uiMod;

  useDesktopStore.setState({
    locale: "zh",
    commandPaletteOpen: true,
    shortcutCheatsheetOpen: true
  });

  const paletteHtml = renderToStaticMarkup(React.createElement(CommandPalette));
  assert.match(paletteHtml, /role="dialog"/);
  assert.match(paletteHtml, /aria-modal="true"/);
  assert.match(paletteHtml, /data-testid="command-palette-modal"/);

  const cheatsheetHtml = renderToStaticMarkup(React.createElement(ShortcutCheatsheetModal));
  assert.match(cheatsheetHtml, /role="dialog"/);
  assert.match(cheatsheetHtml, /aria-modal="true"/);
  assert.match(cheatsheetHtml, /data-testid="shortcut-cheatsheet-modal"/);

  // Portal 与工作区组件在 SSR 环境下不抛异常
  const projHtml = renderToStaticMarkup(
    React.createElement(ProjectCreateModal, { open: true, onClose: () => {} })
  );
  assert.equal(projHtml, "");

  const wtHtml = renderToStaticMarkup(
    React.createElement(WorktreeExitModal, {
      open: true,
      action: "archive",
      session: null,
      worktree: null,
      onClose: () => {}
    })
  );
  assert.equal(wtHtml, "");

  useDesktopStore.setState({ minimizedPanes: ["files"], openPanes: ["chat"] });
  const railHtml = renderToStaticMarkup(React.createElement(MiniPaneRail));
  assert.match(railHtml, /data-testid="mini-pane-rail"/);

  const workspaceHtml = renderToStaticMarkup(React.createElement(CodeWorkspace));
  assert.ok(workspaceHtml.length > 0);

  // 源码层确认 8 个目标组件均已接线 useFocusTrap 且包含 dialog 语义
  for (const rel of [
    "src/renderer/components/ProjectCreateModal.tsx",
    "src/renderer/components/ShortcutCheatsheetModal.tsx",
    "src/renderer/components/WorktreeExitModal.tsx",
    "src/renderer/components/CommandPalette.tsx",
    "src/renderer/components/MiniPaneRail.tsx",
    "src/renderer/components/CodeWorkspace.tsx",
    "src/renderer/components/WorkspaceTrustModal.tsx",
    "src/renderer/components/changes/CheckpointRestoreDialog.tsx"
  ]) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.ok(src.includes("useFocusTrap"), `${rel} must integrate useFocusTrap`);
    assert.ok(src.includes('role="dialog"'), `${rel} must declare role="dialog"`);
    assert.ok(src.includes('aria-modal="true"'), `${rel} must declare aria-modal="true"`);
  }
  const checkpointSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/changes/CheckpointRestoreDialog.tsx"),
    "utf8"
  );
  assert.ok(checkpointSrc.includes("createPortal("), "CheckpointRestoreDialog must portal to document.body");

  const { ZenModeConfirmModal } = uiMod;
  const zenModalHtml = renderToStaticMarkup(
    React.createElement(ZenModeConfirmModal, {
      open: true,
      locale: "zh",
      onConfirm: () => {},
      onCancel: () => {}
    })
  );
  assert.match(zenModalHtml, /data-testid="zen-mode-confirm-modal"/);
  assert.match(zenModalHtml, /role="dialog"/);
  assert.match(zenModalHtml, /aria-modal="true"/);
  assert.match(zenModalHtml, /data-testid="zen-mode-confirm-accept"/);
  assert.match(zenModalHtml, /无视所有风险/);

  const zenModalSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ZenModeConfirmModal.tsx"),
    "utf8"
  );
  assert.ok(zenModalSrc.includes("useFocusTrap"));
  assert.ok(zenModalSrc.includes("createPortal("));
});

test("Zen keeps the permission switch and ordinary alerts without a second row below the composer", async () => {
  const { uiMod: { ComposerBox, useDesktopStore } } = await loadModules();
  const previous = useDesktopStore.getState();
  try {
    useDesktopStore.setState({ locale: "zh", permissionMode: "zen", permissionNotice: "测试权限提示" });
    for (const mode of ["code", "chat"]) {
      const html = renderToStaticMarkup(React.createElement(ComposerBox, { mode }));
      assert.match(html, /data-testid="composer-perm-btn"[^>]*>[\s\S]*?Zen 模式/);
      assert.match(html, /role="alert"[^>]*>[\s\S]*?测试权限提示/);
      assert.doesNotMatch(html, /composer-zen-banner|composer-zen-exit-btn|ZEN 全权限|退出 Zen/);
    }
  } finally {
    useDesktopStore.setState(previous, true);
  }
});
