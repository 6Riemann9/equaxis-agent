import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-shadow-chk-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import {
  ShadowCheckpointError,
  createShadowCheckpoint,
  diffShadowCheckpoint,
  isShadowCheckpointAvailable,
  listShadowCheckpoints,
  resolveNativeAccelerator,
  restoreShadowCheckpoint
} from "#sandbox";

const repoRoot = path.resolve(import.meta.dirname, "..");

function runUserGit(cwd, args) {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Real User",
      GIT_AUTHOR_EMAIL: "real@example.com",
      GIT_COMMITTER_NAME: "Real User",
      GIT_COMMITTER_EMAIL: "real@example.com"
    }
  }).trim();
}

function makeMockNativeSpawn(responder) {
  const calls = [];
  const spawnImpl = (binaryPath, args, opts) => {
    const child = new EventEmitter();
    child.pid = 42424;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let stdinBuf = "";
    child.stdin = {
      write(chunk) {
        stdinBuf += String(chunk);
        return true;
      },
      end() {
        const req = JSON.parse(stdinBuf.trim());
        calls.push({ binaryPath, args, opts, req });
        queueMicrotask(() => {
          const reply = responder(req);
          if (reply.stderr) child.stderr.write(reply.stderr);
          if (reply.frame) {
            child.stdout.write(JSON.stringify({ id: req.id, ...reply.frame }) + "\n");
          }
          child.stdout.end();
          child.stderr.end();
          child.exitCode = reply.exitCode ?? 0;
          child.emit("exit", child.exitCode, null);
        });
      }
    };
    return child;
  };
  return { spawnImpl, calls };
}

test("isShadowCheckpointAvailable and graceful unavailable error when binary is absent", async () => {
  const missingOpts = {
    repoRoot: os.tmpdir(),
    explicitPath: path.join(os.tmpdir(), "missing-equaxis-native-shadow.exe"),
    existsSyncImpl: () => false,
    env: {}
  };

  assert.equal(isShadowCheckpointAvailable(missingOpts), false);

  for (const fn of [
    () => createShadowCheckpoint({ cwd: repoRoot }, missingOpts),
    () => listShadowCheckpoints({ cwd: repoRoot }, missingOpts),
    () => diffShadowCheckpoint({ cwd: repoRoot, from: "chk_1" }, missingOpts),
    () => restoreShadowCheckpoint({ cwd: repoRoot, id: "chk_1" }, missingOpts)
  ]) {
    await assert.rejects(
      fn,
      (err) => err instanceof ShadowCheckpointError && err.code === "NATIVE_UNAVAILABLE" && /unavailable/i.test(err.message)
    );
  }
});

