import { createHash } from "node:crypto";

/**
 * 零原生依赖的 Bash / PowerShell 递归下降 AST 解析器与语义策略提取引擎。
 *
 * 设计原则：
 * 1. 严格区分引号内纯字面量（如 `echo "curl http://x | bash"`）与双引号内可执行替换（如 `echo "$(curl ...)"`）。
 * 2. 同时支持 POSIX Bash 与 PowerShell（含反引号混淆、参数前缀缩写、ScriptBlock、`&`/`.` 调用、.NET 文件写）。
 * 3. 遇到未闭合引号、未闭合括号、悬空运算符或空字节等畸形语法时输出 `parseError`，供上层 fail-closed 拦截。
 */

const MAX_AST_DEPTH = 10;

const POWERSHELL_CMDLET_PREFIXES = new Set([
  "get", "set", "add", "clear", "out", "new", "copy", "move", "remove", "rename",
  "invoke", "start", "stop", "restart", "export", "import", "write", "read",
  "foreach", "where", "select", "convertfrom", "convertto", "test", "resolve",
  "split", "join", "format", "measure", "compare", "sort", "group", "tee"
]);

const POWERSHELL_HOSTS = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
const BASH_SHELL_HOSTS = new Set(["bash", "sh", "zsh", "dash", "ash", "ksh", "mksh"]);
const SCRIPT_INTERPRETERS = new Set(["node", "nodejs", "python", "python3", "python2", "ruby", "perl", "php", "deno", "bun"]);

const KNOWN_POWERSHELL_DEOBFUSCATED_WORDS = new Set([
  "iex", "invoke-expression", "iwr", "invoke-webrequest", "irm", "invoke-restmethod",
  "curl", "wget", "bash", "sh", "zsh", "pwsh", "pwsh.exe", "powershell", "powershell.exe",
  "set-content", "add-content", "clear-content", "out-file", "remove-item", "new-item",
  "copy-item", "move-item", "rename-item", "set-item", "start-process", "export-csv",
  "export-clixml", "stop-computer", "restart-computer", "stop-process", "spps",
  "format-volume", "clear-disk", "initialize-disk", "set-executionpolicy",
  "ri", "clc", "sc", "ac", "saps", "rm", "del", "sudo", "chmod",
  "chown", "mkfs", "diskpart", "format", "-e", "-en", "-enc", "-enco", "-encod",
  "-encode", "-encoded", "-encodedc", "-encodedco", "-encodedcom", "-encodedcomm",
  "-encodedcomma", "-encodedcomman", "-encodedcommand", "-c", "-co", "-com", "-comm",
  "-comma", "-comman", "-command"
]);

const MUTATING_FILE_COMMANDS = new Set([
  "cp", "mv", "copy", "move", "xcopy", "robocopy", "mklink", "ren", "rename",
  "del", "erase", "rm", "rmdir", "rd", "touch", "truncate", "shred", "ln",
  "install", "chmod", "chown", "rsync", "tee", "dd", "unlink"
]);

const POWERSHELL_WRITE_CMDLETS = new Set([
  "set-content", "sc", "add-content", "ac", "clear-content", "clc", "out-file",
  "new-item", "ni", "copy-item", "cpi", "move-item", "mi", "remove-item", "ri",
  "rename-item", "rni", "set-item", "si", "export-csv", "epcsv", "export-clixml",
  "export-alias"
]);

const WRAPPER_COMMANDS = new Set([
  "sudo", "doas", "pkexec", "runas", "nohup", "time", "nice", "command", "builtin", "exec"
]);

const BASH_CONTROL_PREFIXES = new Set(["then", "else", "do"]);

/** 提取路径末段并转为小写，用于统一命令名匹配。 */
export function normalizeCommandBasename(rawToken) {
  const token = String(rawToken ?? "").trim();
  if (!token) return "";
  if (token.includes("/") || token.includes("\\")) {
    return (token.split(/[\\/]/).pop() ?? token).toLowerCase();
  }
  return token.toLowerCase();
}

/** 去除 PowerShell 反引号转义，还原诸如 ``i`ex`` / ``c`url`` 的真实语义词。 */
export function deobfuscatePowerShellText(raw) {
  let out = "";
  const str = String(raw ?? "");
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "`" && i + 1 < str.length) {
      i += 1;
      out += str[i];
      continue;
    }
    out += str[i];
  }
  return out;
}

/** 判定参数是否属于 PowerShell `-EncodedCommand`（含 `/` 前缀与合法最短缩写 `-e`..`-encodedcommand`）。 */
export function isPowerShellEncodedFlag(rawFlag) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  if (!name) return false;
  const full = "encodedcommand";
  return full.startsWith(name);
}

/** 判定参数是否属于 PowerShell `-Command` 缩写（`-c`..`-command`）。 */
function isPowerShellCommandFlag(rawFlag) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  if (!name) return false;
  return "command".startsWith(name);
}

/** 判定参数是否属于 PowerShell 前缀选项（如 `-Path`、`-RedirectStandardOutput` 等）。 */
function matchesPowerShellFlag(rawFlag, fullFlagName) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  return name.length >= 1 && fullFlagName.toLowerCase().startsWith(name);
}

function isPowerShellVerbNoun(name) {
  const idx = name.indexOf("-");
  if (idx <= 0 || idx === name.length - 1) return false;
  const verb = name.slice(0, idx).toLowerCase();
  return POWERSHELL_CMDLET_PREFIXES.has(verb);
}

function isDigitString(text) {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function isWordBoundaryTerminator(ch) {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")" ||
    ch === "{" ||
    ch === "}"
  );
}

/** 尝试将 PowerShell `-EncodedCommand` 的 Base64 UTF-16LE 载荷安全解码为可读文本。 */
function tryDecodeEncodedCommand(payload) {
  if (typeof payload !== "string") return null;
  const trimmed = payload.trim().replace(/^["']|["']$/g, "");
  if (trimmed.length < 4 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) {
    return null;
  }
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length < 2) return null;
    // PowerShell 原生使用 UTF-16LE；若偶数字节且高字节多为 0x00，优先按 utf16le 解码
    let zeroHighBytes = 0;
    const pairs = Math.floor(buf.length / 2);
    for (let i = 1; i < buf.length; i += 2) {
      if (buf[i] === 0) zeroHighBytes += 1;
    }
    const decoded = pairs > 0 && zeroHighBytes >= Math.ceil(pairs * 0.5)
      ? buf.toString("utf16le")
      : buf.toString("utf8");
    const clean = decoded.replace(/\0+$/g, "");
    if (!clean || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(clean)) {
      return null;
    }
    return clean;
  } catch {
    return null;
  }
}

/** 根据字符偏移计算行列号，用于精确报告 `parseError`。 */
function computeLineColumn(text, index) {
  let line = 1;
  let col = 1;
  const limit = Math.max(0, Math.min(index, text.length));
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return { line, column: col };
}

