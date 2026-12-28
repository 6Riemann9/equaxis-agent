import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import contextHygieneExtension, { HEAD_LINES, TAIL_LINES } from "../.pi/extensions/context-hygiene.ts";
import { buildSpilledPreview, resolveSpillRelPath, sanitizeToolCallId } from "../src/context-hygiene-media.mjs";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const PREV_DESKTOP_PERM_MODE = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

after(async () => {
  await resetTelemetryHubs();
  if (PREV_DESKTOP_PERM_MODE === undefined) {
    delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  } else {
    process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = PREV_DESKTOP_PERM_MODE;
  }
});

function createTempDir(t, prefix = "equaxis-ch-idx-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    await resetTelemetryHubs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return dir;
}

function createFakePi() {
  const handlers = new Map();
  const tools = new Map();
  const entries = [];
  return {
    pi: {
      on(event, fn) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event).push(fn);
      },
      registerTool(def) {
        tools.set(def.name, def);
      },
      registerCommand() {},
      registerFlag() {},
      registerShortcut() {},
      appendEntry(customType, data) {
        entries.push({ type: "custom", customType, data });
      },
      getActiveTools: () => [],
      getAllTools: () => []
    },
    handlers,
    async emit(eventName, event, ctx) {
      let current = event;
      for (const fn of handlers.get(eventName) ?? []) {
        const res = await fn(current, ctx);
        if (res && typeof res === "object") current = { ...current, ...res };
      }
      return current;
    }
  };
}

function buildSimulated1000LineLog() {
  const lines = [];
  for (let i = 1; i <= 1000; i += 1) {
    if (i === 185) {
      lines.push("ERROR [185]: TypeError: Cannot read properties of undefined (reading 'dispose')");
    } else if (i === 186) {
      lines.push("    at ResidentNativeSearchClient.dispose (src/content-search.mjs:448:11)");
    } else if (i === 490) {
      lines.push("src/app.ts(42,5): error TS2345: Argument of type 'string' is not assignable [UNIQUE_ERR_490]");
    } else if (i === 760) {
      lines.push("✖ tests/content-search.test.mjs > Worker assertion failed [UNIQUE_ERR_760]");
    } else if (i === 761) {
      lines.push("AssertionError: expected matchCount 3 to equal 1 [STACK_761]");
    } else if (i === 999) {
      lines.push("Summary: 3 unique failures captured");
    } else if (i === 1000) {
      lines.push("Command exited with code 1");
    } else {
      lines.push(`[INFO] step_${String(i).padStart(4, "0")} worker heartbeat ok status=running`);
    }
  }
  return lines;
}

test("1,000 行模拟构建日志：100% 保留 3 处唯一报错与退出码，显著降体积且索引行号与磁盘原文逐字对齐", (t) => {
  withIsolatedHome(t, "equaxis-ch-log-");
  const ws = createTempDir(t);
  const rawLines = buildSimulated1000LineLog();
  assert.equal(rawLines.length, 1000);
  const fullText = rawLines.join("\n");

  const absLog = path.join(ws, "build-1000.log");
  fs.writeFileSync(absLog, fullText, "utf8");

  const result = buildSpilledPreview(fullText, absLog, "build-1000.log", HEAD_LINES, TAIL_LINES, "bash");
  assert.equal(result.totalLines, 1000);
  assert.ok(result.previewBytes < result.totalBytes * 0.5, `expected previewBytes (${result.previewBytes}) < 50% of totalBytes (${result.totalBytes})`);
  assert.ok(result.indexEntries >= 4, `expected >= 4 index anchors, got ${result.indexEntries}`);

  // 3 处不同区间报错 + 退出码 1 均在预览中完整保留
  assert.match(result.preview, /TypeError: Cannot read properties of undefined/);
  assert.match(result.preview, /UNIQUE_ERR_490/);
  assert.match(result.preview, /UNIQUE_ERR_760/);
  assert.match(result.preview, /Command exited with code 1/);
  assert.match(result.preview, /--- \[可定位索引（用于按行回读原文，共 \d+ 项）\] ---/);

  // 校验可定位索引中每一项行号回读磁盘 `.log` 文件必须严格对应
  const diskLines = fs.readFileSync(absLog, "utf8").split(/\r?\n/);
  const indexSection = result.preview.split("--- [可定位索引（用于按行回读原文")[1]?.split("] ---\n")[1]?.split("\n\n")[0] ?? "";
  const indexRows = indexSection.split("\n").filter(Boolean);
  assert.ok(indexRows.length >= 4);
  for (const row of indexRows) {
    const m = row.match(/^\s*-\s*L(\d+):\s*(.+)$/);
    assert.ok(m, `unexpected bash index line format: ${row}`);
    const lineNum = Number(m[1]);
    const snippetCore = m[2].replace(/\.\.\.$/, "");
    assert.ok(lineNum >= 1 && lineNum <= diskLines.length);
    assert.ok(diskLines[lineNum - 1].includes(snippetCore), `L${lineNum} disk mismatch: ${diskLines[lineNum - 1]} vs ${snippetCore}`);
  }
});

