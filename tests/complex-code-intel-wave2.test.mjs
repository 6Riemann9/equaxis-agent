import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-wave2-codeintel-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { renameAst, resetAstServiceCache } from "../src/ast-tools.mjs";
import { diffBuffersSimple } from "../src/checkpoint-fallback.mjs";
import { applyMultiEdit, MultiEditError } from "../src/code-edit-atomic.mjs";
import {
  buildCodeIndex,
  impactClosure,
  isIndexFresh,
  queryCallees,
  queryCallers,
  queryImporters,
  updateFilesInIndex
} from "../src/code-index.mjs";
import { snapshotToolCheckpoint } from "../src/harness/session-state.mjs";
import { canonicalFileUri, createMemoryLspTransport, LspClient } from "../src/lsp-client.mjs";
import { createLspSessionPool } from "../src/lsp-session-pool.mjs";
import { classifyToolCall, RISK, validateToolInput } from "../src/policy.mjs";
import { diffSessionCheckpoint, undoSessionBatch, undoSessionFile } from "../src/session-checkpoint.mjs";

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Wave 2: CodeGraph fixes isIndexFresh default now, indexes non-src + aliases + .js->.ts + arrow calls + Py/Rs/Go, supports file impact & incremental update", (t) => {
  // 1) isIndexFresh 不传 now 绝不能再抛 TypeError: now is not a function
  assert.equal(isIndexFresh({ builtAt: new Date().toISOString() }), true);
  assert.equal(isIndexFresh({ builtAt: "2000-01-01T00:00:00.000Z" }), false);

  const root = mkTempDir(t, "eq-wave2-graph-");
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });

  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } })
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "demo", imports: { "#pkg/*": "./pkg/*" } })
  );

  // 非 src/ 目录 + TS .js->.ts + tsconfig paths + #imports + 导出箭头函数调用边 + 同名消歧
  fs.writeFileSync(
    path.join(root, "lib", "core.ts"),
    `export const compute = (x: number) => x + 1;\nexport function init() { return 1; }\n`
  );
  fs.writeFileSync(
    path.join(root, "pkg", "other.ts"),
    `export function init() { return 2; }\n`
  );
  fs.writeFileSync(
    path.join(root, "lib", "service.ts"),
    `import { compute, init } from "./core.js";\nexport const runService = () => compute(init());\n`
  );
  fs.writeFileSync(
    path.join(root, "lib", "entry.ts"),
    `import { runService } from "@lib/service";\nimport { init as otherInit } from "#pkg/other";\nexport function start() { return runService() + otherInit(); }\n`
  );
  // Python / Rust / Go 轻量索引验证
  fs.writeFileSync(path.join(root, "scripts", "worker.py"), `def fetch_data():\n    return 1\n\ndef main():\n    return fetch_data()\n`);
  fs.writeFileSync(path.join(root, "scripts", "engine.rs"), `pub fn boot() -> i32 { helper() }\nfn helper() -> i32 { 42 }\n`);
  fs.writeFileSync(path.join(root, "scripts", "srv.go"), `package main\nfunc Serve() { handle() }\nfunc handle() {}\n`);

  const idx = buildCodeIndex({ cwd: root });
  assert.ok(idx.files.some((f) => f.path === "lib/core.ts"), "non-src lib/ must be indexed by default");
  assert.ok(idx.files.some((f) => f.path === "scripts/worker.py"), "Python files should be indexed");
  assert.ok(idx.files.some((f) => f.path === "scripts/engine.rs"), "Rust files should be indexed");
  assert.ok(idx.files.some((f) => f.path === "scripts/srv.go"), "Go files should be indexed");

  // .js->.ts + @lib/* + #pkg/* 导入解析验证
  assert.deepEqual(queryImporters(idx, "lib/core.ts"), ["lib/service.ts"]);
  assert.deepEqual(queryImporters(idx, "lib/service.ts"), ["lib/entry.ts"]);
  assert.deepEqual(queryImporters(idx, "pkg/other.ts"), ["lib/entry.ts"]);

  // 箭头函数调用边 + queryCallees 纯符号名支持 + 作用域消歧（init() 精确指向 lib/core.ts::init 而非 ambiguous）
  const serviceCallees = queryCallees(idx, "runService");
  assert.ok(serviceCallees.some((c) => c.to === "compute" && c.resolved.includes("lib/core.ts::compute")));
  const initEdge = serviceCallees.find((c) => c.to === "init");
  assert.ok(initEdge);
  assert.deepEqual(initEdge.resolved, ["lib/core.ts::init"]);
  assert.equal(initEdge.ambiguous, false);

  // Python / Rust / Go 调用边
  assert.ok(queryCallers(idx, "scripts/worker.py::fetch_data").some((c) => c.from === "scripts/worker.py::main"));
  assert.ok(queryCallers(idx, "scripts/engine.rs::helper").some((c) => c.from === "scripts/engine.rs::boot"));
  assert.ok(queryCallers(idx, "scripts/srv.go::handle").some((c) => c.from === "scripts/srv.go::Serve"));

  // 按文件路径查询 impactClosure 必须给出真实传递影响面（depth > 0）
  const fileImpact = impactClosure(idx, "lib/core.ts");
  assert.equal(fileImpact.found, true);
  assert.ok(fileImpact.depth >= 2, `expected transitive depth >= 2, got ${fileImpact.depth}`);
  assert.ok(fileImpact.files.some((f) => f.file === "lib/service.ts"));
  assert.ok(fileImpact.files.some((f) => f.file === "lib/entry.ts"));

  // 增量更新单文件
  fs.writeFileSync(
    path.join(root, "lib", "core.ts"),
    `export const compute = (x: number) => x + 2;\nexport function init() { return 1; }\nexport function addedFn() { return 9; }\n`
  );
  const updated = updateFilesInIndex(idx, root, ["lib/core.ts"]);
  assert.ok(updated.symbols.some((s) => s.id === "lib/core.ts::addedFn"));
  assert.equal(updated.stats.files, idx.stats.files);
});

