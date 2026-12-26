/**
 * Shell AST 命令替换、进程替换、HereDoc 与 PowerShell Here-String/子表达式扫描辅助。
 */

function extractBalancedDelimiters(str, startIdx, openCh, closeCh) {
  let i = startIdx;
  let depth = 1;
  let quote = null;
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < str.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    } else if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return { closed: true, content: str.slice(startIdx, i), endPos: i + 1 };
      }
    }
    i += 1;
  }
  return { closed: false, content: str.slice(startIdx), endPos: str.length };
}

export function extractBalancedParen(str, startIdx) {
  return extractBalancedDelimiters(str, startIdx, "(", ")");
}

export function extractBalancedBracket(str, startIdx) {
  return extractBalancedDelimiters(str, startIdx, "[", "]");
}

export function findClosingBacktick(str, startIdx) {
  let i = startIdx;
  while (i < str.length) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (str[i] === "`") return i;
    i += 1;
  }
  return -1;
}

function scanArithmeticOrSubshell(input, startPos) {
  let i = startPos + 3;
  let parenDepth = 2;
  let hasSub = false;
  let droppedToOne = false;
  let quote = null;
  while (i < input.length && parenDepth > 0) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        hasSub = true;
        const inner = extractBalancedParen(input, i + 2);
        if (inner.closed) {
          i = inner.endPos;
          continue;
        }
      }
      if (ch === "`") {
        hasSub = true;
        const endBt = findClosingBacktick(input, i + 1);
        if (endBt !== -1) {
          i = endBt + 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      hasSub = true;
      const endBt = findClosingBacktick(input, i + 1);
      if (endBt !== -1) {
        i = endBt + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "$" && input[i + 1] === "(") hasSub = true;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 1 && input[i + 1] !== ")") {
        droppedToOne = true;
      }
    }
    i += 1;
  }
  return { closed: parenDepth === 0, endPos: i, hasSub, droppedToOne };
}

