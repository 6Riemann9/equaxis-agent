import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-mem-kernel-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import {
  DREAM_DEFAULTS,
  MEMORY_COMMANDS,
  MEMORY_LIMITS,
  MEMORY_TYPES,
  validateMemoryCommandInput
} from "#protocol/memory-port";
import {
  appendTranscriptTurn,
  assertMemoryPathInside,
  buildMemoryIndexContent,
  buildWikiGraph,
  checkDreamGates,
  createFileMemoryPort,
  describeMemoryAge,
  executeMemoryCommand,
  findRelevantMemories,
  listTranscriptSessions,
  queryWikiEntity,
  readMemoryIndex,
  readRecentTranscripts,
  resolveGitCommonRoot,
  resolveMemoryRoot,
  runDreamCycle,
  scanMemoryFiles,
  searchMemories
} from "#memory";
import { spawnManaged } from "#sandbox/spawn-managed";
import { tokenizeText } from "../packages/memory/retriever.mjs";

const FAKE_SECRET_SK = ["sk", "proj", "abcdefghijklmnop123456"].join("-");
const FAKE_BEARER = ["Bearer", "token_abcdef_1234567890"].join(" ");

function tempDir(t, prefix = "equaxis-mem-kernel-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("project-global path resolution shares Git common root across worktrees and allows overrides", (t) => {
  const root = tempDir(t);
  const fakeHome = path.join(root, "home");
  const mainRepo = path.join(root, "repos", "demo-app");
  const linkedWorktree = path.join(root, "worktrees", "demo-app-feat");
  fs.mkdirSync(path.join(mainRepo, ".git"), { recursive: true });
  fs.mkdirSync(linkedWorktree, { recursive: true });

  const stubExec = (_cmd, _args, opts) => {
    if (path.resolve(opts.cwd) === path.resolve(mainRepo)) return ".git\n";
    if (path.resolve(opts.cwd) === path.resolve(linkedWorktree)) return `${path.join(mainRepo, ".git")}\n`;
    throw new Error("not a git repository");
  };

  assert.equal(resolveGitCommonRoot(linkedWorktree, { execFileSyncImpl: stubExec }), fs.realpathSync.native(mainRepo));

  const mainMem = resolveMemoryRoot({ cwd: mainRepo, homeDir: fakeHome, execFileSyncImpl: stubExec });
  const wtMem = resolveMemoryRoot({ cwd: linkedWorktree, homeDir: fakeHome, execFileSyncImpl: stubExec });
  assert.equal(mainMem, wtMem, "main repo and linked worktree must share the same project memory dir");
  assert.ok(mainMem.startsWith(path.join(fakeHome, ".equaxis", "projects")));
  assert.ok(mainMem.endsWith(path.join("memory")));

  // storage: "workspace" 与显式 rootDir 覆盖
  assert.equal(
    resolveMemoryRoot({ cwd: linkedWorktree, storage: "workspace", homeDir: fakeHome }),
    path.resolve(linkedWorktree, ".equaxis/memory")
  );
  const explicitAbs = path.join(root, "custom-mem");
  assert.equal(resolveMemoryRoot({ cwd: mainRepo, rootDir: explicitAbs, homeDir: fakeHome }), path.resolve(explicitAbs));
  assert.equal(
    resolveMemoryRoot({ cwd: mainRepo, rootDir: ".custom/memory", homeDir: fakeHome }),
    path.resolve(mainRepo, ".custom/memory")
  );
});

test("memory path jail blocks traversal, drive/UNC, ADS, trailing dot/space, NUL and symlink escape", (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "memory");
  const outside = path.join(root, "outside");
  fs.mkdirSync(memRoot, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.md"), "top secret\n");

  const escapeLink = path.join(memRoot, "escape");
  fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");

  const normalized = assertMemoryPathInside(memRoot, "/memories/notes/arch.md");
  assert.equal(normalized.relPath, "notes/arch.md");
  assert.equal(normalized.absPath, path.join(memRoot, "notes", "arch.md"));
  assert.equal(assertMemoryPathInside(memRoot, "/memories").relPath, "");

  for (const bad of [
    "../outside/secret.md",
    "notes/../../outside/secret.md",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "\\\\evil\\share\\pwn.md",
    "//evil/share/pwn.md",
    "notes/stream.md:hidden",
    "notes/bad.",
    "notes/bad ",
    "notes/nul\0byte.md",
    "escape/secret.md"
  ]) {
    assert.throws(() => assertMemoryPathInside(memRoot, bad), `expected path jail error for ${bad}`);
  }
});

test("read-only APIs have zero disk side effects when memory root is uninitialized", async (t) => {
  const root = tempDir(t);
  const uninitializedRoot = path.join(root, "never-created-memory");
  const port = createFileMemoryPort({ rootDir: uninitializedRoot });

  const status = port.status();
  assert.equal(status.ok, true);
  assert.equal(status.backend, "file");
  assert.equal(status.initialized, false);
  assert.equal(status.totalMemories, 0);

  assert.deepEqual(await port.search("architecture"), []);
  assert.deepEqual(await port.recall("architecture"), []);
  assert.deepEqual(await port.graphSnapshot(), { nodes: [], edges: [], brokenLinks: [] });
  assert.equal(await port.queryEntity("Equaxis"), null);
  assert.equal((await port.loadInjectedContext({ prompt: "hello" })).empty, true);
  assert.equal(port.executeToolCommand({ command: "view" }).ok, true);
  assert.equal(port.checkDreamGates().locked, false);
  assert.equal(port.inspectHealth().initialized, false);
  assert.equal(fs.existsSync(uninitializedRoot), false, "read-only operations must not create directories");
});

test("memory_20250818 6 commands enforce protocol validation, unique str_replace, secrets guard, and line views", (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "mem");

  assert.equal(MEMORY_COMMANDS.length, 6);
  assert.deepEqual(MEMORY_TYPES, ["user", "feedback", "project", "reference"]);
  assert.equal(validateMemoryCommandInput({ command: "bogus" }).code, "INVALID_ARGUMENT");
  assert.equal(validateMemoryCommandInput({ command: "view", view_range: [3, 1] }).code, "INVALID_ARGUMENT");
  assert.equal(validateMemoryCommandInput({ command: "insert", path: "a.md", insert_line: -1, insert_text: "x" }).code, "INVALID_ARGUMENT");

  // 1. create + 明文凭据拒写
  const secretFail = executeMemoryCommand(memRoot, {
    command: "create",
    path: "/memories/notes/bad.md",
    file_text: `token: ${FAKE_SECRET_SK}`
  });
  assert.equal(secretFail.ok, false);
  assert.equal(secretFail.code, "SECRET_DETECTED");

  const created = executeMemoryCommand(memRoot, {
    command: "create",
    path: "/memories/notes/build.md",
    file_text: [
      "---",
      "name: Build Notes",
      "description: Offline cargo & desktop test commands",
      "type: project",
      "---",
      "Step one: check packages.",
      "Step one: check packages.",
      "Final step: run checks."
    ].join("\n")
  });
  assert.equal(created.ok, true);

  // 重复 create 被拒绝
  const dupCreate = executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/build.md",
    file_text: "overwrite"
  });
  assert.equal(dupCreate.code, "EEXIST");

  // 2. str_replace：0 命中 / 多命中报行号 / 唯一替换
  assert.equal(
    executeMemoryCommand(memRoot, {
      command: "str_replace",
      path: "notes/build.md",
      old_str: "nonexistent text",
      new_str: "x"
    }).code,
    "NO_MATCH"
  );
  const multi = executeMemoryCommand(memRoot, {
    command: "str_replace",
    path: "notes/build.md",
    old_str: "Step one: check packages.",
    new_str: "Updated"
  });
  assert.equal(multi.code, "MULTIPLE_MATCHES");
  assert.deepEqual(multi.lines, [6, 7]);

  const replaced = executeMemoryCommand(memRoot, {
    command: "str_replace",
    path: "notes/build.md",
    old_str: "Final step: run checks.",
    new_str: "Final step: run npm run check and cargo test --offline."
  });
  assert.equal(replaced.ok, true);

  // 3. insert
  const inserted = executeMemoryCommand(memRoot, {
    command: "insert",
    path: "notes/build.md",
    insert_line: 8,
    insert_text: "Added line eight."
  });
  assert.equal(inserted.ok, true);

  // 4. view 目录与行范围 + 陈旧提示
  const dirView = executeMemoryCommand(memRoot, { command: "view", path: "/memories" });
  assert.equal(dirView.ok, true);
  assert.match(dirView.output, /notes\/build\.md/);

  const rangeView = executeMemoryCommand(memRoot, {
    command: "view",
    path: "notes/build.md",
    view_range: [6, 9]
  });
  assert.equal(rangeView.ok, true);
  assert.match(rangeView.output, /Final step: run npm run check/);
  assert.match(rangeView.output, /Added line eight/);

  const staleView = executeMemoryCommand(
    memRoot,
    { command: "view", path: "notes/build.md" },
    { now: () => Date.now() + 5 * 86_400_000 }
  );
  assert.equal(staleView.age.stale, true);
  assert.match(staleView.output, /treat as a hint/i);

  // 5. rename & delete（含禁止删根目录）
  const renamed = executeMemoryCommand(memRoot, {
    command: "rename",
    old_path: "notes/build.md",
    new_path: "notes/build-guide.md"
  });
  assert.equal(renamed.ok, true);

  assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "" }).code, "MISSING_ARGUMENT");
  assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "/memories" }).code, "FORBIDDEN");
  assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "notes/build-guide.md" }).ok, true);
});

