import {
  analyzeShellAst,
  extractLeadingCommandFromAst,
  parseShellAst
} from "./shell-ast.mjs";

// 受限 Shell 确定性白名单：仅当命令经 AST 解析确认属于无副作用只读命令（或安全 git 只读子命令）时判为 LOW；
// 任何未知可执行文件、语法错误、未闭合引号/括号或命令替换均回退为非白名单（fail-closed）。

const READ_COMMANDS = new Set([
  "ls", "dir", "cat", "type", "head", "tail", "wc", "grep",
  "where", "which", "uniq", "cut", "tr", "echo", "printf",
  "pwd", "cd", "date", "stat", "file", "du", "df", "free", "basename",
  "dirname", "realpath", "readlink", "expr", "test", "[", "true", "false"
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files",
  "ls-tree", "describe", "shortlog", "blame", "grep"
]);

const GIT_BRANCH_MUTATING_LONG = new Set([
  "--delete", "--move", "--copy", "--force", "--create-reflog",
  "--edit-description", "--set-upstream-to", "--unset-upstream",
  "--track", "--no-track"
]);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--contains", "--no-contains", "--merged", "--no-merged",
  "--points-at", "--sort", "--format", "--color", "--column", "--abbrev"
]);

const GIT_TAG_MUTATING_LONG = new Set([
  "--delete", "--annotate", "--sign", "--local-user", "--force",
  "--file", "--edit", "--cleanup", "--create-reflog"
]);
const GIT_TAG_VALUE_FLAGS = new Set([
  "--contains", "--no-contains", "--merged", "--no-merged",
  "--points-at", "--sort", "--format", "--color", "--column"
]);

const FIND_VALUE_PREDICATES = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
  "-regex", "-iregex", "-lname", "-ilname", "-type", "-maxdepth", "-mindepth"
]);

/**
 * 检查 git branch / tag 是否严格处于只读查询形态（拦截创建分支、打标签及各类修改/删除参数）。
 */
function isReadOnlyBranchOrTag(sub, rest) {
  let hasListOrVerify = false;
  const mutatingShortRe = sub === "branch" ? /^-[a-zA-Z]*[dDmMfCu]/ : /^-[a-zA-Z]*[dDasufmFe]/;
  const mutatingLong = sub === "branch" ? GIT_BRANCH_MUTATING_LONG : GIT_TAG_MUTATING_LONG;
  const valueFlags = sub === "branch" ? GIT_BRANCH_VALUE_FLAGS : GIT_TAG_VALUE_FLAGS;

  for (let i = 0; i < rest.length; i += 1) {
    const raw = String(rest[i] ?? "").replace(/^["']|["']$/g, "");
    if (!raw) continue;
    if (raw === "--") return false;
    if (raw.startsWith("-")) {
      const flagName = raw.split("=")[0];
      if (mutatingLong.has(flagName)) return false;
      if (flagName.startsWith("--")) {
        if (flagName === "--list" || (sub === "tag" && flagName === "--verify")) {
          hasListOrVerify = true;
        }
        if (valueFlags.has(flagName) && !raw.includes("=")) {
          i += 1;
        }
        continue;
      }
      if (mutatingShortRe.test(flagName)) return false;
      if (flagName.includes("l") || (sub === "tag" && flagName.includes("v"))) {
        hasListOrVerify = true;
      }
      if (sub === "tag" && /^-n\d*$/.test(flagName) && flagName === "-n") {
        // `-n` 可带可选数字（如 `-n 5`），若下一项是纯数字则跳过
        if (i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) i += 1;
      }
      continue;
    }
    // 非选项位置参数：仅当显式 --list / -l（或 git tag -v）时才允许作为过滤模式/校验对象
    if (!hasListOrVerify) return false;
  }
  return true;
}

/** 基于 AST 参数检查 git 子命令是否只读。 */
function isReadOnlyGitArgs(args) {
  if (args.length === 0) return true;
  const first = args[0];
  if (first.startsWith("-")) {
    return args.length === 1 && (first === "--version" || first === "--help" || first === "-v" || first === "-h");
  }
  const sub = first.toLowerCase();
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--") break;
    const low = arg.toLowerCase();
    if (low === "--output" || low.startsWith("--output=") || low === "--ext-diff") {
      return false;
    }
  }
  if (SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch" || sub === "tag") return isReadOnlyBranchOrTag(sub, rest);
  if (sub === "remote") return !rest.some((part) => /^(add|remove|rm|set-url|rename|prune|update)$/i.test(part));
  if (sub === "config") {
    return rest.length <= 1 || rest.some((part) => part === "--list" || part === "--get" || part === "--get-all" || part === "-l");
  }
  return false;
}

/** `rg` 严禁携带 `--pre` / `--pre-glob` 参数（引号内字面量检索不受误伤）。 */
function isReadOnlyRgArgs(args) {
  for (const arg of args) {
    if (arg === "--") break;
    const low = arg.toLowerCase();
    if (low === "--pre" || low.startsWith("--pre=") || low === "--pre-glob" || low.startsWith("--pre-glob=")) {
      return false;
    }
  }
  return true;
}

/** `find` 仅允许无 -delete/-exec/-execdir/-ok/-okdir/-fprint/-fprint0/-fprintf/-fls 的只读检索形态。 */
function isReadOnlyFindArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const low = args[i].toLowerCase();
    if (FIND_VALUE_PREDICATES.has(low)) {
      i += 1;
      continue;
    }
    if (/^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(low)) {
      return false;
    }
  }
  return true;
}

