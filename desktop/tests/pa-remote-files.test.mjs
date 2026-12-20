import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { listNodeWorkspaceFiles, readNodeWorkspaceFile } from "../../src/pa-relay/files-ops.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-pa-files-test-${process.pid}`
);
let nodeFilesPromise = null;
let cleanupRegistered = false;

async function loadNodeFilesModule() {
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.on("exit", () => {
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // catch-ok: 测试退出清理临时缓存目录
      }
    });
  }
  if (!nodeFilesPromise) {
    nodeFilesPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "main", "pa-fleet", "node-files.ts")],
        outfile: path.join(cacheDir, "node-files.mjs"),
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: {
          ...getProtocolEsbuildAlias(repoRoot)
        },
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
      return import(pathToFileURL(path.join(cacheDir, "node-files.mjs")).href);
    })();
  }
  return nodeFilesPromise;
}

function createFixtureWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-files-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "eq-pa-outside-"));
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "nested", "deep"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });

  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(root, "README.md"), "# Demo\nToken: sk-test-secret-1234567890abcdef\n");
  fs.writeFileSync(path.join(root, "src", "nested", "deep", "app.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(root, "assets", "tiny.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  fs.writeFileSync(path.join(root, "assets", "big.pdf"), Buffer.alloc(360 * 1024, 0x25));
  fs.writeFileSync(path.join(root, "assets", "raw.bin"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
  fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");

  return {
    root,
    outside,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  };
}

test("PA remote files (desktop + CLI uplink): 目录过滤、懒展开、越界拦截、脱敏与媒体帧预算", async () => {
  const { listWorkspaceFilesSafe, readWorkspaceFileSafe } = await loadNodeFilesModule();
  const fx = createFixtureWorkspace();

  try {
    for (const [label, listFn, readFn] of [
      ["desktop node-files", listWorkspaceFilesSafe, readWorkspaceFileSafe],
      ["cli files-ops", listNodeWorkspaceFiles, (cwd, file) => readNodeWorkspaceFile(cwd, file)]
    ]) {
      // 1. 过滤 .git / node_modules，depth=2 下 src/nested/deep 保留 children: undefined 供懒展开
      const tree = listFn(fx.root, { maxDepth: 2 });
      assert.equal(tree.ok, true, label);
      const topNames = tree.nodes.map((n) => n.name);
      assert.equal(topNames.includes(".git"), false, label);
      assert.equal(topNames.includes("node_modules"), false, label);
      assert.equal(topNames.includes("README.md"), true, label);

      const srcNode = tree.nodes.find((n) => n.name === "src");
      const nestedNode = srcNode?.children?.find((n) => n.name === "nested");
      const deepNode = nestedNode;
      assert.equal(deepNode?.children, undefined, `${label}: depth=2 子目录应保持未展开以支持懒加载`);

      const subTree = listFn(fx.root, { dirPath: "src/nested", maxDepth: 2 });
      assert.equal(subTree.ok, true, label);
      assert.equal(subTree.nodes[0]?.name, "deep", label);
      assert.equal(subTree.nodes[0]?.children?.[0]?.relPath, "src/nested/deep/app.ts", label);

      // 2. 路径穿越拦截
      if (label === "desktop node-files") {
        const badRead = readFn(fx.root, "../secret.txt");
        assert.equal(badRead.ok, false);
        const badList = listFn(fx.root, { dirPath: "../" });
        assert.equal(badList.ok, false);
      } else {
        assert.throws(() => readFn(fx.root, "../secret.txt"), /.*/);
        assert.throws(() => listFn(fx.root, { dirPath: "../" }), /.*/);
      }

      // 3. 文本脱敏与行数统计
      const md = readFn(fx.root, "README.md");
      assert.equal(md.ok, true, label);
      assert.equal(md.file?.binary, false, label);
      assert.equal(md.file?.content.includes("sk-test-secret-1234567890abcdef"), false, label);

      // 4. 小 PNG 图片生成 dataUrl；超大 PDF（>350KB）标记 truncated 保护 512KB WS 帧
      const png = readFn(fx.root, "assets/tiny.png");
      assert.equal(png.ok, true, label);
      assert.equal(png.file?.mediaKind, "image", label);
      assert.match(png.file?.dataUrl ?? "", /^data:image\/png;base64,/);

      const bigPdf = readFn(fx.root, "assets/big.pdf");
      assert.equal(bigPdf.ok, true, label);
      assert.equal(bigPdf.file?.mediaKind, "pdf", label);
      assert.equal(bigPdf.file?.truncated, true, label);
      assert.equal(bigPdf.file?.dataUrl, undefined, label);

      // 5. 含 NUL 字节普通二进制文件标识 binary: true
      const rawBin = readFn(fx.root, "assets/raw.bin");
      assert.equal(rawBin.ok, true, label);
      assert.equal(rawBin.file?.binary, true, label);
    }
  } finally {
    fx.cleanup();
  }
});

test("PA remote files (desktop node-files + CLI files-ops): 统一拦截 Windows 保留设备名、NTFS ADS、尾部点空、控制字符与符号链接逃逸", async () => {
  const { listWorkspaceFilesSafe, readWorkspaceFileSafe } = await loadNodeFilesModule();
  const fx = createFixtureWorkspace();
  let symlinkCreated = false;
  try {
    try {
      fs.symlinkSync(
        fx.outside,
        path.join(fx.root, "escape-link"),
        process.platform === "win32" ? "junction" : "dir"
      );
      symlinkCreated = true;
    } catch {
      // catch-ok: 受限环境无符号链接/联接创建权限时仅跳过符号链接子断言
      symlinkCreated = false;
    }

    const forbiddenPaths = [
      "CON",
      "NUL",
      "COM1.txt",
      "src/LPT1.log",
      "README.md:hidden",
      "src:ads/app.ts",
      "README.md.",
      "src /nested/deep/app.ts",
      "README\u0000.md",
      ...(symlinkCreated ? ["escape-link/secret.txt"] : [])
    ];

    for (const badPath of forbiddenPaths) {
      const deskRead = readWorkspaceFileSafe(fx.root, badPath);
      assert.equal(deskRead.ok, false, `desktop node-files read must block "${badPath}"`);
      assert.equal(deskRead.file, undefined);
      assert.ok(deskRead.error, `desktop node-files should return error for "${badPath}"`);

      if (badPath.includes("\0")) {
        const cliRes = readNodeWorkspaceFile(fx.root, badPath);
        assert.equal(cliRes.ok, false, `cli files-ops read must block NUL path`);
      } else {
        assert.throws(
          () => readNodeWorkspaceFile(fx.root, badPath),
          /.*/,
          `cli files-ops read must block "${badPath}"`
        );
      }
    }

    const forbiddenDirs = [
      "CON",
      "src:ads",
      "src.",
      "src\u0000",
      ...(symlinkCreated ? ["escape-link"] : [])
    ];
    for (const badDir of forbiddenDirs) {
      const deskList = listWorkspaceFilesSafe(fx.root, { dirPath: badDir });
      assert.equal(deskList.ok, false, `desktop node-files list must block "${badDir}"`);
      if (badDir.includes("\0")) {
        const cliList = listNodeWorkspaceFiles(fx.root, { dirPath: badDir });
        assert.equal(cliList.ok, false, `cli files-ops list must block NUL dir`);
      } else {
        assert.throws(
          () => listNodeWorkspaceFiles(fx.root, { dirPath: badDir }),
          /.*/,
          `cli files-ops list must block "${badDir}"`
        );
      }
    }

    // 根目录扫描不得将指向工作区外的符号链接/目录联接泄露为可浏览子节点
    if (symlinkCreated) {
      const rootTree = listWorkspaceFilesSafe(fx.root, { maxDepth: 2 });
      assert.equal(rootTree.ok, true);
      assert.equal(
        rootTree.nodes.some((n) => n.name === "escape-link"),
        false,
        "escape-link pointing outside workspace must not be listed"
      );
    }
  } finally {
    fx.cleanup();
  }
});
