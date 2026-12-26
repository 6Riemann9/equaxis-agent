import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  ResidentNativeSearchClient,
  buildProtectExcludeGlobs,
  disposeResidentSearchClient,
  executeContentSearchBatch,
  resolveRgBinary,
  validateBatchQueryGovernance
} from "../src/content-search.mjs";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { registeredChildren } from "#sandbox/process-tree";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { RISK, classifyToolCall, validateToolInput } from "../src/policy.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_RG_PATH = resolveRgBinary({ repoRoot: REPO_ROOT });
const NATIVE_INFO = resolveNativeAccelerator({ repoRoot: REPO_ROOT });

const HAS_NATIVE = NATIVE_INFO.available;
const HAS_RG = Boolean(REAL_RG_PATH);
const REQUIRE_NATIVE = process.env.EQUAXIS_REQUIRE_NATIVE_SEARCH === "1";
const SKIP_NATIVE =
  !REQUIRE_NATIVE && !HAS_NATIVE ? "equaxis-native binary not built; skipping live native test" : false;
const SKIP_ANY_ENGINE =
  !REQUIRE_NATIVE && !HAS_NATIVE && !HAS_RG
    ? "neither equaxis-native nor rg binary is available; skipping live search test"
    : false;

// 清理桌面权限环境变量，避免宿主机配置反向篡改测试断言，结束时精准还原
const PREV_DESKTOP_PERM_MODE = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

after(async () => {
  await disposeResidentSearchClient();
  await resetTelemetryHubs();
  if (PREV_DESKTOP_PERM_MODE === undefined) {
    delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  } else {
    process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = PREV_DESKTOP_PERM_MODE;
  }
});

function createTempWorkspace(t, prefix = "equaxis-cs-ws-") {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(outer, "workspace");
  const outside = path.join(outer, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  t.after(async () => {
    await disposeResidentSearchClient();
    await resetTelemetryHubs();
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return { outer, ws, outside };
}

function writeFiles(rootDir, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function makeExtensionCtx(cwd, sessionId = "cs-it-session") {
  const notifications = [];
  return {
    cwd,
    hasUI: true,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => []
    },
    notifications,
    ui: {
      notify: (message) => notifications.push(message),
      setStatus: () => {},
      select: async () => "Approve this call",
      confirm: async () => true
    }
  };
}

function collectJsonlFiles(dirPath) {
  const found = [];
  if (!fs.existsSync(dirPath)) return found;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) found.push(...collectJsonlFiles(abs));
    else if (entry.name.endsWith(".jsonl")) found.push(abs);
  }
  return found;
}

function availableSearchRuns() {
  const runs = [];
  if (HAS_NATIVE || REQUIRE_NATIVE) runs.push({ engine: "native", opts: { repoRoot: REPO_ROOT } });
  if (HAS_RG) runs.push({ engine: "rg", opts: { repoRoot: REPO_ROOT, rgPath: REAL_RG_PATH } });
  return runs;
}

test("原生二进制基线门控与无条件保护 Glob / 查询治理校验", () => {
  if (REQUIRE_NATIVE) {
    assert.equal(
      NATIVE_INFO.available,
      true,
      `expected equaxis-native binary when EQUAXIS_REQUIRE_NATIVE_SEARCH=1, got ${JSON.stringify(NATIVE_INFO)}`
    );
  }

  // buildProtectExcludeGlobs 严禁产出正向 glob 以免触发 rg 白名单模式
  const protectGlobs = buildProtectExcludeGlobs([".env", "*.pem"]);
  assert.ok(protectGlobs.length > 0);
  for (const g of protectGlobs) {
    assert.equal(g.startsWith("!"), true, `expected negative glob only, got ${g}`);
  }
  assert.ok(protectGlobs.includes("!**/.env"));
  assert.ok(protectGlobs.includes("!**/*.pem"));

  // 查询级策略治理边界（无需原生子进程）
  assert.equal(validateToolInput("grep_batch", { queries: [] })?.code, "INVALID_ARGUMENT");
  assert.equal(
    validateBatchQueryGovernance({ pattern: "SECRET", path: ".env" }, { cwd: REPO_ROOT, protectPaths: [".env"] }).ruleId,
    "fs.protected_path"
  );
  assert.equal(
    validateBatchQueryGovernance({ pattern: "SAFE", path: ".env.example" }, { cwd: REPO_ROOT, protectPaths: [".env"] }).allowed,
    true
  );
  assert.equal(
    validateBatchQueryGovernance({ pattern: "KEY", path: "~/.ssh/id_rsa" }, { cwd: REPO_ROOT, protectPaths: [".env"] }).ruleId,
    "policy.credential_path_blocked"
  );
  assert.equal(
    validateBatchQueryGovernance({ pattern: "X", path: "../outside" }, { cwd: REPO_ROOT, protectPaths: [".env"] }).ruleId,
    "fs.outside_workspace"
  );
});

test(
  "Native 与 real rg 在单查、6词批量、gitignore、Unicode、嵌套路径及正反glob上精确一致",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-parity-");
    const { ws } = createTempWorkspace(t);
    writeFiles(ws, {
      ".git/HEAD": "ref: refs/heads/main\n",
      ".gitignore": "ignored_dir/\n*.tmp.log\n",
      "ignored_dir/skip.mjs": "const alphaToken = 'SHOULD_NOT_APPEAR';\n",
      "noise.tmp.log": "alphaToken in ignored tmp log\n",
      "src/alpha.mjs": [
        "export function executeToolPlan(ctx) {",
        "  // 中文注释：核心规划器 executeToolPlan 调度入口",
        "  return betaSignal(ctx);",
        "}"
      ].join("\n"),
      "src/nested/beta.ts": [
        "export const chineseMarker = 'ハジミ测试标识符_αβγ';",
        "export function betaSignal() { return 'gammaWave'; }",
        "export const deltaHook = 'deltaHook_v1';"
      ].join("\n"),
      "src/nested/other.mjs": [
        "const epsilonKey = 'epsilonKey_ready';",
        "const zetaFlow = 'zetaFlow_ok';",
        "const gammaCheck = 'gammaWave_only_in_mjs';"
      ].join("\n"),
      "notes/guide.md": "gammaWave also appears in docs\n"
    });

    const queries = [
      { id: "q-alpha", pattern: "executeToolPlan" },
      { id: "q-unicode", pattern: "ハジミ测试标识符_αβγ", literal: true },
      { id: "q-nested-rel", pattern: "betaSignal", path: path.join("src", "nested") },
      { id: "q-glob", pattern: "gammaWave", glob: "!*.md" },
      { id: "q-single-file", pattern: "epsilonKey_ready", path: path.join("src", "nested", "other.mjs"), literal: true },
      { id: "q-ci", pattern: "deltahoOK_v1", ignoreCase: true }
    ];

    const runs = availableSearchRuns();
    const results = await Promise.all(runs.map((r) => executeContentSearchBatch({ cwd: ws, engine: r.engine, queries }, r.opts)));

    for (const res of results) {
      assert.equal(res.summary.succeededCount, 6);
      assert.equal(res.results[0].matchCount, 2);
      assert.equal(res.results[1].matchCount, 1);
      assert.equal(res.results[2].matchCount, 1);
      assert.equal(res.results[3].matchCount, 2);
      assert.equal(res.results[4].matchCount, 1);
      assert.equal(res.results[5].matchCount, 1);

      const singleOnly = await executeContentSearchBatch(
        { cwd: ws, engine: res.engine === "rust-native" ? "native" : "rg", queries: [{ id: "single", pattern: "alphaToken" }] },
        res.engine === "rust-native" ? { repoRoot: REPO_ROOT } : { repoRoot: REPO_ROOT, rgPath: REAL_RG_PATH }
      );
      assert.equal(singleOnly.results[0].matchCount, 0);
    }

    if (results.length === 2) {
      for (let i = 0; i < queries.length; i += 1) {
        const nItem = results[0].results[i];
        const rItem = results[1].results[i];
        assert.equal(nItem.matchCount, rItem.matchCount, `matchCount mismatch on ${queries[i].id}`);
        assert.deepEqual(
          nItem.matches.map(({ file, line, text, isMatch }) => ({ file, line, text, isMatch })),
          rItem.matches.map(({ file, line, text, isMatch }) => ({ file, line, text, isMatch })),
          `matches mismatch on ${queries[i].id}`
        );
      }
    }
  }
);

