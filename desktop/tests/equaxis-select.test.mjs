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

test("select-utils 支持平铺/分组归一化、关键字过滤、禁用项跳过及视口防裁剪翻转", async (t) => {
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const { utilsMod, compMod } = await loadSelectModules();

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
