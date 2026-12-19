import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-settings-declutter-${process.pid}-`));

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-settings-declutter-home-");
});

after(async () => {
  await suiteHome?.restore();
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: best-effort cleanup of process-local esbuild test cache
  }
});

let compiledPromise = null;
async function loadRendererMod() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const outFile = path.join(cacheDir, "settings-declutter-bundle.mjs");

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
            contents:
              "export class Terminal {} export class FitAddon {} export class WebglAddon {} export class SearchAddon {} export class WebLinksAddon {}",
            loader: "js"
          }));
        }
      };

      const res = await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/components/settings/settings-nav-config.ts";',
            'export { SettingsModal, SETTINGS_SEARCH_INDEX } from "./src/renderer/components/SettingsModal.tsx";',
            'export { CustomizeView } from "./src/renderer/components/CustomizeView.tsx";',
            'export { ConnectorsTab } from "./src/renderer/components/settings/customize/ConnectorsTab.tsx";',
            'export { SkillsTab } from "./src/renderer/components/settings/customize/SkillsTab.tsx";',
            'export { translate } from "./src/renderer/lib/i18n.ts";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: outFile,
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
          "react-markdown",
          "remark-gfm",
          "shiki",
          "@tanstack/react-virtual"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandWrapperPlugin, xtermStubPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outFile).href);
    })();
  }
  return compiledPromise;
}

function extractNavButtons(html) {
  const nav = html.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
  return [...nav.matchAll(/<button\b([^>]*)data-testid="settings-tab-([^"]+)"([^>]*)>/g)].map(
    ([full, before, id, afterAttrs]) => ({
      id,
      attrs: `${before} ${afterAttrs}`,
      active: /aria-current="page"/.test(full)
    })
  );
}

function extractPlainTextFromMarkup(markup) {
  let out = "";
  let inTag = false;
  for (let i = 0; i < markup.length; i += 1) {
    const ch = markup[i];
    if (ch === "<") {
      inTag = true;
      continue;
    }
    if (ch === ">") {
      inTag = false;
      continue;
    }
    if (!inTag) out += ch;
  }
  return out.trim();
}

function extractSubtabButtons(html) {
  return [...html.matchAll(/<button\b([^>]*)data-testid="settings-subtab-([^"]+)"([^>]*)>([\s\S]*?)<\/button>/g)].map(
    ([full, before, id, afterAttrs, inner]) => ({
      id,
      attrs: `${before} ${afterAttrs}`,
      pressed: /aria-pressed="true"/.test(full),
      text: extractPlainTextFromMarkup(inner)
    })
  );
}

test("Settings 导航配置收敛为 4 组 16 项主 Tab，无重复 ID 且彻底移除 cowork 死项", async () => {
  const mod = await loadRendererMod();
  const { SETTINGS_NAV_GROUPS, getSettingsSubSections } = mod;

  assert.equal(SETTINGS_NAV_GROUPS.length, 4, "左侧主导航必须收敛为 4 组");
  const allPrimaryIds = SETTINGS_NAV_GROUPS.flatMap((g) => g.items.map((item) => item.id));
  assert.equal(allPrimaryIds.length, 16, "左侧主导航必须收敛为 16 项（外加底部项目列表）");
  assert.equal(new Set(allPrimaryIds).size, 16, "所有主 Tab ID 必须唯一");
  assert.equal(allPrimaryIds.includes("cowork"), false, "已停用的 cowork 不得出现在导航分组");

  // 确认 4 个合并主 Tab 的默认首子分段即为其自身 ID（保障 1-click 直达高频项）
  assert.deepEqual(
    getSettingsSubSections("appearance").map((s) => s.id),
    ["appearance", "mascot"]
  );
  assert.deepEqual(
    getSettingsSubSections("storage").map((s) => s.id),
    ["storage", "unassigned", "import-export"]
  );
  assert.deepEqual(
    getSettingsSubSections("remote-control").map((s) => s.id),
    ["remote-control", "ssh"]
  );
  assert.deepEqual(
    getSettingsSubSections("system").map((s) => s.id),
    ["system", "developer", "hooks"]
  );

  // 确认全局子分段 ID 互不冲突
  const allSubIds = SETTINGS_NAV_GROUPS.flatMap((g) =>
    g.items.flatMap((item) => (item.subSections ?? []).map((s) => s.id))
  );
  assert.equal(new Set(allSubIds).size, allSubIds.length);
});

test("resolveSettingsTabTarget 100% 向后兼容全部历史路由、cowork 兜底及异常输入", async () => {
  const mod = await loadRendererMod();
  const { resolveSettingsTabTarget } = mod;

  const expectedMappings = [
    ["general", { primaryTab: "general", viewId: "general" }],
    ["appearance", { primaryTab: "appearance", subSection: "appearance", viewId: "appearance" }],
    ["mascot", { primaryTab: "appearance", subSection: "mascot", viewId: "mascot" }],
    ["notifications", { primaryTab: "notifications", viewId: "notifications" }],
    ["voice", { primaryTab: "voice", viewId: "voice" }],
    ["shortcuts", { primaryTab: "shortcuts", viewId: "shortcuts" }],
    ["models", { primaryTab: "models", viewId: "models" }],
    ["usage", { primaryTab: "usage", viewId: "usage" }],
    ["browser", { primaryTab: "browser", viewId: "browser" }],
    ["skills", { primaryTab: "skills", viewId: "skills" }],
    ["connectors", { primaryTab: "connectors", viewId: "connectors" }],
    ["plugins", { primaryTab: "plugins", viewId: "plugins" }],
    ["privacy", { primaryTab: "privacy", viewId: "privacy" }],
    ["storage", { primaryTab: "storage", subSection: "storage", viewId: "storage" }],
    ["unassigned", { primaryTab: "storage", subSection: "unassigned", viewId: "unassigned" }],
    ["import-export", { primaryTab: "storage", subSection: "import-export", viewId: "import-export" }],
    ["code", { primaryTab: "code", viewId: "code" }],
    ["remote-control", { primaryTab: "remote-control", subSection: "remote-control", viewId: "remote-control" }],
    ["ssh", { primaryTab: "remote-control", subSection: "ssh", viewId: "ssh" }],
    ["system", { primaryTab: "system", subSection: "system", viewId: "system" }],
    ["developer", { primaryTab: "system", subSection: "developer", viewId: "developer" }],
    ["hooks", { primaryTab: "system", subSection: "hooks", viewId: "hooks" }],
    ["projects", { primaryTab: "projects", viewId: "projects" }],
    ["cowork", { primaryTab: "general", viewId: "general" }]
  ];

  for (const [input, expected] of expectedMappings) {
    assert.deepEqual(
      resolveSettingsTabTarget(input),
      expected,
      `路由 ${input} 映射结果不符`
    );
  }

  // 异常输入防御（空串、空白、未知路由、非字符串均不抛错且回退 general）
  for (const bad of ["", "   ", "nonexistent-tab", null, undefined, 42, {}, []]) {
    assert.deepEqual(resolveSettingsTabTarget(bad), { primaryTab: "general", viewId: "general" });
  }
});

test("SettingsModal 搜索索引命中全部子分段并将计数准确聚合至父级主 Tab", async () => {
  const mod = await loadRendererMod();
  const {
    SETTINGS_SEARCH_INDEX,
    buildSettingsSearchEntries,
    filterSettingsSearchEntries,
    countSearchMatchesByPrimaryTab,
    translate
  } = mod;

  const indexed = buildSettingsSearchEntries(SETTINGS_SEARCH_INDEX, translate);
  assert.equal(indexed.length, SETTINGS_SEARCH_INDEX.length);

  // 搜索子分段词条：看板娘（appearance.mascot）
  const mascotHits = filterSettingsSearchEntries(indexed, "捧杯");
  assert.ok(mascotHits.some((h) => h.id === "mascot-behavior"));
  assert.equal(mascotHits[0].target.primaryTab, "appearance");
  assert.equal(mascotHits[0].target.subSection, "mascot");
  assert.equal(countSearchMatchesByPrimaryTab(mascotHits).appearance, mascotHits.length);

  // 搜索子分段词条：导入/导出（storage.import-export）
  const exportHits = filterSettingsSearchEntries(indexed, "导出 备份");
  assert.ok(exportHits.some((h) => h.id === "export" && h.target.primaryTab === "storage" && h.target.subSection === "import-export"));
  const importHits = filterSettingsSearchEntries(indexed, "导入 恢复");
  assert.ok(importHits.some((h) => h.id === "import" && h.target.primaryTab === "storage" && h.target.subSection === "import-export"));
  assert.deepEqual(filterSettingsSearchEntries(indexed, "nonexistent-keyword-xyz"), []);
  const ioHits = filterSettingsSearchEntries(indexed, "json");
  assert.ok(ioHits.some((h) => h.id === "export" && h.target.primaryTab === "storage" && h.target.subSection === "import-export"));
  assert.ok(ioHits.some((h) => h.id === "import" && h.target.primaryTab === "storage" && h.target.subSection === "import-export"));
  assert.ok((countSearchMatchesByPrimaryTab(ioHits).storage ?? 0) >= 2);

  // 搜索子分段词条：未归属会话（storage.unassigned）
  const unassignedHits = filterSettingsSearchEntries(indexed, "未归属");
  assert.ok(unassignedHits.some((h) => h.id === "unassigned-sessions"));
  assert.equal(unassignedHits[0].target.primaryTab, "storage");
  assert.equal(unassignedHits[0].target.subSection, "unassigned");

  // 搜索子分段词条：SSH（remote-control.ssh）
  const sshHits = filterSettingsSearchEntries(indexed, "ssh");
  assert.ok(sshHits.some((h) => h.id === "ssh-env" && h.target.primaryTab === "remote-control" && h.target.subSection === "ssh"));

  // 搜索子分段词条：Hooks 与 MCP（system.hooks & system.developer）
  const hookHits = filterSettingsSearchEntries(indexed, "hooks");
  assert.ok(hookHits.some((h) => h.id === "hooks-orchestrator" && h.target.primaryTab === "system" && h.target.subSection === "hooks"));
  const mcpHits = filterSettingsSearchEntries(indexed, "mcp");
  assert.ok(mcpHits.some((h) => h.id === "dev-mcp" && h.target.primaryTab === "system" && h.target.subSection === "developer"));

  // Windows 条件过滤项 sandbox-write 仅在 hasWindowsProject=true 时返回
  const nonWinSandbox = filterSettingsSearchEntries(indexed, "windows 写入", { hasWindowsProject: false });
  assert.equal(nonWinSandbox.some((h) => h.id === "sandbox-write"), false);
  const winSandbox = filterSettingsSearchEntries(indexed, "windows 写入", { hasWindowsProject: true });
  assert.equal(winSandbox.some((h) => h.id === "sandbox-write"), true);
});

test("SettingsModal 真实运行态：openSettingsAt 全部旧路由与子分段切换准确激活主 Tab、子分段与副标题", async (t) => {
  const mod = await loadRendererMod();
  const { SettingsModal, useDesktopStore, translate } = mod;
  const previous = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(previous, true));

  const cases = [
    {
      openArg: "import-export",
      expectedPrimary: "storage",
      expectedSubtabs: ["storage", "unassigned", "import-export"],
      expectedPressed: "import-export",
      expectedSubtitleKey: "sx.settings.sub.importExport"
    },
    {
      openArg: "unassigned",
      expectedPrimary: "storage",
      expectedSubtabs: ["storage", "unassigned", "import-export"],
      expectedPressed: "unassigned",
      expectedSubtitleKey: "sx.settings.sub.unassigned"
    },
    {
      openArg: "mascot",
      expectedPrimary: "appearance",
      expectedSubtabs: ["appearance", "mascot"],
      expectedPressed: "mascot",
      expectedSubtitleKey: "mascot.subtitle"
    },
    {
      openArg: "ssh",
      expectedPrimary: "remote-control",
      expectedSubtabs: ["remote-control", "ssh"],
      expectedPressed: "ssh",
      expectedSubtitleKey: "sx.settings.sub.ssh"
    },
    {
      openArg: "developer",
      expectedPrimary: "system",
      expectedSubtabs: ["system", "developer", "hooks"],
      expectedPressed: "developer",
      expectedSubtitleKey: "sx.settings.sub.developer"
    },
    {
      openArg: "hooks",
      expectedPrimary: "system",
      expectedSubtabs: ["system", "developer", "hooks"],
      expectedPressed: "hooks",
      expectedSubtitleKey: "sx.settings.sub.hooks"
    },
    {
      openArg: "system",
      expectedPrimary: "system",
      expectedSubtabs: ["system", "developer", "hooks"],
      expectedPressed: "system",
      expectedSubtitleKey: "sx.settings.sub.system"
    }
  ];

  useDesktopStore.setState({ locale: "zh", registeredProjects: [] });

  for (const c of cases) {
    useDesktopStore.getState().openSettingsAt(c.openArg);
    const html = renderToStaticMarkup(React.createElement(SettingsModal));

    const navBtns = extractNavButtons(html);
    assert.equal(navBtns.length, 17, `${c.openArg}: 16 primary tabs + 1 empty projects button`);
    const activeNavs = navBtns.filter((b) => b.active);
    assert.deepEqual(
      activeNavs.map((b) => b.id),
      [c.expectedPrimary],
      `${c.openArg} 应激活主 Tab ${c.expectedPrimary}`
    );

    const subBtns = extractSubtabButtons(html);
    assert.deepEqual(
      subBtns.map((b) => b.id),
      c.expectedSubtabs,
      `${c.openArg} 子分段列表应精确匹配`
    );
    assert.deepEqual(
      subBtns.filter((b) => b.pressed).map((b) => b.id),
      [c.expectedPressed],
      `${c.openArg} 应且仅应激活子分段 ${c.expectedPressed}`
    );
    assert.ok(
      html.includes(translate("zh", c.expectedSubtitleKey)),
      `${c.openArg} 副标题应匹配 ${c.expectedSubtitleKey}`
    );
  }

  // 验证已停用 cowork 路由与独立无子分段 Tab（如 models）不会渲染子分段栏且不崩溃
  for (const [arg, expectedPrimary] of [
    ["cowork", "general"],
    ["models", "models"],
    ["unknown-legacy-route", "general"]
  ]) {
    useDesktopStore.getState().openSettingsAt(arg);
    const html = renderToStaticMarkup(React.createElement(SettingsModal));
    const activeNavs = extractNavButtons(html).filter((b) => b.active);
    assert.deepEqual(activeNavs.map((b) => b.id), [expectedPrimary]);
    assert.equal(extractSubtabButtons(html).length, 0, `${arg} 不应渲染子分段栏`);
  }

  // 切换至英文语种验证子分段与分组标题双语渲染无漏翻
  useDesktopStore.setState({ locale: "en" });
  useDesktopStore.getState().openSettingsAt("import-export");
  const enHtml = renderToStaticMarkup(React.createElement(SettingsModal));
  const enSubtabs = extractSubtabButtons(enHtml);
  assert.deepEqual(
    enSubtabs.map((b) => b.text),
    ["Storage", "Session history", "Import &amp; export"]
  );
});

test("CustomizeView 瘦身去重：复用单一事实源 ConnectorsTab / SkillsTab，零重复状态与一致体验", async (t) => {
  const mod = await loadRendererMod();
  const { CustomizeView, ConnectorsTab, SkillsTab, useDesktopStore, translate } = mod;
  const previous = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(previous, true));

  // 1) CustomizeView 行数收敛且保持懒加载 ConnectorsTab / SkillsTab
  const customizeSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "CustomizeView.tsx"),
    "utf8"
  );
  const lineCount = customizeSrc.split(/\r?\n/).length;
  assert.ok(lineCount <= 220, `CustomizeView.tsx 应瘦身至 <= 220 行，实际 ${lineCount} 行`);
  assert.match(customizeSrc, /const\s+ConnectorsTab\s*=\s*React\.lazy\(/);
  assert.match(customizeSrc, /const\s+SkillsTab\s*=\s*React\.lazy\(/);

  // 2) CustomizeView 真实渲染顶栏（含完整扩展设置快捷跳转、观测跳转、刷新）与 3 个子标签
  useDesktopStore.setState({
    locale: "zh",
    cwd: "/tmp/demo-project",
    permissionMode: "default",
    slashCommands: [
      { name: "skill:audit", source: "skill", description: "Audit project security" },
      { name: "plan", source: "builtin", description: "Switch to plan mode" },
      { name: "review", source: "extension", description: "Run code review" }
    ]
  });

  const customizeHtml = renderToStaticMarkup(React.createElement(CustomizeView));
  assert.ok(customizeHtml.includes('data-testid="customize-open-plugins-settings"'));
  assert.ok(customizeHtml.includes(translate("zh", "sx.customize.openPluginsSettings")));
  assert.ok(customizeHtml.includes('data-testid="customize-connectors"'));
  assert.ok(customizeHtml.includes('data-testid="customize-skills"'));
  assert.ok(customizeHtml.includes('data-testid="customize-refine"'));
  assert.ok(customizeHtml.includes("Connectors (MCP)"));
  assert.ok(customizeHtml.includes("Skills &amp; Commands"));
  assert.ok(customizeHtml.includes("@container"));

  // 3) 单一事实源 ConnectorsTab：embedded=true 展示权限设置快捷跳转，embedded=false 省略，二者均完整包含 MCP Server 策略管理
  const embeddedConnHtml = renderToStaticMarkup(
    React.createElement(ConnectorsTab, { embedded: true })
  );
  const settingsConnHtml = renderToStaticMarkup(
    React.createElement(ConnectorsTab, { embedded: false })
  );
  assert.ok(embeddedConnHtml.includes('data-testid="connectors-open-permission-settings"'));
  assert.equal(settingsConnHtml.includes('data-testid="connectors-open-permission-settings"'), false);
  for (const html of [embeddedConnHtml, settingsConnHtml]) {
    assert.ok(html.includes('id="connectors-builtin"'));
    assert.ok(html.includes(translate("zh", "sx.connectors.addServerPlaceholder")));
    assert.ok(html.includes("MCP &amp; Protocol Tools Bridge"));
  }

  // 4) 单一事实源 SkillsTab：包含来源筛选计数、data-command-insert 与 data-command-execute「立即执行」
  const embeddedSkillsHtml = renderToStaticMarkup(
    React.createElement(SkillsTab, { embedded: true })
  );
  const settingsSkillsHtml = renderToStaticMarkup(
    React.createElement(SkillsTab, { embedded: false })
  );
  assert.ok(embeddedSkillsHtml.includes(translate("zh", "sx.customize.skillsFilterPlaceholder")));
  assert.ok(settingsSkillsHtml.includes(translate("zh", "sx.skills.searchPlaceholder")));

  for (const html of [embeddedSkillsHtml, settingsSkillsHtml]) {
    assert.ok(html.includes('id="skills-manage"'));
    assert.ok(html.includes('data-testid="skills-source-filter-all"'));
    assert.ok(html.includes('data-testid="skills-source-filter-skill"'));
    assert.ok(html.includes('data-testid="skills-source-filter-extension"'));
    assert.ok(html.includes('data-testid="skills-source-filter-builtin"'));
    assert.ok(html.includes('data-command-insert="skill:audit"'));
    assert.ok(html.includes('data-command-execute="skill:audit"'));
    assert.ok(html.includes('data-command-insert="plan"'));
    assert.ok(html.includes('data-command-execute="plan"'));
    assert.ok(html.includes('data-command-insert="review"'));
    assert.ok(html.includes('data-command-execute="review"'));
  }

  // 5) 空斜杠命令列表展示友好空态
  useDesktopStore.setState({ slashCommands: [] });
  const emptySkillsHtml = renderToStaticMarkup(React.createElement(SkillsTab, { embedded: true }));
  assert.ok(emptySkillsHtml.includes(translate("zh", "sx.customize.noMatchingCommands")));

  // 6) 点击插入斜杠命令真实状态流转：关闭设置弹窗、切回 sessions 并保留既有草稿
  useDesktopStore.setState({
    settingsOpen: true,
    settingsActiveTab: "skills",
    sidebarView: "customize",
    topMode: "code",
    composerDraft: "保留草稿",
    composerAttachments: []
  });
  useDesktopStore.getState().insertCommandInChat("skill:audit");
  const afterInsert = useDesktopStore.getState();
  assert.equal(afterInsert.settingsOpen, false);
  assert.equal(afterInsert.sidebarView, "sessions");
  assert.equal(afterInsert.composerDraft, "保留草稿");
  assert.deepEqual(
    afterInsert.composerAttachments.map((a) => a.name),
    ["skill:audit"]
  );
});