test(
  "同一行命中重叠模式时 Native 与 rg 均完整保留各自归属，绝不互相吞并",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-overlap-");
    const { ws } = createTempWorkspace(t);
    writeFiles(ws, {
      "src/plan.mjs": [
        "const res = executeToolPlan(input);",
        "const onlySub = ToolPlan(other);",
        "const both = `${executeToolPlan.name}:${ToolPlan.name}`;"
      ].join("\n")
    });

    const queries = [
      { id: "outer", pattern: "executeToolPlan", literal: true },
      { id: "inner", pattern: "ToolPlan", literal: true }
    ];

    const runs = availableSearchRuns();
    const results = await Promise.all(runs.map((r) => executeContentSearchBatch({ cwd: ws, engine: r.engine, queries }, r.opts)));

    for (const res of results) {
      assert.equal(res.results[0].matchCount, 2);
      assert.equal(res.results[1].matchCount, 3);
    }
    if (results.length === 2) {
      assert.deepEqual(
        results[0].results.map((r) => r.matches),
        results[1].results.map((r) => r.matches)
      );
    }
  }
);

test(
  "常驻 Native 进程在原地修改、临时文件原子 rename 替换、删除与新增后立即反映最新磁盘内容",
  { skip: SKIP_NATIVE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-fresh-");
    const { ws } = createTempWorkspace(t);
    const client = new ResidentNativeSearchClient({ repoRoot: REPO_ROOT });
    t.after(async () => {
      await client.dispose();
    });

    const targetFile = path.join(ws, "live.mjs");
    const extraFile = path.join(ws, "added.mjs");
    fs.writeFileSync(targetFile, "const state = 'STAGE_ONE_MARKER';\n", "utf8");

    const r1 = await client.request("fs.grep", { root: ws, pattern: "STAGE_ONE_MARKER", literal: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.matchCount, 1);
    const firstPid = client.pid;
    assert.ok(Number.isInteger(firstPid) && firstPid > 0);

    // 原地覆盖修改
    fs.writeFileSync(targetFile, "const state = 'STAGE_TWO_MARKER';\n", "utf8");
    const r2 = await client.request("fs.grepBatch", {
      root: ws,
      queries: [
        { id: "old", pattern: "STAGE_ONE_MARKER", literal: true },
        { id: "new", pattern: "STAGE_TWO_MARKER", literal: true }
      ]
    });
    assert.equal(r2.results[0].matchCount, 0, "stale hit after direct overwrite");
    assert.equal(r2.results[1].matchCount, 1);
    assert.equal(client.pid, firstPid, "resident child PID must be reused");

    // 临时文件 + renameSync 原子替换
    const tmpSwap = path.join(ws, ".live.mjs.swap");
    fs.writeFileSync(tmpSwap, "const state = 'STAGE_THREE_ATOMIC';\n", "utf8");
    fs.renameSync(tmpSwap, targetFile);
    fs.writeFileSync(extraFile, "const created = 'STAGE_THREE_ATOMIC';\n", "utf8");
    const r3 = await client.request("fs.grepBatch", {
      root: ws,
      queries: [
        { id: "stale2", pattern: "STAGE_TWO_MARKER", literal: true },
        { id: "atomic", pattern: "STAGE_THREE_ATOMIC", literal: true }
      ]
    });
    assert.equal(r3.results[0].matchCount, 0);
    assert.equal(r3.results[1].matchCount, 2);

    // 删除文件后立刻消失
    fs.unlinkSync(targetFile);
    fs.unlinkSync(extraFile);
    const r4 = await client.request("fs.grep", { root: ws, pattern: "STAGE_THREE_ATOMIC", literal: true });
    assert.equal(r4.matchCount, 0);
    assert.equal(client.pid, firstPid);
  }
);

test(
  "protectPaths、.env.example 白名单模板、宿主机凭据屏蔽与符号链接越界防护（Native 与 rg 同步生效）",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-sec-");
    const { ws, outside } = createTempWorkspace(t);
    writeFiles(ws, {
      ".env": "SECRET_VAL=LEAKED_ENV_999\n",
      ".env.custom": "SECRET_VAL=LEAKED_ENV_CUSTOM_999\n",
      ".env.example": "EXAMPLE_VAL=SAFE_TEMPLATE_999\n",
      "certs/server.pem": "-----BEGIN PRIVATE KEY-----\nLEAKED_PEM_999\n",
      "src/app.mjs": "export const appMarker = 'SAFE_APP_999';\n"
    });
    writeFiles(outside, {
      "secret.txt": "OUTSIDE_SECRET_MARKER_9911\n"
    });

    // 创建指向工作区外目录的 symlink/junction（Windows 非管理员支持 junction）
    const escapeLink = path.join(ws, "escaped-link");
    let linkCreated = false;
    try {
      fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      // catch-ok: 若受限环境不允许任何链接创建则保留显式 .. 越界验证
    }

    const protectPaths = [".env", "*.pem"];
    const broadQueries = [
      { id: "leak-scan", pattern: "_999", literal: true },
      ...(linkCreated ? [{ id: "outside-scan", pattern: "OUTSIDE_SECRET_MARKER_9911", literal: true }] : []),
      { id: "tpl-explicit", pattern: "SAFE_TEMPLATE_999", path: ".env.example", literal: true }
    ];

    const runs = availableSearchRuns();
    const results = await Promise.all(
      runs.map((r) => executeContentSearchBatch({ cwd: ws, engine: r.engine, protectPaths, queries: broadQueries }, r.opts))
    );

    for (const res of results) {
      const broadFiles = res.results[0].matches.map((m) => m.file).sort();
      assert.deepEqual(
        broadFiles,
        [".env.example", "src/app.mjs"],
        `protected secrets leaked in ${res.engine}: ${JSON.stringify(broadFiles)}`
      );
      if (linkCreated) {
        assert.equal(res.results[1].matchCount, 0, `symlink/junction outside workspace leaked in ${res.engine}`);
      }
      const tplItem = res.results[res.results.length - 1];
      assert.equal(tplItem.ok, true);
      assert.equal(tplItem.matchCount, 1);
      assert.equal(tplItem.matches[0].file, ".env.example");
    }

    // 显式探测 .env / ~/.ssh / ../outside / escaped-link 必须全部在进入底层前被拦截
    const maliciousQueries = [
      { id: "direct-env", pattern: "SECRET", path: ".env" },
      { id: "ssh-home", pattern: "BEGIN", path: "~/.ssh/id_rsa" },
      { id: "parent-escape", pattern: "OUTSIDE", path: "../outside" },
      ...(linkCreated ? [{ id: "link-escape", pattern: "OUTSIDE", path: "escaped-link" }] : [])
    ];
    const blockedRes = await executeContentSearchBatch(
      { cwd: ws, engine: runs[0].engine, protectPaths, queries: maliciousQueries },
      runs[0].opts
    );
    assert.equal(blockedRes.summary.blockedCount, maliciousQueries.length);
    for (const item of blockedRes.results) {
      assert.equal(item.ok, false);
      assert.equal(item.blocked, true);
    }
  }
);

