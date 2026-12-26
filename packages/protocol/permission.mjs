export const PERMISSION_MODES = [
  {
    id: "default",
    label: "Default",
    labelZh: "默认审批",
    description: "Prompts on high-risk actions and sensitive path writes.",
    descriptionZh: "常规操作放行，高风险命令与敏感路径写入需审批。"
  },
  {
    id: "acceptEdits",
    label: "Accept Edits",
    labelZh: "自动接受编辑",
    description: "Auto-approves workspace edits; high-risk shell & protected paths stay guarded.",
    descriptionZh: "自动放行工作区内文件编辑；受保护路径与高风险 Bash 仍拦截。"
  },
  {
    id: "plan",
    label: "Plan Mode",
    labelZh: "只读规划",
    description: "Strict read-only exploration; produces an execution plan for confirmation.",
    descriptionZh: "强制只读探索，拦截一切写入与变更命令，输出计划卡片待确认。",
    readOnly: true
  },
  {
    id: "auto",
    label: "Auto",
    labelZh: "受控自治",
    description: "Low-friction execution bounded by Equaxis deterministic policy and cost brake.",
    descriptionZh: "受确定性安全策略与成本熔断保护的低摩擦自治执行。"
  },
  {
    id: "dontAsk",
    label: "Don't Ask",
    labelZh: "静默拒批",
    description: "Headless-strict: auto-denies any operation requiring interactive approval (edits, non-allowlisted shell, and high-risk calls).",
    descriptionZh: "严格无头模式：只放行只读与低风险白名单操作，自动拒绝所有需要人工审批的操作（含文件写入与非白名单命令）。"
  },
  {
    id: "bypass",
    label: "Bypass",
    labelZh: "沙箱跳过",
    description: "Allowed only inside isolated bwrap/container/os-sandbox environments; blocked on host.",
    descriptionZh: "仅限隔离沙箱（bwrap/container/os-sandbox）内允许启用，宿主机强制禁止。",
    requiresSandbox: true
  },
  {
    id: "zen",
    label: "Zen",
    labelZh: "Zen 全放行",
    description:
      "Unrestricted mode: ignores all risk checks, protected paths, secret guards, connector blocks, and sandbox limits. Use with extreme caution.",
    descriptionZh:
      "无视所有风险并放开全部权限：跳过审批、受保护路径、明文密钥拦截、连接器限制与沙箱约束，请谨慎使用。",
    unrestricted: true
  }
];

const VALID_MODE_IDS = new Set(PERMISSION_MODES.map((m) => m.id));

/**
 * 校验权限模式是否为已知的 7 档枚举之一。
 */
export function isValidPermissionMode(value) {
  return typeof value === "string" && VALID_MODE_IDS.has(value);
}

/**
 * 判断权限模式是否为无限制 Zen 模式（统一替代各处硬编码字符串比对）。
 */
export function isUnrestrictedPermissionMode(mode) {
  return typeof mode === "string" && mode.trim() === "zen";
}

/**
 * 按组织策略约束（allowedPermissionModes / disableZen / disableBypass）校验权限模式是否允许启用。
 */
export function isPermissionModeAllowed(mode, constraints = {}) {
  if (!isValidPermissionMode(mode)) {
    return { allowed: false, reason: `Invalid permission mode "${String(mode)}"` };
  }
  const safeConstraints =
    constraints && typeof constraints === "object" && !Array.isArray(constraints) ? constraints : {};
  if (safeConstraints.disableZen === true && isUnrestrictedPermissionMode(mode)) {
    return {
      allowed: false,
      reason: 'Permission mode "zen" is disabled by organization policy (disableZen=true)'
    };
  }
  if (safeConstraints.disableBypass === true && mode === "bypass") {
    return {
      allowed: false,
      reason: 'Permission mode "bypass" is disabled by organization policy (disableBypass=true)'
    };
  }
  if (Array.isArray(safeConstraints.allowedPermissionModes) && !safeConstraints.allowedPermissionModes.includes(mode)) {
    return {
      allowed: false,
      reason: `Permission mode "${mode}" is blocked by organization policy (allowed: ${safeConstraints.allowedPermissionModes.join(", ") || "none"})`
    };
  }
  return { allowed: true };
}

/**
 * 解析组织策略约束下允许使用的权限模式 ID 列表。
 */
export function resolveAllowedPermissionModes(constraints = {}) {
  return PERMISSION_MODES.map((item) => item.id).filter(
    (id) => isPermissionModeAllowed(id, constraints).allowed
  );
}

/**
 * 获取权限模式元信息，未知时回退 default。
 */
export function getPermissionModeMeta(mode) {
  return PERMISSION_MODES.find((item) => item.id === mode) ?? PERMISSION_MODES[0];
}

export const RISK = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  BLOCKED: "blocked"
});

/**
 * 真正提供进程级/内核级边界隔离的沙箱后端（显式不含无内核隔离的 ssh）。
 */
export const ISOLATED_SANDBOX_BACKENDS = Object.freeze([
  "bwrap", "seatbelt", "windows-restricted-token", "windows-appcontainer",
  "container", "docker", "podman", "microvm", "firecracker"
]);

export const PLAN_READ_ONLY_TOOLS = new Set([
  "read", "grep", "grep_batch", "find", "ls", "checkpoint_diff", "ast_inspect", "tool_search", "tool_schedule",
  "settings_panel", "web_search", "advisor_consult", "web_crawl", "search", "crawl", "scrape",
  "code_graph_query", "wiki_search", "wiki_graph", "goal_status",
  "document_inspect", "document_query", "rsi_scan",
  "todo_write", "task_update", "task_list", "lsp_query", "read_board", "swarm_wait",
  "skill_search", "skill_list", "ask_user",
  "subagent_list", "subagent_check", "subagent_messages", "subagent_wait",
  "companion_list_teammates", "companion_task_status", "companion_logs",
  "companion_artifacts", "companion_backends", "companion_topology"
]);

const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "pwsh"]);

