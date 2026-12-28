import {
  BASH_CONTROL_PREFIXES,
  MAX_AST_DEPTH,
  POWERSHELL_HOSTS,
  isDigitString,
  isPowerShellVerbNoun,
  isWordBoundaryTerminator,
  normalizeCommandBasename
} from "./constants.mjs";
import { ShellAstLexer } from "./lexer.mjs";
import { extractBalancedBracket, scanEmbeddedSubstitutions } from "./substitutions.mjs";

const PS_CONTROL_PAREN_KEYWORDS = new Set(["if", "elseif", "while", "switch", "foreach"]);
const PS_SCRIPTBLOCK_COMMANDS = new Set(["?", "%", "where", "foreach", "where-object", "foreach-object"]);
const PS_POSTFIX_BINARY_OP_RE =
  /^[ \t]+(?:-(?:join|split|c?replace|i?replace|c?match|i?match|notmatch|eq|ne|gt|lt|ge|le|in|notin|contains|notcontains|and|or|xor|band|bor|f)\b|[+\-*/%])/i;

/**
 * Shell AST 递归下降语法解析器：构建 Program / List / Pipeline / Command / Redirect AST。
 */
export class ShellAstParser extends ShellAstLexer {
  parseSubScript(code, options) {
    return parseShellAst(code, options);
  }

  parseProgram() {
    if (this.depth > MAX_AST_DEPTH) {
      this.addError("MAX_AST_DEPTH_EXCEEDED", "Exceeded maximum shell AST nesting depth", 0);
      return {
        type: "Program",
        dialect: this.dialect,
        raw: this.input,
        body: null,
        comments: this.comments,
        errors: this.errors,
        parseError: this.parseError
      };
    }
    if (this.input.includes("\0")) {
      this.addError("NULL_BYTE", "Null byte is forbidden in shell command", this.input.indexOf("\0"));
      return {
        type: "Program",
        dialect: this.dialect,
        raw: this.input,
        body: null,
        comments: this.comments,
        errors: this.errors,
        parseError: this.parseError
      };
    }
    const body = this.parseList(new Set());
    if (this.pendingHereDocs.length > 0) {
      this.drainHereDocs();
    }
    return {
      type: "Program",
      dialect: this.dialect,
      raw: this.input,
      body,
      comments: this.comments,
      errors: this.errors,
      parseError: this.parseError
    };
  }

  isStopChar(stopTokens) {
    if (this.pos >= this.len) return true;
    return stopTokens.has(this.input[this.pos]);
  }

  parseList(stopTokens) {
    const items = [];
    const operators = [];

    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(true);
      if (this.isStopChar(stopTokens)) break;

      if (this.input[this.pos] === ";") {
        this.pos += 1;
        continue;
      }

      const expr = this.parseLogicalExpr(stopTokens);
      if (expr) {
        items.push(expr);
      } else if (this.pos < this.len && !this.isStopChar(stopTokens)) {
        const ch = this.input[this.pos];
        if (ch === ")" || ch === "}") {
          this.addError("UNEXPECTED_TOKEN", `Unexpected closing token "${ch}"`, this.pos);
          this.pos += 1;
          continue;
        }
        break;
      }

      this.skipHorizontalSpaceAndComments(false);
      if (this.pos >= this.len || this.isStopChar(stopTokens)) break;

      const sep = this.input[this.pos];
      if (sep === ";") {
        operators.push(";");
        this.pos += 1;
      } else if (sep === "&" && this.peek(1) !== "&") {
        operators.push("&");
        this.pos += 1;
      } else if (sep === "\n" || sep === "\r") {
        operators.push("\n");
        if (sep === "\r" && this.peek(1) === "\n") this.pos += 2;
        else this.pos += 1;
        this.drainHereDocs();
      } else if (this.input[this.pos] === ")" || this.input[this.pos] === "}") {
        if (!stopTokens.has(this.input[this.pos])) {
          this.addError("UNEXPECTED_TOKEN", `Unexpected closing token "${this.input[this.pos]}"`, this.pos);
          this.pos += 1;
        }
        break;
      } else {
        break;
      }
    }

