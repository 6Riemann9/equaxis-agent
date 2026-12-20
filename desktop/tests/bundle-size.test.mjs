import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const rendererRoot = path.join(desktopRoot, "src", "renderer");

const MAX_ENTRY_GZIP_BYTES = 250 * 1024;
const MAX_SETTINGS_MODAL_RAW_BYTES = 120 * 1024;
const MAX_JS_CHUNKS = 80;
const MAX_INITIAL_JS_BYTES = 1_000_000;
const MAX_JS_FILE_BYTES = 500_000;
const tempBuildDirs = [];

after(() => {
  for (const dir of tempBuildDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: 清理临时构建目录失败时静默忽略
    }
  }
});

function readRendererSource(relPath) {
  return fs.readFileSync(path.join(rendererRoot, relPath), "utf8");
}

// Always measure the working tree by default. CI may set EQUAXIS_BUNDLE_DIST_DIR
// within the same job right after `npm run build` to reuse the fresh dist/renderer
// without paying for a second Vite build.
function resolveExistingRendererDistDir() {
  const raw = process.env.EQUAXIS_BUNDLE_DIST_DIR?.trim();
  if (!raw) return null;
  const resolved = path.resolve(process.cwd(), raw);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    // catch-ok: fail-closed with an explicit error when EQUAXIS_BUNDLE_DIST_DIR is missing
    throw new Error(
      `EQUAXIS_BUNDLE_DIST_DIR 指向的目录不存在: raw=${JSON.stringify(raw)}, cwd=${process.cwd()}, resolved=${resolved}`
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(
      `EQUAXIS_BUNDLE_DIST_DIR 必须是目录: raw=${JSON.stringify(raw)}, resolved=${resolved}`
    );
  }
  const indexHtmlPath = path.join(resolved, "index.html");
  if (!fs.existsSync(indexHtmlPath) || !fs.statSync(indexHtmlPath).isFile()) {
    throw new Error(`EQUAXIS_BUNDLE_DIST_DIR 缺少 index.html: resolved=${resolved}`);
  }
  const assetsDirPath = path.join(resolved, "assets");
  if (!fs.existsSync(assetsDirPath) || !fs.statSync(assetsDirPath).isDirectory()) {
    throw new Error(`EQUAXIS_BUNDLE_DIST_DIR 缺少 assets/ 目录: resolved=${resolved}`);
  }
  return resolved;
}

async function buildRenderer() {
  const existingDir = resolveExistingRendererDistDir();
  if (existingDir) {
    return existingDir;
  }
  const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-renderer-bundle-test-"));
  tempBuildDirs.push(tempOutDir);
  await viteBuild({
    configFile: path.join(desktopRoot, "vite.config.ts"),
    root: desktopRoot,
    logLevel: "silent",
    build: {
      outDir: tempOutDir,
      emptyOutDir: true
    }
  });
  fs.writeFileSync(path.join(tempOutDir, "package.json"), '{"type":"module"}');
  return tempOutDir;
}

