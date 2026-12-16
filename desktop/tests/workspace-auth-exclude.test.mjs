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