test(
  "局部失败隔离：单批混入有效查询、非法正则与越界路径时有效查询仍正常返回",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-partial-");
    const { ws } = createTempWorkspace(t);
    writeFiles(ws, {
      "a.mjs": "export const tokenA = 'VALID_PARTIAL_HIT';\n"
    });

    const queries = [
      { id: "ok1", pattern: "VALID_PARTIAL_HIT", literal: true },
      { id: "bad-re", pattern: "[unclosed_regex" },
      { id: "bad-path", pattern: "foo", path: "../outside" },
      { id: "ok2", pattern: "tokenA", literal: true }
    ];

    for (const r of availableSearchRuns()) {
      const res = await executeContentSearchBatch({ cwd: ws, engine: r.engine, queries }, r.opts);
      assert.equal(res.results[0].ok, true, `${r.engine} ok1 failed`);
      assert.equal(res.results[0].matchCount, 1);
      assert.equal(res.results[1].ok, false, `${r.engine} invalid regex should fail`);
      assert.equal(res.results[2].ok, false);
      assert.equal(res.results[2].blocked, true);
      assert.equal(res.results[3].ok, true, `${r.engine} ok2 failed`);
      assert.equal(res.results[3].matchCount, 1);
      assert.equal(res.summary.succeededCount, 2);
      assert.equal(res.summary.blockedCount, 1);
      assert.equal(res.summary.failedCount, 1);
    }
  }
);

