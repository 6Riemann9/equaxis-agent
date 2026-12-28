import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `equaxis-m17-chat-media-${process.pid}-`));
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m17-ui-${process.pid}-`));

after(() => {
  for (const dir of [tmpDir, cacheDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {
      // catch-ok: 测试临时目录清理失败不掩盖测试结果
    }
  }
});

let mainPromise = null;
async function loadMainModules() {
  if (!mainPromise) {
    mainPromise = (async () => {
      const outDir = path.join(cacheDir, "main");
      fs.mkdirSync(outDir, { recursive: true });
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "main", "session-export-html.ts"),
          path.join(desktopRoot, "src", "main", "projects-service.ts"),
          path.join(desktopRoot, "src", "main", "git-image-diff.ts"),
          path.join(desktopRoot, "src", "main", "desktop-runtime.ts")
        ],
        outdir: outDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
      const [exportMod, projectsMod, imageDiffMod, runtimeMod] = await Promise.all([
        import(pathToFileURL(path.join(outDir, "session-export-html.mjs")).href),
        import(pathToFileURL(path.join(outDir, "projects-service.mjs")).href),
        import(pathToFileURL(path.join(outDir, "git-image-diff.mjs")).href),
        import(pathToFileURL(path.join(outDir, "desktop-runtime.mjs")).href)
      ]);
      return { exportMod, projectsMod, imageDiffMod, runtimeMod };
    })();
  }
  return await mainPromise;
}

let findLibPromise = null;
async function loadChatFindLib() {
  if (!findLibPromise) {
    findLibPromise = (async () => {
      const outFile = path.join(cacheDir, "chat-find.mjs");
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "chat-find.ts")],
        outfile: outFile,
        bundle: true,
        platform: "neutral",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      return await import(pathToFileURL(outFile).href);
    })();
  }
  return await findLibPromise;
}

let uiPromise = null;
async function loadUiModules() {
  if (!uiPromise) {
    uiPromise = (async () => {
      const uiOutFile = path.join(cacheDir, "ui-bundle.mjs");
      const portalPassthroughPlugin = {
        name: "portal-passthrough",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^react-dom$/ }, () => ({
            path: "react-dom",
            namespace: "portal-passthrough"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "portal-passthrough" }, () => ({
            contents: "export function createPortal(node) { return node; } export function flushSync(fn) { return fn(); }",
            loader: "js"
          }));
        }
      };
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
                if (typeof fn !== "function") return (inner) => create(inner);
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
      const result = await build({
        stdin: {
          contents: [
            'export { ChatFindBar } from "./src/renderer/components/chat/ChatFindBar.tsx";',
            'export { ChatMarkdownContent } from "./src/renderer/components/ChatMarkdownContent.tsx";',
            'export { ImageDiffViewer, isImageDiffFilePath } from "./src/renderer/components/changes/ImageDiffViewer.tsx";',
            'export { ImageLightbox } from "./src/renderer/components/ImageLightbox.tsx";',
            'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
            'export { MessageAttachmentsList } from "./src/renderer/components/ComposerBox.tsx";',
            'export { SessionRowActionMenu } from "./src/renderer/components/sidebar/SessionRowMenus.tsx";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: uiOutFile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*", "lucide-react", "zustand", "zustand/*", "react-markdown", "remark-gfm", "shiki"],
        plugins: [portalPassthroughPlugin, zustandWrapperPlugin],
        logLevel: "silent"
      });
      assert.equal(result.errors.length, 0);
      return await import(pathToFileURL(uiOutFile).href);
    })();
  }
  return await uiPromise;
}

// 构造合法的 2x1 PNG 缓冲区（含 IHDR 宽高）
function makeTinyPngBuffer(width = 2, height = 1) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const type = Buffer.from("IHDR");
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, len, type, ihdr, crc]);
}

test("(a) 会话脱敏 HTML 导出：结构完整、Markdown/思考/工具安全渲染且 sk-/Bearer/ghp_ 零泄漏", async () => {
  const { exportMod, projectsMod } = await loadMainModules();
  const secretOpenAi = "sk-proj-abc1234567890xyzABC";
  const secretAnthropic = "sk-ant-api03-1234567890abcdef";
  const secretBearer = "Bearer tok_1234567890abcdef";
  const secretGhp = "ghp_1234567890abcdef1234";
  const secretUri = "https://deploy:topsecret99@git.example.com/repo.git";
  const secretKv = 'api_key="super-secret-value-42"';

  const detail = {
    session: {
      id: "sess-html-1",
      path: "/tmp/sess.jsonl",
      cwd: `/repo/app ${secretUri}`,
      name: `Debug ${secretOpenAi}`,
      branch: "feat/m17-chat-media",
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T01:00:00.000Z",
      messageCount: 2,
      firstMessage: "hi",
      isRunning: false,
      permissionMode: "default"
    },
    model: { provider: "anthropic", id: "claude-sonnet-4" },
    messages: [
      {
        id: "m1",
        role: "user",
        text: `Check token ${secretBearer} and <script>alert(1)</script> [bad](javascript:alert(2))`,
        timestamp: Date.parse("2026-12-06T00:01:00.000Z")
      },
      {
        id: "m2",
        role: "assistant",
        thinking: `Inspecting key ${secretAnthropic} before running tool.`,
        tools: [
          {
            id: "t1",
            name: "bash",
            argsSummary: `curl -H "${secretBearer}" https://api.example.com`,
            status: "done",
            durationMs: 42,
            output: `token=${secretGhp}\n${secretKv}`
          }
        ],
        text: [
          "# Analysis Heading",
          "",
          "- Item with `inline_code` and **bold**",
          "- Safe link [Docs](https://example.com/docs)",
          "",
          "```ts",
          `const key = "${secretOpenAi}";`,
          "```"
        ].join("\n"),
        timestamp: Date.parse("2026-12-06T00:02:00.000Z")
      }
    ]
  };

  const exported = exportMod.formatSessionHtmlExport(detail);
  assert.equal(exported.format, "html");
  assert.match(exported.fileName, /^equaxis-.*\.html$/);
  assert.ok(exported.content.startsWith("<!DOCTYPE html>"));
  assert.ok(exported.content.includes("<style>"));
  assert.ok(exported.content.includes("prefers-color-scheme:dark"));
  assert.ok(exported.content.includes("<details class=\"fold thinking-fold\">"));
  assert.ok(exported.content.includes("<details class=\"fold tool-fold\">"));
  assert.ok(exported.content.includes("<h1 class=\"md-h\">Analysis Heading</h1>"));
  assert.ok(exported.content.includes("<code class=\"inline-code\">inline_code</code>"));
  assert.ok(exported.content.includes("<pre class=\"code-block\"><code>"));
  assert.ok(exported.content.includes('href="https://example.com/docs"'));

  // XSS 防护：原始 script 标签与 javascript: 协议必须被转义/阻断
  assert.equal(exported.content.includes("<script>alert(1)</script>"), false);
  assert.ok(exported.content.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(exported.content.includes('href="javascript:'), false);

  // 脱敏门禁：所有敏感凭据必须 0 泄漏
  for (const leaked of [
    secretOpenAi,
    secretAnthropic,
    "tok_1234567890abcdef",
    secretGhp,
    "topsecret99",
    "super-secret-value-42"
  ]) {
    assert.equal(exported.content.includes(leaked), false, `HTML 导出不得泄漏敏感值: ${leaked}`);
  }
  assert.ok(exported.content.includes("[REDACTED]"));

  // projects-service formatSessionExport("html") 兼容复用
  const viaService = projectsMod.formatSessionExport(detail, "html");
  assert.equal(viaService.format, "html");
  assert.equal(viaService.fileName, exported.fileName);
  assert.equal(exportMod.sanitizeExportFileSlug("  hello/world:test*  "), "hello-world-test");

  // [P0-06] json 与 markdown 格式同样必须经过完整密钥脱敏
  for (const fmt of ["json", "markdown"]) {
    const out = projectsMod.formatSessionExport(detail, fmt);
    assert.equal(out.format, fmt);
    for (const leaked of [
      secretOpenAi,
      secretAnthropic,
      "tok_1234567890abcdef",
      secretGhp,
      "topsecret99",
      "super-secret-value-42"
    ]) {
      assert.equal(out.content.includes(leaked), false, `${fmt} 导出不得泄漏敏感值: ${leaked}`);
    }
    assert.ok(out.content.includes("[REDACTED]"), `${fmt} 导出应包含 [REDACTED] 脱敏占位`);
    if (fmt === "json") {
      const parsedJson = JSON.parse(out.content);
      assert.equal(parsedJson.session.id, detail.session.id);
      assert.equal(Array.isArray(parsedJson.messages), true);
    }
  }
});

