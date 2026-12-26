import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheDir = fs.mkdtempSync(
  path.join(desktopRoot, "node_modules", ".cache", `equaxis-select-test-${process.pid}-`)
);

async function loadSelectModules() {
  const result = await build({
    entryPoints: {
      selectUtils: path.join(desktopRoot, "src", "renderer", "lib", "select-utils.ts"),
      fontCatalog: path.join(desktopRoot, "src", "renderer", "lib", "font-catalog.ts"),
      fontStacks: path.join(desktopRoot, "src", "renderer", "lib", "font-stacks.ts"),
      EquaxisSelect: path.join(desktopRoot, "src", "renderer", "components", "ui", "EquaxisSelect.tsx")
    },
    outdir: cacheDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    jsx: "automatic",
    external: ["react", "react-dom", "lucide-react"],
    logLevel: "silent"
  });
  assert.equal(result.errors.length, 0);
  const utilsMod = await import(pathToFileURL(path.join(cacheDir, "selectUtils.mjs")).href);
  const compMod = await import(pathToFileURL(path.join(cacheDir, "EquaxisSelect.mjs")).href);
  return { utilsMod, compMod };
}

test.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
const { utilsMod, compMod } = await loadSelectModules();

test("本机字体按家族合并、过滤符号字体、兼容双语搜索与窄窗口", async () => {
  const { collectFontFamilies } = await import(pathToFileURL(path.join(cacheDir, "fontCatalog.mjs")).href);
  const { buildTextFontStack } = await import(pathToFileURL(path.join(cacheDir, "fontStacks.mjs")).href);
  const families = collectFontFamilies([
    { family: "DengXian", fullName: "等线 Bold", postscriptName: "DengXian-Bold" },
    { family: "DengXian", fullName: "等线", postscriptName: "DengXian" },
    { family: "Wingdings", fullName: "Wingdings", postscriptName: "Wingdings" },
    { family: "JetBrains Mono", fullName: "JetBrains Mono", postscriptName: "JetBrainsMono" }
  ]);
  assert.deepEqual(families.map((f) => [f.family, f.group]), [["DengXian", "chinese"], ["JetBrains Mono", "mono"]]);
  const fontOptions = utilsMod.normalizeSelectSections(families.map((f) => ({
    label: f.zhName ?? f.family, value: "local:" + f.family, keywords: f.keywords
  })));
  for (const name of ["等线", "dengxian", "DengXian-Bold"]) {
    assert.equal(utilsMod.filterSelectSections(fontOptions, name)[0].options[0].value, "local:DengXian");
  }
  assert.equal(buildTextFontStack("local:MiSans"), '"MiSans", var(--font-desktop-sans)');
  assert.equal(buildTextFontStack('local:Arial"; color:red'), buildTextFontStack("sans"));
  const narrowMenu = utilsMod.computeDropdownPlacement(
    { top: 250, bottom: 282, left: 54, right: 290, width: 236, height: 32 },
    { width: 320, height: 500 }, 396, 6, 10, 356
  );
  assert.equal(narrowMenu.placement, "top");
  assert.equal(narrowMenu.minWidth, 300);
  assert.equal(narrowMenu.left, 10);
});

test("下拉框按值跟踪异步加载后的选项，搜索优先精确匹配并保留键盘选择", () => {
  const { resolveSelectActiveIndex } = utilsMod;
  const selected = { value: "local:SimSun", label: "宋体" };
  const options = [
    { value: "local:STSong", label: "华文宋体" },
    { value: "local:Source Han Serif SC", label: "思源宋体" },
    selected
  ];
  assert.equal(resolveSelectActiveIndex([selected], selected.value, ""), 0);
  assert.equal(resolveSelectActiveIndex(options, selected.value, ""), 2);
  assert.equal(resolveSelectActiveIndex(options, null, " 宋体 "), 2);
  assert.equal(resolveSelectActiveIndex(options, options[1].value, "宋体"), 1);
  assert.equal(resolveSelectActiveIndex([{ ...selected, disabled: true }, options[0]], null, "宋体"), 1);
  assert.equal(resolveSelectActiveIndex([], null, "宋体"), -1);
});