test(
  "真实 AbortSignal 协作取消保留常驻 Native 进程 PID，后续查询立即复用",
  { skip: SKIP_NATIVE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-cancel-");
    const { ws } = createTempWorkspace(t);

    // 构建多目录中型测试语料以便在途发起真实 rpc.cancel 帧
    const chunkLine = "alpha_beta_gamma_1234567890_SEARCH_PAYLOAD_LINE\n".repeat(40);
    for (let i = 0; i < 400; i += 1) {
      const sub = path.join(ws, `bucket_${i % 10}`);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, `file_${i}.txt`), `${chunkLine}UNIQUE_AFTER_CANCEL_${String(i).padStart(3, "0")}\n`, "utf8");
    }

    const client = new ResidentNativeSearchClient({ repoRoot: REPO_ROOT });
    t.after(async () => {
      await client.dispose();
    });

    // 预热拿到常驻进程 PID
    const warm = await client.request("fs.grep", { root: ws, pattern: "UNIQUE_AFTER_CANCEL_007", literal: true });
    assert.equal(warm.ok, true);
    assert.equal(warm.matchCount, 1);
    const pidBefore = client.pid;
    assert.ok(pidBefore > 0);

    // 预取消信号应直接退出且不杀子进程
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await client.request("fs.grep", { root: ws, pattern: "SEARCH_PAYLOAD" }, { signal: preAborted.signal });
    assert.equal(preRes.cancelled, true);
    assert.equal(client.isRunning(), true);
    assert.equal(client.pid, pidBefore);

    // 在途取消多个正则批量查询：触发真实 rpc.cancel
    const liveAc = new AbortController();
    const inflightPromise = client.request(
      "fs.grepBatch",
      {
        root: ws,
        queries: Array.from({ length: 12 }, (_, idx) => ({
          id: `c-${idx}`,
          pattern: `[a-z]+_beta_[a-z]+_${12345 + idx}?.*`
        }))
      },
      { signal: liveAc.signal }
    );
    liveAc.abort();
    const cancelRes = await inflightPromise;
    assert.equal(client.isRunning(), true, "rpc.cancel must keep resident equaxis-native process alive");
    assert.equal(client.pid, pidBefore, "resident process PID must stay unchanged after cancel");
    assert.ok(cancelRes.cancelled === true || cancelRes.ok === true);

    // 取消后同一 PID 上再次正常检索，必须精准命中最新内容
    const afterRes = await client.request("fs.grep", { root: ws, pattern: "UNIQUE_AFTER_CANCEL_399", literal: true });
    assert.equal(afterRes.ok, true);
    assert.equal(afterRes.matchCount, 1);
    assert.equal(client.pid, pidBefore);
  }
);

test(
  "常驻进程异常崩溃时严格执行 No-Replay：直接拒绝在途请求，绝不自动重放",
  { skip: SKIP_NATIVE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-crash-");
    const { ws } = createTempWorkspace(t);
    for (let i = 0; i < 60; i += 1) {
      fs.writeFileSync(path.join(ws, `f_${i}.txt`), "payload ".repeat(200) + `\nMARKER_${i}\n`, "utf8");
    }

    let spawnCount = 0;
    const origClient = new ResidentNativeSearchClient({ repoRoot: REPO_ROOT });
    const origEnsureStarted = origClient.ensureStarted.bind(origClient);
    origClient.ensureStarted = () => {
      const prevPid = origClient.pid;
      const child = origEnsureStarted();
      if (child.pid && child.pid !== prevPid) spawnCount += 1;
      return child;
    };
    t.after(async () => {
      await origClient.dispose();
    });

    const warm = await origClient.request("fs.grep", { root: ws, pattern: "MARKER_10", literal: true });
    assert.equal(warm.ok, true);
    assert.equal(spawnCount, 1);
    const pidToKill = origClient.pid;

    const inflight = origClient.request("fs.grepBatch", {
      root: ws,
      queries: Array.from({ length: 10 }, (_, idx) => ({ id: `k${idx}`, pattern: `MARKER_\\d+${idx % 3}` }))
    });
    process.kill(pidToKill);

    await assert.rejects(
      inflight,
      (err) => err && (err.code === "NATIVE_EXITED" || /exited|dispose|Failed to write/i.test(String(err.message)))
    );
    assert.equal(spawnCount, 1, "No-Replay must never respawn and replay crashed in-flight requests");
  }
);