/**
 * Plan Mode 严格只读 Shell 命令白名单（fail-closed）：未列入且未经专用只读参数校验的命令一律拒批。
 */
export const PLAN_READ_ONLY_SHELL_COMMANDS = Object.freeze(new Set([
  // POSIX 基础只读探索与文本过滤命令
  "ls", "dir", "cat", "type", "head", "tail", "wc",
  "grep", "egrep", "fgrep", "findstr", "where", "whereis", "which",
  "uniq", "cut", "tr", "echo", "printf",
  "pwd", "cd", "date", "stat", "file", "du", "df", "free",
  "basename", "dirname", "realpath", "readlink", "expr", "test", "[", "true", "false",
  "diff", "cmp", "comm", "nl", "od", "hexdump", "strings",
  "uname", "whoami", "id", "hostname", "printenv",
  // PowerShell 只读 Cmdlet 与常用只读别名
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
  "where-object", "?",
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
]));

const PLAN_SAFE_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files",
  "ls-tree", "describe", "shortlog", "blame", "grep"
]);

const PLAN_GIT_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"
]);
const PLAN_GIT_VALUE_PREFIXES = [
  "--git-dir=", "--work-tree=", "--namespace=", "--super-prefix="
];
const PLAN_GIT_BOOL_FLAGS = new Set([
  "--no-pager", "--literal-pathspecs", "--no-optional-locks", "--paginate", "-P", "-p",
  "--bare", "--no-replace-objects", "--icase-pathspecs", "--glob-pathspecs", "--noglob-pathspecs"
]);
const SAFE_GIT_CONFIG_EXACT_KEYS = new Set([
  "core.quotepath",
  "core.abbrev",
  "diff.algorithm",
  "diff.context",
  "diff.mnemonicprefix",
  "diff.renames",
  "diff.renamelimit",
  "diff.noprefix",
  "diff.colormoved",
  "diff.colormovedws",
  "diff.statgraphwidth",
  "diff.statwidth",
  "diff.wserrorhighlight"
]);
const SAFE_GIT_CONFIG_DISPLAY_KEY_RE =
  /^(?:color(?:\.[a-z0-9-]+){1,2}|(?:log|status|format|i18n|grep|advice|column)\.[a-z0-9-]+)$/;
const GIT_OPTIONAL_COMMIT_VALUE_FLAGS = new Set([
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"
]);
const GIT_BRANCH_RO_BOOL_FLAGS = new Set([
  "--list", "--all", "--remotes", "--verbose", "--quiet", "--show-current",
  "--ignore-case", "--omit-empty", "--no-abbrev", "--no-color", "--no-column"
]);
const GIT_BRANCH_RO_INLINE_FLAGS = new Set(["--color", "--column", "--abbrev"]);
const GIT_TAG_RO_BOOL_FLAGS = new Set([
  "--list", "--verify", "--ignore-case", "--omit-empty", "--no-color", "--no-column"
]);
const GIT_TAG_RO_INLINE_FLAGS = new Set(["--color", "--column"]);
const GIT_BRANCH_TAG_REQ_VALUE_FLAGS = new Set(["--sort", "--format"]);
const PLAN_SORT_RO_LONG_FLAGS = new Set([
  "--ignore-leading-blanks", "--dictionary-order", "--ignore-case",
  "--general-numeric-sort", "--ignore-nonprinting", "--month-sort",
  "--human-numeric-sort", "--numeric-sort", "--random-sort",
  "--reverse", "--sort", "--version-sort", "--batch-size",
  "--buffer-size", "--check", "--debug", "--field-separator",
  "--key", "--merge", "--parallel", "--stable", "--unique",
  "--zero-terminated", "--help", "--version"
]);

function isLongFlagPrefix(rawFlag, fullOption, minLen) {
  const low = String(rawFlag ?? "").toLowerCase();
  const eqIdx = low.indexOf("=");
  const flag = eqIdx === -1 ? low : low.slice(0, eqIdx);
  return flag.startsWith("--") && flag.length >= minLen && fullOption.startsWith(flag);
}
const GIT_CONFIG_LIST_FLAGS = new Set(["--list", "-l"]);
const GIT_CONFIG_GET_FLAGS = new Set(["--get", "--get-all", "--get-regexp"]);
const GIT_CONFIG_READONLY_MODIFIER_FLAGS = new Set([
  "--show-origin", "--show-scope", "--null", "-z",
  "--local", "--global", "--system", "--worktree",
  "--name-only", "--includes", "--no-includes"
]);

/**
 * 严格白名单校验 `git -c <key>=<val>` 配置键：仅放行无代码执行能力的展示/格式化键（fail-closed）。
 */
export function isSafeReadOnlyGitConfigSpec(rawSpec) {
  const spec = String(rawSpec ?? "").trim();
  if (!spec) return false;
  const eqIdx = spec.indexOf("=");
  const key = (eqIdx === -1 ? spec : spec.slice(0, eqIdx)).trim().toLowerCase();
  if (!key) return false;
  return SAFE_GIT_CONFIG_EXACT_KEYS.has(key) || SAFE_GIT_CONFIG_DISPLAY_KEY_RE.test(key);
}

function isReadOnlyGitConfigArgs(rest) {
  if (!Array.isArray(rest) || rest.length === 0) return false;
  let hasList = false;
  let hasGet = false;
  let positionalCount = 0;
  let afterDoubleDash = false;
  for (const rawArg of rest) {
    const arg = String(rawArg ?? "");
    if (!arg) continue;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (GIT_CONFIG_LIST_FLAGS.has(arg)) {
        hasList = true;
        continue;
      }
      if (GIT_CONFIG_GET_FLAGS.has(arg)) {
        hasGet = true;
        continue;
      }
      if (GIT_CONFIG_READONLY_MODIFIER_FLAGS.has(arg)) {
        continue;
      }
      // 严禁 -e / --edit / --unset / --add / --replace-all / -f / --file 及一切未知选项
      return false;
    }
    positionalCount += 1;
  }
  if (hasList && hasGet) return false;
  if (hasList) return positionalCount === 0;
  if (hasGet) return positionalCount >= 1 && positionalCount <= 2;
  return false;
}

