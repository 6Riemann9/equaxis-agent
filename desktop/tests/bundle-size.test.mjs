import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { build as viteBuild } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const rendererRoot = path.join(desktopRoot, "src", "renderer");
const distRendererDir = path.join(desktopRoot, "dist", "renderer");
const distAssetsDir = path.join(distRendererDir, "assets");

const MAX_ENTRY_GZIP_BYTES = 250 * 1024;
const tempBuildDirs = [];

after(() => {
  for (const dir of tempBuildDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // 清理临时构建目录失败时静默忽略
    }
  }
});

function readRendererSource(relPath) {
  return fs.readFileSync(path.join(rendererRoot, relPath), "utf8");
}

function hasUsableDistAssets() {
  if (!fs.existsSync(distAssetsDir) || !fs.existsSync(path.join(distRendererDir, "index.html"))) {
    return false;
  }
  const files = fs.readdirSync(distAssetsDir);
  return files.some((name) => /^index-[^/\\]+\.js$/.test(name));
}

async function resolveBuiltRendererDir() {
  if (hasUsableDistAssets()) {
    return distRendererDir;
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
  return tempOutDir;
}

test("Shiki 已移除顶层静态 bundle 导入并改为惰性动态 import()", () => {
  const shikiSrc = readRendererSource(path.join("lib", "shiki.ts"));
  const nonTypeStaticShikiImport = /^\s*import\s+(?!type\b)[^;]*["']shiki\/bundle\/web["']/m;
  assert.equal(
    nonTypeStaticShikiImport.test(shikiSrc),
    false,
    "shiki.ts 不得存在顶层非类型静态 import shiki/bundle/web"
  );
  assert.match(
    shikiSrc,
    /import\(\s*["']shiki\/bundle\/web["']\s*\)/,
    "shiki.ts 必须通过动态 import(\"shiki/bundle/web\") 按需加载"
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

test("Vite manualChunks 与各重型视图/面板/沙箱组件的 React.lazy 按需分包配置完好", () => {
  const viteConfigSrc = fs.readFileSync(path.join(desktopRoot, "vite.config.ts"), "utf8");
  assert.match(viteConfigSrc, /rollupOptions\s*:/);
  assert.match(viteConfigSrc, /manualChunks\s*:/);
  for (const depMarker of ["shiki", "@xterm", "react-markdown", "lucide-react", "react-dom", "zustand"]) {
    assert.ok(
      viteConfigSrc.includes(depMarker),
      `vite.config.ts manualChunks 应显式拆分 ${depMarker}`
    );
  }

  const appSrc = readRendererSource("App.tsx");
  for (const lazyView of [
    "CodeWorkspace",
    "CoworkModeView",
    "CustomizeView",
    "ScheduledTasksView",
    "SettingsModal",
    "ShortcutCheatsheetModal",
    "CommandPalette"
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
  assert.match(appSrc, /<Suspense\b/);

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

test("首屏入口主包 index-*.js gzip 严格小于 250 KB 且存在独立的 shiki / settings / preview / vendor chunk", async () => {
  const builtDir = await resolveBuiltRendererDir();
  const assetsDir = path.join(builtDir, "assets");
  const assetFiles = fs.readdirSync(assetsDir);
  const jsChunks = assetFiles.filter((name) => name.endsWith(".js"));

  const entryFiles = jsChunks.filter((name) => /^index-[^/\\]+\.js$/.test(name));
  assert.equal(entryFiles.length, 1, `应存在唯一入口主包 index-*.js，实际: ${entryFiles.join(", ")}`);

  const entryFile = entryFiles[0];
  const entryBuffer = fs.readFileSync(path.join(assetsDir, entryFile));
  const entryGzipBytes = zlib.gzipSync(entryBuffer).byteLength;

  assert.ok(
    entryGzipBytes < MAX_ENTRY_GZIP_BYTES,
    `入口主包 ${entryFile} gzip 体积 (${entryGzipBytes} B / ${(entryGzipBytes / 1024).toFixed(2)} KB) 必须严格 < ${MAX_ENTRY_GZIP_BYTES} B (250 KB)`
  );

  // 确认独立拆分的 shiki / settings / preview / vendor 及其他按需 chunk 均已生成
  assert.ok(
    jsChunks.some((name) => /^shiki-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 shiki-*.js chunk"
  );
  assert.ok(
    jsChunks.some((name) => /^settings(?:modal)?-[^/\\]+\.js$/i.test(name)),
    "必须生成独立的 settings chunk（SettingsModal-*.js）"
  );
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

  // 首屏 index.html 不得对惰性按需 chunk 注入 modulepreload
  const indexHtml = fs.readFileSync(path.join(builtDir, "index.html"), "utf8");
  const preloads = [...indexHtml.matchAll(/<link[^>]+rel=["']modulepreload["'][^>]+href=["']([^"']+)["']/gi)].map(
    (m) => m[1]
  );
  for (const href of preloads) {
    assert.equal(
      /(shiki|SettingsModal|AppPreviewPane|vendor-xterm|McpAppSandboxView|CodeWorkspace|CoworkModeView|CustomizeView|ScheduledTasksView)/i.test(
        href
      ),
      false,
      `index.html 不得在首屏 modulepreload 惰性 chunk: ${href}`
    );
  }
});