test("select-utils 支持平铺/分组归一化、关键字过滤、禁用项跳过及视口防裁剪翻转", () => {
  const sections = utilsMod.normalizeSelectSections(
    [{ value: "", label: "跟随默认模型" }],
    [
      {
        label: "anthropic",
        options: [
          { value: "anthropic/claude-sonnet", label: "Claude Sonnet", description: "主力模型" },
          { value: "anthropic/claude-legacy", label: "Claude Legacy", disabled: true }
        ]
      },
      {
        label: "openai",
        options: [{ value: "openai/gpt-5", label: "GPT-5" }]
      }
    ]
  );

  const flat = utilsMod.flattenSelectSections(sections);
  assert.equal(flat.length, 4);

  // 搜索可匹配组名、描述与标签
  const hitByGroup = utilsMod.filterSelectSections(sections, "openai");
  const groupedModels = [{
    groupLabel: "Magpie",
    options: [
      { value: "auto/glm-5.3-flash", label: "GLM-5.3 Flash" },
      { value: "auto/glm-5.3", label: "GLM-5.3" }
    ]
  }];
  assert.deepEqual(utilsMod.filterSelectSections(groupedModels, " GLM 5.3 FLASH   magpie "),
    [{ groupLabel: "Magpie", options: [groupedModels[0].options[0]] }]);
  assert.deepEqual(utilsMod.filterSelectSections(groupedModels, "glm unrelated"), []);
  assert.equal(hitByGroup.length, 1);
  assert.equal(hitByGroup[0].options[0].value, "openai/gpt-5");

  const hitByDesc = utilsMod.filterSelectSections(sections, "主力");
  assert.equal(hitByDesc.length, 1);
  assert.equal(hitByDesc[0].options[0].value, "anthropic/claude-sonnet");

  // 键盘步进必须自动跳过 disabled 项
  assert.equal(utilsMod.stepEnabledOptionIndex(flat, 1, 1), 3);
  assert.equal(utilsMod.stepEnabledOptionIndex(flat, 3, -1), 1);
  assert.equal(utilsMod.stepEnabledOptionIndex(flat, 0, -1), 3);
  assert.equal(utilsMod.stepEnabledOptionIndex(flat, -1, "first"), 0);
  assert.equal(utilsMod.stepEnabledOptionIndex(flat, -1, "last"), 3);

  // 触发器位于视口底部且下方空间不足时自动向上翻转展开
  const upPlacement = utilsMod.computeDropdownPlacement(
    { top: 680, bottom: 712, left: 900, right: 1100, width: 200, height: 32 },
    { width: 1200, height: 740 }
  );
  assert.equal(upPlacement.placement, "top");
  assert.ok(upPlacement.left <= 990);

  // 紧凑缩放视口（如 1024x680 @ 125% 或矮面板）下，maxHeight 绝不可超过实际可用视口空间导致搜索栏被顶出屏幕
  const tightUp = utilsMod.computeDropdownPlacement(
    { top: 108, bottom: 140, left: 40, right: 260, width: 220, height: 32 },
    { width: 800, height: 220 }
  );
  assert.equal(tightUp.placement, "top");
  assert.ok(tightUp.top - tightUp.maxHeight >= 10, `向上展开顶部越界: top=${tightUp.top}, maxHeight=${tightUp.maxHeight}`);

  const tightDown = utilsMod.computeDropdownPlacement(
    { top: 76, bottom: 108, left: 40, right: 260, width: 220, height: 32 },
    { width: 800, height: 220 }
  );
  assert.equal(tightDown.placement, "bottom");
  assert.ok(tightDown.top + tightDown.maxHeight <= 220 - 10, `向下展开底部越界: top=${tightDown.top}, maxHeight=${tightDown.maxHeight}`);

  // 极端视口边界：可用空间为 0、触发器滚出视口下方/上方时，top 与 [top, top±maxHeight] 均严格留在 [edgePadding, viewport.height - edgePadding]
  const zeroSpace = utilsMod.computeDropdownPlacement(
    { top: 10, bottom: 40, left: 20, right: 220, width: 200, height: 30 },
    { width: 800, height: 48 }
  );
  assert.ok(zeroSpace.top >= 10 && zeroSpace.top <= 38, `zeroSpace top 越界: ${JSON.stringify(zeroSpace)}`);
  assert.ok(
    zeroSpace.placement === "top"
      ? zeroSpace.top - zeroSpace.maxHeight >= 10
      : zeroSpace.top + zeroSpace.maxHeight <= 38,
    `zeroSpace 面板超出视口: ${JSON.stringify(zeroSpace)}`
  );

  const scrolledBelow = utilsMod.computeDropdownPlacement(
    { top: 620, bottom: 650, left: 20, right: 220, width: 200, height: 30 },
    { width: 800, height: 600 }
  );
  assert.equal(scrolledBelow.placement, "top");
  assert.ok(scrolledBelow.top >= 10 && scrolledBelow.top <= 590, `scrolledBelow top 越界: ${JSON.stringify(scrolledBelow)}`);
  assert.ok(scrolledBelow.top - scrolledBelow.maxHeight >= 10, `scrolledBelow 面板顶越界: ${JSON.stringify(scrolledBelow)}`);

  const scrolledAbove = utilsMod.computeDropdownPlacement(
    { top: -50, bottom: -20, left: 20, right: 220, width: 200, height: 30 },
    { width: 800, height: 600 }
  );
  assert.equal(scrolledAbove.placement, "bottom");
  assert.ok(scrolledAbove.top >= 10 && scrolledAbove.top <= 590, `scrolledAbove top 越界: ${JSON.stringify(scrolledAbove)}`);
  assert.ok(scrolledAbove.top + scrolledAbove.maxHeight <= 590, `scrolledAbove 面板底越界: ${JSON.stringify(scrolledAbove)}`);

  // Portal 外层容器必须始终受 placement.maxHeight 约束，内部选项区用 flex-1 min-h-0 滚动，避免搜索栏额外撑破视口
  const selectSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ui", "EquaxisSelect.tsx"),
    "utf8"
  );
  assert.match(selectSrc, /maxHeight:\s*`\$\{placement\.maxHeight\}px`|maxHeight:\s*placement\.maxHeight,/);
  assert.doesNotMatch(selectSrc, /maxHeight:\s*menuWidth\s*\?\s*placement\.maxHeight\s*:\s*undefined/);
  assert.match(selectSrc, /min-h-0 flex-1 overflow-y-auto overscroll-contain/);

  // SSR 环境渲染无 DOM 时安全渲染 combobox 触发器
  const html = renderToStaticMarkup(
    React.createElement(compMod.EquaxisSelect, {
      value: "openai/gpt-5",
      options: [{ value: "openai/gpt-5", label: "GPT-5" }],
      dataTestId: "sample-select",
      onChange: () => undefined
    })
  );
  assert.match(html, /role="combobox"/);
  assert.match(html, /data-testid="sample-select"/);
  assert.match(html, /GPT-5/);
});

test("渲染器组件目录下已零残留原生 <select 元素", () => {
  const componentsDir = path.join(desktopRoot, "src", "renderer", "components");
  const nativeSelectFiles = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const src = fs.readFileSync(fullPath, "utf8");
        if (/<select[\s>]/m.test(src)) {
          nativeSelectFiles.push(path.relative(desktopRoot, fullPath));
        }
      }
    }
  }

  walk(componentsDir);
  assert.deepEqual(nativeSelectFiles, []);
});
