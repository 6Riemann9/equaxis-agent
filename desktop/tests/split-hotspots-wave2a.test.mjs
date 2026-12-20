import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-split-hotspots-wave2a-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时编译目录清理失败时静默忽略
  }
});

let bundlePromise = null;
async function loadWave2aBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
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

      const outfile = path.join(cacheDir, "wave2a-bundle.mjs");
      const res = await esbuild({
        stdin: {
          contents: [
            'export { createTranslator } from "./src/renderer/lib/i18n.ts";',
            'export { useObsT } from "./src/renderer/components/observability/obs-copy.ts";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            // ModelsTab domain
            'export { ModelsTab, buildImportedModelEntry as reexportedBuildImportedModelEntry } from "./src/renderer/components/settings/ModelsTab.tsx";',
            'export { useModelsTabController } from "./src/renderer/components/settings/models/useModelsTabController.ts";',
            'export { buildImportedModelEntry, buildAvailableOptionsByProvider, filterProvidersList, collectTrimmedHeaders, resolveNextProviderId, buildPresetProviderDraft, personalReviewSlot, getSlotTitle, getSlotDesc } from "./src/renderer/components/settings/models/models-tab-helpers.ts";',
            'export { ModelsActiveSummaryBanner } from "./src/renderer/components/settings/models/ModelsActiveSummaryBanner.tsx";',
            'export { ModelSlotsPanel } from "./src/renderer/components/settings/models/ModelSlotsPanel.tsx";',
            'export { ModelsProviderListItems } from "./src/renderer/components/settings/models/ModelsProviderListItems.tsx";',
            'export { NEW_PROVIDER_PRESETS } from "./src/renderer/components/settings/model-presets.ts";',
            // TraceRegressionPanel domain
            'export { TraceRegressionPanel } from "./src/renderer/components/observability/TraceRegressionPanel.tsx";',
            'export { enrichTracesWithSessions, filterTracesList, countTraceCategories, computeCacheRatePct, isCrossProjectPath, resolveFullTracePrompt, resolveVisibleTraceSteps, computeMaxStepDurationMs, resolveActiveTraceDiff } from "./src/renderer/components/observability/regression/regression-helpers.ts";',
            'export { TraceKpiStrip } from "./src/renderer/components/observability/regression/TraceKpiStrip.tsx";',
            'export { TraceListSidebar } from "./src/renderer/components/observability/regression/TraceListSidebar.tsx";',
            // FilesEditorPane domain
            'export { FilesEditorPane } from "./src/renderer/components/FilesEditorPane.tsx";',
            'export { FILES_EDITOR_PREFS_STORAGE_KEY, readFilesEditorPrefs, writeFilesEditorPrefs, cycleFileTreePosition, extractPathBaseName, resolveExternalTreeTargetRoot, resolvePickedFolderOpenTarget, computeMoreMenuPosition, computeFallbackLineCount, computeDraftSizeKb } from "./src/renderer/components/files/files-editor-helpers.ts";',
            'export { FilesEditorToolbar } from "./src/renderer/components/files/FilesEditorToolbar.tsx";',
            'export { FilesEditorMoreMenu } from "./src/renderer/components/files/FilesEditorMoreMenu.tsx";',
            'export { FilesEditorEmptyState, FilesEditorLoadErrorState, FilesEditorStatusBanners, FilesEditorBinaryState } from "./src/renderer/components/files/FilesEditorBanners.tsx";'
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
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

test("拆分规模守卫：3 个入口文件 <= 550 行且全部拆出子文件 <= 750 行", () => {
  const entryFiles = [
    "desktop/src/renderer/components/settings/ModelsTab.tsx",
    "desktop/src/renderer/components/observability/TraceRegressionPanel.tsx",
    "desktop/src/renderer/components/FilesEditorPane.tsx"
  ];
  const splitSubfiles = [
    "desktop/src/renderer/components/settings/models/models-tab-helpers.ts",
    "desktop/src/renderer/components/settings/models/useModelsTabController.ts",
    "desktop/src/renderer/components/settings/models/ModelsActiveSummaryBanner.tsx",
    "desktop/src/renderer/components/settings/models/ModelSlotsPanel.tsx",
    "desktop/src/renderer/components/settings/models/ModelsProviderListItems.tsx",
    "desktop/src/renderer/components/observability/regression/regression-helpers.ts",
    "desktop/src/renderer/components/observability/regression/useTraceDetailLoaders.ts",
    "desktop/src/renderer/components/observability/regression/useTraceRegressionController.ts",
    "desktop/src/renderer/components/observability/regression/TraceKpiStrip.tsx",
    "desktop/src/renderer/components/observability/regression/TraceListSidebar.tsx",
    "desktop/src/renderer/components/files/files-editor-helpers.ts",
    "desktop/src/renderer/components/files/useFilesEditorController.ts",
    "desktop/src/renderer/components/files/FilesEditorMoreMenu.tsx",
    "desktop/src/renderer/components/files/FilesEditorToolbar.tsx",
    "desktop/src/renderer/components/files/FilesEditorBanners.tsx"
  ];

  const countLines = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8").split(/\r?\n/).length;

  for (const rel of entryFiles) {
    const lines = countLines(rel);
    assert.ok(lines > 0 && lines <= 550, `${rel} (${lines} 行) 必须 <= 550 行`);
  }
  for (const rel of splitSubfiles) {
    const lines = countLines(rel);
    assert.ok(lines > 0 && lines <= 750, `${rel} (${lines} 行) 必须 <= 750 行`);
  }
});

test("ModelsTab 拆分辅助函数与子视图 SSR 渲染保持契约一致", async () => {
  const mod = await loadWave2aBundle();
  const {
    reexportedBuildImportedModelEntry,
    buildImportedModelEntry,
    buildAvailableOptionsByProvider,
    filterProvidersList,
    collectTrimmedHeaders,
    resolveNextProviderId,
    buildPresetProviderDraft,
    NEW_PROVIDER_PRESETS,
    ModelsActiveSummaryBanner,
    ModelSlotsPanel,
    ModelsProviderListItems,
    createTranslator
  } = mod;

  // ModelsTab 重导出与 helpers 指向同一实现
  assert.equal(reexportedBuildImportedModelEntry, buildImportedModelEntry);

  // buildAvailableOptionsByProvider 按 provider 分组并正确格式化 label
  const grouped = buildAvailableOptionsByProvider([
    { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
    { provider: "openai", id: "o3-mini", name: "o3-mini" },
    { provider: "magpie", id: "auto/fast", name: "Auto Fast" }
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0][0], "openai");
  assert.deepEqual(grouped[0][1], [
    { value: "openai/gpt-4o", label: "GPT-4o (gpt-4o)" },
    { value: "openai/o3-mini", label: "o3-mini" }
  ]);
  assert.equal(grouped[1][0], "magpie");
  assert.equal(grouped[1][1][0].value, "magpie/auto/fast");

  // filterProvidersList & collectTrimmedHeaders & resolveNextProviderId & buildPresetProviderDraft
  const providers = [
    { id: "anthropic", name: "Anthropic Claude", configured: true, hasApiKey: true, models: [], builtinModelCount: 3 },
    { id: "deepseek", name: "DeepSeek Gateway", configured: true, hasApiKey: false, models: [{ id: "deepseek-chat" }], builtinModelCount: 0 }
  ];
  assert.equal(filterProvidersList(providers, "  CLAUDE ").length, 1);
  assert.equal(filterProvidersList(providers, "").length, 2);
  assert.deepEqual(
    collectTrimmedHeaders([
      { key: " X-Tenant ", value: " prod " },
      { key: "   ", value: "ignored" }
    ]),
    { "X-Tenant": "prod" }
  );

  const slots = [{ slot: "main", configured: true, provider: "deepseek", model: "deepseek-chat", resolved: "deepseek/deepseek-chat" }];
  assert.equal(resolveNextProviderId(providers, slots, "anthropic", "deepseek"), "anthropic");
  assert.equal(resolveNextProviderId(providers, slots, "missing", "anthropic"), "anthropic");
  assert.equal(resolveNextProviderId(providers, slots, undefined, "missing"), "deepseek");
  assert.equal(resolveNextProviderId([], [], undefined, ""), "");

  const openaiPreset = NEW_PROVIDER_PRESETS.find((p) => p.id === "custom-openai");
  const draft1 = buildPresetProviderDraft(openaiPreset, new Set(["custom-openai", "custom-openai-2"]));
  assert.equal(draft1.id, "custom-openai-3");
  assert.equal(draft1.isNewCustom, true);

  const ollamaPreset = NEW_PROVIDER_PRESETS.find((p) => p.id === "ollama");
  const ollamaDraft = buildPresetProviderDraft(ollamaPreset, new Set());
  assert.equal(ollamaDraft.id, "ollama");
  assert.equal(ollamaDraft.isNewCustom, false);

  // 子视图 SSR 渲染检查
  const t = createTranslator("zh");
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const bannerHtml = renderToStaticMarkup(
    React.createElement(ModelsActiveSummaryBanner, {
      cwd: "D:/repo",
      activeModel: { provider: "deepseek", id: "deepseek-chat" },
      activeRoute: { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" },
      mainSlot: slots[0],
      mainRoute: { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" },
      sourceLabel: t("sx.models.project"),
      canVerify: false,
      configuredCount: 2,
      loading: false,
      providerMap,
      onSelectProviderPanel: () => {},
      t
    })
  );
  assert.ok(bannerHtml.includes('data-testid="model-reply-offline"'));
  assert.ok(bannerHtml.includes("deepseek/deepseek-chat"));

  const listHtml = renderToStaticMarkup(
    React.createElement(ModelsProviderListItems, {
      providers,
      selectedId: "deepseek",
      isNewCustomDraft: false,
      editableMain: slots[0],
      onSelectProvider: () => {},
      t
    })
  );
  assert.ok(listHtml.includes('data-testid="provider-item-deepseek"'));
  assert.ok(listHtml.includes('data-testid="provider-default-badge-deepseek"'));

  const emptyListHtml = renderToStaticMarkup(
    React.createElement(ModelsProviderListItems, {
      providers: [],
      selectedId: "",
      isNewCustomDraft: false,
      editableMain: null,
      onSelectProvider: () => {},
      t
    })
  );
  assert.ok(emptyListHtml.includes(t("sx.models.noMatchingProviders")));

  const slotsHtml = renderToStaticMarkup(
    React.createElement(ModelSlotsPanel, {
      cwd: "D:/repo",
      snapshot: {
        providers,
        slots: [
          slots[0],
          { slot: "dream", configured: false, provider: null, model: null, resolved: null }
        ],
        availableModels: [{ provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }]
      },
      editableMain: slots[0],
      mainScope: "project",
      separateUser: false,
      providerMap,
      availableOptionsByProvider: grouped,
      fallbackProvider: "",
      fallbackModel: "",
      fallbackCombined: "",
      savedToast: "已保存",
      loading: false,
      pending: false,
      previewId: null,
      preview: null,
      advancedSlotsExpanded: false,
      onSetEditScope: () => {},
      onRefresh: () => {},
      onClearError: () => {},
      onSetPreviewId: () => {},
      onApplyPreset: () => {},
      onSelectProviderPanel: () => {},
      onSlotChange: () => {},
      onSetAdvancedSlotsExpanded: () => {},
      onFallbackModelChange: () => {},
      t
    })
  );
  assert.ok(slotsHtml.includes('data-testid="model-slot-presets-bar"'));
  assert.ok(slotsHtml.includes('data-testid="model-slot-row-main"'));
  assert.ok(slotsHtml.includes('data-testid="model-scope-project"'));
  assert.ok(slotsHtml.includes('data-testid="model-slots-advanced-toggle"'));
  assert.equal(slotsHtml.includes('data-testid="model-slot-row-dream"'), false);
});

test("TraceRegressionPanel 拆分辅助函数与 KPI/列表子视图 SSR 渲染准确", async () => {
  const {
    enrichTracesWithSessions,
    filterTracesList,
    countTraceCategories,
    computeCacheRatePct,
    isCrossProjectPath,
    resolveFullTracePrompt,
    resolveVisibleTraceSteps,
    computeMaxStepDurationMs,
    resolveActiveTraceDiff,
    TraceKpiStrip,
    TraceListSidebar,
    createTranslator,
    useObsT
  } = await loadWave2aBundle();

  const makeTrace = (overrides = {}) => ({
    runId: "trace-1@1",
    traceId: "aaaaaaaaaaaaaaaa",
    sessionId: "sess-1",
    objective: "Session sess-1",
    status: "ok",
    startedAt: "2026-12-20T10:00:00.000Z",
    endedAt: "2026-12-20T10:00:02.000Z",
    durationMs: 2000,
    toolCalls: 1,
    toolErrors: 0,
    slowToolCalls: 0,
    costUsd: 0.01,
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 150 },
    toolSequence: ["read"],
    steps: [
      { id: "s1", event: "turn_start", kind: "lifecycle", timestamp: "2026-12-20T10:00:00.000Z", durationMs: 50 },
      { id: "s2", event: "tool_result", kind: "tool", toolName: "read", timestamp: "2026-12-20T10:00:01.000Z", durationMs: 420 }
    ],
    ...overrides
  });

  const sessionMap = new Map([["sess-1", { id: "sess-1", firstMessage: "修复构建脚本" }]]);
  const enriched = enrichTracesWithSessions([makeTrace(), makeTrace({ runId: "trace-2@1", sessionId: "sess-2", objective: "保留原标题", status: "error", durationMs: 300, toolErrors: 1 })], sessionMap);
  assert.equal(enriched[0].objective, "修复构建脚本");
  assert.equal(enriched[1].objective, "保留原标题");

  assert.deepEqual(countTraceCategories(enriched), { issueCount: 1, slowCount: 1 });
  assert.equal(filterTracesList(enriched, "issues", "").length, 1);
  assert.equal(filterTracesList(enriched, "slow", "").length, 1);
  assert.equal(filterTracesList(enriched, "all", "修复").length, 1);

  assert.equal(computeCacheRatePct({ usage: { inputTokens: 300, cacheReadTokens: 700 } }), 70);
  assert.equal(computeCacheRatePct({ usage: { inputTokens: 0, cacheReadTokens: 0 } }), null);
  assert.equal(isCrossProjectPath("D:\\Repo\\App", "d:/repo/app"), false);
  assert.equal(isCrossProjectPath("D:\\Repo\\Other", "D:/Repo/App"), true);

  assert.equal(
    resolveFullTracePrompt(enriched[0], enriched[0], { found: true, sessionId: "sess-1", userPrompt: "完整用户提问", messages: [], toolIoByCallId: {} }),
    "完整用户提问"
  );
  assert.equal(resolveFullTracePrompt(enriched[1], enriched[0], null), "保留原标题");

  const visKey = resolveVisibleTraceSteps(enriched[0], false);
  const visAll = resolveVisibleTraceSteps(enriched[0], true);
  assert.ok(visKey.length >= 1 && visAll.length === 2);
  assert.equal(computeMaxStepDurationMs(visAll), 420);

  const clientDiff = resolveActiveTraceDiff(enriched[0], enriched[1], null);
  assert.ok(clientDiff);
  assert.equal(clientDiff.toolErrorsDelta, 1);
  assert.equal(resolveActiveTraceDiff(enriched[0], enriched[0], null), null);

  const t = createTranslator("zh");
  const ot = useObsT("zh");
  const kpiHtml = renderToStaticMarkup(
    React.createElement(TraceKpiStrip, {
      data: {
        metrics: {
          toolSuccessRate: 0.9,
          toolCalls: 10,
          toolErrors: 1,
          p95ToolLatencyMs: 650,
          avgToolLatencyMs: 210,
          usage: { totalTokens: 12000, inputTokens: 4000, cacheReadTokens: 6000 },
          llmCalls: 4,
          costUsd: 0.05,
          totalEvents: 40,
          prefixStability: { avgRatio: 0.95, samples: 8 }
        },
        otlp: { active: true, tracesOrigin: "otlp-collector:4318" }
      },
      activeTrace: enriched[0],
      cacheRatePct: 60,
      onOpenOtlpForTrace: () => {},
      ot
    })
  );
  assert.ok(kpiHtml.includes("90%"));
  assert.ok(kpiHtml.includes("95%"));
  assert.ok(kpiHtml.includes(">otlp-collector:4318</div>"));

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(TraceListSidebar, {
      traces: enriched,
      filteredTraces: enriched,
      activeTrace: enriched[0],
      projectCount: 1,
      loading: false,
      searchQuery: "",
      onSearchQueryChange: () => {},
      filterKind: "all",
      onFilterKindChange: () => {},
      issueCount: 1,
      slowCount: 1,
      visibleCount: 1,
      onShowMore: () => {},
      onShowAll: () => {},
      compareTraceId: null,
      onSelectTrace: () => {},
      onToggleCompareTrace: () => {},
      t,
      ot
    })
  );
  assert.ok(sidebarHtml.includes('data-testid="obs-filter-all"'));
  assert.ok(sidebarHtml.includes('data-testid="obs-filter-issues"'));
  assert.ok(sidebarHtml.includes('data-testid="obs-trace-row-trace-1@1"'));
  assert.ok(sidebarHtml.includes('data-testid="obs-traces-show-more"'));
  assert.ok(sidebarHtml.includes('data-testid="obs-traces-show-all"'));
});

test("FilesEditorPane 拆分辅助函数与 Toolbar/MoreMenu/Banners SSR 渲染准确", async () => {
  const {
    FILES_EDITOR_PREFS_STORAGE_KEY,
    readFilesEditorPrefs,
    writeFilesEditorPrefs,
    cycleFileTreePosition,
    extractPathBaseName,
    resolveExternalTreeTargetRoot,
    resolvePickedFolderOpenTarget,
    computeMoreMenuPosition,
    computeFallbackLineCount,
    computeDraftSizeKb,
    FilesEditorToolbar,
    FilesEditorMoreMenu,
    FilesEditorEmptyState,
    FilesEditorLoadErrorState,
    FilesEditorStatusBanners,
    FilesEditorBinaryState,
    createTranslator
  } = await loadWave2aBundle();

  // localStorage 偏好读写与脏数据容错
  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v))
  };
  try {
    mem.set(FILES_EDITOR_PREFS_STORAGE_KEY, "{broken json");
    assert.deepEqual(readFilesEditorPrefs(), {
      showFileTree: true,
      fileTreePos: "auto",
      wordWrap: false,
      autoSave: false,
      tabSize: 2
    });
    writeFilesEditorPrefs({
      showFileTree: false,
      fileTreePos: "right",
      wordWrap: true,
      autoSave: true,
      tabSize: 4
    });
    assert.deepEqual(readFilesEditorPrefs(), {
      showFileTree: false,
      fileTreePos: "right",
      wordWrap: true,
      autoSave: true,
      tabSize: 4
    });
    mem.set(FILES_EDITOR_PREFS_STORAGE_KEY, JSON.stringify({ fileTreePos: "bogus", tabSize: 8 }));
    const sanitized = readFilesEditorPrefs();
    assert.equal(sanitized.fileTreePos, "auto");
    assert.equal(sanitized.tabSize, 2);
  } finally {
    globalThis.localStorage = prevStorage;
  }

  assert.equal(cycleFileTreePosition("auto"), "left");
  assert.equal(cycleFileTreePosition("left"), "right");
  assert.equal(cycleFileTreePosition("right"), "auto");

  assert.equal(extractPathBaseName("C:\\Users\\demo\\repo\\"), "repo");
  assert.equal(extractPathBaseName("/srv/app/"), "app");
  assert.equal(extractPathBaseName(""), "");

  assert.equal(resolveExternalTreeTargetRoot(true, "C:\\Other\\", "c:/other"), null);
  assert.equal(resolveExternalTreeTargetRoot(true, "C:\\Other", "C:\\Main"), "C:\\Other");
  assert.equal(resolveExternalTreeTargetRoot(false, "C:\\Other", "C:\\Main"), null);

  assert.deepEqual(
    resolvePickedFolderOpenTarget("C:\\Other\\", "src/a.ts", "c:/other/src/a.ts"),
    { relPath: "src/a.ts", absPath: "c:/other/src/a.ts" }
  );
  const pickedFallback = resolvePickedFolderOpenTarget("C:\\Picked", "C:\\Old\\file.ts", null);
  assert.equal(pickedFallback.relPath, "file.ts");
  assert.ok(pickedFallback.absPath.replace(/\\/g, "/").endsWith("Picked/file.ts"));

  assert.deepEqual(computeMoreMenuPosition({ bottom: 900, right: 10 }, 1000, 800), {
    top: 540,
    left: 8
  });
  assert.equal(computeFallbackLineCount(""), 1);
  assert.equal(computeFallbackLineCount("a\nb\nc"), 3);
  assert.equal(computeDraftSizeKb("中文".repeat(512)), "3.0");

  // 子视图 SSR 渲染断言
  const t = createTranslator("zh");
  const toolbarHtml = renderToStaticMarkup(
    React.createElement(FilesEditorToolbar, {
      locale: "zh",
      hasHeaderSlot: false,
      currentRelPath: "README.md",
      currentAbsPath: "D:/repo/README.md",
      mentionTarget: "README.md",
      isDirty: true,
      autoSave: false,
      lineCount: 12,
      draftSizeKb: "1.2",
      editorSelection: null,
      hasRichMedia: false,
      isBinary: false,
      hasLoadFailure: false,
      viewMode: "source",
      dualModeKind: "markdown",
      canPreviewHtml: false,
      externalIdeSupported: false,
      narrow: false,
      activeEditorTargetLine: null,
      editorSaving: false,
      isReadOnlyFile: false,
      justSaved: false,
      treeVisible: true,
      menuOpen: true,
      menuPos: null,
      fileTreePos: "auto",
      wordWrap: true,
      tabSize: 2,
      commandPaletteShortcut: "Mod+K",
      menuRef: { current: null },
      menuPopoverRef: { current: null },
      moreBtnRef: { current: null },
      cmEditorRef: { current: null },
      onMentionFile: () => {},
      onQuoteSelection: () => {},
      onQuoteCurrentLine: () => {},
      onSelectPreviewMode: () => {},
      onSelectSourceMode: () => {},
      onPreviewHtml: () => {},
      onSave: () => {},
      onCollapseAll: () => {},
      onToggleTree: () => {},
      onToggleMoreMenu: () => {},
      onCloseMoreMenu: () => {},
      onOpenCommandPalette: () => {},
      onCycleTreePos: () => {},
      onToggleWordWrap: () => {},
      onToggleAutoSave: () => {},
      onToggleTabSize: () => {},
      onOpenCodeSettings: () => {},
      t
    })
  );
  assert.ok(toolbarHtml.includes('data-testid="files-toolbar-quote-line-btn"'));
  assert.ok(toolbarHtml.includes('data-testid="files-preview-mode-toggle"'));
  assert.ok(toolbarHtml.includes('data-testid="files-search-btn"'));
  assert.ok(toolbarHtml.includes('data-testid="files-more-menu-btn"'));
  assert.ok(toolbarHtml.includes('role="menu"'));

  const moreMenuHtml = renderToStaticMarkup(
    React.createElement(FilesEditorMoreMenu, {
      menuPopoverRef: { current: null },
      menuPos: null,
      commandPaletteShortcut: "Mod+K",
      treeVisible: true,
      narrowWithoutFile: false,
      fileTreePos: "right",
      wordWrap: true,
      autoSave: false,
      tabSize: 4,
      onClose: () => {},
      onOpenCommandPalette: () => {},
      onToggleTree: () => {},
      onCycleTreePos: () => {},
      onCollapseAll: () => {},
      onToggleWordWrap: () => {},
      onToggleAutoSave: () => {},
      onToggleTabSize: () => {},
      onOpenCodeSettings: () => {},
      t
    })
  );
  assert.ok(moreMenuHtml.includes('role="menuitemcheckbox"'));
  assert.ok(moreMenuHtml.includes("4 "));

  const emptyHtml = renderToStaticMarkup(React.createElement(FilesEditorEmptyState, { t }));
  assert.ok(emptyHtml.includes(t("ccs.files.emptyTitle")));

  const errHtml = renderToStaticMarkup(
    React.createElement(FilesEditorLoadErrorState, {
      editorLoadError: "Access denied",
      editorLoadErrorKind: "unauthorized",
      activeEditorAbsPath: "C:/ext/secret.txt",
      onRetry: () => {},
      onOneClickAuthorizeAndOpen: () => {},
      onPickFolderAndOpen: () => {},
      t
    })
  );
  assert.ok(errHtml.includes('data-testid="files-authorize-folder-btn"'));
  assert.ok(errHtml.includes('data-testid="files-pick-folder-btn"'));

  const bannersHtml = renderToStaticMarkup(
    React.createElement(FilesEditorStatusBanners, {
      locale: "zh",
      currentRelPath: "src/app.ts",
      currentAbsPath: "C:/ext/src/app.ts",
      hasConflict: true,
      editorSaving: false,
      isReadOnlyExternal: true,
      externalIdeSupported: false,
      editorSelection: null,
      activeEditorTargetLine: null,
      onReloadFromDisk: () => {},
      onForceOverwrite: () => {},
      onRevealInFolder: () => {},
      onOpenSystemDefault: () => {},
      t
    })
  );
  assert.ok(bannersHtml.includes('data-testid="files-save-conflict-banner"'));
  assert.ok(bannersHtml.includes('data-testid="files-conflict-reload-btn"'));
  assert.ok(bannersHtml.includes('data-testid="files-conflict-overwrite-btn"'));
  assert.ok(bannersHtml.includes('data-testid="files-external-readonly-banner"'));

  const binHtml = renderToStaticMarkup(
    React.createElement(FilesEditorBinaryState, { onOpenSystemDefault: () => {}, t })
  );
  assert.ok(binHtml.includes(t("fileBinary")));
  assert.ok(binHtml.includes(t("ccs.files.openSystemDefault")));
});

test("useModelsTabController 真实 Hook 挂载：并发快照防晚到覆盖与添加/查重模型状态流转", async () => {
  const { useModelsTabController, useDesktopStore } = await loadWave2aBundle();
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals && "H" in internals, "必须存在 React 19 dispatcher 槽位");

  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  let resolveFirst;
  let resolveSecond;
  let callIdx = 0;
  const prevWindow = globalThis.window;
  globalThis.window = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    equaxis: {
      modelsConfigGet: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return await new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return await new Promise((resolve) => {
          resolveSecond = resolve;
        });
      }
    }
  };

  const makeSnap = (providerId, modelId) => ({
    mainSource: "user",
    modelsJsonPath: "/home/.equaxis/agent/models.json",
    authJsonPath: "/home/.equaxis/agent/auth.json",
    providers: [
      {
        id: providerId,
        name: providerId.toUpperCase(),
        kind: "custom",
        configured: true,
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        defaultBaseUrl: "https://example.invalid/v1",
        headers: {},
        hasApiKey: true,
        apiKeySource: "auth.json",
        apiKeyMask: "sk-****",
        models: [{ id: modelId, name: modelId, reasoning: false, input: ["text"] }],
        builtinModelCount: 0
      }
    ],
    slots: [
      {
        slot: "main",
        configured: true,
        provider: providerId,
        model: modelId,
        resolved: `${providerId}/${modelId}`
      }
    ],
    availableModels: [
      { provider: providerId, id: modelId, name: modelId, reasoning: false, contextWindow: 128000 }
    ]
  });

  const hooks = [];
  let idx = 0;
  let dirty = false;
  const pendingEffects = [];
  let latestCtrl = null;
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
    useContext(ctx) {
      return ctx?._currentValue;
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
    useDebugValue() {}
  };

  const settle = () => {
    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      let guard = 0;
      do {
        dirty = false;
        idx = 0;
        latestCtrl = useModelsTabController();
        const fxList = pendingEffects.splice(0);
        for (const fx of fxList) {
          if (typeof hooks[fx.index]?.cleanup === "function") hooks[fx.index].cleanup();
          hooks[fx.index] = { deps: fx.deps, cleanup: fx.cb() };
        }
        guard += 1;
      } while (dirty && guard < 20);
    } finally {
      internals.H = prevH;
    }
    return latestCtrl;
  };

  try {
    useDesktopStore.setState({
      cwd: "D:/repo-a",
      activeModel: null,
      settings: {
        appearance: { locale: "zh" },
        system: { networkProfile: "standard" },
        code: { fallbackProvider: "", fallbackModel: "" }
      }
    });

    // 首次挂载发起请求 1，立刻切工作区发起请求 2
    settle();
    assert.equal(callIdx, 1);

    useDesktopStore.setState({ cwd: "D:/repo-b" });
    settle();
    assert.equal(callIdx, 2);

    // 请求 2 先返回并生效
    resolveSecond(makeSnap("openai", "gpt-4o"));
    await flushMicrotasks();
    settle();
    assert.equal(latestCtrl.selectedId, "openai");
    assert.equal(latestCtrl.draft?.id, "openai");

    // 过期请求 1 晚到必须被 loadSeqRef 丢弃，不得反向覆写为 stale-gw
    resolveFirst(makeSnap("stale-gw", "stale-model"));
    await flushMicrotasks();
    settle();
    assert.equal(latestCtrl.selectedId, "openai");
    assert.equal(latestCtrl.draft?.id, "openai");

    // 添加新模型成功，重复添加同一模型报重名错误且不追加重复条目
    latestCtrl.setNewModelId("deepseek-r1");
    settle();
    latestCtrl.handleAddModel();
    settle();
    assert.equal(latestCtrl.draft?.models.length, 2);
    assert.equal(latestCtrl.draft?.models[1].id, "deepseek-r1");
    assert.equal(latestCtrl.draft?.models[1].reasoning, true);
    assert.equal(latestCtrl.newModelId, "");

    latestCtrl.setNewModelId("deepseek-r1");
    settle();
    latestCtrl.handleAddModel();
    settle();
    assert.equal(latestCtrl.draft?.models.length, 2);
    assert.ok(latestCtrl.errorMsg);
  } finally {
    for (const h of hooks) {
      if (h && typeof h.cleanup === "function") h.cleanup();
    }
    globalThis.window = prevWindow;
  }
});