test("真实扩展装配治理：reliability-harness 与 tool-scheduler 协同注册并拦截非法 grep_batch（零跳过）", async (t) => {
  withIsolatedHome(t, "equaxis-cs-ext-gov-");
  const { ws } = createTempWorkspace(t);
  writeFiles(ws, {
    ".env": "API_KEY=SHOULD_NOT_BE_IN_TELEMETRY_SECRET\n",
    "src/service.mjs": "export function launchSearchService() { return 'SEARCH_EXT_LIVE_HIT'; }\n"
  });

  const prevCwd = process.cwd();
  process.chdir(ws);
  try {
    const loaded = await discoverAndLoadExtensions(
      [path.join(REPO_ROOT, ".pi", "extensions")],
      ws,
      path.join(REPO_ROOT, ".pi", "agent")
    );
    assert.deepEqual(loaded.errors, []);

    const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
    const scheduler = loaded.extensions.find((ext) => path.basename(ext.path) === "tool-scheduler.ts");
    assert.ok(harness, "reliability-harness.ts must load");
    assert.ok(scheduler, "tool-scheduler.ts must load");

    const toolCall = harness.handlers.get("tool_call")?.[0];
    assert.ok(toolCall, "reliability-harness must expose tool_call handler");
    const grepBatchTool = scheduler.tools.get("grep_batch");
    assert.ok(grepBatchTool, "tool-scheduler must register grep_batch");
    assert.equal(grepBatchTool.definition.defaultActive, false);

    const ctx = makeExtensionCtx(ws);

    assert.equal(validateToolInput("grep_batch", { queries: [] })?.code, "INVALID_ARGUMENT");
    const blockedEnv = await toolCall(
      { toolCallId: "tc-env", toolName: "grep_batch", input: { queries: [{ pattern: "API_KEY", path: ".env" }] } },
      ctx
    );
    assert.equal(blockedEnv?.block, true);

    const blockedSsh = await toolCall(
      { toolCallId: "tc-ssh", toolName: "grep_batch", input: { queries: [{ pattern: "KEY", path: "~/.ssh/id_rsa" }] } },
      ctx
    );
    assert.equal(blockedSsh?.block, true);

    const blockedOutside = await toolCall(
      { toolCallId: "tc-out", toolName: "grep_batch", input: { queries: [{ pattern: "x", path: "../outside" }] } },
      ctx
    );
    assert.equal(blockedOutside?.block, true);

    const secretArg = classifyToolCall(
      "grep_batch",
      { queries: [{ pattern: "tok", path: "src", api_key: "secret_token_abcdef12345" }] },
      { protectPaths: [".env"] },
      ws
    );
    assert.equal(secretArg.risk, RISK.BLOCKED);

    const allowedVerdict = await toolCall(
      { toolCallId: "tc-ok", toolName: "grep_batch", input: { queries: [{ pattern: "SEARCH_EXT_LIVE_HIT", literal: true }] } },
      ctx
    );
    assert.equal(allowedVerdict, undefined);
  } finally {
    process.chdir(prevCwd);
    await disposeResidentSearchClient();
    await resetTelemetryHubs();
  }
});

test(
  "真实扩展执行链路：grep_batch 端到端搜索、排除 .env 并写入脱敏遥测（Native 或 rg 实机运行）",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    const iso = withIsolatedHome(t, "equaxis-cs-ext-exec-");
    const { ws } = createTempWorkspace(t);
    writeFiles(ws, {
      ".env": "API_KEY=SHOULD_NOT_BE_IN_TELEMETRY_SECRET\n",
      "src/service.mjs": "export function launchSearchService() { return 'SEARCH_EXT_LIVE_HIT'; }\n"
    });

    const prevCwd = process.cwd();
    const prevRgEnv = process.env.EQUAXIS_RG_BIN;
    // withIsolatedHome 会覆写 HOME，若走 rg 兜底需显式传递顶部探测到的真实 rg 路径
    if (!HAS_NATIVE && REAL_RG_PATH) {
      process.env.EQUAXIS_RG_BIN = REAL_RG_PATH;
    }
    process.chdir(ws);

    try {
      const loaded = await discoverAndLoadExtensions(
        [path.join(REPO_ROOT, ".pi", "extensions")],
        ws,
        path.join(REPO_ROOT, ".pi", "agent")
      );
      assert.deepEqual(loaded.errors, []);

      const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
      const scheduler = loaded.extensions.find((ext) => path.basename(ext.path) === "tool-scheduler.ts");
      const toolCall = harness.handlers.get("tool_call")?.[0];
      const grepBatchTool = scheduler.tools.get("grep_batch");
      const ctx = makeExtensionCtx(ws);

      const validInput = {
        queries: [
          { id: "hit", pattern: "SEARCH_EXT_LIVE_HIT", literal: true },
          { id: "env-leak", pattern: "SHOULD_NOT_BE_IN_TELEMETRY_[A-Z]+" }
        ]
      };
      const allowedVerdict = await toolCall({ toolCallId: "tc-ok", toolName: "grep_batch", input: validInput }, ctx);
      assert.equal(allowedVerdict, undefined);

      const execRes = await grepBatchTool.definition.execute("tc-ok", validInput, undefined, undefined, ctx);
      assert.equal(
        execRes.details.ok,
        true,
        `grep_batch execute failed: ${execRes.content?.[0]?.text ?? JSON.stringify(execRes.details)}`
      );
      assert.equal(execRes.details.results[0].matchCount, 1);
      assert.equal(execRes.details.results[1].matchCount, 0, ".env must stay excluded by default reliability config");
      assert.match(execRes.content[0].text, /SEARCH_EXT_LIVE_HIT/);
      assert.doesNotMatch(execRes.content[0].text, /SHOULD_NOT_BE_IN_TELEMETRY_SECRET/);

      const sink = getExtensionTelemetrySink("tool-scheduler", ws);
      assert.ok(sink, "tool-scheduler telemetry sink must exist");
      const records = sink.query();
      const batchEvent = records.find((r) => r.event === "content_search_batch");
      assert.ok(batchEvent, "content_search_batch telemetry event must be recorded");
      assert.equal(batchEvent.data.queryCount, 2);
      assert.equal(batchEvent.data.totalMatches, 1);
      assert.equal(JSON.stringify(records).includes("SEARCH_EXT_LIVE_HIT"), false, "telemetry must not store matched source lines");
      assert.equal(JSON.stringify(records).includes("SHOULD_NOT_BE_IN_TELEMETRY_SECRET"), false, "telemetry must not leak secrets");

      await resetTelemetryHubs();
      const jsonlFiles = collectJsonlFiles(path.join(iso.homeDir, ".equaxis", "projects"));
      for (const jf of jsonlFiles) {
        const raw = fs.readFileSync(jf, "utf8");
        assert.equal(raw.includes("SEARCH_EXT_LIVE_HIT"), false);
        assert.equal(raw.includes("SHOULD_NOT_BE_IN_TELEMETRY_SECRET"), false);
      }

      for (const handler of scheduler.handlers.get("session_shutdown") ?? []) {
        await handler({}, ctx);
      }
    } finally {
      if (prevRgEnv === undefined) delete process.env.EQUAXIS_RG_BIN;
      else process.env.EQUAXIS_RG_BIN = prevRgEnv;
      process.chdir(prevCwd);
      await disposeResidentSearchClient();
      await resetTelemetryHubs();
    }
  }
);

