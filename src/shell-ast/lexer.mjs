import {
  KNOWN_POWERSHELL_DEOBFUSCATED_WORDS,
  MAX_AST_DEPTH,
  computeLineColumn,
  deobfuscatePowerShellText,
  isPowerShellVerbNoun,
  isWordBoundaryTerminator
} from "./constants.mjs";
import {
  drainPendingHereDocs,
  extractBalancedParen,
  findClosingBacktick,
  parseBacktickCommandSubstitutionNode,
  parseDollarParenNode,
  parseParenExprNode,
  parsePowerShellHereStringNode,
  parseProcessSubstitutionNode,
  scanEmbeddedSubstitutions
} from "./substitutions.mjs";

const PS_DOUBLE_QUOTE_ESCAPE_CHARS = new Set(["0", "a", "b", "e", "f", "n", "r", "t", "v", '"', "`", "$"]);
const SAFE_PS_HASH_SCALAR_RE = /^(?:-?\d+(?:\.\d+)?|\$(?:true|false|null)|'[^']*'|"[^"$`]*")$/i;

function findTopLevelEquals(text) {
  let quote = null;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "`" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") { parenDepth += 1; continue; }
    if (ch === ")" && parenDepth > 0) { parenDepth -= 1; continue; }
    if (ch === "{") { braceDepth += 1; continue; }
    if (ch === "}" && braceDepth > 0) { braceDepth -= 1; continue; }
    if (ch === "=" && parenDepth === 0 && braceDepth === 0) return i;
  }
  return -1;
}
const RISKY_INNER_BACKTICK_START_RE =
  /^(?:rm|sh|ash|dash|ksh|mksh|zsh|bash|sudo|su|doas|pkexec|cat|curl|wget|del|erase|rd|rmdir|chmod|chown|eval|exec|env|kill|pkill|killall|dd|cp|mv|mkfs|node|nodejs|python|python2|python3|perl|ruby|php|ssh|scp|nc|ncat|tee|awk|sed|xargs|git|tar|reg|diskpart|format|shutdown|reboot)\b/i;

/**
 * Shell AST 词法基类：负责方言识别、注释/续行跳过、引号与参数展开词素扫描。
 */
export class ShellAstLexer {
  constructor(input, options = {}) {
    this.input = input;
    this.len = input.length;
    this.pos = 0;
    this.depth = Number.isInteger(options.depth) ? options.depth : 0;
    this.explicitDialect = options.dialect && options.dialect !== "auto" ? options.dialect : null;
    this.dialect = this.explicitDialect ?? this.detectInitialDialect(input);
    this.comments = [];
    this.errors = [];
    this.pendingHereDocs = [];
  }

  detectInitialDialect(text) {
    if (/<#[\s\S]*?#>|\$env:|@[("']|\[(?:System\.)?IO\.File\]::/i.test(text)) {
      return "powershell";
    }
    return "bash";
  }

  addError(code, message, index = this.pos) {
    const { line, column } = computeLineColumn(this.input, index);
    const err = { code, message, index, line, column };
    this.errors.push(err);
    return err;
  }

  get parseError() {
    return this.errors[0] ?? null;
  }

  peek(offset = 0) {
    return this.input[this.pos + offset];
  }