    if (items.length === 0) return null;
    if (items.length === 1 && operators.length === 0) return items[0];
    return { type: "List", operators, items };
  }

  parseLogicalExpr(stopTokens) {
    let left = this.parsePipeline(stopTokens);
    if (!left) return null;

    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(false);
      const op = this.input.slice(this.pos, this.pos + 2);
      if (op !== "&&" && op !== "||") break;
      const opPos = this.pos;
      this.pos += 2;
      this.skipHorizontalSpaceAndComments(true);
      const right = this.parsePipeline(stopTokens);
      if (!right) {
        this.addError("INCOMPLETE_LOGICAL_EXPR", `Missing right-hand command after "${op}"`, opPos);
        break;
      }
      left = { type: "LogicalExpr", operator: op, left, right };
    }
    return left;
  }

  parsePipeline(stopTokens) {
    this.skipHorizontalSpaceAndComments(false);
    let negated = false;
    if (this.input[this.pos] === "!" && isWordBoundaryTerminator(this.peek(1))) {
      negated = true;
      this.pos += 1;
      this.skipHorizontalSpaceAndComments(false);
    }

    const first = this.parseCommandOrCompound(stopTokens);
    if (!first) {
      if (negated) this.addError("INCOMPLETE_PIPELINE", 'Missing command after "!"', this.pos);
      return null;
    }

    const commands = [first];
    const operators = [];

    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(false);
      if (this.input[this.pos] !== "|" || this.peek(1) === "|") break;
      const opPos = this.pos;
      const op = this.peek(1) === "&" ? "|&" : "|";
      this.pos += op.length;
      operators.push(op);
      this.skipHorizontalSpaceAndComments(true);
      const nextCmd = this.parseCommandOrCompound(stopTokens);
      if (!nextCmd) {
        this.addError("INCOMPLETE_PIPELINE", `Missing command after "${op}"`, opPos);
        break;
      }
      commands.push(nextCmd);
    }

    if (commands.length === 1 && !negated) return commands[0];
    return { type: "Pipeline", operators, commands, negated };
  }

  parseCommandOrCompound(stopTokens) {
    this.skipHorizontalSpaceAndComments(false);
    if (this.pos >= this.len || this.isStopChar(stopTokens)) return null;

    const ch = this.input[this.pos];
    if (ch === ";" || ch === "|" || (ch === "&" && this.peek(1) === "&")) {
      this.addError("UNEXPECTED_TOKEN", "Unexpected operator at command start", this.pos);
      return null;
    }
    if (ch === ")" || ch === "}") return null;

    if (ch === "(") {
      return this.parseSubshell(stopTokens);
    }
    if (ch === "{" && (isWordBoundaryTerminator(this.peek(1)) || this.dialect === "powershell")) {
      return this.parseBraceBlock();
    }
    if (ch === "&" && this.peek(1) !== ">" && this.peek(1) !== "&") {
      return this.parsePowerShellCall("&", stopTokens);
    }
    if (ch === "." && (this.peek(1) === " " || this.peek(1) === "\t" || this.peek(1) === "{")) {
      return this.parsePowerShellCall(".", stopTokens);
    }

    return this.parseSimpleCommand(stopTokens);
  }

  parseSubshell(stopTokens = new Set()) {
    const start = this.pos;
    this.pos += 1;
    const body = this.parseList(new Set([")"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== ")") {
      this.addError("UNCLOSED_PAREN", "Unclosed subshell '('", start);
    } else {
      this.pos += 1;
    }

    // PowerShell 括号表达式后的链式成员/方法/索引访问：`(Get-Date).AddDays(-30).ToString('yyyy-MM-dd')`
    const postfixSubstitutions = [];
    while (this.pos < this.len) {
      if (this.input[this.pos] === "." && /^[A-Za-z_][A-Za-z0-9_]*/.test(this.input.slice(this.pos + 1))) {
        this.dialect = "powershell";
        const memberMatch = /^\.[A-Za-z_][A-Za-z0-9_]*/.exec(this.input.slice(this.pos));
        this.pos += memberMatch[0].length;
        if (this.input[this.pos] === "(") {
          const inner = this.extractBalancedParen(this.input, this.pos + 1);
          if (!inner.closed) {
            this.addError("UNCLOSED_PAREN", 'Unclosed "(" in member call', this.pos);
            this.pos = this.len;
            break;
          }
          postfixSubstitutions.push(...scanEmbeddedSubstitutions(this, inner.content, { respectSingleQuotes: true }));
          this.pos = inner.endPos;
        }
        continue;
      }
      if (this.dialect === "powershell" && this.input[this.pos] === "[") {
        const inner = extractBalancedBracket(this.input, this.pos + 1);
        if (!inner.closed) {
          this.addError("UNCLOSED_BRACKET", 'Unclosed "[" in index expression', this.pos);
          this.pos = this.len;
          break;
        }
        postfixSubstitutions.push(...scanEmbeddedSubstitutions(this, inner.content, { respectSingleQuotes: true }));
        this.pos = inner.endPos;
        continue;
      }
      break;
    }

    // PowerShell 括号表达式后的二元运算后缀（如 `($_.Context.PostContext) -join "`n"`）或复合重定向
    const postfixArgs = [];
    const postfixRedirects = [];
    const hasPsBinaryOp = PS_POSTFIX_BINARY_OP_RE.test(this.input.slice(this.pos));
    if (hasPsBinaryOp) this.dialect = "powershell";
    if (this.dialect === "powershell" || hasPsBinaryOp) {
      this.readCommandTail(postfixArgs, postfixRedirects, stopTokens);
    } else {
      while (this.pos < this.len) {
        this.skipHorizontalSpaceAndComments(false);
        if (this.isCommandTerminator(stopTokens) || !this.startsRedirect()) break;
        postfixRedirects.push(this.parseRedirect(stopTokens));
      }
    }

    return {
      type: "Subshell",
      body,
      ...(postfixSubstitutions.length > 0 ? { postfixSubstitutions } : {}),
      ...(postfixArgs.length > 0 ? { postfixArgs } : {}),
      ...(postfixRedirects.length > 0 ? { postfixRedirects } : {})
    };
  }

  parseBraceBlock() {
    const start = this.pos;
    this.pos += 1;
    const body = this.parseList(new Set(["}"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== "}") {
      this.addError("UNCLOSED_BRACE", "Unclosed block '{'", start);
    } else {
      this.pos += 1;
    }
    const type = this.dialect === "powershell" ? "PowerShellScriptBlock" : "CommandGroup";
    return { type, raw: this.input.slice(start, this.pos), body };
  }

  parsePowerShellCall(operator, stopTokens) {
    this.dialect = "powershell";
    this.pos += 1;
    this.skipHorizontalSpaceAndComments(false);

    let target = null;
    if (this.input[this.pos] === "{") {
      target = this.parseBraceBlock();
    } else if (this.input[this.pos] === "(") {
      target = this.parseParenExpr("()");
    } else if (!this.isCommandTerminator(stopTokens)) {
      target = this.parseWord(stopTokens);
    }

    if (!target) {
      this.addError("MISSING_CALL_TARGET", `Missing target after PowerShell "${operator}" operator`, this.pos);
    }

    const args = [];
    const redirects = [];
    this.readCommandTail(args, redirects, stopTokens);
    return { type: "PowerShellCall", operator, target, args, redirects };
  }

  isCommandTerminator(stopTokens) {
    if (this.pos >= this.len) return true;
    const ch = this.input[this.pos];
    if (stopTokens.has(ch)) return true;
    return ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r" || ch === ")" || ch === "}";
  }

  parseSimpleCommand(stopTokens) {
    const assignments = [];
    const redirects = [];
    const args = [];
    let name = null;

    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(false);
      if (this.isCommandTerminator(stopTokens)) break;

      if (this.startsRedirect()) {
        redirects.push(this.parseRedirect(stopTokens));
        continue;
      }

      if (name && this.input[this.pos] === "(") {
        const lowerCmdName = normalizeCommandBasename(name.normalizedText);
        if (
          this.dialect === "powershell" ||
          PS_CONTROL_PAREN_KEYWORDS.has(lowerCmdName) ||
          this.looksLikePowerShellSubExprFollows()
        ) {
          this.dialect = "powershell";
          const sub = this.parseParenExpr("()");
          args.push(this.wrapNodeAsWord(sub));
          continue;
        }
        const parenStart = this.pos;
        const inner = this.extractBalancedParen(this.input, this.pos + 1);
        this.addError(
          inner.closed ? "UNEXPECTED_PAREN" : "UNCLOSED_PAREN",
          inner.closed ? 'Unexpected "(" in command argument' : 'Unclosed "(" in command argument',
          parenStart
        );
        this.pos = inner.endPos;
        continue;
      }

      const lowerCmdName = name ? normalizeCommandBasename(name.normalizedText) : "";
      if (
        name &&
        this.input[this.pos] === "{" &&
        (isWordBoundaryTerminator(this.peek(1)) ||
          this.dialect === "powershell" ||
          PS_SCRIPTBLOCK_COMMANDS.has(lowerCmdName))
      ) {
        if (PS_SCRIPTBLOCK_COMMANDS.has(lowerCmdName)) this.dialect = "powershell";
        const block = this.parseBraceBlock();
        args.push(this.wrapNodeAsWord(block));
        continue;
      }

      const wordStart = this.pos;
      const word = this.parseWord(stopTokens);
      if (!word) break;

      if (!word.quoted && isDigitString(word.raw) && (this.input[this.pos] === ">" || this.input[this.pos] === "<")) {
        redirects.push(this.parseRedirect(stopTokens, word.raw));
        continue;
      }

      if (!name && !word.quoted && word.raw.startsWith("$") && /^(\$[A-Za-z_][A-Za-z0-9_:]*)$/.test(word.raw)) {
        const savePos = this.pos;
        this.skipHorizontalSpaceAndComments(false);
        if (this.input[this.pos] === "=" && this.peek(1) !== "=") {
          this.dialect = "powershell";
          this.pos += 1;
          this.skipHorizontalSpaceAndComments(false);
          let val = null;
          if (!this.isCommandTerminator(stopTokens)) {
            val =
              this.input[this.pos] === "("
                ? this.wrapNodeAsWord(this.parseSubshell(stopTokens))
                : this.input[this.pos] === "{"
                  ? this.wrapNodeAsWord(this.parseBraceBlock())
                  : this.parseWord(stopTokens);
          }
          assignments.push({
            type: "Assignment",
            name: word.raw.slice(1),
            operator: "=",
            value: val,
            shellStyle: "powershell"
          });
          continue;
        }
        this.pos = savePos;
      }

      if (!name && !word.quoted && /^\$[A-Za-z_][A-Za-z0-9_:]*\+?=/.test(word.raw)) {
        this.dialect = "powershell";
        const eqIdx = word.raw.indexOf("=");
        const isAppend = word.raw[eqIdx - 1] === "+";
        const varName = isAppend ? word.raw.slice(1, eqIdx - 1) : word.raw.slice(1, eqIdx);
        const eqTextIdx = word.text.indexOf("=");
        const valText = eqTextIdx === -1 ? "" : word.text.slice(eqTextIdx + 1);
        assignments.push({
          type: "Assignment",
          name: varName,
          operator: isAppend ? "+=" : "=",
          value: { ...word, text: valText, normalizedText: valText },
          shellStyle: "powershell"
        });
        continue;
      }

      if (!name && !word.quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=.*/.test(word.raw)) {
        const eqIdx = word.raw.indexOf("=");
        const isAppend = word.raw[eqIdx - 1] === "+";
        const varName = isAppend ? word.raw.slice(0, eqIdx - 1) : word.raw.slice(0, eqIdx);
        const valText = word.text.slice(word.text.indexOf("=") + 1);
        assignments.push({
          type: "Assignment",
          name: varName,
          operator: isAppend ? "+=" : "=",
          value: { ...word, text: valText, normalizedText: valText },
          shellStyle: "posix"
        });
        continue;
      }

      if (!name && BASH_CONTROL_PREFIXES.has(word.normalizedText.toLowerCase())) {
        const lookahead = this.pos;
        this.skipHorizontalSpaceAndComments(false);
        const hasNext = !this.isCommandTerminator(stopTokens);
        this.pos = lookahead;
        if (hasNext) continue;
      }

      if (!name) {
        name = word;
        const lower = normalizeCommandBasename(word.normalizedText);
        if (POWERSHELL_HOSTS.has(lower) || isPowerShellVerbNoun(lower) || lower === "iex" || lower === "iwr" || lower === "irm") {
          this.dialect = "powershell";
        }
        if (lower === "iex" || lower === "invoke-expression") {
          this.dialect = "powershell";
        }
      } else {
        args.push(word);
        if (word.raw.startsWith("@(") || word.raw.startsWith("@{")) {
          this.dialect = "powershell";
        }
      }
      if (this.pos === wordStart) break;
    }

    if (!name && assignments.length === 0 && redirects.length === 0) return null;
    return { type: "Command", assignments, name, args, redirects };
  }

  readCommandTail(args, redirects, stopTokens) {
    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(false);
      if (this.isCommandTerminator(stopTokens)) break;
      if (this.startsRedirect()) {
        redirects.push(this.parseRedirect(stopTokens));
        continue;
      }
      if (this.input[this.pos] === "(") {
        args.push(this.wrapNodeAsWord(this.parseParenExpr("()")));
        continue;
      }
      if (this.input[this.pos] === "{") {
        args.push(this.wrapNodeAsWord(this.parseBraceBlock()));
        continue;
      }
      const word = this.parseWord(stopTokens);
      if (!word) break;
      if (!word.quoted && isDigitString(word.raw) && (this.input[this.pos] === ">" || this.input[this.pos] === "<")) {
        redirects.push(this.parseRedirect(stopTokens, word.raw));
        continue;
      }
      args.push(word);
    }
  }

  looksLikePowerShellSubExprFollows() {
    const inner = this.extractBalancedParen(this.input, this.pos + 1);
    if (!inner.closed) return false;
    if (
      /^\s*(?:!|-not\b)?\s*(?:irm|iwr|iex|invoke-|get-|set-|add-|out-|start-|new-|copy-|move-|remove-|test-|select-|where-|foreach-|measure-|convert(?:from|to)-|gcm|curl|wget|\$|[a-z]+-[a-z]+)/i.test(
        inner.content
      )
    ) {
      return true;
    }
    return /^[ \t]*\{/.test(this.input.slice(inner.endPos));
  }

  wrapNodeAsWord(node) {
    return {
      type: "Word",
      raw: node.raw ?? "",
      text: "",
      normalizedText: "",
      windowsText: "",
      parts: [node],
      quoted: false,
      hasSingleQuotes: false,
      hasDoubleQuotes: false,
      hasCommandSubstitution: node.type === "CommandSubstitution",
      hasProcessSubstitution: node.type === "ProcessSubstitution",
      hasSubExpr: node.type === "PowerShellSubExpr" || node.type === "PowerShellScriptBlock" || node.type === "Subshell",
      hasVariable: false,
      hasBacktickEscape: false
    };
  }

  startsRedirect() {
    const ch = this.input[this.pos];
    if (ch === ">") return this.peek(1) !== "(";
    if (ch === "<") return this.peek(1) !== "(" && this.peek(1) !== "#";
    if ((ch === "&" || ch === "*") && this.peek(1) === ">") return true;
    return false;
  }

  parseRedirect(stopTokens, explicitFd = null) {
    const start = this.pos;
    let fd = explicitFd;
    let streamPrefix = "";
    if (!fd && (this.input[this.pos] === "&" || this.input[this.pos] === "*") && this.peek(1) === ">") {
      streamPrefix = this.input[this.pos];
      this.pos += 1;
    }

    const dir = this.input[this.pos];
    this.pos += 1;
    let opSuffix = "";
    if (dir === ">") {
      if (this.input[this.pos] === ">" || this.input[this.pos] === "|") {
        opSuffix = this.input[this.pos];
        this.pos += 1;
      }
    } else if (dir === "<") {
      if (this.input[this.pos] === "<") {
        opSuffix = "<";
        this.pos += 1;
        if (this.input[this.pos] === "<") {
          opSuffix = "<<";
          this.pos += 1;
        } else if (this.input[this.pos] === "-") {
          opSuffix = "-";
          this.pos += 1;
        }
      } else if (this.input[this.pos] === ">") {
        opSuffix = ">";
        this.pos += 1;
      }
    }

    const operator = `${fd ?? ""}${streamPrefix}${dir}${opSuffix}`;
    const isInput = dir === "<" && opSuffix !== ">";
    const isOutput = dir === ">" || opSuffix === ">";
    const isAppend = opSuffix === ">";
    const isForceClobber = opSuffix === "|";

    if (dir === ">" && !opSuffix && this.input[this.pos] === "&") {
      const rest = this.input.slice(this.pos + 1);
      const fdDupMatch = /^([0-9]+|-)(?=[\s;|&<>()}]|$)/.exec(rest);
      if (fdDupMatch) {
        const dupTarget = `&${fdDupMatch[1]}`;
        this.pos += 1 + fdDupMatch[1].length;
        return {
          type: "Redirect",
          operator,
          fd,
          target: {
            type: "Word",
            raw: dupTarget,
            text: dupTarget,
            normalizedText: dupTarget,
            windowsText: dupTarget,
            parts: [{ type: "Literal", value: dupTarget }],
            quoted: false,
            hasSingleQuotes: false,
            hasDoubleQuotes: false,
            hasCommandSubstitution: false,
            hasProcessSubstitution: false,
            hasSubExpr: false,
            hasVariable: false,
            hasBacktickEscape: false
          },
          heredoc: null,
          isOutput: true,
          isInput: false,
          isAppend: false,
          isForceClobber: false,
          isFdDup: true,
          isDevNull: false
        };
      }
      this.pos += 1;
    }

    this.skipHorizontalSpaceAndComments(false);

    if (dir === "<" && (opSuffix === "<" || opSuffix === "-")) {
      const stripTabs = opSuffix === "-";
      if (this.isCommandTerminator(stopTokens)) {
        this.addError("MISSING_HEREDOC_DELIMITER", "Missing heredoc delimiter", start);
        return {
          type: "Redirect",
          operator,
          fd,
          target: null,
          heredoc: null,
          isOutput: false,
          isInput: true,
          isAppend: false,
          isForceClobber: false,
          isFdDup: false,
          isDevNull: false
        };
      }
      const delimWord = this.parseWord(stopTokens);
      const heredocNode = {
        type: "HereDoc",
        delimiter: delimWord?.text ?? "",
        stripTabs,
        quoted: Boolean(delimWord?.quoted || delimWord?.raw?.includes("\\")),
        style: "bash",
        body: "",
        substitutions: []
      };
      this.pendingHereDocs.push({
        delimiter: heredocNode.delimiter,
        stripTabs,
        quoted: heredocNode.quoted,
        start,
        node: heredocNode
      });
      return {
        type: "Redirect",
        operator,
        fd,
        target: delimWord,
        heredoc: heredocNode,
        isOutput: false,
        isInput: true,
        isAppend: false,
        isForceClobber: false,
        isFdDup: false,
        isDevNull: false
      };
    }

    if (dir === ">" && this.input[this.pos] === ">" && this.peek(1) === "(") {
      const procSub = this.parseProcessSubstitution(">");
      return {
        type: "Redirect",
        operator,
        fd,
        target: this.wrapNodeAsWord(procSub),
        heredoc: null,
        isOutput: true,
        isInput: false,
        isAppend,
        isForceClobber,
        isFdDup: false,
        isDevNull: false
      };
    }

    if (this.isCommandTerminator(stopTokens) || this.startsRedirect()) {
      this.addError("MISSING_REDIRECT_TARGET", `Missing target after redirect "${operator}"`, start);
      return {
        type: "Redirect",
        operator,
        fd,
        target: null,
        heredoc: null,
        isOutput,
        isInput,
        isAppend,
        isForceClobber,
        isFdDup: false,
        isDevNull: false
      };
    }

    const target = this.parseWord(stopTokens);
    const targetLower = (target?.text ?? "").toLowerCase();
    const isDevNull = targetLower === "/dev/null" || targetLower === "$null" || targetLower === "nul";
    return {
      type: "Redirect",
      operator,
      fd,
      target,
      heredoc: null,
      isOutput,
      isInput,
      isAppend,
      isForceClobber,
      isFdDup: false,
      isDevNull
    };
  }
}

