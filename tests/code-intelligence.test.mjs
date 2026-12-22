import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-codeintel-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { StaleEditGuard } from "#sandbox/workspace-guard";
import { applyMultiEdit, MultiEditError } from "../src/code-edit-atomic.mjs";
import { createMemoryLspTransport } from "../src/lsp-client.mjs";
import { createLspSessionPool } from "../src/lsp-session-pool.mjs";
import codeIntelligenceExtension from "../.pi/extensions/code-intelligence.ts";
import contextHygieneExtension, {
  HEAD_LINES,
  SPILL_BYTE_LIMIT,
  SPILL_LINE_LIMIT,
  TAIL_LINES,
  pruneOldCompactionOutputs,
  sanitizeToolCallId
} from "../.pi/extensions/context-hygiene.ts";

function makeTempWorkspace(prefix = "equaxis-codeintel-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}

function createMockPi(cwd) {
  const tools = new Map();
  const handlers = new Map();
  const statuses = new Map();
  return {
    tools,
    handlers,
    statuses,
    registerTool(def) {
      tools.set(def.name, def);
    },
    on(eventName, fn) {
      if (!handlers.has(eventName)) handlers.set(eventName, []);
      handlers.get(eventName).push(fn);
    },
    setStatus(key, val) {
      statuses.set(key, val);
    },
    async emit(eventName, event, ctx = { cwd, ui: { setStatus() {} } }) {
      let current = event;
      for (const fn of handlers.get(eventName) ?? []) {
        const res = await fn(current, ctx);
        if (res && eventName === "tool_result") {
          current = { ...current, ...res };
        }
      }
      return current;
    }
  };
}

test("applyMultiEdit: 跨文件与同文件多处原子编辑、严格唯一性、防重叠与防陈旧编辑", (t) => {
  const cwd = makeTempWorkspace("multi-edit-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const aPath = path.join(cwd, "a.ts");
  const bPath = path.join(cwd, "b.ts");
  fs.writeFileSync(aPath, "\uFEFFconst alpha = 1;\r\nconst beta = 2;\r\nconst gamma = 3;\r\n", "utf8");
  fs.writeFileSync(bPath, "export const value = 'old';\n", "utf8");

  // 1) 成功执行跨文件原子编辑，并保留 BOM 与 CRLF 行尾
  const guard = new StaleEditGuard();
  guard.recordRead("a.ts", cwd);
  guard.recordRead("b.ts", cwd);

  const okRes = applyMultiEdit({
    cwd,
    staleGuard: guard,
    files: [
      {
        path: "a.ts",
        edits: [
          { oldText: "const alpha = 1;", newText: "const alpha = 10;" },
          { oldText: "const gamma = 3;", newText: "const gamma = 30;" }
        ]
      },
      {
        path: "b.ts",
        edits: [{ oldText: "value = 'old'", newText: "value = 'new'" }]
      }
    ]
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.editCount, 3);
  const nextA = fs.readFileSync(aPath, "utf8");
  assert.ok(nextA.startsWith("\uFEFF"), "应保留原始 UTF-8 BOM");
  assert.ok(nextA.includes("const alpha = 10;\r\nconst beta = 2;\r\nconst gamma = 30;\r\n"));
  assert.equal(fs.readFileSync(bPath, "utf8"), "export const value = 'new';\n");

  // 2) 同文件多次出现相同片段时拒绝模糊匹配，且不改动任何文件
  fs.writeFileSync(aPath, "const x = 1;\nconst x = 1;\n", "utf8");
  guard.recordRead("a.ts", cwd);
  const bBeforeAmbiguous = fs.readFileSync(bPath, "utf8");
  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        staleGuard: guard,
        files: [
          { path: "b.ts", edits: [{ oldText: "new", newText: "changed" }] },
          { path: "a.ts", edits: [{ oldText: "const x = 1;", newText: "const x = 2;" }] }
        ]
      }),
    (err) => err instanceof MultiEditError && err.code === "AMBIGUOUS_MATCH" && err.details.occurrences === 2
  );
  assert.equal(fs.readFileSync(bPath, "utf8"), bBeforeAmbiguous, "前置校验失败不应修改任何文件");

  // 3) 同文件多处 edit 区间重叠校验（包含拆分为两条 files 项的同文件情况）
  fs.writeFileSync(aPath, "function demo(x) {\n  return x + 1;\n}\n", "utf8");
  guard.recordRead("a.ts", cwd);
  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        files: [
          { path: "a.ts", edits: [{ oldText: "function demo(x) {\n  return x + 1;", newText: "A" }] },
          { path: "a.ts", edits: [{ oldText: "return x + 1;\n}", newText: "B" }] }
        ]
      }),
    (err) => err instanceof MultiEditError && err.code === "OVERLAPPING_EDITS"
  );

  // 4) 可选 normalizeTrailingWhitespace：默认关闭时失败，开启后严格唯一命中
  fs.writeFileSync(aPath, "const spaced = 1;   \nconst tail = 2;\n", "utf8");
  guard.recordRead("a.ts", cwd);
  assert.throws(
    () => applyMultiEdit({ cwd, path: "a.ts", edits: [{ oldText: "const spaced = 1;\n", newText: "const spaced = 9;\n" }] }),
    (err) => err instanceof MultiEditError && err.code === "NOT_FOUND"
  );
  applyMultiEdit({
    cwd,
    staleGuard: guard,
    normalizeTrailingWhitespace: true,
    path: "a.ts",
    edits: [{ oldText: "const spaced = 1;\n", newText: "const spaced = 9;\n" }]
  });
  assert.equal(fs.readFileSync(aPath, "utf8"), "const spaced = 9;\nconst tail = 2;\n");

  // 5) 防工作区外路径逃逸与陈旧读校验
  assert.throws(
    () => applyMultiEdit({ cwd, path: "../outside.txt", edits: [{ oldText: "a", newText: "b" }] }),
    (err) => err instanceof MultiEditError && err.code === "PATH_OUTSIDE_WORKSPACE"
  );

  // 外部并发修改文件导致 StaleEditGuard 拦截
  fs.writeFileSync(aPath, "const spaced = 999;\nconst tail = 2;\n", "utf8");
  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        staleGuard: guard,
        path: "a.ts",
        edits: [{ oldText: "const tail = 2;", newText: "const tail = 3;" }]
      }),
    (err) => err instanceof MultiEditError && err.code === "STALE_EDIT"
  );

  // 6) 中途写入失败自动全量回滚第一个已修改文件
  guard.recordRead("a.ts", cwd);
  guard.recordRead("b.ts", cwd);
  const aOriginal = fs.readFileSync(aPath, "utf8");
  const bOriginal = fs.readFileSync(bPath, "utf8");
  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        staleGuard: guard,
        files: [
          { path: "a.ts", edits: [{ oldText: "const tail = 2;", newText: "const tail = 22;" }] },
          { path: "b.ts", edits: [{ oldText: "value = 'new'", newText: "value = 'v2'" }] }
        ],
        onBeforeWriteFile({ index }) {
          if (index === 1) throw new Error("simulated disk failure");
        }
      }),
    (err) => err instanceof MultiEditError && err.code === "ATOMIC_ROLLBACK"
  );
  assert.equal(fs.readFileSync(aPath, "utf8"), aOriginal, "File A 必须回滚至编辑前原始内容");
  assert.equal(fs.readFileSync(bPath, "utf8"), bOriginal);

  // 7) Windows 大小写不敏感路径去重合并、原始字节 Buffer SHA-256 对齐与 EBUSY 重命名重试
  const mixedFile = path.join(cwd, "MixedCase.ts");
  const rawBytes = Buffer.concat([
    Buffer.from("const first = 1;\nconst second = 2;\n// non-utf8: ", "utf8"),
    Buffer.from([0xff, 0xfe, 0x0a])
  ]);
  fs.writeFileSync(mixedFile, rawBytes);
  const snap = guard.recordRead("MixedCase.ts", cwd);
  const dryBufHash = applyMultiEdit({
    cwd,
    dryRun: true,
    platform: "win32",
    files: [
      { path: "MixedCase.ts", expectedSha256: snap.sha256, edits: [{ oldText: "first = 1", newText: "first = 10" }] },
      { path: "mixedcase.ts", edits: [{ oldText: "second = 2", newText: "second = 20" }] }
    ]
  });
  assert.equal(dryBufHash.editsPerFile.length, 1, "win32 下同文件不同大小写应合并为单组");
  assert.equal(dryBufHash.editsPerFile[0].sha256Before, snap.sha256, "sha256Before 应与 StaleEditGuard 原始字节哈希一致");

  // 同一文件大小写不同且修改区重叠必须报 OVERLAPPING_EDITS
  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        platform: "win32",
        files: [
          { path: "MixedCase.ts", edits: [{ oldText: "const first = 1;\nconst second", newText: "X" }] },
          { path: "mixedcase.ts", edits: [{ oldText: "const second = 2;", newText: "Y" }] }
        ]
      }),
    (err) => err instanceof MultiEditError && err.code === "OVERLAPPING_EDITS"
  );

  // 真实落盘验证双处修改同时保留（后写不吞先写）且 renameSync 重试 EBUSY 成功
  fs.writeFileSync(mixedFile, "const first = 1;\nconst second = 2;\n", "utf8");
  let renameTries = 0;
  const winRes = applyMultiEdit({
    cwd,
    platform: "win32",
    files: [
      { path: "MixedCase.ts", edits: [{ oldText: "first = 1", newText: "first = 11" }] },
      { path: "mixedcase.ts", edits: [{ oldText: "second = 2", newText: "second = 22" }] }
    ],
    renameSyncImpl(from, to) {
      renameTries += 1;
      if (renameTries === 1) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      fs.renameSync(from, to);
    }
  });
  assert.equal(winRes.editsPerFile.length, 1);
  assert.equal(renameTries, 2);
  assert.equal(fs.readFileSync(mixedFile, "utf8"), "const first = 11;\nconst second = 22;\n");
});

