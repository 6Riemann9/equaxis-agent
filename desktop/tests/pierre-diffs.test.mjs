import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const desktopRoot = path.resolve(import.meta.dirname, "..");

async function loadPierreModules() {
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-pierre-test-"));
  const outFile = path.join(tmpDir, "pierre-bundle.mjs");
  await esbuild({
    stdin: {
      contents: [
        'export * from "./src/renderer/components/changes/pierre-diff-adapter.ts";',
        'export * from "./src/renderer/components/changes/pierre-theme.ts";',
        'export { bundledLanguages } from "./src/renderer/lib/pierre-shiki-langs.ts";'
      ].join("\n"),
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    alias: {
      "@shared": path.join(desktopRoot, "src", "shared")
    }
  });
  return {
    mod: await import(pathToFileURL(outFile).href),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test("@pierre/diffs 适配层正确转换 Hunk 为 FileDiffMetadata 并保留原始行号与状态", async () => {
  const { mod, cleanup } = await loadPierreModules();
  try {
    const hunk = {
      rawHunkIndex: 2,
      header: "@@ -10,3 +10,4 @@",
      oldStart: 10,
      oldLines: 3,
      newStart: 10,
      newLines: 4,
      lines: [
        { type: "context", oldLine: 10, newLine: 10, content: "const a = 1;" },
        { type: "del", oldLine: 11, newLine: null, content: "const b = 2;" },
        { type: "add", oldLine: null, newLine: 11, content: "const b = 20;" },
        { type: "add", oldLine: null, newLine: 12, content: "const c = 30;" },
        { type: "context", oldLine: 12, newLine: 13, content: "export { a, b };" }
      ]
    };

    const patch = mod.buildHunkPatchText("src/calc.ts", hunk, "modified");
    assert.match(patch, /^diff --git a\/src\/calc\.ts b\/src\/calc\.ts/m);
    assert.match(patch, /^@@ -10,3 \+10,4 @@/m);

    const meta = mod.buildPierreHunkMetadata("src/calc.ts", hunk, "modified");
    assert.ok(meta, "应成功解析为 FileDiffMetadata");
    assert.equal(meta.name, "src/calc.ts");
    assert.equal(meta.hunks.length, 1);
    assert.equal(meta.hunks[0].deletionStart, 10);
    assert.equal(meta.hunks[0].additionStart, 10);
    assert.ok(meta.cacheKey?.startsWith("src/calc.ts::modified::2::"));

    // 新增文件与删除文件边界
    const addedPatch = mod.buildHunkPatchText(
      "src/new-file.ts",
      {
        rawHunkIndex: 0,
        header: "@@ -0,0 +1,1 @@",
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        lines: [{ type: "add", oldLine: null, newLine: 1, content: "export const ok = true;" }]
      },
      "added"
    );
    assert.match(addedPatch, /^--- \/dev\/null/m);
    assert.match(addedPatch, /^\+\+\+ b\/src\/new-file\.ts/m);
    assert.ok(mod.buildPierreHunkMetadata("src/new-file.ts", {
      rawHunkIndex: 0,
      header: "@@ -0,0 +1,1 @@",
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: [{ type: "add", oldLine: null, newLine: 1, content: "export const ok = true;" }]
    }, "added"));

    // 空 Hunk 返回 null
    assert.equal(
      mod.buildPierreHunkMetadata(
        "src/empty.ts",
        { rawHunkIndex: 0, header: "@@ -1,0 +1,0 @@", oldStart: 1, oldLines: 0, newStart: 1, newLines: 0, lines: [] },
        "modified"
      ),
      null
    );
  } finally {
    cleanup();
  }
});

test("@pierre/diffs 行内批注映射、去重、代码摘录、有界 Worker 池与三主题注册", async () => {
  const { mod, cleanup } = await loadPierreModules();
  try {
    const hunk = {
      rawHunkIndex: 0,
      header: "@@ -1,2 +1,3 @@",
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, content: "const x = 1;" },
        { type: "del", oldLine: 2, newLine: null, content: "const oldVal = 2;" },
        { type: "add", oldLine: null, newLine: 2, content: "const newVal = 3;" }
      ]
    };

    const annotations = mod.collectHunkAnnotations(
      "src/app.ts",
      hunk,
      [
        { id: "c1", filePath: "src/app.ts", side: "old", line: 2, body: "why remove", codeSnippet: "", createdAt: 1 },
        { id: "c2", filePath: "src/app.ts", side: "old", line: 2, body: "second comment same line", codeSnippet: "", createdAt: 2 },
        { id: "c3", filePath: "src/other.ts", side: "new", line: 2, body: "other file", codeSnippet: "", createdAt: 3 },
        { id: "c4", filePath: "src/app.ts", side: "new", line: 99, body: "outside hunk", codeSnippet: "", createdAt: 4 }
      ],
      { filePath: "src/app.ts", side: "new", line: 1, codeSnippet: "const x = 1;" }
    );

    assert.equal(annotations.length, 2);
    assert.deepEqual(annotations[0], {
      side: "deletions",
      lineNumber: 2,
      metadata: { side: "old", line: 2 }
    });
    assert.deepEqual(annotations[1], {
      side: "additions",
      lineNumber: 1,
      metadata: { side: "new", line: 1 }
    });

    assert.equal(mod.findHunkLineContent(hunk, "old", 2), "const oldVal = 2;");
    assert.equal(mod.findHunkLineContent(hunk, "new", 2), "const newVal = 3;");
    assert.equal(mod.findHunkLineContent(hunk, "new", 999), "");

    // Worker 池严格有界 1..2
    assert.equal(mod.resolvePierreWorkerPoolSize(1), 1);
    assert.equal(mod.resolvePierreWorkerPoolSize(2), 1);
    assert.equal(mod.resolvePierreWorkerPoolSize(4), 2);
    assert.equal(mod.resolvePierreWorkerPoolSize(32), 2);
    assert.equal(mod.resolvePierreWorkerPoolSize(undefined), 1);

    // 三品牌主题幂等注册与明暗/色板对齐
    mod.ensureEquaxisPierreThemesRegistered();
    mod.ensureEquaxisPierreThemesRegistered();
    const obs = mod.resolveEquaxisPierreTheme("obsidian");
    const cel = mod.resolveEquaxisPierreTheme("celadon");
    const ate = mod.resolveEquaxisPierreTheme("atelier");
    assert.equal(obs.themeName, "equaxis-obsidian");
    assert.equal(obs.themeType, "dark");
    assert.match(obs.unsafeCSS, /#181C1C/);
    assert.equal(cel.themeName, "equaxis-celadon");
    assert.equal(cel.themeType, "light");
    assert.match(cel.unsafeCSS, /#F2F7F9/);
    assert.equal(ate.themeName, "equaxis-atelier");
    assert.equal(ate.themeType, "light");
    assert.match(ate.unsafeCSS, /#F7F5EF/);

    // 精简语言表覆盖主流语言
    for (const lang of ["ts", "tsx", "javascript", "rust", "python", "cpp", "go", "json", "yaml", "sql"]) {
      assert.equal(typeof mod.bundledLanguages[lang], "function", `missing lang loader: ${lang}`);
    }
  } finally {
    cleanup();
  }
});

test("computeHunkContentHash 与 cacheKey 覆盖全量行内容，头尾相同但中间行同长改写不发生缓存碰撞", async () => {
  const { mod, cleanup } = await loadPierreModules();
  try {
    const baseLines = [
      { type: "context", oldLine: 1, newLine: 1, content: "const header1 = 'same-prefix-line-1';" },
      { type: "context", oldLine: 2, newLine: 2, content: "const header2 = 'same-prefix-line-2';" },
      { type: "context", oldLine: 3, newLine: 3, content: "const header3 = 'same-prefix-line-3';" },
      { type: "del", oldLine: 4, newLine: null, content: "const midOld = 1000;" },
      { type: "add", oldLine: null, newLine: 4, content: "const midVal = 1001;" },
      { type: "context", oldLine: 5, newLine: 5, content: "const tail1 = 'same-suffix-line-1';" }
    ];
    const mutatedLines = baseLines.map((line, idx) =>
      idx === 4 ? { ...line, content: "const midVal = 1002;" } : line
    );

    const hunkA = {
      rawHunkIndex: 0,
      header: "@@ -1,5 +1,5 @@",
      oldStart: 1,
      oldLines: 5,
      newStart: 1,
      newLines: 5,
      lines: baseLines
    };
    const hunkB = { ...hunkA, lines: mutatedLines };

    const hashA = mod.computeHunkContentHash(hunkA);
    const hashB = mod.computeHunkContentHash(hunkB);
    assert.notEqual(hashA, hashB, "中间行同长改动 1 字符必须产生不同内容哈希");

    const metaA = mod.buildPierreHunkMetadata("src/service.ts", hunkA, "modified");
    const metaB = mod.buildPierreHunkMetadata("src/service.ts", hunkB, "modified");
    assert.ok(metaA && metaB);
    assert.notEqual(metaA.cacheKey, metaB.cacheKey, "cacheKey 必须区分仅中间行变化的同长 hunk");
  } finally {
    cleanup();
  }
});