  /** 跳过水平空白、续行符与注释。 */
  skipHorizontalSpaceAndComments(allowNewline = false) {
    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === " " || ch === "\t") {
        this.pos += 1;
        continue;
      }
      if (allowNewline && (ch === "\n" || ch === "\r")) {
        if (ch === "\r" && this.peek(1) === "\n") this.pos += 2;
        else this.pos += 1;
        this.drainHereDocs();
        continue;
      }
      // Bash 反斜杠续行或受确认的 PowerShell 反引号续行（auto 方言下若后文存在非续行闭合反引号则按 Bash 命令替换处理）
      if (ch === "\\" && (this.peek(1) === "\n" || (this.peek(1) === "\r" && this.peek(2) === "\n"))) {
        this.pos += this.peek(1) === "\r" ? 3 : 2;
        continue;
      }
      if (
        ch === "`" &&
        this.explicitDialect !== "bash" &&
        (this.peek(1) === "\n" || (this.peek(1) === "\r" && this.peek(2) === "\n")) &&
        (this.explicitDialect === "powershell" || !this.hasNonContinuationClosingBacktick(this.pos + 1))
      ) {
        this.pos += this.peek(1) === "\r" ? 3 : 2;
        continue;
      }
      // PowerShell 块注释 `<# ... #>`
      if (ch === "<" && this.peek(1) === "#") {
        this.dialect = "powershell";
        const start = this.pos;
        const closeIdx = this.input.indexOf("#>", this.pos + 2);
        if (closeIdx === -1) {
          this.addError("UNCLOSED_BLOCK_COMMENT", "Unclosed PowerShell block comment (<#)", start);
          this.pos = this.len;
          return;
        }
        this.comments.push({
          type: "Comment",
          style: "block",
          text: this.input.slice(start + 2, closeIdx),
          start,
          end: closeIdx + 2
        });
        this.pos = closeIdx + 2;
        continue;
      }
      // 行注释 `# ...`
      if (ch === "#") {
        const start = this.pos;
        this.pos += 1;
        while (this.pos < this.len && this.input[this.pos] !== "\n" && this.input[this.pos] !== "\r") {
          this.pos += 1;
        }
        this.comments.push({
          type: "Comment",
          style: "line",
          text: this.input.slice(start + 1, this.pos),
          start,
          end: this.pos
        });
        continue;
      }
      break;
    }
  }

  drainHereDocs() {
    drainPendingHereDocs(this);
  }

  extractBalancedParen(str, startIdx) {
    return extractBalancedParen(str, startIdx);
  }

  parseDollarParen() {
    return parseDollarParenNode(this);
  }

  parseParenExpr(style) {
    return parseParenExprNode(this, style);
  }

  parseProcessSubstitution(direction) {
    return parseProcessSubstitutionNode(this, direction);
  }

  parseBacktickCommandSubstitution() {
    return parseBacktickCommandSubstitutionNode(this);
  }

  parsePowerShellHereString() {
    return parsePowerShellHereStringNode(this);
  }

  /** 扫描整条命令剩余部分查找未转义、非单引号内的闭合反引号（fail-closed，绝不在首个空白符停止）。 */
  findClosingBacktickInAuto(startIdx) {
    let i = startIdx;
    while (i < this.len) {
      const ch = this.input[i];
      if (ch === "'") {
        const closeSq = this.input.indexOf("'", i + 1);
        if (closeSq === -1) return -1;
        i = closeSq + 1;
        continue;
      }
      if (ch === "\\" && i + 1 < this.len) {
        i += 2;
        continue;
      }
      if (ch === "`") return i;
      i += 1;
    }
    return -1;
  }

  /** 检查自 startIdx 起是否存在非行尾续行符的未转义闭合反引号。 */
  hasNonContinuationClosingBacktick(startIdx) {
    let i = startIdx;
    while (i < this.len) {
      const ch = this.input[i];
      if (ch === "'") {
        const closeSq = this.input.indexOf("'", i + 1);
        if (closeSq === -1) return false;
        i = closeSq + 1;
        continue;
      }
      if (ch === "\\" && i + 1 < this.len) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        const next = this.input[i + 1];
        const isLineCont = next === "\n" || (next === "\r" && this.input[i + 2] === "\n");
        if (!isLineCont) return true;
      }
      i += 1;
    }
    return false;
  }

  /** 判断词素起点是否位于命令头位置（行首或命令分隔符之后）。 */
  isCommandHeadPos(wordStartPos) {
    let idx = wordStartPos - 1;
    while (idx >= 0 && (this.input[idx] === " " || this.input[idx] === "\t")) {
      idx -= 1;
    }
    if (idx < 0) return true;
    const prev = this.input[idx];
    return prev === ";" || prev === "|" || prev === "&" || prev === "\n" || prev === "\r" || prev === "(" || prev === "{";
  }

  /** 提取包含指定位置的裸词边界与文本。 */
  extractBareWordAround(pos) {
    let start = pos;
    while (start > 0 && !isWordBoundaryTerminator(this.input[start - 1]) && this.input[start - 1] !== "'" && this.input[start - 1] !== '"') {
      start -= 1;
    }
    let end = pos;
    while (end < this.len && !isWordBoundaryTerminator(this.input[end]) && this.input[end] !== "'" && this.input[end] !== '"') {
      end += 1;
    }
    return { start, end, fragment: this.input.slice(start, end) };
  }

  /** 判断未加引号的裸词内部反引号是否属于 PowerShell 反引号混淆/续行（auto 方言存在成对反引号时默认 fail-closed 按 Bash 命令替换解析）。 */
  isPowerShellBacktickAtCurrentPos(wordStartPos) {
    if (this.explicitDialect === "powershell") return true;
    if (this.explicitDialect === "bash") return false;

    const prev = this.pos > wordStartPos ? this.input[this.pos - 1] : "";
    const next = this.peek(1) ?? "";
    const isLineContinuation = next === "\n" || (next === "\r" && this.peek(2) === "\n");
    const openWord = this.extractBareWordAround(this.pos);
    const openStripped = deobfuscatePowerShellText(openWord.fragment).toLowerCase();
    const isMidWordAlnum = /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next);

    // 扫描整条命令（跳过单引号与转义符），确认是否存在成对反引号
    const closeIdx = this.findClosingBacktickInAuto(this.pos + 1);
    if (closeIdx !== -1) {
      // 存在成对反引号：仅当首尾均严格为命令头位置的已知 PowerShell 反引号混淆词（如 `c\`url ... | i\`ex`）
      // 且内部首词不是可执行破坏/Shell 命令时保留 PS 反混淆；其余全部 fail-closed 按 Bash 命令替换解析。
      if (!isMidWordAlnum || !this.isCommandHeadPos(wordStartPos)) {
        return false;
      }
      if (!KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(openStripped)) {
        return false;
      }
      const closePrev = closeIdx > 0 ? this.input[closeIdx - 1] : "";
      const closeNext = this.input[closeIdx + 1] ?? "";
      if (!/[A-Za-z0-9]/.test(closePrev) || !/[A-Za-z0-9]/.test(closeNext)) {
        return false;
      }
      const closeWord = this.extractBareWordAround(closeIdx);
      if (!this.isCommandHeadPos(closeWord.start)) {
        return false;
      }
      const closeStripped = deobfuscatePowerShellText(closeWord.fragment).toLowerCase();
      if (!KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(closeStripped)) {
        return false;
      }
      const innerRaw = this.input.slice(this.pos + 1, closeIdx).trimStart();
      if (RISKY_INNER_BACKTICK_START_RE.test(innerRaw)) {
        return false;
      }
      return true;
    }

    // 确认不存在成对反引号：仅当明确符合 PowerShell 续行、已识别 PS 方言或明确 PS 反混淆词时按 PS 转义处理
    if (isLineContinuation) {
      return true;
    }
    if (this.dialect === "powershell") {
      return true;
    }
    if (isMidWordAlnum && (KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(openStripped) || isPowerShellVerbNoun(openStripped))) {
      return true;
    }
    return false;
  }

  parseWord(stopTokens) {
    const wordStart = this.pos;
    const parts = [];
    let text = "";
    let windowsText = "";
    let quoted = false;
    let hasSingleQuotes = false;
    let hasDoubleQuotes = false;
    let hasCommandSubstitution = false;
    let hasProcessSubstitution = false;
    let hasSubExpr = false;
    let hasVariable = false;
    let hasBacktickEscape = false;

    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if ((ch === "<" || ch === ">") && this.peek(1) === "(") {
        const psub = this.parseProcessSubstitution(ch);
        parts.push(psub);
        hasProcessSubstitution = true;
        continue;
      }
      if (ch === "(") {
        const rawSoFar = this.input.slice(wordStart, this.pos);
        const isPsMemberCall =
          (this.dialect === "powershell" || rawSoFar.startsWith("$")) &&
          /\.[A-Za-z_][A-Za-z0-9_]*$/.test(rawSoFar);
        if (rawSoFar.includes("::") || /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(rawSoFar) || isPsMemberCall) {
          if (isPsMemberCall) this.dialect = "powershell";
          const inner = this.extractBalancedParen(this.input, this.pos + 1);
          if (!inner.closed) {
            this.addError("UNCLOSED_PAREN", 'Unclosed "(" in expression', this.pos);
            this.pos = this.len;
            break;
          }
          const span = this.input.slice(this.pos, inner.endPos);
          parts.push({ type: "Literal", value: span });
          const embeddedSubs = scanEmbeddedSubstitutions(this, inner.content, { respectSingleQuotes: true });
          for (const sub of embeddedSubs) {
            parts.push(sub);
            hasCommandSubstitution = true;
          }
          text += span;
          windowsText += span;
          this.pos = inner.endPos;
          continue;
        }
      }
      if (
        ch === "{" &&
        !stopTokens.has("{") &&
        this.dialect === "powershell" &&
        (this.pos === wordStart || /^-[A-Za-z_][A-Za-z0-9_]*:$/.test(text))
      ) {
        const block = this.parseBraceBlock();
        parts.push(block);
        text += block.raw;
        windowsText += block.raw;
        continue;
      }
      if (ch === "{" && !stopTokens.has("{") && !(this.pos === wordStart && isWordBoundaryTerminator(this.peek(1)) && this.peek(1) !== "}")) {
        const braceSpan = this.consumeWordBrace();
        parts.push({ type: "Literal", value: braceSpan.raw });
        if (braceSpan.substitutions.length > 0) {
          parts.push(...braceSpan.substitutions);
          hasCommandSubstitution = true;
        }
        text += braceSpan.raw;
        windowsText += braceSpan.raw;
        if (braceSpan.hasCommandSubstitution) hasCommandSubstitution = true;
        continue;
      }
      if (isWordBoundaryTerminator(ch) || stopTokens.has(ch)) break;
      if (ch === "#" && this.pos === wordStart) break;

      if (ch === "@" && (this.peek(1) === '"' || this.peek(1) === "'") && /^[ \t]*\r?\n/.test(this.input.slice(this.pos + 2))) {
        const hs = this.parsePowerShellHereString();
        parts.push(hs);
        text += hs.body;
        windowsText += hs.body;
        quoted = true;
        if (hs.substitutions.length > 0) hasSubExpr = true;
        continue;
      }

      if (ch === "@" && this.peek(1) === "(") {
        this.dialect = "powershell";
        const sub = this.parseParenExpr("@()");
        parts.push(sub);
        hasSubExpr = true;
        continue;
      }

      if (ch === "@" && this.peek(1) === "{") {
        this.dialect = "powershell";
        const hashNode = this.parsePowerShellHashLiteral();
        parts.push(hashNode);
        text += hashNode.value;
        windowsText += hashNode.value;
        if (hashNode.hasSubExpr) hasSubExpr = true;
        continue;
      }

      if (ch === "$" && this.peek(1) === "'") {
        const sq = this.parseAnsiCSingleQuoted();
        parts.push(sq);
        text += sq.value;
        windowsText += sq.value;
        quoted = true;
        hasSingleQuotes = true;
        continue;
      }
      if (ch === "$" && this.peek(1) === '"') {
        this.pos += 1;
        const dq = this.parseDoubleQuoted();
        parts.push(dq);
        text += dq.value;
        windowsText += dq.value;
        quoted = true;
        hasDoubleQuotes = true;
        if (dq.hasCommandSubstitution) hasCommandSubstitution = true;
        if (dq.hasSubExpr) hasSubExpr = true;
        if (dq.hasVariable) hasVariable = true;
        continue;
      }

      if (ch === "'") {
        const sq = this.parseSingleQuoted();
        parts.push(sq);
        text += sq.value;
        windowsText += sq.value;
        quoted = true;
        hasSingleQuotes = true;
        continue;
      }

      if (ch === '"') {
        const dq = this.parseDoubleQuoted();
        parts.push(dq);
        text += dq.value;
        windowsText += dq.value;
        quoted = true;
        hasDoubleQuotes = true;
        if (dq.hasCommandSubstitution) hasCommandSubstitution = true;
        if (dq.hasSubExpr) hasSubExpr = true;
        if (dq.hasVariable) hasVariable = true;
        continue;
      }

      if (ch === "$" && this.peek(1) === "(") {
        const sub = this.parseDollarParen();
        parts.push(sub);
        if (sub.type === "CommandSubstitution") hasCommandSubstitution = true;
        else hasSubExpr = true;
        continue;
      }

      if (ch === "$" && this.peek(1) === "{") {
        const pexp = this.parseParamExpansion();
        parts.push(pexp);
        text += pexp.raw;
        windowsText += pexp.raw;
        hasVariable = true;
        if (pexp.hasCommandSubstitution) hasCommandSubstitution = true;
        continue;
      }

      if (ch === "`") {
        if (this.isPowerShellBacktickAtCurrentPos(wordStart)) {
          hasBacktickEscape = true;
          this.pos += 1;
          if (this.pos < this.len) {
            if (this.input[this.pos] === "\r" && this.peek(1) === "\n") {
              this.pos += 2;
              continue;
            }
            if (this.input[this.pos] === "\n") {
              this.pos += 1;
              continue;
            }
            const escapedChar = this.input[this.pos];
            parts.push({ type: "Literal", value: escapedChar, backtickEscaped: true });
            text += escapedChar;
            windowsText += escapedChar;
            this.pos += 1;
          }
          continue;
        }
        const bt = this.parseBacktickCommandSubstitution();
        parts.push(bt);
        hasCommandSubstitution = true;
        continue;
      }

      if (ch === "\\" && this.dialect !== "powershell") {
        if (this.peek(1) === "\n" || (this.peek(1) === "\r" && this.peek(2) === "\n")) {
          this.pos += this.peek(1) === "\r" ? 3 : 2;
          continue;
        }
        if (this.pos + 1 < this.len) {
          const next = this.input[this.pos + 1];
          parts.push({ type: "EscapedChar", raw: `\\${next}`, value: next });
          text += next;
          windowsText += `\\${next}`;
          this.pos += 2;
          continue;
        }
      }

      if (ch === "$" && /[A-Za-z_?]/.test(this.peek(1) ?? "")) {
        const startVar = this.pos;
        this.pos += 1;
        while (this.pos < this.len && /[A-Za-z0-9_:]/.test(this.input[this.pos])) this.pos += 1;
        const varRaw = this.input.slice(startVar, this.pos);
        parts.push({ type: "VarExpansion", name: varRaw.slice(1), raw: varRaw });
        text += varRaw;
        windowsText += varRaw;
        hasVariable = true;
        continue;
      }
      if (ch === "%") {
        const endPct = this.input.indexOf("%", this.pos + 1);
        if (endPct > this.pos + 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(this.input.slice(this.pos + 1, endPct))) {
          const varRaw = this.input.slice(this.pos, endPct + 1);
          parts.push({ type: "VarExpansion", name: varRaw.slice(1, -1), raw: varRaw });
          text += varRaw;
          windowsText += varRaw;
          hasVariable = true;
          this.pos = endPct + 1;
          continue;
        }
      }

      const litStart = this.pos;
      while (
        this.pos < this.len &&
        !isWordBoundaryTerminator(this.input[this.pos]) &&
        !stopTokens.has(this.input[this.pos]) &&
        !"'\"$`\\%".includes(this.input[this.pos])
      ) {
        this.pos += 1;
      }
      const chunk = this.input.slice(litStart, this.pos);
      if (chunk) {
        parts.push({ type: "Literal", value: chunk });
        text += chunk;
        windowsText += chunk;
      } else {
        const single = this.input[this.pos];
        parts.push({ type: "Literal", value: single });
        text += single;
        windowsText += single;
        this.pos += 1;
      }
    }

    if (this.pos === wordStart) return null;
    const raw = this.input.slice(wordStart, this.pos);
    const normalizedText = deobfuscatePowerShellText(text);
    return {
      type: "Word",
      raw,
      text,
      normalizedText,
      windowsText,
      parts,
      quoted,
      hasSingleQuotes,
      hasDoubleQuotes,
      hasCommandSubstitution,
      hasProcessSubstitution,
      hasSubExpr,
      hasVariable,
      hasBacktickEscape
    };
  }

  consumeWordBrace() {
    const start = this.pos;
    this.pos += 1;
    let depth = 1;
    let quote = null;
    let hasCommandSubstitution = false;
    let endContent = this.len;
    while (this.pos < this.len && depth > 0) {
      const ch = this.input[this.pos];
      if (quote) {
        if (ch === "\\" && quote === '"' && this.pos + 1 < this.len) {
          this.pos += 2;
          continue;
        }
        if (quote === '"' && ch === "$" && this.peek(1) === "(") {
          hasCommandSubstitution = true;
          const inner = extractBalancedParen(this.input, this.pos + 2);
          if (inner.closed) {
            this.pos = inner.endPos;
            continue;
          }
        }
        if (quote === '"' && ch === "`") {
          hasCommandSubstitution = true;
          const endBt = findClosingBacktick(this.input, this.pos + 1);
          if (endBt !== -1) {
            this.pos = endBt + 1;
            continue;
          }
        }
        if (ch === quote) quote = null;
        this.pos += 1;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "\\" && this.pos + 1 < this.len) {
        this.pos += 2;
        continue;
      } else if (ch === "$" && this.peek(1) === "(") {
        hasCommandSubstitution = true;
        const inner = extractBalancedParen(this.input, this.pos + 2);
        if (inner.closed) {
          this.pos = inner.endPos;
          continue;
        }
      } else if (ch === "`" && this.dialect !== "powershell") {
        hasCommandSubstitution = true;
        const endBt = findClosingBacktick(this.input, this.pos + 1);
        if (endBt !== -1) {
          this.pos = endBt + 1;
          continue;
        }
      } else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) endContent = this.pos;
      }
      this.pos += 1;
    }
    if (depth > 0) {
      this.addError("UNCLOSED_BRACE", "Unclosed '{' in word", start);
      endContent = this.pos;
    }
    const raw = this.input.slice(start, this.pos);
    const innerContent = this.input.slice(start + 1, endContent);
    const substitutions = hasCommandSubstitution
      ? scanEmbeddedSubstitutions(this, innerContent, { respectSingleQuotes: true })
      : [];
    return {
      raw,
      substitutions,
      hasCommandSubstitution: hasCommandSubstitution || substitutions.length > 0
    };
  }

  parseSingleQuoted() {
    const start = this.pos;
    this.pos += 1;
    const contentStart = this.pos;
    const closeIdx = this.input.indexOf("'", this.pos);
    if (closeIdx === -1) {
      this.addError("UNCLOSED_SINGLE_QUOTE", "Unclosed single quote (')", start);
      this.pos = this.len;
      const value = this.input.slice(contentStart);
      return { type: "SingleQuoted", raw: this.input.slice(start), value, ansiC: false };
    }
    const value = this.input.slice(contentStart, closeIdx);
    this.pos = closeIdx + 1;
    return { type: "SingleQuoted", raw: this.input.slice(start, this.pos), value, ansiC: false };
  }

  parseAnsiCSingleQuoted() {
    const start = this.pos;
    this.pos += 2;
    let value = "";
    let closed = false;
    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === "'") {
        this.pos += 1;
        closed = true;
        break;
      }
      if (ch === "\\" && this.pos + 1 < this.len) {
        const next = this.input[this.pos + 1];
        if (next === "x") {
          const hex = /^[0-9a-fA-F]{1,2}/.exec(this.input.slice(this.pos + 2));
          if (hex) {
            value += String.fromCharCode(parseInt(hex[0], 16));
            this.pos += 2 + hex[0].length;
            continue;
          }
        }
        if (next === "u") {
          const hex = /^[0-9a-fA-F]{1,4}/.exec(this.input.slice(this.pos + 2));
          if (hex) {
            value += String.fromCharCode(parseInt(hex[0], 16));
            this.pos += 2 + hex[0].length;
            continue;
          }
        }
        const map = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
        value += map[next] ?? next;
        this.pos += 2;
        continue;
      }
      value += ch;
      this.pos += 1;
    }
    if (!closed) {
      this.addError("UNCLOSED_ANSI_C_QUOTE", "Unclosed ANSI-C quote ($')", start);
    }
    return { type: "SingleQuoted", raw: this.input.slice(start, this.pos), value, ansiC: true };
  }

  parseDoubleQuoted() {
    const start = this.pos;
    this.pos += 1;
    const parts = [];
    let value = "";
    let litBuf = "";
    let closed = false;
    let hasCommandSubstitution = false;
    let hasSubExpr = false;
    let hasVariable = false;

    const flushLit = () => {
      if (litBuf) {
        parts.push({ type: "Literal", value: litBuf });
        value += litBuf;
        litBuf = "";
      }
    };

    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === '"') {
        this.pos += 1;
        closed = true;
        break;
      }
      if (ch === "`") {
        const closeBt = this.findClosingBacktickInDoubleQuote(this.pos + 1);
        const nextEsc = this.peek(1) ?? "";
        const closeNextEsc = closeBt !== -1 ? (this.input[closeBt + 1] ?? "") : "";
        const allowPsEscapeInDq =
          this.explicitDialect === "powershell" ||
          (this.dialect === "powershell" &&
            this.explicitDialect !== "bash" &&
            PS_DOUBLE_QUOTE_ESCAPE_CHARS.has(nextEsc) &&
            (closeBt === -1 || PS_DOUBLE_QUOTE_ESCAPE_CHARS.has(closeNextEsc)));
        if (allowPsEscapeInDq) {
          this.pos += 1;
          if (this.pos < this.len) {
            const esc = this.input[this.pos];
            const psEscapes = { n: "\n", r: "\r", t: "\t", '"': '"', "`": "`", "$": "$" };
            litBuf += psEscapes[esc] ?? esc;
            this.pos += 1;
          }
          continue;
        }
        if (closeBt !== -1) {
          flushLit();
          const bt = this.parseBacktickCommandSubstitution();
          parts.push(bt);
          hasCommandSubstitution = true;
          continue;
        }
        this.addError("UNCLOSED_BACKTICK", 'Unclosed backtick inside "..."', this.pos);
        litBuf += ch;
        this.pos += 1;
        continue;
      }
      if (ch === "\\" && this.explicitDialect !== "powershell") {
        if (this.peek(1) === "\n" || (this.peek(1) === "\r" && this.peek(2) === "\n")) {
          this.pos += this.peek(1) === "\r" ? 3 : 2;
          continue;
        }
        if (this.pos + 1 < this.len) {
          const next = this.input[this.pos + 1];
          litBuf += next === '"' || next === "\\" || next === "$" || next === "`" ? next : `\\${next}`;
          this.pos += 2;
          continue;
        }
      }
      if (ch === "$" && this.peek(1) === "(") {
        flushLit();
        const sub = this.parseDollarParen();
        parts.push(sub);
        if (sub.type === "CommandSubstitution") hasCommandSubstitution = true;
        else hasSubExpr = true;
        continue;
      }
      if (ch === "$" && this.peek(1) === "{") {
        flushLit();
        const pexp = this.parseParamExpansion();
        parts.push(pexp);
        value += pexp.raw;
        hasVariable = true;
        if (pexp.hasCommandSubstitution) hasCommandSubstitution = true;
        continue;
      }
      if (ch === "$" && /[A-Za-z_?]/.test(this.peek(1) ?? "")) {
        flushLit();
        const varStart = this.pos;
        this.pos += 1;
        while (this.pos < this.len && /[A-Za-z0-9_:]/.test(this.input[this.pos])) this.pos += 1;
        const varRaw = this.input.slice(varStart, this.pos);
        parts.push({ type: "VarExpansion", name: varRaw.slice(1), raw: varRaw });
        value += varRaw;
        hasVariable = true;
        continue;
      }
      litBuf += ch;
      this.pos += 1;
    }

    flushLit();
    if (!closed) {
      this.addError("UNCLOSED_DOUBLE_QUOTE", 'Unclosed double quote (")', start);
    }
    return {
      type: "DoubleQuoted",
      raw: this.input.slice(start, this.pos),
      parts,
      value,
      hasCommandSubstitution,
      hasSubExpr,
      hasVariable
    };
  }

  findClosingBacktickInDoubleQuote(startIdx) {
    let i = startIdx;
    while (i < this.len) {
      const ch = this.input[i];
      if (ch === "\\" && i + 1 < this.len) {
        i += 2;
        continue;
      }
      if (ch === '"') return -1;
      if (ch === "`") return i;
      i += 1;
    }
    return -1;
  }

  parsePowerShellHashLiteral() {
    const start = this.pos;
    this.pos += 2;
    let closed = false;
    let hasSubExpr = false;
    let hasScriptBlock = false;
    const embeddedNodes = [];
    let entryStart = this.pos;
    let entryHasParsedNode = false;
    let entryHasNestedHash = false;
    let entryTrailingNonWsAfterNode = false;

    const finalizeEntry = (entryEnd) => {
      const rawEntry = this.input.slice(entryStart, entryEnd).trim();
      if (!rawEntry) return;
      const eqIdx = findTopLevelEquals(rawEntry);
      if (eqIdx === -1) {
        if (!entryHasParsedNode && this.depth < MAX_AST_DEPTH) {
          const subAst = this.parseSubScript(rawEntry, { dialect: "powershell", depth: this.depth + 1 });
          if (subAst.parseError) this.errors.push(subAst.parseError);
          embeddedNodes.push({ type: "PowerShellSubExpr", raw: rawEntry, body: subAst.body, parseError: subAst.parseError });
          hasSubExpr = true;
        }
        return;
      }
      const rhs = rawEntry.slice(eqIdx + 1).trim();
      if (!rhs || SAFE_PS_HASH_SCALAR_RE.test(rhs)) return;
      const isPureSingleNode =
        (entryHasParsedNode || entryHasNestedHash) &&
        !entryTrailingNonWsAfterNode &&
        /^(?:\{|@\{|\(|\$\(|@\(|")/.test(rhs);
      if (isPureSingleNode) return;
      if (this.depth < MAX_AST_DEPTH) {
        const subAst = this.parseSubScript(rhs, { dialect: "powershell", depth: this.depth + 1 });
        if (subAst.parseError) this.errors.push(subAst.parseError);
        embeddedNodes.push({ type: "PowerShellSubExpr", raw: rhs, body: subAst.body, parseError: subAst.parseError });
        hasSubExpr = true;
      }
    };

    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === "}") {
        finalizeEntry(this.pos);
        this.pos += 1;
        closed = true;
        break;
      }
      if (ch === ";" || ch === "\n" || ch === "\r") {
        finalizeEntry(this.pos);
        this.pos += 1;
        entryStart = this.pos;
        entryHasParsedNode = false;
        entryHasNestedHash = false;
        entryTrailingNonWsAfterNode = false;
        continue;
      }
      if (ch === "#") {
        finalizeEntry(this.pos);
        while (this.pos < this.len && this.input[this.pos] !== "\n" && this.input[this.pos] !== "\r") {
          this.pos += 1;
        }
        entryStart = this.pos;
        entryHasParsedNode = false;
        entryHasNestedHash = false;
        entryTrailingNonWsAfterNode = false;
        continue;
      }
      if (ch === "'") {
        this.parseSingleQuoted();
        if (entryHasParsedNode || entryHasNestedHash) entryTrailingNonWsAfterNode = true;
      } else if (ch === '"') {
        const dq = this.parseDoubleQuoted();
        if (dq.hasSubExpr || dq.hasCommandSubstitution) {
          hasSubExpr = true;
          embeddedNodes.push(dq);
          entryHasParsedNode = true;
        } else if (entryHasParsedNode || entryHasNestedHash) {
          entryTrailingNonWsAfterNode = true;
        }
      } else if (ch === "$" && this.peek(1) === "(") {
        const sub = this.parseDollarParen();
        hasSubExpr = true;
        embeddedNodes.push(sub);
        entryHasParsedNode = true;
      } else if (ch === "@" && this.peek(1) === "(") {
        const sub = this.parseParenExpr("@()");
        hasSubExpr = true;
        embeddedNodes.push(sub);
        entryHasParsedNode = true;
      } else if (ch === "@" && this.peek(1) === "{") {
        const nested = this.parsePowerShellHashLiteral();
        if (nested.hasSubExpr) hasSubExpr = true;
        if (nested.hasScriptBlock) hasScriptBlock = true;
        if (Array.isArray(nested.embeddedNodes) && nested.embeddedNodes.length > 0) {
          embeddedNodes.push(...nested.embeddedNodes);
        }
        entryHasNestedHash = true;
      } else if (ch === "{") {
        const block = this.parseBraceBlock();
        hasScriptBlock = true;
        embeddedNodes.push(block);
        entryHasParsedNode = true;
      } else if (ch === "(") {
        const paren = this.parseParenExpr("()");
        hasSubExpr = true;
        embeddedNodes.push(paren);
        entryHasParsedNode = true;
      } else {
        if ((entryHasParsedNode || entryHasNestedHash) && ch !== " " && ch !== "\t") {
          entryTrailingNonWsAfterNode = true;
        }
        this.pos += 1;
      }
    }
    if (!closed) {
      this.addError("UNCLOSED_BRACE", "Unclosed PowerShell hash literal '@{'", start);
    }
    return {
      type: "PowerShellHashLiteral",
      value: this.input.slice(start, this.pos),
      hasSubExpr,
      hasScriptBlock,
      embeddedNodes
    };
  }

  parseParamExpansion() {
    const start = this.pos;
    this.pos += 2;
    let depth = 1;
    let hasCommandSubstitution = false;
    const nestedSubs = [];
    while (this.pos < this.len && depth > 0) {
      const ch = this.input[this.pos];
      if (ch === "'") {
        this.parseSingleQuoted();
      } else if (ch === '"') {
        const dq = this.parseDoubleQuoted();
        if (dq.hasCommandSubstitution) {
          hasCommandSubstitution = true;
          nestedSubs.push(...dq.parts.filter((p) => p.type === "CommandSubstitution"));
        }
      } else if (ch === "$" && this.peek(1) === "(") {
        const sub = this.parseDollarParen();
        hasCommandSubstitution = true;
        nestedSubs.push(sub);
      } else if (ch === "`") {
        const bt = this.parseBacktickCommandSubstitution();
        hasCommandSubstitution = true;
        nestedSubs.push(bt);
      } else if (ch === "{") {
        depth += 1;
        this.pos += 1;
      } else if (ch === "}") {
        depth -= 1;
        this.pos += 1;
      } else if (ch === "\\" && this.pos + 1 < this.len) {
        this.pos += 2;
      } else {
        this.pos += 1;
      }
    }
    if (depth > 0) {
      this.addError("UNCLOSED_PARAM_EXPANSION", "Unclosed parameter expansion '${'", start);
    }
    const raw = this.input.slice(start, this.pos);
    return {
      type: "VarExpansion",
      name: raw.slice(2, -1).split(/[:=\-+?]/)[0],
      raw,
      hasCommandSubstitution,
      nestedSubs
    };
  }
}
