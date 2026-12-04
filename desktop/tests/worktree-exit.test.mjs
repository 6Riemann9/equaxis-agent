import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-worktree-exit-test-${process.pid}`
);

let modPromise = null;
async function loadWorktreeExit() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "worktree-exit.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "worktree-exit.mjs")).href);
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

function makeWt(overrides = {}) {
  return {
    path: "C:\\work\\repo-wt-feat",
    branch: "feat/demo",
    head: "1111111111111111111111111111111111111111",
    isMain: false,
    bare: false,
    locked: false,
    prunable: false,
    dirty: false,
    changedCount: 0,
    ...overrides
  };
}

test("normalizeWorktreePath normalizes Windows slashes, verbatim prefixes, trailing slashes, and drive case", async () => {
  const m = await loadWorktreeExit();

  assert.equal(
    m.normalizeWorktreePath("\\\\?\\C:\\Users\\EDY\\Repo-WT-1\\"),
    "c:/users/edy/repo-wt-1"
  );
  assert.equal(
    m.normalizeWorktreePath("c:/users/edy/Repo-WT-1///"),
    "c:/users/edy/repo-wt-1"
  );
  assert.equal(m.normalizeWorktreePath("C:\\"), "c:/");
  assert.equal(m.normalizeWorktreePath("c:"), "c:/");
  assert.equal(m.normalizeWorktreePath("/tmp/equaxis/wt-1/"), "/tmp/equaxis/wt-1");
  assert.notEqual(
    m.normalizeWorktreePath("/tmp/Equaxis/wt-1"),
    m.normalizeWorktreePath("/tmp/equaxis/wt-1")
  );
  assert.equal(m.normalizeWorktreePath("   "), "");
});

test("findSessionWorktree matches isolated worktree with normalized path and excludes main/bare", async () => {
  const m = await loadWorktreeExit();

  const mainWt = makeWt({
    path: "C:\\Projects\\equaxis-agent",
    branch: "main",
    isMain: true
  });
  const bareWt = makeWt({
    path: "C:\\Projects\\equaxis-bare.git",
    branch: "(detached)",
    bare: true
  });
  const featureWt = makeWt({
    path: "C:\\Projects\\equaxis-agent-wt-feat-auth",
    branch: "feat/auth",
    dirty: true,
    changedCount: 2
  });

  const list = [mainWt, bareWt, featureWt];

  // Windows 盘符大小写、斜杠方向、末尾斜杠与 verbatim 前缀均应精确命中隔离 worktree
  assert.equal(
    m.findSessionWorktree("c:/projects/equaxis-agent-wt-feat-auth/", list),
    featureWt
  );
  assert.equal(
    m.findSessionWorktree("\\\\?\\C:\\Projects\\Equaxis-Agent-WT-Feat-Auth", list),
    featureWt
  );

  // 严格排除 isMain === true 与 bare === true
  assert.equal(m.findSessionWorktree("c:/projects/equaxis-agent/", list), null);
  assert.equal(m.findSessionWorktree("C:\\Projects\\equaxis-bare.git", list), null);

  // 空路径、子路径或未知路径应返回 null
  assert.equal(m.findSessionWorktree("", list), null);
  assert.equal(m.findSessionWorktree("C:\\Projects\\equaxis-agent-wt-feat-auth\\src", list), null);
  assert.equal(m.findSessionWorktree("C:\\Projects\\other", list), null);
  assert.equal(m.findSessionWorktree("C:\\Projects\\equaxis-agent-wt-feat-auth", []), null);
});

test("findMainWorktree and resolveMainBranch resolve non-bare main branch safely", async () => {
  const m = await loadWorktreeExit();

  const list = [
    makeWt({ path: "C:\\repo", branch: "master", isMain: true }),
    makeWt({ path: "C:\\repo-wt-1", branch: "feat/one", isMain: false })
  ];
  assert.equal(m.findMainWorktree(list)?.path, "C:\\repo");
  assert.equal(m.resolveMainBranch(list), "master");

  assert.equal(
    m.resolveMainBranch([makeWt({ path: "C:\\repo", branch: "(detached)", isMain: true })]),
    "main"
  );
  assert.equal(m.resolveMainBranch([]), "main");
});

test("resolveWorktreeExitPlan distinguishes none, auto-clean, and prompt-dirty", async () => {
  const m = await loadWorktreeExit();

  for (const action of ["archive", "delete"]) {
    assert.equal(m.resolveWorktreeExitPlan(action, null), "none");
    assert.equal(m.resolveWorktreeExitPlan(action, undefined), "none");
    assert.equal(m.resolveWorktreeExitPlan(action, makeWt({ isMain: true })), "none");
    assert.equal(m.resolveWorktreeExitPlan(action, makeWt({ bare: true })), "none");

    assert.equal(
      m.resolveWorktreeExitPlan(action, makeWt({ dirty: false, changedCount: 0 })),
      "auto-clean"
    );

    assert.equal(
      m.resolveWorktreeExitPlan(action, makeWt({ dirty: true, changedCount: 3 })),
      "prompt-dirty"
    );
    assert.equal(
      m.resolveWorktreeExitPlan(action, makeWt({ dirty: true, changedCount: 0 })),
      "prompt-dirty"
    );
    assert.equal(
      m.resolveWorktreeExitPlan(action, makeWt({ dirty: false, changedCount: 1 })),
      "prompt-dirty"
    );
  }
});

test("buildWorktreeExitAgentPrompt produces safe merge and PR prompts with branch names", async () => {
  const m = await loadWorktreeExit();

  const mergeZh = m.buildWorktreeExitAgentPrompt("merge", "feat/exit-wizard", "main", "zh");
  assert.match(mergeZh, /feat\/exit-wizard/);
  assert.match(mergeZh, /main/);
  assert.match(mergeZh, /git status/);
  assert.match(mergeZh, /git merge --no-ff/);
  assert.match(mergeZh, /冲突/);

  const prZh = m.buildWorktreeExitAgentPrompt("pr", "feat/exit-wizard", "develop", "zh");
  assert.match(prZh, /feat\/exit-wizard/);
  assert.match(prZh, /develop/);
  assert.match(prZh, /gh pr create --base develop/);
  assert.match(prZh, /Pull Request|PR/);

  const mergeEn = m.buildWorktreeExitAgentPrompt("merge", "feat/api", "main", "en");
  assert.match(mergeEn, /feat\/api/);
  assert.match(mergeEn, /git merge --no-ff/);

  const prEn = m.buildWorktreeExitAgentPrompt("pr", "(detached)", "", "en");
  assert.match(prEn, /detached/i);
  assert.match(prEn, /gh pr create --base main/);
});

const { NativeClient, resolveNativeBinaryPath } = await loadMainModule("native-client");
const realNativeResolution = resolveNativeBinaryPath(desktopRoot, undefined, repoRoot);

test(
  "5-way concurrent Git Worktree isolation stress acceptance via real equaxis-native",
  { skip: !realNativeResolution.path },
  async (t) => {
    const m = await loadWorktreeExit();
    const sandboxParent = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wt-5way-"));
    const mainRepo = path.join(sandboxParent, "main-repo");
    fs.mkdirSync(mainRepo, { recursive: true });

    const runGit = (args, cwd = mainRepo) =>
      execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" });

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.email", "stress@equaxis.dev"]);
    runGit(["config", "user.name", "Equaxis Stress"]);
    runGit(["config", "core.autocrlf", "false"]);

    fs.writeFileSync(path.join(mainRepo, ".gitignore"), ".env.local\n", "utf8");
    fs.writeFileSync(path.join(mainRepo, ".worktreeinclude"), ".env.local\n", "utf8");
    fs.writeFileSync(path.join(mainRepo, "shared.txt"), "baseline-line\n", "utf8");
    runGit(["add", "."]);
    runGit(["commit", "-m", "initial commit"]);
    fs.writeFileSync(path.join(mainRepo, ".env.local"), "ISOLATION_TOKEN=ok\n", "utf8");

    const client = new NativeClient({ desktopRoot, repoRoot });
    t.after(async () => {
      await client.dispose();
      fs.rmSync(sandboxParent, { recursive: true, force: true });
    });

    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.engine, "rust");

    // 1. Promise.all 并发创建 5 个独立 Worktree
    const indices = [1, 2, 3, 4, 5];
    const created = await Promise.all(
      indices.map((i) =>
        client.gitWorktreeCreate({
          cwd: mainRepo,
          branch: `feat/concurrent-${i}`,
          includeSync: true
        })
      )
    );

    assert.equal(created.length, 5);
    const uniquePaths = new Set(created.map((wt) => m.normalizeWorktreePath(wt.path)));
    assert.equal(uniquePaths.size, 5);
    for (const wt of created) {
      assert.equal(wt.ok, true);
      assert.equal(fs.existsSync(wt.path), true);
      assert.deepEqual(wt.copiedIncludes, [".env.local"]);
    }

    const worktreesAfterCreate = await client.gitWorktrees({ cwd: mainRepo });
    assert.equal(worktreesAfterCreate.length, 6);
    assert.equal(m.findSessionWorktree(mainRepo, worktreesAfterCreate), null);

    // 2. Promise.all 并发在 5 个 Worktree 中各自写入独立新文件并修改共享追踪文件
    await Promise.all(
      created.map((wt, idx) => {
        const workerNum = idx + 1;
        return Promise.all([
          client.fsWrite({
            root: wt.path,
            relPath: `worker-${workerNum}.txt`,
            content: `isolated-file-worker-${workerNum}\n`
          }),
          client.fsWrite({
            root: wt.path,
            relPath: "shared.txt",
            content: `baseline-line\nshared-edit-worker-${workerNum}\n`
          })
        ]);
      })
    );

    // 3. Promise.all 并发校验 gitStatus 与 gitDiff 严格互不污染，且主仓库保持干净
    const [mainStatus, mainDiff, statuses, diffs, listedFromWt] = await Promise.all([
      client.gitStatus({ cwd: mainRepo }),
      client.gitDiff({ cwd: mainRepo }),
      Promise.all(created.map((wt) => client.gitStatus({ cwd: wt.path }))),
      Promise.all(created.map((wt) => client.gitDiff({ cwd: wt.path }))),
      client.gitWorktrees({ cwd: created[0].path })
    ]);

    assert.equal(mainStatus.isRepo, true);
    assert.equal(mainStatus.branch, "main");
    assert.equal(mainStatus.dirty, false);
    assert.equal(mainStatus.files.length, 0);
    assert.equal(mainDiff.files.length, 0);

    for (let idx = 0; idx < created.length; idx += 1) {
      const workerNum = idx + 1;
      const wt = created[idx];
      const st = statuses[idx];
      const df = diffs[idx];

      assert.equal(st.isRepo, true);
      assert.equal(st.branch, `feat/concurrent-${workerNum}`);
      assert.equal(st.dirty, true);

      const changedPaths = st.files.map((f) => f.path).sort();
      assert.deepEqual(changedPaths, ["shared.txt", `worker-${workerNum}.txt`]);

      const diffPaths = df.files.map((f) => f.path).sort();
      assert.deepEqual(diffPaths, ["shared.txt", `worker-${workerNum}.txt`]);

      const sharedDiff = df.files.find((f) => f.path === "shared.txt");
      assert.ok(sharedDiff);
      const addedText = sharedDiff.hunks
        .flatMap((h) => h.lines)
        .filter((l) => l.type === "add")
        .map((l) => l.content)
        .join("\n");
      assert.match(addedText, new RegExp(`shared-edit-worker-${workerNum}`));

      for (let other = 1; other <= 5; other += 1) {
        if (other === workerNum) continue;
        assert.equal(
          changedPaths.includes(`worker-${other}.txt`),
          false,
          `worktree ${workerNum} must not contain worker-${other}.txt`
        );
        assert.doesNotMatch(addedText, new RegExp(`shared-edit-worker-${other}`));
      }

      const matched = m.findSessionWorktree(wt.path, listedFromWt);
      assert.ok(matched);
      assert.equal(matched.dirty, true);
      assert.equal(matched.changedCount, 2);
      assert.equal(m.resolveWorktreeExitPlan("archive", matched), "prompt-dirty");
      assert.equal(m.resolveWorktreeExitPlan("delete", matched), "prompt-dirty");
    }

    // 未传 force 时不得静默删除存在未提交改动的 Worktree
    await assert.rejects(
      () =>
        client.gitWorktreeRemove({
          cwd: mainRepo,
          worktreePath: created[0].path,
          force: false
        }),
      /modified or untracked|failed/i
    );

    // 4. Promise.all 并发强删移除 5 个 Worktree，确认主仓库与磁盘彻底清理
    const removeResults = await Promise.all(
      created.map((wt) =>
        client.gitWorktreeRemove({
          cwd: mainRepo,
          worktreePath: wt.path,
          force: true
        })
      )
    );
    for (const res of removeResults) {
      assert.equal(res.ok, true);
    }

    for (const wt of created) {
      assert.equal(fs.existsSync(wt.path), false);
    }

    // 5. 验证干净 Worktree 走 auto-clean (force: false) 可正常移除
    const cleanWt = await client.gitWorktreeCreate({
      cwd: mainRepo,
      branch: "feat/clean-exit",
      includeSync: false
    });
    const listWithClean = await client.gitWorktrees({ cwd: mainRepo });
    const matchedClean = m.findSessionWorktree(cleanWt.path, listWithClean);
    assert.ok(matchedClean);
    assert.equal(m.resolveWorktreeExitPlan("delete", matchedClean), "auto-clean");
    const cleanRm = await client.gitWorktreeRemove({
      cwd: mainRepo,
      worktreePath: cleanWt.path,
      force: false
    });
    assert.equal(cleanRm.ok, true);
    assert.equal(fs.existsSync(cleanWt.path), false);

    const finalWorktrees = await client.gitWorktrees({ cwd: mainRepo });
    assert.equal(finalWorktrees.length, 1);
    assert.equal(finalWorktrees[0].isMain, true);
  }
);
