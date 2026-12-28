import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const desktopRoot = path.resolve(import.meta.dirname, "..");

async function loadCm6Modules() {
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-cm6-test-"));
  const outFile = path.join(tmpDir, "cm6-bundle.mjs");
  await esbuild({
    stdin: {
      contents: [
        'export { EditorState, Compartment } from "@codemirror/state";',
        'export { resolveCm6LanguageKey, loadCm6LanguageExtension } from "./src/renderer/components/files/cm6-languages.ts";',
        'export { getCm6BrandThemeExtension } from "./src/renderer/components/files/cm6-theme.ts";'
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

test("CM6 语言解析与按需懒加载覆盖主流扩展名且未知类型安全降级", async () => {
  const { mod, cleanup } = await loadCm6Modules();
  try {
    assert.equal(mod.resolveCm6LanguageKey("src/app.tsx"), "tsx");
    assert.equal(mod.resolveCm6LanguageKey("src/lib/util.ts"), "typescript");
    assert.equal(mod.resolveCm6LanguageKey("scripts/run.mjs"), "javascript");
    assert.equal(mod.resolveCm6LanguageKey("crates/main.rs"), "rust");
    assert.equal(mod.resolveCm6LanguageKey("include/solver.hpp"), "cpp");
    assert.equal(mod.resolveCm6LanguageKey("docs/README.md"), "markdown");
    assert.equal(mod.resolveCm6LanguageKey("config/app.yaml"), "yaml");
    assert.equal(mod.resolveCm6LanguageKey("db/schema.sql"), "sql");
    assert.equal(mod.resolveCm6LanguageKey("Makefile"), null);
    assert.equal(mod.resolveCm6LanguageKey(".env"), null);
    assert.equal(mod.resolveCm6LanguageKey("notes.txt"), null);

    // 真实加载 TypeScript、Rust 与 JSON 语言扩展并构建真实 EditorState
    const [tsExt, rsExt, jsonExt, plainExt] = await Promise.all([
      mod.loadCm6LanguageExtension("src/index.ts"),
      mod.loadCm6LanguageExtension("src/lib.rs"),
      mod.loadCm6LanguageExtension("package.json"),
      mod.loadCm6LanguageExtension("notes.txt")
    ]);
    assert.ok(tsExt && !Array.isArray(tsExt));
    assert.ok(rsExt && !Array.isArray(rsExt));
    assert.ok(jsonExt && !Array.isArray(jsonExt));
    assert.deepEqual(plainExt, []);

    const state = mod.EditorState.create({
      doc: "export const answer: number = 42;\n",
      extensions: [tsExt]
    });
    assert.equal(state.doc.lines, 2);
    assert.equal(state.doc.line(1).text, "export const answer: number = 42;");
  } finally {
    cleanup();
  }
});

test("CM6 三套品牌主题扩展与 Compartment 动态热切换（主题/Tab/只读）无状态损毁", async () => {
  const { mod, cleanup } = await loadCm6Modules();
  try {
    const themeComp = new mod.Compartment();
    const tabComp = new mod.Compartment();
    const roComp = new mod.Compartment();

    let state = mod.EditorState.create({
      doc: "line1\nline2\nline3",
      extensions: [
        themeComp.of(mod.getCm6BrandThemeExtension("obsidian")),
        tabComp.of(mod.EditorState.tabSize.of(2)),
        roComp.of(mod.EditorState.readOnly.of(false))
      ]
    });
    assert.equal(state.tabSize, 2);
    assert.equal(state.readOnly, false);

    // 热切至 celadon + tabSize 4 + 只读，文本与行数完整保持
    const tr = state.update({
      effects: [
        themeComp.reconfigure(mod.getCm6BrandThemeExtension("celadon")),
        tabComp.reconfigure(mod.EditorState.tabSize.of(4)),
        roComp.reconfigure(mod.EditorState.readOnly.of(true))
      ]
    });
    state = tr.state;
    assert.equal(state.tabSize, 4);
    assert.equal(state.readOnly, true);
    assert.equal(state.doc.toString(), "line1\nline2\nline3");

    // 再切至 atelier 并验证三主题扩展均被缓存复用
    assert.strictEqual(
      mod.getCm6BrandThemeExtension("atelier"),
      mod.getCm6BrandThemeExtension("atelier")
    );
    const tr2 = state.update({
      effects: themeComp.reconfigure(mod.getCm6BrandThemeExtension("atelier"))
    });
    assert.equal(tr2.state.doc.lines, 3);
  } finally {
    cleanup();
  }
});

test("Bug 1: EquaxisCodeEditor 外部值同步使用 Annotation 跳过脏标记，Controller 覆盖 auto-save/reload/forceOverwrite/external reset", async () => {
  const editorSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "files", "EquaxisCodeEditor.tsx"),
    "utf8"
  );
  assert.match(editorSrc, /const externalDocSyncAnnotation = Annotation\.define<boolean>\(\);/);
  assert.match(editorSrc, /annotations:\s*externalDocSyncAnnotation\.of\(true\)/);
  assert.match(editorSrc, /const isExternalSync = update\.transactions\.some\(\(tr\) =>[\s\S]*externalDocSyncAnnotation/);
  assert.match(editorSrc, /if \(update\.docChanged && !isExternalSync && !callbacksRef\.current\.readOnly\)/);

  const ctrlSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "files", "useFilesEditorController.ts"),
    "utf8"
  );
  assert.match(ctrlSrc, /const runEditorSave = (?:useCallback\(\s*)?async \(targetPath: string[\s\S]*?cmEditorRef\.current\?\.flushDraft\(\);\s*const ok = await saveFileEditor\(targetPath,/);
  assert.match(ctrlSrc, /window\.setTimeout\(\(\) => void runEditorSave\(targetPath, \{ flashMs: 1200 \}\), 800\)/);
  assert.match(ctrlSrc, /setLocalDirtyPath\(\(cur\) => \(cur === targetPath \? null : cur\)\)/);
  assert.match(ctrlSrc, /const handleReloadFromDisk = async \(\) =>/);
  assert.match(ctrlSrc, /const handleForceOverwrite = async \(\) =>/);
  assert.match(ctrlSrc, /if \(currentRelPath && prev\.path === currentRelPath && prev\.dirty && !storeDirtyForCurrent\)/);

  const paneSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "FilesEditorPane.tsx"),
    "utf8"
  );
  assert.match(paneSrc, /onReloadFromDisk=\{\(\) => void ctrl\.handleReloadFromDisk\(\)\}/);
  assert.match(paneSrc, /onForceOverwrite=\{\(\) => void ctrl\.handleForceOverwrite\(\)\}/);

  // 真实 CM6 EditorState Annotation 行为校验
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-cm6-ann-"));
  const outFile = path.join(tmpDir, "ann-bundle.mjs");
  await esbuild({
    stdin: {
      contents: 'export { Annotation, EditorState } from "@codemirror/state";',
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external"
  });
  try {
    const { Annotation, EditorState } = await import(pathToFileURL(outFile).href);
    const extSync = Annotation.define();
    const state = EditorState.create({ doc: "dirty draft" });
    const syncedTr = state.update({
      changes: { from: 0, to: state.doc.length, insert: "disk content" },
      annotations: extSync.of(true)
    });
    assert.equal(syncedTr.docChanged, true);
    assert.equal(syncedTr.annotation(extSync), true);
    const userTr = syncedTr.state.update({
      changes: { from: 0, to: 4, insert: "edit" }
    });
    assert.equal(userTr.annotation(extSync), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