test("(b) chat-find 查询、大小写不敏感、高亮分片、循环步进与分屏焦点仲裁", async () => {
  const findMod = await loadChatFindLib();
  const messages = [
    { id: "m0", role: "user", text: "Hello Alpha alpha", timestamp: 1 },
    {
      id: "m1",
      role: "assistant",
      thinking: "Check ALPHA in reasoning trace",
      tools: [
        {
          id: "t1",
          name: "rg",
          argsSummary: "rg Alpha src/",
          status: "done",
          output: "src/a.ts:1: alpha\nsrc/b.ts:2: Alpha"
        }
      ],
      text: "Done checking.",
      timestamp: 2
    },
    { id: "m2", role: "assistant", text: "No keyword here", timestamp: 3 }
  ];

  assert.deepEqual(findMod.findMatchesInMessages(messages, ""), []);
  assert.deepEqual(findMod.findMatchesInMessages(messages, "   "), []);

  const hits = findMod.findMatchesInMessages(messages, "alpha");
  assert.deepEqual(hits, [
    { messageIndex: 0, messageId: "m0", section: "text", count: 2 },
    { messageIndex: 1, messageId: "m1", section: "thinking", count: 1 },
    { messageIndex: 1, messageId: "m1", section: "toolArgs", count: 1 },
    { messageIndex: 1, messageId: "m1", section: "toolOutput", count: 2 }
  ]);

  const segments = findMod.splitTextByFindQuery("Hello Alpha alpha!", "ALPHA");
  assert.deepEqual(segments, [
    { text: "Hello ", match: false },
    { text: "Alpha", match: true },
    { text: " ", match: false },
    { text: "alpha", match: true },
    { text: "!", match: false }
  ]);

  // Unicode 大小写折叠展开（如 İ -> i\u0307）与 UTF-16 代理对不得导致下游高亮错位或撕裂字符
  const turkishSegs = findMod.splitTextByFindQuery("İstanbul foo bar", "foo");
  assert.deepEqual(turkishSegs, [
    { text: "İstanbul ", match: false },
    { text: "foo", match: true },
    { text: " bar", match: false }
  ]);
  const multiTurkish = findMod.splitTextByFindQuery("İİ foo and İ foo!", "FOO");
  assert.deepEqual(multiTurkish, [
    { text: "İİ ", match: false },
    { text: "foo", match: true },
    { text: " and İ ", match: false },
    { text: "foo", match: true },
    { text: "!", match: false }
  ]);
  assert.equal(multiTurkish.map((s) => s.text).join(""), "İİ foo and İ foo!");
  const emojiSegs = findMod.splitTextByFindQuery("😀İstanbul🚀foo🎯", "foo");
  assert.deepEqual(emojiSegs, [
    { text: "😀İstanbul🚀", match: false },
    { text: "foo", match: true },
    { text: "🎯", match: false }
  ]);
  assert.equal(
    findMod.countCaseInsensitiveMatches("İstanbul foo bar foo", "foo"),
    2
  );

  assert.equal(findMod.stepFindMatchIndex(0, 4, 1), 1);
  assert.equal(findMod.stepFindMatchIndex(3, 4, 1), 0);
  assert.equal(findMod.stepFindMatchIndex(0, 4, -1), 3);
  assert.equal(findMod.stepFindMatchIndex(0, 0, 1), 0);

  // 多窗格/外部输入框焦点判定
  const baseCtx = {
    key: "f",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    hasMessages: true,
    isPrimaryPane: true,
    isLastActiveScope: false,
    hasAnyActiveScope: false,
    paneContainsActiveElement: false,
    activeElement: null
  };
  assert.equal(findMod.shouldHandleChatFindShortcut(baseCtx), true);
  assert.equal(
    findMod.shouldHandleChatFindShortcut({ ...baseCtx, isPrimaryPane: false }),
    false
  );
  assert.equal(
    findMod.shouldHandleChatFindShortcut({ ...baseCtx, paneContainsActiveElement: true, isPrimaryPane: false }),
    true
  );
  assert.equal(
    findMod.shouldHandleChatFindShortcut({
      ...baseCtx,
      activeElement: { tagName: "INPUT", closest: () => null }
    }),
    false
  );
  assert.equal(
    findMod.shouldHandleChatFindShortcut({ ...baseCtx, modalOpen: true }),
    false
  );
});