/** `sort` 仅在无 `-o` / `--output` 写文件参数时视为只读。 */
function isReadOnlySortArgs(args) {
  for (const arg of args) {
    if (arg === "--") break;
    const low = arg.toLowerCase();
    if (low === "--output" || low.startsWith("--output=")) return false;
    if (!low.startsWith("--") && /^-[a-z]*o/i.test(arg)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Legacy 文本剥离与白名单基线（保留供 eval:bench 定量对比）
// ---------------------------------------------------------------------------

function stripQuotedLiteralsLegacy(command) {
  let out = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      out += command[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return quote ? null : out;
}

const RAW_SUBSTITUTION_RE = /[\r\n\0]|`|\$\(|<\(|>\(/;
const UNQUOTED_CHAIN_RE = /&&|\|\||[;|]|(?<![<>])&|&>|>&(?![0-9-])/;

function hasUnsafeShellSyntaxLegacy(command) {
  const text = String(command ?? "");
  if (RAW_SUBSTITUTION_RE.test(text)) return true;
  const unquoted = stripQuotedLiteralsLegacy(text);
  if (unquoted === null) return true;
  if (UNQUOTED_CHAIN_RE.test(unquoted)) return true;
  const sanitized = unquoted
    .replace(/(?:^|\s)2>\/dev\/null(?=$|\s)/gi, " ")
    .replace(/(?:^|\s)[0-2]?[<>]&(?:[0-9]+|-)(?=$|\s)/g, " ");
  return /(?:^|[^<])>>?/.test(sanitized);
}

function leadingCommandTokenLegacy(command) {
  const trimmed = String(command ?? "").trim().replace(/^\s*\(?\s*/, "");
  if (!trimmed) return null;
  let first;
  const quoted = trimmed.match(/^(["'])(.*?)\1/);
  if (quoted) first = quoted[2];
  else first = trimmed.split(/\s+/)[0] ?? "";
  const token = first.replace(/^["']|["']$/g, "");
  if (token.includes("/") || token.includes("\\")) return (token.split(/[\\/]/).pop() ?? token).toLowerCase();
  return token.toLowerCase();
}

export function isAllowlistedCommandLegacy(command, extraCommands = []) {
  if (hasUnsafeShellSyntaxLegacy(command)) return false;
  const token = leadingCommandTokenLegacy(command);
  if (!token) return false;
  if (READ_COMMANDS.has(token)) return true;
  const text = String(command ?? "");
  if (token === "rg") return !/(?:^|\s)["']?--pre(?:-glob)?(?:=|\s|$|["'])/i.test(text);
  if (token === "find" && !/-delete\b|-exec\b|-execdir\b|-ok\b|-okdir\b|-fprint(?:0|f)?\b|-fls\b/i.test(text.trim())) return true;
  if (token === "sort" && !/(?:^|\s)(?:-o|--output(?:=|\s|$))/i.test(text.trim())) return true;
  if (token === "env" && text.trim().split(/\s+/).length <= 1) return true;
  if (Array.isArray(extraCommands) && extraCommands.some((name) => String(name).toLowerCase() === token)) return true;
  if (token === "git") {
    if (/--output(?:=|\s|$)/i.test(text)) return false;
    const parts = text.trim().split(/\s+/);
    const sub = (parts[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
    if (!sub || SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
    if (sub === "branch" || sub === "tag") return isReadOnlyBranchOrTag(sub, parts.slice(2));
    if (sub === "remote") return !parts.slice(2).some((part) => /^(add|remove|rm|set-url|rename)$/i.test(part));
    if (sub === "config") {
      const rest = parts.slice(2);
      return rest.length <= 1 || rest.some((part) => part === "--list" || part === "--get" || part === "--get-all");
    }
  }
  return false;
}

/**
 * 基于 AST 提取命令的首个可执行词元并规范化为小写命令 basename。
 */
export function leadingCommandToken(command) {
  const ast = parseShellAst(command);
  return extractLeadingCommandFromAst(ast);
}

/**
 * 基于语法树 AST 判定命令是否为确定性的只读安全命令。
 * 支持 `options.engine = "ast" | "legacy"`；遇到语法错误（`parseError`）、命令替换、重定向、
 * 环境变量前缀赋值或混淆逃逸时一律 fail-closed 返回 `false`。
 */
export function isAllowlistedCommand(command, extraCommands = [], options = {}) {
  if (options?.engine === "legacy") {
    return isAllowlistedCommandLegacy(command, extraCommands);
  }
  const analysis = options?.analysis ?? analyzeShellAst(command);
  if (analysis.parseError) return false;
  if (
    analysis.hasOperators ||
    analysis.hasCommandSubstitution ||
    analysis.hasProcessSubstitution ||
    analysis.hasScriptBlock ||
    analysis.hasOutputRedirect ||
    analysis.hasDynamicWriteTarget ||
    analysis.dynamicEvaluations.length > 0 ||
    analysis.inlineInterpreters.length > 0 ||
    analysis.encodedCommands.length > 0 ||
    analysis.obfuscations.length > 0
  ) {
    return false;
  }
  const body = analysis.ast?.body;
  if (!body || body.type !== "Command" || analysis.commands.length !== 1) return false;
  if (body.assignments.length > 0) return false;
  if (body.name?.hasVariable) return false;

  const cmd = analysis.commands[0];
  const token = cmd.name;
  if (!token) return false;
  if (READ_COMMANDS.has(token)) return true;
  if (token === "rg") return isReadOnlyRgArgs(cmd.args);
  if (token === "find") return isReadOnlyFindArgs(cmd.args);
  if (token === "sort") return isReadOnlySortArgs(cmd.args);
  if (token === "env") return cmd.args.length === 0;
  if (Array.isArray(extraCommands) && extraCommands.some((name) => String(name).toLowerCase() === token)) return true;
  if (token === "git") return isReadOnlyGitArgs(cmd.args);
  return false;
}
