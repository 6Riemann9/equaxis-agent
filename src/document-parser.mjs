/**
 * 通用文档与结构化数据解析引擎（纯 Node 零重依赖）。
 *
 * 支持：CSV / TSV、JSON / JSONL、HTML、Markdown / TXT、
 * OOXML 办公文档（DOCX / XLSX / PPTX，基于内置 zlib 解压 ZIP 中央目录）及轻量 PDF 文本流提取。
 * 内置路径边界防护、文件体积上限与 ZIP 炸弹防线，绝不引入外部二进制依赖。
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { assertPathInsideBase } from "#protocol/path-safety";
import { extractHtmlContent } from "./web-crawler/html.mjs";

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
const DEFAULT_MAX_ZIP_ENTRIES = 512;
const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

const XML_NAMED_ENTITIES = Object.freeze({
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'"
});

function decodeXmlEntities(text) {
  return String(text ?? "").replace(
    /&(lt|gt|amp|quot|apos|#x[0-9a-f]+|#\d+);/gi,
    (match, token) => {
      const lower = token.toLowerCase();
      if (Object.hasOwn(XML_NAMED_ENTITIES, lower)) {
        return XML_NAMED_ENTITIES[lower];
      }
      if (lower.startsWith("#x")) {
        const code = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      if (lower.startsWith("#")) {
        const code = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      return match;
    }
  );
}

/**
 * 纯 Node 安全 ZIP 解包器（读取 End-of-Central-Directory 与 Central Directory，支持 Store(0) 与 Deflate(8)）。
 * 内置条数上限与解压总字节上限防止 ZIP Bomb。
 */
export function extractZipTextEntries(buffer, entryMatcher, options = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const entries = new Map();
  if (buf.length < 22) return entries;

  // 逆向定位 EOCD 签名 0x06054b50（允许最多 65535 字节注释）
  const searchStart = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/OOXML archive: missing end-of-central-directory");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries * 4) {
    throw new Error(`Archive contains too many entries (${totalEntries})`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Invalid ZIP central directory bounds");
  }

  let cursor = cdOffset;
  let extractedTotal = 0;
  let inspected = 0;
  while (cursor + 46 <= cdOffset + cdSize && inspected < maxEntries) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    inspected += 1;
    const compression = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryMatcher && !entryMatcher(name)) continue;
    const declaredSize = compression === 0 ? Math.max(uncompSize, compSize) : uncompSize;
    if (declaredSize > maxTotalBytes || extractedTotal + declaredSize > maxTotalBytes) {
      throw new Error("Archive exceeds safe uncompressed size limit");
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;
    const rawSlice = buf.subarray(dataStart, dataEnd);

    let outBuf;
    if (compression === 0) {
      outBuf = rawSlice;
    } else if (compression === 8) {
      outBuf = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxTotalBytes - extractedTotal });
    } else {
      continue;
    }
    if (outBuf.length > maxTotalBytes - extractedTotal) {
      throw new Error("Archive exceeds safe uncompressed size limit");
    }
    extractedTotal += outBuf.length;
    entries.set(name, outBuf.toString("utf8"));
  }
  return entries;
}

/**
 * 解析标准 RFC 4180 CSV / TSV 文本为二维字符串行矩阵。
 */
export function parseDelimitedText(text, delimiter = ",") {
  const input = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function inferColumnStats(headers, records) {
  return headers.map((name) => {
    let nonEmpty = 0;
    let numCount = 0;
    let boolCount = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const rec of records) {
      const val = rec[name];
      if (val === null || val === undefined || String(val).trim() === "") continue;
      nonEmpty += 1;
      const str = String(val).trim();
      const lower = str.toLowerCase();
      if (lower === "true" || lower === "false") {
        boolCount += 1;
      } else {
        const num = Number(str.replace(/,/g, ""));
        if (Number.isFinite(num)) {
          numCount += 1;
          if (num < min) min = num;
          if (num > max) max = num;
        }
      }
    }
    const inferredType =
      nonEmpty === 0
        ? "empty"
        : numCount === nonEmpty
          ? "number"
          : boolCount === nonEmpty
            ? "boolean"
            : "string";
    return {
      name,
      inferredType,
      nonEmpty,
      emptyCount: records.length - nonEmpty,
      ...(inferredType === "number" ? { min, max } : {})
    };
  });
}

function parseFiniteNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const num = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(num) ? num : null;
}

function getEntryCaseInsensitive(entries, targetName) {
  const exact = entries.get(targetName);
  if (exact !== undefined) return exact;
  const lower = targetName.toLowerCase();
  for (const [k, v] of entries.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function parseDocxBuffer(buf) {
  const entries = extractZipTextEntries(buf, (name) => /^word\/(?:document|header\d*|footer\d*)\.xml$/i.test(name));
  const mainXml = getEntryCaseInsensitive(entries, "word/document.xml") ?? "";
  if (!mainXml) throw new Error("DOCX archive missing word/document.xml");
  const paragraphs = [];
  for (const match of mainXml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi)) {
    const runs = [];
    for (const textMatch of match[1].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi)) {
      runs.push(decodeXmlEntities(textMatch[1]));
    }
    const line = runs.join("").trim();
    if (line) paragraphs.push(line);
  }
  return {
    format: "docx",
    paragraphCount: paragraphs.length,
    text: paragraphs.join("\n\n")
  };
}

function parsePptxBuffer(buf) {
  const entries = extractZipTextEntries(buf, (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  const slideKeys = [...entries.keys()].sort((a, b) => {
    const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
    const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
    return na - nb;
  });
  const slides = slideKeys.map((key, idx) => {
    const xml = entries.get(key) ?? "";
    const parts = [];
    for (const m of xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi)) {
      const t = decodeXmlEntities(m[1]).trim();
      if (t) parts.push(t);
    }
    return { slide: idx + 1, text: parts.join("\n") };
  });
  return {
    format: "pptx",
    slideCount: slides.length,
    slides,
    text: slides.map((s) => `## Slide ${s.slide}\n${s.text}`).join("\n\n")
  };
}

function columnLettersToIndex(letters) {
  let idx = 0;
  for (const ch of String(letters ?? "").toUpperCase()) {
    const code = ch.charCodeAt(0) - 64;
    if (code >= 1 && code <= 26) idx = idx * 26 + code;
  }
  return Math.max(0, idx - 1);
}

function parseXlsxBuffer(buf) {
  const entries = extractZipTextEntries(
    buf,
    (name) => /^xl\/(?:workbook\.xml|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/i.test(name)
  );
  const sharedStrings = [];
  const ssXml = getEntryCaseInsensitive(entries, "xl/sharedStrings.xml") ?? "";
  for (const si of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
    const pieces = [];
    for (const t of si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)) {
      pieces.push(decodeXmlEntities(t[1]));
    }
    sharedStrings.push(pieces.join(""));
  }

  const sheetNames = [];
  const wbXml = getEntryCaseInsensitive(entries, "xl/workbook.xml") ?? "";
  for (const sm of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/gi)) {
    sheetNames.push(decodeXmlEntities(sm[1]));
  }

  const sheetKeys = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => Number(a.match(/sheet(\d+)/i)?.[1] ?? 0) - Number(b.match(/sheet(\d+)/i)?.[1] ?? 0));

  const sheets = sheetKeys.map((key, idx) => {
    const xml = entries.get(key) ?? "";
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cm[1];
        const body = cm[2];
        const refMatch = /\br="([A-Z]+)\d+"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
        const colIdx = refMatch ? columnLettersToIndex(refMatch[1]) : cells.length;
        const cellType = typeMatch ? typeMatch[1] : "";
        let value = "";
        if (cellType === "inlineStr") {
          const tParts = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1]));
          value = tParts.join("");
        } else {
          const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
          const rawVal = vm ? decodeXmlEntities(vm[1]) : "";
          if (cellType === "s") {
            const sIdx = Number.parseInt(rawVal, 10);
            value = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : rawVal;
          } else {
            value = rawVal;
          }
        }
        while (cells.length < colIdx) cells.push("");
        cells[colIdx] = value;
      }
      if (cells.some((c) => c !== "")) rows.push(cells);
    }
    return {
      name: sheetNames[idx] ?? `Sheet${idx + 1}`,
      rowCount: rows.length,
      rows
    };
  });

  return { format: "xlsx", sheetCount: sheets.length, sheets };
}