test("grep 与 grep_batch 超大输出：命中分布携带 (Lstart–Lend)，grep_batch 节区索引精确对齐各查询范围", (t) => {
  withIsolatedHome(t, "equaxis-ch-grep-");
  const ws = createTempDir(t);

  // 1) grep 输出（360 行覆盖 3 个文件）
  const grepLines = [];
  for (let i = 1; i <= 360; i += 1) {
    const file = i <= 150 ? "src/alpha.mjs" : i <= 270 ? "src/beta.mjs" : "src/gamma.mjs";
    grepLines.push(`${file}:${i}: const match_${i} = executeSearch(${i});`);
  }
  const grepText = grepLines.join("\n");
  const grepLog = path.join(ws, "grep.log");
  fs.writeFileSync(grepLog, grepText, "utf8");
  const grepPreview = buildSpilledPreview(grepText, grepLog, "grep.log", HEAD_LINES, TAIL_LINES, "grep");
  assert.match(grepPreview.preview, /--- \[命中分布 Top-3\] ---/);
  assert.match(grepPreview.preview, /src\/alpha\.mjs: 150 条 \(L1–L150\)/);
  assert.match(grepPreview.preview, /src\/beta\.mjs: 120 条 \(L151–L270\)/);
  assert.match(grepPreview.preview, /src\/gamma\.mjs: 90 条 \(L271–L360\)/);

  // 2) grep_batch 输出（3 个查询节区，共 370 行）
  const q1 = Array.from({ length: 140 }, (_, i) => `src/core/scheduler.mjs:${i + 1}: planStep(${i})`);
  const q2 = Array.from({ length: 120 }, (_, i) => `src/core/policy.mjs:${i + 1}: validatePolicy(${i})`);
  const q3 = Array.from({ length: 110 }, (_, i) => `src/core/native.mjs:${i + 1}: runGrep(${i})`);
  const batchLines = [
    '=== [q1] "planStep" (140 matches in 1 files) ===',
    ...q1,
    "",
    '=== [q2] "validatePolicy" (120 matches in 1 files) ===',
    ...q2,
    "",
    '=== [q3] "runGrep" (110 matches in 1 files) ===',
    ...q3,
    "",
    "[grep_batch engine=rust-native queries=3 ok=3 blocked=0 failed=0 elapsed=4.12ms]"
  ];
  const batchText = batchLines.join("\n");
  const batchLog = path.join(ws, "grep-batch.log");
  fs.writeFileSync(batchLog, batchText, "utf8");

  const batchPreview = buildSpilledPreview(batchText, batchLog, "grep-batch.log", HEAD_LINES, TAIL_LINES, "grep_batch");
  assert.equal(batchPreview.indexEntries, 3);
  assert.match(batchPreview.preview, /--- \[命中分布 Top-3\] ---/);
  assert.match(batchPreview.preview, /--- \[可定位索引（用于按行回读原文，共 3 项）\] ---/);

  const diskLines = batchText.split("\n");
  const sectionBlock = batchPreview.preview.split("--- [可定位索引（用于按行回读原文，共 3 项）] ---\n")[1].split("\n\n")[0];
  const rows = sectionBlock.split("\n");
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const m = row.match(/^\s*-\s*L(\d+)–L(\d+):\s*(=== \[q\d\] .+ ===)$/);
    assert.ok(m, `unexpected grep_batch index row: ${row}`);
    const sLine = Number(m[1]);
    const eLine = Number(m[2]);
    assert.equal(diskLines[sLine - 1], m[3]);
    assert.ok(eLine > sLine);
    assert.ok(diskLines[eLine - 1].includes(":"));
  }
});

