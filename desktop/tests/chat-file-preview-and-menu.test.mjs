import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-chat-preview-menu-${process.pid}-`)
);

let mainModsPromise = null;
async function loadMainModules() {
  if (!mainModsPromise) {
    mainModsPromise = (async () => {
      const mainOut = path.join(cacheDir, "main-bundle.mjs");
      const res = await esbuild({
        stdin: {
          contents: [
            'export { WorkspaceAuthManager } from "./src/main/desktop-runtime/workspace-auth.ts";',
            'export { extractAbsFilePathsFromText, registerReadOnlyPathsFromMessages, registerReadOnlyPathsFromSessionRange, registerReadOnlyPathsFromEvent, authorizeReadOnlyTarget, readWorkspaceOrExternalFile, readWorkspaceOrExternalTree } from "./src/main/desktop-runtime/fs-read-ops.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: mainOut,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(mainOut).href);
    })();
  }
  return await mainModsPromise;
}

let uiModsPromise = null;
async function loadUiModules() {
  if (!uiModsPromise) {
    uiModsPromise = (async () => {
      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
            args.namespace === "zustand-wrapper"
              ? { path: "zustand", external: true }
              : { path: "zustand", namespace: "zustand-wrapper" }
          );
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => typeof fn !== "function"
                ? (inner) => create(inner)
                : realCreate((set, get, api) => {
                    api.getInitialState = () => api.getState();
                    return fn(set, get, api);
                  });
            `,
            loader: "js"
          }));
        }
      };

      const uiOut = path.join(cacheDir, "ui-bundle.mjs");
      const res = await esbuild({
        stdin: {
          contents: [
            'export { ChatFileContextMenu } from "./src/renderer/components/chat/ChatFileContextMenu.tsx";',
            'export { FileRichPreview, detectDualModePreviewKind, parseCsvPreviewRows, encodeSvgToDataUrl } from "./src/renderer/components/files/FileRichPreview.tsx";',
            'export { buildEditorSelectionQuote, EditorSelectionPopover, EditorContextMenu, getParentDirectoryPath, mergeTreeChildren } from "./src/renderer/components/files/EditorSelectionActions.tsx";',
            'export { FilesEditorPane } from "./src/renderer/components/FilesEditorPane.tsx";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: uiOut,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        plugins: [zustandWrapperPlugin],
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "react-markdown",
          "remark-gfm",
          "shiki"
        ],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(uiOut).href);
    })();
  }
  return await uiModsPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 忽略临时清理错误
  }
});