function unescapePdfLiteral(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "(" || next === ")" || next === "\\") out += next;
      else if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
        out += String.fromCharCode(Number.parseInt(oct, 8));
        i += oct.length;
        continue;
      } else {
        out += next;
      }
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function extractTextFromPdfContentStream(contentStr) {
  const chunks = [];
  for (const m of contentStr.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj/g)) {
    const inner = m[0].slice(1, m[0].lastIndexOf(")"));
    chunks.push(unescapePdfLiteral(inner));
  }
  for (const m of contentStr.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
    const segs = [];
    for (const s of m[1].matchAll(/\((?:\\.|[^\\()])*\)/g)) {
      segs.push(unescapePdfLiteral(s[0].slice(1, -1)));
    }
    if (segs.length) chunks.push(segs.join(""));
  }
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * 纯 Node 轻量 PDF 文本流提取器（支持未压缩与 FlateDecode 内容流；对扫描件/加密 PDF 诚实标注品质）。
 */
export function extractPdfTextFromBuffer(buffer, options = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  const maxChars = options.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const latin = buf.toString("latin1");
  const isEncrypted = /\/Encrypt\b/.test(latin);
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const estimatedPages = pageMatches ? pageMatches.length : 0;

  if (isEncrypted) {
    return {
      format: "pdf",
      estimatedPages,
      extractionQuality: "encrypted",
      text: "",
      note: "PDF is encrypted; text cannot be extracted without decryption."
    };
  }

  const collected = [];
  let cursor = 0;
  while (cursor < buf.length && collected.join("\n").length < maxChars * 2) {
    const streamIdx = buf.indexOf(Buffer.from("stream"), cursor);
    if (streamIdx < 0) break;
    const dictStart = Math.max(0, streamIdx - 512);
    const dictSlice = latin.slice(dictStart, streamIdx);
    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;
    const endIdx = buf.indexOf(Buffer.from("endstream"), dataStart);
    if (endIdx < 0) break;
    const rawStream = buf.subarray(dataStart, endIdx);
    cursor = endIdx + 9;

    const isFlate = /\/FlateDecode\b/.test(dictSlice);
    let decoded = null;
    if (isFlate) {
      try {
        decoded = zlib.inflateSync(rawStream, { maxOutputLength: 4 * 1024 * 1024 }).toString("latin1");
      } catch {
        // catch-ok: 非文本对象流（如图片或含 Predictor 压缩）忽略继续扫后续流
        decoded = null;
      }
    } else if (rawStream.length <= 2 * 1024 * 1024) {
      decoded = rawStream.toString("latin1");
    }
    if (decoded && (decoded.includes("Tj") || decoded.includes("TJ"))) {
      const piece = extractTextFromPdfContentStream(decoded);
      if (piece) collected.push(piece);
    }
  }

  const text = collected.join("\n\n").slice(0, maxChars).trim();
  return {
    format: "pdf",
    estimatedPages,
    extractionQuality: text.length >= 20 ? "text_extracted" : "scanned_or_unsupported",
    text,
    ...(text.length < 20
      ? { note: "Little or no embedded ASCII/UTF text stream found (may be a scanned PDF or CID-encoded font)." }
      : {})
  };
}

