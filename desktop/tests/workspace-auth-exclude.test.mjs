import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { withProtocolEsbuildOptions } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-ws-auth-build-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时构建缓存失败时静默忽略
  }
});

const outFile = path.join(tmpBuildDir, "workspace-auth.mjs");
await build(
  withProtocolEsbuildOptions(
    {
      entryPoints: [
        path.join(desktopRoot, "src", "main", "desktop-runtime", "workspace-auth.ts")
      ],
      outfile: outFile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    },
    repoRoot
  )
);
const { WorkspaceAuthManager } = await import(pathToFileURL(outFile).href);

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "--initial-branch=main"], {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore"
  });
  fs.writeFileSync(path.join(dir, "README.md"), "# temp\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true, stdio: "ignore" });
}

test("desktop WorkspaceAuthManager 激活外部 Git 仓时自动写 .git/info/exclude 且不破坏非 Git 目录", (t) => {
  withIsolatedHome(t, "equaxis-ws-auth-home-");
  const base = makeTmp(t, "equaxis-ws-auth-");
  const extGit = path.join(base, "ext-project");
  const plainDir = path.join(base, "plain-project");
  fs.mkdirSync(extGit, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  initGitRepo(extGit);

  const mgr = new WorkspaceAuthManager({
    defaultCwd: extGit,
    projectsFile: path.join(base, "projects.json"),
    scratchSessionsDir: path.join(base, "scratch"),
    repoRoot
  });

  mgr.authorizeWorkspace(extGit, { initialWorkspace: true });
  const excludeText = fs.readFileSync(path.join(extGit, ".git", "info", "exclude"), "utf8");
  assert.ok(excludeText.includes(".equaxis/runtime/"));
  assert.equal(fs.existsSync(path.join(extGit, ".pi")), false);
  assert.equal(fs.existsSync(path.join(extGit, ".gitignore")), false);

  // 非 Git 目录授权时不得强行创建 .git / .pi / .gitignore
  mgr.authorizeWorkspace(plainDir, { initialWorkspace: false });
  assert.equal(fs.existsSync(path.join(plainDir, ".git")), false);
  assert.equal(fs.existsSync(path.join(plainDir, ".pi")), false);
  assert.equal(fs.existsSync(path.join(plainDir, ".gitignore")), false);
});

test("normalizePathForCompare 线性裁切尾部斜杠、保留根路径并与 WorkspaceAuthManager 复用一致", async (t) => {
  const pathsOut = path.join(tmpBuildDir, "paths-and-env.mjs");
  await build(
    withProtocolEsbuildOptions(
      {
        entryPoints: [
          path.join(desktopRoot, "src", "main", "projects-service", "paths-and-env.ts")
        ],
        outfile: pathsOut,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        external: ["electron"],
        logLevel: "silent"
      },
      repoRoot
    )
  );
  const { normalizePathForCompare } = await import(pathToFileURL(pathsOut).href);

  const base = makeTmp(t, "equaxis-norm-");
  const expected = process.platform === "win32" ? path.resolve(base).toLowerCase() : path.resolve(base);
  assert.equal(normalizePathForCompare(base), expected);
  assert.equal(normalizePathForCompare(`${base}/`), expected);
  assert.equal(normalizePathForCompare(`${base}///`), expected);
  if (process.platform === "win32") {
    assert.equal(normalizePathForCompare(`${base}\\\\\\`), expected);
    assert.equal(normalizePathForCompare(`${base}/\\/`), expected);
    assert.equal(normalizePathForCompare(base.toUpperCase()), expected);
  }

  // 根路径本身不得被裁切为空串
  const fsRoot = path.parse(path.resolve(base)).root;
  const expectedRoot = process.platform === "win32" ? fsRoot.toLowerCase() : fsRoot;
  assert.equal(normalizePathForCompare(fsRoot), expectedRoot);
  assert.equal(normalizePathForCompare(`${fsRoot}${"/".repeat(8)}`), expectedRoot);

  // 超长连续尾部斜杠应在线性时间内返回且无回溯
  const hugeTrailing = `${base}${"/".repeat(50_000)}`;
  assert.equal(normalizePathForCompare(hugeTrailing), expected);

  // WorkspaceAuthManager 应与 normalizePathForCompare 保持一致的尾部斜杠归一化
  withIsolatedHome(t, "equaxis-norm-home-");
  const mgr = new WorkspaceAuthManager({
    defaultCwd: base,
    projectsFile: path.join(base, "projects.json"),
    scratchSessionsDir: path.join(base, "scratch"),
    repoRoot
  });
  mgr.authorizeWorkspace(`${base}/`, { initialWorkspace: true });
  assert.equal(mgr.isAuthorizedPath(base), true);
  assert.equal(mgr.isAuthorizedPath(`${base}///`), true);
  if (process.platform === "win32") {
    assert.equal(mgr.isAuthorizedPath(base.toUpperCase()), true);
  }
  assert.equal(mgr.isScratchWorkspace(`${path.join(base, "scratch")}///`), true);
});
