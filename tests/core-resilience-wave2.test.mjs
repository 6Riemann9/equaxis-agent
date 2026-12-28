import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createFileMemoryPort, executeMemoryCommand, findRelevantMemories, runDreamCycle } from "#memory";
import { createRotatingJsonlStore } from "#observability";
import { withFileLease, withFileLeaseSync } from "#protocol/file-lease";
import { stripEquaxisControlBlocks } from "../src/pi-event-utils.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. [P0-20] packages/observability/store.mjs 跨进程轮转文件锁与 Windows 重试
// ---------------------------------------------------------------------------

test("P0-20: createRotatingJsonlStore serializes concurrent multi-process rotation without destroying archived generations", async (t) => {
  const dir = mkTempDir(t, "eq-obs-rotate-lock-");
  const storeModuleUrl = pathToFileURL(path.join(REPO_ROOT, "packages/observability/store.mjs")).href;

  // 两个独立子进程同时向同一 events.jsonl 并发高频写入并跨越 4096B 轮转阈值
  const workerScript = `
    import { createRotatingJsonlStore } from ${JSON.stringify(storeModuleUrl)};
    const store = createRotatingJsonlStore({
      dir: ${JSON.stringify(dir)},
      fileName: "events.jsonl",
      maxFileBytes: 4096,
      maxFiles: 4
    });
    const workerId = process.argv[1];
    const pad = "x".repeat(220);
    let okCount = 0;
    for (let i = 0; i < 36; i += 1) {
      const res = store.append({ worker: workerId, seq: i, pad });
      if (res.ok) okCount += 1;
    }
    console.log(JSON.stringify({ okCount, stats: store.stats() }));
  `;

  const runChild = (id) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript, id], {
        cwd: REPO_ROOT,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d.toString("utf8"); });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`worker ${id} exited ${code}: ${err}`));
        else resolve(JSON.parse(out.trim().split("\n").pop()));
      });
    });

  const [rA, rB] = await Promise.all([runChild("A"), runChild("B")]);
  assert.equal(rA.okCount, 36);
  assert.equal(rB.okCount, 36);
  assert.equal(rA.stats.writeErrors, 0);
  assert.equal(rB.stats.writeErrors, 0);

  // 归档代次必须完整保留且无 JSON 损坏行
  const reader = createRotatingJsonlStore({ dir, fileName: "events.jsonl", maxFileBytes: 4096, maxFiles: 4 });
  const events = reader.readEvents({ includeArchives: true, limit: 200 });
  assert.equal(reader.stats().corruptLines, 0);
  assert.ok(fs.existsSync(path.join(dir, "events.1.jsonl")), "archived generation events.1.jsonl must survive concurrent rotation");
  // 总写入约 72 × ~270B ≈ 19.4KB，4 个 4KB 档位应保留接近全部（远多于单档 ~15 条）
  assert.ok(events.length >= 45, `expected preserved rotated events >= 45, got ${events.length}`);
  assert.ok(events.some((e) => e.worker === "A"));
  assert.ok(events.some((e) => e.worker === "B"));
  assert.equal(fs.existsSync(path.join(dir, ".events.jsonl.rotate.lock")), false, "rotation lock must be cleaned up");
});

// ---------------------------------------------------------------------------
// 2. [P1-29] packages/protocol/file-lease.mjs AsyncLocalStorage 隔离并发异步互斥
// ---------------------------------------------------------------------------

test("P1-29: withFileLease enforces mutual exclusion across concurrent async tasks in the same process while preserving nested reentrancy", async (t) => {
  const dir = mkTempDir(t, "eq-als-lease-");
  const lockFile = path.join(dir, "store.lock");
  const stateFile = path.join(dir, "counter.json");
  fs.writeFileSync(stateFile, JSON.stringify({ count: 0 }), "utf8");

  let activeInside = 0;
  let maxConcurrentInside = 0;

  const incrementTask = (workerId) =>
    withFileLease(
      lockFile,
      async () => {
        activeInside += 1;
        maxConcurrentInside = Math.max(maxConcurrentInside, activeInside);
        try {
          const before = JSON.parse(fs.readFileSync(stateFile, "utf8")).count;
          // 嵌套重入（含 async + sync）必须在同一异步链路内放行且不自死锁
          const nested = await withFileLease(lockFile, async () => {
            await delay(15);
            return withFileLeaseSync(lockFile, () => `${workerId}-nested`);
          });
          assert.equal(nested, `${workerId}-nested`);
          fs.writeFileSync(stateFile, JSON.stringify({ count: before + 1 }), "utf8");
        } finally {
          activeInside -= 1;
        }
      },
      5000
    );

  // 同进程 4 个独立并发异步任务必须严格串行，零重叠、零丢更新
  await Promise.all([incrementTask("w1"), incrementTask("w2"), incrementTask("w3"), incrementTask("w4")]);
  assert.equal(maxConcurrentInside, 1, "concurrent async tasks must never overlap inside withFileLease");
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).count, 4, "no read-modify-write lost updates");
});