/** 对非引用 HereDoc 或内嵌表达式文本扫描可执行 `$(...)` 与反引号命令替换。 */
export function scanEmbeddedSubstitutions(parser, text, options = {}) {
  const subs = [];
  const isPs = parser.dialect === "powershell";
  const respectSingleQuotes = Boolean(options.respectSingleQuotes);
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (respectSingleQuotes && ch === "'") {
      const closeSq = text.indexOf("'", i + 1);
      i = closeSq === -1 ? text.length : closeSq + 1;
      continue;
    }
    if (!isPs && ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (isPs && ch === "`" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      if (!isPs && text[i + 2] === "(") {
        const arith = scanArithmeticOrSubshell(text, i);
        if (!arith.droppedToOne) {
          if (arith.closed && !arith.hasSub) {
            i = arith.endPos;
            continue;
          }
          i += 3;
          continue;
        }
      }
      const inner = extractBalancedParen(text, i + 2);
      if (inner.closed) {
        const innerAst = parser.parseSubScript(inner.content, { dialect: parser.dialect, depth: parser.depth + 1 });
        if (innerAst.parseError) parser.errors.push(innerAst.parseError);
        subs.push({
          type: "CommandSubstitution",
          style: "$()",
          raw: text.slice(i, inner.endPos),
          body: innerAst.body,
          parseError: innerAst.parseError
        });
        i = inner.endPos;
        continue;
      }
      parser.addError("UNCLOSED_COMMAND_SUBSTITUTION", "Unclosed $(...) in expression", i);
      break;
    }
    if (!isPs && ch === "`") {
      const end = findClosingBacktick(text, i + 1);
      if (end !== -1) {
        const innerCode = text.slice(i + 1, end).replace(/\\([\\`$])/g, "$1");
        const innerAst = parser.parseSubScript(innerCode, { dialect: "bash", depth: parser.depth + 1 });
        if (innerAst.parseError) parser.errors.push(innerAst.parseError);
        subs.push({
          type: "CommandSubstitution",
          style: "backtick",
          raw: text.slice(i, end + 1),
          body: innerAst.body,
          parseError: innerAst.parseError
        });
        i = end + 1;
        continue;
      }
      parser.addError("UNCLOSED_BACKTICK", "Unclosed backtick in expression", i);
      break;
    }
    i += 1;
  }
  return subs;
}

/** 在换行后消费挂起的 Bash HereDoc 文档体。 */
export function drainPendingHereDocs(parser) {
  if (parser.pendingHereDocs.length === 0) return;
  while (parser.pendingHereDocs.length > 0) {
    const pending = parser.pendingHereDocs.shift();
    const bodyStart = parser.pos;
    let bodyEnd = parser.pos;
    let closed = false;
    while (parser.pos < parser.len) {
      const lineStart = parser.pos;
      while (parser.pos < parser.len && parser.input[parser.pos] !== "\n" && parser.input[parser.pos] !== "\r") {
        parser.pos += 1;
      }
      const rawLine = parser.input.slice(lineStart, parser.pos);
      const candidate = pending.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (parser.pos < parser.len) {
        if (parser.input[parser.pos] === "\r" && parser.peek(1) === "\n") parser.pos += 2;
        else parser.pos += 1;
      }
      if (candidate === pending.delimiter) {
        bodyEnd = lineStart;
        closed = true;
        break;
      }
    }
    if (!closed) {
      parser.addError(
        "UNCLOSED_HEREDOC",
        `Unterminated heredoc expecting delimiter "${pending.delimiter}"`,
        pending.start
      );
      bodyEnd = parser.len;
    }
    const bodyText = parser.input.slice(bodyStart, bodyEnd);
    const substitutions = pending.quoted ? [] : scanEmbeddedSubstitutions(parser, bodyText);
    pending.node.body = bodyText;
    pending.node.substitutions = substitutions;
  }
}

export function parsePowerShellHereStringNode(parser) {
  parser.dialect = "powershell";
  const start = parser.pos;
  const quoteChar = parser.input[parser.pos + 1];
  parser.pos += 2;
  while (parser.pos < parser.len && (parser.input[parser.pos] === " " || parser.input[parser.pos] === "\t")) parser.pos += 1;
  if (parser.input[parser.pos] === "\r" && parser.peek(1) === "\n") parser.pos += 2;
  else if (parser.input[parser.pos] === "\n") parser.pos += 1;

  const bodyStart = parser.pos;
  const closingMarker = `${quoteChar}@`;
  let bodyEnd = parser.pos;
  let closed = false;
  while (parser.pos < parser.len) {
    const lineStart = parser.pos;
    while (parser.pos < parser.len && parser.input[parser.pos] !== "\n" && parser.input[parser.pos] !== "\r") {
      parser.pos += 1;
    }
    const line = parser.input.slice(lineStart, parser.pos);
    if (parser.pos < parser.len) {
      if (parser.input[parser.pos] === "\r" && parser.peek(1) === "\n") parser.pos += 2;
      else parser.pos += 1;
    }
    if (line === closingMarker) {
      bodyEnd = lineStart;
      closed = true;
      break;
    }
  }
  if (!closed) {
    parser.addError("UNCLOSED_HEREDOC", `Unterminated PowerShell here-string (@${quoteChar})`, start);
    bodyEnd = parser.len;
  }
  const body = parser.input.slice(bodyStart, bodyEnd);
  const substitutions = quoteChar === '"' ? scanEmbeddedSubstitutions(parser, body) : [];
  return {
    type: "HereDoc",
    delimiter: closingMarker,
    stripTabs: false,
    quoted: quoteChar === "'",
    style: "powershell",
    body,
    substitutions
  };
}

export function parseDollarParenNode(parser) {
  const start = parser.pos;
  // 若 `$((expr)...)` 实为 PowerShell 括号表达式成员访问或运算符表达式，自动切换至 PowerShell 方言
  if (parser.peek(2) === "(" && parser.dialect !== "powershell") {
    const innerParen = extractBalancedParen(parser.input, parser.pos + 3);
    const tailAfterParen = innerParen.closed ? parser.input.slice(innerParen.endPos) : "";
    if (
      innerParen.closed &&
      (/^[ \t]*(?:\.[A-Za-z_]|-(?:join|split|c?replace|i?replace|c?match|i?match|notmatch|eq|ne|gt|lt|ge|le|in|notin|contains|notcontains|and|or|xor|band|bor|f)\b)/i.test(
        tailAfterParen
      ) ||
        /\$_|\b[A-Za-z]+-[A-Za-z]+\b/.test(innerParen.content))
    ) {
      parser.dialect = "powershell";
    }
  }
  // `$(( ... ))` 算术展开（若实为 `$( (cmd); cmd2 )` 则回退按命令替换解析；若内嵌替换则保留全部子替换）
  if (parser.peek(2) === "(" && parser.dialect !== "powershell") {
    const arith = scanArithmeticOrSubshell(parser.input, start);
    if (!arith.droppedToOne) {
      if (arith.closed) {
        const raw = parser.input.slice(start, arith.endPos);
        parser.pos = arith.endPos;
        if (arith.hasSub) {
          // Bash 对 `$((...))` 算术展开内部的 `$(...)` 与反引号在单/双引号内均会先执行替换
          const innerSubs = scanEmbeddedSubstitutions(parser, raw.slice(3, -2), { respectSingleQuotes: false });
          return {
            type: "CommandSubstitution",
            style: "$()",
            raw,
            body: innerSubs[0]?.body ?? null,
            substitutions: innerSubs,
            parseError: innerSubs.find((s) => s.parseError)?.parseError ?? null
          };
        }
        return { type: "Literal", value: raw };
      }
      parser.addError("UNCLOSED_PAREN", "Unclosed arithmetic expansion $((...))", start);
      parser.pos = parser.len;
      return { type: "Literal", value: parser.input.slice(start) };
    }
  }

  parser.pos += 2; // 跳过 `$(`
  const body = parser.parseList(new Set([")"]));
  parser.skipHorizontalSpaceAndComments(true);
  if (parser.input[parser.pos] !== ")") {
    parser.addError("UNCLOSED_COMMAND_SUBSTITUTION", "Unclosed command substitution '$('", start);
  } else {
    parser.pos += 1;
  }
  const raw = parser.input.slice(start, parser.pos);
  if (parser.dialect === "powershell") {
    return { type: "PowerShellSubExpr", style: "$()", raw, body, parseError: parser.parseError };
  }
  return { type: "CommandSubstitution", style: "$()", raw, body, parseError: parser.parseError };
}

export function parseParenExprNode(parser, style) {
  const start = parser.pos;
  parser.pos += style === "@()" ? 2 : 1;
  const body = parser.parseList(new Set([")"]));
  parser.skipHorizontalSpaceAndComments(true);
  if (parser.input[parser.pos] !== ")") {
    parser.addError("UNCLOSED_PAREN", `Unclosed subexpression "${style[0]}"`, start);
  } else {
    parser.pos += 1;
  }
  return { type: "PowerShellSubExpr", style, raw: parser.input.slice(start, parser.pos), body, parseError: parser.parseError };
}

export function parseProcessSubstitutionNode(parser, direction) {
  const start = parser.pos;
  parser.pos += 2; // 跳过 `<(` 或 `>(`
  const body = parser.parseList(new Set([")"]));
  parser.skipHorizontalSpaceAndComments(true);
  if (parser.input[parser.pos] !== ")") {
    parser.addError("UNCLOSED_PAREN", `Unclosed process substitution "${direction}("`, start);
  } else {
    parser.pos += 1;
  }
  return { type: "ProcessSubstitution", direction, raw: parser.input.slice(start, parser.pos), body, parseError: parser.parseError };
}

export function parseBacktickCommandSubstitutionNode(parser) {
  const start = parser.pos;
  parser.pos += 1;
  const contentStart = parser.pos;
  let inner = "";
  let closed = false;
  while (parser.pos < parser.len) {
    const ch = parser.input[parser.pos];
    if (ch === "\\" && parser.pos + 1 < parser.len) {
      const next = parser.input[parser.pos + 1];
      inner += next === "`" || next === "\\" || next === "$" ? next : `\\${next}`;
      parser.pos += 2;
      continue;
    }
    if (ch === "`") {
      parser.pos += 1;
      closed = true;
      break;
    }
    inner += ch;
    parser.pos += 1;
  }
  if (!closed) {
    parser.addError("UNCLOSED_BACKTICK", "Unclosed backtick command substitution (`)", start);
    inner = parser.input.slice(contentStart);
  }
  const innerAst = parser.parseSubScript(inner, { dialect: "bash", depth: parser.depth + 1 });
  if (innerAst.parseError) parser.errors.push(innerAst.parseError);
  return {
    type: "CommandSubstitution",
    style: "backtick",
    raw: parser.input.slice(start, parser.pos),
    body: innerAst.body,
    parseError: innerAst.parseError
  };
}