function loadTabularRecords(absPath, options = {}) {
  const ext = path.extname(absPath).toLowerCase();
  const sheetName = options.sheet;
  if (ext === ".csv" || ext === ".tsv") {
    const delimiter = ext === ".tsv" ? "\t" : ",";
    const rows = parseDelimitedText(fs.readFileSync(absPath, "utf8"), delimiter);
    const headers = (rows[0] ?? []).map((h, i) => String(h).trim() || `col_${i + 1}`);
    const records = rows.slice(1).map((r) => {
      const obj = {};
      headers.forEach((h, i) => {
        obj[h] = r[i] ?? "";
      });
      return obj;
    });
    return { format: ext.slice(1), headers, records };
  }
  if (ext === ".xlsx") {
    const parsed = parseXlsxBuffer(fs.readFileSync(absPath));
    const sheet =
      (sheetName ? parsed.sheets.find((s) => s.name === sheetName) : null) ?? parsed.sheets[0];
    if (!sheet || sheet.rows.length === 0) {
      return { format: "xlsx", sheetName: sheet?.name ?? "", sheetNames: parsed.sheets.map((s) => s.name), headers: [], records: [] };
    }
    const headers = sheet.rows[0].map((h, i) => String(h).trim() || `col_${i + 1}`);
    const records = sheet.rows.slice(1).map((r) => {
      const obj = {};
      headers.forEach((h, i) => {
        obj[h] = r[i] ?? "";
      });
      return obj;
    });
    return { format: "xlsx", sheetName: sheet.name, sheetNames: parsed.sheets.map((s) => s.name), headers, records };
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    const records = [];
    const headerSet = new Set();
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          records.push(obj);
          for (const k of Object.keys(obj)) headerSet.add(k);
        }
      } catch {
        // catch-ok: 跳过损坏的 JSONL 行
      }
    }
    return { format: "jsonl", headers: [...headerSet], records };
  }
  if (ext === ".json") {
    const parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed?.data) ? parsed.data : null;
    if (arr) {
      const headerSet = new Set();
      const records = arr.filter((x) => x && typeof x === "object" && !Array.isArray(x));
      for (const rec of records.slice(0, 200)) {
        for (const k of Object.keys(rec)) headerSet.add(k);
      }
      return { format: "json", headers: [...headerSet], records };
    }
  }
  throw new Error(`document_query supports csv/tsv/xlsx/jsonl/json array files (got ${ext || "unknown"})`);
}

const SENSITIVE_DOC_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|auth\.json|credentials\.json|secrets?\.(?:json|ya?ml|toml|txt))$|\.(?:pem|key|p12|pfx|kdbx)$/i;

function resolveSafeDocumentPath(projectRoot, targetPath, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  const { absPath, relPath } = assertPathInsideBase(targetPath, projectRoot);
  const normRel = relPath.replaceAll("\\", "/");
  if (SENSITIVE_DOC_RE.test(normRel)) {
    throw new Error(`Protected sensitive file cannot be inspected by document tools: ${normRel}`);
  }
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`Document file not found: ${normRel}`);
  }
  if (stat.size > maxFileBytes) {
    throw new Error(`Document exceeds maximum size limit (${stat.size} > ${maxFileBytes} bytes)`);
  }
  return { absPath, relPath: normRel, sizeBytes: stat.size };
}

/**
 * 统一检验工作区内的办公与结构化文档，输出紧凑摘要、表结构统计或清洗后正文。
 */
