const RUST_BRACE_TERMINATED_KEYWORDS = new Set([
  "mod",
  "fn",
  "impl",
  "struct",
  "enum",
  "trait",
  "union",
  "extern",
  "macro_rules"
]);
const RUST_SEMICOLON_TERMINATED_KEYWORDS = new Set(["let", "const", "static", "type"]);

function isRustIdentStart(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isRustIdentChar(ch) {
  return isRustIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function skipRustStringOrComment(code, i) {
  const len = code.length;
  const ch = code[i];

  // 单行注释
  if (ch === "/" && code[i + 1] === "/") {
    let j = i + 2;
    while (j < len && code[j] !== "\n") j += 1;
    return { kind: "comment", next: j };
  }

  // Rust 支持嵌套块级注释 /* ... /* ... */ ... */
  if (ch === "/" && code[i + 1] === "*") {
    let depth = 1;
    let j = i + 2;
    while (j < len && depth > 0) {
      if (code[j] === "/" && code[j + 1] === "*") {
        depth += 1;
        j += 2;
      } else if (code[j] === "*" && code[j + 1] === "/") {
        depth -= 1;
        j += 2;
      } else {
        j += 1;
      }
    }
    return { kind: "comment", next: j };
  }

  // 原始字符串 r"..." / r#"..."# / br#"..."# / cr#"..."#
  const prev = i > 0 ? code[i - 1] : "";
  if (!isRustIdentChar(prev)) {
    let rStart = -1;
    if ((ch === "b" || ch === "c") && code[i + 1] === "r") {
      rStart = i + 2;
    } else if (ch === "r") {
      rStart = i + 1;
    }
    if (rStart !== -1) {
      let hashes = 0;
      while (code[rStart + hashes] === "#") hashes += 1;
      if (code[rStart + hashes] === '"') {
        let j = rStart + hashes + 1;
        while (j < len) {
          if (code[j] === '"') {
            let matchHashes = 0;
            while (matchHashes < hashes && code[j + 1 + matchHashes] === "#") {
              matchHashes += 1;
            }
            if (matchHashes === hashes) {
              return { kind: "string", next: j + 1 + hashes };
            }
          }
          j += 1;
        }
        return { kind: "string", next: len };
      }
    }
  }

  // 普通 / 字节 / C 字符串 "..." / b"..." / c"..."
  if (ch === '"' || (!isRustIdentChar(prev) && (ch === "b" || ch === "c") && code[i + 1] === '"')) {
    let j = ch === '"' ? i + 1 : i + 2;
    while (j < len) {
      if (code[j] === "\\") {
        j += 2;
        continue;
      }
      if (code[j] === '"') {
        return { kind: "string", next: j + 1 };
      }
      j += 1;
    }
    return { kind: "string", next: len };
  }

  // 字节字符 b'...' 与字符字面量 '...'（精准区分 lifetime 如 'a / 'static）
  const quoteIdx =
    !isRustIdentChar(prev) && ch === "b" && code[i + 1] === "'"
      ? i + 1
      : ch === "'"
        ? i
        : -1;
  if (quoteIdx !== -1 && quoteIdx + 1 < len) {
    const nextCh = code[quoteIdx + 1];
    if (nextCh === "\\") {
      let j = quoteIdx + 3;
      const limit = Math.min(len, quoteIdx + 24);
      while (j < limit && code[j] !== "\n" && code[j] !== "\r") {
        if (code[j] === "'") {
          return { kind: "char", next: j + 1 };
        }
        j += 1;
      }
    } else if (nextCh !== "'" && nextCh !== "\n" && nextCh !== "\r") {
      const cp = code.codePointAt(quoteIdx + 1);
      const cpLen = cp !== undefined && cp > 0xffff ? 2 : 1;
      if (code[quoteIdx + 1 + cpLen] === "'") {
        return { kind: "char", next: quoteIdx + 1 + cpLen + 1 };
      }
    }
  }

  return null;
}

function skipRustWhitespaceAndComments(code, start) {
  let i = start;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const skipped = skipRustStringOrComment(code, i);
      if (skipped) {
        i = skipped.next;
        continue;
      }
    }
    break;
  }
  return i;
}