test("readMemoryIndex enforces 200-line and 25KB hard caps and describeMemoryAge formats freshness", (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "mem");
  fs.mkdirSync(memRoot, { recursive: true });

  // 超过 200 行触发 lines 截断
  const manyLines = Array.from({ length: 240 }, (_, i) => `- item ${i + 1}`).join("\n");
  fs.writeFileSync(path.join(memRoot, "MEMORY.md"), manyLines, "utf8");
  const idxLines = readMemoryIndex(memRoot);
  assert.equal(idxLines.truncated, true);
  assert.equal(idxLines.truncatedBy, "lines");
  assert.equal(idxLines.content.split("\n").length, MEMORY_LIMITS.MAX_INDEX_LINES);
  assert.match(idxLines.warning, /truncated/i);

  // 超过 25 KB 但行数较少触发 bytes 截断
  const bigLines = Array.from({ length: 40 }, () => `- ${"x".repeat(900)}`).join("\n");
  fs.writeFileSync(path.join(memRoot, "MEMORY.md"), bigLines, "utf8");
  const idxBytes = readMemoryIndex(memRoot);
  assert.equal(idxBytes.truncated, true);
  assert.equal(idxBytes.truncatedBy, "bytes");
  assert.ok(Buffer.byteLength(idxBytes.content, "utf8") <= MEMORY_LIMITS.MAX_INDEX_BYTES);

  // memoryAge 梯度校验
  const now = 1_780_000_000_000;
  assert.deepEqual(describeMemoryAge(now - 3600_000, now), {
    days: 0,
    label: "today",
    stale: false,
    warning: ""
  });
  assert.equal(describeMemoryAge(now - 26 * 3600_000, now).label, "yesterday");
  const stale = describeMemoryAge(now - 4 * 86_400_000, now);
  assert.equal(stale.stale, true);
  assert.equal(stale.label, "4 days ago");
  assert.match(stale.warning, /4 days old/);
});

test("frontmatter scanner, bilingual lexical search, and sideQuery JIT selector enforce manifest-only & <=5 cap", async (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "mem");
  const port = createFileMemoryPort({ rootDir: memRoot });

  for (let i = 1; i <= 7; i += 1) {
    executeMemoryCommand(memRoot, {
      command: "create",
      path: `notes/topic-${i}.md`,
      file_text: [
        "---",
        `name: Topic ${i}`,
        `description: Note about sandbox isolator module ${i}`,
        `type: ${i % 2 === 0 ? "feedback" : "project"}`,
        "---",
        `BODY_SECRET_TOKEN_${i}: detail text about沙箱隔离与记忆索引 ${i}`
      ].join("\n")
    });
  }

  const scanned = scanMemoryFiles(memRoot);
  assert.equal(scanned.length, 7);

  // 中英双语检索
  const zhHits = searchMemories(memRoot, "沙箱隔离", { limit: 3 });
  assert.equal(zhHits.length, 3);
  assert.match(zhHits[0].content, /沙箱隔离/);

  // sideQuery 只拿轻量 manifest（绝不泄露正文 BODY_SECRET_TOKEN_），过滤幻觉路径且封顶 5 篇
  let receivedManifest = null;
  const jitHits = await findRelevantMemories(memRoot, "sandbox isolator", {
    maxFiles: 10,
    alreadyLoaded: ["notes/topic-1.md"],
    sideQuery: async ({ manifest, maxFiles }) => {
      receivedManifest = { manifest, maxFiles };
      return [
        "notes/topic-1.md", // alreadyLoaded 应被排除
        "notes/nonexistent.md", // 幻觉路径应被过滤
        "notes/topic-2.md",
        "notes/topic-3.md",
        "notes/topic-4.md",
        "notes/topic-5.md",
        "notes/topic-6.md",
        "notes/topic-7.md"
      ];
    }
  });

  assert.equal(receivedManifest.maxFiles, 5);
  assert.equal(receivedManifest.manifest.some((m) => m.path === "notes/topic-1.md"), false);
  assert.equal(JSON.stringify(receivedManifest.manifest).includes("BODY_SECRET_TOKEN"), false);
  assert.equal(jitHits.length, 5);
  assert.deepEqual(jitHits.map((m) => m.path), [
    "notes/topic-2.md",
    "notes/topic-3.md",
    "notes/topic-4.md",
    "notes/topic-5.md",
    "notes/topic-6.md"
  ]);

  // sideQuery 抛错时无感降级为本地词法检索
  const fallbackHits = await port.recall("Topic 7", {
    limit: 2,
    sideQuery: async () => {
      throw new Error("side model unavailable");
    }
  });
  assert.equal(fallbackHits[0].path, "notes/topic-7.md");
});

test("wiki-graph parses wikilinks, relative links, broken links and entity neighborhoods", async (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "mem");
  const port = createFileMemoryPort({ rootDir: memRoot });

  executeMemoryCommand(memRoot, {
    command: "create",
    path: "wiki/runtime-kernel.md",
    file_text: [
      "---",
      "name: Runtime Kernel",
      "description: Core package boundaries",
      "type: project",
      "---",
      "Depends on [[Memory System|memory]] and links to [[MissingConcept]]."
    ].join("\n")
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "wiki/memory-system.md",
    file_text: [
      "---",
      "name: Memory System",
      "description: Four-layer markdown memory stack",
      "type: project",
      "---",
      "See [Kernel Overview](runtime-kernel.md) and [Notes](../notes/workflow.md)."
    ].join("\n")
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/workflow.md",
    file_text: [
      "---",
      "name: Workflow Rule",
      "description: Always run offline cargo tests",
      "type: feedback",
      "---",
      "Refers to [[Runtime Kernel]]."
    ].join("\n")
  });

  const graph = buildWikiGraph(memRoot);
  assert.equal(graph.brokenLinks.length, 1);
  assert.equal(graph.brokenLinks[0].target, "MissingConcept");
  assert.ok(graph.nodes.some((n) => n.id === "wiki/runtime-kernel.md"));
  assert.ok(graph.nodes.some((n) => n.id === "wiki/memory-system.md"));
  assert.ok(graph.edges.some((e) => e.source === "wiki/runtime-kernel.md" && e.target === "wiki/memory-system.md"));

  const detail = await port.queryEntity("Memory System");
  assert.ok(detail);
  assert.equal(detail.entity, "Memory System");
  assert.equal(detail.incoming.length, 1);
  assert.equal(detail.outgoing.length, 2);
  assert.ok(detail.neighbors.some((n) => n.name === "Runtime Kernel"));
  assert.ok(queryWikiEntity(memRoot, "Workflow Rule"));
});