test("Wave 2: LSP canonicalFileUri fixes Windows drive/encoding mismatch, batch sync pushes all files before collecting, and unavailable cache expires by TTL", async (t) => {
  // 1) Windows URI 盘符大小写和 %3A 规范化，以及 ~/%7E、空格/%20、非 ASCII 与畸形百分号回退
  assert.equal(canonicalFileUri("file:///D:/proj/a.ts"), "file:///d:/proj/a.ts");
  assert.equal(canonicalFileUri("file:///d%3A/proj/a.ts"), "file:///d:/proj/a.ts");
  assert.equal(canonicalFileUri("file:///D%3a/proj/a.ts"), "file:///d:/proj/a.ts");
  const winRawPath = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\lsp pool\\app.ts";
  const winEncodedUri = "file:///C:/Users/RUNNER%7E1/AppData/Local/Temp/lsp%20pool/app.ts";
  assert.equal(canonicalFileUri(winRawPath), canonicalFileUri(winEncodedUri));
  assert.equal(canonicalFileUri(winRawPath), "file:///c:/Users/RUNNER~1/AppData/Local/Temp/lsp pool/app.ts");
  if (process.platform === "win32") {
    assert.equal(canonicalFileUri(pathToFileURL(winRawPath).href), canonicalFileUri(winRawPath));
  }
  const winUnicodeRaw = "C:\\Users\\测试 目录\\app~1.ts";
  const winUnicodeUri = "file:///C:/Users/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/app%7E1.ts";
  assert.equal(canonicalFileUri(winUnicodeRaw), canonicalFileUri(winUnicodeUri));
  assert.equal(canonicalFileUri("file:///D:/proj/%ZZ.ts"), "file:///d:/proj/%ZZ.ts");

  // 2) LspClient 在服务端返回编码盘符/8.3 URI 时仍能准确命中诊断
  const mem = createMemoryLspTransport({});
  const client = new LspClient(mem.client, { rootUri: "file:///D:/proj" });
  mem.server.send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri: "file:///d%3A/proj/a.ts", diagnostics: [{ severity: 1, message: "Type mismatch" }] }
  });
  mem.server.send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri: winEncodedUri, diagnostics: [{ severity: 1, message: "8.3 space mismatch fixed" }] }
  });
  const got = client.getDiagnostics("file:///D:/proj/a.ts");
  assert.equal(got.length, 1);
  assert.equal(got[0].message, "Type mismatch");
  const gotWin = client.getDiagnostics(winRawPath);
  assert.equal(gotWin.length, 1);
  assert.equal(gotWin[0].message, "8.3 space mismatch fixed");

  // 3) 两阶段批量同步：先收到全部文件 didChange+didSave 后再发出诊断，不产生串行竞态
  const root = mkTempDir(t, "eq-wave2-lsp-");
  const f1 = path.join(root, "a.ts");
  const f2 = path.join(root, "b.ts");
  fs.writeFileSync(f1, "export const a = 1;\n");
  fs.writeFileSync(f2, "import { a } from './a';\nexport const b = a;\n");

  const seenMethods = [];
  const savedUris = new Set();
  const pool = createLspSessionPool({
    transportFactory: async () => {
      let msgHandler = null;
      return {
        onMessage(h) { msgHandler = h; },
        onClose() {},
        send(frame) {
          const body = JSON.parse(String(frame).split("\r\n\r\n").slice(1).join("\r\n\r\n"));
          seenMethods.push(body.method);
          if (body.method === "initialize") {
            queueMicrotask(() => msgHandler?.({ jsonrpc: "2.0", id: body.id, result: { capabilities: {} } }));
          } else if (body.method === "shutdown") {
            queueMicrotask(() => msgHandler?.({ jsonrpc: "2.0", id: body.id, result: null }));
          } else if (body.method === "textDocument/didSave") {
            savedUris.add(body.params.textDocument.uri);
            if (savedUris.size === 2) {
              // 仅在两个文件都完成 didSave 后才回推诊断：串行模式会卡在第一个文件超时，两阶段并发则全部即时收到
              queueMicrotask(() => {
                for (const uri of savedUris) {
                  msgHandler?.({
                    jsonrpc: "2.0",
                    method: "textDocument/publishDiagnostics",
                    params: { uri, diagnostics: [] }
                  });
                }
              });
            }
          }
        },
        async close() {}
      };
    }
  });
  t.after(() => pool.disposeAll());

  const batchRes = await pool.pushBatchUpdatesAndCollectDiagnostics({
    files: [f1, f2],
    workspaceRoot: root,
    waitMs: 500
  });
  assert.equal(batchRes.length, 2);
  assert.equal(batchRes[0].timedOut, false);
  assert.equal(batchRes[1].timedOut, false);

  // 4) unavailableCache 按 TTL 自动过期恢复
  let fakeNow = 1000;
  let attempts = 0;
  const ttlPool = createLspSessionPool({
    unavailableTtlMs: 5000,
    now: () => fakeNow,
    resolveServerSpec: () => {
      attempts += 1;
      return null;
    }
  });
  t.after(() => ttlPool.disposeAll());
  await ttlPool.diagnostics({ filePath: f1, workspaceRoot: root });
  await ttlPool.diagnostics({ filePath: f1, workspaceRoot: root });
  assert.equal(attempts, 1, "within TTL should hit negative cache");
  fakeNow += 6000;
  await ttlPool.diagnostics({ filePath: f1, workspaceRoot: root });
  assert.equal(attempts, 2, "after TTL expires should retry resolving LSP server");
});