test(
  "#243-06 (BASE-05/BASE-06): 合并正则 ^\\w+$+alpha、重复 query ID 与显式单文件+glob 优先级在 Native 与 rg 间完全一致",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-243-06-");
    const { ws } = createTempWorkspace(t);
    writeFiles(ws, {
      "demo.txt": "alpha\nbeta\n中文\n",
      "demo_crlf.txt": "alpha\r\nbeta\r\n中文\r\n",
      ".env": "alpha=SHOULD_STAY_BLOCKED\n"
    });

    const runs = availableSearchRuns();
    assert.ok(runs.length > 0);

    // 1. BASE-05: 单查 ^\w+$ 与合并 (^\w+$ + alpha) 在 LF 与 CRLF 下均返回 1, 2, 3 与 1
    const singleWordQueries = [{ id: "word-only", pattern: "^\\w+$", path: "demo.txt" }];
    const mergedQueries = [
      { id: "word", pattern: "^\\w+$", path: "demo.txt" },
      { id: "alpha", pattern: "alpha", path: "demo.txt" },
      { id: "word-crlf", pattern: "^\\w+$", path: "demo_crlf.txt" },
      { id: "alpha-crlf", pattern: "alpha", path: "demo_crlf.txt" }
    ];

    // 2. BASE-06: 重复 query ID（显式同名 + 缺省 q2 撞名）必须按输入下标独立归属
    const dupIdQueries = [
      { id: "dup", pattern: "alpha", path: "demo.txt" },
      { id: "dup", pattern: "beta", path: "demo.txt" },
      { id: "q4", pattern: "alpha", path: "demo.txt" },
      { pattern: "中文", path: "demo.txt" }
    ];

    // 3. BASE-06: 显式单文件 path 优先于 glob；目录搜索仍受 glob 过滤；非法 glob 报错；protectPaths 仍拦截
    const precedenceQueries = [
      { id: "explicit-pos-glob", pattern: "alpha", path: "demo.txt", glob: "*.js" },
      { id: "explicit-neg-glob", pattern: "alpha", path: "demo.txt", glob: "!*.txt" },
      { id: "dir-glob-filtered", pattern: "alpha", path: ".", glob: "*.js" },
      { id: "explicit-bad-glob", pattern: "alpha", path: "demo.txt", glob: "[unclosed" },
      { id: "explicit-protected", pattern: "alpha", path: ".env", glob: "*.txt" }
    ];

    const resultsByEngine = [];
    for (const r of runs) {
      const singleWord = await executeContentSearchBatch(
        { cwd: ws, engine: r.engine, queries: singleWordQueries },
        r.opts
      );
      const merged = await executeContentSearchBatch(
        { cwd: ws, engine: r.engine, queries: mergedQueries },
        r.opts
      );
      const dupIds = await executeContentSearchBatch(
        { cwd: ws, engine: r.engine, queries: dupIdQueries },
        r.opts
      );
      const precedence = await executeContentSearchBatch(
        { cwd: ws, engine: r.engine, protectPaths: [".env"], queries: precedenceQueries },
        r.opts
      );

      assert.deepEqual(singleWord.results[0].matches.map((m) => m.line), [1, 2, 3]);
      assert.deepEqual(merged.results[0].matches.map((m) => m.line), [1, 2, 3]);
      assert.deepEqual(merged.results[1].matches.map((m) => m.line), [1]);
      assert.deepEqual(merged.results[2].matches.map((m) => m.line), [1, 2, 3]);
      assert.deepEqual(merged.results[3].matches.map((m) => m.line), [1]);

      assert.equal(dupIds.results[0].id, "dup");
      assert.deepEqual(dupIds.results[0].matches.map((m) => ({ line: m.line, text: m.text })), [{ line: 1, text: "alpha" }]);
      assert.equal(dupIds.results[1].id, "dup");
      assert.deepEqual(dupIds.results[1].matches.map((m) => ({ line: m.line, text: m.text })), [{ line: 2, text: "beta" }]);
      assert.equal(dupIds.results[2].id, "q4");
      assert.deepEqual(dupIds.results[2].matches.map((m) => m.line), [1]);
      assert.equal(dupIds.results[3].id, "q4");
      assert.deepEqual(dupIds.results[3].matches.map((m) => m.line), [3]);

      assert.deepEqual(precedence.results[0].matches.map((m) => m.line), [1]);
      assert.deepEqual(precedence.results[1].matches.map((m) => m.line), [1]);
      assert.equal(precedence.results[2].matchCount, 0);
      assert.equal(precedence.results[3].ok, false);
      assert.equal(precedence.results[4].ok, false);
      assert.equal(precedence.results[4].blocked, true);

      resultsByEngine.push({ singleWord, merged, dupIds, precedence });
    }

    if (resultsByEngine.length === 2) {
      const [nat, rg] = resultsByEngine;
      for (const key of ["singleWord", "merged", "dupIds"]) {
        assert.deepEqual(
          nat[key].results.map((x) => ({ id: x.id, ok: x.ok, matchCount: x.matchCount, matches: x.matches })),
          rg[key].results.map((x) => ({ id: x.id, ok: x.ok, matchCount: x.matchCount, matches: x.matches })),
          `native vs rg parity mismatch in ${key}`
        );
      }
      assert.deepEqual(
        nat.precedence.results.slice(0, 3).map((x) => ({ id: x.id, ok: x.ok, matchCount: x.matchCount, matches: x.matches })),
        rg.precedence.results.slice(0, 3).map((x) => ({ id: x.id, ok: x.ok, matchCount: x.matchCount, matches: x.matches }))
      );
    }
  }
);