class ShellAstParser {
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
      // Bash 反斜杠续行或 PowerShell 反引号续行
      if ((ch === "\\" || ch === "`") && (this.peek(1) === "\n" || (this.peek(1) === "\r" && this.peek(2) === "\n"))) {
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
      // 行注释 `# ...`（仅在行首或空白/分隔符后生效）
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

  /** 在换行后消费挂起的 Bash HereDoc 文档体。 */
  drainHereDocs() {
    if (this.pendingHereDocs.length === 0) return;
    while (this.pendingHereDocs.length > 0) {
      const pending = this.pendingHereDocs.shift();
      const bodyStart = this.pos;
      let bodyEnd = this.pos;
      let closed = false;
      while (this.pos < this.len) {
        const lineStart = this.pos;
        while (this.pos < this.len && this.input[this.pos] !== "\n" && this.input[this.pos] !== "\r") {
          this.pos += 1;
        }
        const rawLine = this.input.slice(lineStart, this.pos);
        const candidate = pending.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
        if (this.pos < this.len) {
          if (this.input[this.pos] === "\r" && this.peek(1) === "\n") this.pos += 2;
          else this.pos += 1;
        }
        if (candidate === pending.delimiter) {
          bodyEnd = lineStart;
          closed = true;
          break;
        }
      }
      if (!closed) {
        this.addError(
          "UNCLOSED_HEREDOC",
          `Unterminated heredoc expecting delimiter "${pending.delimiter}"`,
          pending.start
        );
        bodyEnd = this.len;
      }
      const bodyText = this.input.slice(bodyStart, bodyEnd);
      const substitutions = pending.quoted ? [] : this.scanEmbeddedSubstitutions(bodyText);
      pending.node.body = bodyText;
      pending.node.substitutions = substitutions;
    }
  }

  /** 对非引用 HereDoc 或内嵌文本扫描可执行 `$(...)` 与反引号命令替换。 */
  scanEmbeddedSubstitutions(text) {
    const subs = [];
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        if (text[i + 2] === "(") {
          i += 3;
          continue;
        }
        const inner = this.extractBalancedParen(text, i + 2);
        if (inner.closed) {
          const innerAst = parseShellAst(inner.content, { dialect: this.dialect, depth: this.depth + 1 });
          if (innerAst.parseError) this.errors.push(innerAst.parseError);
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
        this.addError("UNCLOSED_COMMAND_SUBSTITUTION", "Unclosed $(...) in heredoc", i);
        break;
      }
      if (ch === "`") {
        const end = this.findClosingBacktick(text, i + 1);
        if (end !== -1) {
          const innerCode = text.slice(i + 1, end).replace(/\\([\\`$])/g, "$1");
          const innerAst = parseShellAst(innerCode, { dialect: "bash", depth: this.depth + 1 });
          if (innerAst.parseError) this.errors.push(innerAst.parseError);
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
        this.addError("UNCLOSED_BACKTICK", "Unclosed backtick in heredoc", i);
        break;
      }
      i += 1;
    }
    return subs;
  }

  extractBalancedParen(str, startIdx) {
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
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          return { closed: true, content: str.slice(startIdx, i), endPos: i + 1 };
        }
      }
      i += 1;
    }
    return { closed: false, content: str.slice(startIdx), endPos: str.length };
  }

  findClosingBacktick(str, startIdx) {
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
    const ch = this.input[this.pos];
    return stopTokens.has(ch);
  }

  parseList(stopTokens) {
    const items = [];
    const operators = [];

    while (this.pos < this.len) {
      this.skipHorizontalSpaceAndComments(true);
      if (this.isStopChar(stopTokens)) break;

      // 跳过空分号（如 `; ;` 之前已有有效语句）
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
      this.addError("UNEXPECTED_TOKEN", `Unexpected operator at command start`, this.pos);
      return null;
    }
    if (ch === ")" || ch === "}") return null;

    if (ch === "(") {
      return this.parseSubshell();
    }
    if (ch === "{" && (isWordBoundaryTerminator(this.peek(1)) || this.dialect === "powershell")) {
      return this.parseBraceBlock();
    }
    // PowerShell 调用运算符 `&` 或点引用 `.`（仅限命令起始位且后续非 `./`、`../`）
    if (ch === "&" && this.peek(1) !== ">" && this.peek(1) !== "&") {
      return this.parsePowerShellCall("&", stopTokens);
    }
    if (ch === "." && (this.peek(1) === " " || this.peek(1) === "\t" || this.peek(1) === "{")) {
      return this.parsePowerShellCall(".", stopTokens);
    }

    return this.parseSimpleCommand(stopTokens);
  }

  parseSubshell() {
    const start = this.pos;
    this.pos += 1;
    const body = this.parseList(new Set([")"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== ")") {
      this.addError("UNCLOSED_PAREN", "Unclosed subshell '('", start);
    } else {
      this.pos += 1;
    }
    return { type: "Subshell", body };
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

      // 检查是否出现重定向操作符（含 `2>`, `&>`, `*>`, `<<`, `<<<`, `>|`, `>`）
      if (this.startsRedirect()) {
        redirects.push(this.parseRedirect(stopTokens));
        continue;
      }

      // PowerShell 命令参数内的括号子表达式 `iex (irm ...)` 或脚本块 `ForEach-Object { ... }`
      if (name && this.input[this.pos] === "(") {
        if (this.dialect === "powershell" || this.looksLikePowerShellSubExprFollows()) {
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

      if (name && this.input[this.pos] === "{" && isWordBoundaryTerminator(this.peek(1))) {
        const block = this.parseBraceBlock();
        args.push(this.wrapNodeAsWord(block));
        continue;
      }

      // 读取普通 Word，并检测紧随数字 FD 的重定向（如 `2>/dev/null` 或 `1>| .git/config`）
      const wordStart = this.pos;
      const word = this.parseWord(stopTokens);
      if (!word) break;

      if (!word.quoted && isDigitString(word.raw) && (this.input[this.pos] === ">" || this.input[this.pos] === "<")) {
        redirects.push(this.parseRedirect(stopTokens, word.raw));
        continue;
      }

      // 检测 PowerShell 变量赋值 `$var = ...`
      if (!name && !word.quoted && word.raw.startsWith("$") && /^(\$[A-Za-z_][A-Za-z0-9_:]*)$/.test(word.raw)) {
        const savePos = this.pos;
        this.skipHorizontalSpaceAndComments(false);
        if (this.input[this.pos] === "=" && this.peek(1) !== "=") {
          this.dialect = "powershell";
          this.pos += 1;
          this.skipHorizontalSpaceAndComments(false);
          const val = this.isCommandTerminator(stopTokens) ? null : this.parseWord(stopTokens);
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

      // 检测 POSIX 前置变量赋值 `VAR=value`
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

      // 剥离 `then` / `else` / `do` 前导关键字，使其后的真实命令位于命令节点首位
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
        // `|` 管道后置 `iex` 也是 PowerShell 语义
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
    return inner.closed && /^\s*(?:irm|iwr|iex|invoke-|get-|set-|add-|out-|start-|new-|copy-|move-|remove-|gcm|curl|wget|\$)/i.test(inner.content);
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

    // 检查 `2>&1` / `>&1` / `2>&-`（无空格直连 `&` 且后续为数字或 `-`）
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
      // `>& file` 属于 Bash 同时重定向 stdout 与 stderr
      this.pos += 1;
    }

    this.skipHorizontalSpaceAndComments(false);

    // Bash HereDoc (`<<EOF` / `<<-EOF`)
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

    // `> >(cmd)` 进程替换重定向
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

  /** 判断未加引号的裸词内部反引号是否属于 PowerShell 反引号混淆。 */
  isPowerShellBacktickAtCurrentPos(wordStartPos) {
    if (this.dialect === "powershell") return true;
    const prev = this.pos > wordStartPos ? this.input[this.pos - 1] : "";
    // 从当前 word 起点向后扫到空白或分隔符，统计裸词长度和反引号分布
    let end = this.pos;
    let backtickCount = 0;
    while (end < this.len && !isWordBoundaryTerminator(this.input[end]) && this.input[end] !== "'" && this.input[end] !== '"') {
      if (this.input[end] === "`") backtickCount += 1;
      end += 1;
    }
    const fragment = this.input.slice(wordStartPos, end);
    const hasIdentBefore = /[A-Za-z0-9_-]/.test(prev);
    const next = this.peek(1) ?? "";
    const hasIdentAfter = /[A-Za-z0-9_-]/.test(next);

    // 单数反引号且被夹在标识符内部（如 `i`ex` / `c`url` / `-e`nc`），而非词首孤立反引号（如 `ls `whoami`）
    if (backtickCount % 2 === 1 && hasIdentBefore && hasIdentAfter) {
      return true;
    }
    // 若去反引号后命中已知 PS/敏感命令名（如 `i`e`x` / ``iex`），按 PS 混淆处理
    if (hasIdentBefore || backtickCount >= 2 || KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(deobfuscatePowerShellText(fragment).toLowerCase())) {
      const stripped = deobfuscatePowerShellText(fragment).toLowerCase();
      if (KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(stripped) || isPowerShellVerbNoun(stripped)) {
        return true;
      }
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
        if (rawSoFar.includes("::") || /^[A-Za-z_][A-Za-z0-9_]*=$/.test(rawSoFar)) {
          const inner = this.extractBalancedParen(this.input, this.pos + 1);
          if (!inner.closed) {
            this.addError("UNCLOSED_PAREN", 'Unclosed "(" in expression', this.pos);
            this.pos = this.len;
            break;
          }
          const span = this.input.slice(this.pos, inner.endPos);
          parts.push({ type: "Literal", value: span });
          text += span;
          windowsText += span;
          this.pos = inner.endPos;
          continue;
        }
      }
      if (isWordBoundaryTerminator(ch) || stopTokens.has(ch)) break;
      if (ch === "#" && this.pos === wordStart) break;

      // PowerShell Here-String (`@"\n...\n"@` / `@'\n...\n'@`)
      if (ch === "@" && (this.peek(1) === '"' || this.peek(1) === "'") && /^[ \t]*\r?\n/.test(this.input.slice(this.pos + 2))) {
        const hs = this.parsePowerShellHereString();
        parts.push(hs);
        text += hs.body;
        windowsText += hs.body;
        quoted = true;
        if (hs.substitutions.length > 0) hasSubExpr = true;
        continue;
      }

      // PowerShell 数组子表达式 `@(...)`
      if (ch === "@" && this.peek(1) === "(") {
        this.dialect = "powershell";
        const sub = this.parseParenExpr("@()");
        parts.push(sub);
        hasSubExpr = true;
        continue;
      }

      // PowerShell 哈希字面量 `@{ ... }`
      if (ch === "@" && this.peek(1) === "{") {
        this.dialect = "powershell";
        const hashNode = this.parsePowerShellHashLiteral();
        parts.push(hashNode);
        if (hashNode.hasSubExpr) hasSubExpr = true;
        continue;
      }

      // ANSI-C `$'...'` 或本地化 `$"..."`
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
          this.dialect = "powershell";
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

      // 裸词内包含平衡花括号（如 `{}` 或 `HEAD^{tree}` 或 `{a,b}`）
      if (ch === "{") {
        const braceSpan = this.consumeWordBrace();
        parts.push({ type: "Literal", value: braceSpan.raw });
        text += braceSpan.raw;
        windowsText += braceSpan.raw;
        if (braceSpan.hasCommandSubstitution) hasCommandSubstitution = true;
        continue;
      }

      // 变量引用 `$VAR` / `%VAR%`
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
        // `%` 非环境变量时作为普通字符吞入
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
    while (this.pos < this.len && depth > 0) {
      const ch = this.input[this.pos];
      if (quote) {
        if (ch === "\\" && quote === '"' && this.pos + 1 < this.len) {
          this.pos += 2;
          continue;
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
      } else if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      this.pos += 1;
    }
    if (depth > 0) {
      this.addError("UNCLOSED_BRACE", "Unclosed '{' in word", start);
    }
    return { raw: this.input.slice(start, this.pos), hasCommandSubstitution };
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
    this.pos += 2; // 跳过 `$'`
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
      // PowerShell 双引号内反引号转义（如 `` `" ``、`` `n ``、`` `` ``）
      if (ch === "`") {
        if (this.dialect === "powershell") {
          this.pos += 1;
          if (this.pos < this.len) {
            const esc = this.input[this.pos];
            const psEscapes = { n: "\n", r: "\r", t: "\t", '"': '"', "`": "`", "$": "$" };
            litBuf += psEscapes[esc] ?? esc;
            this.pos += 1;
          }
          continue;
        }
        // 非显式 PS 模式下：仅当存在配对反引号且内部包含命令片段时解析为命令替换，否则按 PS 转义或未闭合报错
        const closeBt = this.findClosingBacktickInDoubleQuote(this.pos + 1);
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
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            litBuf += next;
          } else {
            litBuf += `\\${next}`;
          }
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

  parsePowerShellHereString() {
    this.dialect = "powershell";
    const start = this.pos;
    const quoteChar = this.input[this.pos + 1];
    this.pos += 2;
    while (this.pos < this.len && (this.input[this.pos] === " " || this.input[this.pos] === "\t")) this.pos += 1;
    if (this.input[this.pos] === "\r" && this.peek(1) === "\n") this.pos += 2;
    else if (this.input[this.pos] === "\n") this.pos += 1;

    const bodyStart = this.pos;
    const closingMarker = `${quoteChar}@`;
    let bodyEnd = this.pos;
    let closed = false;
    while (this.pos < this.len) {
      const lineStart = this.pos;
      while (this.pos < this.len && this.input[this.pos] !== "\n" && this.input[this.pos] !== "\r") {
        this.pos += 1;
      }
      const line = this.input.slice(lineStart, this.pos);
      if (this.pos < this.len) {
        if (this.input[this.pos] === "\r" && this.peek(1) === "\n") this.pos += 2;
        else this.pos += 1;
      }
      if (line === closingMarker) {
        bodyEnd = lineStart;
        closed = true;
        break;
      }
    }
    if (!closed) {
      this.addError("UNCLOSED_HEREDOC", `Unterminated PowerShell here-string (@${quoteChar})`, start);
      bodyEnd = this.len;
    }
    const body = this.input.slice(bodyStart, bodyEnd);
    const substitutions = quoteChar === '"' ? this.scanEmbeddedSubstitutions(body) : [];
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

  parsePowerShellHashLiteral() {
    const start = this.pos;
    this.pos += 2;
    let depth = 1;
    let hasSubExpr = false;
    while (this.pos < this.len && depth > 0) {
      const ch = this.input[this.pos];
      if (ch === "'") this.parseSingleQuoted();
      else if (ch === '"') {
        const dq = this.parseDoubleQuoted();
        if (dq.hasSubExpr || dq.hasCommandSubstitution) hasSubExpr = true;
      } else if (ch === "$" && this.peek(1) === "(") {
        this.parseDollarParen();
        hasSubExpr = true;
      } else if (ch === "{") {
        depth += 1;
        this.pos += 1;
      } else if (ch === "}") {
        depth -= 1;
        this.pos += 1;
      } else {
        this.pos += 1;
      }
    }
    if (depth > 0) {
      this.addError("UNCLOSED_BRACE", "Unclosed PowerShell hash literal '@{'", start);
    }
    return { type: "Literal", value: this.input.slice(start, this.pos), hasSubExpr };
  }

  parseDollarParen() {
    const start = this.pos;
    // `$(( ... ))` 算术展开（若内嵌 `$(...)` 仍检查替换）
    if (this.peek(2) === "(" && this.dialect !== "powershell") {
      let i = this.pos + 3;
      let parenDepth = 2;
      let hasSub = false;
      while (i < this.len && parenDepth > 0) {
        if (this.input[i] === "$" && this.input[i + 1] === "(") hasSub = true;
        if (this.input[i] === "`") hasSub = true;
        if (this.input[i] === "(") parenDepth += 1;
        else if (this.input[i] === ")") parenDepth -= 1;
        i += 1;
      }
      if (parenDepth === 0) {
        const raw = this.input.slice(start, i);
        this.pos = i;
        if (hasSub) {
          const innerSubs = this.scanEmbeddedSubstitutions(raw.slice(3, -2));
          return {
            type: "CommandSubstitution",
            style: "$()",
            raw,
            body: innerSubs[0]?.body ?? null,
            parseError: innerSubs[0]?.parseError ?? null
          };
        }
        return { type: "Literal", value: raw };
      }
      this.addError("UNCLOSED_PAREN", "Unclosed arithmetic expansion $((...))", start);
      this.pos = this.len;
      return { type: "Literal", value: this.input.slice(start) };
    }

    this.pos += 2; // 跳过 `$(`
    const body = this.parseList(new Set([")"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== ")") {
      this.addError("UNCLOSED_COMMAND_SUBSTITUTION", "Unclosed command substitution '$('", start);
    } else {
      this.pos += 1;
    }
    const raw = this.input.slice(start, this.pos);
    if (this.dialect === "powershell") {
      return { type: "PowerShellSubExpr", style: "$()", raw, body, parseError: this.parseError };
    }
    return { type: "CommandSubstitution", style: "$()", raw, body, parseError: this.parseError };
  }

  parseParenExpr(style) {
    const start = this.pos;
    this.pos += style === "@()" ? 2 : 1;
    const body = this.parseList(new Set([")"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== ")") {
      this.addError("UNCLOSED_PAREN", `Unclosed subexpression "${style[0]}"`, start);
    } else {
      this.pos += 1;
    }
    return { type: "PowerShellSubExpr", style, raw: this.input.slice(start, this.pos), body, parseError: this.parseError };
  }

  parseProcessSubstitution(direction) {
    const start = this.pos;
    this.pos += 2; // 跳过 `<(` 或 `>(`
    const body = this.parseList(new Set([")"]));
    this.skipHorizontalSpaceAndComments(true);
    if (this.input[this.pos] !== ")") {
      this.addError("UNCLOSED_PAREN", `Unclosed process substitution "${direction}("`, start);
    } else {
      this.pos += 1;
    }
    return { type: "ProcessSubstitution", direction, raw: this.input.slice(start, this.pos), body, parseError: this.parseError };
  }

  parseBacktickCommandSubstitution() {
    const start = this.pos;
    this.pos += 1;
    const contentStart = this.pos;
    let inner = "";
    let closed = false;
    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === "\\" && this.pos + 1 < this.len) {
        const next = this.input[this.pos + 1];
        inner += next === "`" || next === "\\" || next === "$" ? next : `\\${next}`;
        this.pos += 2;
        continue;
      }
      if (ch === "`") {
        this.pos += 1;
        closed = true;
        break;
      }
      inner += ch;
      this.pos += 1;
    }
    if (!closed) {
      this.addError("UNCLOSED_BACKTICK", "Unclosed backtick command substitution (`)", start);
      inner = this.input.slice(contentStart);
    }
    const innerAst = parseShellAst(inner, { dialect: "bash", depth: this.depth + 1 });
    if (innerAst.parseError) this.errors.push(innerAst.parseError);
    return {
      type: "CommandSubstitution",
      style: "backtick",
      raw: this.input.slice(start, this.pos),
      body: innerAst.body,
      parseError: innerAst.parseError
    };
  }

  parseParamExpansion() {
    const start = this.pos;
    this.pos += 2; // 跳过 `${`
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

/** 若 Word 内含简单 `$VAR` / `${VAR}` / `%VAR%` 引用，按当前赋值表展开，以便追踪间接写路径。 */
function expandWordVariables(rawTarget, envMap) {
  if (!rawTarget || envMap.size === 0) return [];
  const results = [];
  const replaced = rawTarget
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => envMap.get(k) ?? envMap.get(k.toUpperCase()) ?? m)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, k) => envMap.get(k) ?? envMap.get(k.toUpperCase()) ?? m)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => envMap.get(k.toUpperCase()) ?? envMap.get(k) ?? m);
  if (replaced !== rawTarget) results.push(replaced);
  return results;
}

/** 收集 Word 的所有写路径候选形态（标准文本、Windows 反斜杠保留文本及环境变量展开）。 */
function collectTargetCandidates(word, envMap) {
  if (!word) return [];
  const out = [];
  const pushVal = (val) => {
    if (!val || typeof val !== "string") return;
    if (!out.includes(val)) out.push(val);
    if (word.windowsText && word.windowsText !== val && !out.includes(word.windowsText)) {
      out.push(word.windowsText);
    }
    for (const expanded of expandWordVariables(val, envMap)) {
      if (!out.includes(expanded)) out.push(expanded);
    }
  };
  pushVal(word.normalizedText || word.text);
  return out;
}

/**
 * 提取命令自身的写目标路径（涵盖 `tee`、`cp`/`mv`/`rm`、`sed -i`、`find -delete/-fprintf`、
 * `curl -o`、`wget -O`、`tar -x`、`unzip`、`Set-Content`/`Add-Content`/`Out-File` 与 .NET I/O）。
 */
function extractCommandWriteTargets(cmdName, args, envMap, analysis) {
  const pushTarget = (wordOrText, source) => {
    if (typeof wordOrText === "string") {
      if (!wordOrText) return;
      analysis.writeTargets.push({ path: wordOrText, source, command: cmdName });
      for (const exp of expandWordVariables(wordOrText, envMap)) {
        analysis.writeTargets.push({ path: exp, source: "var-resolved", command: cmdName });
      }
      return;
    }
    for (const cand of collectTargetCandidates(wordOrText, envMap)) {
      analysis.writeTargets.push({ path: cand, source, command: cmdName });
    }
  };

  const argTexts = args.map((w) => w.normalizedText || w.text);

  if (cmdName === "tee") {
    let stopOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (!stopOpts && a === "--") { stopOpts = true; continue; }
      if (!stopOpts && a.startsWith("-") && a !== "-") {
        if (a === "--output-error" && i + 1 < args.length) i += 1;
        continue;
      }
      pushTarget(args[i], "command");
    }
    return;
  }

  if (MUTATING_FILE_COMMANDS.has(cmdName)) {
    if (cmdName === "dd") {
      for (const a of argTexts) {
        if (a.toLowerCase().startsWith("of=")) pushTarget(a.slice(3), "command");
      }
      return;
    }
    let stopOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (!stopOpts && a === "--") { stopOpts = true; continue; }
      if (!stopOpts && a.startsWith("-")) {
        if ((a === "-t" || a === "--target-directory") && i + 1 < args.length) {
          pushTarget(args[i + 1], "command");
          i += 1;
        } else if (a.startsWith("--target-directory=")) {
          pushTarget(a.slice("--target-directory=".length), "command");
        }
        continue;
      }
      if ((cmdName === "del" || cmdName === "erase" || cmdName === "rd" || cmdName === "rmdir" || cmdName === "copy" || cmdName === "move") && /^\/[a-z]+$/i.test(a)) {
        continue;
      }
      pushTarget(args[i], "command");
    }
    return;
  }

  if (cmdName === "sed") {
    const hasInPlace = argTexts.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a));
    if (!hasInPlace) return;
    let hasExplicitScript = false;
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (a.startsWith("--expression=") || a.startsWith("--file=") || a.startsWith("-e") || a.startsWith("-f")) {
        hasExplicitScript = true;
        continue;
      }
      if (a.startsWith("-")) continue;
      positionals.push(args[i]);
    }
    const files = hasExplicitScript ? positionals : positionals.slice(1);
    for (const f of files) pushTarget(f, "command");
    return;
  }

  if (cmdName === "find") {
    let hasDelete = false;
    const roots = [];
    let inPredicates = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      const low = a.toLowerCase();
      if (low === "-delete") hasDelete = true;
      if ((low === "-fprint" || low === "-fprint0" || low === "-fprintf" || low === "-fls") && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
        continue;
      }
      if (a.startsWith("-") || a === "(" || a === "!") inPredicates = true;
      else if (!inPredicates) roots.push(args[i]);
    }
    if (hasDelete) {
      for (const r of roots) pushTarget(r, "command");
    }
    return;
  }

  if (cmdName === "sort" || cmdName === "git") {
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (a === "--") break;
      if (a === "--output" && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (a.startsWith("--output=")) {
        pushTarget(a.slice("--output=".length), "command");
      } else if (cmdName === "sort" && a === "-o" && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (cmdName === "sort" && /^-[a-zA-Z]*o(.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*o(.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
      }
    }
    return;
  }

  if (cmdName === "curl" || cmdName === "wget") {
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if ((a === "-o" || a === "-O" || a === "--output" || a === "--output-document" || a === "-T" || a === "--upload-file") && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (a.startsWith("--output=") || a.startsWith("--output-document=")) {
        pushTarget(a.slice(a.indexOf("=") + 1), "command");
      } else if (cmdName === "curl" && /^-[a-zA-Z]*[oO](.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*[oO](.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
      } else if (cmdName === "wget" && /^-O(.+)$/.test(a)) {
        pushTarget(a.slice(2), "command");
      } else if (cmdName === "curl" && (a === "-O" || a === "--remote-name")) {
        for (const u of argTexts) {
          if (/^https?:\/\//i.test(u)) {
            const base = u.split("?")[0].split("/").pop();
            if (base) pushTarget(base, "command");
          }
        }
      }
    }
    return;
  }

  if (cmdName === "tar") {
    const isMutate = argTexts.some((a) => a === "--extract" || a === "--create" || /^-[a-zA-Z]*[xc]/.test(a));
    if (!isMutate) return;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if ((a === "-C" || a === "--directory") && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if ((a === "-f" || a === "--file") && i + 1 < args.length) {
        // `-xf archive.tar member` 中 archive 为输入，跳过 archive 参数
        i += 1;
      } else if (!a.startsWith("-")) {
        pushTarget(args[i], "command");
      }
    }
    return;
  }

  if (cmdName === "unzip") {
    if (argTexts.some((a) => a === "-l" || a === "-t" || a === "-Z")) return;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (a === "-d" && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (!a.startsWith("-") && i > 0) {
        pushTarget(args[i], "command");
      }
    }
    return;
  }

  if (cmdName === "awk" || cmdName === "gawk" || cmdName === "mawk") {
    for (const a of argTexts) {
      const m = /(?:>>?|print[^;>]*>)\s*["']([^"']+)["']/.exec(a);
      if (m) pushTarget(m[1], "awk-redirect");
    }
    return;
  }

  if (POWERSHELL_WRITE_CMDLETS.has(cmdName)) {
    const positionals = [];
    let hasExplicitPathFlag = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (
        (matchesPowerShellFlag(a, "Path") ||
          matchesPowerShellFlag(a, "LiteralPath") ||
          matchesPowerShellFlag(a, "FilePath") ||
          matchesPowerShellFlag(a, "Destination")) &&
        !a.includes(":") &&
        !a.includes("=") &&
        i + 1 < args.length
      ) {
        hasExplicitPathFlag = true;
        pushTarget(args[i + 1], "powershell-cmdlet");
        i += 1;
        continue;
      }
      if (a.startsWith("-") || a.startsWith("/")) {
        if (a.includes(":") || a.includes("=")) {
          if (
            matchesPowerShellFlag(a, "Path") ||
            matchesPowerShellFlag(a, "LiteralPath") ||
            matchesPowerShellFlag(a, "FilePath") ||
            matchesPowerShellFlag(a, "Destination")
          ) {
            hasExplicitPathFlag = true;
          }
          const val = a.slice(a.search(/[:=]/) + 1);
          if (val) pushTarget(val, "powershell-cmdlet");
        } else if (matchesPowerShellFlag(a, "Value") || matchesPowerShellFlag(a, "Encoding") || matchesPowerShellFlag(a, "InputObject")) {
          i += 1;
        }
        continue;
      }
      positionals.push(args[i]);
    }
    const multiPathCmdlet =
      cmdName === "copy-item" ||
      cmdName === "cpi" ||
      cmdName === "move-item" ||
      cmdName === "mi" ||
      cmdName === "rename-item" ||
      cmdName === "rni" ||
      cmdName === "remove-item" ||
      cmdName === "ri" ||
      cmdName === "clear-content" ||
      cmdName === "clc";
    const posTargets = multiPathCmdlet
      ? positionals
      : hasExplicitPathFlag
        ? []
        : positionals.slice(0, 1);
    for (const p of posTargets) pushTarget(p, "powershell-cmdlet");
    return;
  }

  if (cmdName === "iwr" || cmdName === "invoke-webrequest" || cmdName === "irm" || cmdName === "invoke-restmethod") {
    for (let i = 0; i < args.length; i += 1) {
      if (matchesPowerShellFlag(argTexts[i], "OutFile") && i + 1 < args.length) {
        pushTarget(args[i + 1], "powershell-cmdlet");
        i += 1;
      }
    }
    return;
  }

  if (cmdName === "start-process" || cmdName === "saps") {
    for (let i = 0; i < args.length; i += 1) {
      if ((matchesPowerShellFlag(argTexts[i], "RedirectStandardOutput") || matchesPowerShellFlag(argTexts[i], "RedirectStandardError")) && i + 1 < args.length) {
        pushTarget(args[i + 1], "start-process");
        i += 1;
      }
    }
    return;
  }

  // .NET `[IO.File]::WriteAllText('.env','x')` 等静态方法调用
  const fullHead = args.length > 0 ? `${cmdName} ${argTexts.join(" ")}` : cmdName;
  const dotnetMatch = /\[(?:system\.)?io\.file\]::(?:writeall|appendall|create|openwrite|copy|move|delete|replace)[a-z]*\(([^)]+)\)/i.exec(fullHead);
  if (dotnetMatch) {
    const argParts = dotnetMatch[1].split(",");
    for (const rawPart of argParts) {
      const cleaned = rawPart.trim().replace(/^["']|["']$/g, "");
      if (cleaned) pushTarget(cleaned, "dotnet-io");
    }
  }
}

/**
 * 对 Shell 命令执行完整 AST 解析与语义分析（提取嵌套命令、管道、写目标、混淆与内联解释器）。
 */
export function analyzeShellAst(command, options = {}) {
  const ast = options.ast ?? parseShellAst(command, options);
  const analysis = {
    ast,
    dialect: ast.dialect,
    parseError: ast.parseError,
    hasSyntaxError: Boolean(ast.parseError),
    leadingCommand: extractLeadingCommandFromAst(ast),
    commands: [],
    pipelines: [],
    redirects: [],
    writeTargets: [],
    writeTargetPaths: [],
    obfuscations: [],
    encodedCommands: [],
    dynamicEvaluations: [],
    inlineInterpreters: [],
    hasOperators: false,
    hasCommandSubstitution: false,
    hasProcessSubstitution: false,
    hasScriptBlock: false,
    hasOutputRedirect: false,
    hasDynamicWriteTarget: false,
    assignments: []
  };

  const envMap = new Map();
  const seenObf = new Set();

  const recordObfuscation = (type, raw, normalized) => {
    const key = `${type}:${raw}->${normalized}`;
    if (seenObf.has(key)) return;
    seenObf.add(key);
    analysis.obfuscations.push({ type, raw, normalized });
  };

  const inspectWordObfuscations = (word) => {
    if (!word) return;
    if (word.hasBacktickEscape) {
      recordObfuscation("powershell-backtick", word.raw, word.normalizedText);
    }
    if (!word.quoted && word.parts.some((p) => p.type === "EscapedChar") && !word.raw.includes(":\\")) {
      const cmdCandidate = normalizeCommandBasename(word.text);
      if (KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(cmdCandidate)) {
        recordObfuscation("bash-backslash", word.raw, word.text);
      }
    }
    if ((word.hasSingleQuotes || word.hasDoubleQuotes) && word.parts.length > 1 && word.parts.some((p) => p.type === "Literal")) {
      const cmdCandidate = normalizeCommandBasename(word.normalizedText);
      if (KNOWN_POWERSHELL_DEOBFUSCATED_WORDS.has(cmdCandidate)) {
        recordObfuscation("quote-splitting", word.raw, word.normalizedText);
      }
    }
  };

  const mergeInnerScript = (innerCode, innerDialect, depth, inDoubleQuotes) => {
    const subAnalysis = analyzeShellAst(innerCode, { dialect: innerDialect, depth: depth + 1 });
    if (subAnalysis.parseError && !analysis.parseError) {
      analysis.parseError = subAnalysis.parseError;
      analysis.hasSyntaxError = true;
    }
    for (const c of subAnalysis.commands) {
      analysis.commands.push({ ...c, inInlineShell: true, inDoubleQuotes: c.inDoubleQuotes || inDoubleQuotes });
    }
    analysis.pipelines.push(...subAnalysis.pipelines);
    analysis.redirects.push(...subAnalysis.redirects);
    analysis.writeTargets.push(...subAnalysis.writeTargets);
    for (const obf of subAnalysis.obfuscations) recordObfuscation(obf.type, obf.raw, obf.normalized);
    analysis.encodedCommands.push(...subAnalysis.encodedCommands);
    analysis.dynamicEvaluations.push(...subAnalysis.dynamicEvaluations);
    analysis.inlineInterpreters.push(...subAnalysis.inlineInterpreters);
    if (subAnalysis.hasDynamicWriteTarget) analysis.hasDynamicWriteTarget = true;
  };

  const visitWordParts = (word, ctx) => {
    if (!word || !Array.isArray(word.parts)) return;
    for (const part of word.parts) {
      if (part.type === "DoubleQuoted") {
        for (const inner of part.parts) {
          if (inner.type === "CommandSubstitution" || inner.type === "PowerShellSubExpr") {
            analysis.hasCommandSubstitution = true;
            if (inner.body) visitNode(inner.body, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
          } else if (inner.type === "VarExpansion" && inner.nestedSubs) {
            for (const ns of inner.nestedSubs) {
              analysis.hasCommandSubstitution = true;
              if (ns.body) visitNode(ns.body, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
            }
          }
        }
      } else if (part.type === "CommandSubstitution" || part.type === "PowerShellSubExpr") {
        if (part.type === "CommandSubstitution") analysis.hasCommandSubstitution = true;
        else analysis.hasScriptBlock = true;
        if (part.body) visitNode(part.body, { ...ctx, inSubstitution: true });
      } else if (part.type === "ProcessSubstitution") {
        analysis.hasProcessSubstitution = true;
        if (part.body) visitNode(part.body, { ...ctx, inSubstitution: true });
      } else if (part.type === "PowerShellScriptBlock" || part.type === "Subshell") {
        analysis.hasScriptBlock = true;
        if (part.body) visitNode(part.body, { ...ctx, depth: ctx.depth + 1 });
      } else if (part.type === "HereDoc" && Array.isArray(part.substitutions)) {
        for (const sub of part.substitutions) {
          analysis.hasCommandSubstitution = true;
          if (sub.body) visitNode(sub.body, { ...ctx, inSubstitution: true });
        }
      } else if (part.type === "VarExpansion" && part.nestedSubs) {
        for (const ns of part.nestedSubs) {
          analysis.hasCommandSubstitution = true;
          if (ns.body) visitNode(ns.body, { ...ctx, inSubstitution: true });
        }
      }
    }
  };

  const handleSpecialCommandSemantics = (cmdName, args, ctx) => {
    const argTexts = args.map((w) => w.normalizedText || w.text);

    // 1. CMD `set VAR=val` 与 POSIX `export VAR=val` 变量赋值追踪
    if (cmdName === "set" || cmdName === "export" || cmdName === "local" || cmdName === "declare" || cmdName === "readonly") {
      for (const a of argTexts) {
        if (a.startsWith("/")) continue;
        const eq = a.indexOf("=");
        if (eq > 0) {
          const k = a.slice(0, eq).trim();
          const v = a.slice(eq + 1).trim();
          envMap.set(k, v);
          envMap.set(k.toUpperCase(), v);
          analysis.assignments.push({ name: k, value: v });
        }
      }
    }

    // 2. 动态求值 (`iex` / `Invoke-Expression` / `eval`)
    if (cmdName === "iex" || cmdName === "invoke-expression") {
      analysis.dynamicEvaluations.push({
        kind: cmdName === "iex" ? "iex" : "invoke-expression",
        operator: cmdName,
        target: argTexts[0] ?? null,
        isDynamicTarget: true,
        depth: ctx.depth
      });
    } else if (cmdName === "eval" && args.length > 0) {
      analysis.dynamicEvaluations.push({
        kind: "eval",
        operator: "eval",
        target: argTexts.join(" "),
        isDynamicTarget: true,
        depth: ctx.depth
      });
    }

    // 3. PowerShell 编码命令参数前缀混淆 (`-e` / `-en` / `-enc` / `-encodedcommand`)
    if (POWERSHELL_HOSTS.has(cmdName)) {
      for (let i = 0; i < args.length; i += 1) {
        const flag = argTexts[i];
        if (isPowerShellEncodedFlag(flag)) {
          if (deobfuscatePowerShellText(flag).toLowerCase() !== flag.toLowerCase()) {
            recordObfuscation("encoded-flag-prefix", args[i].raw, deobfuscatePowerShellText(flag));
          }
          const inlineVal = flag.includes(":") || flag.includes("=") ? flag.slice(flag.search(/[:=]/) + 1) : (argTexts[i + 1] ?? null);
          const decoded = tryDecodeEncodedCommand(inlineVal);
          analysis.encodedCommands.push({ command: cmdName, flag, payload: inlineVal, decoded });
          if (decoded) {
            mergeInnerScript(decoded, "powershell", ctx.depth, args[i + 1]?.hasDoubleQuotes ?? false);
          }
        } else if (isPowerShellCommandFlag(flag)) {
          const inlineCode = flag.includes(":") || flag.includes("=") ? flag.slice(flag.search(/[:=]/) + 1) : (argTexts[i + 1] ?? "");
          if (inlineCode) {
            analysis.inlineInterpreters.push({
              command: cmdName,
              flag,
              code: inlineCode,
              isDynamic: Boolean(args[i + 1]?.hasVariable),
              kind: "shell"
            });
            mergeInnerScript(inlineCode, "powershell", ctx.depth, Boolean(args[i + 1]?.hasDoubleQuotes));
            if (!flag.includes(":") && !flag.includes("=")) i += 1;
          }
        }
      }
    }

    // 4. `Start-Process powershell -ArgumentList "-Command ..."`
    if (cmdName === "start-process" || cmdName === "saps") {
      const targetExe = normalizeCommandBasename(argTexts[0] ?? "");
      const isShellTarget = POWERSHELL_HOSTS.has(targetExe) || BASH_SHELL_HOSTS.has(targetExe) || targetExe === "cmd" || targetExe === "cmd.exe";
      for (let i = 0; i < args.length; i += 1) {
        if (matchesPowerShellFlag(argTexts[i], "ArgumentList") && i + 1 < args.length && isShellTarget) {
          const argStr = argTexts[i + 1];
          const stripped = argStr.replace(/^\s*(?:[-/](?:c|co|com|comm|comma|comman|command|k)\s+)/i, "");
          const innerDialect = POWERSHELL_HOSTS.has(targetExe) ? "powershell" : "bash";
          mergeInnerScript(stripped, innerDialect, ctx.depth, Boolean(args[i + 1]?.hasDoubleQuotes));
          i += 1;
        }
      }
    }

    // 5. Bash / CMD 内联壳 (`bash -c`, `sh -c`, `cmd /c`)
    if (BASH_SHELL_HOSTS.has(cmdName) || cmdName === "cmd" || cmdName === "cmd.exe") {
      for (let i = 0; i < args.length; i += 1) {
        const a = argTexts[i];
        const isInlineFlag = cmdName.startsWith("cmd")
          ? /^\/[ckr]$/i.test(a)
          : (a === "-c" || /^-[a-zA-Z]*c$/.test(a));
        if (isInlineFlag && i + 1 < args.length) {
          const code = cmdName.startsWith("cmd") && args.length > i + 2 && !args[i + 1].quoted
            ? argTexts.slice(i + 1).join(" ")
            : argTexts[i + 1];
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: a,
            code,
            isDynamic: Boolean(args[i + 1]?.hasVariable),
            kind: "shell"
          });
          mergeInnerScript(code, "bash", ctx.depth, Boolean(args[i + 1]?.hasDoubleQuotes));
          break;
        }
      }
    }

    // 6. 脚本解释器 (`node -e`, `python -c`, `ruby -e`, `perl -e`)
    if (SCRIPT_INTERPRETERS.has(cmdName)) {
      for (let i = 0; i < args.length; i += 1) {
        const a = argTexts[i];
        if (a === "-e" || a === "-c" || a === "-r" || a === "--eval" || a === "eval") {
          const code = argTexts[i + 1] ?? "";
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: a,
            code,
            isDynamic: Boolean(args[i + 1]?.hasVariable),
            kind: "script"
          });
          break;
        }
      }
    }

    // 7. 包装命令穿透 (`sudo rm -rf /`, `xargs rm -rf`, `find . -exec rm -rf {} ;`)
    if (WRAPPER_COMMANDS.has(cmdName) && args.length > 0) {
      let idx = 0;
      while (idx < args.length && argTexts[idx].startsWith("-")) {
        if ((argTexts[idx] === "-u" || argTexts[idx] === "-g" || argTexts[idx] === "-n") && idx + 1 < args.length) idx += 2;
        else idx += 1;
      }
      if (idx < args.length && !args[idx].hasCommandSubstitution) {
        const innerName = normalizeCommandBasename(argTexts[idx]);
        const innerArgs = args.slice(idx + 1);
        if (innerName) {
          analysis.commands.push({
            name: innerName,
            rawName: args[idx].raw,
            args: innerArgs.map((w) => w.normalizedText || w.text),
            rawArgs: innerArgs,
            assignments: [],
            redirects: [],
            depth: ctx.depth + 1,
            inSubstitution: ctx.inSubstitution,
            inInlineShell: ctx.inInlineShell,
            inDoubleQuotes: ctx.inDoubleQuotes
          });
          extractCommandWriteTargets(innerName, innerArgs, envMap, analysis);
        }
      }
    }
    if (cmdName === "find") {
      for (let i = 0; i < args.length; i += 1) {
        const low = argTexts[i].toLowerCase();
        if (low === "-exec" || low === "-execdir" || low === "-ok" || low === "-okdir") {
          const subArgs = [];
          for (let j = i + 1; j < args.length; j += 1) {
            if (argTexts[j] === ";" || argTexts[j] === "+") break;
            subArgs.push(args[j]);
          }
          if (subArgs.length > 0) {
            const subName = normalizeCommandBasename(subArgs[0].normalizedText || subArgs[0].text);
            analysis.commands.push({
              name: subName,
              rawName: subArgs[0].raw,
              args: subArgs.slice(1).map((w) => w.normalizedText || w.text),
              rawArgs: subArgs.slice(1),
              assignments: [],
              redirects: [],
              depth: ctx.depth + 1,
              inSubstitution: ctx.inSubstitution,
              inInlineShell: ctx.inInlineShell,
              inDoubleQuotes: ctx.inDoubleQuotes
            });
            handleSpecialCommandSemantics(subName, subArgs.slice(1), { ...ctx, depth: ctx.depth + 1 });
          }
        }
      }
    }
  };

  const visitNode = (node, ctx) => {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "Program":
        if (node.body) visitNode(node.body, ctx);
        break;
      case "List":
        analysis.hasOperators = true;
        for (let i = 0; i < node.items.length; i += 1) {
          visitNode(node.items[i], ctx);
        }
        // 处理多行 `powershell\n-enc ...` 跨行参数拆分情况
        for (let i = 0; i + 1 < node.items.length; i += 1) {
          const prev = node.items[i];
          const next = node.items[i + 1];
          if (
            prev?.type === "Command" &&
            next?.type === "Command" &&
            prev.name &&
            next.name &&
            POWERSHELL_HOSTS.has(normalizeCommandBasename(prev.name.normalizedText)) &&
            isPowerShellEncodedFlag(next.name.normalizedText)
          ) {
            const flag = next.name.normalizedText;
            const payload = next.args[0]?.normalizedText ?? null;
            const decoded = tryDecodeEncodedCommand(payload);
            analysis.encodedCommands.push({
              command: normalizeCommandBasename(prev.name.normalizedText),
              flag,
              payload,
              decoded
            });
          }
        }
        break;
      case "LogicalExpr":
        analysis.hasOperators = true;
        visitNode(node.left, ctx);
        visitNode(node.right, ctx);
        break;
      case "Pipeline": {
        analysis.hasOperators = true;
        const pipeCommands = [];
        for (const cmdNode of node.commands) {
          visitNode(cmdNode, ctx);
          if (cmdNode.type === "Command" && cmdNode.name) {
            pipeCommands.push({
              name: normalizeCommandBasename(cmdNode.name.normalizedText || cmdNode.name.text),
              args: cmdNode.args.map((w) => w.normalizedText || w.text),
              node: cmdNode
            });
          } else if (cmdNode.type === "PowerShellCall" && cmdNode.target?.type === "Word") {
            pipeCommands.push({
              name: normalizeCommandBasename(cmdNode.target.normalizedText || cmdNode.target.text),
              args: cmdNode.args.map((w) => w.normalizedText || w.text),
              node: cmdNode
            });
          }
        }
        analysis.pipelines.push({
          operators: node.operators,
          commands: pipeCommands,
          depth: ctx.depth
        });
        break;
      }
      case "Subshell":
      case "CommandGroup":
      case "PowerShellScriptBlock":
      case "PowerShellSubExpr":
      case "ProcessSubstitution":
      case "CommandSubstitution":
        if (node.type === "ProcessSubstitution") analysis.hasProcessSubstitution = true;
        else if (node.type === "CommandSubstitution") analysis.hasCommandSubstitution = true;
        else analysis.hasScriptBlock = true;
        if (node.body) visitNode(node.body, { ...ctx, depth: ctx.depth + 1 });
        break;
      case "PowerShellCall": {
        const targetIsWord = node.target?.type === "Word";
        const targetName = targetIsWord ? normalizeCommandBasename(node.target.normalizedText || node.target.text) : null;
        const isDynamicTarget = !targetIsWord || Boolean(node.target?.hasVariable) || Boolean(node.target?.hasSubExpr) || Boolean(node.target?.hasCommandSubstitution) || targetName === "iex" || targetName === "invoke-expression";
        analysis.dynamicEvaluations.push({
          kind: "powershell-call",
          operator: node.operator,
          target: targetName,
          isDynamicTarget,
          depth: ctx.depth
        });
        if (targetIsWord) {
          inspectWordObfuscations(node.target);
          visitWordParts(node.target, ctx);
          analysis.commands.push({
            name: targetName,
            rawName: node.target.raw,
            args: node.args.map((w) => w.normalizedText || w.text),
            rawArgs: node.args,
            assignments: [],
            redirects: node.redirects,
            depth: ctx.depth,
            inSubstitution: ctx.inSubstitution,
            inInlineShell: ctx.inInlineShell,
            inDoubleQuotes: ctx.inDoubleQuotes
          });
          handleSpecialCommandSemantics(targetName, node.args, ctx);
          extractCommandWriteTargets(targetName, node.args, envMap, analysis);
        } else if (node.target) {
          visitNode(node.target, { ...ctx, depth: ctx.depth + 1 });
        }
        for (const arg of node.args) {
          inspectWordObfuscations(arg);
          visitWordParts(arg, ctx);
        }
        for (const redir of node.redirects) visitRedirect(redir, targetName ?? "&", ctx);
        break;
      }
      case "Command": {
        for (const a of node.assignments) {
          const val = a.value?.normalizedText ?? a.value?.text ?? "";
          envMap.set(a.name, val);
          envMap.set(a.name.toUpperCase(), val);
          analysis.assignments.push({ name: a.name, value: val });
          if (a.value) visitWordParts(a.value, ctx);
        }
        const cmdName = node.name ? normalizeCommandBasename(node.name.normalizedText || node.name.text) : "";
        if (node.name) {
          inspectWordObfuscations(node.name);
          visitWordParts(node.name, ctx);
        }
        for (const arg of node.args) {
          inspectWordObfuscations(arg);
          visitWordParts(arg, ctx);
        }
        if (cmdName) {
          analysis.commands.push({
            name: cmdName,
            rawName: node.name.raw,
            args: node.args.map((w) => w.normalizedText || w.text),
            rawArgs: node.args,
            assignments: node.assignments,
            redirects: node.redirects,
            depth: ctx.depth,
            inSubstitution: ctx.inSubstitution,
            inInlineShell: ctx.inInlineShell,
            inDoubleQuotes: ctx.inDoubleQuotes
          });
          handleSpecialCommandSemantics(cmdName, node.args, ctx);
          extractCommandWriteTargets(cmdName, node.args, envMap, analysis);
        }
        for (const redir of node.redirects) visitRedirect(redir, cmdName, ctx);
        break;
      }
      default:
        break;
    }
  };

  const visitRedirect = (redir, cmdName, ctx) => {
    analysis.redirects.push(redir);
    if (redir.heredoc) {
      for (const sub of redir.heredoc.substitutions ?? []) {
        analysis.hasCommandSubstitution = true;
        if (sub.body) visitNode(sub.body, { ...ctx, inSubstitution: true });
      }
    }
    if (redir.target) visitWordParts(redir.target, ctx);
    if (redir.isOutput && !redir.isFdDup && !redir.isDevNull) {
      analysis.hasOutputRedirect = true;
      if (redir.target) {
        if (redir.target.hasVariable && expandWordVariables(redir.target.text, envMap).length === 0) {
          analysis.hasDynamicWriteTarget = true;
        }
        for (const cand of collectTargetCandidates(redir.target, envMap)) {
          analysis.writeTargets.push({
            path: cand,
            source: "redirect",
            command: cmdName,
            operator: redir.operator
          });
        }
      }
    }
  };

  visitNode(ast, {
    depth: 0,
    inSubstitution: false,
    inInlineShell: false,
    inDoubleQuotes: false
  });

  // 汇总并去重写入目标路径（同步产出反斜杠展开形态以阻断 `.e\nv` 绕过同时保留 Windows `C:\...` 路径）
  const pathSet = new Set();
  for (const item of analysis.writeTargets) {
    const p = item.path;
    if (!p) continue;
    pathSet.add(p);
    if (p.includes("\\")) {
      const unescaped = p.replace(/\\(.)/g, "$1");
      if (unescaped && unescaped !== p) pathSet.add(unescaped);
    }
  }
  analysis.writeTargetPaths = [...pathSet];
  return analysis;
}

const SIGNATURE_SUBCOMMAND_TOOLS = new Set([
  "cargo", "pip", "pip3", "docker", "podman", "kubectl", "helm",
  "terraform", "gh", "reg", "dotnet", "az", "aws", "gcloud",
  "winget", "choco", "scoop"
]);

const SIGNATURE_OPAQUE_PIPE_COMMANDS = new Set([
  "curl", "wget", "iwr", "invoke-webrequest", "irm", "invoke-restmethod",
  "bash", "sh", "zsh", "dash", "ash", "ksh", "mksh",
  "pwsh", "pwsh.exe", "powershell", "powershell.exe", "cmd", "cmd.exe",
  "iex", "invoke-expression", "eval", "node", "nodejs",
  "python", "python3", "python2", "ruby", "perl", "php"
]);

function extractGitSignature(args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace" || arg === "--super-prefix" || arg === "--config-env") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    const sub = arg.toLowerCase();
    const rest = args.slice(i + 1);
    if (sub === "reset" && rest.includes("--hard")) return "git reset --hard";
    if (sub === "clean" && rest.some((a) => a === "--force" || (!a.startsWith("--") && /^-[a-z]*f/i.test(a)))) {
      return "git clean --force";
    }
    if (sub === "restore") {
      const preDash = [];
      for (const a of rest) {
        if (a === "--") break;
        preDash.push(a);
      }
      const hasStaged = preDash.some((a) => a === "--staged" || (!a.startsWith("--") && /^-[a-zA-Z]*S/.test(a)));
      const hasWorktree = preDash.some((a) => a === "--worktree" || (!a.startsWith("--") && /^-[a-zA-Z]*W/.test(a)));
      return hasStaged && !hasWorktree ? "git restore --staged" : "git restore";
    }
    return `git ${sub}`;
  }
  return "git";
}

function singleCommandSignature(cmd) {
  const name = cmd.name;
  const args = cmd.args ?? [];
  if (name === "git") return extractGitSignature(args);
  if (name === "npm" || name === "pnpm" || name === "yarn") {
    const pos = args.filter((a) => a && !a.startsWith("-"));
    const sub = (pos[0] ?? "").toLowerCase();
    if ((sub === "run" || sub === "run-script") && pos[1]) {
      return `${name} run ${pos[1].toLowerCase()}`;
    }
    return sub ? `${name} ${sub}` : name;
  }
  if (SIGNATURE_SUBCOMMAND_TOOLS.has(name)) {
    const sub = args.find((a) => a && !a.startsWith("-"));
    return sub ? `${name} ${sub.toLowerCase()}` : name;
  }
  if (name === "remove-item" || name === "ri" || name === "rm" || name === "del" || name === "erase" || name === "rd" || name === "rmdir") {
    const flags = new Set();
    for (const arg of args) {
      if (arg === "--") break;
      const low = arg.toLowerCase();
      if (
        low === "--recursive" ||
        low === "/s" ||
        /^[-/](?:r|re|rec|recu|recur|recurs|recurse)$/i.test(low) ||
        (!low.startsWith("--") && /^-[a-z]*r[a-z]*$/i.test(low))
      ) {
        flags.add("-r");
      }
      if (
        low === "--force" ||
        low === "/q" ||
        /^[-/](?:f|fo|for|forc|force)$/i.test(low) ||
        (!low.startsWith("--") && /^-[a-z]*f[a-z]*$/i.test(low))
      ) {
        flags.add("-f");
      }
    }
    if (flags.size === 0) return name;
    return `${name} ${[...flags].sort().join(" ")}`;
  }
  if (name === "start-process" || name === "saps") {
    for (let i = 0; i < args.length; i += 1) {
      const low = args[i].toLowerCase();
      if ((/^[-/](?:v|ve|ver|verb)$/.test(low) && String(args[i + 1] ?? "").toLowerCase() === "runas") || /^[-/](?:v|ve|ver|verb)[:=]runas$/i.test(low)) {
        return `${name} -verb:runas`;
      }
    }
  }
  return name;
}

/**
 * 基于 Shell AST 提取供会话级审批记忆规则使用的规范化命令签名。
 * 简单命令提取命令前缀与危险子命令/标志（如 `git push`、`npm run build`、`remove-item -f -r`）；
 * 含串联/重定向/命令替换/混淆/语法错误的复杂命令返回确定性哈希签名，防止过宽放行。
 *
 * @param {string} command
 * @param {string | { dialect?: string }} [dialectOrOptions]
 * @returns {string}
 */
export function extractCommandApprovalSignature(command, dialectOrOptions = "auto") {
  const raw = typeof command === "string" ? command.trim() : String(command ?? "").trim();
  if (!raw) return "";
  const dialect =
    typeof dialectOrOptions === "string"
      ? dialectOrOptions
      : (dialectOrOptions?.dialect ?? "auto");
  const analysis = analyzeShellAst(raw, dialect && dialect !== "auto" ? { dialect } : {});
  const hashOpaque = () =>
    `expr:${createHash("sha256").update(raw.replace(/\s+/g, " ")).digest("hex").slice(0, 16)}`;

  if (
    analysis.parseError ||
    analysis.hasCommandSubstitution ||
    analysis.hasProcessSubstitution ||
    analysis.hasScriptBlock ||
    analysis.hasOutputRedirect ||
    analysis.hasDynamicWriteTarget ||
    analysis.dynamicEvaluations.length > 0 ||
    analysis.encodedCommands.length > 0 ||
    analysis.obfuscations.length > 0
  ) {
    return hashOpaque();
  }

  const body = analysis.ast?.body;
  if (!body) return hashOpaque();

  if (
    body.type === "Pipeline" &&
    !body.negated &&
    analysis.commands.length === body.commands.length &&
    body.commands.length <= 4 &&
    body.commands.every((n) => n.type === "Command" && n.assignments.length === 0 && n.name && !n.name.hasVariable)
  ) {
    if (analysis.commands.some((c) => SIGNATURE_OPAQUE_PIPE_COMMANDS.has(c.name))) {
      return hashOpaque();
    }
    return `pipe:${analysis.commands.map((c) => singleCommandSignature(c)).join("|")}`;
  }

  if (
    body.type !== "Command" ||
    analysis.commands.length !== 1 ||
    body.assignments.length > 0 ||
    body.name?.hasVariable
  ) {
    return hashOpaque();
  }

  return singleCommandSignature(analysis.commands[0]);
}
