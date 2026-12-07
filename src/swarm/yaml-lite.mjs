const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRICT_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const ESCAPES = { n: "\n", r: "\r", t: "\t", "0": "\0", "\\": "\\", '"': '"', "/": "/" };
const SCALAR_LITERALS = new Map([
  ["null", null], ["Null", null], ["NULL", null], ["~", null],
  ["true", true], ["True", true], ["TRUE", true],
  ["false", false], ["False", false], ["FALSE", false]
]);
const isListItem = (text) => text === "-" || text.startsWith("- ");

function assertSafeYamlKey(key, lineNo) {
  if (!key || typeof key !== "string") throw new Error(`Invalid empty YAML key at line ${lineNo}`);
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Forbidden YAML key "${key}" at line ${lineNo} (prototype pollution guard)`);
  }
  return key;
}

/** 统一遍历引号与 `[]`/`{}` 外部字符，供注释剥离、流式集合切分与冒号匹配共享。 */
function scanTopLevel(text, onChar, lineNo = 0, trackBrackets = true) {
  let quote = null;
  let brackets = 0;
  let braces = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else {
      if (trackBrackets) {
        if (ch === "[") brackets += 1;
        else if (ch === "]") brackets -= 1;
        else if (ch === "{") braces += 1;
        else if (ch === "}") braces -= 1;
        if (brackets < 0 || braces < 0) throw new Error(`Unbalanced brackets at line ${lineNo}`);
      }
      if (onChar(ch, i, brackets, braces) === true) return i;
    }
  }
  return quote || (trackBrackets && (brackets !== 0 || braces !== 0)) ? -2 : -1;
}

function stripInlineComment(rawLine) {
  const cut = scanTopLevel(rawLine, (ch, i) => ch === "#" && (i === 0 || /\s/.test(rawLine[i - 1])), 0, false);
  return cut >= 0 ? rawLine.slice(0, cut) : rawLine;
}

function tokenizeYamlLines(yamlText) {
  const clean = yamlText.charCodeAt(0) === 0xfeff ? yamlText.slice(1) : yamlText;
  const tokens = [];
  const rawLines = clean.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const raw = rawLines[i];
    let indent = 0;
    while (indent < raw.length && (raw[indent] === " " || raw[indent] === "\t")) {
      if (raw[indent] === "\t") throw new Error(`YAML indentation cannot contain tabs at line ${lineNo}`);
      indent += 1;
    }
    const text = stripInlineComment(raw).trimEnd().slice(indent).trim();
    if (!text || (indent === 0 && (text === "---" || text === "..."))) continue;
    tokens.push({ lineNo, indent, text });
  }
  return tokens;
}

function unquoteString(raw, lineNo) {
  const quote = raw[0];
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === "'" && ch === "'") {
      if (raw[i + 1] === "'") { out += "'"; i += 1; continue; }
      if (i !== raw.length - 1) throw new Error(`Unexpected trailing characters at line ${lineNo}`);
      return out;
    }
    if (quote === '"' && ch === "\\") {
      if (i + 1 >= raw.length) throw new Error(`Unterminated escape at line ${lineNo}`);
      const next = raw[++i];
      out += Object.hasOwn(ESCAPES, next) ? ESCAPES[next] : next;
      continue;
    }
    if (quote === '"' && ch === '"') {
      if (i !== raw.length - 1) throw new Error(`Unexpected trailing characters at line ${lineNo}`);
      return out;
    }
    out += ch;
  }
  throw new Error(`Unterminated quoted string at line ${lineNo}`);
}

function splitTopLevelFlow(inner, lineNo) {
  if (!inner.trim()) return [];
  const items = [];
  let start = 0;
  const status = scanTopLevel(inner, (ch, i, brackets, braces) => {
    if (ch === "," && brackets === 0 && braces === 0) {
      const part = inner.slice(start, i).trim();
      if (!part) throw new Error(`Empty element in flow collection at line ${lineNo}`);
      items.push(part);
      start = i + 1;
    }
    return false;
  }, lineNo);
  if (status === -2) throw new Error(`Unclosed flow collection or quote at line ${lineNo}`);
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function findMappingColon(text, lineNo = 0) {
  const idx = scanTopLevel(text, (ch, i, brackets, braces) =>
    ch === ":" && brackets === 0 && braces === 0 && (i + 1 === text.length || /\s/.test(text[i + 1])), lineNo);
  return idx >= 0 ? idx : -1;
}

function parseKey(rawKey, lineNo) {
  const trimmed = rawKey.trim();
  const key = trimmed.startsWith('"') || trimmed.startsWith("'") ? unquoteString(trimmed, lineNo) : trimmed;
  return assertSafeYamlKey(key, lineNo);
}

function parseValue(raw, lineNo) {
  const val = raw.trim();
  if (val === "") return null;
  if (val.startsWith('"') || val.startsWith("'")) return unquoteString(val, lineNo);
  if (val.startsWith("[")) {
    if (!val.endsWith("]")) throw new Error(`Unterminated inline array at line ${lineNo}`);
    return splitTopLevelFlow(val.slice(1, -1), lineNo).map((item) => parseValue(item, lineNo));
  }
  if (val.startsWith("{")) {
    if (!val.endsWith("}")) throw new Error(`Unterminated inline object at line ${lineNo}`);
    const obj = {};
    for (const entry of splitTopLevelFlow(val.slice(1, -1), lineNo)) {
      const colonIdx = findMappingColon(entry, lineNo);
      if (colonIdx === -1) throw new Error(`Invalid inline object entry "${entry}" at line ${lineNo}`);
      obj[parseKey(entry.slice(0, colonIdx), lineNo)] = parseValue(entry.slice(colonIdx + 1), lineNo);
    }
    return obj;
  }
  if (SCALAR_LITERALS.has(val)) return SCALAR_LITERALS.get(val);
  if (STRICT_NUMBER_RE.test(val)) {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return val;
}

function assignMappingEntry(lines, nextIdx, baseIndent, target, key, valRaw, lineNo) {
  if (valRaw) {
    target[key] = parseValue(valRaw, lineNo);
    if (nextIdx < lines.length && lines[nextIdx].indent > baseIndent) {
      throw new Error(`Unexpected indentation after scalar value at line ${lines[nextIdx].lineNo}`);
    }
    return nextIdx;
  }
  if (nextIdx < lines.length && (lines[nextIdx].indent > baseIndent || (lines[nextIdx].indent === baseIndent && isListItem(lines[nextIdx].text)))) {
    const [nested, afterIdx] = lines[nextIdx].indent === baseIndent && isListItem(lines[nextIdx].text)
      ? parseSequence(lines, nextIdx, baseIndent)
      : parseBlock(lines, nextIdx, lines[nextIdx].indent);
    target[key] = nested;
    return afterIdx;
  }
  target[key] = null;
  return nextIdx;
}

function parseSequence(lines, startIdx, seqIndent) {
  const items = [];
  let idx = startIdx;
  while (idx < lines.length && lines[idx].indent === seqIndent && isListItem(lines[idx].text)) {
    const line = lines[idx];
    const rest = line.text.slice(1).trim();
    if (!rest) {
      idx += 1;
      let val = null;
      if (idx < lines.length && lines[idx].indent > seqIndent) [val, idx] = parseBlock(lines, idx, lines[idx].indent);
      items.push(val);
      continue;
    }
    const colonIdx = findMappingColon(rest, line.lineNo);
    if (colonIdx !== -1) {
      const itemIndent = seqIndent + line.text.indexOf(rest, 1);
      const itemObj = {};
      const key = parseKey(rest.slice(0, colonIdx), line.lineNo);
      idx = assignMappingEntry(lines, idx + 1, itemIndent, itemObj, key, rest.slice(colonIdx + 1).trim(), line.lineNo);
      if (idx < lines.length && lines[idx].indent === itemIndent && !isListItem(lines[idx].text)) {
        [, idx] = parseMapping(lines, idx, itemIndent, itemObj);
      }
      items.push(itemObj);
      continue;
    }
    items.push(parseValue(rest, line.lineNo));
    idx += 1;
  }
  if (idx < lines.length && lines[idx].indent > seqIndent) throw new Error(`Unexpected indentation at line ${lines[idx].lineNo}`);
  return [items, idx];
}

function parseMapping(lines, startIdx, mapIndent, target = {}) {
  let idx = startIdx;
  while (idx < lines.length && lines[idx].indent === mapIndent && !isListItem(lines[idx].text)) {
    const line = lines[idx];
    const colonIdx = findMappingColon(line.text, line.lineNo);
    if (colonIdx === -1) throw new Error(`Expected "key: value" mapping at line ${line.lineNo}`);
    const key = parseKey(line.text.slice(0, colonIdx), line.lineNo);
    idx = assignMappingEntry(lines, idx + 1, mapIndent, target, key, line.text.slice(colonIdx + 1).trim(), line.lineNo);
  }
  if (idx < lines.length && lines[idx].indent > mapIndent) throw new Error(`Unexpected indentation at line ${lines[idx].lineNo}`);
  return [target, idx];
}

function parseBlock(lines, startIdx, expectedIndent) {
  const line = lines[startIdx];
  if (line.indent !== expectedIndent) throw new Error(`Unexpected indentation at line ${line.lineNo}`);
  if (isListItem(line.text)) return parseSequence(lines, startIdx, expectedIndent);
  if (findMappingColon(line.text, line.lineNo) !== -1) return parseMapping(lines, startIdx, expectedIndent);
  return [parseValue(line.text, line.lineNo), startIdx + 1];
}

/**
 * 零依赖安全 YAML 子集解析器（用于 `.equaxis/workflows/*.yaml` 工作流定义）。
 * 支持标量、缩进对象、`- ` 列表、行内 `[a, b]` / `{ k: v }`、引号字符串与 `#` 注释，
 * 并显式拦截 `__proto__` / `constructor` / `prototype` 防止原型污染。
 */
export function parseWorkflowYaml(yamlText) {
  if (typeof yamlText !== "string") throw new TypeError("parseWorkflowYaml requires a YAML string");
  const lines = tokenizeYamlLines(yamlText);
  if (lines.length === 0) return null;
  const [root, nextIdx] = parseBlock(lines, 0, lines[0].indent);
  if (nextIdx < lines.length) throw new Error(`Unexpected trailing YAML content at line ${lines[nextIdx].lineNo}`);
  return root;
}