test(
  "#243-06 (BASE-09): 大量命中截断、显式二进制跳过、无.git的.gitignore、超长行、中文路径与取消回收子进程",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-base09-");
    const { ws } = createTempWorkspace(t);

    const longSuffix = "X".repeat(700);
    const heavyLines = Array.from({ length: 240 }, (_, i) => `HIT_VOL_TOKEN row_${i}`).join("\n") + "\n";
    writeFiles(ws, {
      // 故意不建 .git 目录，验证 --no-require-git 与 require_git(false) 一致
      ".gitignore": "ignored_sub/\n",
      "ignored_sub/skip.txt": "HIT_VOL_TOKEN\nCHINESE_PATH_HIT\n",
      "a_heavy.txt": heavyLines,
      "b_heavy.txt": heavyLines,
      "long.txt": `LONG_LINE_TOKEN_${longSuffix}\n`,
      "目录 空格/中文文件.txt": "第一行\r\nCHINESE_PATH_HIT_锚点\r\n"
    });
    fs.writeFileSync(path.join(ws, "bin.dat"), Buffer.from("HIT_VOL_TOKEN\0binary_payload\n", "utf8"));

    const queries = [
      { id: "vol", pattern: "HIT_VOL_TOKEN", literal: true, limit: 120 },
      { id: "long", pattern: "LONG_LINE_TOKEN_", literal: true },
      { id: "zh-path", pattern: "CHINESE_PATH_HIT_锚点$", path: path.join("目录 空格", "中文文件.txt") },
      { id: "bin-explicit", pattern: "HIT_VOL_TOKEN", path: "bin.dat", literal: true }
    ];

    const runs = availableSearchRuns();
    const outputs = [];
    for (const r of runs) {
      const res = await executeContentSearchBatch({ cwd: ws, engine: r.engine, queries }, r.opts);
      assert.equal(res.results[0].matchCount, 120);
      assert.equal(res.results[0].matchLimitReached, true);
      assert.equal(res.results[0].truncated, true);
      assert.equal(res.results[0].matches.some((m) => m.file.includes("ignored_sub") || m.file === "bin.dat"), false);
      // 验证不丢行不重行：a_heavy.txt 排在 b_heavy.txt 前，恰好行 1..120
      assert.deepEqual(
        res.results[0].matches.map((m) => `${m.file}:${m.line}`),
        Array.from({ length: 120 }, (_, i) => `a_heavy.txt:${i + 1}`)
      );

      assert.equal(res.results[1].matchCount, 1);
      assert.equal(res.results[1].linesTruncated, true);
      assert.match(res.results[1].matches[0].text, /\.\.\. \[truncated\]$/);

      assert.equal(res.results[2].matchCount, 1);
      assert.equal(res.results[2].matches[0].file, "中文文件.txt");
      assert.equal(res.results[2].matches[0].line, 2);

      assert.equal(res.results[3].matchCount, 0);
      outputs.push(res);

      // 中途取消并确认子进程登记表清空
      const ac = new AbortController();
      const pending = executeContentSearchBatch(
        { cwd: ws, engine: r.engine, queries: [{ id: "abort-q", pattern: "HIT_VOL_TOKEN", literal: true }] },
        { ...r.opts, signal: ac.signal }
      );
      ac.abort();
      const cancelledRes = await pending;
      assert.ok(cancelledRes.cancelled === true || cancelledRes.ok === true);
    }

    if (outputs.length === 2) {
      assert.deepEqual(
        outputs[0].results.map((r) => ({ id: r.id, matchCount: r.matchCount, matchLimitReached: r.matchLimitReached, linesTruncated: r.linesTruncated, matches: r.matches })),
        outputs[1].results.map((r) => ({ id: r.id, matchCount: r.matchCount, matchLimitReached: r.matchLimitReached, linesTruncated: r.linesTruncated, matches: r.matches }))
      );
    }

    await disposeResidentSearchClient();
    const leftoverSearchChildren = registeredChildren().filter((c) => c.label.includes("search") || c.label.includes("rg"));
    assert.deepEqual(leftoverSearchChildren, []);
  }
);