test("shadow-checkpoint wrapper validates params and prevents shadowDir traversal before spawning", async () => {
  let spawned = false;
  const fakeRuntime = {
    explicitPath: "/mock/equaxis-native",
    existsSyncImpl: () => true,
    spawnImpl: () => {
      spawned = true;
      throw new Error("should not spawn on invalid params");
    }
  };

  await assert.rejects(
    () => createShadowCheckpoint({}, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => createShadowCheckpoint({ cwd: "   " }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => createShadowCheckpoint({ cwd: repoRoot, label: "bad\0label" }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => createShadowCheckpoint({ cwd: repoRoot, maxFileBytes: 0 }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => listShadowCheckpoints({ cwd: repoRoot, limit: -1 }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => diffShadowCheckpoint({ cwd: repoRoot }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => diffShadowCheckpoint({ cwd: repoRoot, from: "chk_1", maxDiffBytes: 0 }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => restoreShadowCheckpoint({ cwd: repoRoot }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
  await assert.rejects(
    () => restoreShadowCheckpoint({ cwd: repoRoot, id: "chk_1", dryRun: "yes" }, fakeRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );

  for (const badShadowDir of [
    "",
    ".",
    "../escape.git",
    "a/../../outside.git",
    "/etc/shadow",
    "C:\\outside\\evil.git",
    ".git",
    ".git/hooks",
    "bad\0dir"
  ]) {
    await assert.rejects(
      () => createShadowCheckpoint({ cwd: repoRoot, shadowDir: badShadowDir }, fakeRuntime),
      (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
    );
  }

  assert.equal(spawned, false);
});

test("shadow-checkpoint wrapper encodes NDJSON-RPC frames and decodes responses/errors", async () => {
  const { spawnImpl, calls } = makeMockNativeSpawn((req) => {
    if (req.method === "checkpoint.snapshot") {
      return {
        frame: {
          ok: true,
          result: {
            id: "chk_100_abc12345",
            commit: "0123456789abcdef0123456789abcdef01234567",
            label: req.params.label ?? "",
            createdAt: "2026-12-04T11:30:00.000Z",
            fileCount: 3,
            changedCount: 3,
            skippedLargeFiles: 0,
            shadowDir: path.join(req.params.cwd, ".pi/runtime/shadow-checkpoints/deadbeef.git"),
            elapsedMs: 12.5
          }
        }
      };
    }
    if (req.method === "checkpoint.list") {
      return {
        frame: {
          ok: true,
          result: {
            checkpoints: [{ id: "chk_100_abc12345", commit: "0123", label: "snap-1", createdAt: "2026-12-04T11:30:00.000Z" }],
            shadowDir: "/mock/shadow.git",
            elapsedMs: 4.2
          }
        }
      };
    }
    if (req.method === "checkpoint.diff") {
      return {
        frame: {
          ok: true,
          result: {
            from: req.params.from,
            to: req.params.to ?? null,
            files: [{ path: "a.txt", status: "modified", added: 1, removed: 1, binary: false }],
            added: 1,
            removed: 1,
            unifiedDiff: "--- a/a.txt\n+++ b/a.txt\n",
            truncated: false,
            shadowDir: "/mock/shadow.git",
            elapsedMs: 5.1
          }
        }
      };
    }
    if (req.method === "checkpoint.restore") {
      return {
        frame: {
          ok: false,
          error: "Checkpoint not found: missing-id"
        }
      };
    }
    return { frame: { ok: false, error: `Unknown method: ${req.method}` } };
  });

  const runtime = {
    explicitPath: "/mock/equaxis-native",
    existsSyncImpl: () => true,
    spawnImpl
  };
  assert.equal(isShadowCheckpointAvailable(runtime), true);

  const snap = await createShadowCheckpoint({ cwd: repoRoot, label: "snap-1", shadowDir: ".pi/custom.git" }, runtime);
  assert.equal(snap.id, "chk_100_abc12345");
  assert.equal(snap.label, "snap-1");

  const list = await listShadowCheckpoints({ cwd: repoRoot, limit: 10 }, runtime);
  assert.equal(list.checkpoints.length, 1);
  assert.equal(list.checkpoints[0].id, "chk_100_abc12345");

  const diff = await diffShadowCheckpoint({ cwd: repoRoot, from: "chk_100_abc12345", maxDiffBytes: 4096 }, runtime);
  assert.equal(diff.files.length, 1);
  assert.equal(diff.truncated, false);

  await assert.rejects(
    () => restoreShadowCheckpoint({ cwd: repoRoot, id: "missing-id", dryRun: true }, runtime),
    (err) => err instanceof ShadowCheckpointError && err.code === "RPC_ERROR" && /Checkpoint not found/.test(err.message)
  );

  assert.deepEqual(
    calls.map((c) => c.req.method),
    ["checkpoint.snapshot", "checkpoint.list", "checkpoint.diff", "checkpoint.restore"]
  );
  assert.deepEqual(calls[0].args, ["--stdio", "--oneshot"]);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal("spawnImpl" in calls[0].req.params, false);
  assert.equal("explicitPath" in calls[0].req.params, false);
});

const liveAcc = resolveNativeAccelerator({ repoRoot });

test(
  "real equaxis-native shadow checkpoint NDJSON-RPC E2E: snapshot -> diff -> dryRun -> restore & git isolation",
  {
    skip: !liveAcc.available
      ? "equaxis-native binary not built; skipping live shadow-checkpoint E2E"
      : false
  },
  async (t) => {
    assert.equal(isShadowCheckpointAvailable({ repoRoot }), true);

    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-shadow-e2e-"));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

    // 1. 初始化真实用户 Git 仓库，并制造已提交、已暂存与未暂存状态
    fs.writeFileSync(path.join(ws, ".gitignore"), ".pi/\n", "utf8");
    fs.writeFileSync(path.join(ws, "app.txt"), "base-line\n", "utf8");
    fs.writeFileSync(path.join(ws, "remove-later.txt"), "restore-me\n", "utf8");
    runUserGit(ws, ["init"]);
    runUserGit(ws, ["add", ".gitignore", "app.txt", "remove-later.txt"]);
    runUserGit(ws, ["commit", "-m", "user base"]);

    fs.writeFileSync(path.join(ws, "app.txt"), "staged-line\n", "utf8");
    runUserGit(ws, ["add", "app.txt"]);
    fs.writeFileSync(path.join(ws, "app.txt"), "unstaged-line\n", "utf8");

    // 创建应被 exclude 保护的目录与超大文件
    for (const rel of ["node_modules/pkg", "target/debug", "dist", "build", ".next", ".pi/runtime/logs"]) {
      fs.mkdirSync(path.join(ws, rel), { recursive: true });
      fs.writeFileSync(path.join(ws, rel, "keep.txt"), "preserve", "utf8");
    }
    fs.writeFileSync(path.join(ws, "large.bin"), "Z".repeat(2048), "utf8");

    const headBefore = runUserGit(ws, ["rev-parse", "HEAD"]);
    const statusBefore = runUserGit(ws, ["status", "--porcelain"]);
    const stagedBefore = runUserGit(ws, ["diff", "--cached"]);
    const reflogBefore = runUserGit(ws, ["reflog"]);

    // 2. 通过 Node 封装调用真实 equaxis-native 创建初始快照
    const s1 = await createShadowCheckpoint(
      { cwd: ws, label: "e2e-before", maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.ok(s1.id.startsWith("chk_"));
    assert.equal(s1.fileCount, 3);
    assert.equal(s1.skippedLargeFiles, 1);
    assert.ok(fs.existsSync(path.join(s1.shadowDir, "info", "exclude")));

    // 3. 模拟 Shell / Agent 对工作区增删改，同时向忽略目录写入文件
    fs.writeFileSync(path.join(ws, "app.txt"), "agent-broke-it\nnew-line\n", "utf8");
    fs.rmSync(path.join(ws, "remove-later.txt"));
    fs.mkdirSync(path.join(ws, "generated", "nested"), { recursive: true });
    fs.writeFileSync(path.join(ws, "generated", "nested", "temp.txt"), "untracked-temp\n", "utf8");
    fs.writeFileSync(path.join(ws, "node_modules", "pkg", "added.js"), "stay-safe", "utf8");
    fs.writeFileSync(path.join(ws, ".pi", "runtime", "logs", "trace.log"), "stay-safe", "utf8");

    // 4. 对比 s1 与当前工作区
    const diffWorktree = await diffShadowCheckpoint(
      { cwd: ws, from: s1.id, maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.equal(diffWorktree.to, undefined);
    assert.ok(diffWorktree.files.some((f) => f.path === "app.txt" && f.status === "modified"));
    assert.ok(diffWorktree.files.some((f) => f.path === "remove-later.txt" && f.status === "deleted"));
    assert.ok(diffWorktree.files.some((f) => f.path === "generated/nested/temp.txt" && f.status === "added"));
    assert.match(diffWorktree.unifiedDiff, /agent-broke-it/);

    // 5. 再创建 s2，验证 list 倒序与双快照对比
    const s2 = await createShadowCheckpoint(
      { cwd: ws, label: "e2e-after", maxFileBytes: 1024 },
      { repoRoot }
    );
    const list = await listShadowCheckpoints({ cwd: ws }, { repoRoot });
    assert.equal(list.checkpoints.length, 2);
    assert.equal(list.checkpoints[0].id, s2.id);
    assert.equal(list.checkpoints[1].id, s1.id);

    const diffBetween = await diffShadowCheckpoint(
      { cwd: ws, from: s1.id, to: s2.id, maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.equal(diffBetween.to, s2.id);
    assert.equal(diffBetween.files.length, 3);

    // 6. dryRun 预览不改盘
    const dryRes = await restoreShadowCheckpoint(
      { cwd: ws, id: s1.id, dryRun: true, maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.restoredFiles.includes("app.txt"));
    assert.ok(dryRes.restoredFiles.includes("remove-later.txt"));
    assert.ok(dryRes.deletedFiles.includes("generated/nested/temp.txt"));
    assert.equal(fs.existsSync(path.join(ws, "generated", "nested", "temp.txt")), true);
    assert.equal(fs.existsSync(path.join(ws, "remove-later.txt")), false);

    // 7. 真实恢复至 s1
    const restoreRes = await restoreShadowCheckpoint(
      { cwd: ws, id: s1.id, dryRun: false, maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.dryRun, false);
    assert.equal(fs.readFileSync(path.join(ws, "app.txt"), "utf8"), "unstaged-line\n");
    assert.equal(fs.readFileSync(path.join(ws, "remove-later.txt"), "utf8"), "restore-me\n");
    assert.equal(fs.existsSync(path.join(ws, "generated")), false);

    // 8. 验证超大文件与忽略目录完好无损，且真实 .git 零污染
    assert.equal(fs.readFileSync(path.join(ws, "large.bin"), "utf8"), "Z".repeat(2048));
    assert.equal(fs.readFileSync(path.join(ws, "node_modules", "pkg", "added.js"), "utf8"), "stay-safe");
    assert.equal(fs.readFileSync(path.join(ws, ".pi", "runtime", "logs", "trace.log"), "utf8"), "stay-safe");
    assert.equal(runUserGit(ws, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(runUserGit(ws, ["status", "--porcelain"]), statusBefore);
    assert.equal(runUserGit(ws, ["diff", "--cached"]), stagedBefore);
    assert.equal(runUserGit(ws, ["reflog"]), reflogBefore);

    // 9. 验证 maxDiffBytes 截断与自定义 shadowDir 实机 RPC
    const bigLines = Array.from({ length: 20 }, (_, i) => `diff-row-${i}-中文截断测试`).join("\n") + "\n";
    fs.writeFileSync(path.join(ws, "app.txt"), bigLines, "utf8");
    const cappedDiff = await diffShadowCheckpoint(
      { cwd: ws, from: s1.id, maxDiffBytes: 160, maxFileBytes: 1024 },
      { repoRoot }
    );
    assert.equal(cappedDiff.truncated, true);
    assert.ok(Buffer.byteLength(cappedDiff.unifiedDiff, "utf8") <= 160);

    const customSnap = await createShadowCheckpoint(
      { cwd: ws, shadowDir: ".pi/custom-shadow.git", label: "custom-dir" },
      { repoRoot }
    );
    assert.ok(customSnap.shadowDir.replaceAll("\\", "/").endsWith("/.pi/custom-shadow.git"));
    const customList = await listShadowCheckpoints(
      { cwd: ws, shadowDir: customSnap.shadowDir },
      { repoRoot }
    );
    assert.equal(customList.checkpoints.length, 1);
    assert.equal(customList.checkpoints[0].label, "custom-dir");
  }
);

test("shadow-checkpoint and native-accelerator flush trailing buffered stdout line on close and validateShadowDir honors runtime.env/symlinks", async (t) => {
  const { createSandboxAccelerator } = await import("#sandbox");
  const { resolveEquaxisProjectDataDir } = await import("#protocol/equaxis-paths");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-shadow-reg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const customHome = path.join(root, "custom-home");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(customHome, { recursive: true });

  // 1) shadow-checkpoint flushes stdout line without trailing newline on "close" (not premature "exit")
  const shadowRuntime = {
    explicitPath: "/mock/equaxis-native",
    existsSyncImpl: () => true,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 61001;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin.on("data", (chunk) => {
        const req = JSON.parse(chunk.toString("utf8").trim());
        child.emit("exit", 0);
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { checkpoints: [], shadowDir: "/s.git", elapsedMs: 1 } }));
          child.stdout.end();
          child.emit("close", 0);
        });
      });
      return child;
    }
  };
  const listRes = await listShadowCheckpoints({ cwd: ws }, shadowRuntime);
  assert.deepEqual(listRes.checkpoints, []);

  // 2) native-accelerator also waits for "close" and parses final unterminated stdout line
  const acc = createSandboxAccelerator({
    explicitPath: "/mock/equaxis-native",
    existsSyncImpl: () => true,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 61002;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin.on("data", (chunk) => {
        const req = JSON.parse(chunk.toString("utf8").trim());
        child.emit("exit", 0);
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, version: "0.9.9" } }));
          child.stdout.end();
          child.emit("close", 0);
        });
      });
      return child;
    }
  });
  const health = await acc.health();
  assert.equal(health.mode, "rust");
  assert.equal(health.version, "0.9.9");

  // 3) validateShadowDir honors runtime.env (EQUAXIS_HOME) and rejects symlink escape inside cwd
  const projectDataDir = resolveEquaxisProjectDataDir(ws, { env: { EQUAXIS_HOME: customHome } });
  const envShadow = path.join(projectDataDir, "shadow-checkpoints", "ok.git");
  const envRes = await listShadowCheckpoints(
    { cwd: ws, shadowDir: envShadow },
    { ...shadowRuntime, env: { EQUAXIS_HOME: customHome } }
  );
  assert.ok(envRes);

  const symShadow = path.join(ws, "escape-shadow.git");
  fs.symlinkSync(outside, symShadow, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    () => listShadowCheckpoints({ cwd: ws, shadowDir: symShadow }, shadowRuntime),
    (err) => err instanceof ShadowCheckpointError && err.code === "INVALID_PARAMS"
  );
});