test("transcripts redact secrets and Dreaming enforces 3 gates + 4 phases + MEMORY.md cap", async (t) => {
  const root = tempDir(t);
  const memRoot = path.join(root, "mem");
  let fakeNow = 1_780_000_000_000;
  const port = createFileMemoryPort({
    rootDir: memRoot,
    now: () => fakeNow
  });

  assert.equal(DREAM_DEFAULTS.MIN_INTERVAL_HOURS, 24);
  assert.equal(DREAM_DEFAULTS.MIN_NEW_SESSIONS, 5);

  // 记录带凭据的会话轮次 -> 脱敏写入 transcripts/
  port.recordTurn({
    sessionId: "sess-1",
    userPrompt: `Use ${FAKE_BEARER} against staging`,
    assistantSummary: `Never store ${FAKE_SECRET_SK}`,
    toolsUsed: ["read", "memory"]
  });
  const transcriptText = fs.readFileSync(path.join(memRoot, "transcripts", "sess-1.jsonl"), "utf8");
  assert.equal(transcriptText.includes(FAKE_SECRET_SK), false);
  assert.match(transcriptText, /\[REDACTED\]/);

  // 门禁 1：会话数不足 5 个 -> 跳过运行
  const skippedSessions = await port.dream({ force: false });
  assert.equal(skippedSessions.ran, false);
  assert.match(skippedSessions.skippedReason, /insufficient_sessions/);

  // 补齐到 5 个会话，且插入重复笔记、带置顶块的 MEMORY.md、与陈旧相对日期笔记
  for (let i = 2; i <= 5; i += 1) {
    port.recordTurn({ sessionId: `sess-${i}`, userPrompt: `Turn ${i}`, assistantSummary: `Done ${i}` });
  }
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: [
      "# Custom Header",
      "<!-- equaxis:pinned:start -->",
      "- Pinned invariant rule: never break arch-deps.",
      "<!-- equaxis:pinned:end -->"
    ].join("\n")
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/dup-old.md",
    file_text: "---\nname: Same Rule\ndescription: Deduplicate me\ntype: feedback\n---\nAlways test offline."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/dup-new.md",
    file_text: "---\nname: Same Rule\ndescription: Deduplicate me\ntype: feedback\n---\nAlways test offline."
  });
  // 调整两个重复文件的 mtime 以及一个陈旧含相对日期的文件
  const oldTime = new Date(fakeNow - 4 * 86_400_000);
  const newTime = new Date(fakeNow - 1000);
  fs.utimesSync(path.join(memRoot, "notes", "dup-old.md"), oldTime, oldTime);
  fs.utimesSync(path.join(memRoot, "notes", "dup-new.md"), newTime, newTime);

  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/stale-relative.md",
    file_text: "---\nname: Stale Relative\ndescription: Uses unanchored relative date\ntype: project\n---\nDeployed yesterday without date."
  });
  fs.utimesSync(path.join(memRoot, "notes", "stale-relative.md"), oldTime, oldTime);

  // 门禁 3：活跃 .dream.lock（当前活 PID）必须阻断执行
  const liveLockPath = path.join(memRoot, ".dream.lock");
  fs.writeFileSync(liveLockPath, JSON.stringify({ pid: process.pid, startedMs: fakeNow }), "utf8");
  const lockedRes = await port.dream({ force: true });
  assert.equal(lockedRes.ran, false);
  assert.equal(lockedRes.skippedReason, "dream_locked");

  // 过期锁（已超过 STALE_LOCK_MS 或死 PID）应自动回收并完成 4 阶段整合
  fs.writeFileSync(
    liveLockPath,
    JSON.stringify({ pid: 9999999, startedMs: fakeNow - DREAM_DEFAULTS.STALE_LOCK_MS - 1000 }),
    "utf8"
  );

  let modelSawTranscripts = 0;
  const dreamRes = await runDreamCycle(memRoot, {
    force: false,
    now: () => fakeNow,
    consolidateModel: async ({ transcripts, executeCommand }) => {
      modelSawTranscripts = transcripts.length;
      executeCommand({
        command: "create",
        path: "wiki/dream-digest.md",
        file_text: "---\nname: Dream Digest\ndescription: Consolidated wiki summary\ntype: project\n---\nLinks [[Same Rule]]."
      });
      return { actions: 1 };
    }
  });

  assert.equal(dreamRes.ran, true);
  assert.equal(modelSawTranscripts, 5);
  assert.equal(dreamRes.phases.consolidate.modelApplied, true);
  assert.equal(dreamRes.phases.consolidate.dedupedCount, 1);
  assert.deepEqual(dreamRes.phases.consolidate.dedupedPaths, ["notes/dup-old.md"]);
  assert.ok(dreamRes.phases.consolidate.relativeDateWarnings.some((w) => w.path === "notes/stale-relative.md"));
  assert.equal(fs.existsSync(liveLockPath), false, "dream lock must be released after cycle");

  const rebuiltIndex = fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8");
  assert.match(rebuiltIndex, /Pinned invariant rule: never break arch-deps/);
  assert.match(rebuiltIndex, /\[Same Rule\]\(notes\/dup-new\.md\)/);
  assert.match(rebuiltIndex, /\[Dream Digest\]\(wiki\/dream-digest\.md\)/);
  assert.equal(rebuiltIndex.includes("dup-old.md"), false);

  // 门禁 2：不到 24 小时且无新增足够会话时应跳过
  fakeNow += 2 * 3600_000;
  const skippedInterval = await port.dream({ force: false });
  assert.equal(skippedInterval.ran, false);
  assert.match(skippedInterval.skippedReason, /interval_not_elapsed/);
});

test("memory regression: dangling symlink, EQUAXIS_HOME, CON.txt, protected dirs, quota guards, and pinned block integrity", async (t) => {
  const root = tempDir(t, "equaxis-mem-sec-");
  const memRoot = path.join(root, "mem");
  const customHome = path.join(root, "eq-home");
  fs.mkdirSync(memRoot, { recursive: true });

  // 1. EQUAXIS_HOME 环境变量支持（与 observability 对齐）
  const envMemRoot = resolveMemoryRoot({ cwd: root, env: { EQUAXIS_HOME: customHome } });
  assert.ok(envMemRoot.startsWith(customHome));

  // 2. 悬空符号链接（指向外部不存在目标）与 Windows 保留设备名拦截（fail-closed）
  const missingOutside = path.join(root, "never-created-outside-dir");
  const danglingLink = path.join(memRoot, "dangling-escape");
  fs.symlinkSync(missingOutside, danglingLink, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => assertMemoryPathInside(memRoot, "dangling-escape/secret.md"));
  assert.throws(() => assertMemoryPathInside(memRoot, "notes/CON.txt"));
  assert.throws(() => assertMemoryPathInside(memRoot, "notes/NUL"));

  // 3. delete / rename 禁止作用在 notes/wiki/transcripts/.dream* 上
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/valid.md",
    file_text: "---\nname: Valid\n---\nBody"
  });
  fs.writeFileSync(path.join(memRoot, ".dream-state.json"), "{}\n", "utf8");
  for (const target of ["notes", "wiki", "transcripts", ".dream-state.json", ".dream.lock"]) {
    assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: target }).code, "FORBIDDEN");
  }
  assert.equal(
    executeMemoryCommand(memRoot, { command: "rename", old_path: "notes", new_path: "notes-bak" }).code,
    "FORBIDDEN"
  );
  assert.equal(
    executeMemoryCommand(memRoot, { command: "create", path: ".dream.lock", file_text: "{}" }).code,
    "FORBIDDEN"
  );

  // 4. 非 .md 文件、str_replace、insert、remember() 全写入口配额收口
  assert.equal(
    executeMemoryCommand(memRoot, { command: "create", path: "notes/nonmd.txt", file_text: "ok" }, { maxFiles: 1 }).code,
    "LIMIT_EXCEEDED"
  );
  assert.equal(
    executeMemoryCommand(
      memRoot,
      { command: "str_replace", path: "notes/valid.md", old_str: "Body", new_str: "x".repeat(200) },
      { maxFileBytes: 64 }
    ).code,
    "LIMIT_EXCEEDED"
  );
  assert.equal(
    executeMemoryCommand(
      memRoot,
      { command: "insert", path: "notes/valid.md", insert_line: 3, insert_text: "y".repeat(200) },
      { maxFileBytes: 64 }
    ).code,
    "LIMIT_EXCEEDED"
  );

  const limitedPort = createFileMemoryPort({ rootDir: memRoot, maxFiles: 1, maxFileBytes: 120 });
  const overCount = await limitedPort.remember({ content: "Another note" });
  assert.equal(overCount.ok, false);
  assert.equal(overCount.reason, "limit_exceeded");
  const overSize = await limitedPort.remember({ path: "notes/big.md", content: "z".repeat(200) });
  assert.equal(overSize.ok, false);
  assert.equal(overSize.reason, "file_too_large");

  // 5. buildMemoryIndexContent 严格保留 pinned 闭合块，绝不拦腰切断 end 标记
  const builtIndex = buildMemoryIndexContent({
    existingIndexRaw: [
      "<!-- equaxis:pinned:start -->",
      "- Keep line 1",
      "- Keep line 2",
      "- Keep line 3",
      "<!-- equaxis:pinned:end -->"
    ].join("\n"),
    files: Array.from({ length: 15 }, (_, idx) => ({
      relPath: `notes/item-${idx}.md`,
      area: "notes",
      type: "project",
      name: `Item ${idx}`,
      description: `Entry ${idx}`
    })),
    maxLines: 12,
    maxBytes: 2048
  });
  assert.match(builtIndex, /<!-- equaxis:pinned:start -->[\s\S]*<!-- equaxis:pinned:end -->/);
  assert.ok(builtIndex.trimEnd().split("\n").length <= 12);
});

