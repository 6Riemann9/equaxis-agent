import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const { NativeClient, resolveNativeBinaryPath } = await loadMainModule("native-client");
const { resolveRepoRoot } = await loadMainModule("paths");

test("resolveRepoRoot detects packaged resources/runtime before cwd fallback", (t) => {
  const fakeResources = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-packaged-res-"));
  const fakeRuntime = path.join(fakeResources, "runtime");
  fs.mkdirSync(path.join(fakeRuntime, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fakeRuntime, "packages", "protocol"), { recursive: true });
  fs.writeFileSync(path.join(fakeRuntime, "scripts", "equaxis.mjs"), "// staged\n", "utf8");
  fs.writeFileSync(path.join(fakeRuntime, "packages", "protocol", "index.mjs"), "// protocol\n", "utf8");
  t.after(() => fs.rmSync(fakeResources, { recursive: true, force: true }));

  const resolved = resolveRepoRoot(import.meta.url, { resourcesPath: fakeResources });
  assert.equal(path.resolve(resolved), path.resolve(fakeRuntime));
});

test("NativeClient degrades gracefully when equaxis-native binary is missing", async (t) => {
  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), `missing-equaxis-native-${Date.now()}.exe`)
  });
  t.after(async () => {
    await client.dispose();
  });

  const health = await client.health();
  assert.equal(health.ok, false);
  assert.equal(health.engine, "unavailable");
  assert.match(health.error ?? "", /not built|not found/i);

  await assert.rejects(
    () => client.fsSearch({ root: repoRoot, query: "package.json" }),
    /not found/i
  );
});