test("Shiki 已移除 shiki/bundle/web 与 wasm，改为纯 JS 正则引擎并按需加载语言包", () => {
  const shikiSrc = readRendererSource(path.join("lib", "shiki.ts"));
  assert.equal(shikiSrc.includes("shiki/bundle/web"), false, "shiki.ts 不得导入 shiki/bundle/web");
  assert.equal(/vscode-oniguruma|engine-oniguruma|onig\.wasm/i.test(shikiSrc.replace(/彻底移除 onig\.wasm 依赖/g, "")), false);
  assert.match(
    shikiSrc,
    /import\(\s*["']shiki\/core["']\s*\)/,
    "shiki.ts 必须通过动态 import(\"shiki/core\") 按需加载核心引擎"
  );
  assert.match(
    shikiSrc,
    /import\(\s*["']shiki\/engine\/javascript["']\s*\)/,
    "shiki.ts 必须通过动态 import(\"shiki/engine/javascript\") 按需加载纯 JS 正则引擎"
  );
  for (const fnName of [
    "inferLanguageFromPath",
    "ensureHighlighterReady",
    "highlightCodeToHtmlSync",
    "getFileTypeColorClass",
    "highlightCodeToHtml"
  ]) {
    assert.match(shikiSrc, new RegExp(`export\\s+(?:async\\s+)?function\\s+${fnName}\\b`));
  }
});

test("Vite manualChunks 与 SettingsModal 按 Tab 精细懒加载、空闲预取及各重型面板配置完好", () => {
  const viteConfigSrc = fs.readFileSync(path.join(desktopRoot, "vite.config.ts"), "utf8");
  assert.match(viteConfigSrc, /rollupOptions\s*:/);
  assert.match(viteConfigSrc, /manualChunks\s*:/);
  assert.equal(viteConfigSrc.includes("shiki-wasm"), false, "vite.config.ts 不得再保留 shiki-wasm 分包规则");
  for (const depMarker of ["shiki", "@xterm", "react-markdown", "lucide-react", "react-dom", "zustand"]) {
    assert.ok(
      viteConfigSrc.includes(depMarker),
      `vite.config.ts manualChunks 应显式拆分 ${depMarker}`
    );
  }

  const appSrc = readRendererSource("App.tsx");
  for (const lazyView of [
    "CodeWorkspace",
    "CustomizeView",
    "ScheduledTasksView",
    "SettingsModal",
    "ShortcutCheatsheetModal"
  ]) {
    assert.equal(
      new RegExp(`^\\s*import\\s+\\{[^}]*\\b${lazyView}\\b`, "m").test(appSrc),
      false,
      `App.tsx 不得静态导入 ${lazyView}`
    );
    assert.match(
      appSrc,
      new RegExp(`const\\s+${lazyView}\\s*=\\s*React\\.lazy\\(`),
      `App.tsx 必须使用 React.lazy 懒加载 ${lazyView}`
    );
  }
  // CommandPalette 与 GlobalTooltipLayer 必须静态直导并置于 Suspense 外，避免 Ctrl+K 异步挂起把快输字符写入聊天草稿及首帧首次悬停丢失提示层
  assert.match(appSrc, /^\s*import\s+\{[^}]*\bCommandPalette\b[^}]*\}\s+from\s+["']\.\/components\/CommandPalette["']/m);
  assert.match(appSrc, /^\s*import\s+\{[^}]*\bGlobalTooltipLayer\b[^}]*\}\s+from\s+["']\.\/components\/ui\/GlobalTooltipLayer["']/m);
  assert.match(appSrc, /requestIdleCallback/);
  assert.match(appSrc, /import\(\s*["']\.\/components\/SettingsModal["']\s*\)/);
  assert.match(appSrc, /<Suspense\b/);

  const settingsModalSrc = readRendererSource(path.join("components", "SettingsModal.tsx"));
  const staticSettingsImports = [
    ...settingsModalSrc.matchAll(/^\s*import\s+(?!type\b)[^;]*from\s+["'](\.\/settings\/[^"']+)["']/gm)
  ].map((m) => m[1]);
  assert.deepEqual(
    staticSettingsImports.filter((spec) => spec !== "./settings/settings-nav-config"),
    [],
    "SettingsModal.tsx 不得静态导入 ./settings/* 面板模块（仅允许纯路由元数据 settings-nav-config）"
  );
  for (const lazyTab of [
    "BrowserTab",
    "SkillsTab",
    "ConnectorsTab",
    "PluginsTab",
    "HooksOrchestratorPanel",
    "ModelsTab",
    "NotificationsTab",
    "ProjectDetailTab",
    "SessionsGovernanceTab",
    "GeneralTab",
    "MascotTab",
    "AppearanceTab",
    "PrivacyTab",
    "UsageTab",
    "CodeTab",
    "ImportExportTab",
    "SystemTab",
    "VoiceTab",
    "StorageTab",
    "ShortcutsTab",
    "SshRemoteTab",
    "RemoteControlTab",
    "DeveloperTab"
  ]) {
    assert.match(
      settingsModalSrc,
      new RegExp(`const\\s+${lazyTab}\\s*=\\s*React\\.lazy\\(`),
      `SettingsModal.tsx 必须使用 React.lazy 懒加载 ${lazyTab}`
    );
  }
  assert.match(settingsModalSrc, /<Suspense\b/);

  const codeWorkspaceSrc = readRendererSource(path.join("components", "CodeWorkspace.tsx"));
  for (const lazyPane of ["AppPreviewPane", "TerminalPane", "FilesEditorPane", "ChangesPane"]) {
    assert.equal(
      new RegExp(`^\\s*import\\s+\\{[^}]*\\b${lazyPane}\\b`, "m").test(codeWorkspaceSrc),
      false,
      `CodeWorkspace.tsx 不得静态导入 ${lazyPane}`
    );
    assert.match(
      codeWorkspaceSrc,
      new RegExp(`const\\s+${lazyPane}\\s*=\\s*React\\.lazy\\(`),
      `CodeWorkspace.tsx 必须使用 React.lazy 懒加载 ${lazyPane}`
    );
  }
  assert.match(codeWorkspaceSrc, /<Suspense\b/);

  const miniRailSrc = readRendererSource(path.join("components", "MiniPaneRail.tsx"));
  for (const lazyMiniPane of ["AppPreviewPane", "TerminalPane"]) {
    assert.equal(
      new RegExp(`^\\s*import\\s+\\{[^}]*\\b${lazyMiniPane}\\b`, "m").test(miniRailSrc),
      false,
      `MiniPaneRail.tsx 不得静态导入 ${lazyMiniPane}`
    );
    assert.match(
      miniRailSrc,
      new RegExp(`const\\s+${lazyMiniPane}\\s*=\\s*React\\.lazy\\(`),
      `MiniPaneRail.tsx 必须使用 React.lazy 懒加载 ${lazyMiniPane}`
    );
  }
  assert.match(miniRailSrc, /<Suspense\b/);

  const chatThreadSrc = readRendererSource(path.join("components", "ChatThreadPane.tsx"));
  assert.equal(
    /^\s*import\s+\{[^}]*\bMcpAppSandboxView\b/m.test(chatThreadSrc),
    false,
    "ChatThreadPane.tsx 不得静态导入 McpAppSandboxView"
  );
  assert.match(chatThreadSrc, /from\s+["']\.\/chat\/ChatMessageShared["']/);

  for (const sandboxConsumer of [
    path.join("components", "chat", "ChatMessageShared.tsx"),
    path.join("components", "AppPreviewPane.tsx")
  ]) {
    const src = readRendererSource(sandboxConsumer);
    assert.equal(
      /^\s*import\s+\{[^}]*\bMcpAppSandboxView\b/m.test(src),
      false,
      `${sandboxConsumer} 不得静态导入 McpAppSandboxView`
    );
    assert.match(
      src,
      /const\s+McpAppSandboxView\s*=\s*React\.lazy\(/,
      `${sandboxConsumer} 必须使用 React.lazy 懒加载 McpAppSandboxView`
    );
    assert.match(src, /<Suspense\b/);
  }
});

test("产物门禁：主包 gzip < 250KB、SettingsModal < 120KB、无 shiki-wasm、JS chunk < 80、无 equaxis-demo", async () => {
  const builtDir = await buildRenderer();
  const assetsDir = path.join(builtDir, "assets");
  const assetFiles = fs.readdirSync(assetsDir);
  const jsChunks = assetFiles.filter((name) => name.endsWith(".js"));

  const entryFiles = jsChunks.filter((name) => /^index-[^/\\]+\.js$/.test(name));
  assert.equal(entryFiles.length, 1, `应存在唯一入口主包 index-*.js，实际: ${entryFiles.join(", ")}`);

  const entryFile = entryFiles[0];
  const entryBuffer = fs.readFileSync(path.join(assetsDir, entryFile));
  const entryGzipBytes = zlib.gzipSync(entryBuffer).byteLength;
  const indexHtml = fs.readFileSync(path.join(builtDir, "index.html"), "utf8");
  const eager = [...indexHtml.matchAll(/(?:src|href)=["']\.\/assets\/([^"']+\.js)["']/g)].map((match) => match[1]);
  assert.ok(eager.includes(entryFile));
  const initialBytes = eager.reduce((total, name) => total + fs.statSync(path.join(assetsDir, name)).size, 0);
  assert.ok(initialBytes < MAX_INITIAL_JS_BYTES, "入口与预加载 JS 总计 " + initialBytes + " B");
  for (const lazy of ["ProjectCreateModal", "WorktreeExitModal", "SessionRowMenus", "PullRequestPanel", "cpp"]) {
    const file = jsChunks.find((name) => name.startsWith(lazy + "-"));
    assert.ok(file, lazy + " must stay independently lazy");
    assert.ok(!eager.includes(file), lazy + " must not be preloaded");
  }
  for (const file of jsChunks) {
    const contents = fs.readFileSync(path.join(assetsDir, file));
    assert.ok(contents.length && contents[0] !== 0, file + " is empty or invalid");
    assert.ok(contents.length < MAX_JS_FILE_BYTES, file + " exceeds 500 kB");
  }

  // Compare both synchronous dictionaries, down to key order and placeholders.
  // Emit the temporary bundle outside builtDir so a reused EQUAXIS_BUNDLE_DIST_DIR stays read-only.
  const localesScratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-renderer-locales-test-"));
  tempBuildDirs.push(localesScratchDir);
  const sourceLocales = path.join(localesScratchDir, "source-locales.mjs");
  await esbuild({
    entryPoints: [path.join(rendererRoot, "lib", "locales", "index.ts")],
    outfile: sourceLocales,
    bundle: true,
    format: "esm"
  });
  const translationsFile = eager.find((name) => name.startsWith("translations-"));
  assert.ok(translationsFile, "同步词库必须可供首屏使用");
  const { MESSAGES } = await import(pathToFileURL(sourceLocales).href);
  const translations = await import(pathToFileURL(path.join(assetsDir, translationsFile)).href);
  const messages = Object.values(translations).find((value) => value?.zh && value?.en);
  assert.ok(messages, "同步词库必须包含中英文");
  const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  assert.equal(digest(messages), digest(MESSAGES), "构建后的双语词库必须与原始词库一致");

  // Compare every grammar, including the embedded macro and shared dependencies.
  const cppFile = jsChunks.find((name) => name.startsWith("cpp-"));
  const [original, bundled] = await Promise.all([
    import("shiki/langs/cpp.mjs"),
    import(pathToFileURL(path.join(assetsDir, cppFile)).href)
  ]);
  assert.equal(digest(bundled.default), digest(original.default), "C++ 语法压缩必须完全无损");

  assert.ok(
    entryGzipBytes < MAX_ENTRY_GZIP_BYTES,
    `入口主包 ${entryFile} gzip 体积 (${entryGzipBytes} B / ${(entryGzipBytes / 1024).toFixed(2)} KB) 必须严格 < ${MAX_ENTRY_GZIP_BYTES} B (250 KB)`
  );
  assert.equal(
    entryBuffer.toString("utf8").includes("equaxis-demo"),
    false,
    `入口主包 ${entryFile} 不得包含内置演示模板字符串 "equaxis-demo"`
  );

  // SettingsModal 外壳单 chunk 原始体积必须严格小于 120 KB
  const settingsFiles = jsChunks.filter((name) => /^SettingsModal-[^/\\]+\.js$/.test(name));
  assert.equal(settingsFiles.length, 1, `应存在唯一 SettingsModal-*.js，实际: ${settingsFiles.join(", ")}`);
  const settingsRawBytes = fs.statSync(path.join(assetsDir, settingsFiles[0])).size;
  assert.ok(
    settingsRawBytes < MAX_SETTINGS_MODAL_RAW_BYTES,
    `SettingsModal 外壳 chunk ${settingsFiles[0]} 原始体积 (${settingsRawBytes} B / ${(settingsRawBytes / 1024).toFixed(2)} KB) 必须严格 < ${MAX_SETTINGS_MODAL_RAW_BYTES} B (120 KB)`
  );

  // M15-4：彻底消除 shiki-wasm-*.js 且 JS chunk 总数 < 80
  assert.equal(
    jsChunks.some((name) => /^shiki-wasm-[^/\\]+\.js$/i.test(name)),
    false,
    "assets 中不得再存在任何 shiki-wasm-*.js"
  );
  assert.equal(
    assetFiles.some((name) => /\.wasm$/i.test(name)),
    false,
    "assets 中不得再存在任何 .wasm 文件"
  );
  assert.ok(
    jsChunks.length < MAX_JS_CHUNKS,
    `JS chunk 总数 (${jsChunks.length}) 必须严格 < ${MAX_JS_CHUNKS}`
  );

  // 确认独立拆分的 shiki / settings / preview / vendor 及其他按需 chunk 均已生成
  const shikiChunks = jsChunks.filter((name) => /^shiki-[^/\\]+\.js$/i.test(name));
  assert.ok(shikiChunks.length > 0, "必须生成独立的 shiki-*.js chunk");
  // P0-7 防回归：shiki-*.js 不得静态导入或预加载 vendor-pierre-diffs，杜绝循环分包拖带 400KB+ Diff 引擎
  for (const shikiChunk of shikiChunks) {
    const shikiCode = fs.readFileSync(path.join(assetsDir, shikiChunk), "utf8");
    assert.equal(
      shikiCode.includes("vendor-pierre-diffs"),
      false,
      `${shikiChunk} 不得静态导入或预加载 vendor-pierre-diffs（存在循环分包回归）`
    );
  }
  assert.ok(
    jsChunks.some((name) => /^(?:app)?preview(?:pane)?-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 preview chunk（AppPreviewPane-*.js）"
  );
  assert.ok(
    jsChunks.some((name) => /^vendor-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 vendor-*.js chunk"
  );
  assert.ok(
    jsChunks.some((name) => /^vendor-markdown-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 vendor-markdown-*.js chunk"
  );
  assert.ok(
    jsChunks.some((name) => /^vendor-xterm-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 vendor-xterm-*.js chunk"
  );
  assert.ok(
    jsChunks.some((name) => /^vendor-icons-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 vendor-icons-*.js chunk"
  );
  assert.ok(
    jsChunks.some((name) => /^McpAppSandboxView-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 McpAppSandboxView-*.js chunk"
  );
  assert.equal(
    jsChunks.some((name) => /CoworkModeView/i.test(name)),
    false,
    "已停用的 CoworkModeView 死视图不得再打入 renderer 产物"
  );

  // 首屏 index.html 不得对惰性按需 chunk 注入 modulepreload
  const preloads = [...indexHtml.matchAll(/<link[^>]+rel=["']modulepreload["'][^>]+href=["']([^"']+)["']/gi)].map(
    (m) => m[1]
  );
  for (const href of preloads) {
    assert.equal(
      /(shiki|vendor-pierre-diffs|SettingsModal|AppPreviewPane|vendor-xterm|McpAppSandboxView|CodeWorkspace|CoworkModeView|CustomizeView|ScheduledTasksView)/i.test(
        href
      ),
      false,
      `index.html 不得在首屏 modulepreload 惰性 chunk: ${href}`
    );
  }
});