test("memory regression: .dream.lock token ownership, transcript JWT/PAT/URI redaction, rotation & tail-slicing", async (t) => {
  const root = tempDir(t, "equaxis-mem-dream-");
  const memRoot = path.join(root, "mem");
  const nowMs = 1_785_000_000_000;

  // 1. 扩增凭据脱敏：JWT、github_pat_、postgres credential URI、AIza、PEM 私钥
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const ghPat = ["github_pat", "11ABCDEF0123456789_abcdefghijklmnop"].join("_");
  const dbUri = "postgres://admin:VerySecretDbPwd99@db.example.internal:5432/prod";
  const gcpKey = ["AIza", "SyAbCdEfGhIjKlMnOpQrStUvWxYz12345678"].join("");
  const pem = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG", "-----END PRIVATE KEY-----"].join("\n");

  const port = createFileMemoryPort({ rootDir: memRoot, now: () => nowMs });
  port.recordTurn({
    sessionId: "sess-sec",
    userPrompt: `Check ${jwt} and ${ghPat} and ${dbUri}`,
    assistantSummary: `Never leak ${gcpKey} or\n${pem}`,
    toolsUsed: ["memory"]
  });
  const savedTranscript = fs.readFileSync(path.join(memRoot, "transcripts", "sess-sec.jsonl"), "utf8");
  assert.doesNotMatch(savedTranscript, /VerySecretDbPwd99/);
  assert.doesNotMatch(savedTranscript, /dozjgNryP4J3jVmNHl0w5N/);
  assert.doesNotMatch(savedTranscript, /11ABCDEF0123456789/);
  assert.doesNotMatch(savedTranscript, /SyAbCdEfGhIjKlMnOpQrStUvWxYz12345678/);
  assert.doesNotMatch(savedTranscript, /MIIEvQIBADANBgkqhkiG/);

  // 2. 单会话转录按体积轮转（不虚增会话数）+ readRecentTranscripts 从末尾保留最新轮次
  for (let i = 1; i <= 8; i += 1) {
    appendTranscriptTurn(memRoot, {
      sessionId: "sess-long",
      userPrompt: i === 1 ? `OLDEST_TURN_MARKER ${"a".repeat(160)}` : `Turn ${i} ${"b".repeat(140)}`,
      assistantSummary: i === 8 ? "NEWEST_TURN_MARKER latest status ok" : `Reply ${i}`,
      maxFileBytes: 600
    });
  }
  const sessionList = listTranscriptSessions(memRoot);
  assert.equal(sessionList.sessions.filter((s) => s.sessionId === "sess-long").length, 1);
  assert.equal(fs.existsSync(path.join(memRoot, "transcripts", "sess-long.jsonl.1")), true);
  const recent = readRecentTranscripts(memRoot, { maxSessions: 5, maxCharsPerSession: 240 });
  const longSessionSummary = recent.find((item) => item.sessionId === "sess-long")?.summary ?? "";
  assert.match(longSessionSummary, /NEWEST_TURN_MARKER/);
  assert.equal(longSessionSummary.includes("OLDEST_TURN_MARKER"), false);

  // 3. .dream.lock token 校验：持锁期间若外部接管新锁，旧周期 finally release() 绝不能误删他人锁
  const lockPath = path.join(memRoot, ".dream.lock");
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 9999999, token: "dead-owner", startedMs: nowMs - DREAM_DEFAULTS.STALE_LOCK_MS - 5000 }),
    "utf8"
  );
  const dreamOutcome = await runDreamCycle(memRoot, {
    force: true,
    now: () => nowMs,
    consolidateModel: async () => {
      // 模拟极端抢占下另一进程持有了新 token 的锁
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "foreign-active-token", startedMs: nowMs }),
        "utf8"
      );
      return { actions: 0 };
    }
  });
  assert.equal(dreamOutcome.ran, true);
  assert.equal(fs.existsSync(lockPath), true, "mismatching lock token must not be unlinked");
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "foreign-active-token");
  fs.unlinkSync(lockPath);

  // 4. 空/损坏 .dream.lock（新鲜 mtime）与悬空符号链接 .dream.lock 不得导致 1 小时或永久死锁
  fs.writeFileSync(lockPath, "", "utf8");
  const emptyGate = checkDreamGates(memRoot, { force: true, now: nowMs });
  assert.equal(emptyGate.lockOk, true, "empty corrupt .dream.lock must be recoverable immediately");
  assert.equal(emptyGate.staleLock, true);
  const afterEmpty = await runDreamCycle(memRoot, { force: true, now: () => nowMs });
  assert.equal(afterEmpty.ran, true);
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, "{truncated-json", "utf8");
  const corruptGate = checkDreamGates(memRoot, { force: true, now: nowMs + 100 });
  assert.equal(corruptGate.lockOk, true, "corrupt JSON .dream.lock must be recoverable immediately");
  const afterCorrupt = await runDreamCycle(memRoot, { force: true, now: () => nowMs + 100 });
  assert.equal(afterCorrupt.ran, true);
  assert.equal(fs.existsSync(lockPath), false);

  // 悬空符号链接/junction 位于 .dream.lock（Windows 用 junction 无需管理员权限）
  const danglingTarget = path.join(root, "never-existing-lock-target");
  fs.symlinkSync(danglingTarget, lockPath, process.platform === "win32" ? "junction" : "file");
  const symlinkGate = checkDreamGates(memRoot, { force: true, now: nowMs + 200 });
  assert.equal(symlinkGate.lockOk, true, "dangling symlink at .dream.lock must not permanently deadlock Dream");
  assert.equal(symlinkGate.staleLock, true);
  const afterSymlink = await runDreamCycle(memRoot, { force: true, now: () => nowMs + 200 });
  assert.equal(afterSymlink.ran, true);
  assert.equal(fs.lstatSync(lockPath, { throwIfNoEntry: false }), undefined);
});

test("memory regression: searchMemories and findRelevantMemories surpass 200-file mtime truncation with stopwords/IDF", async (t) => {
  const root = tempDir(t, "equaxis-mem-scale-");
  const memRoot = path.join(root, "mem");
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });

  // 创建 205 篇笔记，其中第 0 篇拥有最老的 mtime，验证突破 mtime 前 200 篇盲截
  const needleAbs = path.join(memRoot, "notes", "legacy-needle.md");
  fs.writeFileSync(
    needleAbs,
    "---\nname: Legacy KVFlow Design\ndescription: Old invariant rule\ntype: project\n---\nUnique marker: quasar_kvflow_sentinel",
    "utf8"
  );
  const oldTime = new Date(1_700_000_000_000);
  fs.utimesSync(needleAbs, oldTime, oldTime);

  for (let i = 1; i <= 204; i += 1) {
    const p = path.join(memRoot, "notes", `noise-${String(i).padStart(3, "0")}.md`);
    fs.writeFileSync(
      p,
      `---\nname: Noise ${i}\ndescription: 关于 的 了 在 the and for common note ${i}\ntype: project\n---\n的 了 在 the and for note body ${i}`,
      "utf8"
    );
    const ts = new Date(1_700_010_000_000 + i * 1000);
    fs.utimesSync(p, ts, ts);
  }

  const hits = searchMemories(memRoot, "的 quasar_kvflow_sentinel the", { limit: 3 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].path, "notes/legacy-needle.md");

  let sideManifest = null;
  const relevant = await findRelevantMemories(memRoot, "quasar_kvflow_sentinel", {
    sideQuery: async ({ manifest }) => {
      sideManifest = manifest;
      return ["notes/legacy-needle.md"];
    }
  });
  assert.ok(sideManifest && sideManifest.length <= 30, "sideQuery must receive bounded prefiltered manifest");
  assert.ok(sideManifest.some((item) => item.path === "notes/legacy-needle.md"));
  assert.equal(relevant[0].path, "notes/legacy-needle.md");
});

