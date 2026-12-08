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

const POWERSHELL_READ_COMMANDS = new Set([
  "get-childitem", "gci",
  "get-content", "gc",
  "select-string", "sls",
  "test-path",
  "resolve-path", "rvpa",
  "get-location", "gl",
  "get-item", "gi",
  "get-itemproperty", "gp",
  "get-date",
  "get-process", "gps",
  "select-object", "select",
  "where-object", "where", "?",
  "sort-object",
  "measure-object", "measure",
  "format-table", "ft",
  "format-list", "fl",
  "out-string",
  "write-output",
  "join-path",
  "split-path",
  "convertfrom-json",
  "convertto-json"
]);

const SAFE_NPM_RUN_SCRIPTS = new Set(["test", "build", "check", "typecheck", "lint"]);

const SAFE_CARGO_FLAGS = new Set([
  "--offline", "--locked", "--frozen", "--lib", "--bins", "--tests",
  "--all-targets", "--workspace", "--no-run", "--quiet", "-q", "--", "--nocapture"
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"
]);
const GIT_GLOBAL_VALUE_PREFIXES = [
  "--git-dir=", "--work-tree=", "--namespace=", "--super-prefix=", "--config-env="
];
const GIT_GLOBAL_BOOL_FLAGS = new Set([
  "--no-pager", "--literal-pathspecs", "--no-optional-locks", "--paginate", "-P", "-p",
  "--bare", "--no-replace-objects", "--icase-pathspecs", "--glob-pathspecs", "--noglob-pathspecs"
]);
const DANGEROUS_GIT_CONFIG_KEY_RE =
  /^(?:alias\.|core\.fsmonitor|core\.pager|core\.sshcommand|core\.editor|core\.askpass|diff\.external|credential\.|pager\.|protocol\.|uploadpack\.|receivepack\.)/i;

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

/** 基于 AST 参数跳过安全 git 全局选项并检查子命令是否只读。 */
function isReadOnlyGitArgs(args) {
  if (args.length === 0) return true;
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx];
    if (arg === "--") return false;
    if (arg === "--version" || arg === "--help" || arg === "-v" || arg === "-h") {
      return idx === args.length - 1;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      if (idx + 1 >= args.length) return false;
      const val = args[idx + 1];
      if (arg === "-c" && DANGEROUS_GIT_CONFIG_KEY_RE.test(String(val ?? "").trim())) {
        return false;
      }
      idx += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      if (DANGEROUS_GIT_CONFIG_KEY_RE.test(arg.slice(2).trim())) return false;
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_BOOL_FLAGS.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    break;
  }
  if (idx >= args.length) return false;
  const sub = args[idx].toLowerCase();
  const rest = args.slice(idx + 1);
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
export function leadingCommandToken(command, options = {}) {
  const ast = parseShellAst(command, options?.dialect ? { dialect: options.dialect } : {});
  return extractLeadingCommandFromAst(ast);
}

function isDevVersionProbe(token, args) {
  if (args.length !== 1) return false;
  const flag = args[0];
  if (token === "node" || token === "npm") return flag === "-v" || flag === "--version";
  if (token === "cargo" || token === "rustc") return flag === "--version" || flag === "-V";
  if (token === "python" || token === "python3" || token === "py") return flag === "--version" || flag === "-V";
  return false;
}

function isSafeCargoCheckArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-p" || arg === "--package") {
      if (i + 1 >= args.length || args[i + 1].startsWith("-")) return false;
      i += 1;
      continue;
    }
    if (SAFE_CARGO_FLAGS.has(arg)) continue;
    return false;
  }
  return true;
}

function isDevTaskCommand(token, args) {
  if (token === "npm") {
    if (args.length === 1 && args[0].toLowerCase() === "test") return true;
    if (args.length === 2 && args[0].toLowerCase() === "run" && SAFE_NPM_RUN_SCRIPTS.has(args[1].toLowerCase())) {
      return true;
    }
    return false;
  }
  if (token === "npx") {
    return args.length === 2 && args[0].toLowerCase() === "tsc" && args[1].toLowerCase() === "--noemit";
  }
  if (token === "cargo" && args.length >= 1) {
    const sub = args[0].toLowerCase();
    if (sub === "test" || sub === "check") {
      return isSafeCargoCheckArgs(args.slice(1));
    }
  }
  return false;
}