test("主进程 fs-read-ops: 支持工作区富媒体读取、跨工作区工具路径只读访问与敏感/越界拒绝", async (t) => {
  const {
    WorkspaceAuthManager,
    extractAbsFilePathsFromText,
    registerReadOnlyPathsFromMessages,
    registerReadOnlyPathsFromSessionRange,
    authorizeReadOnlyTarget,
    readWorkspaceOrExternalFile,
    readWorkspaceOrExternalTree
  } = await loadMainModules();

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-fs-read-ops-"));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const wsMain = path.join(tmpBase, "workspace-main");
  const repoOther = path.join(tmpBase, "repos", "box3d");
  const repoPaged = path.join(tmpBase, "repos", "paged-lib");
  const outUnregistered = path.join(tmpBase, "unregistered");
  fs.mkdirSync(path.join(wsMain, "assets"), { recursive: true });
  fs.mkdirSync(path.join(repoOther, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoOther, "docs"), { recursive: true });
  fs.mkdirSync(path.join(repoPaged, "docs"), { recursive: true });
  fs.mkdirSync(outUnregistered, { recursive: true });

  // 写入测试文件：PNG、PDF、跨工作区头文件 + 同目录兄弟文件、敏感 .env、未登记文件
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  const pngPath = path.join(wsMain, "assets", "pixel.png");
  fs.writeFileSync(pngPath, pngBytes);

  const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "utf8");
  const pdfPath = path.join(wsMain, "assets", "spec.pdf");
  fs.writeFileSync(pdfPath, pdfBytes);

  const solverPath = path.join(repoOther, "src", "solver.h");
  const mathPath = path.join(repoOther, "src", "math.h");
  fs.writeFileSync(solverPath, "#pragma once\nint solve3d();\n", "utf8");
  fs.writeFileSync(mathPath, "#pragma once\nfloat fast_dot();\n", "utf8");

  const secretEnv = path.join(repoOther, "src", ".env");
  fs.writeFileSync(secretEnv, "SECRET_TOKEN=topsecret\n", "utf8");

  const unregisteredTxt = path.join(outUnregistered, "notes.txt");
  fs.writeFileSync(unregisteredTxt, "should not be readable\n", "utf8");

  const auth = new WorkspaceAuthManager({
    defaultCwd: wsMain,
    projectsFile: path.join(tmpBase, "projects.json"),
    scratchSessionsDir: path.join(tmpBase, "scratch")
  });
  auth.authorizeWorkspace(wsMain);

  const mockNativeClient = {
    async fsRead({ root, relPath }) {
      const target = path.resolve(root, relPath);
      const buf = fs.readFileSync(target);
      return {
        path: target,
        relPath,
        content: buf.toString("utf8"),
        binary: false,
        truncated: false,
        byteLength: buf.length
      };
    },
    async fsTree() {
      return [{ name: "rust-default.txt", relPath: "rust-default.txt", kind: "file" }];
    }
  };

  // 1. 工作区 PNG / PDF 富媒体读取
  const pngRes = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "assets/pixel.png"
  });
  assert.equal(pngRes.mediaKind, "image");
  assert.equal(pngRes.mimeType, "image/png");
  assert.ok(pngRes.dataUrl?.startsWith("data:image/png;base64,"));
  assert.equal(pngRes.readOnlyExternal, false);

  const pdfRes = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "assets/spec.pdf"
  });
  assert.equal(pdfRes.mediaKind, "pdf");
  assert.equal(pdfRes.mimeType, "application/pdf");
  assert.ok(pdfRes.dataUrl?.startsWith("data:application/pdf;base64,"));
  assert.equal(pdfRes.readOnlyExternal, false);

  // 2. 通过会话工具记录注册跨工作区路径（含 JSON 转义反斜杠）后可只读读取目标及同目录兄弟文件
  registerReadOnlyPathsFromMessages(auth, [
    {
      id: "m-1",
      role: "assistant",
      text: "Checked solver header.",
      tools: [
        {
          id: "t-1",
          name: "read_file",
          status: "done",
          argsSummary: JSON.stringify({ path: solverPath })
        }
      ]
    }
  ]);

  const extSolver = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "src/solver.h",
    absPath: solverPath
  });
  assert.equal(extSolver.readOnlyExternal, true);
  assert.match(extSolver.content, /solve3d/);
  assert.equal(extSolver.relPath, "src/solver.h");

  const extSibling = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "src/math.h",
    absPath: mathPath
  });
  assert.equal(extSibling.readOnlyExternal, true);
  assert.match(extSibling.content, /fast_dot/);

  // 3. 敏感文件与未授权外部路径必须被拦截
  assert.equal(auth.authorizeReadOnlyPreviewPath(secretEnv), null);
  await assert.rejects(
    () =>
      readWorkspaceOrExternalFile(auth, mockNativeClient, {
        root: wsMain,
        relPath: ".env",
        absPath: secretEnv
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );

  await assert.rejects(
    () =>
      readWorkspaceOrExternalFile(auth, mockNativeClient, {
        root: wsMain,
        relPath: "notes.txt",
        absPath: unregisteredTxt
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );

  // 4. 跨工作区相对路径与浅层 BFS 回退、MSYS2 `/c/...` 提取、分段会话 JSONL 扫描与真实缺失拦截
  const simDocPath = path.join(repoOther, "docs", "simulation.md");
  const knownLimPath = path.join(repoOther, "docs", "known_limitations.md");
  fs.writeFileSync(simDocPath, "# Simulation Pipeline\n", "utf8");
  fs.writeFileSync(knownLimPath, "# Known Limitations\n", "utf8");
  fs.writeFileSync(path.join(repoPaged, "docs", "paged.md"), "# Paged Session Doc\n", "utf8");

  // 即使前端暂误传 workspace-main 下不存在的 absPath，仍应沿已登记跨仓根目录回退只读打开 docs/simulation.md
  const fallbackSim = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "docs/simulation.md",
    absPath: path.join(wsMain, "docs", "simulation.md")
  });
  assert.equal(fallbackSim.readOnlyExternal, true);
  assert.match(fallbackSim.content, /Simulation Pipeline/);

  // 裸文件名 known_limitations.md 应通过浅层有界 BFS 命中 repos/box3d/docs/known_limitations.md
  const bfsDoc = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "known_limitations.md"
  });
  assert.equal(bfsDoc.readOnlyExternal, true);
  assert.match(bfsDoc.content, /Known Limitations/);

  // 真正全范围都不存在的文件仍报 FILE_NOT_FOUND
  await assert.rejects(
    () =>
      readWorkspaceOrExternalFile(auth, mockNativeClient, {
        root: wsMain,
        relPath: "src/does-not-exist-anywhere.h"
      }),
    /FILE_NOT_FOUND/
  );

  // MSYS2 `/c/...` 路径提取
  const extractedMsys = extractAbsFilePathsFromText(
    "cd /c/Users/EDY/repos/box3d && wc -l docs/*.md",
    "win32"
  );
  assert.ok(extractedMsys.includes("C:/Users/EDY/repos/box3d"));

  // sessionsReadRange：从历史 JSONL 的早期 toolCall 与当前分页消息补充注册只读白名单
  const pagedSessionFile = path.join(tmpBase, "paged-session.jsonl");
  const pagedTargetAbs = path.join(repoPaged, "docs", "paged.md");
  fs.writeFileSync(
    pagedSessionFile,
    `${JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "read",
            arguments: { path: pagedTargetAbs }
          }
        ]
      }
    })}\n`,
    "utf8"
  );
  const authPaged = new WorkspaceAuthManager({
    defaultCwd: wsMain,
    projectsFile: path.join(tmpBase, "projects-paged.json"),
    scratchSessionsDir: path.join(tmpBase, "scratch-paged")
  });
  authPaged.authorizeWorkspace(wsMain);
  registerReadOnlyPathsFromSessionRange(authPaged, {
    sessionId: "s-paged",
    sessionPath: pagedSessionFile,
    messages: [],
    offset: 1,
    limit: 50,
    totalMessages: 2,
    hasMoreBefore: true,
    hasMoreAfter: false
  });
  const pagedRead = await readWorkspaceOrExternalFile(authPaged, mockNativeClient, {
    root: wsMain,
    relPath: "docs/paged.md",
    absPath: pagedTargetAbs
  });
  assert.equal(pagedRead.readOnlyExternal, true);
  assert.match(pagedRead.content, /Paged Session Doc/);

  // 5. URL 尾部禁止误判为 Windows 盘符路径（例如 https://en.wikipedia.org/wiki/Damping -> s:/...）
  assert.deepEqual(
    extractAbsFilePathsFromText(
      "See https://en.wikipedia.org/wiki/Damping and http://localhost:8080/test",
      "win32"
    ),
    []
  );

  // 6. 一键只读授权：无需手动选择目录即可将合法外部文件加入只读白名单，同时拦截敏感或不存在路径
  const oneClickDir = path.join(tmpBase, "one-click-ext");
  fs.mkdirSync(oneClickDir, { recursive: true });
  const oneClickFile = path.join(oneClickDir, "guide.md");
  fs.writeFileSync(oneClickFile, "# One Click Authorized\n", "utf8");
  const authOneClick = new WorkspaceAuthManager({
    defaultCwd: wsMain,
    projectsFile: path.join(tmpBase, "projects-oneclick.json"),
    scratchSessionsDir: path.join(tmpBase, "scratch-oneclick")
  });
  authOneClick.authorizeWorkspace(wsMain);
  assert.deepEqual(authorizeReadOnlyTarget(authOneClick, secretEnv), {
    ok: false,
    authorizedPath: null
  });
  assert.deepEqual(
    authorizeReadOnlyTarget(authOneClick, path.join(oneClickDir, "missing.md")),
    { ok: false, authorizedPath: null }
  );
  const authRes = authorizeReadOnlyTarget(authOneClick, oneClickFile);
  assert.equal(authRes.ok, true);
  assert.ok(authRes.authorizedPath);
  const afterOneClick = await readWorkspaceOrExternalFile(authOneClick, mockNativeClient, {
    root: wsMain,
    relPath: "guide.md",
    absPath: authRes.authorizedPath
  });
  assert.equal(afterOneClick.readOnlyExternal, true);
  assert.match(afterOneClick.content, /One Click Authorized/);

  // 7. fsTree 全量显示、跨工作区只读树以及 Zen 模式无限制浏览/读取，关闭 Zen 后立即收紧
  fs.mkdirSync(path.join(wsMain, ".git"), { recursive: true });
  fs.writeFileSync(path.join(wsMain, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(wsMain, ".env"), "LOCAL_KEY=1\n", "utf8");
  fs.mkdirSync(path.join(wsMain, "build"), { recursive: true });
  fs.writeFileSync(path.join(wsMain, "build", "out.bin"), "bin", "utf8");
  fs.mkdirSync(path.join(wsMain, "logs"), { recursive: true });
  fs.writeFileSync(path.join(wsMain, "logs", "debug.log"), "ok", "utf8");

  const defaultTree = await readWorkspaceOrExternalTree(auth, mockNativeClient, { root: wsMain });
  assert.equal(defaultTree[0]?.name, "rust-default.txt");

  const allTree = await readWorkspaceOrExternalTree(auth, mockNativeClient, {
    root: wsMain,
    includeAll: true
  });
  const gitNode = allTree.find((n) => n.name === ".git");
  const buildNode = allTree.find((n) => n.name === "build");
  const logsNode = allTree.find((n) => n.name === "logs");
  const envNode = allTree.find((n) => n.name === ".env");
  assert.ok(gitNode && gitNode.children === undefined, ".git 应展示但默认保持懒展开");
  assert.ok(buildNode && buildNode.children === undefined, "重型目录 build/ 应展示但默认保持懒展开");
  assert.ok(logsNode && logsNode.children?.some((c) => c.name === "debug.log"));
  assert.ok(envNode && envNode.kind === "file");

  const lazyBuildChildren = await readWorkspaceOrExternalTree(auth, mockNativeClient, {
    root: wsMain,
    relPath: "build",
    includeAll: true
  });
  assert.ok(lazyBuildChildren.some((c) => c.name === "out.bin"));

  const lazyGitChildren = await readWorkspaceOrExternalTree(auth, mockNativeClient, {
    root: wsMain,
    relPath: ".git",
    includeAll: true
  });
  assert.ok(lazyGitChildren.some((c) => c.name === "HEAD"));

  // 非 Zen 下允许只读外部目录树，但拒绝未授权外部目录
  const extRepoTree = await readWorkspaceOrExternalTree(auth, mockNativeClient, { root: repoOther });
  assert.ok(extRepoTree.some((n) => n.name === "src"));
  await assert.rejects(
    () => readWorkspaceOrExternalTree(auth, mockNativeClient, { root: outUnregistered }),
    /Unauthorized workspace/
  );

  // 开启 Zen 后允许浏览父目录及未授权目录、并直接预览敏感文件与外部文件；关闭 Zen 后立刻恢复严格校验
  auth.setSessionZenMode("s-zen", true);
  const zenParentTree = await readWorkspaceOrExternalTree(auth, mockNativeClient, {
    root: tmpBase,
    includeAll: true
  });
  assert.ok(zenParentTree.some((n) => n.name === "unregistered"));
  const zenUnregRead = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: "notes.txt",
    absPath: unregisteredTxt
  });
  assert.match(zenUnregRead.content, /should not be readable/);
  const zenSecretRead = await readWorkspaceOrExternalFile(auth, mockNativeClient, {
    root: wsMain,
    relPath: ".env",
    absPath: secretEnv
  });
  assert.match(zenSecretRead.content, /SECRET_TOKEN/);

  auth.setSessionZenMode("s-zen", false);
  await assert.rejects(
    () => readWorkspaceOrExternalTree(auth, mockNativeClient, { root: outUnregistered }),
    /Unauthorized workspace/
  );
  await assert.rejects(
    () =>
      readWorkspaceOrExternalFile(auth, mockNativeClient, {
        root: wsMain,
        relPath: ".env",
        absPath: secretEnv
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );
});

