/**
 * 聊天 UI 畸形伪工具 XML 标签展示清洗兜底工具（仅用于 `role === "assistant"` 可见正文渲染）：
 * - 精准剔除模型偶发泄入可见对话正文的伪工具调用 XML（如 `<web_search"> <query>...</query> </web_search>` 及流式未闭合残段）；
 * - 严格保护 Markdown 围栏代码块（```` ```...``` ```` / `~~~...~~~`）与行内反引号（`` `...` ``）内的全部内容；
 * - 严防误伤正常 HTML/JSX 标签与纯自然语言提及，绝不改动持久化会话与 Trace 原始报文。
 */

export const KNOWN_LEAKED_TOOL_NAMES: readonly string[] =
  "web_search web_crawl bash read edit write multi_edit memory grep find ls ask_user todo_write task_update task_list tool_search settings_panel swarm swarm_wait read_board post_message browser_action tool_call function_call invoke".split(
    " "
  );

export interface SanitizeLeakedToolCallXmlOptions {
  /** 当前消息或回合中实际出现过的工具名，会与已知 Equaxis 工具名合并参与匹配 */
  toolNames?: readonly string[];
  /** 是否处于流式输出态（开启后还会平滑隐藏行首刚冒头、尚未闭合的伪工具开标签） */
  streaming?: boolean;
}

interface ProtectedRange {
  start: number;
  end: number;
  kind: "fence" | "inline";
}

interface OutputChunk {
  kind: "code" | "text";
  text: string;
}

const KNOWN_TOOL_SET = new Set(KNOWN_LEAKED_TOOL_NAMES);
const WRAPPER_TOOLS = new Set(["tool_call", "function_call", "invoke"]);
const VALID_TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/;
const PASCAL_SINGLE_WORD_RE = /^[A-Z][a-z]+$/;

const HTML_TAGS = new Set(
  "a abbr b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s small span strong sub summary sup table tbody td tfoot th thead tr u ul".split(
    " "
  )
);

const KNOWN_PARAM_TAGS = new Set(
  "query url urls command cmd path file_path filepath file files content contents text old_string new_string old_text new_text oldtext newtext pattern glob regex freshness maxresults max_results fetchtop fetch_top limit offset timeout cwd workdir directory dir action name arguments args parameter prompt question questions options todos tasks task_id taskid status subject description message brief edits replace_all replaceall include exclude depth recursive head_limit output_mode selector target mode scope key value id reason category tags memory fact tool".split(
    " "
  )
);

