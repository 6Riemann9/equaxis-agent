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
    resolveChatFileTarget("D:/Windows/System32/cmd.exe", cwd, { allowExternalAbs: true }),
    null
  );
  assert.equal(
    resolveChatFileTarget("C:/Users/EDY/other/.env", cwd, { allowExternalAbs: true }),
    null
  );
  // 凭证保险库与敏感配置路径绝不可解析为可点击外部链接（含双斜杠、扩展前缀、MSYS、嵌套密钥目录）
  for (const unsafeAbs of [
    "C:/Users/alice/.equaxis/vault.json",
    "C:\\Users\\alice\\.equaxis\\agent\\auth.json",
    "C:/Users/alice/.equaxis/hub.token",
    "C:/Users/alice/.equaxis/pa-config.json",
    "/home/alice/.equaxis/vault.json",
    "/home/alice/.pi/agent/auth.json",
    "/home/alice/.netrc",
    "C:/Users/alice/.azure/accessTokens.json",
    // 双/多斜杠绕过
    "C://Windows/System32/win.ini",
    "C:\\\\Windows\\System32\\win.ini",
    "D://Windows/System32/drivers/etc/hosts.txt",
    "//etc/ssl/openssl.conf",
    "///etc/hosts.txt",
    "file:///%2Fetc/ssl/openssl.conf",
    "/private/etc/hosts.txt",
    // Windows 扩展长度/设备命名空间前缀与 MSYS/WSL 盘符路径
    "\\\\?\\C:\\Windows\\System32\\win.ini",
    "//?/C:/Windows/System32/win.ini",
    "//./C:/Windows/System32/win.ini",
    "file://localhost//?/C:/Windows/System32/win.ini",
    "/c/Windows/System32/win.ini",
    "/d/Windows/System32/win.ini",
    "/mnt/c/Windows/System32/win.ini",
    // .equaxis / .pi 嵌套敏感子目录
    "C:/Users/alice/.equaxis/secrets/openai.json",
    "C:/Users/alice/.equaxis/vault/master.json",
    "C:/Users/alice/.equaxis/tokens/github.txt",
    "C:/Users/alice/.equaxis/credentials/prod.json",
    "C:/Users/alice/.pi/secrets/keys.json"
  ]) {
    assert.equal(
      resolveChatFileTarget(unsafeAbs, cwd, { allowExternalAbs: true }),
      null,
      `外部敏感路径必须拦截: ${unsafeAbs}`
    );
  }
  const secretToolPaths = collectSessionToolFilePaths(
    [
      {
        id: "m-sec",
        role: "assistant",
        text: [
          "Read C:/Users/alice/.equaxis/vault.json",
          "D:/Windows/System32/config.ini",
          "C:/Users/alice/.equaxis/secrets/openai.json",
          "C:/Users/alice/.equaxis/vault/master.json",
          "//?/C:/Windows/System32/win.ini",
          "/c/Windows/System32/win.ini"
        ].join(" and "),
        timestamp: 1500
      }
    ],
    cwd
  );
  assert.equal(
    secretToolPaths.some((p) => /vault\.json|windows\/system32|secrets\/openai|vault\/master/i.test(p)),
    false,
    `collectSessionToolFilePaths 不得收录敏感外部路径: ${JSON.stringify(secretToolPaths)}`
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

  // 行号范围（如 src/contact_solver.c:395-460）正确剥离范围并提取起始行号
  assert.deepEqual(resolveChatFileTarget("src/contact_solver.c:395-460", "/home/u/ws"), {
    relPath: "src/contact_solver.c",
    displayText: "src/contact_solver.c:395-460",
    isHtml: false,
    line: 395
  });
  assert.deepEqual(resolveChatFileTarget("src/solver.c:29-30", "/home/u/ws"), {
    relPath: "src/solver.c",
    displayText: "src/solver.c:29-30",
    isHtml: false,
    line: 29
  });

  // MSYS2 / Git Bash `/c/...` 路径收集 + 跨工作区根目录推断（即使未直接点名 docs/simulation.md）
  const msysRepoPaths = collectSessionToolFilePaths(
    [
      {
        id: "m-msys",
        role: "assistant",
        text: "Inspected box3d repo",
        timestamp: 2000,
        tools: [
          {
            id: "t-bash",
            name: "bash",
            status: "done",
            argsSummary: "cd /c/Users/EDY/.gemini/antigravity/scratch/equaxis-manual-qa/repos/box3d && wc -l docs/*.md"
          }
        ]
      }
    ],
    cwd
  );
  assert.ok(
    msysRepoPaths.some((p) => p.toLowerCase().endsWith("repos/box3d")),
    `应从 bash /c/... 命令中提取 box3d 根目录，实际: ${JSON.stringify(msysRepoPaths)}`
  );

  const inferredDoc = resolveChatFileTarget("docs/simulation.md", cwd, {
    allowExternalAbs: true,
    workspaceRelPaths: wsRelPaths,
    sessionToolPaths: msysRepoPaths
  });
  assert.deepEqual(inferredDoc, {
    relPath: "docs/simulation.md",
    displayText: "docs/simulation.md",
    isHtml: false,
    absPath: "C:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-manual-qa\\repos\\box3d\\docs\\simulation.md",
    isExternal: true
  });

  // tool.output 中的 URL（如 https://en.wikipedia.org/wiki/Damping）不得误匹配为 s:/en.wikipedia.org/...
  // 且权威 tool.argsSummary 路径优先于 tool.output / 正文里的偶然绝对路径
  const mixedPaths = collectSessionToolFilePaths(
    [
      {
        id: "m-url",
        role: "assistant",
        text: "See https://en.wikipedia.org/wiki/Damping",
        timestamp: 3000,
        tools: [
          {
            id: "t-read-solver",
            name: "read",
            status: "done",
            argsSummary: box3dSolverAbs,
            output:
              "// Reference: https://en.wikipedia.org/wiki/Damping and http://localhost:3000/api\n// Author note: D:\\author-machine\\src\\old.h"
          }
        ]
      }
    ],
    cwd
  );
  assert.equal(
    mixedPaths.some((p) => /wikipedia\.org|localhost:3000|^s:/i.test(p)),
    false,
    `URL 不得被误判为 Windows 盘符路径，实际: ${JSON.stringify(mixedPaths)}`
  );
  const resolvedWithUrlNoise = resolveChatFileTarget("docs/simulation.md", cwd, {
    allowExternalAbs: true,
    workspaceRelPaths: wsRelPaths,
    sessionToolPaths: mixedPaths
  });
  assert.deepEqual(resolvedWithUrlNoise, {
    relPath: "docs/simulation.md",
    displayText: "docs/simulation.md",
    isHtml: false,
    absPath: "C:\\Users\\EDY\\.gemini\\antigravity\\scratch\\equaxis-manual-qa\\repos\\box3d\\docs\\simulation.md",
    isExternal: true
  });
});