function classifySingleAstCommand(cmd, extraCommands, options = {}) {
  const token = cmd.name;
  if (!token) return { allowlisted: false, category: null };
  if (READ_COMMANDS.has(token)) {
    return { allowlisted: true, category: "read" };
  }
  if (token === "sort") {
    return isReadOnlySortArgs(cmd.args)
      ? { allowlisted: true, category: "read" }
      : { allowlisted: false, category: null };
  }
  if (POWERSHELL_READ_COMMANDS.has(token)) {
    if (cmd.args.some((a) => /^[-/]outfile(?:[:=]|$)/i.test(a))) {
      return { allowlisted: false, category: null };
    }
    return { allowlisted: true, category: "read" };
  }
  if (token === "rg") {
    return isReadOnlyRgArgs(cmd.args)
      ? { allowlisted: true, category: "read" }
      : { allowlisted: false, category: null };
  }
  if (token === "find") {
    return isReadOnlyFindArgs(cmd.args)
      ? { allowlisted: true, category: "read" }
      : { allowlisted: false, category: null };
  }
  if (token === "env") {
    return cmd.args.length === 0
      ? { allowlisted: true, category: "read" }
      : { allowlisted: false, category: null };
  }
  if (token === "git") {
    return isReadOnlyGitArgs(cmd.args)
      ? { allowlisted: true, category: "read" }
      : { allowlisted: false, category: null };
  }
  if (Array.isArray(extraCommands) && extraCommands.some((name) => String(name).toLowerCase() === token)) {
    return { allowlisted: true, category: "extra" };
  }
  if (options?.allowDevCommands !== false) {
    if (isDevVersionProbe(token, cmd.args)) {
      return { allowlisted: true, category: "dev-version" };
    }
    if (!options?.inPipeline && isDevTaskCommand(token, cmd.args)) {
      return { allowlisted: true, category: "dev-task" };
    }
  }
  return { allowlisted: false, category: null };
}

function isPlainStaticAstCommand(node) {
  return (
    node?.type === "Command" &&
    node.assignments.length === 0 &&
    Boolean(node.name) &&
    !node.name.hasVariable
  );
}

function countSafeReadAstCommands(node) {
  if (isPlainStaticAstCommand(node)) return 1;
  if (
    node?.type === "Pipeline" &&
    !node.negated &&
    Array.isArray(node.commands) &&
    node.commands.length >= 2 &&
    node.commands.every(isPlainStaticAstCommand)
  ) {
    return node.commands.length;
  }
  return -1;
}

function classifyAllowlistedReadList(commands, extraCommands, options) {
  let seenDevVersion = false;
  for (const cmd of commands) {
    const match = classifySingleAstCommand(cmd, extraCommands, { ...options, inPipeline: true });
    if (!match.allowlisted) return { allowlisted: false, category: null };
    if (match.category === "dev-version") seenDevVersion = true;
  }
  return { allowlisted: true, category: seenDevVersion ? "dev-version" : "read" };
}

/**
 * 基于语法树 AST 判定命令是否命中确定性只读/开发白名单并返回命中类别。
 *
 * @param {string} command
 * @param {string[]} [extraCommands]
 * @param {{ engine?: "ast" | "legacy"; dialect?: string; analysis?: any; allowDevCommands?: boolean }} [options]
 * @returns {{ allowlisted: boolean; category: "read" | "extra" | "dev-version" | "dev-task" | null }}
 */
export function classifyAllowlistCommand(command, extraCommands = [], options = {}) {
  if (options?.engine === "legacy") {
    const ok = isAllowlistedCommandLegacy(command, extraCommands);
    return { allowlisted: ok, category: ok ? "read" : null };
  }
  const astOpts = options?.dialect ? { dialect: options.dialect } : {};
  const analysis = options?.analysis ?? analyzeShellAst(command, astOpts);
  if (analysis.parseError) return { allowlisted: false, category: null };
  if (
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
    return { allowlisted: false, category: null };
  }
  const body = analysis.ast?.body;
  if (!body) return { allowlisted: false, category: null };

  if (body.type === "Command" && analysis.commands.length === 1) {
    if (!isPlainStaticAstCommand(body)) {
      return { allowlisted: false, category: null };
    }
    return classifySingleAstCommand(analysis.commands[0], extraCommands, { ...options, inPipeline: false });
  }

  // 纯只读管道放行：无串联/重定向/命令替换，且 AST 管道每一段均为确定性只读命令
  if (
    body.type === "Pipeline" &&
    !body.negated &&
    analysis.commands.length === body.commands.length &&
    body.commands.length >= 2 &&
    body.commands.every(isPlainStaticAstCommand)
  ) {
    return classifyAllowlistedReadList(analysis.commands, extraCommands, options);
  }

  // 纯只读分号 `;` 顺序执行放行：匹配 PowerShell 5.1 推荐语法，且每一段（单命令或只读管道）均为确定性只读命令
  if (
    body.type === "List" &&
    Array.isArray(body.operators) &&
    body.operators.length > 0 &&
    body.operators.every((op) => op === ";") &&
    Array.isArray(body.items) &&
    body.items.length >= 1
  ) {
    let totalCommands = 0;
    for (const item of body.items) {
      const count = countSafeReadAstCommands(item);
      if (count <= 0) return { allowlisted: false, category: null };
      totalCommands += count;
    }
    if (totalCommands === analysis.commands.length && totalCommands > 0) {
      return classifyAllowlistedReadList(analysis.commands, extraCommands, options);
    }
  }

  return { allowlisted: false, category: null };
}

/**
 * 基于语法树 AST 判定命令是否为确定性的只读/允许开发安全命令。
 * 支持 `options.engine = "ast" | "legacy"`；遇到语法错误（`parseError`）、命令替换、重定向、
 * 环境变量前缀赋值或混淆逃逸时一律 fail-closed 返回 `false`。
 */
export function isAllowlistedCommand(command, extraCommands = [], options = {}) {
  return classifyAllowlistCommand(command, extraCommands, options).allowlisted;
}