test("Wave1 regression: validateBatchQueryGovernance blocks symlinks/junctions pointing to protected paths and fake .env.example aliases", (t) => {
  const { ws } = createTempWorkspace(t);
  writeFiles(ws, {
    ".env": "TOKEN=1\n",
    ".env.example": "TOKEN=\n",
    "src/app.mjs": "export const ok = true;\n"
  });
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  const protectPaths = [".env", ".git/"];
  assert.equal(validateBatchQueryGovernance({ pattern: "TOKEN", path: ".env.example" }, { cwd: ws, protectPaths }).allowed, true);

  // Windows 非管理员支持 directory junction，优先独立验证 .git 目录链接拦截
  let dirLinkOk = false;
  try {
    fs.symlinkSync(path.join(ws, ".git"), path.join(ws, "git-link"), process.platform === "win32" ? "junction" : "dir");
    dirLinkOk = true;
  } catch {
    // catch-ok: 若受限环境禁建目录链接则降级跳过该项
  }
  if (dirLinkOk) {
    assert.equal(validateBatchQueryGovernance({ pattern: "TOKEN", path: "git-link/config" }, { cwd: ws, protectPaths }).allowed, false);
  }

  let fileLinkOk = false;
  try {
    fs.symlinkSync(path.join(ws, ".env"), path.join(ws, "alias.txt"));
    fs.symlinkSync(path.join(ws, ".env"), path.join(ws, "alias.env.example"));
    fileLinkOk = true;
  } catch {
    // catch-ok: Windows 非提权/非开发者模式下文件符号链接报 EPERM，保留目录 junction 断言不整测跳过
  }
  if (fileLinkOk) {
    assert.equal(validateBatchQueryGovernance({ pattern: "TOKEN", path: "alias.txt" }, { cwd: ws, protectPaths }).allowed, false);
    assert.equal(validateBatchQueryGovernance({ pattern: "TOKEN", path: "alias.txt" }, { cwd: ws, protectPaths }).ruleId, "fs.protected_path");
    assert.equal(validateBatchQueryGovernance({ pattern: "TOKEN", path: "alias.env.example" }, { cwd: ws, protectPaths }).allowed, false);
  }
  assert.ok(dirLinkOk || fileLinkOk, "expected at least directory junction or file symlink check to run");
});

test("ResidentNativeSearchClient handles child.stdin EPIPE errors safely without crashing host process", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  const fakeChild = new EventEmitter();
  fakeChild.pid = 0;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.killed = false;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();

  const client = new ResidentNativeSearchClient({
    binaryPath: process.execPath,
    spawnImpl: () => fakeChild
  });
  t.after(async () => {
    await client.dispose();
  });

  client.ensureStarted();
  assert.ok(
    fakeChild.stdin.listenerCount("error") >= 1,
    "ResidentNativeSearchClient must attach an error listener to child.stdin to prevent unhandled EPIPE crashes"
  );

  const pending = client.request("fs.grep", { root: REPO_ROOT, pattern: "x" }, { timeoutMs: 2000 });
  fakeChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  await assert.rejects(() => pending, /EPIPE|exited/i);
});

test(
  "Native 与 rg 严格对齐 maxLineChars（含 emoji 代理对不截断）与小数/边界数值参数（不整批 Invalid params 崩坏）",
  { skip: SKIP_ANY_ENGINE },
  async (t) => {
    withIsolatedHome(t, "equaxis-cs-opt-parity-");
    const { ws } = createTempWorkspace(t);
    const emojiLine = `TOKEN_${"😀".repeat(40)}`;
    writeFiles(ws, {
      "long.txt": `TOKEN_${"X".repeat(200)}\nTOKEN_SECOND\n`,
      "emoji.txt": `${emojiLine}\n`
    });

    const queries = [
      { id: "line-cap", pattern: "TOKEN_", path: "long.txt", literal: true, maxLineChars: 60 },
      { id: "float-limit", pattern: "TOKEN_", path: "long.txt", literal: true, limit: 1.8, context: -1 },
      { id: "emoji-trunc", pattern: "TOKEN_", path: "emoji.txt", literal: true, maxLineChars: 41 },
      { id: "emoji-fit", pattern: "TOKEN_", path: "emoji.txt", literal: true, maxLineChars: 50 }
    ];

    const runs = availableSearchRuns();
    const results = await Promise.all(
      runs.map((r) => executeContentSearchBatch({ cwd: ws, engine: r.engine, queries }, r.opts))
    );

    const hasLoneSurrogate = (text) => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    for (const res of results) {
      assert.equal(res.summary.succeededCount, 4, `${res.engine} expected all 4 queries ok`);
      assert.equal(res.results[0].linesTruncated, true, `${res.engine} must respect maxLineChars=60`);
      assert.equal(res.results[0].matches[0].text.length, 60 + "... [truncated]".length);
      assert.equal(res.results[1].matchCount, 1, `${res.engine} must clamp float limit=1.8 -> 1`);

      // emojiLine 有 46 个 Unicode 码点（86 个 UTF-16 码元）：maxLineChars=41 按码点截断且无孤立代理对；maxLineChars=50 不应截断
      const emojiTrunc = res.results[2];
      assert.equal(emojiTrunc.linesTruncated, true, `${res.engine} must truncate 46-codepoint line at maxLineChars=41`);
      assert.equal(hasLoneSurrogate(emojiTrunc.matches[0].text), false, `${res.engine} must not emit lone UTF-16 surrogates`);
      assert.equal(emojiTrunc.matches[0].text, `TOKEN_${"😀".repeat(35)}... [truncated]`);

      const emojiFit = res.results[3];
      assert.equal(emojiFit.linesTruncated, false, `${res.engine} must count Unicode code points (46 <= 50), not UTF-16 code units`);
      assert.equal(emojiFit.matches[0].text, emojiLine);
    }

    if (results.length === 2) {
      assert.deepEqual(
        results[0].results.map((r) => ({ id: r.id, ok: r.ok, matchCount: r.matchCount, linesTruncated: r.linesTruncated, matches: r.matches })),
        results[1].results.map((r) => ({ id: r.id, ok: r.ok, matchCount: r.matchCount, linesTruncated: r.linesTruncated, matches: r.matches }))
      );
    }
  }
);