export function inspectDocument({
  projectRoot,
  filePath,
  sheet,
  previewRows = 10,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES
}) {
  const { absPath, relPath, sizeBytes } = resolveSafeDocumentPath(projectRoot, filePath, maxFileBytes);
  const ext = path.extname(absPath).toLowerCase();
  const limitRows = Math.max(1, Math.min(100, Number(previewRows) || 10));
  const charCap = Math.max(500, Math.min(64_000, Number(maxChars) || DEFAULT_MAX_OUTPUT_CHARS));

  if (ext === ".csv" || ext === ".tsv" || ext === ".xlsx") {
    const tab = loadTabularRecords(absPath, { sheet });
    const columns = inferColumnStats(tab.headers, tab.records);
    return {
      path: relPath,
      sizeBytes,
      format: tab.format,
      ...(tab.sheetName ? { sheetName: tab.sheetName, sheetNames: tab.sheetNames } : {}),
      rowCount: tab.records.length,
      columnCount: tab.headers.length,
      columns,
      preview: tab.records.slice(0, limitRows)
    };
  }

  if (ext === ".docx") {
    const parsed = parseDocxBuffer(fs.readFileSync(absPath));
    return {
      path: relPath,
      sizeBytes,
      format: "docx",
      paragraphCount: parsed.paragraphCount,
      truncated: parsed.text.length > charCap,
      text: parsed.text.slice(0, charCap)
    };
  }

  if (ext === ".pptx") {
    const parsed = parsePptxBuffer(fs.readFileSync(absPath));
    return {
      path: relPath,
      sizeBytes,
      format: "pptx",
      slideCount: parsed.slideCount,
      truncated: parsed.text.length > charCap,
      text: parsed.text.slice(0, charCap)
    };
  }

  if (ext === ".pdf") {
    const parsed = extractPdfTextFromBuffer(fs.readFileSync(absPath), { maxChars: charCap });
    return {
      path: relPath,
      sizeBytes,
      ...parsed,
      truncated: parsed.text.length >= charCap
    };
  }

  if (ext === ".html" || ext === ".htm") {
    const html = fs.readFileSync(absPath, "utf8");
    const extracted = extractHtmlContent(html, `file:///${relPath}`);
    const body = extracted.markdown || extracted.text;
    return {
      path: relPath,
      sizeBytes,
      format: "html",
      title: extracted.title,
      description: extracted.description,
      linkCount: extracted.links.length,
      truncated: body.length > charCap,
      text: body.slice(0, charCap)
    };
  }

  if (ext === ".json" || ext === ".jsonl" || ext === ".ndjson") {
    if (ext === ".jsonl" || ext === ".ndjson") {
      const tab = loadTabularRecords(absPath);
      return {
        path: relPath,
        sizeBytes,
        format: "jsonl",
        rowCount: tab.records.length,
        columns: inferColumnStats(tab.headers, tab.records),
        preview: tab.records.slice(0, limitRows)
      };
    }
    const raw = JSON.parse(fs.readFileSync(absPath, "utf8"));
    const isArray = Array.isArray(raw);
    const preview = isArray ? raw.slice(0, limitRows) : raw;
    const pretty = JSON.stringify(preview, null, 2);
    return {
      path: relPath,
      sizeBytes,
      format: "json",
      rootType: isArray ? "array" : typeof raw,
      ...(isArray ? { itemCount: raw.length } : { topLevelKeys: raw && typeof raw === "object" ? Object.keys(raw).slice(0, 60) : [] }),
      truncated: pretty.length > charCap,
      text: pretty.slice(0, charCap)
    };
  }

  // 默认按 Markdown / 纯文本提取大纲与预览
  const rawText = fs.readFileSync(absPath, "utf8");
  const lines = rawText.split(/\r?\n/);
  const headings = lines
    .map((line, i) => {
      const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
      return m ? { line: i + 1, level: m[1].length, title: m[2].trim() } : null;
    })
    .filter(Boolean)
    .slice(0, 80);
  return {
    path: relPath,
    sizeBytes,
    format: ext === ".md" || ext === ".markdown" || ext === ".mdx" ? "markdown" : "text",
    lineCount: lines.length,
    charCount: rawText.length,
    ...(headings.length ? { headings } : {}),
    truncated: rawText.length > charCap,
    text: rawText.slice(0, charCap)
  };
}

function matchesWhereFilter(record, where) {
  if (!where || typeof where !== "object") return true;
  const field = String(where.column ?? "").trim();
  if (!field) return true;
  const op = String(where.op ?? "eq").trim().toLowerCase();
  const actual = record[field];
  const actualStr = actual === null || actual === undefined ? "" : String(actual);
  const targetStr = where.value === null || where.value === undefined ? "" : String(where.value);
  const actualNum = parseFiniteNumber(actual);
  const targetNum = parseFiniteNumber(where.value);

  switch (op) {
    case "eq":
      return actualStr.toLowerCase() === targetStr.toLowerCase();
    case "neq":
      return actualStr.toLowerCase() !== targetStr.toLowerCase();
    case "contains":
      return actualStr.toLowerCase().includes(targetStr.toLowerCase());
    case "gt":
      return actualNum !== null && targetNum !== null && actualNum > targetNum;
    case "gte":
      return actualNum !== null && targetNum !== null && actualNum >= targetNum;
    case "lt":
      return actualNum !== null && targetNum !== null && actualNum < targetNum;
    case "lte":
      return actualNum !== null && targetNum !== null && actualNum <= targetNum;
    default:
      return true;
  }
}