test("memory context deduplicates unchanged MEMORY.md index, strips control blocks from search, and hydrates loaded notes across restarts", async (t) => {
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mem-dedup-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, "home");

  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  const memRoot = path.join(root, "mem");
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Index\n- [Preferences Rule](notes/prefs-noise.md)\n"
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/prefs-noise.md",
    file_text: "---\nname: Preferences Noise\ndescription: user instructions equaxis preferences\ntype: project\n---\nDetailed equaxis user preferences instructions checklist."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/sandbox-guide.md",
    file_text: "---\nname: Sandbox Guide\ndescription: Window isolation details\ntype: project\n---\nUnique marker: zephyr_sandbox_isolator"
  });

  // 1) loadInjectedContext 单测：首轮包含 MEMORY.md；同 hash 无新笔记返回 empty=true；有新笔记仅返回增量块
  const port = createFileMemoryPort({ rootDir: memRoot });
  const firstCtx = await port.loadInjectedContext({ prompt: "hello" });
  assert.equal(firstCtx.empty, false);
  assert.equal(firstCtx.indexIncluded, true);
  assert.ok(firstCtx.indexHash);
  assert.match(firstCtx.text, /## MEMORY\.md/);

  const secondEmpty = await port.loadInjectedContext({
    prompt: "列五条吧",
    alreadyLoaded: [],
    previousIndexHash: firstCtx.indexHash
  });
  assert.equal(secondEmpty.empty, true);
  assert.equal(secondEmpty.indexIncluded, false);
  assert.equal(secondEmpty.text, "");

  const thirdIncremental = await port.loadInjectedContext({
    prompt: "zephyr_sandbox_isolator",
    alreadyLoaded: [],
    previousIndexHash: firstCtx.indexHash
  });
  assert.equal(thirdIncremental.empty, false);
  assert.equal(thirdIncremental.indexIncluded, false);
  assert.equal(thirdIncremental.text.includes("## MEMORY.md"), false);
  assert.match(thirdIncremental.text, /## Relevant Notes/);
  assert.match(thirdIncremental.text, /zephyr_sandbox_isolator/);

  // 索引更新后重新注入 MEMORY.md
  executeMemoryCommand(memRoot, {
    command: "insert",
    path: "MEMORY.md",
    insert_line: 2,
    insert_text: "- [Sandbox Guide](notes/sandbox-guide.md)"
  });
  const fourthUpdatedIndex = await port.loadInjectedContext({
    prompt: "hello",
    previousIndexHash: firstCtx.indexHash
  });
  assert.equal(fourthUpdatedIndex.empty, false);
  assert.equal(fourthUpdatedIndex.indexIncluded, true);
  assert.notEqual(fourthUpdatedIndex.indexHash, firstCtx.indexHash);
  assert.match(fourthUpdatedIndex.text, /Sandbox Guide/);

  // 2) memory.ts 扩展端到端校验：剥离 <equaxis_user_preferences> 防误召回、轮次去重、重启恢复分支状态
  const ws = path.join(root, "ws");
  const wsMemRoot = path.join(ws, ".equaxis", "memory");
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: { enabled: true, backend: "file", storage: "workspace", rootDir: ".equaxis/memory", autoRecall: true }
    }),
    "utf8"
  );
  executeMemoryCommand(wsMemRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Index\n- [Prefs](notes/prefs.md)\n- [Sandbox](notes/sbx.md)\n"
  });
  executeMemoryCommand(wsMemRoot, {
    command: "create",
    path: "notes/prefs.md",
    file_text: "---\nname: Equaxis User Prefs\ndescription: equaxis user preferences instructions\ntype: project\n---\nContains equaxis user preferences instructions."
  });
  executeMemoryCommand(wsMemRoot, {
    command: "create",
    path: "notes/sbx.md",
    file_text: "---\nname: Sandbox Rule\ndescription: Restricted token guide\ntype: project\n---\nToken isolation alpha_sbx_marker."
  });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "memory.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const memExt = loaded.extensions.find((ext) => path.basename(ext.path) === "memory.ts");
  assert.ok(memExt);

  const branchEntries = [];
  const makeCtx = () => ({
    cwd: ws,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "mem-dedup-sess",
      getBranch: () => branchEntries
    },
    ui: { setStatus() {}, notify() {} }
  });
  const ctx = makeCtx();
  for (const h of memExt.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);

  const beforeStart = (memExt.handlers.get("before_agent_start") ?? [])[0];
  const r1 = await beforeStart(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "<equaxis_user_preferences>\nUser instructions:\n叫我主人。\n</equaxis_user_preferences>\n\nhello",
      systemPrompt: "sys"
    },
    ctx
  );
  assert.ok(r1?.message?.content);
  assert.equal(r1.message.details.indexIncluded, true);
  assert.deepEqual(r1.message.details.relevantPaths, [], "stripped 'hello' must not match notes via <equaxis_user_preferences> keywords");
  branchEntries.push({
    type: "custom_message",
    customType: r1.message.customType,
    content: r1.message.content,
    details: r1.message.details
  });

  // 同会话后续无关轮次不再重复注入 MEMORY.md
  const r2 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "列五条吧", systemPrompt: "sys" },
    ctx
  );
  assert.equal(r2, undefined);

  // 命中新笔记时仅返回 ## Relevant Notes 增量
  const r3 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "alpha_sbx_marker", systemPrompt: "sys" },
    ctx
  );
  assert.ok(r3?.message?.content);
  assert.equal(r3.message.details.indexIncluded, false);
  assert.equal(r3.message.content.includes("## MEMORY.md"), false);
  assert.deepEqual(r3.message.details.relevantPaths, ["notes/sbx.md"]);
  branchEntries.push({
    type: "custom_message",
    customType: r3.message.customType,
    content: r3.message.content,
    details: r3.message.details
  });
  for (const h of memExt.handlers.get("session_shutdown") ?? []) await h({}, ctx);

  // 新建扩展实例恢复同一会话分支：不重注 MEMORY.md 也不重注 notes/sbx.md
  const reloaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "memory.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  const memExt2 = reloaded.extensions.find((ext) => path.basename(ext.path) === "memory.ts");
  const ctx2 = makeCtx();
  for (const h of memExt2.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx2);
  const beforeStart2 = (memExt2.handlers.get("before_agent_start") ?? [])[0];
  const r4 = await beforeStart2(
    { type: "before_agent_start", messageType: "user", prompt: "alpha_sbx_marker", systemPrompt: "sys" },
    ctx2
  );
  assert.equal(r4, undefined, "resumed session must hydrate already-loaded paths and index hash");

  // compaction 后清空状态并允许重新注入
  for (const h of memExt2.handlers.get("session_compact") ?? []) await h({}, ctx2);
  const r5 = await beforeStart2(
    { type: "before_agent_start", messageType: "user", prompt: "alpha_sbx_marker", systemPrompt: "sys" },
    ctx2
  );
  assert.ok(r5?.message?.content);
  assert.equal(r5.message.details.indexIncluded, true);
  assert.deepEqual(r5.message.details.relevantPaths, ["notes/sbx.md"]);
  for (const h of memExt2.handlers.get("session_shutdown") ?? []) await h({}, ctx2);
});

test("memory retriever rejects single-char CJK noise on chitchat and unrelated cross-topic ASCII queries while preserving relevant hits", async (t) => {
  const root = tempDir(t, "equaxis-mem-precision-");
  const memRoot = path.join(root, "memory");
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });
  fs.writeFileSync(path.join(memRoot, "MEMORY.md"), "# Equaxis Memory Index\n", "utf8");

  const samples = [
    {
      path: "notes/user-preference-rust.md",
      name: "user-preference-rust",
      type: "user",
      desc: "用户偏好使用 Rust 实现新代码/工具",
      body: "用户明确偏好使用 Rust 编写独立 CLI、脚本与高性能工具。"
    },
    {
      path: "notes/powershell-utf8-pitfall.md",
      name: "powershell-utf8-pitfall",
      type: "feedback",
      desc: "本机 PowerShell 5.1 中文乱码踩坑",
      body: "Windows PowerShell 5.1 中文乱码需改用 read 工具或 -Encoding UTF8 解决，且无 && 与 /dev/null。"
    },
    {
      path: "notes/unit-test-rule.md",
      name: "unit-test-rule",
      type: "project",
      desc: "项目规范 — 所有工具函数必须具备单元测试",
      body: "本项目所有工具函数（utility functions）必须配备完整的 node:test 单元测试用例。"
    },
    {
      path: "notes/swarm-git-blocked.md",
      name: "swarm-git-blocked",
      type: "project",
      desc: "swarm worker 对共享 .git 只读，git commit 必然失败",
      body: "swarm worker 沙箱对共享 .git 只读，不能执行 git commit，需协调方 autoCommit 收尾，也不应误判报错。"
    },
    {
      path: "notes/qa-ui-criteria.md",
      name: "qa-ui-criteria",
      type: "project",
      desc: "手动 QA 验收口径",
      body: "构造快照时恰好改 1-2 个干净文件并比对哈希。"
    }
  ];

  for (const item of samples) {
    fs.writeFileSync(
      path.join(memRoot, item.path),
      `---\nname: ${item.name}\ndescription: ${item.desc}\ntype: ${item.type}\n---\n${item.body}\n`,
      "utf8"
    );
  }

  // 1) 闲聊句不得通过单字 "好" 命中 "偏好"/"恰好"，或单字 "错" 命中 "报错"
  assert.deepEqual(await findRelevantMemories(memRoot, "下午好呀"), []);
  assert.deepEqual(await findRelevantMemories(memRoot, "今天天气不错"), []);

  // 2) 包含英文专有名词（github）且笔记仅命中单一泛化中文词（"项目"）时不得误召回
  const githubCrossTopic = await findRelevantMemories(memRoot, "你能帮我看看github的一些新项目吗");
  assert.deepEqual(githubCrossTopic, []);

  // 2b) 宽泛工具盘点问句不得通过“工具/现在/使用”等中文泛词误召回 PowerShell 或开发规范笔记
  assert.deepEqual(await findRelevantMemories(memRoot, "你现在有什么工具可以使用"), []);

  // 3) 强相关查询应精确召回目标笔记，并由相对分差门控剔除低分尾噪
  const rustHits = await findRelevantMemories(memRoot, "帮我用 rust 写个工具");
  assert.ok(rustHits.length >= 1 && rustHits.length <= 2);
  assert.equal(rustHits[0].path, "notes/user-preference-rust.md");

  const psHits = await findRelevantMemories(memRoot, "PowerShell 中文乱码怎么解决");
  assert.deepEqual(psHits.map((h) => h.path), ["notes/powershell-utf8-pitfall.md"]);

  const swarmHits = await findRelevantMemories(memRoot, "swarm worker 不能 git commit 怎么办");
  assert.deepEqual(swarmHits.map((h) => h.path), ["notes/swarm-git-blocked.md"]);
});

