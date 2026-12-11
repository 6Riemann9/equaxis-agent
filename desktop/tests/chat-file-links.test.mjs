import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const {
  isHtmlFilePath,
  resolveChatFileTarget,
  shouldAutoPreviewWrittenHtml,
  flattenFileTreeRelPaths,
  collectSessionToolFilePaths
} = await loadRendererLibModule("chat-file-links");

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

test("resolveChatFileTarget with options supports cross-workspace absolute paths, sessionToolPaths, and media exts", () => {
  const cwd = "C:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-manual-qa\\workspace-main";
  const box3dSolverAbs = "C:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-manual-qa\\repos\\box3d\\src\\solver.h";

  const toolPaths = collectSessionToolFilePaths([
    {
      id: "m-1",
      role: "assistant",
      text: "Check `src/solver.h` and `assets/diagram.png`",
      timestamp: 1000,
      tools: [
        {
          id: "t-1",
          name: "read",
          status: "done",
          argsSummary: JSON.stringify({ path: box3dSolverAbs })
        }
      ]
    }
  ]);
  assert.ok(toolPaths.some((p) => p.toLowerCase().endsWith("repos/box3d/src/solver.h")));

  const wsRelPaths = flattenFileTreeRelPaths([
    { name: "src", relPath: "src", kind: "dir", children: [{ name: "math.mjs", relPath: "src/math.mjs", kind: "file" }] },
    { name: "docs", relPath: "docs", kind: "dir", children: [{ name: "spec.pdf", relPath: "docs/spec.pdf", kind: "file" }] }
  ]);

  // 相对路径 src/solver.h 不在 workspace-main，命中本会话 tools 里的跨仓真实路径
  const crossRel = resolveChatFileTarget("src/solver.h", cwd, {
    allowExternalAbs: true,
    workspaceRelPaths: wsRelPaths,
    sessionToolPaths: toolPaths
  });
  assert.deepEqual(crossRel, {
    relPath: "src/solver.h",
    displayText: "src/solver.h",
    isHtml: false,
    absPath: box3dSolverAbs,
    isExternal: true
  });

  // 跨工作区绝对路径与富媒体 PDF/图片也支持解析，且过滤系统敏感路径
  const extAbs = resolveChatFileTarget("C:/Users/EDY/other-repo/report.pdf#L2", cwd, {
    allowExternalAbs: true,
    workspaceRelPaths: wsRelPaths,
    sessionToolPaths: toolPaths
  });
  assert.deepEqual(extAbs, {
    relPath: "other-repo/report.pdf",
    displayText: "C:/Users/EDY/other-repo/report.pdf#L2",
    isHtml: false,
    line: 2,
    absPath: "C:\\Users\\EDY\\other-repo\\report.pdf",
    isExternal: true
  });

  assert.equal(
    resolveChatFileTarget("C:/Windows/System32/drivers/etc/hosts", cwd, { allowExternalAbs: true }),
    null
  );
  assert.equal(
    resolveChatFileTarget("C:/Users/EDY/other/.env", cwd, { allowExternalAbs: true }),
    null
  );

  // 工作区自身文件优先匹配工作区内部而非外部
  const insidePdf = resolveChatFileTarget("spec.pdf", cwd, {
    allowExternalAbs: true,
    workspaceRelPaths: wsRelPaths,
    sessionToolPaths: toolPaths
  });
  assert.deepEqual(insidePdf, {
    relPath: "docs/spec.pdf",
    displayText: "spec.pdf",
    isHtml: false,
    absPath: `${cwd}\\docs\\spec.pdf`,
    isExternal: false
  });
});