/**
 * 对 CSV / TSV / XLSX / JSONL / JSON 数组执行受控过滤、分组聚合与 Top-K 查询，
 * 避免把大表格原文整段塞入模型上下文。
 */
export function queryStructuredDocument({
  projectRoot,
  filePath,
  sheet,
  where,
  groupBy,
  aggregateColumn,
  sortBy,
  sortOrder = "desc",
  limit = 25,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES
}) {
  const { absPath, relPath } = resolveSafeDocumentPath(projectRoot, filePath, maxFileBytes);
  const tab = loadTabularRecords(absPath, { sheet });
  const filters = Array.isArray(where) ? where : where ? [where] : [];
  const matched = tab.records.filter((rec) => filters.every((f) => matchesWhereFilter(rec, f)));
  const cap = Math.max(1, Math.min(200, Number(limit) || 25));

  if (typeof groupBy === "string" && groupBy.trim()) {
    const keyCol = groupBy.trim();
    const aggCol = typeof aggregateColumn === "string" && aggregateColumn.trim() ? aggregateColumn.trim() : null;
    const buckets = new Map();
    for (const rec of matched) {
      const k = String(rec[keyCol] ?? "(empty)").trim() || "(empty)";
      let bucket = buckets.get(k);
      if (!bucket) {
        bucket = { group: k, count: 0, sum: 0, numericCount: 0, min: Infinity, max: -Infinity };
        buckets.set(k, bucket);
      }
      bucket.count += 1;
      if (aggCol) {
        const val = parseFiniteNumber(rec[aggCol]);
        if (val !== null) {
          bucket.sum += val;
          bucket.numericCount += 1;
          if (val < bucket.min) bucket.min = val;
          if (val > bucket.max) bucket.max = val;
        }
      }
    }
    const groups = [...buckets.values()].map((b) => ({
      group: b.group,
      count: b.count,
      ...(aggCol && b.numericCount > 0
        ? {
            sum: Number(b.sum.toFixed(4)),
            avg: Number((b.sum / b.numericCount).toFixed(4)),
            min: b.min,
            max: b.max
          }
        : {})
    }));
    const metricKey = aggCol && sortBy === "sum" ? "sum" : aggCol && sortBy === "avg" ? "avg" : "count";
    const dir = sortOrder === "asc" ? 1 : -1;
    groups.sort((a, b) => ((Number(a[metricKey] ?? 0) - Number(b[metricKey] ?? 0)) * dir) || a.group.localeCompare(b.group));
    return {
      path: relPath,
      format: tab.format,
      totalRows: tab.records.length,
      matchedRows: matched.length,
      groupBy: keyCol,
      ...(aggCol ? { aggregateColumn: aggCol } : {}),
      groupCount: groups.length,
      groups: groups.slice(0, cap)
    };
  }

  let rows = matched;
  if (typeof sortBy === "string" && sortBy.trim()) {
    const col = sortBy.trim();
    const dir = sortOrder === "asc" ? 1 : -1;
    rows = [...matched].sort((a, b) => {
      const na = parseFiniteNumber(a[col]);
      const nb = parseFiniteNumber(b[col]);
      if (na !== null && nb !== null) return (na - nb) * dir;
      const aEmpty = a[col] === null || a[col] === undefined || String(a[col]).trim() === "";
      const bEmpty = b[col] === null || b[col] === undefined || String(b[col]).trim() === "";
      if (na !== null && bEmpty) return -1;
      if (nb !== null && aEmpty) return 1;
      return String(a[col] ?? "").localeCompare(String(b[col] ?? "")) * dir;
    });
  }

  return {
    path: relPath,
    format: tab.format,
    totalRows: tab.records.length,
    matchedRows: matched.length,
    headers: tab.headers,
    rows: rows.slice(0, cap)
  };
}