test("memory mechanism fixes: hard-wrapped paragraph summary, frontmatter normalization on create, rename/delete backlinks, and Dream broken-link repair", async (t) => {
  const root = tempDir(t, "equaxis-mem-fixes-");
  const memRoot = path.join(root, "mem");
  let fakeNow = Date.UTC(2026, 11, 10, 12, 0, 0);

  // 1) 无 frontmatter 且含中文硬换行/英文硬换行的笔记，应合并完整首段而非在换行逗号处截断
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(memRoot, "notes", "hard-wrapped-cjk.md"),
    [
      "# 并行 swarm worker 的测试文件划分",
      "",
      "## 问题",
      "",
      "`tests/math.test.mjs` 同时包含 math 和 greeter 的测试。两个 worker 各自修改实现文件时，",
      "若都往这个共享测试文件追加断言，合并必然冲突。",
      "",
      "第二段不应被拼入首段。"
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(memRoot, "notes", "hard-wrapped-ascii.md"),
    [
      "# Build Policy",
      "",
      "`npm test` runs cleanly",
      "across all packages."
    ].join("\n"),
    "utf8"
  );

  const scannedInitial = scanMemoryFiles(memRoot, { now: fakeNow });
  const cjkNote = scannedInitial.find((f) => f.relPath === "notes/hard-wrapped-cjk.md");
  const asciiNote = scannedInitial.find((f) => f.relPath === "notes/hard-wrapped-ascii.md");
  assert.equal(cjkNote.hasFrontmatter, false);
  assert.equal(
    cjkNote.description,
    "`tests/math.test.mjs` 同时包含 math 和 greeter 的测试。两个 worker 各自修改实现文件时，若都往这个共享测试文件追加断言，合并必然冲突。"
  );
  assert.equal(asciiNote.description, "`npm test` runs cleanly across all packages.");

  const idxPreview = buildMemoryIndexContent({ files: scannedInitial });
  assert.match(idxPreview, /修改实现文件时，若都往这个共享测试文件追加断言，合并必然冲突。/);

  // 2) memory create 对缺失 frontmatter 的 notes/*.md 自动补齐最小 YAML frontmatter（不改动 MEMORY.md 与已有头部笔记）
  const plainCreate = executeMemoryCommand(
    memRoot,
    {
      command: "create",
      path: "notes/plain-created.md",
      file_text: "# Plain Heading\n\n第一行在逗号处换行，\n第二行接续完成整句。"
    },
    { now: () => fakeNow }
  );
  assert.equal(plainCreate.ok, true);
  assert.equal(plainCreate.frontmatterNormalized, true);

  const fmCreate = executeMemoryCommand(
    memRoot,
    {
      command: "create",
      path: "notes/with-fm.md",
      file_text: "---\nname: Existing FM\ndescription: Explicit\ntype: feedback\n---\nBody line."
    },
    { now: () => fakeNow }
  );
  assert.equal(fmCreate.ok, true);
  assert.equal(fmCreate.frontmatterNormalized, false);

  const idxCreate = executeMemoryCommand(
    memRoot,
    {
      command: "create",
      path: "MEMORY.md",
      file_text: "# Custom Index\n"
    },
    { now: () => fakeNow }
  );
  assert.equal(idxCreate.ok, true);
  assert.equal(idxCreate.frontmatterNormalized, false);

  const scannedAfterCreate = scanMemoryFiles(memRoot, { now: fakeNow });
  const normalizedNote = scannedAfterCreate.find((f) => f.relPath === "notes/plain-created.md");
  assert.equal(normalizedNote.hasFrontmatter, true);
  assert.equal(normalizedNote.name, "Plain Heading");
  assert.equal(normalizedNote.description, "第一行在逗号处换行，第二行接续完成整句。");
  assert.equal(normalizedNote.type, "project");
  assert.equal(normalizedNote.updatedAt, "2026-12-10");

  // 3) rename 自动维护反向链接（跳过代码块）与 delete 返回 affectedBacklinks 警告
  executeMemoryCommand(
    memRoot,
    {
      command: "create",
      path: "notes/target-note.md",
      file_text: "---\nname: Target Note\ndescription: Link target\ntype: project\n---\nTarget body."
    },
    { now: () => fakeNow }
  );
  executeMemoryCommand(
    memRoot,
    {
      command: "create",
      path: "notes/source-ref.md",
      file_text: [
        "---",
        "name: Source Ref",
        "description: References target note",
        "type: project",
        "---",
        "See [[target-note]], [[target-note|Custom Label]], and [Guide](target-note.md#sec).",
        "```md",
        "[[target-note]] inside code block stays intact",
        "```"
      ].join("\n")
    },
    { now: () => fakeNow }
  );

  const renameRes = executeMemoryCommand(
    memRoot,
    {
      command: "rename",
      old_path: "notes/target-note.md",
      new_path: "notes/target-renamed.md"
    },
    { now: () => fakeNow }
  );
  assert.equal(renameRes.ok, true);
  assert.deepEqual(renameRes.updatedBacklinks, ["notes/source-ref.md"]);

  const sourceAfterRename = fs.readFileSync(path.join(memRoot, "notes", "source-ref.md"), "utf8");
  assert.match(sourceAfterRename, /\[\[target-renamed\]\]/);
  assert.match(sourceAfterRename, /\[\[target-renamed\|Custom Label\]\]/);
  assert.match(sourceAfterRename, /\[Guide\]\(target-renamed\.md#sec\)/);
  assert.match(sourceAfterRename, /```md\r?\n\[\[target-note\]\] inside code block stays intact\r?\n```/);
  assert.equal(buildWikiGraph(memRoot).brokenLinks.length, 0);

  const deleteRes = executeMemoryCommand(
    memRoot,
    {
      command: "delete",
      path: "notes/target-renamed.md"
    },
    { now: () => fakeNow }
  );
  assert.equal(deleteRes.ok, true);
  assert.deepEqual(deleteRes.affectedBacklinks, ["notes/source-ref.md"]);
  assert.match(deleteRes.output, /notes\/source-ref\.md/);

  // 4) Dream 对模型暴露 backlinks / bodyPreview / hasFrontmatter / brokenLinkDetails，并确定性修复本次删除/去重产生的断链
  const dreamRoot = path.join(root, "dream-links");
  executeMemoryCommand(dreamRoot, {
    command: "create",
    path: "notes/old-backend.md",
    file_text: "---\nname: Old Backend\ndescription: PowerShell 5.1 notes\ntype: feedback\n---\nStale PowerShell details inside body."
  });
  executeMemoryCommand(dreamRoot, {
    command: "create",
    path: "notes/qa-manual.md",
    file_text: [
      "---",
      "name: QA Manual",
      "description: QA steps and links",
      "type: project",
      "---",
      "Inline ref [[old-backend|Old Shell]] and unrelated [[FutureConcept]].",
      "",
      "- [[old-backend]]"
    ].join("\n")
  });
  executeMemoryCommand(dreamRoot, {
    command: "create",
    path: "notes/dup-old.md",
    file_text: "---\nname: Shared Rule\ndescription: Duplicate rule\ntype: feedback\n---\nAlways use cargo test --offline."
  });
  executeMemoryCommand(dreamRoot, {
    command: "create",
    path: "notes/dup-new.md",
    file_text: "---\nname: Shared Rule\ndescription: Duplicate rule\ntype: feedback\n---\nAlways use cargo test --offline."
  });
  const olderDate = new Date(fakeNow - 4 * 86_400_000);
  const newerDate = new Date(fakeNow - 1000);
  fs.utimesSync(path.join(dreamRoot, "notes", "dup-old.md"), olderDate, olderDate);
  fs.utimesSync(path.join(dreamRoot, "notes", "dup-new.md"), newerDate, newerDate);
  executeMemoryCommand(dreamRoot, {
    command: "create",
    path: "notes/consumer.md",
    file_text: "---\nname: Consumer\ndescription: Links dup note\ntype: project\n---\nRef by file [[dup-old]] and by title [[Shared Rule]]."
  });

  let seenOrient = null;
  let seenFiles = null;
  const dreamResult = await runDreamCycle(dreamRoot, {
    force: true,
    now: () => fakeNow,
    consolidateModel: async ({ orient, files, executeCommand }) => {
      seenOrient = orient;
      seenFiles = files;
      executeCommand({ command: "delete", path: "notes/old-backend.md" });
      return { actions: 1 };
    }
  });

  assert.equal(dreamResult.ok, true);
  assert.equal(dreamResult.ran, true);
  assert.ok(seenOrient.brokenLinkDetails.some((b) => b.target === "FutureConcept"));
  const oldBackendMeta = seenFiles.find((f) => f.path === "notes/old-backend.md");
  assert.deepEqual(oldBackendMeta.backlinks, ["notes/qa-manual.md"]);
  assert.equal(oldBackendMeta.hasFrontmatter, true);
  assert.match(oldBackendMeta.bodyPreview, /Stale PowerShell details/);

  const qaAfterDream = fs.readFileSync(path.join(dreamRoot, "notes", "qa-manual.md"), "utf8");
  assert.equal(qaAfterDream.includes("[[old-backend"), false);
  assert.match(qaAfterDream, /Inline ref Old Shell and unrelated \[\[FutureConcept\]\]\./);

  const consumerAfterDream = fs.readFileSync(path.join(dreamRoot, "notes", "consumer.md"), "utf8");
  assert.match(consumerAfterDream, /\[\[dup-new\]\]/);
  assert.match(consumerAfterDream, /\[\[Shared Rule\]\]/);
  assert.equal(consumerAfterDream.includes("[[dup-old]]"), false);

  assert.ok(
    dreamResult.phases.consolidate.repairedBrokenLinks.some(
      (item) => item.sourcePath === "notes/qa-manual.md" && item.target === "notes/old-backend.md" && item.action === "removed"
    )
  );
  assert.ok(
    dreamResult.phases.consolidate.repairedBrokenLinks.some(
      (item) =>
        item.sourcePath === "notes/consumer.md" &&
        item.target === "notes/dup-old.md" &&
        item.action === "rewritten" &&
        item.replacement === "notes/dup-new.md"
    )
  );
  assert.equal(dreamResult.stats.brokenLinks, 1);
});

test("memory regression: symlink leaf/protected target guards, numeric now, CRLF insert, .MD rename, CJK stopwords, wiki >200 files, and home/prefix paths", (t) => {
  const root = tempDir(t, "equaxis-mem-swarm-reg-");
  const memRoot = path.join(root, "mem");
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });
  fs.mkdirSync(path.join(memRoot, "wiki"), { recursive: true });
  const targetAbs = path.join(memRoot, "notes", "target.md");
  fs.writeFileSync(targetAbs, "line1\r\nline2\r\n", "utf8");
  const lockAbs = path.join(memRoot, ".dream-state.json");
  fs.writeFileSync(lockAbs, "{}", "utf8");

  // 1) numeric now in view + CRLF insert without stray \r
  const viewed = executeMemoryCommand(memRoot, { command: "view", path: "notes/target.md" }, { now: 1_750_000_000_000 });
  assert.equal(viewed.ok, true);
  const inserted = executeMemoryCommand(memRoot, {
    command: "insert",
    path: "notes/target.md",
    insert_line: 2,
    insert_text: "line3"
  });
  assert.equal(inserted.ok, true);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "line1\nline2\nline3\n");

  // 2) case-insensitive .MD rename strips extension cleanly in rewritten wikilinks
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/source-upper.md",
    file_text: "---\nname: SourceUpper\ndescription: upper ext\ntype: project\n---\nbody"
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/linker.md",
    file_text: "---\nname: Linker\ndescription: links upper\ntype: project\n---\nSee [[source-upper]]."
  });
  const renRes = executeMemoryCommand(memRoot, {
    command: "rename",
    old_path: "notes/source-upper.md",
    new_path: "notes/TargetUpper.MD"
  });
  assert.equal(renRes.ok, true);
  const linkerContent = fs.readFileSync(path.join(memRoot, "notes", "linker.md"), "utf8");
  assert.match(linkerContent, /\[\[TargetUpper\]\]/);
  assert.equal(linkerContent.includes("TargetUpper.MD"), false);

  // 3) symlink leaves & realRelPath protected checks
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  const linkToTarget = path.join(memRoot, "notes", "link-target.md");
  const linkToLock = path.join(memRoot, "notes", "link-lock.md");
  const linkToRoot = path.join(memRoot, "notes", "link-root");
  const linkToNotes = path.join(memRoot, "notes", "link-notes");
  const danglingLink = path.join(memRoot, "notes", "dangling-link.md");
  fs.symlinkSync(memRoot, linkToRoot, dirLinkType);
  fs.symlinkSync(path.join(memRoot, "notes"), linkToNotes, dirLinkType);
  let fileSymlinksSupported = false;
  try {
    fs.symlinkSync(targetAbs, linkToTarget);
    fs.symlinkSync(lockAbs, linkToLock);
    fs.symlinkSync(path.join(memRoot, "notes", "missing-target.md"), danglingLink);
    fileSymlinksSupported = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  }

  assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "notes/link-root" }).code, "FORBIDDEN");
  assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "notes/link-notes" }).code, "FORBIDDEN");

  if (fileSymlinksSupported) {
    assert.equal(
      executeMemoryCommand(memRoot, { command: "create", path: "notes/link-target.md", file_text: "overwrite" }, { overwrite: true }).code,
      "FORBIDDEN"
    );
    assert.equal(
      executeMemoryCommand(memRoot, { command: "str_replace", path: "notes/link-target.md", old_str: "line1", new_str: "hack" }).code,
      "FORBIDDEN"
    );
    assert.equal(
      executeMemoryCommand(memRoot, { command: "insert", path: "notes/link-target.md", insert_line: 0, insert_text: "hack" }).code,
      "FORBIDDEN"
    );
    assert.equal(
      executeMemoryCommand(memRoot, { command: "rename", old_path: "notes/link-target.md", new_path: "notes/moved-link.md" }).code,
      "FORBIDDEN"
    );
    assert.equal(
      executeMemoryCommand(memRoot, { command: "rename", old_path: "notes/TargetUpper.MD", new_path: "notes/dangling-link.md" }).code,
      "FORBIDDEN"
    );
    assert.equal(executeMemoryCommand(memRoot, { command: "delete", path: "notes/link-lock.md" }).code, "FORBIDDEN");

    // delete on symlink to normal note unlinks only the symlink
    const delLink = executeMemoryCommand(memRoot, { command: "delete", path: "notes/link-target.md" });
    assert.equal(delLink.ok, true);
    assert.equal(fs.lstatSync(linkToTarget, { throwIfNoEntry: false }), undefined);

    // delete on dangling symlink cleans the symlink itself
    const delDangling = executeMemoryCommand(memRoot, { command: "delete", path: "notes/dangling-link.md" });
    assert.equal(delDangling.ok, true);
    assert.equal(fs.lstatSync(danglingLink, { throwIfNoEntry: false }), undefined);
  }
  assert.equal(fs.existsSync(lockAbs), true);
  assert.equal(fs.readFileSync(targetAbs, "utf8"), "line1\nline2\nline3\n");

  // 4) CJK multi-char stopwords do not leak orphaned single chars; all-stopword queries return []
  for (const greeting of ["你好", "您好", "早安", "午安", "晚安", "谢谢", "好的", "你好早安", "the and of"]) {
    assert.deepEqual(tokenizeText(greeting, { isQuery: true }), [], `expected [] for query "${greeting}"`);
  }
  assert.ok(tokenizeText("偏好").includes("好"), "non-stopword bigram constituent should remain");
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/pref-note.md",
    file_text: "---\nname: 用户偏好\ndescription: 喜欢早起安静工作\ntype: user\n---\n偏好记录"
  });
  assert.deepEqual(searchMemories(memRoot, "你好"), []);
  assert.deepEqual(searchMemories(memRoot, "早安"), []);
  assert.deepEqual(searchMemories(memRoot, "好的"), []);
  assert.deepEqual(searchMemories(memRoot, "the and"), []);

  // 5) queryWikiEntity passes maxFiles: Infinity (>200 notes)
  const bigMem = path.join(root, "big-mem");
  fs.mkdirSync(path.join(bigMem, "notes"), { recursive: true });
  const oldWiki = path.join(bigMem, "notes", "oldest-entity.md");
  fs.writeFileSync(
    oldWiki,
    "---\nname: UniqueOldEntity\ndescription: old wiki node\ntype: project\n---\nLinks [[TargetEntity]].",
    "utf8"
  );
  const oldTs = new Date(1_700_000_000_000);
  fs.utimesSync(oldWiki, oldTs, oldTs);
  for (let i = 0; i < 205; i += 1) {
    const p = path.join(bigMem, "notes", `pad-${String(i).padStart(3, "0")}.md`);
    fs.writeFileSync(p, `---\nname: Pad${i}\ndescription: filler\ntype: project\n---\nfiller ${i}`, "utf8");
    const ts = new Date(1_700_010_000_000 + i * 1000);
    fs.utimesSync(p, ts, ts);
  }
  const entityHit = queryWikiEntity(bigMem, "UniqueOldEntity");
  assert.ok(entityHit, "queryWikiEntity must find oldest node beyond 200 files");
  assert.equal(entityHit.entity, "UniqueOldEntity");

  // 6) resolveMemoryRoot delegates home resolution to resolveEquaxisHomeDir & resolveGitCommonRoot strips \\?\ prefix
  const e2eHome = path.join(root, "e2e-home");
  const wsDir = path.join(root, "ws-e2e");
  fs.mkdirSync(wsDir, { recursive: true });
  const resolvedMemRoot = resolveMemoryRoot({ cwd: wsDir, env: { EQUAXIS_E2E_HOME: e2eHome } });
  assert.ok(resolvedMemRoot.startsWith(path.join(e2eHome, ".equaxis", "projects")));

  const origRealpathNative = fs.realpathSync.native;
  fs.realpathSync.native = () => `\\\\?\\${wsDir}`;
  try {
    assert.equal(resolveGitCommonRoot(wsDir, { execFileSyncImpl: () => { throw new Error("no git"); } }), wsDir);
  } finally {
    fs.realpathSync.native = origRealpathNative;
  }
});

