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

test("设置搜索结果必须指向实际面板中的元素", () => {
  const root = path.join(desktopRoot, "src", "renderer", "components");
  const modal = fs.readFileSync(path.join(root, "SettingsModal.tsx"), "utf8");
  const index = [...modal.matchAll(/\{ id: "([^"]+)", tab: "[^"]+", titleKey:/g)].map(m => m[1]);
  assert.ok(index.includes("code-queue") && index.includes("sandbox-write"));
  assert.equal(new Set(index).size, index.length);
  const dir = path.join(root, "settings");
  const markup = fs.readdirSync(dir, { recursive: true })
    .filter(file => file.endsWith(".tsx"))
    .map(file => fs.readFileSync(path.join(dir, file), "utf8")).join("\n");
  const targets = new Set([...markup.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
  assert.deepEqual(index.filter(id => !targets.has(id)), []);
});

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-models-layout-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理测试编译缓存目录失败时静默忽略
  }
});

let compiledPromise = null;
async function loadUiModule() {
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

      const outfile = path.join(cacheDir, "models-bundle.mjs");
      await build({
        stdin: {
          contents: [
            'export { ModelProviderEditor } from "./src/renderer/components/settings/ModelProviderEditor.tsx";',
            'export { ModelsTab } from "./src/renderer/components/settings/ModelsTab.tsx";',
            'export { ReviewRoutingEditor } from "./src/renderer/components/settings/ReviewRoutingEditor.tsx";',
            'export { createTranslator } from "./src/renderer/lib/i18n.ts";',
            'export { SettingSection, SettingRow, SegmentedControl } from "./src/renderer/components/settings/SettingsPrimitives.tsx";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        plugins: [zustandWrapperPlugin],
        external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
        logLevel: "silent"
      });

      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

test("optional routing requires an explicit choice and fixed roles cannot activate it", async () => {
  const { ReviewRoutingEditor, createTranslator } = await loadUiModule();
  for (const locale of ["zh","en"]) {
    const t=createTranslator(locale);
    const render=slot=>renderToStaticMarkup(React.createElement(ReviewRoutingEditor, {
      title:t("sx.models.slot.critic.title"), slot:{slot:"critic",...slot}, groups:[],
      t, pending:false, onSave:()=>assert.fail("Rendering must not apply a rule")
    }));
    const off=render({});
    assert.ok(off.includes(t("sx.models.rule.off")));
    assert.match(off, /disabled=""/);
    const rule={enabled:true,metric:"lines",threshold:5,provider:"remote",model:"group/model-name"};
    const active=render({reviewRule:rule});
    assert.ok(active.includes("remote/group/model-name"));
    assert.ok(active.includes(t("sx.models.rule.lines")));
    assert.ok(active.includes(t("sx.models.rule.disable")));
    const fixed=render({reviewRule:rule,configured:true});
    assert.ok(fixed.includes(t("sx.models.rule.fixed")));
    assert.ok(!fixed.includes(">"+t("sx.models.rule.enable")+"</button>"));
    assert.ok(!fixed.includes("remote/group/model-name"));
  }
});

test("ModelProviderEditor SSR 渲染极端长模型目录、长默认模型徽章、长 Header 与超长探测 URL", async () => {
  const { ModelProviderEditor } = await loadUiModule();

  const longDefaultModel = "Qwen4-35B-A3B-Uncensored-Extreme-Long-NVFP4-Quantized";
  const catalogModels = Array.from({ length: 50 }, (_, i) => ({
    provider: "magpie",
    id: `tokenhub-deepexios/DeepSeek-V4.1-Flash-Long-Enterprise-Gateway-Alias-${i + 1}`,
    name: `TokenHub Enterprise DeepSeek V4.1 Flash Alias #${i + 1}`,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128000
  }));
  catalogModels[0].id = longDefaultModel;

  const customModels = catalogModels.slice(0, 12).map((m) => ({
    id: m.id,
    name: m.name,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 16384
  }));

  const longEndpoint =
    "https://gateway.internal.example.com/api/v1/workspaces/team-alpha/providers/magpie/anthropic-messages/v1/models?include_deprecated=false&region=ap-northeast-1";

  const selectedProvider = {
    id: "magpie",
    name: "Magpie Enterprise Super Long Gateway Display Name",
    kind: "custom",
    configured: true,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:3425/v1",
    defaultBaseUrl: "http://127.0.0.1:3425/v1",
    headers: {
      "X-Very-Long-Enterprise-Tenant-Routing-Header": "tenant-prod-apac-0001-super-long-token-scope"
    },
    hasApiKey: true,
    apiKeySource: "auth.json",
    apiKeyMask: "sk-ma••••9999",
    models: customModels,
    builtinModelCount: 0
  };

  const draft = {
    id: "magpie",
    isNewCustom: false,
    name: selectedProvider.name,
    api: "openai-completions",
    baseUrl: selectedProvider.baseUrl,
    apiKeyInput: "",
    clearApiKey: false,
    headers: Object.entries(selectedProvider.headers).map(([key, value]) => ({ key, value })),
    models: customModels
  };

  const html = renderToStaticMarkup(
    React.createElement(ModelProviderEditor, {
      draft,
      locale: "zh",
      selectedProvider,
      mainSlot: {
        slot: "main",
        configured: true,
        provider: "magpie",
        model: longDefaultModel,
        resolved: `magpie/${longDefaultModel}`
      },
      providerAvailableModels: catalogModels,
      filteredAvailableModels: catalogModels,
      customModelIdSet: new Set(customModels.map((m) => m.id)),
      catalogQuery: "",
      onCatalogQueryChange: () => {},
      newModelId: "",
      onNewModelIdChange: () => {},
      showKey: false,
      onToggleShowKey: () => {},
      savingProvider: false,
      savingSlotId: null,
      testingConn: false,
      testResult: {
        ok: true,
        endpoint: longEndpoint,
        statusCode: 200,
        latencyMs: 42,
        message: "Connected to upstream gateway with full model catalog discovery",
        discoveredModels: ["magpie/new-discovered-model-1"]
      },
      onDraftChange: () => {},
      onSetProviderAsDefault: () => {},
      onDeleteProvider: () => {},
      onSlotChange: () => {},
      onTestConnection: () => {},
      onSaveProvider: () => {},
      onImportDiscoveredModels: () => {},
      onAddModel: () => {}
    })
  );

  assert.ok(html.includes('data-testid="provider-header-default-badge"'));
  assert.ok(html.includes(longDefaultModel));
  assert.ok(html.includes('data-testid="models-test-connection-btn"'));
  assert.ok(html.includes('data-testid="models-save-provider-btn"'));
  assert.equal((html.match(/data-testid="catalog-model-row-/g) ?? []).length, 12);
  assert.ok(html.includes('data-testid="catalog-show-more"'));
  assert.ok(!html.includes('data-testid="catalog-model-row-' + catalogModels[49].id + '"'));
  assert.ok(html.includes("X-Very-Long-Enterprise-Tenant-Routing-Header"));
  assert.ok(html.includes("gateway.internal.example.com"));

  // 未设默认服务商且 draft 为非默认时应展示「设为默认」按钮
  const nonDefaultHtml = renderToStaticMarkup(
    React.createElement(ModelProviderEditor, {
      draft,
      locale: "zh",
      selectedProvider,
      mainSlot: null,
      providerAvailableModels: catalogModels,
      filteredAvailableModels: catalogModels,
      customModelIdSet: new Set(),
      catalogQuery: "",
      onCatalogQueryChange: () => {},
      newModelId: "",
      onNewModelIdChange: () => {},
      showKey: false,
      onToggleShowKey: () => {},
      savingProvider: false,
      savingSlotId: null,
      testingConn: false,
      testResult: null,
      onDraftChange: () => {},
      onSetProviderAsDefault: () => {},
      onDeleteProvider: () => {},
      onSlotChange: () => {},
      onTestConnection: () => {},
      onSaveProvider: () => {},
      onImportDiscoveredModels: () => {},
      onAddModel: () => {}
    })
  );
  assert.ok(nonDefaultHtml.includes('data-testid="provider-set-default-btn"'));

  // 空草稿态应展示提示
  const emptyHtml = renderToStaticMarkup(
    React.createElement(ModelProviderEditor, {
      draft: null,
      locale: "zh",
      selectedProvider: null,
      mainSlot: null,
      providerAvailableModels: [],
      filteredAvailableModels: [],
      customModelIdSet: new Set(),
      catalogQuery: "",
      onCatalogQueryChange: () => {},
      newModelId: "",
      onNewModelIdChange: () => {},
      showKey: false,
      onToggleShowKey: () => {},
      savingProvider: false,
      savingSlotId: null,
      testingConn: false,
      testResult: null,
      onDraftChange: () => {},
      onSetProviderAsDefault: () => {},
      onDeleteProvider: () => {},
      onSlotChange: () => {},
      onTestConnection: () => {},
      onSaveProvider: () => {},
      onImportDiscoveredModels: () => {},
      onAddModel: () => {}
    })
  );
  assert.ok(emptyHtml.includes("请选择左侧服务商"));
});

test("防横向撑爆与裁切布局守卫断言（ModelsTab / ModelProviderEditor / EquaxisSelect / SettingsModal）", () => {
  const readRenderer = (...parts) =>
    fs.readFileSync(path.join(desktopRoot, "src", "renderer", ...parts), "utf8");

  const modelsTabSrc = readRenderer("components", "settings", "ModelsTab.tsx");
  const editorSrc = readRenderer("components", "settings", "ModelProviderEditor.tsx");
  const selectSrc = readRenderer("components", "ui", "EquaxisSelect.tsx");
  const modalSrc = readRenderer("components", "SettingsModal.tsx");

  // 1) ModelsTab 使用 minmax(0,1fr) 而不再使用撑破轨道的 grid-cols-[232px_1fr]
  assert.equal(modelsTabSrc.includes("grid-cols-[232px_1fr]"), false);
  assert.ok(modelsTabSrc.includes("@[600px]:grid-cols-[190px_minmax(0,1fr)]"));
  assert.ok(modelsTabSrc.includes('data-testid="models-provider-filter-input"'));

  // 2) ModelProviderEditor 具备容器查询、防撑宽 min-w-0、内部独立滚动与吸底按钮栏
  assert.ok(editorSrc.includes("@container"));
  assert.ok(editorSrc.includes("min-w-0"));
  assert.ok(editorSrc.includes("overflow-y-auto"));
  assert.ok(editorSrc.includes('data-testid="models-test-connection-btn"'));
  assert.ok(editorSrc.includes('data-testid="models-save-provider-btn"'));
  assert.match(editorSrc, /grid-cols-\[minmax\(0,2fr\)_minmax\(0,3fr\)_auto\]/);

  // 3) EquaxisSelect 触发器具备 min-w-0 max-w-full 防止下拉文本撑宽网格列
  assert.match(selectSrc, /inline-flex\s+min-w-0\s+max-w-full/);

  // 4) SettingsModal 右侧主滚动容器具备 min-w-0 并适当放宽最大宽度
  assert.match(modalSrc, /min-h-0\s+min-w-0\s+flex-1\s+overflow-y-auto/);
  assert.ok(modalSrc.includes("max-w-[1180px]"));
});

test("全设置页与 Swarm/Eval 同类防横向溢出与滚动复位守卫", async () => {
  const readRenderer = (...parts) =>
    fs.readFileSync(path.join(desktopRoot, "src", "renderer", ...parts), "utf8");

  const modalSrc = readRenderer("components", "SettingsModal.tsx");
  const skillsTabSrc = readRenderer("components", "settings", "customize", "SkillsTab.tsx");
  const hookRuleFormSrc = readRenderer("components", "settings", "hooks", "HookRuleForm.tsx");
  const hooksJsonSrc = readRenderer("components", "settings", "hooks", "HooksJsonDrawer.tsx");
  const browserTabSrc = readRenderer("components", "settings", "BrowserTab.tsx");
  const voiceSrc = readRenderer("components", "settings", "VoiceSettingsSection.tsx");
  const projectsSrc = readRenderer("components", "settings", "ProjectsAndSessionsTabs.tsx");
  const extRootsSrc = readRenderer("components", "settings", "ProjectExternalRootsSection.tsx");
  const devTabSrc = readRenderer("components", "settings", "system", "DeveloperTab.tsx");
  const sshTabSrc = readRenderer("components", "settings", "system", "SshRemoteTab.tsx");
  const codeTabSrc = readRenderer("components", "settings", "preferences", "CodeTab.tsx");
  const notifTabSrc = readRenderer("components", "settings", "NotificationsTab.tsx");
  const taskTreeSrc = readRenderer("components", "swarm", "SwarmTaskTreeView.tsx");
  const rosterSrc = readRenderer("components", "swarm", "SwarmRosterList.tsx");
  const boardSrc = readRenderer("components", "swarm", "SwarmBoardFeed.tsx");
  const evalSrc = readRenderer("components", "models", "ModelEvalWorkbench.tsx");

  // 1) SettingsModal 滚动容器带 @container、侧栏自适应且切换 Tab/Project 复位滚动条
  assert.ok(modalSrc.includes("rightPanelRef"));
  assert.match(modalSrc, /rightPanelRef\.current\?\.scrollTo\(\{\s*top:\s*0\s*\}\)/);
  assert.ok(modalSrc.includes("@container min-h-0 min-w-0 flex-1 overflow-y-auto"));
  assert.ok(modalSrc.includes("w-[172px] shrink-0"));
  assert.ok(modalSrc.includes("md:w-[208px] lg:w-[228px] xl:w-[248px]"));

  // 2) SettingsPrimitives SSR 真实渲染验证换行、最大宽度限制及分段控件横向溢出保护
  const ui = await loadUiModule();
  const primitivesHtml = renderToStaticMarkup(
    React.createElement(
      ui.SettingSection,
      { title: "长段落标题测试", description: "verylongunbrokendomainsegment.example.com" },
      React.createElement(ui.SettingRow, {
        title: "长条目",
        description: "verylongdescriptionpath",
        control: React.createElement(ui.SegmentedControl, {
          value: "a",
          onChange: () => {},
          options: [
            { value: "a", label: "选项一" },
            { value: "b", label: "选项二" }
          ]
        })
      })
    )
  );
  assert.ok(primitivesHtml.includes("break-words"));
  assert.ok(primitivesHtml.includes("flex flex-wrap items-center justify-between"));
  assert.ok(primitivesHtml.includes("flex-[1_1_192px]"));
  assert.ok(primitivesHtml.includes("@[600px]:max-w-[68%]"));
  assert.ok(primitivesHtml.includes("max-w-full overflow-x-auto"));
  assert.ok(primitivesHtml.includes("shrink-0"));
  assert.ok(primitivesHtml.includes("whitespace-nowrap"));

  // 3) 消除硬定高/大 min-w 撑爆与 sm:* 窄侧栏错配，统一接入 @container 响应断点
  assert.ok(skillsTabSrc.includes("@[680px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"));
  assert.ok(hookRuleFormSrc.includes("@container"));
  assert.ok(hookRuleFormSrc.includes("@[540px]:grid-cols-2 @[760px]:grid-cols-3"));
  assert.ok(hooksJsonSrc.includes("@[680px]:grid-cols-2"));
  assert.equal(browserTabSrc.includes("min-w-[260px]"), false);
  assert.ok(browserTabSrc.includes("break-all"));
  assert.equal(voiceSrc.includes('className="min-w-[230px]"'), false);
  assert.ok(voiceSrc.includes("w-full min-w-0 max-w-full sm:w-[230px]"));
  assert.equal(projectsSrc.includes('className="min-w-[220px]"'), false);
  assert.ok(projectsSrc.includes("@[520px]:grid-cols-[minmax(0,168px)_minmax(0,1fr)_auto]"));
  assert.ok(projectsSrc.includes("max-w-full truncate sm:max-w-[340px]"));
  assert.ok(extRootsSrc.includes("h-8 min-w-0 flex-1"));
  assert.ok(devTabSrc.includes("@[560px]:grid-cols-2"));
  assert.ok(sshTabSrc.includes("min-w-0 flex-1"));
  assert.ok(codeTabSrc.includes("@[580px]:grid-cols-2"));
  assert.ok(notifTabSrc.includes("@[540px]:grid-cols-2"));

  // 4) Swarm / Eval 同类防裁切与网格收缩约束
  assert.ok(taskTreeSrc.includes("min-w-[440px] space-y-2"));
  assert.ok(rosterSrc.includes('data-testid="swarm-roster-list" className="min-w-0 space-y-2"'));
  assert.ok(boardSrc.includes("min-h-[260px] min-w-0 flex-col"));
  assert.ok(evalSrc.includes("@[640px]:grid-cols-2"));
  assert.ok(evalSrc.includes("break-words"));
});

test("listDesktopSkills 真实解析 YAML description: >- 与 | 块标量而非保留字面量 >-", async () => {
  const skillsOutfile = path.join(cacheDir, "main-skills-bundle.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "settings", "skills.ts")],
    outfile: skillsOutfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    packages: "external",
    logLevel: "silent"
  });
  const skillsMod = await import(pathToFileURL(skillsOutfile).href);

  const tmpProject = fs.mkdtempSync(path.join(cacheDir, "skills-project-"));
  const tmpUserDir = fs.mkdtempSync(path.join(cacheDir, "skills-user-"));
  try {
    const foldedSkillDir = path.join(tmpProject, ".pi", "skills", "test-catalog");
    fs.mkdirSync(foldedSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(foldedSkillDir, "SKILL.md"),
      [
        "---",
        "name: test-catalog",
        "description: >-",
        "  Systematic testing, coverage auditing,",
        "  and mutation verification.",
        "triggers: >-",
        "  test-catalog, coverage,",
        "  mutation",
        "category: quality",
        "---",
        "# Body",
        "Run doctor."
      ].join("\n"),
      "utf8"
    );

    const literalSkillDir = path.join(tmpUserDir, "literal-skill");
    fs.mkdirSync(literalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(literalSkillDir, "SKILL.md"),
      [
        "---",
        "name: literal-skill",
        "description: |",
        "  Line A",
        "  Line B",
        "---",
        "# Literal Body"
      ].join("\n"),
      "utf8"
    );

    const listed = await skillsMod.listDesktopSkills(tmpProject, undefined, tmpUserDir);
    const catalog = listed.find((s) => s.name === "test-catalog");
    assert.ok(catalog);
    assert.equal(catalog.description, "Systematic testing, coverage auditing, and mutation verification.");
    assert.deepEqual(catalog.triggers, ["test-catalog", "coverage", "mutation"]);
    assert.equal(catalog.category, "quality");

    const lit = listed.find((s) => s.name === "literal-skill");
    assert.ok(lit);
    assert.equal(lit.description, "Line A\nLine B");
  } finally {
    fs.rmSync(tmpProject, { recursive: true, force: true });
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
  }
});