test("createLspSessionPool & code-intelligence: 惰性池、单次降级缓存、空闲回收与增量 Error 诊断保持 isError:false", async (t) => {
  const cwd = makeTempWorkspace("lsp-pool-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const tsFile = path.join(cwd, "app.ts");
  const otherTsFile = path.join(cwd, "helper.ts");
  const pyFile = path.join(cwd, "script.py");
  fs.writeFileSync(tsFile, "const ok = 1;\n", "utf8");
  fs.writeFileSync(otherTsFile, "export const h = 1;\n", "utf8");
  fs.writeFileSync(pyFile, "x = 1\n", "utf8");

  let startCount = 0;
  let unavailableCallbacks = 0;
  let clock = 1000;
  const openUris = new Set();

  const pool = createLspSessionPool({
    idleTtlMs: 5000,
    now: () => clock,
    onUnavailable: () => {
      unavailableCallbacks += 1;
    },
    async transportFactory({ language }) {
      if (language !== "typescript") return null;
      startCount += 1;
      const transport = createMemoryLspTransport("mock-ts-lsp");
      transport.server.onMessage((msg) => {
        if (msg.method === "initialize") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
          return;
        }
        if (msg.method === "shutdown") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: null });
          return;
        }
        if (msg.method === "textDocument/definition") {
          transport.server.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 8 } } }]
          });
          return;
        }
        if (msg.method === "textDocument/references") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: [{ uri: msg.params.textDocument.uri }] });
          return;
        }
        if (msg.method === "textDocument/hover") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: { contents: "const ok: number" } });
          return;
        }
        if (msg.method === "textDocument/documentSymbol") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: [{ name: "ok", kind: 13 }] });
          return;
        }
        if (msg.method === "workspace/symbol") {
          transport.server.send({ jsonrpc: "2.0", id: msg.id, result: [{ name: msg.params.query }] });
          return;
        }
        if (msg.method === "textDocument/didOpen" || msg.method === "textDocument/didChange") {
          const uri = msg.params.textDocument.uri;
          openUris.add(uri);
          const text = msg.method === "textDocument/didOpen"
            ? msg.params.textDocument.text
            : msg.params.contentChanges[0].text;
          const diags = [];
          if (text.includes("BAD_EXISTING")) {
            diags.push({
              severity: 1,
              code: 2304,
              message: "Cannot find name 'BAD_EXISTING'",
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } }
            });
          }
          if (text.includes("BAD_NEW")) {
            diags.push({
              severity: 1,
              code: 2322,
              message: "Type 'string' is not assignable to type 'number'",
              range: { start: { line: 1, character: 6 }, end: { line: 1, character: 9 } }
            });
          }
          // 故意掺杂 Warning，验证会被 code-intelligence 过滤
          diags.push({
            severity: 2,
            code: 6133,
            message: "Unused warning should be filtered",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }
          });
          queueMicrotask(() => {
            transport.server.send({
              jsonrpc: "2.0",
              method: "textDocument/publishDiagnostics",
              params: { uri, diagnostics: diags }
            });
            // 同时下发另一个外部文件的诊断，验证不会串入本次改动文件的提示中
            transport.server.send({
              jsonrpc: "2.0",
              method: "textDocument/publishDiagnostics",
              params: {
                uri: pathToFileURL(otherTsFile).href,
                diagnostics: [
                  {
                    severity: 1,
                    code: 9999,
                    message: "External file error must not leak",
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
                  }
                ]
              }
            });
          });
        }
      });
      transport.client.close = async () => {};
      return transport.client;
    }
  });
  t.after(async () => await pool.disposeAll());

  // 1) 无本地 Python LSP 时触发单次降级缓存，不重复探测刷屏
  const pyMissing1 = await pool.diagnostics({ filePath: pyFile, workspaceRoot: cwd });
  const pyMissing2 = await pool.hover({ filePath: pyFile, workspaceRoot: cwd, line: 0, character: 0 });
  assert.equal(pyMissing1.available, false);
  assert.equal(pyMissing2.available, false);
  assert.equal(unavailableCallbacks, 1, "同一工作区+语言缺失 LSP 应仅记录一次降级");
  assert.equal(pool.isUnavailable(cwd, "python"), true);

  // 2) 接入 code-intelligence 扩展验证惰性注册与工具执行
  const pi = createMockPi(cwd);
  codeIntelligenceExtension(pi, { lspPool: pool, diagnosticWaitMs: 600 });
  assert.equal(startCount, 0, "扩展注册阶段不得提前拉起 LSP 会话");

  const lspTool = pi.tools.get("lsp_query");
  assert.equal(lspTool.annotations?.readOnlyHint, true);

  // 先打开带有一个既有 Error 的文件并查询 hover/definition/symbols
  fs.writeFileSync(tsFile, "const a = BAD_EXISTING;\nconst b: number = 1;\n", "utf8");
  const defRes = await lspTool.execute("call_def", { action: "definition", path: "app.ts", line: 0, character: 6 }, undefined, undefined, { cwd });
  assert.equal(JSON.parse(defRes.content[0].text).available, true);
  assert.equal(startCount, 1);

  const symRes = await lspTool.execute("call_sym", { action: "symbols", path: "app.ts", query: "ok" }, undefined, undefined, { cwd });
  assert.equal(JSON.parse(symRes.content[0].text).result[0].name, "ok");

  // 等 microtask 送达初始 publishDiagnostics（含 BAD_EXISTING 错误与 helper.ts 外部错误）
  const initDiag = await pool.diagnostics({ filePath: tsFile, workspaceRoot: cwd });
  assert.ok(initDiag.diagnostics.some((d) => d.code === 2304));

  // 模拟 edit 工具调用：先 tool_call 采集编辑前快照，再修改文件引入 BAD_NEW，然后触发 tool_result
  await pi.emit("tool_call", { toolCallId: "edit_1", toolName: "edit", input: { path: "app.ts" } });
  fs.writeFileSync(tsFile, "const a = BAD_EXISTING;\nconst BAD_NEW: number = 'oops';\n", "utf8");

  const toolResultEvent = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "edit_1",
    toolName: "edit",
    input: { path: "app.ts" },
    content: [{ type: "text", text: "Edited app.ts successfully." }],
    isError: false
  });

  assert.equal(toolResultEvent.isError, false, "存在新增 LSP Error 时也必须严格保持 isError: false");
  const appendedText = toolResultEvent.content.map((c) => c.text).join("\n");
  assert.ok(appendedText.includes("BAD_NEW") || appendedText.includes("[2322]"), "应附加新增 Error 诊断");
  assert.ok(!appendedText.includes("BAD_EXISTING"), "编辑前既有的 Error 不应重复报警");
  assert.ok(!appendedText.includes("Unused warning"), "Warning 级别诊断必须被过滤");
  assert.ok(!appendedText.includes("External file error"), "外部文件诊断不得混入");

  // 3) 10 分钟（可配置）空闲自动回收验证
  clock += 6000;
  const reaped = await pool.reapIdle(clock);
  assert.equal(reaped.length, 1);
  assert.equal(pool.listSessions().length, 0);
});