test("P1-29b: distinct module instances of file-lease share AsyncLocalStorage for nested async->sync reentrancy while preserving concurrent exclusion", async (t) => {
  const dir = mkTempDir(t, "eq-als-cross-copy-");
  const lockFile = path.join(dir, ".graph.lock");
  const leaseUrl = pathToFileURL(path.join(REPO_ROOT, "packages/protocol/file-lease.mjs")).href;
  const secondCopy = await import(`${leaseUrl}?bundledCopy=1`);

  // 1) 模拟 esbuild 打包副本 (withFileLease) 内部调用原生 ESM 副本 (withFileLeaseSync)：绝不自死锁
  const t0 = Date.now();
  const nestedResult = await withFileLease(
    lockFile,
    async () => {
      await delay(10);
      return secondCopy.withFileLeaseSync(lockFile, () => "cross-copy-reentrant-ok", { timeoutMs: 1000 });
    },
    3000
  );
  assert.equal(nestedResult, "cross-copy-reentrant-ok");
  assert.ok(Date.now() - t0 < 1000, "cross-copy nested async->sync lease must reenter immediately");

  // 2) 独立并发异步任务跨越两个模块副本仍必须严格互斥
  let active = 0;
  let peak = 0;
  const runWorker = (leaseFn) =>
    leaseFn(
      lockFile,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          await delay(30);
        } finally {
          active -= 1;
        }
      },
      3000
    );
  await Promise.all([runWorker(withFileLease), runWorker(secondCopy.withFileLease)]);
  assert.equal(peak, 1, "concurrent async tasks across separate file-lease module instances must remain mutually exclusive");
});

// ---------------------------------------------------------------------------
// 3. [P1-9 + P2-10] Memory Dream anchorCommit / 并发保护 / retriever 门限 / 闭合标签
// ---------------------------------------------------------------------------

test("P1-9: Dream passes cwd for anchorCommit and preserves interactive notes & pinned MEMORY.md updates written during Dream", async (t) => {
  const repoDir = mkTempDir(t, "eq-dream-repo-");
  const memRoot = mkTempDir(t, "eq-dream-mem-");

  const git = (...args) =>
    execFileSync("git", args, { cwd: repoDir, windowsHide: true, stdio: "pipe", encoding: "utf8" }).trim();
  git("init");
  git("config", "user.name", "Equaxis");
  git("config", "user.email", "dream@example.invalid");
  fs.writeFileSync(path.join(repoDir, "app.mjs"), "export const answer = 42;\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  const headSha = git("rev-parse", "--short", "HEAD");

  // 先写入初始 MEMORY.md
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Equaxis Memory Index\n\n<!-- equaxis:pinned:start -->\n- Original pinned rule\n<!-- equaxis:pinned:end -->\n"
  });

  // 模拟 Dream 异步 consolidateModel 执行期间：
  // 1) Dream 模型通过 executeCommand 创建含 relatedFiles 的笔记 -> 必须自动注入 anchorCommit
  // 2) 外部交互并发新增了一条笔记 interactive.md 并更新了 MEMORY.md 的 pinned 区块 -> Dream 重写索引时绝不能覆盖丢失！
  const res = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    consolidateModel: async ({ executeCommand }) => {
      const created = executeCommand({
        command: "create",
        path: "notes/dream-anchored.md",
        file_text: "---\nname: dream-anchored\ndescription: Anchored by Dream\ntype: project\nrelatedFiles: [\"app.mjs\"]\n---\nTracks app.mjs."
      });
      assert.equal(created.ok, true);

      // 模拟交互会话在 Dream 执行期间写入新笔记并修改 MEMORY.md 的 pinned 块
      executeMemoryCommand(memRoot, {
        command: "create",
        path: "notes/interactive-added.md",
        file_text: "---\nname: interactive-added\ndescription: Added during Dream\ntype: feedback\n---\nKeep concurrent note."
      });
      executeMemoryCommand(memRoot, {
        command: "str_replace",
        path: "MEMORY.md",
        old_str: "- Original pinned rule",
        new_str: "- Original pinned rule\n- Added interactively during Dream"
      });
      return { actions: 1 };
    }
  });

  assert.equal(res.ran, true);
  const dreamNote = fs.readFileSync(path.join(memRoot, "notes", "dream-anchored.md"), "utf8");
  assert.match(dreamNote, new RegExp(`anchorCommit:\\s*${headSha}`), "Dream create with relatedFiles must auto-populate anchorCommit via cwd");

  const finalIndex = fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8");
  assert.match(finalIndex, /Added interactively during Dream/, "Dream must re-read latest MEMORY.md and preserve concurrent pinned edits");
  assert.match(finalIndex, /notes\/interactive-added\.md/, "Dream must re-scan latest disk files and keep concurrently added notes");
  assert.match(finalIndex, /notes\/dream-anchored\.md/);
});