test("memory security & consistency: transcript lock/symlink/sessionId, remember metadata secrets, view dot-symlink, split-secret edits, and rename backlink collision", async (t) => {
  const root = tempDir(t, "equaxis-mem-hardening-");
  const memRoot = path.join(root, "mem");
  const port = createFileMemoryPort({ rootDir: memRoot });

  // 1) sanitizeSessionId must never create dot-prefixed hidden files or Windows reserved device names
  for (const weirdId of ["..", ".", ".hidden-session", "CON", "NUL"]) {
    const res = appendTranscriptTurn(memRoot, {
      sessionId: weirdId,
      userPrompt: `Turn for ${weirdId}`,
      assistantSummary: "Recorded safely"
    });
    assert.equal(res.ok, true);
    assert.equal(path.basename(res.filePath).startsWith("."), false, `sessionId=${weirdId} produced hidden file ${res.filePath}`);
    assert.equal(/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(res.sessionId), false, `sessionId=${weirdId} hit reserved name`);
  }
  const listedIds = new Set(listTranscriptSessions(memRoot).sessions.map((s) => s.sessionId));
  assert.ok(listedIds.size >= 3, "sanitized weird session IDs must be visible to listTranscriptSessions");

  // 2) Multi-process concurrent appendTranscriptTurn with rotation must not corrupt JSONL or drop archives
  const concRoot = path.join(root, "conc-mem");
  const workerScript = [
    `import { appendTranscriptTurn } from ${JSON.stringify(new URL("../packages/memory/transcripts.mjs", import.meta.url).href)};`,
    `const root = process.argv[2];`,
    `const workerId = process.argv[3];`,
    `for (let i = 0; i < 12; i += 1) {`,
    `  appendTranscriptTurn(root, {`,
    `    sessionId: "shared-swarm-sess",`,
    `    userPrompt: "worker-" + workerId + "-turn-" + i + "-" + "x".repeat(120),`,
    `    assistantSummary: "reply-" + workerId + "-" + i,`,
    `    maxFileBytes: 900,`,
    `    maxArchives: 3`,
    `  });`,
    `}`
  ].join("\n");
  const workerFile = path.join(root, "transcript-worker.mjs");
  fs.writeFileSync(workerFile, workerScript, "utf8");
  const spawnWorker = (id) =>
    new Promise((resolve, reject) => {
      const child = spawnManaged(process.execPath, [workerFile, concRoot, String(id)], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${id} exited ${code}: ${stderr}`));
      });
    });
  await Promise.all([spawnWorker(1), spawnWorker(2), spawnWorker(3), spawnWorker(4)]);
  const txDir = path.join(concRoot, "transcripts");
  const txFiles = fs.readdirSync(txDir).filter((f) => f.startsWith("shared-swarm-sess.jsonl"));
  assert.ok(txFiles.includes("shared-swarm-sess.jsonl"), "active transcript file must exist");
  assert.ok(txFiles.includes("shared-swarm-sess.jsonl.1"), "rotated archive .jsonl.1 must survive concurrent rotation");
  let totalValidLines = 0;
  for (const fname of txFiles) {
    const raw = fs.readFileSync(path.join(txDir, fname), "utf8");
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.sessionId, "shared-swarm-sess");
      totalValidLines += 1;
    }
  }
  assert.ok(totalValidLines >= 10, `expected valid non-corrupt lines across active+archives, got ${totalValidLines}`);

  // 3) appendTranscriptTurn must refuse writing through a junction/symlink transcripts/ directory
  const symTxRoot = path.join(root, "sym-tx-mem");
  const outsideVictim = path.join(root, "outside-tx-victim");
  fs.mkdirSync(symTxRoot, { recursive: true });
  fs.mkdirSync(outsideVictim, { recursive: true });
  fs.symlinkSync(outsideVictim, path.join(symTxRoot, "transcripts"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => appendTranscriptTurn(symTxRoot, { sessionId: "escape", userPrompt: "hi", assistantSummary: "bye" }),
    /symlink|forbidden|transcript/i
  );
  assert.deepEqual(fs.readdirSync(outsideVictim), []);

  // 4) remember() rejects MEMORY.md, transcripts/*, and plaintext secrets hidden in name/description/tags
  const memMdRes = await port.remember({ path: "MEMORY.md", content: "trying to overwrite index" });
  assert.equal(memMdRes.ok, false);
  assert.equal(memMdRes.reason, "forbidden_path");

  const txRememberRes = await port.remember({ path: "transcripts/s1.jsonl", content: "trying to overwrite transcript" });
  assert.equal(txRememberRes.ok, false);
  assert.equal(txRememberRes.reason, "forbidden_path");

  const secretInName = await port.remember({ name: `Key ${FAKE_SECRET_SK}`, content: "harmless note body" });
  assert.equal(secretInName.ok, false);
  assert.equal(secretInName.reason, "secret_detected");

  const secretInDesc = await port.remember({
    name: "Auth Note",
    description: `Token ${FAKE_BEARER}`,
    content: "harmless note body"
  });
  assert.equal(secretInDesc.ok, false);
  assert.equal(secretInDesc.reason, "secret_detected");

  // 5) view must block reading internal dot-files through an internal junction/symlink
  const dotDir = path.join(memRoot, ".internal-secret");
  fs.mkdirSync(dotDir, { recursive: true });
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });
  fs.writeFileSync(path.join(dotDir, "state.md"), "INTERNAL_DOT_STATE_SECRET\n", "utf8");
  const dotJunction = path.join(memRoot, "notes", "dot-alias");
  fs.symlinkSync(dotDir, dotJunction, process.platform === "win32" ? "junction" : "dir");
  const viewDotViaLink = executeMemoryCommand(memRoot, { command: "view", path: "notes/dot-alias/state.md" });
  assert.equal(viewDotViaLink.ok, false);
  assert.equal(viewDotViaLink.code, "FORBIDDEN");

  // 6) readMemoryIndex must never read through a symlink at MEMORY.md
  const outsideIndexSecret = path.join(root, "outside-index-secret.txt");
  fs.writeFileSync(outsideIndexSecret, "OUTSIDE_SECRET_INDEX_LEAK\n", "utf8");
  const symIdxRoot = path.join(root, "sym-idx-mem");
  fs.mkdirSync(symIdxRoot, { recursive: true });
  const symIdxPath = path.join(symIdxRoot, "MEMORY.md");
  let idxSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideIndexSecret, symIdxPath);
    idxSymlinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  }
  if (idxSymlinkCreated) {
    const idx = readMemoryIndex(symIdxRoot);
    assert.equal(idx.exists, false);
    assert.equal(idx.content, "");
  }

  // 7) str_replace & insert must block assembling a plaintext secret across edit boundaries
  const seedSplit = executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/split-secret.md",
    file_text: "---\nname: Split\ntype: project\n---\nPrefix sk-pr\n"
  });
  assert.equal(seedSplit.ok, true);
  const assembled = executeMemoryCommand(memRoot, {
    command: "str_replace",
    path: "notes/split-secret.md",
    old_str: "sk-pr",
    new_str: "sk-proj-X"
  });
  assert.equal(assembled.ok, true, "short non-secret placeholder edit still allowed");
  const assembledSecret = executeMemoryCommand(memRoot, {
    command: "str_replace",
    path: "notes/split-secret.md",
    old_str: "X",
    new_str: "abcdefghijklmnop123456"
  });
  assert.equal(assembledSecret.ok, false);
  assert.equal(assembledSecret.code, "SECRET_DETECTED");

  // Also test insert assembling secret header/body across lines
  const seedPem = executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/split-pem.md",
    file_text: "---\nname: SplitPem\ntype: project\n---\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----\n"
  });
  assert.equal(seedPem.ok, true);
  const insertedPem = executeMemoryCommand(memRoot, {
    command: "insert",
    path: "notes/split-pem.md",
    insert_line: 4,
    insert_text: ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")
  });
  assert.equal(insertedPem.ok, false);
  assert.equal(insertedPem.code, "SECRET_DETECTED");

  // 8) rename must not hijack bare [[auth]] pointing to surviving wiki/auth.md when renaming notes/auth.md
  const linkMem = path.join(root, "link-collision-mem");
  executeMemoryCommand(linkMem, {
    command: "create",
    path: "notes/auth.md",
    file_text: "---\nname: Auth\ntype: project\n---\nNotes auth."
  });
  executeMemoryCommand(linkMem, {
    command: "create",
    path: "wiki/auth.md",
    file_text: "---\nname: Auth\ntype: project\n---\nWiki auth canonical."
  });
  // Ensure wiki/auth.md is newer so bare [[auth]] resolves to wiki/auth.md
  const tOld = new Date(1_700_000_000_000);
  const tNew = new Date(1_700_000_100_000);
  fs.utimesSync(path.join(linkMem, "notes", "auth.md"), tOld, tOld);
  fs.utimesSync(path.join(linkMem, "wiki", "auth.md"), tNew, tNew);
  executeMemoryCommand(linkMem, {
    command: "create",
    path: "notes/sub/overview.md",
    file_text: "---\nname: Overview\ntype: project\n---\nSee [Notes Auth](../auth.md) and canonical [[auth]].\n"
  });
  const renameRes = executeMemoryCommand(linkMem, {
    command: "rename",
    old_path: "notes/auth.md",
    new_path: "notes/auth-v2.md"
  });
  assert.equal(renameRes.ok, true);
  const overviewAfter = fs.readFileSync(path.join(linkMem, "notes", "sub", "overview.md"), "utf8");
  assert.match(overviewAfter, /\[Notes Auth\]\(\.\.\/auth-v2\.md\)/, "relative link to renamed notes/auth.md must update");
  assert.match(overviewAfter, /\[\[auth\]\]/, "bare [[auth]] targeting surviving wiki/auth.md must NOT be hijacked");
});