test("ChatFileContextMenu SSR: 工作区 HTML 与跨工作区文件呈现差异化菜单项", async () => {
  const { ChatFileContextMenu } = await loadUiModules();
  const noopActions = {
    onPreviewInPane() {},
    onOpenAppPreview() {},
    onRevealInFolder() {},
    onOpenSystemDefault() {},
    onInsertMention() {},
    onCopyPath() {}
  };

  const wsHtml = renderToStaticMarkup(
    React.createElement(ChatFileContextMenu, {
      target: {
        relPath: "preview/demo.html",
        absPath: "C:/repo/preview/demo.html",
        displayText: "preview/demo.html",
        isHtml: true,
        isExternal: false
      },
      left: 100,
      top: 120,
      locale: "zh",
      isElectron: true,
      onClose() {},
      actions: noopActions
    })
  );
  assert.match(wsHtml, /data-testid="chat-file-context-menu"/);
  assert.match(wsHtml, /在右侧检视台预览/);
  assert.match(wsHtml, /在应用预览面板打开/);
  assert.match(wsHtml, /在文件夹中显示/);
  assert.match(wsHtml, /使用系统默认程序打开/);
  assert.match(wsHtml, /作为 @引用 填入输入框/);
  assert.match(wsHtml, /复制绝对路径/);
  assert.match(wsHtml, /复制相对路径/);

  const extHtml = renderToStaticMarkup(
    React.createElement(ChatFileContextMenu, {
      target: {
        relPath: "preview/ext.html",
        absPath: "C:/other/preview/ext.html",
        displayText: "C:/other/preview/ext.html",
        isHtml: true,
        isExternal: true
      },
      left: 100,
      top: 120,
      locale: "zh",
      isElectron: true,
      onClose() {},
      actions: noopActions
    })
  );
  assert.match(extHtml, /在右侧检视台预览/);
  assert.doesNotMatch(extHtml, /在应用预览面板打开/);
  assert.match(extHtml, /C:\/other\/preview\/ext\.html/);
});

