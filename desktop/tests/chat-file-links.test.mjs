import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const { isHtmlFilePath, resolveChatFileTarget, shouldAutoPreviewWrittenHtml } =
  await loadRendererLibModule("chat-file-links");

test("resolveChatFileTarget parses workspace absolute, file://, and relative paths cleanly", () => {
  const winCwd = "C:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-agent";

  assert.deepEqual(
    resolveChatFileTarget(
      "C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent/snake.html",
      winCwd
    ),
    {
      relPath: "snake.html",
      displayText: "C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent/snake.html",
      isHtml: true
    }
  );

  assert.deepEqual(
    resolveChatFileTarget(
      "c:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-agent\\demos\\app.htm",
      winCwd
    ),
    {
      relPath: "demos/app.htm",
      displayText: "c:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-agent\\demos\\app.htm",
      isHtml: true
    }
  );

  assert.deepEqual(
    resolveChatFileTarget(
      "file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent/snake.html",
      winCwd
    ),
    {
      relPath: "snake.html",
      displayText: "file:///C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent/snake.html",
      isHtml: true
    }
  );

  const posixCwd = "/home/user/equaxis-agent";
  assert.deepEqual(
    resolveChatFileTarget("/home/user/equaxis-agent/desktop/src/App.tsx:42", posixCwd),
    {
      relPath: "desktop/src/App.tsx",
      displayText: "/home/user/equaxis-agent/desktop/src/App.tsx:42",
      isHtml: false,
      line: 42
    }
  );

  assert.deepEqual(resolveChatFileTarget("./sub/index.htm", posixCwd), {
    relPath: "sub/index.htm",
    displayText: "./sub/index.htm",
    isHtml: true
  });

  assert.deepEqual(resolveChatFileTarget("docs/guide.md#L10-L20", posixCwd), {
    relPath: "docs/guide.md",
    displayText: "docs/guide.md#L10-L20",
    isHtml: false,
    line: 10
  });

  assert.equal(isHtmlFilePath("snake.html"), true);
  assert.equal(isHtmlFilePath("sub/index.HTM"), true);
  assert.equal(isHtmlFilePath("src/App.tsx"), false);
});

test("resolveChatFileTarget rejects out-of-workspace paths and non-file inline code snippets", () => {
  const cwd = "C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent";

  assert.equal(resolveChatFileTarget("../outside.html", cwd), null);
  assert.equal(resolveChatFileTarget("C:/Windows/System32/drivers/etc/hosts", cwd), null);
  assert.equal(resolveChatFileTarget("C:/Users/EDY/other-repo/snake.html", cwd), null);
  assert.equal(resolveChatFileTarget("0xC0000142", cwd), null);
  assert.equal(resolveChatFileTarget("npm run dev", cwd), null);
  assert.equal(resolveChatFileTarget("localStorage", cwd), null);
  assert.equal(resolveChatFileTarget("devicePixelRatio", cwd), null);
  assert.equal(resolveChatFileTarget("console.log", cwd), null);
  assert.equal(resolveChatFileTarget("v6.2.0", cwd), null);
  assert.equal(resolveChatFileTarget("127.0.0.1", cwd), null);
  assert.equal(resolveChatFileTarget("https://example.com/snake.html", cwd), null);
  assert.equal(resolveChatFileTarget("feat/preview-branch", cwd), null);
});

test("shouldAutoPreviewWrittenHtml triggers only for safe active workspace HTML writes without overriding dev server", () => {
  const cwd = "C:/Users/EDY/.gemini/antigravity/scratch/equaxis-agent";

  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write_file",
      argsSummary: `${cwd}/snake.html`,
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: null
    }),
    "snake.html"
  );

  // 静态预览更新自身或新建另一个 HTML 允许自动切换刷新
  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write",
      argsSummary: "snake.html",
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: { status: "running", mode: "static" }
    }),
    "snake.html"
  );

  // 非写入工具、非 HTML、测试/构建目录、或运行中的 dev server（script）均不应自动接管
  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "read",
      argsSummary: "snake.html",
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: null
    }),
    null
  );

  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write_file",
      argsSummary: "tests/demo.html",
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: null
    }),
    null
  );

  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write_file",
      argsSummary: "dist/index.html",
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: null
    }),
    null
  );

  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write_file",
      argsSummary: "snake.html",
      status: "done",
      cwd,
      isActiveSession: true,
      topMode: "code",
      sidebarView: "sessions",
      previewState: { status: "running", mode: "script" }
    }),
    null
  );

  assert.equal(
    shouldAutoPreviewWrittenHtml({
      toolName: "write_file",
      argsSummary: "snake.html",
      status: "done",
      cwd,
      isActiveSession: false,
      topMode: "code",
      sidebarView: "sessions",
      previewState: null
    }),
    null
  );
});