test("Wave 2: Policy allows ast_rename expectedHashes + checks all paths, renameAst rolls back atomically, and multi_edit aggregates all validation errors", (t) => {
  const root = mkTempDir(t, "eq-wave2-ast-");
  const validHash = "a".repeat(64);

  // 1) validateToolInput 放行合法复数 expectedHashes（不强求单数 expectedHash）
  const vOk = validateToolInput("ast_rename", {
    path: "a.ts",
    newName: "renamedFn",
    apply: true,
    expectedHashes: { "a.ts": validHash, "b.ts": validHash }
  });
  assert.equal(vOk, null);

  // 2) policy 扫描 expectedHashes 中所有路径：夹带受保护路径 .env 必被拦截
  const pol = classifyToolCall(
    "ast_rename",
    { path: "a.ts", newName: "x", apply: true, expectedHashes: { "a.ts": validHash, ".env": validHash } },
    { protectPaths: [".env"] },
    root
  );
  assert.equal(pol.risk, RISK.BLOCKED);

  // 3) renameAst 多文件写入中途抛错时自动反向回滚已写文件
  const aPath = path.join(root, "a.ts");
  const bPath = path.join(root, "b.ts");
  const aOrig = "export function oldSym() { return 1; }\n";
  const bOrig = "import { oldSym } from './a';\nexport const v = oldSym();\n";
  fs.writeFileSync(aPath, aOrig);
  fs.writeFileSync(bPath, bOrig);
  resetAstServiceCache();
  const preview = renameAst({ path: "a.ts", line: 0, character: 16, scope: "workspace", newName: "newSym" }, { cwd: root });
  assert.throws(
    () =>
      renameAst(
        { path: "a.ts", line: 0, character: 16, scope: "workspace", newName: "newSym", apply: true, expectedHashes: preview.expectedHashes },
        {
          cwd: root,
          onBeforeWriteFile: ({ index }) => {
            if (index === 1) throw new Error("simulated disk failure");
          }
        }
      ),
    /rolled back 1 file/
  );
  assert.equal(fs.readFileSync(aPath, "utf8"), aOrig, "first file must be rolled back on partial failure");
  assert.equal(fs.readFileSync(bPath, "utf8"), bOrig);
  resetAstServiceCache();

  // 4) applyMultiEdit Phase 1 聚合全部错误并保持零写盘
  assert.throws(
    () =>
      applyMultiEdit({
        cwd: root,
        files: [
          { path: "a.ts", edits: [{ oldText: "NON_EXISTENT_A", newText: "X" }] },
          { path: "b.ts", edits: [{ oldText: "NON_EXISTENT_B", newText: "Y" }] }
        ]
      }),
    (err) => {
      assert.ok(err instanceof MultiEditError);
      assert.equal(err.details.failureCount, 2);
      assert.match(err.message, /NON_EXISTENT_A/);
      assert.match(err.message, /NON_EXISTENT_B/);
      return true;
    }
  );
});