test("(c) 真实临时 Git 仓库内 .png/.svg 图片 Diff、XSS-safe SVG base64、5MB 上限与路径牢笼校验", async () => {
  const { imageDiffMod, runtimeMod } = await loadMainModules();
  const repo = fs.mkdtempSync(path.join(tmpDir, "git-img-repo-"));
  const git = (args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });

  git(["init"]);
  git(["config", "user.name", "Equaxis Test"]);
  git(["config", "user.email", "test@equaxis.dev"]);

  const assetsDir = path.join(repo, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const pngBefore = makeTinyPngBuffer(64, 32);
  const svgBefore = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80"/></svg>';
  fs.writeFileSync(path.join(assetsDir, "icon.png"), pngBefore);
  fs.writeFileSync(path.join(assetsDir, "logo.svg"), svgBefore, "utf8");
  fs.writeFileSync(path.join(repo, "notes.txt"), "hello\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init images"]);

  // 修改 png 与 svg，新增 added.png，超大文件 large.png
  const pngAfter = makeTinyPngBuffer(128, 64);
  const svgAfter = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160"><script>alert(1)</script><circle cx="50" cy="50" r="40"/></svg>';
  fs.writeFileSync(path.join(assetsDir, "icon.png"), pngAfter);
  fs.writeFileSync(path.join(assetsDir, "logo.svg"), svgAfter, "utf8");
  fs.writeFileSync(path.join(assetsDir, "added.png"), makeTinyPngBuffer(16, 16));
  fs.writeFileSync(path.join(assetsDir, "huge.png"), Buffer.alloc(5 * 1024 * 1024 + 10));

  const pngDiff = imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "assets/icon.png" });
  assert.equal(pngDiff.supported, true);
  assert.ok(pngDiff.before?.dataUri.startsWith("data:image/png;base64,"));
  assert.ok(pngDiff.after?.dataUri.startsWith("data:image/png;base64,"));
  assert.equal(pngDiff.before?.width, 64);
  assert.equal(pngDiff.before?.height, 32);
  assert.equal(pngDiff.after?.width, 128);
  assert.equal(pngDiff.after?.height, 64);
  assert.notEqual(pngDiff.before?.dataUri, pngDiff.after?.dataUri);

  // SVG 严格编码为 data:image/svg+xml;base64,...，绝不直接回传明文 <svg>
  const svgDiff = imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "assets/logo.svg" });
  assert.equal(svgDiff.supported, true);
  assert.ok(svgDiff.before?.dataUri.startsWith("data:image/svg+xml;base64,"));
  assert.ok(svgDiff.after?.dataUri.startsWith("data:image/svg+xml;base64,"));
  assert.equal(svgDiff.before?.dataUri.includes("<svg"), false);
  assert.equal(svgDiff.after?.dataUri.includes("<script"), false);
  assert.equal(svgDiff.before?.width, 120);
  assert.equal(svgDiff.before?.height, 80);
  assert.equal(svgDiff.after?.width, 240);
  assert.equal(svgDiff.after?.height, 160);

  const addedDiff = imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "assets/added.png" });
  assert.equal(addedDiff.supported, true);
  assert.equal(addedDiff.before, null);
  assert.ok(addedDiff.after?.dataUri.startsWith("data:image/png;base64,"));

  const hugeDiff = imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "assets/huge.png" });
  assert.equal(hugeDiff.supported, true);
  assert.equal(hugeDiff.tooLarge, true);
  assert.equal(hugeDiff.after?.tooLarge, true);
  assert.equal(hugeDiff.after?.dataUri, "");

  const txtDiff = imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "notes.txt" });
  assert.equal(txtDiff.supported, false);

  assert.throws(() => imageDiffMod.readGitImageDiff({ cwd: repo, filePath: "../escape.png" }));
  assert.throws(() => imageDiffMod.readGitImageDiff({ cwd: repo, filePath: ".git/hooks/a.png" }));

  // 验证 DesktopRuntime.invokeRpc("gitImageDiff", ...) 端到端链路
  const stateDir = fs.mkdtempSync(path.join(tmpDir, "rt-state-"));
  const runtime = new runtimeMod.DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repo,
    uiStateFile: path.join(stateDir, "ui-state.json"),
    schedulesFile: path.join(stateDir, "schedules.json"),
    connectorPoliciesFile: path.join(stateDir, "connector-policies.json"),
    settingsFile: path.join(stateDir, "settings.json"),
    mcpServersFile: path.join(stateDir, "mcp-servers.json"),
    userSkillsDir: path.join(stateDir, "skills"),
    projectsFile: path.join(stateDir, "projects.json"),
    scratchSessionsDir: path.join(stateDir, "scratch"),
    autoStartScheduleRunner: false
  });
  try {
    const rpcRes = await runtime.invokeRpc("gitImageDiff", { cwd: repo, filePath: "assets/icon.png" });
    assert.equal(rpcRes.supported, true);
    assert.equal(rpcRes.after?.width, 128);
  } finally {
    await runtime.dispose();
  }
});