function isReadOnlyGitRemoteArgs(rest) {
  if (!Array.isArray(rest) || rest.length === 0) return true;
  let idx = 0;
  while (idx < rest.length && (rest[idx] === "-v" || rest[idx] === "--verbose")) {
    idx += 1;
  }
  if (idx >= rest.length) return true;
  const sub = String(rest[idx] ?? "").toLowerCase();
  const tail = rest.slice(idx + 1);
  if (sub === "show") {
    let afterDoubleDash = false;
    for (const arg of tail) {
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-")) {
        if (arg === "-n") continue;
        return false;
      }
    }
    return true;
  }
  if (sub === "get-url") {
    let afterDoubleDash = false;
    let names = 0;
    for (const arg of tail) {
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-")) {
        if (arg === "--push" || arg === "--all") continue;
        return false;
      }
      names += 1;
    }
    return names >= 1;
  }
  return false;
}

function isReadOnlyGitBranchOrTagArgs(sub, rest) {
  let hasList = false;
  const roBoolFlags = sub === "branch" ? GIT_BRANCH_RO_BOOL_FLAGS : GIT_TAG_RO_BOOL_FLAGS;
  const roInlineFlags = sub === "branch" ? GIT_BRANCH_RO_INLINE_FLAGS : GIT_TAG_RO_INLINE_FLAGS;
  const roShortRe = sub === "branch" ? /^[larviq]+$/ : /^[lvi]+$/;
  for (let i = 0; i < rest.length; i += 1) {
    const a = String(rest[i] ?? "").replace(/^["']|["']$/g, "");
    if (!a) continue;
    if (a === "--") return false;
    if (a.startsWith("--")) {
      const hasEq = a.includes("=");
      const flag = hasEq ? a.slice(0, a.indexOf("=")) : a;
      if (flag === "--list" || (sub === "tag" && flag === "--verify")) {
        if (hasEq) return false;
        hasList = true;
        continue;
      }
      if (roBoolFlags.has(flag)) {
        if (hasEq) return false;
        continue;
      }
      if (roInlineFlags.has(flag)) {
        continue;
      }
      if (GIT_OPTIONAL_COMMIT_VALUE_FLAGS.has(flag)) {
        if (!hasEq && i + 1 < rest.length) {
          const nextRaw = String(rest[i + 1] ?? "").replace(/^["']|["']$/g, "");
          if (!nextRaw.startsWith("-")) i += 1;
        }
        continue;
      }
      if (GIT_BRANCH_TAG_REQ_VALUE_FLAGS.has(flag)) {
        if (!hasEq) {
          if (i + 1 >= rest.length) return false;
          i += 1;
        }
        continue;
      }
      // Fail-closed：严禁任何非只读长选项及其缩写前缀（如 --unset-u / --edit-d / --cr / --for）
      return false;
    }
    if (a.startsWith("-")) {
      if (sub === "tag" && /^-n\d*$/.test(a)) {
        if (a === "-n" && i + 1 < rest.length && /^\d+$/.test(String(rest[i + 1] ?? ""))) {
          i += 1;
        }
        continue;
      }
      const shortChars = a.slice(1);
      if (!shortChars || !roShortRe.test(shortChars)) return false;
      if (shortChars.includes("l") || (sub === "tag" && shortChars.includes("v"))) hasList = true;
      continue;
    }
    if (!hasList) return false;
  }
  return true;
}

function hasUnsafeGitGrepArgs(rest) {
  for (let i = 0; i < rest.length; i += 1) {
    const arg = String(rest[i] ?? "");
    if (arg === "--") break;
    if (isLongFlagPrefix(arg, "--open-files-in-pager", 4)) {
      return true;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j];
        if (ch === "O") return true;
        // -e / -f consume the remainder of the token (or next arg) as pattern/file path
        if (ch === "e" || ch === "f") {
          if (j === arg.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return false;
}

/**
 * 统一的 Git 只读参数白名单校验（单一事实源，供 Plan Mode 与 Shell Allowlist 共用）。
 * 严禁 `--config-env`、非展示类 `-c`、写/编辑形态 `git config` 与非查询形态 `git remote`。
 */
export function isReadOnlyGitArgs(args) {
  if (!Array.isArray(args)) return false;
  if (args.length === 0) return true;
  let idx = 0;
  while (idx < args.length) {
    const arg = String(args[idx] ?? "");
    if (arg === "--") return false;
    if (arg === "--version" || arg === "--help" || arg === "-v" || arg === "-h") {
      return idx === args.length - 1;
    }
    if (arg === "--config-env" || arg.startsWith("--config-env=")) {
      return false;
    }
    if (PLAN_GIT_VALUE_FLAGS.has(arg)) {
      if (idx + 1 >= args.length) return false;
      if (arg === "-c" && !isSafeReadOnlyGitConfigSpec(args[idx + 1])) return false;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      if (!isSafeReadOnlyGitConfigSpec(arg.slice(2))) return false;
      idx += 1;
      continue;
    }
    if (PLAN_GIT_VALUE_PREFIXES.some((p) => arg.startsWith(p))) {
      idx += 1;
      continue;
    }
    if (PLAN_GIT_BOOL_FLAGS.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-")) return false;
    break;
  }
  if (idx >= args.length) return false;
  const sub = String(args[idx] ?? "").toLowerCase();
  const rest = args.slice(idx + 1).map((item) => String(item ?? ""));
  for (const arg of rest) {
    if (arg === "--") break;
    if (isLongFlagPrefix(arg, "--output", 5) || isLongFlagPrefix(arg, "--ext-diff", 5)) return false;
  }
  if (sub === "grep" && hasUnsafeGitGrepArgs(rest)) return false;
  if (PLAN_SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch" || sub === "tag") return isReadOnlyGitBranchOrTagArgs(sub, rest);
  if (sub === "remote") return isReadOnlyGitRemoteArgs(rest);
  if (sub === "config") return isReadOnlyGitConfigArgs(rest);
  return false;
}

/**
 * 识别存在任意代码执行注入或 `.git/config` / remote 写风险的高危 Git 参数形态，
 * 供 `evaluateDesktopPermissionMode` 在 `default`（含沙箱）/ `auto` / `acceptEdits` / `dontAsk` 中拦截。
 */
function inspectUnsafeGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return null;
  let idx = 0;
  while (idx < args.length) {
    const arg = String(args[idx] ?? "");
    if (arg === "--") return null;
    if (isLongFlagPrefix(arg, "--config-env", 8)) {
      return "git --config-env can inject arbitrary execution config";
    }
    if (isLongFlagPrefix(arg, "--exec-path", 6)) {
      return "git --exec-path can execute arbitrary binaries";
    }
    if (arg === "-c") {
      if (idx + 1 >= args.length || !isSafeReadOnlyGitConfigSpec(args[idx + 1])) {
        return "git -c config override is outside the read-only display allowlist";
      }
      idx += 2;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      if (!isSafeReadOnlyGitConfigSpec(arg.slice(2))) {
        return "git -c config override is outside the read-only display allowlist";
      }
      idx += 1;
      continue;
    }
    if (PLAN_GIT_VALUE_FLAGS.has(arg)) {
      idx += 2;
      continue;
    }
    if ((arg.startsWith("-C") && arg.length > 2) || PLAN_GIT_VALUE_PREFIXES.some((p) => arg.startsWith(p)) || PLAN_GIT_BOOL_FLAGS.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= args.length) return null;
  const sub = String(args[idx] ?? "").toLowerCase();
  const rest = args.slice(idx + 1).map((item) => String(item ?? ""));
  for (const arg of rest) {
    if (arg === "--") break;
    if (isLongFlagPrefix(arg, "--ext-diff", 5)) {
      return "git --ext-diff can invoke external executables";
    }
  }
  if (sub === "grep" && hasUnsafeGitGrepArgs(rest)) {
    return "git grep -O/--open-files-in-pager can execute arbitrary commands";
  }
  if (sub === "config" && !isReadOnlyGitConfigArgs(rest)) {
    return "git config write/edit operation requires approval";
  }
  if (sub === "remote" && !isReadOnlyGitRemoteArgs(rest)) {
    return "git remote mutation operation requires approval";
  }
  return null;
}

const PLAN_RUNTIME_OR_PKG_COMMANDS = new Set([
  "npm", "pnpm", "yarn", "npx", "cargo", "pip", "pip3",
  "node", "nodejs", "python", "python3", "python2", "py",
  "rustc", "ruby", "perl", "php", "deno", "bun"
]);

const PLAN_FIND_VALUE_PREDICATES = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
  "-regex", "-iregex", "-lname", "-ilname", "-type", "-maxdepth", "-mindepth"
]);

const PLAN_SEPARATORS = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "<", ">", "(", ")", "{", "}"]);

function deobfuscateBackticks(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`" && i + 1 < text.length) {
      i += 1;
      out += text[i];
    } else {
      out += text[i];
    }
  }
  return out;
}

function normalizeCmdBase(raw) {
  const clean = deobfuscateBackticks(String(raw ?? "")).trim();
  if (!clean) return "";
  const tail = clean.includes("/") || clean.includes("\\") ? (clean.split(/[\\/]/).pop() ?? clean) : clean;
  return tail.toLowerCase();
}

function isPlanReadOnlyGit(args) {
  return isReadOnlyGitArgs(args);
}

function isPlanSegmentMutating(tokens, options = {}) {
  if (tokens.length === 0) return false;
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=.*/.test(tok.text)) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && (tok.text === "!" || tok.text === "then" || tok.text === "else" || tok.text === "do")) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && tok.text === ".") {
      return true;
    }
    if (!tok.quoted && tok.text === "&") {
      if (options?.dialect !== "powershell") return true;
      idx += 1;
      if (idx >= tokens.length) return true;
      const nextTok = tokens[idx];
      if (!nextTok || nextTok.hasVariable || nextTok.text === "&" || nextTok.text.includes("/") || nextTok.text.includes("\\")) {
        return true;
      }
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return false;
  const head = tokens[idx];
  if (head.hasVariable) return true;
  const cmdName = normalizeCmdBase(head.text);
  if (!cmdName) return true;
  const cmdNoExe = cmdName.endsWith(".exe") ? cmdName.slice(0, -4) : cmdName;
  const args = tokens.slice(idx + 1).map((t) => t.text);

  // PowerShell `-OutFile` 参数对任意命令均可写盘，需先于只读白名单统一拦截
  if (args.some((a) => /^[-/]outfile(?:[:=]|$)/i.test(a))) return true;

  if (cmdNoExe === "git") return !isPlanReadOnlyGit(args);
  if (PLAN_RUNTIME_OR_PKG_COMMANDS.has(cmdNoExe)) {
    return !(args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "-V" || args[0] === "--help" || args[0] === "-h"));
  }
  if (cmdNoExe === "rg") {
    for (const a of args) {
      if (a === "--") break;
      const low = a.toLowerCase();
      if (low === "--pre" || low.startsWith("--pre=") || low === "--pre-glob" || low.startsWith("--pre-glob=")) return true;
    }
    return false;
  }
  if (cmdNoExe === "find") {
    for (let i = 0; i < args.length; i += 1) {
      const low = args[i].toLowerCase();
      if (PLAN_FIND_VALUE_PREDICATES.has(low)) {
        i += 1;
        continue;
      }
      if (/^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)(?:=|$)/.test(low)) return true;
    }
    return false;
  }
  if (cmdNoExe === "fd") {
    for (const a of args) {
      if (a === "--") break;
      const low = a.toLowerCase();
      if (
        a === "-x" ||
        a === "-X" ||
        low === "--exec" ||
        low.startsWith("--exec=") ||
        low === "--exec-batch" ||
        low.startsWith("--exec-batch=") ||
        (!low.startsWith("--") && /^-[a-zA-Z]*[xX]/.test(a))
      ) {
        return true;
      }
    }
    return false;
  }
  if (cmdNoExe === "sort") {
    for (const a of args) {
      if (a === "--") break;
      const low = a.toLowerCase();
      if (low.startsWith("--")) {
        const flag = low.includes("=") ? low.slice(0, low.indexOf("=")) : low;
        if (!PLAN_SORT_RO_LONG_FLAGS.has(flag)) return true;
        continue;
      }
      if (/^-[a-z]*o/i.test(a)) return true;
    }
    return false;
  }
  if (cmdNoExe === "env") return args.length > 0;
  if (cmdNoExe === "command") {
    // 仅允许 `command -v <name>` / `command -V <name>` 查询命令路径，拦截执行任意命令
    let hasLookupFlag = false;
    let hasTarget = false;
    for (const a of args) {
      if (a === "-v" || a === "-V") {
        hasLookupFlag = true;
        continue;
      }
      if (a.startsWith("-")) return true;
      hasTarget = true;
    }
    return !(hasLookupFlag && hasTarget);
  }
  if (PLAN_READ_ONLY_SHELL_COMMANDS.has(cmdName) || PLAN_READ_ONLY_SHELL_COMMANDS.has(cmdNoExe)) {
    return false;
  }
  // Fail-closed：未列入只读白名单的未知命令、解释器或脚本一律视为非只读操作
  return true;
}

function tryConsumeSafePsHashLiteral(text, startIdx) {
  let pos = startIdx + 2;
  const len = text.length;
  const entries = [];
  let entryBuf = "";
  let quote = null;
  let closed = false;

  while (pos < len) {
    const ch = text[pos];
    if (quote) {
      if (ch === "$" && text[pos + 1] === "(") return { ok: false };
      if (ch === "`") return { ok: false };
      entryBuf += ch;
      if (ch === quote) quote = null;
      pos += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      entryBuf += ch;
      pos += 1;
      continue;
    }
    if (ch === "}") {
      closed = true;
      pos += 1;
      break;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (entryBuf.trim()) entries.push(entryBuf.trim());
      entryBuf = "";
      pos += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "<" || ch === ">" || ch === "&" || ch === "|" || ch === "`") {
      return { ok: false };
    }
    if (ch === "$" && text[pos + 1] === "(") return { ok: false };
    entryBuf += ch;
    pos += 1;
  }

  if (!closed || quote !== null) return { ok: false };
  if (entryBuf.trim()) entries.push(entryBuf.trim());
  const safeEntryRe =
    /^(?:[A-Za-z_][A-Za-z0-9_-]*|'[^']*'|"[^"$`]*")\s*=\s*(?:-?\d+(?:\.\d+)?|\$(?:true|false|null)|'[^']*'|"[^"$`]*")$/i;
  if (entries.some((entry) => !safeEntryRe.test(entry))) {
    return { ok: false };
  }
  return { ok: true, end: pos };
}

function findClosingBacktickOutsideSingleQuotes(text, startIdx) {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      const closeSq = text.indexOf("'", i + 1);
      if (closeSq === -1) return -1;
      i = closeSq + 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") return i;
    i += 1;
  }
  return -1;
}

function tokenizeShellSegmentsForPermission(command, options = {}) {
  const text = typeof command === "string" ? command : String(command ?? "");
  if (!text.trim()) return { mutating: false, segments: [] };
  if (text.includes("\0")) return { mutating: true, segments: [] };

  const failOnMutating = options?.failOnMutating !== false;
  const explicitPsDialect = options?.dialect === "powershell";
  const isPsDialect =
    explicitPsDialect ||
    /<#[\s\S]*?#>|\$env:|\[(?:System\.)?IO\.File\]::/i.test(text);

  const segments = [];
  let currentTokens = [];
  let i = 0;
  const len = text.length;

  const flushSegment = () => { if (currentTokens.length > 0) { segments.push(currentTokens); currentTokens = []; } };

  while (i < len) {
    const ch = text[i];
    if (ch === " " || ch === "\t") { i += 1; continue; }
    if (
      explicitPsDialect &&
      ch === "`" &&
      (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))
    ) {
      i += text[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") { flushSegment(); i += 1; continue; }
    if (ch === "<" && text[i + 1] === "#") {
      const close = text.indexOf("#>", i + 2);
      if (close === -1) return { mutating: true, segments };
      i = close + 2;
      continue;
    }
    if (ch === "#") { while (i < len && text[i] !== "\n" && text[i] !== "\r") i += 1; continue; }
    if (isPsDialect && ch === "@" && text[i + 1] === "{") {
      const hashRes = tryConsumeSafePsHashLiteral(text, i);
      if (!hashRes.ok) {
        if (failOnMutating) return { mutating: true, segments };
        i += 2;
        continue;
      }
      currentTokens.push({ text: text.slice(i, hashRes.end), quoted: false, hasVariable: false });
      i = hashRes.end;
      continue;
    }
    if (ch === "|" || (ch === "&" && text[i + 1] === "&")) {
      flushSegment();
      i += ch === "|" && (text[i + 1] === "|" || text[i + 1] === "&") ? 2 : ch === "&" ? 2 : 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") { flushSegment(); i += 1; continue; }
    if (ch === "&" && text[i + 1] !== ">") {
      if (currentTokens.length === 0) currentTokens.push({ text: "&", quoted: false, hasVariable: false });
      else flushSegment();
      i += 1;
      continue;
    }

    // 检查未加引号的重定向、heredoc 与进程替换
    if ((ch === "<" || ch === ">") && text[i + 1] === "(") {
      if (failOnMutating) return { mutating: true, segments };
      flushSegment();
      i += 2;
      continue;
    }
    if (ch === "<") {
      // 未加引号 `<` / `<<`（非 `<#` / `<(`）按 fail-closed 拦截，防止与 PLAN_SEPARATORS 死循环并阻断 heredoc/重定向旁路
      if (failOnMutating) return { mutating: true, segments };
      i += 1;
      continue;
    }
    const isDigitFdRedirect = ch >= "0" && ch <= "9" && text[i + 1] === ">";
    const isStreamRedirect = (ch === "&" || ch === "*") && text[i + 1] === ">";
    if (ch === ">" || isDigitFdRedirect || isStreamRedirect) {
      let pos = isDigitFdRedirect || isStreamRedirect ? i + 2 : i + 1;
      if (text[pos] === ">" || text[pos] === "|") pos += 1;
      if (text[pos] === "(") {
        if (failOnMutating) return { mutating: true, segments };
        flushSegment();
        i = pos + 1;
        continue;
      }
      if (text[pos] === "&") {
        const dupMatch = /^&(?:[0-9]+|-)(?=[\s;|&<>()}]|$)/.exec(text.slice(pos));
        if (dupMatch) { i = pos + dupMatch[0].length; continue; }
        pos += 1;
      }
      while (pos < len && (text[pos] === " " || text[pos] === "\t")) pos += 1;
      if (pos >= len) {
        if (failOnMutating) return { mutating: true, segments };
        break;
      }
      let target = "";
      if (text[pos] === "'" || text[pos] === '"') {
        const q = text[pos];
        pos += 1;
        const start = pos;
        while (pos < len && text[pos] !== q) {
          if (q === '"' && !isPsDialect && text[pos] === "\\" && pos + 1 < len) { pos += 2; continue; }
          pos += 1;
        }
        if (pos >= len) {
          if (failOnMutating) return { mutating: true, segments };
          break;
        }
        target = text.slice(start, pos);
        pos += 1;
      } else {
        const start = pos;
        while (pos < len && !PLAN_SEPARATORS.has(text[pos])) pos += 1;
        target = text.slice(start, pos);
      }
      const lowTarget = target.toLowerCase();
      if (failOnMutating && lowTarget !== "/dev/null" && lowTarget !== "$null" && lowTarget !== "nul") {
        return { mutating: true, segments };
      }
      i = pos;
      continue;
    }

    // 读取单个 Word（尊重单/双引号并拦截未闭合或命令替换）
    const wordStart = i;
    let wordText = "";
    let quoted = false;
    let hasVariable = false;
    while (i < len) {
      const c = text[i];
      if ((c === "<" || c === ">") && text[i + 1] === "(") {
        if (failOnMutating) return { mutating: true, segments };
        break;
      }
      if (PLAN_SEPARATORS.has(c)) break;
      if (c === "'") {
        quoted = true;
        const close = text.indexOf("'", i + 1);
        if (close === -1) return { mutating: true, segments };
        wordText += text.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i += 1;
        let closed = false;
        while (i < len) {
          const dc = text[i];
          if (dc === '"') { closed = true; i += 1; break; }
          if (dc === "$" && text[i + 1] === "(") {
            if (failOnMutating) return { mutating: true, segments };
          }
          if (dc === "`") {
            if (!explicitPsDialect) {
              if (failOnMutating) return { mutating: true, segments };
            } else if (i + 1 < len) {
              wordText += text[i + 1];
              i += 2;
              continue;
            }
          }
          if (dc === "\\" && !isPsDialect && i + 1 < len) { wordText += text[i + 1]; i += 2; continue; }
          wordText += dc;
          i += 1;
        }
        if (!closed) return { mutating: true, segments };
        continue;
      }
      if (c === "$" && text[i + 1] === "(") {
        if (failOnMutating) return { mutating: true, segments };
        wordText += "$(";
        i += 2;
        continue;
      }
      if (c === "`") {
        // auto/bash 方言下只要存在成对反引号或非明确 PowerShell 续行/转义一律 fail-closed 按命令替换拦截
        const hasPaired = findClosingBacktickOutsideSingleQuotes(text, i + 1) !== -1;
        const isLineCont = text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n");
        const allowPsBacktick = explicitPsDialect || (!hasPaired && isPsDialect && isLineCont);
        if (!allowPsBacktick) {
          if (failOnMutating) return { mutating: true, segments };
          wordText += c;
          i += 1;
          continue;
        }
        if (isLineCont) {
          i += text[i + 1] === "\r" ? 3 : 2;
          break;
        }
        if (i + 1 < len) { wordText += text[i + 1]; i += 2; continue; }
      }
      if (c === "\\" && !isPsDialect && i + 1 < len) { wordText += text[i + 1]; i += 2; continue; }
      if (c === "$" && /[A-Za-z_?]/.test(text[i + 1] ?? "")) hasVariable = true;
      wordText += c;
      i += 1;
    }
    if (i <= wordStart) {
      if (failOnMutating) return { mutating: true, segments };
      i += 1;
      continue;
    }
    currentTokens.push({ text: wordText, quoted, hasVariable });
  }
  flushSegment();
  return { mutating: false, segments };
}

function inspectUnsafeGitInShellCommand(command, options = {}) {
  const { segments } = tokenizeShellSegmentsForPermission(command, {
    ...options,
    failOnMutating: false
  });
  for (const tokens of segments) {
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=.*/.test(tok.text)) {
        idx += 1;
        continue;
      }
      if (!tok.quoted && (tok.text === "!" || tok.text === "then" || tok.text === "else" || tok.text === "do" || tok.text === "&" || tok.text === ".")) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;
    const head = tokens[idx];
    if (head.hasVariable) continue;
    const cmdName = normalizeCmdBase(head.text);
    const cmdNoExe = cmdName.endsWith(".exe") ? cmdName.slice(0, -4) : cmdName;
    if (cmdNoExe !== "git") continue;
    const args = tokens.slice(idx + 1).map((t) => t.text);
    const unsafeReason = inspectUnsafeGitArgs(args);
    if (unsafeReason) return unsafeReason;
  }
  return null;
}

/**
 * 基于引号感知的词法/命令头与重定向分析，判定 Plan Mode 下 Shell 命令是否含变更或非只读操作。
 * 绝不对引号内的搜索字面量（如 `rg "copy" src`、`grep -rn "rm -rf" src`）误判。
 */
export function hasMutatingShellSyntaxForPlan(command, options = {}) {
  const parsed = tokenizeShellSegmentsForPermission(command, {
    ...options,
    failOnMutating: true
  });
  if (parsed.mutating) return true;
  return parsed.segments.some((seg) => isPlanSegmentMutating(seg, options));
}

/**
 * 将 7 档桌面权限模式投影为 Reliability 运行时配置视图，供策略指纹与前后端共享。
 */
export function projectReliabilityConfigForMode(baseConfig = {}, mode = "default", sandboxed = false) {
  const safeBase = baseConfig && typeof baseConfig === "object" && !Array.isArray(baseConfig) ? baseConfig : {};
  const safeApproval =
    safeBase.approval && typeof safeBase.approval === "object" && !Array.isArray(safeBase.approval)
      ? safeBase.approval
      : {};
  const base = {
    ...safeBase,
    approval: { ...safeApproval }
  };

  switch (mode) {
    case "acceptEdits":
    case "auto":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: mode,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "plan":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: "plan",
        readOnly: true,
        approval: {
          ...base.approval,
          highRiskBash: true,
          writesOutsideWorkspace: true,
          externalEditPolicy: "deny"
        }
      };
    case "dontAsk":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: "dontAsk",
        headlessStrict: true,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "bypass":
      return {
        ...base,
        mode: sandboxed ? "audit" : "enforce",
        desktopPermissionMode: sandboxed ? "bypass" : "denied-bypass"
      };
    case "zen": {
      const safePi =
        safeBase.promptInjection && typeof safeBase.promptInjection === "object" && !Array.isArray(safeBase.promptInjection)
          ? safeBase.promptInjection
          : {};
      // Zen 模式下将默认的 block 降级为 quarantine：不阻断正文且仍保留被动数据隔离与遥测审计
      const projectedPi =
        !safePi.mode || safePi.mode === "block"
          ? { enabled: safePi.enabled !== false, minSeverity: safePi.minSeverity ?? "high", ...safePi, mode: "quarantine" }
          : { ...safePi };
      return {
        ...base,
        mode: "audit",
        desktopPermissionMode: "zen",
        promptInjection: projectedPi,
        approval: {
          ...base.approval,
          highRiskBash: false,
          writesOutsideWorkspace: false,
          externalEditPolicy: "auto"
        }
      };
    }
    case "default":
    default:
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: isValidPermissionMode(mode) ? mode : "default",
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
  }
}

/**
 * 纯同步 7 档权限决策函数，供 reliability-harness 与 Desktop 主进程共同消费。
 * 返回 `{ allowed, decision: "allow" | "ask" | "deny", mode, risk, reason, sandboxed }`。
 */
export function evaluateDesktopPermissionMode({
  mode,
  toolName,
  input = {},
  classification = { risk: RISK.MEDIUM, reason: "unclassified tool call", approval: false },
  sandboxed = false,
  shellSandboxed = false,
  isOutsideWorkspace = false,
  allowedPermissionModes,
  disableZen = false,
  disableBypass = false
} = {}) {
  const isSandboxed = Boolean(sandboxed);
  const name = String(toolName ?? "");
  const safeInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const safeClass =
    classification && typeof classification === "object"
      ? classification
      : { risk: RISK.MEDIUM, reason: "unclassified tool call", approval: false };

  if (!isValidPermissionMode(mode)) {
    return {
      allowed: false,
      decision: "deny",
      mode: "default",
      risk: RISK.BLOCKED,
      reason: `Invalid permission mode "${String(mode)}" (fail-closed)`,
      sandboxed: isSandboxed
    };
  }

  // 组织级硬策略封禁必须位于 Zen 全放行之前，防止签名策略禁用 Zen 后仍被 early-return 放行
  const modePolicy = isPermissionModeAllowed(mode, {
    allowedPermissionModes,
    disableZen: Boolean(disableZen),
    disableBypass: Boolean(disableBypass)
  });
  if (!modePolicy.allowed) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: modePolicy.reason,
      sandboxed: isSandboxed
    };
  }

  if (name === "schedule_manage" && safeInput.action !== "list") {
    const deny = mode === "plan" || mode === "dontAsk" || safeClass.risk === RISK.BLOCKED;
    return { allowed: false, decision: deny ? "deny" : "ask", mode,
      risk: deny ? RISK.BLOCKED : RISK.HIGH, reason: "Every schedule change requires individual approval", sandboxed: isSandboxed };
  }
  // Zen 全放行模式：无视所有风险检查、受保护路径、明文密钥拦截与沙箱约束直接放行
  if (isUnrestrictedPermissionMode(mode)) {
    return {
      allowed: true,
      decision: "allow",
      mode: "zen",
      risk: safeClass.risk ?? RISK.LOW,
      reason: "Unrestricted execution allowed in Zen mode (all risk guards bypassed)",
      sandboxed: isSandboxed
    };
  }

  // 硬边界：非隔离沙箱环境严禁 bypass 模式
  if (mode === "bypass" && !isSandboxed) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: "Bypass mode execution denied: isolated sandbox (bwrap/container/os-sandbox) is required.",
      sandboxed: false
    };
  }

  if (mode === "bypass" && isSandboxed) {
    if (safeClass.redactInput) {
      return {
        allowed: false,
        decision: "deny",
        mode,
        risk: RISK.BLOCKED,
        reason: safeClass.reason ?? "possible raw secret in tool arguments",
        sandboxed: true,
        redactInput: true
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: safeClass.risk ?? RISK.LOW,
      reason: "Approved via bypass mode inside isolated sandbox",
      sandboxed: true
    };
  }

  // 除隔离沙箱内的 bypass 外，所有模式均不得绕过 Equaxis 硬拦截（受保护路径 / 裸密钥）
  if (safeClass.risk === RISK.BLOCKED) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: safeClass.reason ?? "Blocked by deterministic policy",
      sandboxed: isSandboxed,
      ...(safeClass.redactInput ? { redactInput: true } : {})
    };
  }

  const lowerName = name.trim().toLowerCase();
  const isShellTool = SHELL_TOOL_NAMES.has(lowerName);
  const shellDialect = lowerName === "powershell" || lowerName === "pwsh" ? "powershell" : "auto";
  const unsafeGitReason = isShellTool
    ? inspectUnsafeGitInShellCommand(String(safeInput.command ?? ""), { dialect: shellDialect })
    : null;
  const effectiveClass = unsafeGitReason
    ? {
        ...safeClass,
        risk: RISK.HIGH,
        approval: true,
        reason: unsafeGitReason
      }
    : safeClass;

  // Plan Mode：严格只读探索，拦截一切写入与变更命令
  if (mode === "plan") {
    if (isShellTool) {
      const command = String(safeInput.command ?? "");
      const isMutating =
        effectiveClass.risk !== RISK.LOW ||
        Boolean(effectiveClass.isDevCommand) ||
        hasMutatingShellSyntaxForPlan(command, { dialect: shellDialect });
      if (isMutating) {
        return {
          allowed: false,
          decision: "deny",
          mode,
          risk: RISK.BLOCKED,
          reason: `Plan Mode read-only guard blocked non-read-only ${name} command (${effectiveClass.reason})`,
          sandboxed: isSandboxed
        };
      }
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: effectiveClass.risk,
        reason: `Read-only ${name} exploration allowed in Plan Mode`,
        sandboxed: isSandboxed
      };
    }

    const isReadOnlyAstRename = name === "ast_rename" && safeInput.apply !== true;
    const isReadOnlyMemory = name === "memory" && safeInput.command === "view";
    const isInMemoryLsp = (name === "lsp_probe" || name === "dap_probe") && safeInput.mode !== "process";
    const isReadOnlySwarm = name === "swarm" && (safeInput.action === "status" || safeInput.action === "models" || safeInput.action === "diff" || safeInput.action === "conflicts");

    if ((name === "schedule_manage" && safeInput.action === "list") || PLAN_READ_ONLY_TOOLS.has(name) || isReadOnlyAstRename || isReadOnlyMemory || isInMemoryLsp || isReadOnlySwarm) {
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: RISK.LOW,
        reason: `Read-only tool "${name}" allowed in Plan Mode`,
        sandboxed: isSandboxed
      };
    }

    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: `Plan Mode is strictly read-only: "${name}" write/mutation is blocked`,
      sandboxed: isSandboxed
    };
  }

  const isFileWriteTool =
    name === "write" ||
    name === "edit" ||
    name === "multi_edit" ||
    (name === "ast_rename" && safeInput.apply === true) ||
    (lowerName === "checkpoint_undo" && safeInput.dryRun !== true);
  const externalWriteNeedsApproval = Boolean(
    isFileWriteTool && isOutsideWorkspace && effectiveClass.reason !== "external edit root auto-approved"
  );
  const requiresApproval =
    Boolean(effectiveClass.approval) || effectiveClass.risk === RISK.HIGH || externalWriteNeedsApproval;

  if (mode === "default") {
    if (isFileWriteTool || requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: effectiveClass.risk ?? RISK.MEDIUM,
        reason: `Approval required in Default mode: ${effectiveClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    if (
      isShellTool &&
      Boolean(shellSandboxed) &&
      effectiveClass.risk === RISK.MEDIUM &&
      effectiveClass.ruleId === "shell.unallowlisted" &&
      !effectiveClass.hasWriteTarget &&
      !isOutsideWorkspace
    ) {
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: RISK.MEDIUM,
        reason: "Sandboxed local shell command auto-approved in Default mode (no high-risk or mutating rule matched)",
        sandboxed: isSandboxed,
        shellSandboxed: true
      };
    }
    if (isShellTool && effectiveClass.risk !== RISK.LOW) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: effectiveClass.risk ?? RISK.MEDIUM,
        reason: `Approval required for non-allowlisted ${name} in Default mode: ${effectiveClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: effectiveClass.risk ?? RISK.LOW,
      reason: effectiveClass.reason ?? "Allowed in Default mode",
      sandboxed: isSandboxed
    };
  }

  if (mode === "acceptEdits") {
    if (isFileWriteTool && !requiresApproval) {
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: effectiveClass.risk ?? RISK.MEDIUM,
        reason: "Workspace file edit auto-approved in Accept Edits mode",
        sandboxed: isSandboxed
      };
    }
    if (requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: effectiveClass.risk ?? RISK.HIGH,
        reason: `Approval required in Accept Edits mode: ${effectiveClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: effectiveClass.risk ?? RISK.LOW,
      reason: effectiveClass.reason ?? "Allowed in Accept Edits mode",
      sandboxed: isSandboxed
    };
  }

  if (mode === "auto") {
    if (requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: effectiveClass.risk ?? RISK.HIGH,
        reason: `High-risk boundary in Auto mode: ${effectiveClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: effectiveClass.risk ?? RISK.LOW,
      reason: effectiveClass.reason ?? "Allowed in Auto mode",
      sandboxed: isSandboxed
    };
  }

  // dontAsk：严格无头拒批模式，自动拒绝所有需要交互审批的操作（含文件写入与非白名单命令）
  if (isFileWriteTool || requiresApproval || (isShellTool && effectiveClass.risk !== RISK.LOW)) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: effectiveClass.risk ?? RISK.HIGH,
      reason: `Don't Ask mode rejected interactive-approval operation: ${effectiveClass.reason}`,
      sandboxed: isSandboxed
    };
  }

  return {
    allowed: true,
    decision: "allow",
    mode,
    risk: effectiveClass.risk ?? RISK.LOW,
    reason: effectiveClass.reason ?? "Allowed in Don't Ask mode",
    sandboxed: isSandboxed
  };
}