test("Wave 2: Real 3-line LCS Unified Diff, summaryOnly checkpoint_diff, batch atomic checkpoint_undo, and clean new-file delete undo", (t) => {
  // 1) 真实 3 行上下文 LCS Unified Diff（不倾倒全文件）
  const beforeLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
  const afterLines = [...beforeLines];
  afterLines[10] = "line-11-edited";
  const diff = diffBuffersSimple("demo.txt", Buffer.from(beforeLines.join("\n") + "\n"), Buffer.from(afterLines.join("\n") + "\n"));
  assert.equal(diff.file.added, 1);
  assert.equal(diff.file.removed, 1);
  assert.match(diff.patch, /@@ -8,7 \+8,7 @@/);
  assert.doesNotMatch(diff.patch, /line-1\n/, "unrelated distant lines must not be dumped into patch");

  // 2) 会话 checkpoint_diff 保留统计与 summaryOnly + 批量原子撤销 + 新建文件撤销不再误报冲突
  const cwd = mkTempDir(t, "eq-wave2-chk-");
  const a = path.join(cwd, "a.js");
  const b = path.join(cwd, "b.js");
  const created = path.join(cwd, "created.js");
  fs.writeFileSync(a, "alpha\nbeta\ngamma\n");
  fs.writeFileSync(b, "one\ntwo\n");

  const record = (toolName, input, work) => {
    const confirm = snapshotToolCheckpoint({
      event: { toolName, input, toolCallId: randomUUID() },
      ctx: { cwd, sessionManager: { getSessionId: () => "sess-1" } },
      state: {},
      config: {},
      projectRoot: cwd,
      trace() {}
    });
    work();
    confirm();
  };

  record("multi_edit", { files: [{ path: a }, { path: b }] }, () => {
    fs.writeFileSync(a, "alpha\nbeta-mod\ngamma\n");
    fs.writeFileSync(b, "one\ntwo-mod\nthree\n");
  });

  const summary = diffSessionCheckpoint({ projectRoot: cwd, sessionId: "sess-1", summaryOnly: true });
  assert.equal(summary.ok, true);
  assert.equal(summary.unifiedDiff, "");
  assert.equal(summary.added, 3);
  assert.equal(summary.removed, 2);
  assert.equal(summary.files.length, 2);

  // 批量 dryRun -> previewHash -> 原子恢复两文件
  const batchDry = undoSessionBatch({ projectRoot: cwd, sessionId: "sess-1", paths: ["a.js", "b.js"], dryRun: true });
  assert.equal(batchDry.ok, true);
  assert.equal(batchDry.files.length, 2);
  const batchRes = undoSessionFile({ projectRoot: cwd, sessionId: "sess-1", paths: ["a.js", "b.js"], previewHash: batchDry.previewHash });
  assert.equal(batchRes.ok, true);
  assert.equal(fs.readFileSync(a, "utf8"), "alpha\nbeta\ngamma\n");
  assert.equal(fs.readFileSync(b, "utf8"), "one\ntwo\n");

  // 撤销新建文件后应写下确认删除态，后续 diff 不误报 USER_MODIFICATION_CONFLICT
  record("write", { path: created, content: "fresh\n" }, () => fs.writeFileSync(created, "fresh\n"));
  const delRes = undoSessionFile({ projectRoot: cwd, sessionId: "sess-1", path: "created.js" });
  assert.equal(delRes.ok, true);
  assert.equal(fs.existsSync(created), false);
  const postDelDiff = diffSessionCheckpoint({ projectRoot: cwd, sessionId: "sess-1", path: "created.js" });
  assert.equal(postDelDiff.ok, true);
  assert.equal(postDelDiff.files[0].conflict, undefined, "deleted new file after undo must not report conflict");
});