/** 线性解析行首 Markdown blockquote 前缀（避免嵌套量词导致的 ReDoS） */
function parseQuotePrefix(line: string): { quoteDepth: number; offset: number } {
  let pos = 0;
  let depth = 0;
  const n = line.length;
  while (pos < n) {
    let cursor = pos;
    while (cursor < n && (line[cursor] === " " || line[cursor] === "\t")) {
      cursor += 1;
    }
    if (cursor >= n || line[cursor] !== ">") break;
    depth += 1;
    cursor += 1;
    if (cursor < n && (line[cursor] === " " || line[cursor] === "\t")) {
      cursor += 1;
    }
    pos = cursor;
  }
  return { quoteDepth: depth, offset: pos };
}
const OPEN_TAG_RE =
  /^<([a-zA-Z][a-zA-Z0-9_.:-]{0,63})(?:(["'])\s*(\/?)>|((?:\s+[a-zA-Z_][a-zA-Z0-9_-]*\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'))*)\s*>)/;
const WRAPPER_NAME_ATTR_RE = /\bname\s*=\s*(?:"[^"\r\n]+"|'[^'\r\n]+')/i;
const INCOMPLETE_MALFORMED_EOF_RE = /^<([a-zA-Z][a-zA-Z0-9_.:-]{0,63})["'][ \t]*$/;
const INCOMPLETE_STREAM_EOF_RE = /^<([a-zA-Z][a-zA-Z0-9_.:-]{0,63})[ \t]*$/;
const CHILD_PAIR_RE =
  /<([a-zA-Z_][a-zA-Z0-9_-]{0,40})(?:\s+name\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*>[\s\S]*?<\/\1\s*>/g;
const LEADING_CHILD_RE =
  /^\s*<([a-zA-Z_][a-zA-Z0-9_-]{0,40})(?:\s+name\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*>/;
const JSON_START_RE = /^\{\s*"[^"\r\n]+"\s*:/;
const STREAM_PARTIAL_CHILD_RE = /^\s*(?:<[a-zA-Z_][a-zA-Z0-9_-]{0,40}>?)?$/;
const MALFORMED_TAIL_RE = /^\s*(?:$|<(?:\/?[a-zA-Z_][a-zA-Z0-9_-]{0,40})?|\{)/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineEndAt(text: string, from: number): number {
  const nl = text.indexOf("\n", from);
  if (nl === -1) return text.length;
  return nl > from && text[nl - 1] === "\r" ? nl - 1 : nl;
}

function nextLineAfter(text: string, end: number): number {
  if (end >= text.length) return text.length;
  return text[end] === "\r" && text[end + 1] === "\n" ? end + 2 : end + (text[end] === "\n" ? 1 : 0);
}

function matchFenceOpen(text: string, lineStart: number) {
  const lineEnd = lineEndAt(text, lineStart);
  const line = text.slice(lineStart, lineEnd);
  const { quoteDepth, offset } = parseQuotePrefix(line);
  let pos = offset;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    pos += 1;
  }
  const fenceChar = line[pos];
  if (fenceChar !== "`" && fenceChar !== "~") return null;
  let fenceEnd = pos;
  while (fenceEnd < line.length && line[fenceEnd] === fenceChar) {
    fenceEnd += 1;
  }
  const fenceLen = fenceEnd - pos;
  if (fenceLen < 3) return null;
  const info = line.slice(fenceEnd);
  if (fenceChar === "`" && info.includes("`")) return null;
  return { quoteDepth, fenceChar, fenceLen, lineEnd };
}

function isClosingFence(line: string, ch: string, len: number, maxQuotes: number): boolean {
  const q = parseQuotePrefix(line);
  const body = q.quoteDepth > 0 && q.quoteDepth <= maxQuotes ? line.slice(q.offset) : line;
  const trimmed = body.trim();
  if (trimmed.length < len) return false;
  for (let i = 0; i < trimmed.length; i += 1) if (trimmed[i] !== ch) return false;
  return true;
}

function findProtectedCodeRanges(text: string, streaming: boolean): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  let i = 0;
  let atLineStart = true;

  while (i < text.length) {
    if (atLineStart) {
      const open = matchFenceOpen(text, i);
      if (open) {
        const start = i;
        let cur = nextLineAfter(text, open.lineEnd);
        let end = text.length;
        let next = text.length;
        while (cur < text.length) {
          const le = lineEndAt(text, cur);
          const line = text.slice(cur, le);
          if (open.quoteDepth > 0) {
            if (parseQuotePrefix(line).quoteDepth < open.quoteDepth) {
              end = cur > start && text[cur - 1] === "\n" ? cur - (cur >= 2 && text[cur - 2] === "\r" ? 2 : 1) : cur;
              next = cur;
              break;
            }
          }
          if (isClosingFence(line, open.fenceChar, open.fenceLen, open.quoteDepth)) {
            end = le;
            next = nextLineAfter(text, le);
            break;
          }
          cur = nextLineAfter(text, le);
        }
        ranges.push({ start, end, kind: "fence" });
        i = next;
        atLineStart = true;
        continue;
      }
    }

    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "`") {
      i += 2;
      atLineStart = false;
      continue;
    }

    if (ch === "`") {
      const start = i;
      let ticks = 0;
      while (i < text.length && text[i] === "`") {
        ticks += 1;
        i += 1;
      }
      let scan = i;
      let closed = -1;
      let sawNl = false;
      while (scan < text.length) {
        const c = text[scan];
        if (c === "\n") {
          sawNl = true;
          const nlStart = scan + 1;
          const nlEnd = lineEndAt(text, nlStart);
          if (!text.slice(nlStart, nlEnd).trim() || matchFenceOpen(text, nlStart)) break;
          scan = nlStart;
          continue;
        }
        if (c === "`") {
          let run = 0;
          while (scan < text.length && text[scan] === "`") {
            run += 1;
            scan += 1;
          }
          if (run === ticks) {
            closed = scan;
            break;
          }
          continue;
        }
        scan += 1;
      }
      if (closed !== -1) {
        ranges.push({ start, end: closed, kind: "inline" });
        i = closed;
      } else if (streaming && !sawNl) {
        ranges.push({ start, end: text.length, kind: "inline" });
        break;
      }
      atLineStart = false;
      continue;
    }

    atLineStart = ch === "\n";
    i += 1;
  }
  return ranges;
}

function isProtected(pos: number, ranges: readonly ProtectedRange[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid];
    if (pos < r.start) hi = mid - 1;
    else if (pos >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function hasFenceInSpan(start: number, end: number, ranges: readonly ProtectedRange[]): boolean {
  for (const r of ranges) {
    if (r.start >= end) break;
    if (r.kind === "fence" && r.end > start) return true;
  }
  return false;
}

function looksLikeToolPayloadBody(inner: string, rawTagName: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  const isWrapper = WRAPPER_TOOLS.has(rawTagName.toLowerCase());

  if (trimmed.startsWith("{")) {
    if (trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return true;
      } catch {
        // catch-ok: 容错轻微畸形 JSON
      }
      if (JSON_START_RE.test(trimmed)) return true;
    } else if (isWrapper && JSON_START_RE.test(trimmed)) {
      return true;
    }
  }

  if (!trimmed.startsWith("<")) return false;

  CHILD_PAIR_RE.lastIndex = 0;
  const tags: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = CHILD_PAIR_RE.exec(trimmed)) !== null) tags.push(m[1].toLowerCase());

  if (tags.length > 0) {
    if (tags.some((t) => KNOWN_PARAM_TAGS.has(t))) return true;
    if (tags.every((t) => !HTML_TAGS.has(t))) {
      CHILD_PAIR_RE.lastIndex = 0;
      if (!trimmed.replace(CHILD_PAIR_RE, "").trim()) return true;
    }
  }

  const lead = LEADING_CHILD_RE.exec(trimmed);
  return Boolean(lead && KNOWN_PARAM_TAGS.has(lead[1].toLowerCase()));
}

function shouldStripUnclosed(
  rawTagName: string,
  malformed: boolean,
  tail: string,
  atLineStart: boolean,
  streaming: boolean,
  dynamicLower: ReadonlySet<string>
): boolean {
  if (malformed) return MALFORMED_TAIL_RE.test(tail);
  const trimmed = tail.trim();
  if (trimmed) {
    if (JSON_START_RE.test(trimmed)) return true;
    const lead = LEADING_CHILD_RE.exec(trimmed);
    if (lead && KNOWN_PARAM_TAGS.has(lead[1].toLowerCase())) return true;
    if (trimmed.startsWith("<")) {
      CHILD_PAIR_RE.lastIndex = 0;
      const first = CHILD_PAIR_RE.exec(trimmed);
      if (first && first.index === 0 && !HTML_TAGS.has(first[1].toLowerCase())) return true;
    }
  }
  const low = rawTagName.toLowerCase();
  return (
    streaming &&
    atLineStart &&
    (low.includes("_") || WRAPPER_TOOLS.has(low) || dynamicLower.has(low)) &&
    STREAM_PARTIAL_CHILD_RE.test(tail)
  );
}

function isLineStartBefore(text: string, idx: number): boolean {
  for (let c = idx - 1; c >= 0; c -= 1) {
    if (text[c] === "\n") return true;
    if (text[c] !== " " && text[c] !== "\t") return false;
  }
  return true;
}

function pushChunk(chunks: OutputChunk[], kind: "code" | "text", piece: string): void {
  if (!piece) return;
  const last = chunks[chunks.length - 1];
  if (last && last.kind === kind) last.text += piece;
  else chunks.push({ kind, text: piece });
}

/**
 * 清洗助手消息正文中偶发泄露的畸形伪工具 XML 块（仅展示层兜底，不影响原始数据与 Trace）。
 */
export function sanitizeLeakedToolCallXml(
  text: string,
  options?: SanitizeLeakedToolCallXmlOptions
): string {
  if (typeof text !== "string" || !text || !text.includes("<")) {
    return typeof text === "string" ? text : "";
  }

  const streaming = Boolean(options?.streaming);
  const exact = new Set<string>(KNOWN_TOOL_SET);
  const lower = new Set<string>(KNOWN_TOOL_SET);
  const dynamicLower = new Set<string>();
  if (Array.isArray(options?.toolNames)) {
    for (const raw of options.toolNames) {
      if (typeof raw !== "string") continue;
      const clean = raw.trim();
      const low = clean.toLowerCase();
      if (clean && VALID_TOOL_NAME_RE.test(clean) && !HTML_TAGS.has(low)) {
        exact.add(clean);
        lower.add(low);
        dynamicLower.add(low);
      }
    }
  }

  const isAllowed = (tag: string) =>
    exact.has(tag) || (!PASCAL_SINGLE_WORD_RE.test(tag) && lower.has(tag.toLowerCase()));

  const ranges = findProtectedCodeRanges(text, streaming);
  const chunks: OutputChunk[] = [];
  let rIdx = 0;
  let i = 0;
  let textStart = 0;
  let changed = false;

  while (i < text.length) {
    while (rIdx < ranges.length && ranges[rIdx].end <= i) rIdx += 1;
    const curRange = rIdx < ranges.length ? ranges[rIdx] : null;
    if (curRange && i === curRange.start) {
      pushChunk(chunks, "text", text.slice(textStart, i));
      pushChunk(chunks, "code", text.slice(curRange.start, curRange.end));
      i = curRange.end;
      textStart = i;
      continue;
    }

    const stop = curRange ? curRange.start : text.length;
    const lt = text.indexOf("<", i);
    if (lt === -1 || lt >= stop) {
      i = stop;
      continue;
    }

    const slice = text.slice(lt);
    const open = OPEN_TAG_RE.exec(slice);
    if (open) {
      const rawTag = open[1];
      const malformed = Boolean(open[2]);
      const selfClose = Boolean(open[3]);
      const attrs = open[4] ?? "";
      const openEnd = lt + open[0].length;
      const low = rawTag.toLowerCase();
      const attrsOk =
        malformed || !attrs.trim() || (WRAPPER_TOOLS.has(low) && WRAPPER_NAME_ATTR_RE.test(attrs));

      if (attrsOk && isAllowed(rawTag)) {
        if (malformed && selfClose) {
          pushChunk(chunks, "text", text.slice(textStart, lt));
          changed = true;
          i = openEnd;
          textStart = i;
          continue;
        }

        const closeRe = new RegExp(`</${escapeRegex(rawTag)}["']?\\s*>`, "gi");
        closeRe.lastIndex = openEnd;
        let closing: { start: number; end: number } | null = null;
        let cm: RegExpExecArray | null;
        while ((cm = closeRe.exec(text)) !== null) {
          if (!isProtected(cm.index, ranges)) {
            closing = { start: cm.index, end: cm.index + cm[0].length };
            break;
          }
        }

        if (closing) {
          const inner = text.slice(openEnd, closing.start);
          const bridgesFence = hasFenceInSpan(openEnd, closing.start, ranges);
          const strip = malformed
            ? !bridgesFence || /^\s*(?:<[a-zA-Z_]|\{)/.test(inner)
            : (!bridgesFence || /^\s*<[a-zA-Z_]/.test(inner)) &&
              looksLikeToolPayloadBody(inner, rawTag);
          if (strip) {
            pushChunk(chunks, "text", text.slice(textStart, lt));
            changed = true;
            i = closing.end;
            textStart = i;
            continue;
          }
        } else {
          const tail = text.slice(openEnd);
          const leadChild = LEADING_CHILD_RE.exec(tail);
          const hasTrailFence = hasFenceInSpan(openEnd, text.length, ranges);
          if (
            (!hasTrailFence || Boolean(leadChild && KNOWN_PARAM_TAGS.has(leadChild[1].toLowerCase()))) &&
            shouldStripUnclosed(
              rawTag,
              malformed,
              tail,
              isLineStartBefore(text, lt),
              streaming,
              dynamicLower
            )
          ) {
            pushChunk(chunks, "text", text.slice(textStart, lt));
            changed = true;
            i = text.length;
            textStart = i;
            break;
          }
        }
      }
      i = lt + 1;
      continue;
    }

    if (!curRange) {
      const mEof = INCOMPLETE_MALFORMED_EOF_RE.exec(slice);
      if (mEof && isAllowed(mEof[1])) {
        pushChunk(chunks, "text", text.slice(textStart, lt));
        changed = true;
        textStart = text.length;
        break;
      }
      if (streaming && isLineStartBefore(text, lt)) {
        const sEof = INCOMPLETE_STREAM_EOF_RE.exec(slice);
        if (sEof && isAllowed(sEof[1])) {
          const low = sEof[1].toLowerCase();
          if (low.includes("_") || WRAPPER_TOOLS.has(low) || dynamicLower.has(low)) {
            pushChunk(chunks, "text", text.slice(textStart, lt));
            changed = true;
            textStart = text.length;
            break;
          }
        }
      }
    }

    i = lt + 1;
  }

  if (!changed) return text;
  pushChunk(chunks, "text", text.slice(textStart));

  for (const chunk of chunks) {
    if (chunk.kind === "text") {
      chunk.text = chunk.text.replace(/\r?\n(?:[ \t]*\r?\n){2,}/g, "\n\n");
    }
  }
  while (chunks.length > 0 && chunks[0].kind === "text") {
    chunks[0].text = chunks[0].text.replace(/^\s+/, "");
    if (!chunks[0].text) chunks.shift();
    else break;
  }
  while (chunks.length > 0 && chunks[chunks.length - 1].kind === "text") {
    const last = chunks[chunks.length - 1];
    last.text = last.text.replace(/\s+$/, "");
    if (!last.text) chunks.pop();
    else break;
  }
  return chunks.map((c) => c.text).join("");
}

/** 面向单条助手消息的渲染清洗便捷封装 */
export function sanitizeAssistantMessageText(
  message: {
    readonly text: string;
    readonly tools?: readonly { readonly name: string }[];
    readonly streaming?: boolean;
  },
  extraToolNames?: readonly string[]
): string {
  if (!message.text) return "";
  const msgTools = message.tools?.map((tool) => tool.name);
  const toolNames = extraToolNames
    ? msgTools
      ? [...extraToolNames, ...msgTools]
      : extraToolNames
    : msgTools;
  return sanitizeLeakedToolCallXml(message.text, {
    toolNames,
    streaming: Boolean(message.streaming)
  });
}

/** 面向聚合助手回合的最终正文与复制文本清洗封装 */
export function sanitizeAssistantTurnTexts(turnGroup: {
  readonly messages: readonly { readonly tools?: readonly { readonly name: string }[] }[];
  readonly finalMessage: { readonly text: string; readonly streaming?: boolean } | null;
  readonly lastMessage: { readonly text: string; readonly streaming?: boolean };
  readonly hasProcess: boolean;
  readonly isActive: boolean;
}): { finalDisplayText: string; copyText: string } {
  const toolNames = turnGroup.messages.flatMap((m) => m.tools?.map((t) => t.name) ?? []);
  const finalDisplayText = turnGroup.finalMessage?.text
    ? sanitizeLeakedToolCallXml(turnGroup.finalMessage.text, {
        toolNames,
        streaming: Boolean(turnGroup.finalMessage.streaming || turnGroup.isActive)
      })
    : "";
  const copyText = turnGroup.finalMessage
    ? finalDisplayText
    : !turnGroup.hasProcess && turnGroup.lastMessage.text
      ? sanitizeLeakedToolCallXml(turnGroup.lastMessage.text, {
          toolNames,
          streaming: Boolean(turnGroup.lastMessage.streaming || turnGroup.isActive)
        })
      : "";
  return { finalDisplayText, copyText };
}
