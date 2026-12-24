import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-progressive-ux-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时构建缓存目录清理失败不影响测试退出码
  }
});

let bundlePromise = null;

/** 编译真实组件、纯函数、双语字典与实时 Zustand Store 供无浏览器 SSR 行为测试使用 */
async function loadProgressiveUxBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "progressive-ux-bundle.mjs");
      const zustandLiveStatePlugin = {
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

      const result = await esbuild({
        stdin: {
          contents: [
            'export { resolveWorkspaceUiProfile } from "./src/renderer/lib/workspace-profile.ts";',
            'export { PRIMARY_PERMISSION_MODE_IDS, ADVANCED_PERMISSION_MODE_IDS, CYCLE_PERMISSION_MODE_IDS } from "./src/renderer/lib/permission-defaults.ts";',
            'export { WorkspaceHeaderBar } from "./src/renderer/components/workspace/WorkspaceHeaderBar.tsx";',
            'export { ComposerPermissionMenu, ComposerPermissionButton } from "./src/renderer/components/composer/ComposerPermissionMenu.tsx";',
            'export { createTranslator } from "./src/renderer/lib/i18n.ts";',
            'export { zhChat } from "./src/renderer/lib/locales/zh/chat.ts";',
            'export { enChat } from "./src/renderer/lib/locales/en/chat.ts";',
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
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandLiveStatePlugin],
        logLevel: "silent"
      });

      assert.equal(result.errors.length, 0, "progressive-ux bundle 编译应零错误");
      assert.equal(result.warnings.length, 0, "progressive-ux bundle 编译应零告警");
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

function makeGitStatus(isRepo, branch = "") {
  return {
    isRepo,
    branch,
    ahead: 0,
    behind: 0,
    added: isRepo ? 12 : 0,
    removed: isRepo ? 4 : 0,
    dirty: isRepo,
    files: [],
    elapsedMs: 3
  };
}

function makeHeaderProps(t, overrides = {}) {
  return {
    sessionTitle: "整理季度研发总结",
    projectName: "notes-folder",
    branchName: "feat/progressive-ux",
    splitSessionId: null,
    splitTitle: "",
    securityApprovalsCount: 0,
    cwd: "D:\\work\\notes-folder",
    locale: t.locale,
    openPanes: ["chat"],
    minimizedPanes: [],
    hasSecondaryOpen: false,
    isMultiPane: false,
    hasDiffChanges: true,
    addedCount: 12,
    removedCount: 4,
    previewRunning: true,
    swarmWorkingCount: 0,
    swarmTotalCount: 0,
    t,
    swarmToggleSlot: null,
    onCloseSplit: () => {},
    onFocusOrOpenChatPane: () => {},
    onTogglePane: () => {},
    onResetPaneLayout: () => {},
    ...overrides
  };
}

function extractOptionIds(htmlSegment) {
  return [...htmlSegment.matchAll(/data-testid="composer-perm-option-([^"]+)"/g)].map((m) => m[1]);
}

function sliceBetweenTestIds(html, startTestId, endTestId) {
  const startIdx = html.indexOf(`data-testid="${startTestId}"`);
  assert.ok(startIdx >= 0, `渲染结果应包含 data-testid="${startTestId}"`);
  if (!endTestId) return html.slice(startIdx);
  const endIdx = html.indexOf(`data-testid="${endTestId}"`, startIdx);
  assert.ok(endIdx > startIdx, `渲染结果应在 ${startTestId} 之后包含 ${endTestId}`);
  return html.slice(startIdx, endIdx);
}

test("resolveWorkspaceUiProfile 全分支覆盖且 preferredInspectorLabelKey 在中英词库均可解析", async () => {
  const { resolveWorkspaceUiProfile, createTranslator } = await loadProgressiveUxBundle();
  const tZh = createTranslator("zh");
  const tEn = createTranslator("en");

  const cases = [
    {
      input: { isGitRepo: true, topMode: "code" },
      expected: {
        kind: "code_repo",
        showGitBranchControls: true,
        showDiffShortcut: true,
        preferredInspectorLabelKey: "workspace.profile.inspectorContext"
      }
    },
    {
      input: { isGitRepo: false, topMode: "code" },
      expected: {
        kind: "general_folder",
        showGitBranchControls: false,
        showDiffShortcut: false,
        preferredInspectorLabelKey: "workspace.profile.inspectorArtifacts"
      }
    },
    {
      input: { isGitRepo: false, topMode: "chat" },
      expected: {
        kind: "general_folder",
        showGitBranchControls: false,
        showDiffShortcut: false,
        preferredInspectorLabelKey: "workspace.profile.inspectorArtifacts"
      }
    },
    {
      input: { isGitRepo: true, topMode: "chat" },
      expected: {
        kind: "code_repo",
        showGitBranchControls: false,
        showDiffShortcut: false,
        preferredInspectorLabelKey: "workspace.profile.inspectorArtifacts"
      }
    },
    {
      input: { isGitRepo: null, topMode: "code" },
      expected: {
        kind: "code_repo",
        showGitBranchControls: true,
        showDiffShortcut: true,
        preferredInspectorLabelKey: "workspace.profile.inspectorContext"
      }
    },
    {
      input: { isGitRepo: undefined, topMode: "code" },
      expected: {
        kind: "code_repo",
        showGitBranchControls: true,
        showDiffShortcut: true,
        preferredInspectorLabelKey: "workspace.profile.inspectorContext"
      }
    },
    {
      input: { isGitRepo: null, topMode: "chat" },
      expected: {
        kind: "general_folder",
        showGitBranchControls: false,
        showDiffShortcut: false,
        preferredInspectorLabelKey: "workspace.profile.inspectorArtifacts"
      }
    },
    {
      input: undefined,
      expected: {
        kind: "code_repo",
        showGitBranchControls: true,
        showDiffShortcut: true,
        preferredInspectorLabelKey: "workspace.profile.inspectorContext"
      }
    }
  ];

  for (const { input, expected } of cases) {
    const actual = resolveWorkspaceUiProfile(input);
    assert.deepEqual(actual, expected, `输入 ${JSON.stringify(input)} 解析结果不符合预期`);
    assert.notEqual(tZh(actual.preferredInspectorLabelKey), actual.preferredInspectorLabelKey);
    assert.notEqual(tEn(actual.preferredInspectorLabelKey), actual.preferredInspectorLabelKey);
  }
});

test("WorkspaceHeaderBar SSR：Git 仓库 vs 非 Git 通用目录行为差异（含 Store 实时订阅与双语验证）", async (t) => {
  const { WorkspaceHeaderBar, createTranslator, useDesktopStore } = await loadProgressiveUxBundle();
  const prevState = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(prevState, true));

  // 1) Git 仓库（通过 Store 注入，还原 CodeWorkspace 不透传 gitStatus prop 的真实调用路径）
  useDesktopStore.setState({
    locale: "zh",
    topMode: "code",
    gitStatus: makeGitStatus(true, "feat/progressive-ux")
  });
  const tZh = createTranslator("zh");
  const repoHtmlZh = renderToStaticMarkup(
    React.createElement(
      WorkspaceHeaderBar,
      makeHeaderProps(tZh, {
        projectName: "equaxis-agent",
        securityApprovalsCount: 2
      })
    )
  );
  assert.ok(repoHtmlZh.includes('data-workspace-profile="code_repo"'));
  assert.ok(repoHtmlZh.includes('data-testid="workspace-git-branch-control"'));
  assert.ok(repoHtmlZh.includes("feat/progressive-ux"));
  assert.ok(repoHtmlZh.includes('data-testid="workspace-diff-shortcut-btn"'));
  assert.ok(repoHtmlZh.includes("+12"));
  assert.ok(repoHtmlZh.includes("-4"));
  assert.equal(repoHtmlZh.includes('data-testid="workspace-general-folder-badge"'), false);
  assert.equal(repoHtmlZh.includes('data-testid="workspace-general-folder-actions"'), false);
  assert.ok(repoHtmlZh.includes('data-testid="workspace-pending-approvals-badge"'));
  assert.ok(repoHtmlZh.includes('data-testid="workspace-panes-menu-btn"'));

  // 2) 非 Git 通用目录（即使遗留传入 branchName 与 diff 计数，也必须彻底隐藏 Git 噪音）
  useDesktopStore.setState({
    locale: "zh",
    topMode: "code",
    gitStatus: makeGitStatus(false, "")
  });
  const folderHtmlZh = renderToStaticMarkup(
    React.createElement(
      WorkspaceHeaderBar,
      makeHeaderProps(tZh, {
        branchName: "stale-legacy-branch",
        hasDiffChanges: true,
        addedCount: 99,
        removedCount: 17,
        securityApprovalsCount: 1
      })
    )
  );
  assert.ok(folderHtmlZh.includes('data-workspace-profile="general_folder"'));
  assert.ok(folderHtmlZh.includes('data-testid="workspace-general-folder-badge"'));
  assert.ok(folderHtmlZh.includes("通用目录"));
  assert.equal(folderHtmlZh.includes('data-testid="workspace-git-branch-control"'), false);
  assert.equal(folderHtmlZh.includes("stale-legacy-branch"), false, "非 Git 目录下不得泄露遗留分支名");
  assert.equal(folderHtmlZh.includes('data-testid="workspace-diff-shortcut-btn"'), false);
  assert.equal(folderHtmlZh.includes("+99"), false, "非 Git 目录下不得向菜单透传无意义 Diff 计数");
  assert.equal(folderHtmlZh.includes("-17"), false);
  assert.ok(folderHtmlZh.includes('data-testid="workspace-files-shortcut-btn"'));
  assert.ok(folderHtmlZh.includes('data-testid="workspace-inspector-shortcut-btn"'));
  assert.ok(folderHtmlZh.includes("产物与文件"));
  assert.ok(folderHtmlZh.includes('data-testid="workspace-preview-shortcut-btn"'));
  assert.ok(folderHtmlZh.includes('data-testid="workspace-pending-approvals-badge"'));
  assert.ok(folderHtmlZh.includes('data-testid="workspace-panes-menu-btn"'));

  // 3) 英文非 Git 目录文案验证（零硬编码中文）
  const tEn = createTranslator("en");
  const folderHtmlEn = renderToStaticMarkup(
    React.createElement(
      WorkspaceHeaderBar,
      makeHeaderProps(tEn, {
        gitStatus: makeGitStatus(false, ""),
        topMode: "code"
      })
    )
  );
  assert.ok(folderHtmlEn.includes("General folder"));
  assert.ok(folderHtmlEn.includes("Files"));
  assert.ok(folderHtmlEn.includes("Artifacts &amp; Files"));
  assert.ok(folderHtmlEn.includes("Preview"));
  assert.equal(folderHtmlEn.includes("通用目录"), false);

  // 4) gitStatus 尚未返回（null）时，在 code 模式下保守不误报“通用目录”胶囊
  useDesktopStore.setState({
    locale: "zh",
    topMode: "code",
    gitStatus: null
  });
  const pendingHtml = renderToStaticMarkup(
    React.createElement(WorkspaceHeaderBar, makeHeaderProps(tZh))
  );
  assert.ok(pendingHtml.includes('data-workspace-profile="code_repo"'));
  assert.equal(pendingHtml.includes('data-testid="workspace-general-folder-badge"'), false);
  assert.ok(pendingHtml.includes('data-testid="workspace-diff-shortcut-btn"'));

  // 5) Git 仓库但处于 chat 视图：收敛 Git 分支/Diff 控件，且不谎报非 Git 通用目录
  const chatRepoHtml = renderToStaticMarkup(
    React.createElement(
      WorkspaceHeaderBar,
      makeHeaderProps(tZh, {
        gitStatus: makeGitStatus(true, "main"),
        topMode: "chat"
      })
    )
  );
  assert.ok(chatRepoHtml.includes('data-workspace-profile="code_repo"'));
  assert.equal(chatRepoHtml.includes('data-testid="workspace-git-branch-control"'), false);
  assert.equal(chatRepoHtml.includes('data-testid="workspace-diff-shortcut-btn"'), false);
  assert.equal(chatRepoHtml.includes('data-testid="workspace-general-folder-badge"'), false);
});

test("ComposerPermissionMenu SSR：保持 permission-defaults 导出兼容并严格分三层渐进披露", async (t) => {
  const {
    ComposerPermissionMenu,
    PRIMARY_PERMISSION_MODE_IDS,
    ADVANCED_PERMISSION_MODE_IDS,
    CYCLE_PERMISSION_MODE_IDS,
    useDesktopStore
  } = await loadProgressiveUxBundle();
  const prevState = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(prevState, true));

  // 保持 permission-defaults.ts 原导出数组完全向后兼容
  assert.deepEqual([...PRIMARY_PERMISSION_MODE_IDS], ["default", "plan", "auto", "zen"]);
  assert.deepEqual([...ADVANCED_PERMISSION_MODE_IDS], ["acceptEdits", "dontAsk", "bypass"]);
  assert.deepEqual([...CYCLE_PERMISSION_MODE_IDS], ["default", "plan", "auto"]);

  // 1) 宿主机默认 default 模式（中文）：日常推荐 3 档 / 高危直通 Zen / 高级策略默认折叠
  useDesktopStore.setState({
    locale: "zh",
    bootstrap: { ...(prevState.bootstrap ?? {}), sandboxed: false },
    permissionMode: "default"
  });
  const defaultZhHtml = renderToStaticMarkup(
    React.createElement(ComposerPermissionMenu, { open: true, onClose: () => {} })
  );

  const recommendedSlice = sliceBetweenTestIds(
    defaultZhHtml,
    "composer-perm-recommended-group",
    "composer-perm-high-risk-group"
  );
  const highRiskSlice = sliceBetweenTestIds(
    defaultZhHtml,
    "composer-perm-high-risk-group",
    "composer-perm-advanced-drawer"
  );
  const advancedSlice = sliceBetweenTestIds(defaultZhHtml, "composer-perm-advanced-drawer", null);

  assert.ok(recommendedSlice.includes("日常推荐（3 档）"));
  assert.deepEqual(extractOptionIds(recommendedSlice), ["default", "plan", "auto"]);
  assert.ok(highRiskSlice.includes("高危直通"));
  assert.ok(highRiskSlice.includes("跳过审批与路径保护"));
  assert.deepEqual(extractOptionIds(highRiskSlice), ["zen"]);
  assert.ok(advancedSlice.includes("高级策略"));
  assert.ok(advancedSlice.includes("高级 / 自动化模式 (2)"));
  assert.ok(advancedSlice.includes('aria-expanded="false"'));
  assert.equal(advancedSlice.includes('data-testid="composer-perm-advanced-list"'), false);
  assert.deepEqual(extractOptionIds(advancedSlice), []);

  // 2) 英文渲染验证三层标题与警告提示
  useDesktopStore.setState({
    locale: "en",
    bootstrap: { ...(prevState.bootstrap ?? {}), sandboxed: false },
    permissionMode: "plan"
  });
  const planEnHtml = renderToStaticMarkup(
    React.createElement(ComposerPermissionMenu, { open: true, onClose: () => {} })
  );
  assert.ok(planEnHtml.includes("Recommended (3)"));
  assert.ok(planEnHtml.includes("High-Risk Direct"));
  assert.ok(planEnHtml.includes("Bypasses approvals &amp; path guards"));
  assert.ok(planEnHtml.includes("Advanced Policies"));
  assert.equal(planEnHtml.includes('data-testid="composer-perm-advanced-list"'), false);

  // 3) 当前处于 Zen 模式时：高危直通组保持独立高亮，高级策略抽屉依然保持折叠
  useDesktopStore.setState({
    locale: "zh",
    bootstrap: { ...(prevState.bootstrap ?? {}), sandboxed: false },
    permissionMode: "zen"
  });
  const zenHtml = renderToStaticMarkup(
    React.createElement(ComposerPermissionMenu, { open: true, onClose: () => {} })
  );
  assert.equal(zenHtml.includes('data-testid="composer-perm-advanced-list"'), false);
  assert.ok(zenHtml.includes('data-testid="composer-perm-option-zen"'));
  assert.ok(zenHtml.includes("border-[var(--status-danger)]/55"));

  // 4) 当前处于高级策略模式（宿主机 dontAsk）：默认自动展开高级抽屉且隐藏宿主机不可用的 bypass
  useDesktopStore.setState({
    locale: "zh",
    bootstrap: { ...(prevState.bootstrap ?? {}), sandboxed: false },
    permissionMode: "dontAsk"
  });
  const dontAskHtml = renderToStaticMarkup(
    React.createElement(ComposerPermissionMenu, { open: true, onClose: () => {} })
  );
  const dontAskAdvSlice = sliceBetweenTestIds(dontAskHtml, "composer-perm-advanced-list", null);
  assert.ok(dontAskHtml.includes('aria-expanded="true"'));
  assert.deepEqual(extractOptionIds(dontAskAdvSlice), ["acceptEdits", "dontAsk"]);

  // 5) 沙箱环境下当前处于 acceptEdits：默认展开全部 3 项高级策略（acceptEdits/dontAsk/bypass）
  useDesktopStore.setState({
    locale: "zh",
    bootstrap: { ...(prevState.bootstrap ?? {}), sandboxed: true },
    permissionMode: "acceptEdits"
  });
  const sandboxAdvHtml = renderToStaticMarkup(
    React.createElement(ComposerPermissionMenu, { open: true, onClose: () => {} })
  );
  const sandboxAdvSlice = sliceBetweenTestIds(sandboxAdvHtml, "composer-perm-advanced-list", null);
  assert.ok(sandboxAdvHtml.includes('aria-expanded="true"'));
  assert.ok(sandboxAdvHtml.includes("高级 / 自动化模式 (3)"));
  assert.deepEqual(extractOptionIds(sandboxAdvSlice), ["acceptEdits", "dontAsk", "bypass"]);
});

test("zh/chat.ts 与 en/chat.ts 键名与键序 100% 严格一致", async () => {
  const { zhChat, enChat } = await loadProgressiveUxBundle();
  assert.deepEqual(
    Object.keys(zhChat),
    Object.keys(enChat),
    "zhChat 与 enChat 的键名及键序必须完全一致"
  );
});