test("createLspSessionPool: 真实子进程 stdio 传输通过 spawnTracked + Content-Length UTF-8 帧通信并可 disposeAll", async (t) => {
  const cwd = makeTempWorkspace("lsp-stdio-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const mockServerScript = path.join(cwd, "mock-lsp-server.mjs");
  fs.writeFileSync(
    mockServerScript,
    `
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`);
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) return;
    const header = buf.subarray(0, idx).toString("ascii");
    const len = Number(/content-length:\\s*(\\d+)/i.exec(header)?.[1] ?? 0);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    else if (msg.method === "textDocument/hover") send({ jsonrpc: "2.0", id: msg.id, result: { contents: "中文符号悬停信息" } });
    else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
  }
});
`,
    "utf8"
  );

  const targetFile = path.join(cwd, "demo.ts");
  fs.writeFileSync(targetFile, "const x = 1;\n", "utf8");

  const pool = createLspSessionPool({
    resolveServerSpec() {
      return {
        command: process.execPath,
        args: [mockServerScript],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      };
    }
  });
  t.after(async () => await pool.disposeAll());

  const hoverRes = await pool.hover({ filePath: targetFile, workspaceRoot: cwd, line: 0, character: 6 });
  assert.equal(hoverRes.available, true);
  assert.equal(hoverRes.result.contents, "中文符号悬停信息");
  assert.equal(pool.listSessions().length, 1);

  await pool.disposeAll();
  assert.equal(pool.listSessions().length, 0);
});

test("context-hygiene: 超大 tool_result 自动转储与头尾预览，session_before_compact 裁剪 6 轮前输出", async (t) => {
  const cwd = makeTempWorkspace("hygiene-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const pi = createMockPi(cwd);
  contextHygieneExtension(pi);

  // 1) Windows 非法字符 toolCallId 安全清洗
  assert.equal(sanitizeToolCallId("call:foo/bar\\baz"), "call_foo_bar_baz");

  // 2) 小输出（< 16KB 且 <= 300 行）与 structuredContent 输出保持原样
  const smallRes = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "small_1",
    toolName: "bash",
    content: [{ type: "text", text: "short ok" }],
    isError: false
  });
  assert.equal(smallRes.content[0].text, "short ok");

  const bigStructured = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "struct_1",
    toolName: "mcp_query",
    content: [{ type: "text", text: "x\n".repeat(SPILL_LINE_LIMIT + 50) }],
    structuredContent: { ok: true, count: 350 },
    isError: false
  });
  assert.ok(bigStructured.content[0].text.split("\n").length > 320, "含 structuredContent 时不得触发非结构化转储");

  // 3) 超过 300 行的非结构化输出：转储至 .pi/runtime/tool-outputs/<id>.log，替换为头 60 + 尾 40 + 路径指针
  const manyLines = Array.from({ length: SPILL_LINE_LIMIT + 120 }, (_, i) => `LINE_${i + 1}_PAYLOAD`);
  const fullLogText = manyLines.join("\n");
  const spilledEvent = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "call:big/lines",
    toolName: "bash",
    content: [{ type: "text", text: fullLogText }],
    isError: true
  });

  assert.equal(spilledEvent.isError, true, "转储必须保留原有 isError 状态");
  const replaced = spilledEvent.content[0].text;
  const toolOutputsDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "tool-outputs" });
  const logFile = path.join(toolOutputsDir, "call_big_lines.log");
  assert.equal(fs.existsSync(logFile), true);
  assert.equal(fs.existsSync(path.join(cwd, ".pi")), false, "外部工作区不应产生 .pi 运行时目录");
  assert.equal(fs.readFileSync(logFile, "utf8"), fullLogText);
  assert.ok(replaced.includes("LINE_1_PAYLOAD") && replaced.includes(`LINE_${HEAD_LINES}_PAYLOAD`), "应包含头 60 行");
  assert.ok(!replaced.includes(`LINE_${HEAD_LINES + 5}_PAYLOAD`), "中间行应已省略");
  assert.ok(replaced.includes(`LINE_${manyLines.length - TAIL_LINES + 1}_PAYLOAD`), "应包含尾 40 行");
  assert.ok(replaced.includes(logFile), "必须提供完整文件路径指针");

  // 4) 按字节阈值 > 16KB 触发转储
  const widePayload = "A".repeat(SPILL_BYTE_LIMIT + 2048);
  const byteSpill = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "call_bytes",
    toolName: "grep",
    content: [{ type: "text", text: widePayload }],
    isError: false
  });
  assert.ok(byteSpill.content[0].text.length < widePayload.length);
  assert.ok(fs.existsSync(path.join(toolOutputsDir, "call_bytes.log")));
  assert.match(byteSpill.content[0].text, /超长单行文本/);

  // 4.1) read 工具溢写额外提示针对原文件传 offset/limit；settings_panel / web_crawl 享受 2x 字节与 3x 行数宽限
  const readSpill = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "call_read_big",
    toolName: "read",
    content: [{ type: "text", text: fullLogText }],
    isError: false
  });
  assert.match(readSpill.content[0].text, /read\(\{[\s\S]*offset:\s*61[\s\S]*limit:\s*200/);
  assert.match(readSpill.content[0].text, /对原文件传入 offset 与 limit/);

  const midInspectPayload = Array.from({ length: SPILL_LINE_LIMIT + 150 }, (_, i) => `ROW_${i + 1}`).join("\n");
  for (const inspectTool of ["settings_panel", "web_crawl", "web_search"]) {
    const res = await pi.emit("tool_result", {
      type: "tool_result",
      toolCallId: `inspect_${inspectTool}`,
      toolName: inspectTool,
      content: [{ type: "text", text: midInspectPayload }],
      isError: false
    });
    assert.equal(res.details?.contextHygieneSpilled, undefined, `${inspectTool} 在 900 行/64KB 内不应溢写`);
  }

  // 5) session_before_compact 自动裁剪 6 轮前巨型工具输出，保留近 6 轮输出完整，且不改写源消息引用
  const giantOld = Array.from({ length: 400 }, (_, i) => `OLD_ROW_${i}`).join("\n");
  const giantRecent = Array.from({ length: 400 }, (_, i) => `RECENT_ROW_${i}`).join("\n");
  const originalOldToolMsg = {
    role: "toolResult",
    toolCallId: "old_tool",
    toolName: "bash",
    content: [{ type: "text", text: giantOld }]
  };
  const messagesToSummarize = [];
  for (let turn = 0; turn < 8; turn += 1) {
    messagesToSummarize.push({ role: "user", content: `turn ${turn}` });
    if (turn === 0) messagesToSummarize.push(originalOldToolMsg);
    else if (turn === 5) {
      messagesToSummarize.push({
        role: "toolResult",
        toolCallId: "recent_tool",
        toolName: "bash",
        content: [{ type: "text", text: giantRecent }]
      });
    } else {
      messagesToSummarize.push({ role: "assistant", content: [{ type: "text", text: `ok ${turn}` }] });
    }
  }

  const preparation = {
    firstKeptEntryId: "keep_none",
    messagesToSummarize,
    turnPrefixMessages: []
  };
  const compactResult = await pi.emit("session_before_compact", {
    type: "session_before_compact",
    preparation,
    branchEntries: [],
    reason: "threshold",
    willRetry: false
  });
  assert.equal(compactResult?.cancel, undefined, "裁剪后应继续正常压缩而不取消");
  assert.ok(preparation.messagesToSummarize[1].content[0].text.includes("已裁剪 6 轮前巨型工具输出"));
  assert.ok(preparation.messagesToSummarize[1].content[0].text.length < giantOld.length / 4);
  assert.equal(originalOldToolMsg.content[0].text, giantOld, "不得就地篡改持久化会话历史原对象");

  // 第 5 轮属于最近 6 轮内（总计 8 轮，保留 turn 2..7），应保持原样
  const recentIdx = preparation.messagesToSummarize.findIndex((m) => m.toolCallId === "recent_tool");
  assert.equal(preparation.messagesToSummarize[recentIdx].content[0].text, giantRecent);

  // 直接调用辅助函数检查无匹配时不报错
  assert.deepEqual(pruneOldCompactionOutputs(undefined), { prunedCount: 0 });
});

test("context-hygiene 读取工作区 compaction.contextHygiene 自定义阈值", async (t) => {
  const customCwd = makeTempWorkspace("hygiene-cfg-");
  t.after(() => fs.rmSync(customCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  fs.mkdirSync(path.join(customCwd, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(customCwd, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      compaction: {
        enabled: true,
        strategy: "snapcompact",
        contextHygiene: {
          spillByteLimit: 8192,
          spillLineLimit: 120,
          headLines: 20,
          tailLines: 15
        }
      }
    }),
    "utf8"
  );

  const customPi = createMockPi(customCwd);
  contextHygieneExtension(customPi);
  const customLines = Array.from({ length: 140 }, (_, i) => `CUSTOM_LINE_${i + 1}`).join("\n");
  const res = await customPi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "custom_cfg_call",
    toolName: "bash",
    content: [{ type: "text", text: customLines }],
    isError: false
  });
  assert.equal(res.details?.contextHygieneSpilled, true);
  assert.match(res.content[0].text, /read\(\{[\s\S]*offset:\s*21[\s\S]*limit:\s*200/);
});

test("context-hygiene: bash/read 带 structuredContent 仍触发溢写，且提炼中间报错栈与处理超长单行", async (t) => {
  const cwd = makeTempWorkspace("hygiene-structured-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const pi = createMockPi(cwd);
  contextHygieneExtension(pi);

  // 1) bash 携带 structuredContent 且中间省略段包含 ANSI 报错行，应溢写并提炼关键报错
  const bashLines = Array.from({ length: 360 }, (_, i) => {
    if (i < 20) return "compiling";
    if (i === 180) return "\u001B[31mAssertionError: expected 200 to equal 500\u001B[0m";
    if (i === 181) return "    at src/hub-daemon/managed-sessions.mjs:495:11";
    return `log_line_${i + 1}`;
  }).join("\n");
  const bashRes = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "bash_structured_1",
    toolName: "bash",
    structuredContent: { exitCode: 1, output: bashLines },
    content: [{ type: "text", text: bashLines }],
    isError: true
  });
  assert.equal(bashRes?.details?.contextHygieneSpilled, true, "bash 带 structuredContent 不得跳过溢写");
  assert.match(bashRes.content[0].text, /关键报错\/异常摘录/);
  assert.match(bashRes.content[0].text, /L181: AssertionError: expected 200 to equal 500/);
  assert.match(bashRes.content[0].text, /offset:\s*79,\s*limit:\s*200/);
  assert.doesNotMatch(bashRes.content[0].text, /\u001B\[/, "预览应剥离 ANSI 转义序列");

  // 2) 非文本主工具（如自定义 MCP）携带 structuredContent 仍保持透传不破坏结构化协议
  const mcpRes = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "mcp_structured_1",
    toolName: "mcp__crm__query",
    structuredContent: { rows: [1, 2, 3] },
    content: [{ type: "text", text: "x\n".repeat(400) }],
    isError: false
  });
  assert.equal(mcpRes.details?.contextHygieneSpilled, undefined, "第三方 MCP structuredContent 工具应继续透传");

  // 3) 超长单行 minified JSON 不得误提示 read(offset: 1)
  const giantSingleLine = JSON.stringify({ payload: "A".repeat(40_000) });
  const singleRes = await pi.emit("tool_result", {
    type: "tool_result",
    toolCallId: "single_line_json_1",
    toolName: "read",
    structuredContent: { content: giantSingleLine },
    content: [{ type: "text", text: giantSingleLine }],
    isError: false
  });
  assert.equal(singleRes?.details?.contextHygieneSpilled, true);
  assert.match(singleRes.content[0].text, /超长单行文本/);
  assert.doesNotMatch(singleRes.content[0].text, /offset:\s*1,\s*limit:\s*200/);
});
test("LSP server exiting during initialization rejects pending calls without crashing the CLI", async t => {
  const cwd = makeTempWorkspace("eq-lsp-exit-");
  const pool = createLspSessionPool({
    resolveServerSpec:()=>({command:process.execPath,args:["-e","process.exit(0)"]}),
    requestTimeoutMs:10000
  });
  t.after(async()=>{await pool.disposeAll();fs.rmSync(cwd,{recursive:true,force:true,maxRetries:5});});
  const start = Date.now();
  await pool.didOpen({filePath:path.join(cwd,"file.ts"),workspaceRoot:cwd,text:"const x=1;"});
  assert.ok(Date.now()-start<7000);
});

test("large JS reads and multi-file grep surface deferred tools once, without changing JSON payloads",async t=>{
  const cwd=makeTempWorkspace("eq-hint-");
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  const pi=createMockPi(cwd);
  contextHygieneExtension(pi);
  const event={type:"tool_result",toolName:"read",input:{path:"src/a.ts"},toolCallId:"hint",
    details:{truncation:{truncated:true}},content:[{type:"text",text:"const x=1;"}]};
  const read=await pi.emit("tool_result",event);
  assert.match(read.content.at(-1).text,/tool_search/);
  assert.ok(read.details.codeGraphHintAttached);
  const again=await pi.emit("tool_result",{...event,...read});
  assert.equal(again.content.length,read.content.length);
  const grep=await pi.emit("tool_result",{...event,toolName:"grep",toolCallId:"grep-files",
    content:[{type:"text",text:"a.ts:2: foo\nb.js:3: foo\nc.cjs:4: foo\n".repeat(600)}]});
  assert.match(grep.content.map(c=>c.text).join(" "),/ast_rename/);
  const json=await pi.emit("tool_result",{...event,content:[{type:"text",text:'{"k":1}'}]});
  assert.equal(json.content.length,1);
});

test("Wave1 regression: applyMultiEdit accepts targets inside allowedRoots and still rejects unapproved external paths", (t) => {
  const cwd = makeTempWorkspace("me-ws-");
  const extRoot = makeTempWorkspace("me-ext-");
  const otherRoot = makeTempWorkspace("me-other-");
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(extRoot, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
  });

  const extFile = path.join(extRoot, "allowed.txt");
  const otherFile = path.join(otherRoot, "denied.txt");
  fs.writeFileSync(extFile, "hello allowed\n", "utf8");
  fs.writeFileSync(otherFile, "hello denied\n", "utf8");

  const res = applyMultiEdit({
    cwd,
    allowedRoots: [extRoot],
    files: [{ path: extFile, edits: [{ oldText: "allowed", newText: "updated" }] }]
  });
  assert.equal(res.ok, true);
  assert.equal(fs.readFileSync(extFile, "utf8"), "hello updated\n");

  assert.throws(
    () =>
      applyMultiEdit({
        cwd,
        allowedRoots: [extRoot],
        files: [{ path: otherFile, edits: [{ oldText: "denied", newText: "pwned" }] }]
      }),
    (err) => err instanceof MultiEditError && err.code === "PATH_OUTSIDE_WORKSPACE"
  );
  assert.equal(fs.readFileSync(otherFile, "utf8"), "hello denied\n");
});