test("(d) React SSR 渲染：ChatFindBar、ImageDiffViewer、ImageLightbox、MessageAttachmentsList、SessionRowActionMenu 与 ChangesPane", async () => {
  const ui = await loadUiModules();
  const { ChatFindBar, ImageDiffViewer, ImageLightbox, ChangesPane, MessageAttachmentsList, SessionRowActionMenu, useDesktopStore } = ui;
  const noop = () => {};

  // 1. ChatFindBar
  const findHtml = renderToStaticMarkup(
    React.createElement(ChatFindBar, {
      open: true,
      query: "alpha",
      currentIndex: 1,
      totalHits: 5,
      locale: "zh",
      onQueryChange: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  assert.ok(findHtml.includes('data-testid="chat-find-bar"'));
  assert.ok(findHtml.includes('data-testid="chat-find-input"'));
  assert.ok(findHtml.includes("2 / 5"));
  assert.ok(findHtml.includes('aria-label="上一条匹配"'));
  assert.ok(findHtml.includes('aria-label="下一条匹配"'));
  assert.ok(findHtml.includes('aria-label="关闭对话搜索"'));

  const emptyFindHtml = renderToStaticMarkup(
    React.createElement(ChatFindBar, {
      open: true,
      query: "notfound",
      currentIndex: 0,
      totalHits: 0,
      locale: "en",
      onQueryChange: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  assert.ok(emptyFindHtml.includes("No results"));

  // 2. ImageDiffViewer（并排对照 + 滑块模式 + XSS-safe base64 SVG img）
  const mockSvgUri = "data:image/svg+xml;base64,PHN2Zy8+";
  const mockDiff = {
    filePath: "assets/logo.svg",
    supported: true,
    before: { dataUri: mockSvgUri, mimeType: "image/svg+xml", bytes: 120, width: 120, height: 80 },
    after: { dataUri: mockSvgUri, mimeType: "image/svg+xml", bytes: 240, width: 240, height: 160 }
  };
  const sideHtml = renderToStaticMarkup(
    React.createElement(ImageDiffViewer, {
      cwd: "D:\\repo",
      file: { path: "assets/logo.svg", status: "modified", added: 1, removed: 1 },
      initialDiff: mockDiff,
      locale: "zh"
    })
  );
  assert.ok(sideHtml.includes('data-testid="image-diff-viewer"'));
  assert.ok(sideHtml.includes("120 × 80"));
  assert.ok(sideHtml.includes("240 × 160"));
  assert.ok(sideHtml.includes('src="data:image/svg+xml;base64,PHN2Zy8+"'));
  assert.ok(sideHtml.includes("并排对照"));
  assert.ok(sideHtml.includes("滑块对比"));

  const sliderHtml = renderToStaticMarkup(
    React.createElement(ImageDiffViewer, {
      cwd: "D:\\repo",
      file: { path: "assets/logo.svg", status: "modified", added: 1, removed: 1 },
      initialDiff: mockDiff,
      initialMode: "slider",
      locale: "en"
    })
  );
  assert.ok(sliderHtml.includes('data-testid="image-diff-slider-stage"'));
  assert.ok(sliderHtml.includes('type="range"'));

  // 3. ImageLightbox
  const lightboxHtml = renderToStaticMarkup(
    React.createElement(ImageLightbox, {
      open: true,
      src: "data:image/png;base64,AQID",
      alt: "shot.png",
      caption: "128 × 64",
      locale: "zh",
      onClose: noop
    })
  );
  assert.ok(lightboxHtml.includes('role="dialog"'));
  assert.ok(lightboxHtml.includes('aria-modal="true"'));
  assert.ok(lightboxHtml.includes('data-testid="image-lightbox"'));
  assert.ok(lightboxHtml.includes("100%"));
  assert.ok(lightboxHtml.includes('aria-label="关闭图片预览"'));

  // 4. ChangesPane 对图片变更展示 ImageDiffViewer
  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\repo",
    gitStatus: { isRepo: true, branch: "main", ahead: 0, behind: 0, added: 0, removed: 0, dirty: true, files: [], elapsedMs: 1 },
    gitDiff: {
      cwd: "D:\\repo",
      added: 0,
      removed: 0,
      elapsedMs: 1,
      files: [{ path: "assets/preview.png", status: "modified", added: 0, removed: 0, binary: true, hunks: [] }]
    },
    reviewComments: []
  });
  const changesHtml = renderToStaticMarkup(React.createElement(ChangesPane));
  assert.ok(changesHtml.includes('data-testid="image-diff-viewer"'));

  // 4.1 ChangesPane Side-by-Side 模式必须渲染上下文行已有评论，且不再有逐行撑高滚动条
  useDesktopStore.setState({
    gitDiff: {
      cwd: "D:\\repo",
      added: 1,
      removed: 0,
      elapsedMs: 1,
      files: [
        {
          path: "src/app.ts",
          status: "modified",
          added: 1,
          removed: 0,
          binary: false,
          hunks: [
            {
              header: "@@ -1,2 +1,3 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldLine: 1, newLine: 1, content: "const a = 1;" },
                { type: "add", oldLine: null, newLine: 2, content: "const b = 2;" }
              ]
            }
          ]
        }
      ]
    },
    reviewComments: [
      {
        id: "rc-ctx-1",
        filePath: "src/app.ts",
        side: "new",
        line: 1,
        body: "CTX_LINE_COMMENT_E2E",
        codeSnippet: "const a = 1;",
        createdAt: Date.now()
      }
    ]
  });
  const splitChangesHtml = renderToStaticMarkup(
    React.createElement(ChangesPane, { initialLayoutMode: "split" })
  );
  assert.ok(
    splitChangesHtml.includes("CTX_LINE_COMMENT_E2E"),
    "Side-by-Side 模式必须渲染上下文行上的已有评论"
  );

  // 4.5 MessageAttachmentsList 对图片附件渲染可打开 Lightbox 的无障碍按钮
  const attachHtml = renderToStaticMarkup(
    React.createElement(MessageAttachmentsList, {
      attachments: [
        { kind: "image", name: "ui-shot.png", mimeType: "image/png", previewUrl: "data:image/png;base64,AQID" }
      ]
    })
  );
  assert.ok(attachHtml.includes('data-testid="chat-attachment-image-btn"'));
  assert.ok(attachHtml.includes("ui-shot.png"));

  // 5. SessionRowActionMenu 含导出 HTML（脱敏）菜单项
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { body: {} };
    const menuHtml = renderToStaticMarkup(
      React.createElement(SessionRowActionMenu, {
        session: {
          id: "s1",
          path: "s1.jsonl",
          cwd: "D:\\repo",
          name: "Demo",
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
          messageCount: 1,
          firstMessage: "hi",
          isRunning: false,
          permissionMode: "default"
        },
        pos: { top: 10, left: 10 },
        locale: "zh",
        isPinned: false,
        isArchived: false,
        availableProjects: [],
        menuRef: { current: null },
        onRename: noop,
        onTogglePin: noop,
        onCompareSplit: noop,
        onOpenTeleport: noop,
        onMoveToProject: noop,
        onToggleArchive: noop,
        onDelete: noop,
        onClose: noop
      })
    );
    assert.ok(menuHtml.includes('data-testid="row-menu-export-html-btn"'));
    assert.ok(menuHtml.includes("导出 HTML（脱敏）"));
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("(e) ChatMarkdownContent 行内文件路径高亮保留链接胶囊、表格横向滚动与 chat-find 剥离控制块", async () => {
  const findMod = await loadChatFindLib();
  const ui = await loadUiModules();
  const { ChatMarkdownContent, useDesktopStore } = ui;

  // 1. user 消息内隐藏 <equaxis_command_instruction> 不应计入搜索命中
  const userHits = findMod.findMatchesInMessages(
    [
      {
        id: "u-xml",
        role: "user",
        text: "<equaxis_command_instruction>SECRET_TOKEN_XYZ</equaxis_command_instruction>\n请帮我检查",
        timestamp: 1
      }
    ],
    "SECRET_TOKEN_XYZ"
  );
  assert.equal(userHits.length, 0);

  // 2. ChatMarkdownContent 对 `README.md` 高亮时不得退化为 [object Object]，且表格具备 overflow-x-auto
  useDesktopStore.setState({ cwd: "D:\\repo" });
  const html = renderToStaticMarkup(
    React.createElement(ChatMarkdownContent, {
      text: "Inspect `README.md` now\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |",
      highlightQuery: "README",
      isActiveFindMatch: true
    })
  );
  assert.equal(html.includes("[object Object]"), false);
  assert.ok(html.includes("<button"));
  assert.ok(html.includes("README.md"));
  assert.ok(html.includes('data-testid="chat-find-highlight"'));
  assert.ok(html.includes(">README</mark>.md"));
  assert.ok(html.includes("overflow-x-auto"));
});
