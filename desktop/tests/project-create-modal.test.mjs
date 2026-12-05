import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tempDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-proj-modal-${process.pid}-`));

let compiledPromise = null;
async function loadModule() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const outfile = path.join(tempDir, "ProjectCreateModal.mjs");
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "components", "ProjectCreateModal.tsx")
        ],
        outfile,
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*"
        ],
        logLevel: "silent"
      });
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // 忽略清理异常
  }
});

test("ProjectCreateModal 纯函数正确推导上级目录、校验文件夹名称并拼接路径", async () => {
  const { deriveDefaultParentDir, sanitizeNewFolderName, joinProjectPath } = await loadModule();

  // 1. Windows 与 POSIX 上级目录推导
  assert.equal(deriveDefaultParentDir("D:\\test\\equaxis-agent"), "D:\\test");
  assert.equal(deriveDefaultParentDir("D:\\test\\equaxis-agent\\"), "D:\\test");
  assert.equal(deriveDefaultParentDir("D:\\equaxis-agent"), "D:\\");
  assert.equal(deriveDefaultParentDir("D:\\"), "D:\\");
  assert.equal(deriveDefaultParentDir("/Users/dev/equaxis"), "/Users/dev");
  assert.equal(deriveDefaultParentDir("/equaxis"), "/");
  assert.equal(deriveDefaultParentDir(""), "");

  // 2. 新建文件夹名称校验
  assert.deepEqual(sanitizeNewFolderName("  my-app "), { ok: true, name: "my-app" });
  assert.equal(sanitizeNewFolderName("").ok, false);
  assert.equal(sanitizeNewFolderName("   ").ok, false);
  assert.equal(sanitizeNewFolderName(".").ok, false);
  assert.equal(sanitizeNewFolderName("..").ok, false);
  assert.equal(sanitizeNewFolderName("foo/bar").ok, false);
  assert.equal(sanitizeNewFolderName("foo\\bar").ok, false);
  assert.equal(sanitizeNewFolderName("bad:name").ok, false);
  assert.equal(sanitizeNewFolderName("bad*name").ok, false);
  assert.equal(sanitizeNewFolderName("trailing.").ok, false);

  // 3. 安全路径拼接
  assert.equal(joinProjectPath("D:\\test", "my-app"), "D:\\test\\my-app");
  assert.equal(joinProjectPath("D:\\test\\", "my-app"), "D:\\test\\my-app");
  assert.equal(joinProjectPath("D:\\", "my-app"), "D:\\my-app");
  assert.equal(joinProjectPath("/Users/dev", "my-app"), "/Users/dev/my-app");
  assert.equal(joinProjectPath("/", "my-app"), "/my-app");
});