function skipBalancedBracket(code, openBracketIdx) {
  const len = code.length;
  let depth = 0;
  let i = openBracketIdx;
  while (i < len) {
    const skipped = skipRustStringOrComment(code, i);
    if (skipped) {
      i = skipped.next;
      continue;
    }
    if (code[i] === "[") depth += 1;
    else if (code[i] === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return len;
}

function normalizeRustAttrInner(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const skipped = skipRustStringOrComment(raw, i);
    if (skipped) {
      if (skipped.kind !== "comment") {
        out += raw.slice(i, skipped.next);
      }
      i = skipped.next;
      continue;
    }
    if (!/\s/.test(raw[i])) out += raw[i];
    i += 1;
  }
  return out;
}

function matchRustCfgTestAttr(code, i) {
  if (code[i] !== "#") return -1;
  const afterHash = skipRustWhitespaceAndComments(code, i + 1);
  if (code[afterHash] !== "[") return -1;
  const endIdx = skipBalancedBracket(code, afterHash);
  const inner = code.slice(afterHash + 1, endIdx - 1);
  return normalizeRustAttrInner(inner) === "cfg(test)" ? endIdx : -1;
}

function readRustIdent(code, i) {
  if (!isRustIdentStart(code[i] ?? "")) return null;
  let j = i + 1;
  while (j < code.length && isRustIdentChar(code[j])) j += 1;
  return { text: code.slice(i, j), next: j };
}

function skipBalancedParen(code, openParenIdx) {
  const len = code.length;
  let depth = 0;
  let i = openParenIdx;
  while (i < len) {
    const skipped = skipRustStringOrComment(code, i);
    if (skipped) {
      i = skipped.next;
      continue;
    }
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return len;
}

function detectRustExpectSemicolonAfterBrace(code, start) {
  let i = start;
  while (i < code.length) {
    i = skipRustWhitespaceAndComments(code, i);
    const ident = readRustIdent(code, i);
    if (!ident) return false;
    const kw = ident.text;
    i = ident.next;
    if (kw === "pub") {
      const afterPub = skipRustWhitespaceAndComments(code, i);
      if (code[afterPub] === "(") {
        i = skipBalancedParen(code, afterPub);
      }
      continue;
    }
    if (kw === "unsafe" || kw === "async" || kw === "default") {
      continue;
    }
    if (kw === "extern") {
      const afterExtern = skipRustWhitespaceAndComments(code, i);
      const str = skipRustStringOrComment(code, afterExtern);
      if (str && str.kind === "string") {
        i = str.next;
        const afterAbi = skipRustWhitespaceAndComments(code, i);
        const nextIdent = readRustIdent(code, afterAbi);
        if (nextIdent && nextIdent.text === "fn") {
          continue;
        }
      }
      return false;
    }
    if (kw === "const") {
      const afterConst = skipRustWhitespaceAndComments(code, i);
      const nextIdent = readRustIdent(code, afterConst);
      if (
        nextIdent &&
        (nextIdent.text === "fn" || nextIdent.text === "unsafe" || nextIdent.text === "extern")
      ) {
        continue;
      }
      return true;
    }
    if (RUST_BRACE_TERMINATED_KEYWORDS.has(kw)) return false;
    if (RUST_SEMICOLON_TERMINATED_KEYWORDS.has(kw)) return true;
    return false;
  }
  return false;
}

function findRustCfgTestItemEnd(code, afterCfgAttr) {
  const len = code.length;
  let i = skipRustWhitespaceAndComments(code, afterCfgAttr);

  // 跳过紧随 #[cfg(test)] 之后的其他外层属性 #[...]
  while (i < len && code[i] === "#") {
    const afterHash = skipRustWhitespaceAndComments(code, i + 1);
    if (code[afterHash] !== "[") break;
    i = skipBalancedBracket(code, afterHash);
    i = skipRustWhitespaceAndComments(code, i);
  }

  let expectSemicolonAfterBrace = detectRustExpectSemicolonAfterBrace(code, i);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const skipped = skipRustStringOrComment(code, i);
    if (skipped) {
      i = skipped.next;
      continue;
    }

    const ch = code[i];
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      i += 1;
      continue;
    }

    if (ch === "{" && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      braceDepth = 1;
      i += 1;
      while (i < len && braceDepth > 0) {
        const innerSkip = skipRustStringOrComment(code, i);
        if (innerSkip) {
          i = innerSkip.next;
          continue;
        }
        if (code[i] === "{") braceDepth += 1;
        else if (code[i] === "}") braceDepth -= 1;
        i += 1;
      }
      if (!expectSemicolonAfterBrace) {
        return i;
      }
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (
        ch === "=" &&
        code[i + 1] !== "=" &&
        code[i + 1] !== ">" &&
        code[i - 1] !== "!" &&
        code[i - 1] !== "<" &&
        code[i - 1] !== ">"
      ) {
        expectSemicolonAfterBrace = true;
      } else if (ch === ";") {
        return i + 1;
      }
    }

    i += 1;
  }
  return len;
}

/**
 * 剔除 Rust 源码中的 `#[cfg(test)]` 段落（精准跳过注释、字符串/原始字符串/字符字面量与 lifetime，
 * 并按花括号/分号匹配完整条目边界），仅保留生产代码供行数统计。
 */
export function stripRustCfgTest(content) {
  if (!content || !content.includes("cfg")) return content;
  const len = content.length;
  const parts = [];
  let copyFrom = 0;
  let i = 0;

  while (i < len) {
    const skipped = skipRustStringOrComment(content, i);
    if (skipped) {
      i = skipped.next;
      continue;
    }

    if (content[i] === "#") {
      const attrEnd = matchRustCfgTestAttr(content, i);
      if (attrEnd !== -1) {
        const itemEnd = findRustCfgTestItemEnd(content, attrEnd);
        let sliceBeforeEnd = i;
        let resumeAt = itemEnd;

        // 判断 #[cfg(test)] 是否独占行首（仅前导水平空白）
        let lineStart = i;
        while (lineStart > copyFrom && (content[lineStart - 1] === " " || content[lineStart - 1] === "\t")) {
          lineStart -= 1;
        }
        const atLineStart = lineStart === 0 || content[lineStart - 1] === "\n";

        if (atLineStart) {
          let afterEnd = itemEnd;
          while (afterEnd < len && (content[afterEnd] === " " || content[afterEnd] === "\t")) {
            afterEnd += 1;
          }
          if (content[afterEnd] === "\r" && content[afterEnd + 1] === "\n") {
            sliceBeforeEnd = lineStart;
            resumeAt = afterEnd + 2;
          } else if (content[afterEnd] === "\n") {
            sliceBeforeEnd = lineStart;
            resumeAt = afterEnd + 1;
          } else if (afterEnd === len) {
            sliceBeforeEnd = lineStart;
            resumeAt = len;
          }
        }

        if (sliceBeforeEnd > copyFrom) {
          parts.push(content.slice(copyFrom, sliceBeforeEnd));
        }
        copyFrom = resumeAt;
        i = resumeAt;
        continue;
      }
    }

    i += 1;
  }

  if (copyFrom === 0) return content;
  if (copyFrom < len) {
    parts.push(content.slice(copyFrom));
  }
  return parts.join("");
}
