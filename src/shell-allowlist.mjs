// Deterministic shell command allowlist (roadmap P0: restricted shell).
// A bash call is classified LOW only when its leading token is a known
// read-only command (or a safe git subcommand). Anything unrecognized
// defaults to MEDIUM so unknown executables are audited and counted
// instead of silently passing as read-only.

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

/**
 * 检查 git branch / tag 是否严格处于只读查询形态（拦截创建分支、打标签及各类修改/删除参数）。
 */
function isReadOnlyBranchOrTag(sub, rest) {
  let hasListOrVerify = false;
  const mutatingShortRe = sub === "branch" ? /^-[a-zA-Z]*[dDmMfCu]/ : /^-[a-zA-Z]*[dDasufmFe]/;
  const mutatingLong = sub === "branch" ? GIT_BRANCH_MUTATING_LONG : GIT_TAG_MUTATING_LONG;
  const valueFlags = sub === "branch" ? GIT_BRANCH_VALUE_FLAGS : GIT_TAG_VALUE_FLAGS;

  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i].replace(/^["']|["']$/g, "");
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

/**
 * Read-only forms of git subcommands that also have mutating variants:
 * branch/tag limited strictly to read-only listing/verification flags,
 * remote without add/remove/set-url/rename,
 * config limited to --list/--get/--get-all.
 */
function isReadOnlyGit(command) {
  const parts = String(command ?? "").trim().split(/\s+/);
  const sub = (parts[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
  const rest = parts.slice(2);
  if (sub === "branch" || sub === "tag") return isReadOnlyBranchOrTag(sub, rest);
  if (sub === "remote") return !rest.some((part) => /^(add|remove|rm|set-url|rename)$/i.test(part));
  if (sub === "config") {
    return rest.length <= 1 || rest.some((part) => part === "--list" || part === "--get" || part === "--get-all");
  }
  return false;
}

/** `rg` 严禁携带 `--pre` / `--pre-glob`（会执行任意外部命令）。 */
function isReadOnlyRg(command) {
  const text = String(command ?? "");
  return !/(?:^|\s)["']?--pre(?:-glob)?(?:=|\s|$|["'])/i.test(text);
}

/** `find` is read-only unless it uses -delete, -exec, -execdir, -ok, -okdir, -fprint*, -fls, or output redirects. */
function isReadOnlyFind(command) {
  const args = String(command ?? "").trim();
  return !/-delete\b|-exec\b|-execdir\b|-ok\b|-okdir\b|-fprint(?:0|f)?\b|-fls\b/i.test(args);
}

/** `sort` is read-only unless -o/--output is present (which writes to a file). */
function isReadOnlySort(command) {
  const args = String(command ?? "").trim();
  return !/(?:^|\s)(?:-o|--output(?:=|\s|$))/i.test(args);
}

/**
 * Strip single/double quoted string literals to inspect unquoted shell
 * operators while preserving raw detection of command substitutions.
 * Returns null if quotes are unbalanced (caller must treat as unsafe).
 */
function stripQuotedLiterals(command) {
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

/**
 * Detect shell metacharacters that imply execution of arbitrary sub-commands
 * or output redirection, making the command unsafe to classify as read-only.
 * Covers: &, &&, ||, ;, |, newlines/CR, backtick, $(), <(), >(), >, >>, &>
 * while permitting harmless `2>/dev/null` and fd duplication like `2>&1`.
 */
const RAW_SUBSTITUTION_RE = /[\r\n\0]|`|\$\(|<\(|>\(/;
const UNQUOTED_CHAIN_RE = /&&|\|\||[;|]|(?<![<>])&|&>|>&(?![0-9-])/;

function hasUnsafeOutputRedirect(unquoted) {
  // Remove harmless `2>/dev/null` and fd duplications (`2>&1`, `1>&2`, `>&1`)
  // before checking whether any file output redirection remains.
  const sanitized = unquoted
    .replace(/(?:^|\s)2>\/dev\/null(?=$|\s)/gi, " ")
    .replace(/(?:^|\s)[0-2]?[<>]&(?:[0-9]+|-)(?=$|\s)/g, " ");
  return /(?:^|[^<])>>?/.test(sanitized);
}

function hasUnsafeShellSyntax(command) {
  const text = String(command ?? "");
  if (RAW_SUBSTITUTION_RE.test(text)) return true;
  const unquoted = stripQuotedLiterals(text);
  if (unquoted === null) return true;
  if (UNQUOTED_CHAIN_RE.test(unquoted)) return true;
  return hasUnsafeOutputRedirect(unquoted);
}

/**
 * Extract the leading executable token, normalized to a bare command name.
 * Handles quotes, parentheses, and absolute/relative paths.
 */
export function leadingCommandToken(command) {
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

/** True when the command's leading token is a known safe read-only command. */
export function isAllowlistedCommand(command, extraCommands = []) {
  // Chained commands, redirects, and shell metacharacters are not auto-allowlisted:
  // a safe prefix could hide an unsafe suffix or write to a file. They default to
  // MEDIUM and are audited.
  if (hasUnsafeShellSyntax(command)) return false;
  const token = leadingCommandToken(command);
  if (!token) return false;
  if (READ_COMMANDS.has(token)) return true;
  // Commands with mutating or code-execution variants: only allowlisted in their safe read-only forms.
  if (token === "rg") return isReadOnlyRg(command);
  if (token === "find" && isReadOnlyFind(command)) return true;
  if (token === "sort" && isReadOnlySort(command)) return true;
  // `env` without arguments prints the environment (read-only);
  // `env VAR=val cmd` or `env cmd args` executes a command — not read-only.
  if (token === "env" && String(command ?? "").trim().split(/\s+/).length <= 1) return true;
  if (Array.isArray(extraCommands) && extraCommands.some((name) => String(name).toLowerCase() === token)) return true;
  if (token === "git") {
    if (/--output(?:=|\s|$)/i.test(String(command ?? ""))) return false;
    const parts = String(command ?? "").trim().split(/\s+/);
    const sub = (parts[1] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
    // bare `git` prints help; only read-only subcommands are safe (`git stash` alone
    // mutates and is therefore not allowlisted; branch -D / tag -d / remote remove /
    // config writes fall through to MEDIUM and are audited).
    if (!sub || SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
    if (isReadOnlyGit(command)) return true;
  }
  return false;
}