test("FileRichPreview: 双模式识别、CSV/SVG 工具函数与 Image/SVG/PDF/Markdown/CSV/Audio/Video SSR 渲染", async () => {
  const {
    FileRichPreview,
    detectDualModePreviewKind,
    parseCsvPreviewRows,
    encodeSvgToDataUrl
  } = await loadUiModules();

  assert.equal(detectDualModePreviewKind("docs/README.md"), "markdown");
  assert.equal(detectDualModePreviewKind("GUIDE.MARKDOWN"), "markdown");
  assert.equal(detectDualModePreviewKind("assets/badge.svg"), "svg");
  assert.equal(detectDualModePreviewKind("data/report.csv"), "csv");
  assert.equal(detectDualModePreviewKind("data/report.tsv"), "tsv");
  assert.equal(detectDualModePreviewKind("src/index.ts"), null);

  const svgUrl = encodeSvgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><text>测试</text></svg>');
  assert.ok(svgUrl.startsWith("data:image/svg+xml;base64,"));

  const csvParsed = parseCsvPreviewRows(
    'name,note,score\r\n"Alice, A.","He said ""hi""",10\r\nBob,ok,20\r\nCara,ok,30\r\n',
    { maxRows: 2 }
  );
  assert.deepEqual(csvParsed.headers, ["name", "note", "score"]);
  assert.equal(csvParsed.rows.length, 2);
  assert.equal(csvParsed.totalRows, 3);
  assert.equal(csvParsed.truncated, true);
  assert.equal(csvParsed.rows[0][0], "Alice, A.");
  assert.equal(csvParsed.rows[0][1], 'He said "hi"');

  // 1) 图片
  const imgHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/pixel.png",
        relPath: "assets/pixel.png",
        content: "",
        binary: true,
        truncated: false,
        byteLength: 68,
        mediaKind: "image",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAAA"
      },
      relPath: "assets/pixel.png",
      dualModeKind: null
    })
  );
  assert.match(imgHtml, /data-testid="file-image-preview"/);
  assert.match(imgHtml, /src="data:image\/png;base64,AAAA"/);

  // 2) SVG（通过 <img data:image/svg+xml;base64,...> 安全渲染）
  const svgHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/badge.svg",
        relPath: "assets/badge.svg",
        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        binary: false,
        truncated: false,
        byteLength: 42
      },
      relPath: "assets/badge.svg",
      draftContent: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>',
      dualModeKind: "svg"
    })
  );
  assert.match(svgHtml, /data-preview-kind="svg"/);
  assert.match(svgHtml, /src="data:image\/svg\+xml;base64,/);

  // 3) PDF 正常（SSR 占位）与超限降级
  const pdfNormalHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/spec.pdf",
        relPath: "spec.pdf",
        content: "",
        binary: true,
        truncated: false,
        byteLength: 100,
        mediaKind: "pdf",
        mimeType: "application/pdf",
        dataUrl: "data:application/pdf;base64,JVBERi0="
      },
      relPath: "spec.pdf",
      dualModeKind: null
    })
  );
  assert.match(pdfNormalHtml, /data-testid="file-pdf-preview-frame"/);
  assert.match(pdfNormalHtml, /正在加载 PDF 预览/);

  const pdfTooLargeHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/huge.pdf",
        relPath: "huge.pdf",
        content: "",
        binary: true,
        truncated: true,
        byteLength: 25 * 1024 * 1024,
        mediaKind: "pdf",
        mimeType: "application/pdf"
      },
      relPath: "huge.pdf",
      dualModeKind: null,
      onOpenSystemDefault() {}
    })
  );
  assert.match(pdfTooLargeHtml, /data-testid="file-pdf-too-large"/);
  assert.match(pdfTooLargeHtml, /文件体积过大/);
  assert.match(pdfTooLargeHtml, /使用系统默认程序打开/);

  // 4) Markdown
  const mdHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/README.md",
        relPath: "README.md",
        content: "# Equaxis Preview\n\n**bold** `code`",
        binary: false,
        truncated: false,
        byteLength: 35
      },
      relPath: "README.md",
      draftContent: "# Equaxis Preview\n\n**bold** `code`",
      dualModeKind: "markdown"
    })
  );
  assert.match(mdHtml, /data-testid="file-markdown-preview"/);
  assert.match(mdHtml, /<h1[^>]*>Equaxis Preview<\/h1>/);
  assert.match(mdHtml, /<strong>bold<\/strong>/);

  // 5) CSV（含 >200 行截断提示）
  const manyRows = ["colA,colB", ...Array.from({ length: 205 }, (_, i) => `k${i},v${i}`)].join("\n");
  const csvHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/metrics.csv",
        relPath: "metrics.csv",
        content: manyRows,
        binary: false,
        truncated: false,
        byteLength: manyRows.length
      },
      relPath: "metrics.csv",
      draftContent: manyRows,
      dualModeKind: "csv"
    })
  );
  assert.match(csvHtml, /data-testid="file-csv-preview"/);
  assert.match(csvHtml, /仅预览前 200 行（共 205 行）/);
  assert.match(csvHtml, /<th[^>]*>colA<\/th>/);

  // 6) Audio / Video
  const audioHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/clip.mp3",
        relPath: "clip.mp3",
        content: "",
        binary: true,
        truncated: false,
        byteLength: 10,
        mediaKind: "audio",
        mimeType: "audio/mpeg",
        dataUrl: "data:audio/mpeg;base64,AA=="
      },
      relPath: "clip.mp3",
      dualModeKind: null
    })
  );
  assert.match(audioHtml, /data-testid="file-audio-preview"/);
  assert.match(audioHtml, /<audio[^>]+controls/);

  const videoHtml = renderToStaticMarkup(
    React.createElement(FileRichPreview, {
      previewFile: {
        path: "/ws/demo.mp4",
        relPath: "demo.mp4",
        content: "",
        binary: true,
        truncated: false,
        byteLength: 10,
        mediaKind: "video",
        mimeType: "video/mp4",
        dataUrl: "data:video/mp4;base64,AA=="
      },
      relPath: "demo.mp4",
      dualModeKind: null
    })
  );
  assert.match(videoHtml, /data-testid="file-video-preview"/);
  assert.match(videoHtml, /<video[^>]+controls/);
});