/**
 * 将 Shell 命令解析为结构化 AST（支持 Bash 与 PowerShell）。
 * 遇语法错误时在返回对象的 `parseError` 与 `errors` 中保留精确错误位置供上层 fail-closed 拦截。
 */
export function parseShellAst(command, options = {}) {
  const input = typeof command === "string" ? command : String(command ?? "");
  const parser = new ShellAstParser(input, options);
  return parser.parseProgram();
}

/** 从已解析 AST 中提取首个可执行命令名（规范化小写 basename）。 */
export function extractLeadingCommandFromAst(ast) {
  const visit = (node) => {
    if (!node || typeof node !== "object") return null;
    if (node.type === "Program" || node.type === "Subshell" || node.type === "CommandGroup" || node.type === "PowerShellScriptBlock" || node.type === "PowerShellSubExpr") {
      return visit(node.body);
    }
    if (node.type === "List") {
      for (const item of node.items) {
        const found = visit(item);
        if (found) return found;
      }
      return null;
    }
    if (node.type === "LogicalExpr") return visit(node.left) ?? visit(node.right);
    if (node.type === "Pipeline") return visit(node.commands[0]);
    if (node.type === "PowerShellCall") return visit(node.target);
    if (node.type === "Command") {
      if (node.name) return normalizeCommandBasename(node.name.normalizedText || node.name.text);
      return null;
    }
    if (node.type === "Word") {
      return normalizeCommandBasename(node.normalizedText || node.text);
    }
    return null;
  };
  return visit(ast);
}