test("P2-10: retriever keeps minAbsoluteScore intact when alreadyLoaded shrinks remaining candidates below 3, and loadInjectedContext always closes </equaxis_memory>", async (t) => {
  const memRoot = mkTempDir(t, "eq-mem-p210-");

  // 写入 5 篇笔记：3 篇高相关核心主题 + 2 篇仅在长正文中偶然出现一次弱词的噪声笔记
  const notes = [
    ["notes/core-1.md", "Core Alpha", "Alpha architecture", "Alpha protocol architecture design."],
    ["notes/core-2.md", "Core Beta", "Beta architecture", "Beta protocol architecture design."],
    ["notes/core-3.md", "Core Gamma", "Gamma architecture", "Gamma protocol architecture design."],
    ["notes/noise-1.md", "Unrelated Cooking", "Pasta recipe", `${"boil water pasta sauce basil ".repeat(60)} alpha`],
    ["notes/noise-2.md", "Unrelated Travel", "Flight itinerary", `${"airport hotel luggage ticket ".repeat(60)} gamma`]
  ];
  for (const [p, name, desc, body] of notes) {
    executeMemoryCommand(memRoot, {
      command: "create",
      path: p,
      file_text: `---\nname: ${name}\ndescription: ${desc}\ntype: project\n---\n${body}\n`
    });
  }
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Equaxis Memory Index\n" + notes.map(([p, name]) => `- [${name}](${p})`).join("\n") + "\n"
  });

  // 当 3 篇核心笔记均已在 alreadyLoaded 中（剩余未加载仅 2 篇 < 3），
  // retriever 必须仍按全量语料 totalDocs=5 计算 BM25 与 minAbsoluteScore，不得退化为 0 放行低分噪声笔记 noise-1.md
  const hits = await findRelevantMemories(memRoot, "alpha protocol", {
    alreadyLoaded: ["notes/core-1.md", "notes/core-2.md", "notes/core-3.md"]
  });
  assert.equal(hits.length, 0, "low-scoring noise note must not leak through gate when alreadyLoaded leaves < 3 candidates");

  // loadInjectedContext 在极小字符预算下必须始终保底闭合 </equaxis_memory> 标签，供 stripEquaxisControlBlocks 完整剥离
  const port = createFileMemoryPort({ cwd: memRoot, storage: "workspace", rootDir: memRoot });
  for (const budget of [256, 100, 48, 20]) {
    const injected = await port.loadInjectedContext({
      prompt: "alpha protocol",
      maxChars: budget,
      crossProjectText: "<equaxis_cross_project>\n" + "shared ".repeat(30) + "\n</equaxis_cross_project>"
    });
    assert.equal(injected.empty, false);
    assert.ok(injected.text.startsWith("<equaxis_memory>"), `budget=${budget} must start with <equaxis_memory>`);
    assert.ok(injected.text.endsWith("</equaxis_memory>"), `budget=${budget} must preserve closing </equaxis_memory>`);
    assert.equal(
      stripEquaxisControlBlocks(`${injected.text}\n\nreal user query`),
      "real user query",
      `budget=${budget} must strip cleanly via stripEquaxisControlBlocks`
    );
  }
});
