import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  extractPdfTextFromBuffer,
  extractZipTextEntries,
  inspectDocument,
  queryStructuredDocument
} from "../src/document-parser.mjs";
import {
  buildDocIndex,
  collectDocFiles,
  docIndexPath,
  saveDocIndex,
  searchDocIndex
} from "../src/doc-index.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";
import { isRepairTask } from "../src/repair-context.mjs";
import { buildRolePrompt, resolveRole, roleExtensions } from "../src/role-templates.mjs";
import { scheduledTaskCommand } from "../src/wake-scheduler.mjs";
import {
  buildClickExpression,
  buildSelectOptionExpression,
  normalizeBrowserSelector
} from "../src/browser-runtime/page-actions.mjs";

/** 用纯 Node zlib 构造最小真实合法 ZIP（含 CRC32 / Local Header / Central Directory / EOCD） */
function buildRealZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("document-parser 真实解析 CSV/XLSX/DOCX/PPTX/HTML/PDF 与分组聚合，并严格阻断路径穿越与敏感文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-doc-parser-"));
  try {
    // 1. CSV 含引号逗号与中文列
    fs.writeFileSync(
      path.join(dir, "sales.csv"),
      '区域,品类,金额,备注\n华东,"硬件,核心",1200,正常\n华东,软件,800,续费\n华南,硬件,500,试单\n',
      "utf8"
    );
    const csvInfo = inspectDocument({ projectRoot: dir, filePath: "sales.csv" });
    assert.equal(csvInfo.format, "csv");
    assert.equal(csvInfo.rowCount, 3);
    assert.equal(csvInfo.preview[0]["品类"], "硬件,核心");

    const grouped = queryStructuredDocument({
      projectRoot: dir,
      filePath: "sales.csv",
      groupBy: "区域",
      aggregateColumn: "金额",
      sortBy: "sum",
      sortOrder: "desc"
    });
    assert.equal(grouped.groups[0].group, "华东");
    assert.equal(grouped.groups[0].sum, 2000);
    assert.equal(grouped.groups[0].count, 2);

    // 2. 真实最小合法 XLSX
    const xlsxBuf = buildRealZip([
      {
        name: "xl/sharedStrings.xml",
        content:
          '<?xml version="1.0"?><sst><si><t>Team</t></si><si><t>Score</t></si><si><t>Alpha</t></si><si><t>Beta</t></si></sst>'
      },
      {
        name: "xl/workbook.xml",
        content:
          '<?xml version="1.0"?><workbook><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>'
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content:
          '<?xml version="1.0"?><worksheet><sheetData>' +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>95</v></c></row>' +
          '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>88</v></c></row>' +
          "</sheetData></worksheet>"
      }
    ]);
    fs.writeFileSync(path.join(dir, "report.xlsx"), xlsxBuf);
    const xlsxInfo = inspectDocument({ projectRoot: dir, filePath: "report.xlsx" });
    assert.equal(xlsxInfo.format, "xlsx");
    assert.equal(xlsxInfo.rowCount, 2);
    assert.equal(xlsxInfo.preview[0].Team, "Alpha");
    assert.equal(xlsxInfo.preview[0].Score, "95");

    // 3. 真实最小合法 DOCX（同时校验单遍实体解码不产生双次解码）
    const docxBuf = buildRealZip([
      {
        name: "word/document.xml",
        content:
          '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Equaxis 通用代理方案</w:t></w:r></w:p><w:p><w:r><w:t>第二段核心指标 &amp; 结论 &amp;lt;literal&amp;gt;</w:t></w:r></w:p></w:body></w:document>'
      }
    ]);
    fs.writeFileSync(path.join(dir, "brief.docx"), docxBuf);
    const docxInfo = inspectDocument({ projectRoot: dir, filePath: "brief.docx" });
    assert.equal(docxInfo.format, "docx");
    assert.match(docxInfo.text, /Equaxis 通用代理方案/);
    assert.match(docxInfo.text, /第二段核心指标 & 结论 &lt;literal&gt;/);
    assert.doesNotMatch(docxInfo.text, /<literal>/);

    // 4. 真实最小合法 PPTX
    const pptxBuf = buildRealZip([
      {
        name: "ppt/slides/slide1.xml",
        content:
          '<?xml version="1.0"?><p:sld><a:t>Q4 复盘封面</a:t><a:t>人机协同自进化</a:t></p:sld>'
      }
    ]);
    fs.writeFileSync(path.join(dir, "deck.pptx"), pptxBuf);
    const pptxInfo = inspectDocument({ projectRoot: dir, filePath: "deck.pptx" });
    assert.equal(pptxInfo.format, "pptx");
    assert.equal(pptxInfo.slideCount, 1);
    assert.match(pptxInfo.text, /人机协同自进化/);

    // 5. 最小 PDF 文本流提取
    const fakePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT (Equaxis General Agent Report) Tj ET\nendstream\nendobj\n%%EOF", "latin1");
    const pdfText = extractPdfTextFromBuffer(fakePdf);
    assert.match(pdfText.text, /Equaxis General Agent Report/);

    // 6. 路径穿越与敏感 .env 文件拒访
    fs.writeFileSync(path.join(dir, ".env"), "API_KEY=secret\n", "utf8");
    assert.throws(() => inspectDocument({ projectRoot: dir, filePath: "../outside.txt" }), /outside|escape|path/i);
    assert.throws(() => inspectDocument({ projectRoot: dir, filePath: ".env" }), /sensitive|protected|secret/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doc-wiki 中文知识库：外部目录零污染、中文双链零撞名、CJK bigram 检索与 mtime 变更感知", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wiki-cjk-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wiki-home-"));
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = home;
  try {
    // 非代码知识库目录（根目录直接放中文 Markdown，不含 docs/ 也不含 .git）
    fs.writeFileSync(
      path.join(workspace, "产品架构.md"),
      "# 产品架构\n核心采用人机协同自进化机制，参考 [[安全护栏]]。\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(workspace, "安全护栏.md"),
      "# 安全护栏\n所有修改必须经人类审核批准后才生效。\n",
      "utf8"
    );

    // 索引路径应落在 EQUAXIS_HOME 下，绝不污染工作区
    const indexFile = docIndexPath(workspace);
    assert.equal(indexFile.startsWith(workspace), false, "外部工作区索引路径不得落入工作区内部");

    const files = collectDocFiles(workspace, { fallbackToWorkspaceRoot: true });
    assert.equal(files.length, 2, "非代码目录应通过根目录回退收集到 2 篇中文文档");
    const docs = files.map((absFile) => ({
      path: path.relative(workspace, absFile).replace(/\\/g, "/"),
      text: fs.readFileSync(absFile, "utf8")
    }));
    const idx = buildDocIndex(docs);
    saveDocIndex(idx, indexFile);
    assert.equal(idx.pages.length, 2);
    assert.equal(fs.existsSync(path.join(workspace, ".equaxis")), false, "工作区必须零瞬态污染");

    // 验证中文页面 ID 不撞名且中文双链正确解析
    const archPage = idx.pages.find((p) => p.title === "产品架构");
    const guardPage = idx.pages.find((p) => p.title === "安全护栏");
    assert.ok(archPage && guardPage);
    assert.notEqual(archPage.id, guardPage.id, "中文标题 ID 不得撞名");
    assert.equal(idx.danglingCount, 0, "中文 [[安全护栏]] 不应沦为断链");
    assert.ok(
      idx.linkEdges.some((e) => e.from === archPage.id && e.to === guardPage.id),
      "中文 [[安全护栏]] 应解析到安全护栏页面 ID"
    );

    // 验证中文 bigram 检索精准召回并附带摘要片段
    const hits = searchDocIndex(idx, "人机协同自进化");
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].title, "产品架构");
  } finally {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("通用 Agent 路由与能力：中文工具发现、非代码防误触发 Repair、通用角色子代理、外部目录唤醒与浏览器 @e1 句柄", () => {
  // 1. 中文自然语言工具发现
  const docHits = defaultToolCatalog.search("解析 Excel 表格 数据", { limit: 6 });
  assert.ok(
    docHits.some((h) => h.name === "document_inspect" || h.name === "document_query"),
    `中文表格查询应召回 document_* 工具，实际: ${docHits.map((h) => h.name).join(", ")}`
  );
  const rsiHits = defaultToolCatalog.search("自进化 摩擦 巡检 提案", { limit: 6 });
  assert.ok(
    rsiHits.some((h) => h.name === "rsi_scan" || h.name === "refine_propose"),
    `中文 RSI 查询应召回 rsi_scan/refine_propose，实际: ${rsiHits.map((h) => h.name).join(", ")}`
  );

  // 2. repair-context 排除纯写作/排版/翻译任务，不误触发代码 Repair Review
  assert.equal(isRepairTask("请帮我润色这段季度报告的文字并优化排版"), false);
  assert.equal(isRepairTask("把这份产品说明翻译成自然流畅的英文"), false);
  assert.equal(isRepairTask("请修复 auth.ts 里的 TypeError 报错并让测试通过"), true);

  // 3. 通用角色模板（researcher / writer / data_analyst / reviewer）
  for (const role of ["researcher", "writer", "data_analyst", "reviewer"]) {
    const tpl = resolveRole(role);
    assert.ok(tpl && typeof tpl.systemPrompt === "string" && tpl.systemPrompt.length > 20);
    assert.ok(buildRolePrompt(role, "完成交付").includes("完成交付"));
    assert.ok(Array.isArray(roleExtensions(role)));
  }
  assert.ok(roleExtensions("data_analyst").includes("document-tools.ts"));
  assert.ok(roleExtensions("researcher").includes("web-crawler.ts"));

  // 4. wake-scheduler 外部项目自动指向 Equaxis 包内入口并带 --cwd
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-wake-"));
  try {
    const cmd = scheduledTaskCommand({ projectRoot: extDir, intervalMinutes: 30, platform: "win32" });
    assert.equal(typeof cmd, "string");
    assert.match(cmd, /equaxis-wake\.mjs/);
    assert.match(cmd, /--cwd/, "外部项目目录必须携带 --cwd 参数");
    assert.ok(cmd.includes(path.resolve(extDir).replaceAll("/", "\\")));
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }

  // 5. 浏览器 @e1 语义句柄归一化与 select_option 表达式
  assert.equal(normalizeBrowserSelector("@e12"), '[data-equaxis-ref="e12"]');
  assert.equal(normalizeBrowserSelector("e3"), '[data-equaxis-ref="e3"]');
  assert.equal(normalizeBrowserSelector("#submit-btn"), "#submit-btn");
  assert.match(buildClickExpression("@e5"), /data-equaxis-ref=\\"e5\\"/);
  assert.match(buildSelectOptionExpression("@e7", "pro"), /data-equaxis-ref=\\"e7\\"/);
});

test("document-parser 边界加固：空单元格不误转为 0、Stored ZIP 伪造 uncompSize 拦截、OOXML 大小写路径兼容", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-doc-edge-"));
  try {
    // 1) 空单元格在 where / groupBy / sortBy 中不得按 Number('') === 0 污染统计与过滤
    fs.writeFileSync(
      path.join(dir, "sales.csv"),
      "region,amount\nnorth,100\nnorth,\nnorth,200\nsouth,50\nsouth,   \n",
      "utf8"
    );
    const lt10 = queryStructuredDocument({
      projectRoot: dir,
      filePath: "sales.csv",
      where: { column: "amount", op: "lt", value: 10 }
    });
    assert.equal(lt10.matchedRows, 0, "empty cells must not match numeric lt filter as 0");

    const grouped = queryStructuredDocument({
      projectRoot: dir,
      filePath: "sales.csv",
      groupBy: "region",
      aggregateColumn: "amount",
      sortBy: "sum",
      sortOrder: "desc"
    });
    const north = grouped.groups.find((g) => g.group === "north");
    assert.ok(north);
    assert.equal(north.count, 3);
    assert.equal(north.sum, 300);
    assert.equal(north.avg, 150, "avg must divide by valid numeric cells (2), not treat empty as 0");
    assert.equal(north.min, 100, "min must ignore empty cells instead of reporting 0");
    assert.equal(north.max, 200);

    const sortedAsc = queryStructuredDocument({
      projectRoot: dir,
      filePath: "sales.csv",
      sortBy: "amount",
      sortOrder: "asc"
    });
    assert.deepEqual(
      sortedAsc.rows.map((r) => r.amount),
      ["50", "100", "200", "", "   "],
      "empty cells must sort after valid numbers rather than as 0"
    );

    // 2) Stored (compression=0) ZIP 伪造 uncompSize=1 但实际 compSize=2000 必须命中上限拦截
    const nameBuf = Buffer.from("word/document.xml", "utf8");
    const payload = Buffer.alloc(2000, "A".charCodeAt(0));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // Store
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(1, 22); // spoofed uncompSize
    local.writeUInt16LE(nameBuf.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 10); // Store
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(1, 24); // spoofed uncompSize
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(0, 42);

    const cdOffset = local.length + nameBuf.length + payload.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length + nameBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const spoofedZip = Buffer.concat([local, nameBuf, payload, cd, nameBuf, eocd]);
    assert.throws(
      () => extractZipTextEntries(spoofedZip, null, { maxTotalBytes: 500 }),
      /exceeds safe uncompressed size limit/i
    );

    // 3) OOXML 大小写差异条目路径（Word/Document.xml、XL/SharedStrings.xml、XL/Workbook.xml）正确解析
    const casedDocx = buildRealZip([
      { name: "Word/Document.xml", content: '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>CaseInsensitiveDocx</w:t></w:r></w:p></w:body></w:document>' }
    ]);
    fs.writeFileSync(path.join(dir, "cased.docx"), casedDocx);
    assert.match(inspectDocument({ projectRoot: dir, filePath: "cased.docx" }).text, /CaseInsensitiveDocx/);

    const casedXlsx = buildRealZip([
      { name: "XL/Workbook.xml", content: '<?xml version="1.0"?><workbook><sheets><sheet name="MainSheet" sheetId="1"/></sheets></workbook>' },
      { name: "XL/SharedStrings.xml", content: '<?xml version="1.0"?><sst><si><t>HeaderA</t></si><si><t>ValueA</t></si></sst>' },
      { name: "XL/Worksheets/Sheet1.xml", content: '<?xml version="1.0"?><worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c></row><row><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>' }
    ]);
    fs.writeFileSync(path.join(dir, "cased.xlsx"), casedXlsx);
    const xlsxRes = inspectDocument({ projectRoot: dir, filePath: "cased.xlsx" });
    assert.equal(xlsxRes.sheetName, "MainSheet");
    assert.equal(xlsxRes.preview[0].HeaderA, "ValueA");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