test("FilesEditorPane & Store: Markdown 默认进预览、外部只读横幅与写保护、未授权错误展示目录授权按钮", async () => {
  const { FilesEditorPane, useDesktopStore } = await loadUiModules();
  const prevWindow = globalThis.window;
  let fsWriteCalls = 0;

  globalThis.window = {
    equaxis: {
      isElectron: true,
      async fsRead(params) {
        if (params.absPath === "C:/other/solver.h") {
          return {
            path: "C:/other/solver.h",
            relPath: "src/solver.h",
            absPath: "C:/other/solver.h",
            resolvedRoot: "C:/other",
            readOnlyExternal: true,
            content: "int solver();\n",
            binary: false,
            truncated: false,
            byteLength: 14
          };
        }
        if (params.relPath === "README.md") {
          return {
            path: "C:/ws/README.md",
            relPath: "README.md",
            absPath: "C:/ws/README.md",
            resolvedRoot: "C:/ws",
            readOnlyExternal: false,
            content: "# Title\n\nBody",
            binary: false,
            truncated: false,
            byteLength: 15
          };
        }
        throw new Error("Error invoking remote method 'equaxis:fsRead': Error: EXTERNAL_PATH_UNAUTHORIZED: /etc/passwd");
      },
      async fsWrite() {
        fsWriteCalls += 1;
        return true;
      }
    }
  };

  try {
    useDesktopStore.setState({
      cwd: "C:/ws",
      locale: "zh",
      sidebarView: "sessions",
      topMode: "code",
      editorDirty: {},
      editorDrafts: {},
      editorLoadError: null,
      editorLoadErrorKind: null,
      activeEditorPath: null,
      activeEditorAbsPath: null,
      previewFile: null
    });

    // 1. 打开 README.md：默认预览模式 + 切换按钮
    await useDesktopStore.getState().openFileEditor("README.md");
    const mdPaneHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.match(mdPaneHtml, /data-testid="files-preview-mode-toggle"/);
    assert.match(mdPaneHtml, /data-testid="file-markdown-preview"/);
    assert.doesNotMatch(mdPaneHtml, /data-testid="files-external-readonly-banner"/);

    // 2. 打开跨工作区只读文件：显示只读横幅 + 保存被 store 拦截
    await useDesktopStore.getState().openFileEditor("src/solver.h", { absPath: "C:/other/solver.h" });
    const extPaneHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.match(extPaneHtml, /data-testid="files-external-readonly-banner"/);
    assert.match(extPaneHtml, /跨工作区文件（只读）/);
    assert.match(extPaneHtml, /C:\/other\/solver\.h/);
    assert.match(extPaneHtml, /在文件夹中显示/);
    assert.match(extPaneHtml, /使用系统默认程序打开/);

    useDesktopStore.getState().setEditorDraft("src/solver.h", "mutated");
    const saved = await useDesktopStore.getState().saveFileEditor("src/solver.h");
    assert.equal(saved, false);
    assert.equal(fsWriteCalls, 0);

    // 3. 打开未授权路径：清洗 IPC 错误包装，分类为 unauthorized，渲染授权按钮
    await useDesktopStore.getState().openFileEditor("/etc/passwd", { absPath: "/etc/passwd" });
    const state = useDesktopStore.getState();
    assert.equal(state.editorLoadErrorKind, "unauthorized");
    assert.doesNotMatch(state.editorLoadError ?? "", /Error invoking remote method/);
    assert.doesNotMatch(state.editorLoadError ?? "", /EXTERNAL_PATH_UNAUTHORIZED/);

    const errPaneHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.match(errPaneHtml, /data-testid="files-authorize-folder-btn"/);
    assert.match(errPaneHtml, /一键授权并打开/);
    assert.match(errPaneHtml, /data-testid="files-pick-folder-btn"/);

    // 4. Zen 模式下展示「上一级目录」「显示全部文件」及「定位到 other」按钮
    await useDesktopStore.getState().openFileEditor("src/solver.h", { absPath: "C:/other/solver.h" });
    useDesktopStore.setState({ permissionMode: "zen" });
    const zenPaneHtml = renderToStaticMarkup(React.createElement(FilesEditorPane));
    assert.match(zenPaneHtml, /data-testid="files-tree-up-btn"/);
    assert.match(zenPaneHtml, /data-testid="files-tree-show-all-btn"/);
    assert.match(zenPaneHtml, /data-testid="files-tree-locate-external-btn"/);
    assert.match(zenPaneHtml, /定位到 other/);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("EditorSelectionActions & 树路径工具: 精确行号引用、选区悬浮条/右键菜单 SSR 与目录导航工具", async () => {
  const {
    buildEditorSelectionQuote,
    EditorSelectionPopover,
    EditorContextMenu,
    getParentDirectoryPath,
    mergeTreeChildren
  } = await loadUiModules();

  const lines = Array.from({ length: 75 }, (_, idx) => `LINE_${idx + 1} content`);
  const fullText = lines.join("\n");
  const startOffset = lines.slice(0, 58).join("\n").length + 1; // 行 59 开头
  const endOffsetWithTrailingNl = lines.slice(0, 69).join("\n").length + 1; // 拖选至第 69 行末尾换行

  const quote = buildEditorSelectionQuote({
    fullText,
    selectionStart: startOffset,
    selectionEnd: endOffsetWithTrailingNl,
    filePath: "C:/repo/src/solver.h",
    lang: "cpp"
  });
  assert.ok(quote);
  assert.equal(quote.startLine, 59);
  assert.equal(quote.endLine, 69);
  assert.equal(quote.lineRangeLabel, "59-69");
  assert.equal(quote.locationLabel, "C:/repo/src/solver.h:59-69");
  assert.match(quote.quoteText, /^C:\/repo\/src\/solver\.h:59-69\n```cpp\nLINE_59/);
  assert.match(quote.quoteText, /LINE_69 content\n```$/);

  assert.equal(getParentDirectoryPath("C:\\repo\\src"), "C:\\repo");
  assert.equal(getParentDirectoryPath("C:\\repo"), "C:\\");
  assert.equal(getParentDirectoryPath("C:\\"), null);
  assert.equal(getParentDirectoryPath("/a/b"), "/a");
  assert.equal(getParentDirectoryPath("/"), null);

  const merged = mergeTreeChildren(
    [{ name: ".git", relPath: ".git", kind: "dir" }],
    ".git",
    [{ name: "HEAD", relPath: ".git/HEAD", kind: "file" }]
  );
  assert.equal(merged[0].children?.[0]?.relPath, ".git/HEAD");

  const popHtml = renderToStaticMarkup(
    React.createElement(EditorSelectionPopover, {
      selection: quote,
      left: 200,
      top: 260,
      locale: "zh",
      onQuote() {},
      onSideAsk() {},
      onCopy() {}
    })
  );
  assert.match(popHtml, /data-testid="files-selection-popover"/);
  assert.match(popHtml, /引用 L59-69/);
  assert.match(popHtml, /旁路提问/);
  assert.match(popHtml, /复制选中内容/);

  const ctxHtml = renderToStaticMarkup(
    React.createElement(EditorContextMenu, {
      left: 180,
      top: 220,
      locale: "zh",
      relPath: "src/solver.h",
      absPath: "C:/repo/src/solver.h",
      selection: quote,
      isElectron: true,
      onClose() {},
      onQuoteSelection() {},
      onSideAskSelection() {},
      onCopySelection() {},
      onCopyLocation() {},
      onInsertFileMention() {},
      onCopyFilePath() {},
      onRevealInFolder() {},
      onOpenSystemDefault() {}
    })
  );
  assert.match(ctxHtml, /data-testid="files-editor-context-menu"/);
  assert.match(ctxHtml, /solver\.h:59-69/);
  assert.match(ctxHtml, /引用 L59-69/);
  assert.match(ctxHtml, /旁路提问/);
  assert.match(ctxHtml, /复制选中内容/);
  assert.match(ctxHtml, /复制路径与行号/);
  assert.match(ctxHtml, /作为 @引用 填入输入框/);
  assert.match(ctxHtml, /复制文件路径/);
  assert.match(ctxHtml, /在文件夹中显示/);
  assert.match(ctxHtml, /使用系统默认程序打开/);
});