test("长 Markdown 文档 read 溢写：省略段标题进入可定位索引且行号精确匹配原文", (t) => {
  withIsolatedHome(t, "equaxis-ch-md-");
  const ws = createTempDir(t);
  const mdLines = [];
  for (let i = 1; i <= 360; i += 1) {
    if (i === 10) mdLines.push("# Top Heading Already In Head");
    else if (i === 120) mdLines.push("## Architecture Section One");
    else if (i === 210) mdLines.push("### Deep Subsection Two");
    else if (i === 345) mdLines.push("## Tail Heading Already In Tail");
    else mdLines.push(`Paragraph line ${i} documenting Equaxis module behavior.`);
  }
  const mdText = mdLines.join("\n");
  const mdPath = path.join(ws, "GUIDE.md");
  fs.writeFileSync(mdPath, mdText, "utf8");

  const preview = buildSpilledPreview(mdText, mdPath, "GUIDE.md", HEAD_LINES, TAIL_LINES, "read");
  assert.equal(preview.indexEntries, 2);
  assert.match(preview.preview, /L120: ## Architecture Section One/);
  assert.match(preview.preview, /L210: ### Deep Subsection Two/);
  assert.doesNotMatch(preview.preview, /L10: # Top Heading/);
});

test("context-hygiene 扩展真实 tool_result 链路：对 grep_batch 与 bash 溢写落盘，且 telemetry 记录 previewBytes 与 indexEntries 无原文泄漏", async (t) => {
  withIsolatedHome(t, "equaxis-ch-ext-");
  const ws = createTempDir(t);
  const mock = createFakePi();
  contextHygieneExtension(mock.pi);

  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "hygiene-index-it",
      getBranch: () => []
    }
  };
  await mock.emit("session_start", { type: "session_start" }, ctx);

  // 1) 超大 grep_batch（跨越 3 个 JS/TS 文件，触发溢写 + code_graph 提示 + 分布与节区索引 + 脱敏遥测）
  const grepBatchBody = [
    '=== [batch-a] "needleFn" (360 matches in 3 files) ===',
    ...Array.from({ length: 120 }, (_, i) => `src/one.mjs:${i + 1}: needleFn(ONE_SECRET_PAYLOAD_${i});`),
    ...Array.from({ length: 120 }, (_, i) => `src/two.mjs:${i + 1}: needleFn(TWO_SECRET_PAYLOAD_${i});`),
    ...Array.from({ length: 120 }, (_, i) => `src/three.ts:${i + 1}: needleFn(THREE_SECRET_PAYLOAD_${i});`),
    "[grep_batch engine=rust-native queries=1 ok=1 blocked=0 failed=0 elapsed=5.20ms]"
  ].join("\n");

  const grepRes = await mock.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "call:batch:001",
      toolName: "grep_batch",
      content: [{ type: "text", text: grepBatchBody }],
      isError: false
    },
    ctx
  );

  assert.equal(grepRes.details?.contextHygieneSpilled, true);
  assert.ok(grepRes.details?.codeGraphHintAttached, "grep_batch across >=3 files should attach code graph hint");
  assert.match(grepRes.content[0].text, /命中分布 Top-3/);
  assert.match(grepRes.content[0].text, /可定位索引/);

  // 2) 超大 bash 1,000 行（带 structuredContent 仍应溢写并记录指标）
  const bashBody = buildSimulated1000LineLog().join("\n");
  const bashRes = await mock.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "call:bash:002",
      toolName: "bash",
      structuredContent: { exitCode: 1, output: bashBody },
      content: [{ type: "text", text: bashBody }],
      isError: true
    },
    ctx
  );
  assert.equal(bashRes.details?.contextHygieneSpilled, true);
  assert.match(bashRes.content[0].text, /可定位索引/);

  // 核实磁盘转储文件存在且原文完整
  const toolOutputsDir = resolveProjectRuntimeDir(ws, { defaultSubdir: "tool-outputs" });
  const dumpedFiles = fs.readdirSync(toolOutputsDir);
  assert.equal(dumpedFiles.length, 2, `expected 2 spilled log files, got ${JSON.stringify(dumpedFiles)}`);

  // 核实遥测事件包含 previewBytes 与 indexEntries 且绝对无正文泄漏
  const sink = getExtensionTelemetrySink("context-hygiene", ws);
  assert.ok(sink, "context-hygiene telemetry sink must exist");
  const spilledEvents = sink.query().filter((r) => r.event === "tool_output_spilled");
  assert.equal(spilledEvents.length, 2);
  for (const ev of spilledEvents) {
    assert.ok(Number.isInteger(ev.data.previewBytes) && ev.data.previewBytes > 0);
    assert.ok(Number.isInteger(ev.data.indexEntries) && ev.data.indexEntries >= 1);
  }
  const serialized = JSON.stringify(spilledEvents);
  assert.equal(serialized.includes("ONE_SECRET_PAYLOAD"), false);
  assert.equal(serialized.includes("UNIQUE_ERR_490"), false);

  // 3) JIT 真实文件感知：小 CSV 零提示，二进制 Office/PDF 与超大 CSV 精准附带 tool_search("document") 提示
  const smallCsvRes = await mock.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "call:read:small-csv",
      toolName: "read",
      input: { path: "data/sales.csv" },
      content: [{ type: "text", text: "id,amount\n1,100\n2,200\n" }],
      isError: false
    },
    ctx
  );
  assert.equal(smallCsvRes?.details?.documentHintAttached, undefined, "small CSV must not receive noisy document_inspect hint");
  assert.equal(smallCsvRes.content.length, 1);

  const xlsxRes = await mock.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "call:read:xlsx",
      toolName: "read",
      input: { path: "reports/q4.xlsx" },
      content: [{ type: "text", text: "Binary file cannot be displayed as UTF-8 text" }],
      isError: true
    },
    ctx
  );
  assert.equal(xlsxRes?.details?.documentHintAttached, true);
  assert.match(xlsxRes.content.at(-1).text, /tool_search\("document"\)/);

  const largeCsvBody = ["id,val", ...Array.from({ length: 350 }, (_, i) => `${i},${i * 10}`)].join("\n");
  const largeCsvRes = await mock.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "call:read:large-csv",
      toolName: "read",
      input: { path: "data/big.csv" },
      content: [{ type: "text", text: largeCsvBody }],
      isError: false
    },
    ctx
  );
  assert.equal(largeCsvRes?.details?.contextHygieneSpilled, true);
  assert.equal(largeCsvRes?.details?.documentHintAttached, true);
  assert.match(largeCsvRes.content[0].text, /tool_search\("document"\)/);

  // 确保 unused import 检查满意（同时验证 spill 命名辅助可用）
  assert.equal(sanitizeToolCallId("a:b"), "a_b");
  assert.ok(resolveSpillRelPath(ws, path.join(ws, "x.log"), "x.log"));
});