test("NativeClient correlates concurrent JSON-RPC responses, timeouts, and pty events", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-mock-"));
  const mockScript = path.join(tempDir, "mock-native.mjs");

  // 模拟 equaxis-native 乱序返回并发响应与 PTY 推送事件
  fs.writeFileSync(
    mockScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "health.ping") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { version: "0.1.0-mock" } }) + "\\n");
  } else if (req.method === "fs.search") {
    const delay = req.params.query === "slow" ? 80 : 10;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        id: req.id,
        ok: true,
        result: { root: req.params.root, query: req.params.query, matches: [], totalScanned: 1, elapsedMs: delay, engine: "rust" }
      }) + "\\n");
    }, delay);
  } else if (req.method === "pty.spawn") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { id: "pty-1", shell: "mock", cwd: req.params.cwd, cols: 80, rows: 24 } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "pty.data", payload: { id: "pty-1", dataBase64: Buffer.from("hello").toString("base64") } }) + "\\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ event: "pty.exit", payload: { id: "pty-1", code: 0 } }) + "\\n");
    }, 25);
  } else if (req.method === "hang") {
    // intentionally never reply to verify timeout handling
  }
});
    `.trim(),
    "utf8"
  );

  // 创建一个占位文件以满足 binaryPath 存在性检查
  const dummyBin = path.join(tempDir, "mock-native.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });

  t.after(async () => {
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.engine, "rust");
  assert.equal(health.version, "0.1.0-mock");

  // 并发乱序响应验证
  const [slowRes, fastRes] = await Promise.all([
    client.fsSearch({ root: repoRoot, query: "slow" }),
    client.fsSearch({ root: repoRoot, query: "fast" })
  ]);
  assert.equal(slowRes.query, "slow");
  assert.equal(fastRes.query, "fast");

  // PTY 事件订阅转发
  const ptyEvents = [];
  const offData = client.onPtyData((ev) => ptyEvents.push({ kind: "data", ev }));
  const offExit = client.onPtyExit((ev) => ptyEvents.push({ kind: "exit", ev }));
  const spawned = await client.ptySpawn({ cwd: repoRoot, cols: 80, rows: 24 });
  assert.equal(spawned.id, "pty-1");

  await new Promise((r) => setTimeout(r, 80));
  offData();
  offExit();

  assert.equal(ptyEvents.length, 2);
  assert.equal(Buffer.from(ptyEvents[0].ev.dataBase64, "base64").toString("utf8"), "hello");
  assert.equal(ptyEvents[1].ev.code, 0);

  // 超时处理验证
  await assert.rejects(() => client.request("hang", {}, 60), /timed out/i);
});

test("NativeClient emits pty.exit for orphaned PTYs and rejects pending RPC when native process crashes", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-crash-"));
  const mockScript = path.join(tempDir, "mock-crash.mjs");

  fs.writeFileSync(
    mockScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "pty.spawn") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { id: "pty-crash", shell: "mock", cwd: req.params.cwd, cols: 80, rows: 24 } }) + "\\n");
  } else if (req.method === "trigger.crash") {
    process.exit(1);
  }
});
    `.trim(),
    "utf8"
  );

  const dummyBin = path.join(tempDir, "mock-crash.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });

  t.after(async () => {
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const exits = [];
  const offExit = client.onPtyExit((ev) => exits.push(ev));

  const spawned = await client.ptySpawn({ cwd: repoRoot, cols: 80, rows: 24 });
  assert.equal(spawned.id, "pty-crash");

  await assert.rejects(() => client.request("trigger.crash", {}, 2000), /exited unexpectedly/i);
  offExit();

  assert.equal(exits.length, 1);
  assert.equal(exits[0].id, "pty-crash");
  assert.equal(exits[0].code, 1);
});

test("NativeClient strips all PI_* vars case-insensitively and maps EQUAXIS_* metadata for child process", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-env-"));
  const mockScript = path.join(tempDir, "mock-native-env.mjs");
  const envOutPath = path.join(tempDir, "captured-env.json");
  fs.writeFileSync(
    mockScript,
    `
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(envOutPath)}, JSON.stringify({
  piKeys: Object.keys(process.env).filter((k) => k.toUpperCase().startsWith("PI_")),
  pipKeep: process.env.PIP_INDEX_URL ?? null,
  agentDir: process.env.EQUAXIS_AGENT_DIR ?? null,
  sessionId: process.env.EQUAXIS_SESSION_ID ?? null
}), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "health.ping") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { version: "1.5.0" } }) + "\\n");
  } else if (req.method === "shutdown") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + "\\n");
    process.exit(0);
  }
});
    `.trim(),
    "utf8"
  );

  const dummyBin = path.join(tempDir, "mock-env.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const injected = {
    PI_CODING_AGENT_DIR: path.join(tempDir, "custom-agent"),
    PI_SESSION_ID: "native-sess-7",
    PI_OFFLINE: "1",
    Pi_Mixed_Case: "secret-leak",
    PIP_INDEX_URL: "https://pypi.org/simple"
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(injected)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  const prevEqAgent = process.env.EQUAXIS_AGENT_DIR;
  const prevEqSession = process.env.EQUAXIS_SESSION_ID;
  delete process.env.EQUAXIS_AGENT_DIR;
  delete process.env.EQUAXIS_SESSION_ID;

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });

  t.after(async () => {
    await client.dispose();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (prevEqAgent === undefined) delete process.env.EQUAXIS_AGENT_DIR;
    else process.env.EQUAXIS_AGENT_DIR = prevEqAgent;
    if (prevEqSession === undefined) delete process.env.EQUAXIS_SESSION_ID;
    else process.env.EQUAXIS_SESSION_ID = prevEqSession;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const health = await client.health();
  assert.equal(health.ok, true);
  const captured = JSON.parse(fs.readFileSync(envOutPath, "utf8"));
  assert.deepEqual(captured.piKeys, []);
  assert.equal(captured.pipKeep, "https://pypi.org/simple");
  assert.equal(captured.agentDir, injected.PI_CODING_AGENT_DIR);
  assert.equal(captured.sessionId, "native-sess-7");
});

const realResolution = resolveNativeBinaryPath(desktopRoot, undefined, repoRoot);

test(
  "NativeClient integration against real equaxis-native binary",
  { skip: !realResolution.path },
  async (t) => {
    const client = new NativeClient({ desktopRoot, repoRoot });
    t.after(async () => {
      await client.dispose();
    });

    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.engine, "rust");

    const searchRes = await client.fsSearch({ root: repoRoot, query: "protocol.ts", limit: 5 });
    assert.equal(searchRes.engine, "rust");
    assert.ok(searchRes.matches.some((m) => m.relPath.endsWith("protocol.ts")));

    const statusRes = await client.gitStatus({ cwd: repoRoot });
    assert.equal(statusRes.isRepo, true);
    assert.ok(statusRes.branch.length > 0);

    // 真实 equaxis-native.exe fsWrite 正常写入与越界拒绝验证
    const sandboxParent = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-fswrite-"));
    const sandboxRoot = path.join(sandboxParent, "workspace");
    fs.mkdirSync(sandboxRoot, { recursive: true });
    t.after(() => {
      fs.rmSync(sandboxParent, { recursive: true, force: true });
    });

    const content = "你好 Equaxis Native\nline2\n";
    const writeRes = await client.fsWrite({
      root: sandboxRoot,
      relPath: "nested/sub/note.txt",
      content
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.relPath, "nested/sub/note.txt");
    assert.equal(writeRes.bytes, Buffer.byteLength(content, "utf8"));

    const readBack = await client.fsRead({
      root: sandboxRoot,
      relPath: "nested/sub/note.txt"
    });
    assert.equal(readBack.content, content);
    assert.match(writeRes.contentHash ?? "", /^[0-9a-f]{64}$/);
    assert.equal(readBack.contentHash, writeRes.contentHash);

    // 真实 equaxis-native.exe 乐观锁：匹配通过、外部修改冲突拒绝、缺失文件拒绝
    const updatedRes = await client.fsWrite({
      root: sandboxRoot,
      relPath: "nested/sub/note.txt",
      content: "v2\n",
      expectedHash: readBack.contentHash
    });
    assert.match(updatedRes.contentHash ?? "", /^[0-9a-f]{64}$/);
    assert.notEqual(updatedRes.contentHash, readBack.contentHash);

    await assert.rejects(
      () =>
        client.fsWrite({
          root: sandboxRoot,
          relPath: "nested/sub/note.txt",
          content: "stale overwrite\n",
          expectedHash: readBack.contentHash
        }),
      /FS_CONFLICT/
    );
    assert.equal(fs.readFileSync(path.join(sandboxRoot, "nested/sub/note.txt"), "utf8"), "v2\n");

    await assert.rejects(
      () =>
        client.fsWrite({
          root: sandboxRoot,
          relPath: "missing-dir/deleted.txt",
          content: "ghost",
          expectedHash: updatedRes.contentHash
        }),
      /FS_CONFLICT/
    );
    assert.equal(fs.existsSync(path.join(sandboxRoot, "missing-dir")), false);

    await assert.rejects(
      () =>
        client.fsWrite({
          root: sandboxRoot,
          relPath: "../escape.txt",
          content: "blocked"
        }),
      /traversal|outside|sandbox|\.\./i
    );
    await assert.rejects(
      () =>
        client.fsWrite({
          root: sandboxRoot,
          relPath: "nested/../../escape.txt",
          content: "blocked"
        }),
      /traversal|outside|sandbox|\.\./i
    );
    assert.equal(fs.existsSync(path.join(sandboxParent, "escape.txt")), false);

    // 真实 equaxis-native.exe gitDiff + gitDiscardHunk 端到端局部回滚验证
    const gitRepoParent = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-hunk-"));
    t.after(() => {
      fs.rmSync(gitRepoParent, { recursive: true, force: true });
    });
    const runGit = (args) =>
      execFileSync("git", args, { cwd: gitRepoParent, stdio: "pipe", encoding: "utf8" });

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.email", "test@equaxis.dev"]);
    runGit(["config", "user.name", "Equaxis Test"]);
    runGit(["config", "core.autocrlf", "false"]);

    const baseLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
    fs.writeFileSync(path.join(gitRepoParent, "demo.txt"), `${baseLines.join("\n")}\n`, "utf8");
    runGit(["add", "demo.txt"]);
    runGit(["commit", "-m", "init"]);

    const editedLines = [...baseLines];
    editedLines[1] = "line-2-modified";
    editedLines[27] = "line-28-modified";
    fs.writeFileSync(path.join(gitRepoParent, "demo.txt"), `${editedLines.join("\n")}\n`, "utf8");

    const diffBefore = await client.gitDiff({ cwd: gitRepoParent, filePath: "demo.txt" });
    assert.equal(diffBefore.files.length, 1);
    assert.equal(diffBefore.files[0].hunks.length, 2);

    // 撤销第 2 个 hunk（index=1），第 1 个 hunk 必须完整保留
    await client.gitDiscardHunk({
      cwd: gitRepoParent,
      filePath: "demo.txt",
      hunkIndex: 1,
      oldStart: diffBefore.files[0].hunks[1].oldStart,
      newStart: diffBefore.files[0].hunks[1].newStart
    });

    const afterHunk1 = fs.readFileSync(path.join(gitRepoParent, "demo.txt"), "utf8");
    assert.match(afterHunk1, /line-2-modified/);
    assert.doesNotMatch(afterHunk1, /line-28-modified/);

    // 传入过期的 oldStart 应拒绝执行
    await assert.rejects(
      () =>
        client.gitDiscardHunk({
          cwd: gitRepoParent,
          filePath: "demo.txt",
          hunkIndex: 0,
          oldStart: diffBefore.files[0].hunks[0].oldStart + 99,
          newStart: diffBefore.files[0].hunks[0].newStart
        }),
      /no longer matches/i
    );

    // 撤销第 1 个 hunk（index=0），仓库恢复干净状态
    const diffAfter = await client.gitDiff({ cwd: gitRepoParent, filePath: "demo.txt" });
    assert.equal(diffAfter.files[0].hunks.length, 1);
    await client.gitDiscardHunk({
      cwd: gitRepoParent,
      filePath: "demo.txt",
      hunkIndex: 0,
      oldStart: diffAfter.files[0].hunks[0].oldStart,
      newStart: diffAfter.files[0].hunks[0].newStart
    });

    const finalStatus = await client.gitStatus({ cwd: gitRepoParent });
    assert.equal(finalStatus.dirty, false);
  }
);

test("NativeClient 拦截超长无换行 stdout 缓冲避免 OOM 并清理 pending 请求", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-oom-"));
  const mockScript = path.join(tempDir, "mock-oom.mjs");
  fs.writeFileSync(
    mockScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", () => {
  // 输出超 16MB 无换行脏帧
  process.stdout.write("A".repeat(17 * 1024 * 1024));
});
    `.trim(),
    "utf8"
  );
  const dummyBin = path.join(tempDir, "mock-oom.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });
  t.after(async () => {
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await assert.rejects(() => client.request("ping", {}, 3000), /buffer limit exceeded/i);
});

test("NativeClient per-frame stdout cap accepts multi-line chunks under 16MiB and cleanly drains oversized tail before subsequent RPC", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-frame-cap-"));
  const dummyBin = path.join(tempDir, "mock-frame.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const fakeChild = new EventEmitter();
  fakeChild.pid = 0;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: () => {
      setTimeout(() => fakeChild.emit("spawn"), 1);
      return fakeChild;
    }
  });
  t.after(async () => {
    fakeChild.exitCode = 0;
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. 单个 data chunk 内同时携带两个各 10 MiB 的合法帧（总计 20 MiB > 16 MiB，但单帧均未超限）必须双双成功
  const p1 = client.request("big1", {}, 3000);
  const p2 = client.request("big2", {}, 3000);
  await new Promise((r) => setTimeout(r, 35));
  const payload10m = "a".repeat(10 * 1024 * 1024);
  fakeChild.stdout.emit(
    "data",
    JSON.stringify({ id: "rpc_1", ok: true, result: { n: payload10m.length, s: payload10m } }) +
      "\n" +
      JSON.stringify({ id: "rpc_2", ok: true, result: { n: payload10m.length, s: payload10m } }) +
      "\n"
  );
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.n, 10 * 1024 * 1024);
  assert.equal(r2.n, 10 * 1024 * 1024);

  // 2. 超过 16 MiB 的单条脏帧分片到达时，在首触上限拒绝在途请求后，余下 18 MiB 尾片必须被丢弃直到换行符，绝不误杀后续新请求 rpc_4
  const p3 = client.request("big3", {}, 3000);
  await new Promise((r) => setTimeout(r, 10));
  fakeChild.stdout.emit("data", "A".repeat(10 * 1024 * 1024));
  fakeChild.stdout.emit("data", "B".repeat(10 * 1024 * 1024));
  await assert.rejects(() => p3, /buffer limit exceeded/i);

  const p4 = client.request("after_oversize", {}, 3000);
  await new Promise((r) => setTimeout(r, 10));
  fakeChild.stdout.emit("data", "C".repeat(9 * 1024 * 1024));
  fakeChild.stdout.emit(
    "data",
    "D".repeat(9 * 1024 * 1024) +
      "\n" +
      JSON.stringify({ id: "rpc_4", ok: true, result: { recovered: true } }) +
      "\n"
  );
  const r4 = await p4;
  assert.deepEqual(r4, { recovered: true });
});

test("NativeClient dispose() during async ensureStarted() never spawns an orphan child process", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-dispose-race-"));
  const dummyBin = path.join(tempDir, "mock-dispose.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  let spawnCount = 0;
  let spawnedChild = null;
  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => {
      spawnCount += 1;
      spawnedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], opts);
      return spawnedChild;
    }
  });
  t.after(() => {
    if (spawnedChild && spawnedChild.exitCode === null) {
      try {
        spawnedChild.kill("SIGKILL");
      } catch {
        // catch-ok: 测试兜底清理可能残留的孤儿进程
      }
    }
  });

  const healthPromise = client.health();
  await client.dispose();
  const health = await healthPromise;
  assert.equal(health.ok, false);
  assert.equal(spawnCount, 0, "dispose() during async startup must prevent spawning an orphan child");
  assert.equal(client.isRunning(), false);
});

test("NativeClient does not leak activePtyIds or emit duplicate pty.exit when pty.exit arrives in same chunk as pty.spawn", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-pty-samechunk-"));
  const mockScript = path.join(tempDir, "mock-pty-fast.mjs");
  fs.writeFileSync(
    mockScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "pty.spawn") {
    process.stdout.write(
      JSON.stringify({ id: req.id, ok: true, result: { id: "pty-fast-1", shell: "mock", cwd: req.params.cwd, cols: 80, rows: 24 } }) + "\\n" +
      JSON.stringify({ event: "pty.exit", payload: { id: "pty-fast-1", code: 0 } }) + "\\n"
    );
  } else if (req.method === "crash.now") {
    process.exit(1);
  }
});
    `.trim(),
    "utf8"
  );
  const dummyBin = path.join(tempDir, "mock-pty-fast.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });
  t.after(async () => {
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const exits = [];
  const offExit = client.onPtyExit((ev) => exits.push(ev));
  const spawned = await client.ptySpawn({ cwd: repoRoot, cols: 80, rows: 24 });
  assert.equal(spawned.id, "pty-fast-1");

  await assert.rejects(() => client.request("crash.now", {}, 2000), /exited unexpectedly/i);
  offExit();

  assert.equal(exits.length, 1, `expected exactly 1 pty.exit, got: ${JSON.stringify(exits)}`);
  assert.deepEqual(exits[0], { id: "pty-fast-1", code: 0 });
});

test("NativeClient awaited RPC timeout keeps event loop alive and rejects instead of exiting code 13", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-timeout-ref-"));
  const runnerScript = path.join(tempDir, "timeout-ref-check.mjs");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const loadMainUrl = pathToFileURL(path.join(desktopRoot, "tests", "load-main.mjs")).href;
  fs.writeFileSync(
    runnerScript,
    `
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { loadMainModule } from ${JSON.stringify(loadMainUrl)};

const { NativeClient } = await loadMainModule("native-client");
const dummyBin = path.join(${JSON.stringify(tempDir)}, "silent.bin");
fs.writeFileSync(dummyBin, "mock", "utf8");
const fakeChild = new EventEmitter();
fakeChild.pid = 0;
fakeChild.exitCode = null;
fakeChild.signalCode = null;
fakeChild.stdin = new PassThrough();
fakeChild.stdout = new PassThrough();
fakeChild.stderr = new PassThrough();
fakeChild.stdin.unref?.();
fakeChild.stdout.unref?.();
fakeChild.stderr.unref?.();

const client = new NativeClient({
  desktopRoot: ${JSON.stringify(desktopRoot)},
  repoRoot: ${JSON.stringify(repoRoot)},
  binaryPath: dummyBin,
  spawnImpl: () => {
    setTimeout(() => fakeChild.emit("spawn"), 1);
    return fakeChild;
  }
});

let outcome = "NONE";
try {
  await client.request("silent.hang", {}, 150);
  outcome = "RESOLVED";
} catch (err) {
  outcome = "REJECTED:" + (err instanceof Error ? err.message : String(err));
} finally {
  fakeChild.exitCode = 0;
  await client.dispose();
}
console.log("OUTCOME=" + outcome);
    `.trim(),
    "utf8"
  );

  const run = spawnSync(process.execPath, [runnerScript], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true
  });
  assert.equal(run.status, 0, `expected clean exit 0 (not 13 unsettled top-level await); stdout=${run.stdout} stderr=${run.stderr}`);
  assert.match(run.stdout, /OUTCOME=REJECTED:Native RPC "silent\.hang" timed out after 150ms/);
});
