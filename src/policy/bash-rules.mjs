import { RISK } from "#protocol/permission";
import { analyzeShellAst, normalizeCommandBasename } from "../shell-ast.mjs";
import { classifyAllowlistCommand, isAllowlistedCommandLegacy } from "../shell-allowlist.mjs";

const HIGH_RISK_BASH = [
  { pattern: /(?:^|[^\w])(?:rm|del)\b[^\r\n]*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b|--force\b|\/s\b|\/q\b)/i, reason: "recursive deletion" },
  { pattern: /\bRemove-Item\b[^\r\n]*-Recurse\b/i, reason: "recursive deletion" },
  { pattern: /\b(git\s+reset\s+--hard|git\s+clean\s+(?:-[a-z]*f|--force)|git\s+(?:checkout\s+(?:--\s+\S+|(?:-[a-z]*f\b|--force\b))|switch\s+(?:-[a-z]*f\b|--force\b|--discard-changes\b)|restore\s+\S+))/i, reason: "destructive git operation" },
  { pattern: /\b(format|mkfs|diskpart)\b/i, reason: "disk modification" },
  { pattern: /\b(shutdown|reboot|Stop-Computer|Restart-Computer)\b/i, reason: "system shutdown" },
  { pattern: /\b(sudo|runas)\b|\bStart-Process\b[\s\S]*-Verb\s+["']?RunAs\b/i, reason: "privilege escalation" },
  { pattern: /\b(chmod|chown)\b.*\b777\b/i, reason: "unsafe permissions" },
  { pattern: /\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b[\s\S]*\|\s*(?:sh|bash|zsh|pwsh(?:\.exe)?|powershell(?:\.exe)?|iex|Invoke-Expression)\b/i, reason: "remote script execution" },
  { pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s"'`])[-/](?:e|en|enc|enco|encod|encode|encoded(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)(?=$|[\s"'`=:])/i, reason: "encoded shell command" },
  { pattern: /\b(?:bash|sh|zsh|pwsh(?:\.exe)?|powershell(?:\.exe)?)\b[\s\S]*(?:<\(|\$\()[\s\S]*\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b/i, reason: "remote script execution" },
  { pattern: /\bInvoke-Expression\b|(?:^|[;|&(`{\n\r]\s*|\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s"'`;&|(]))iex(?=$|[\s;|&)`}"'\n\r(])/i, reason: "dynamic shell evaluation" }
];

const MEDIUM_RISK_BASH = [
  { pattern: /\b(npm|pnpm|yarn|pip|cargo)\s+(install|add)\b/i, reason: "dependency mutation" },
  { pattern: /\b(git\s+(commit|push|merge|rebase)|gh\s+pr)\b/i, reason: "repository mutation" },
  { pattern: /\b(docker|kubectl|terraform)\b/i, reason: "infrastructure command" }
];

export function classifyBashLegacy(command, options = {}) {
  const high = HIGH_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (high) return { risk: RISK.HIGH, reason: high.reason };
  const medium = MEDIUM_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (medium) return { risk: RISK.MEDIUM, reason: medium.reason };
  if (options.allowlist !== false && isAllowlistedCommandLegacy(command, options.extraCommands)) {
    return { risk: RISK.LOW, reason: "read-only or low-risk command" };
  }
  return { risk: RISK.MEDIUM, reason: "command not in the safe allowlist" };
}

const NETWORK_FETCH_COMMANDS = new Set([
  "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm"
]);
const REMOTE_EXEC_SHELLS = new Set([
  "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh",
  "pwsh", "pwsh.exe", "powershell", "powershell.exe",
  "iex", "invoke-expression", "python", "python3", "node", "ruby", "perl"
]);
const SHELL_INTERPRETER_NAMES = new Set([
  "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh",
  "pwsh", "pwsh.exe", "powershell", "powershell.exe"
]);
const SHELL_WRAPPER_NAMES = new Set(["sudo", "doas", "pkexec", "nohup", "time", "nice", "env", "command", "exec"]);

/** 从 git 命令参数中跳过全局选项（如 `-C dir`、`-c k=v`），提取真实子命令及其后参数。 */
function extractGitSubcommand(args) {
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
    return { sub: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return { sub: "", rest: [] };
}

function isGitRestoreStagedOnly(rest) {
  const preDash = [];
  for (const arg of rest) {
    if (arg === "--") break;
    preDash.push(arg);
  }
  const hasStaged = preDash.some((a) => a === "--staged" || (!a.startsWith("--") && /^-[a-zA-Z]*S/.test(a)));
  const hasWorktree = preDash.some((a) => a === "--worktree" || (!a.startsWith("--") && /^-[a-zA-Z]*W/.test(a)));
  return hasStaged && !hasWorktree;
}

function pipelineStageMatches(stage, targetSet) {
  if (targetSet.has(stage.name)) return true;
  if (SHELL_WRAPPER_NAMES.has(stage.name)) {
    for (const arg of stage.args) {
      if (arg.startsWith("-") || arg.includes("=")) continue;
      if (targetSet.has(normalizeCommandBasename(arg))) return true;
      break;
    }
  }
  return false;
}

function hasRemoteScriptExecutionAst(analysis) {
  for (const pipe of analysis.pipelines) {
    let seenFetcher = false;
    for (const stage of pipe.commands) {
      if (seenFetcher && pipelineStageMatches(stage, REMOTE_EXEC_SHELLS)) {
        return true;
      }
      if (pipelineStageMatches(stage, NETWORK_FETCH_COMMANDS)) {
        seenFetcher = true;
      }
    }
  }
  for (const cmd of analysis.commands) {
    if (!SHELL_INTERPRETER_NAMES.has(cmd.name)) continue;
    for (const word of cmd.rawArgs ?? []) {
      if (word?.hasProcessSubstitution || word?.hasCommandSubstitution || word?.hasSubExpr) {
        const subAnalysis = analyzeShellAst(word.raw, { dialect: analysis.dialect });
        if (subAnalysis.commands.some((subCmd) => NETWORK_FETCH_COMMANDS.has(subCmd.name))) {
          return true;
        }
      }
    }
  }
  return false;
}

const POWERSHELL_MUTATING_CMDLETS = new Set([
  "set-content", "sc", "add-content", "ac", "clear-content", "clc", "out-file",
  "new-item", "ni", "copy-item", "cpi", "move-item", "mi", "rename-item", "rni",
  "set-item", "si", "export-csv", "epcsv", "export-clixml",
  "remove-itemproperty", "rp", "set-itemproperty", "sp", "clear-itemproperty", "clp", "new-itemproperty"
]);

const DELETE_FILE_COMMANDS = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);

function isHighRiskCommandAst(cmd, dialect = "auto") {
  const name = cmd.name;
  const args = cmd.args;

  if (name === "rm") {
    let hasRec = false;
    let hasForce = false;
    let hasLongRecOrForce = false;
    let hasPsRecOrForce = false;
    for (const arg of args) {
      if (arg === "--") break;
      const low = arg.toLowerCase();
      if (low === "--recursive" || low === "--force") hasLongRecOrForce = true;
      if (low === "-r" || low === "--recursive") hasRec = true;
      if (low === "-f" || low === "--force") hasForce = true;
      if (/^[-/](?:re|rec|recu|recur|recurs|recurse)$/i.test(low) || /^[-/](?:fo|for|forc|force)$/i.test(low)) {
        hasPsRecOrForce = true;
      }
      if (!low.startsWith("--") && /^-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*$/i.test(arg)) {
        return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
      }
      if (!low.startsWith("--") && /^-[a-z]*r[a-z]*$/i.test(arg)) hasRec = true;
      if (!low.startsWith("--") && /^-[a-z]*f[a-z]*$/i.test(arg)) hasForce = true;
    }
    if (hasLongRecOrForce || hasPsRecOrForce || (hasRec && hasForce) || (dialect === "powershell" && (hasRec || hasForce))) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "del" || name === "erase" || name === "rd" || name === "rmdir") {
    if (
      args.some(
        (arg) =>
          /^\/(?:s|q)$/i.test(arg) ||
          /^-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r|-recursive|-force)$/i.test(arg) ||
          /^[-/](?:r|re|rec|recu|recur|recurs|recurse)$/i.test(arg) ||
          /^[-/](?:f|fo|for|forc|force)$/i.test(arg)
      )
    ) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "remove-item" || name === "ri") {
    if (
      args.some(
        (arg) =>
          /^[-/](?:r|re|rec|recu|recur|recurs|recurse)$/i.test(arg) ||
          /^[-/](?:f|fo|for|forc|force)$/i.test(arg)
      )
    ) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "git") {
    const { sub, rest } = extractGitSubcommand(args);
    if (sub === "reset" && rest.some((arg) => arg === "--hard")) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
    if (sub === "clean" && rest.some((arg) => arg === "--force" || (!arg.startsWith("--") && /^-[a-z]*f/i.test(arg)))) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
    if (sub === "checkout") {
      const sepIdx = rest.indexOf("--");
      const preDash = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
      if (
        (sepIdx !== -1 && sepIdx + 1 < rest.length) ||
        preDash.some((arg) => arg === "--force" || (!arg.startsWith("--") && /^-[a-z]*f/i.test(arg)))
      ) {
        return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
      }
    }
    if (sub === "switch") {
      const sepIdx = rest.indexOf("--");
      const preDash = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
      if (
        preDash.some(
          (arg) => arg === "--force" || arg === "--discard-changes" || (!arg.startsWith("--") && /^-[a-z]*f/i.test(arg))
        )
      ) {
        return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
      }
    }
    if (sub === "restore" && rest.some((arg) => arg && arg !== "--") && !isGitRestoreStagedOnly(rest)) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
  }

  if (
    name === "format" ||
    name === "format-volume" ||
    name === "clear-disk" ||
    name === "initialize-disk" ||
    name === "mkfs" ||
    name.startsWith("mkfs.") ||
    name === "diskpart" ||
    name === "fdisk"
  ) {
    return { risk: RISK.HIGH, reason: "disk modification", ruleId: "shell.disk_modification" };
  }

  if (name === "shutdown" || name === "reboot" || name === "halt" || name === "poweroff" || name === "stop-computer" || name === "restart-computer") {
    return { risk: RISK.HIGH, reason: "system shutdown", ruleId: "shell.system_shutdown" };
  }

  if (name === "stop-process" || name === "spps" || name === "kill" || name === "pkill" || name === "killall") {
    return { risk: RISK.HIGH, reason: "process termination", ruleId: "shell.process_termination" };
  }

  if (name === "reg") {
    const sub = String(args[0] ?? "").toLowerCase();
    if (sub === "delete" || sub === "import" || sub === "restore") {
      return { risk: RISK.HIGH, reason: "registry modification", ruleId: "shell.registry_modification" };
    }
  }

  if (name === "set-executionpolicy") {
    return { risk: RISK.HIGH, reason: "execution policy modification", ruleId: "shell.execution_policy" };
  }

  if (name === "sudo" || name === "runas" || name === "doas" || name === "pkexec") {
    return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
  }

  if (name === "start-process" || name === "saps") {
    for (let i = 0; i < args.length; i += 1) {
      const low = args[i].toLowerCase();
      if (/^[-/](?:v|ve|ver|verb)$/.test(low) && String(args[i + 1] ?? "").toLowerCase() === "runas") {
        return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
      }
      if (/^[-/](?:v|ve|ver|verb)[:=]runas$/i.test(low)) {
        return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
      }
    }
  }

  if (name === "sort") {
    for (const arg of args) {
      if (arg === "--") break;
      if (/^--co(?:m(?:p(?:r(?:e(?:s(?:s(?:-p(?:r(?:o(?:g(?:r(?:a(?:m)?)?)?)?)?)?)?)?)?)?)?)?)?(?:=|$)/i.test(arg)) {
        return { risk: RISK.HIGH, reason: "arbitrary command execution", ruleId: "shell.compress_program_exec" };
      }
    }
  }

  if ((name === "chmod" || name === "chown") && args.some((arg) => /(?:^|[^0-9])0?777(?=$|[^0-9])/.test(arg))) {
    return { risk: RISK.HIGH, reason: "unsafe permissions", ruleId: "shell.unsafe_permissions" };
  }

  return null;
}

const MUTATING_HTTP_METHODS = new Set(["post", "put", "patch", "delete"]);

function isExternalHttpMutation(cmd) {
  const name = cmd.name;
  if (!NETWORK_FETCH_COMMANDS.has(name)) return false;
  const args = cmd.args ?? [];
  if (name === "curl") {
    for (let i = 0; i < args.length; i += 1) {
      const arg = String(args[i] ?? "");
      if (!arg) continue;
      if (
        arg === "-d" ||
        arg === "--data" ||
        arg === "--data-raw" ||
        arg === "--data-binary" ||
        arg === "--data-urlencode" ||
        arg === "--data-ascii" ||
        arg === "--json" ||
        arg === "-F" ||
        arg === "--form" ||
        arg === "--form-string" ||
        arg === "-T" ||
        arg === "--upload-file" ||
        arg.startsWith("--data=") ||
        arg.startsWith("--data-raw=") ||
        arg.startsWith("--data-binary=") ||
        arg.startsWith("--data-urlencode=") ||
        arg.startsWith("--data-ascii=") ||
        arg.startsWith("--json=") ||
        arg.startsWith("--form=") ||
        arg.startsWith("--form-string=") ||
        arg.startsWith("--upload-file=") ||
        (arg.startsWith("-d") && arg.length > 2) ||
        (arg.startsWith("-F") && arg.length > 2) ||
        (arg.startsWith("-T") && arg.length > 2)
      ) {
        return true;
      }
      if ((arg === "-X" || arg === "--request") && i + 1 < args.length) {
        if (MUTATING_HTTP_METHODS.has(String(args[i + 1] ?? "").trim().toLowerCase())) return true;
        i += 1;
        continue;
      }
      if (arg.startsWith("-X") && arg.length > 2) {
        if (MUTATING_HTTP_METHODS.has(arg.slice(2).trim().toLowerCase())) return true;
      } else if (arg.startsWith("--request=")) {
        if (MUTATING_HTTP_METHODS.has(arg.slice("--request=".length).trim().toLowerCase())) return true;
      }
    }
    return false;
  }
  if (name === "wget") {
    for (let i = 0; i < args.length; i += 1) {
      const low = String(args[i] ?? "").toLowerCase();
      if (
        low === "--post-data" ||
        low === "--post-file" ||
        low === "--body-data" ||
        low === "--body-file" ||
        low.startsWith("--post-data=") ||
        low.startsWith("--post-file=") ||
        low.startsWith("--body-data=") ||
        low.startsWith("--body-file=")
      ) {
        return true;
      }
      if (low === "--method" && i + 1 < args.length) {
        if (MUTATING_HTTP_METHODS.has(String(args[i + 1] ?? "").trim().toLowerCase())) return true;
        i += 1;
        continue;
      }
      if (low.startsWith("--method=")) {
        if (MUTATING_HTTP_METHODS.has(low.slice("--method=".length).trim())) return true;
      }
    }
    return false;
  }
  // PowerShell: Invoke-WebRequest / iwr / Invoke-RestMethod / irm
  for (let i = 0; i < args.length; i += 1) {
    const low = String(args[i] ?? "").toLowerCase();
    if (/^[-/](?:body|infile)(?:$|:|=)/.test(low)) {
      return true;
    }
    if (/^[-/]method$/.test(low) && i + 1 < args.length) {
      if (MUTATING_HTTP_METHODS.has(String(args[i + 1] ?? "").trim().toLowerCase())) return true;
      i += 1;
      continue;
    }
    const m = /^[-/]method[:=](.+)$/.exec(low);
    if (m && MUTATING_HTTP_METHODS.has(m[1].trim())) {
      return true;
    }
  }
  return false;
}

function isMediumRiskCommandAst(cmd) {
  const name = cmd.name;
  const args = cmd.args;
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "pip" || name === "pip3" || name === "cargo") {
    const sub = String(args[0] ?? "").toLowerCase();
    if (sub === "install" || sub === "add") {
      return { risk: RISK.MEDIUM, reason: "dependency mutation", ruleId: "shell.dependency_mutation" };
    }
  }
  if (name === "git") {
    const { sub } = extractGitSubcommand(args);
    if (sub === "commit" || sub === "push" || sub === "merge" || sub === "rebase") {
      return { risk: RISK.MEDIUM, reason: "repository mutation", ruleId: "shell.repository_mutation" };
    }
    if (sub === "restore") {
      return { risk: RISK.MEDIUM, reason: "repository index mutation", ruleId: "shell.git_restore_staged" };
    }
  }
  if (name === "gh" && String(args[0] ?? "").toLowerCase() === "pr") {
    return { risk: RISK.MEDIUM, reason: "repository mutation", ruleId: "shell.repository_mutation" };
  }
  if (name === "docker" || name === "kubectl" || name === "terraform") {
    return { risk: RISK.MEDIUM, reason: "infrastructure command", ruleId: "shell.infrastructure" };
  }
  if (name === "reg") {
    return { risk: RISK.MEDIUM, reason: "registry mutation", ruleId: "shell.registry_mutation" };
  }
  if (name === "start-process" || name === "saps") {
    return { risk: RISK.MEDIUM, reason: "process launch", ruleId: "shell.process_launch" };
  }
  if (POWERSHELL_MUTATING_CMDLETS.has(name)) {
    return { risk: RISK.MEDIUM, reason: "shell file mutation", ruleId: "shell.ps_file_write" };
  }
  if (DELETE_FILE_COMMANDS.has(name)) {
    return { risk: RISK.MEDIUM, reason: "file deletion", ruleId: "shell.file_deletion" };
  }
  if (isExternalHttpMutation(cmd)) {
    return { risk: RISK.MEDIUM, reason: "external HTTP mutation", ruleId: "shell.external_http_mutation" };
  }
  return null;
}

/**
 * 基于 Bash/PowerShell 语法树 AST 对命令进行风险分类。
 * 支持 `options.engine = "ast" | "legacy"`（默认 `"ast"`）与 `options.dialect = "auto" | "bash" | "powershell"`。
 */
export function classifyBash(command, options = {}) {
  if (options?.engine === "legacy") {
    return classifyBashLegacy(command, options);
  }
  const astOpts = options?.dialect ? { dialect: options.dialect } : {};
  const analysis = options?.analysis ?? analyzeShellAst(command, astOpts);

  if (analysis.encodedCommands.length > 0) {
    return {
      risk: RISK.HIGH,
      reason: "encoded shell command",
      ruleId: "shell.encoded_command",
      allowHint: "Use plain-text commands instead of -EncodedCommand."
    };
  }
  if (hasRemoteScriptExecutionAst(analysis)) {
    return {
      risk: RISK.HIGH,
      reason: "remote script execution",
      ruleId: "shell.remote_script_exec",
      allowHint: "Download and inspect scripts locally before execution."
    };
  }
  if (
    analysis.dynamicEvaluations.some(
      (item) =>
        item.kind === "iex" ||
        item.kind === "invoke-expression" ||
        item.kind === "eval" ||
        (item.kind === "powershell-call" && item.isDynamicTarget)
    )
  ) {
    return {
      risk: RISK.HIGH,
      reason: "dynamic shell evaluation",
      ruleId: "shell.dynamic_eval",
      allowHint: "Avoid Invoke-Expression / eval on dynamic strings."
    };
  }
  for (const cmd of analysis.commands) {
    const hit = isHighRiskCommandAst(cmd, analysis.dialect);
    if (hit) return hit;
  }

  if (analysis.parseError) {
    return {
      risk: RISK.HIGH,
      reason: `malformed shell syntax (${analysis.parseError.code}): ${analysis.parseError.message}`,
      parseError: analysis.parseError,
      ruleId: "shell.syntax_error",
      allowHint: "Fix unclosed quotes, brackets, or syntax errors."
    };
  }

  for (const cmd of analysis.commands) {
    const hit = isMediumRiskCommandAst(cmd);
    if (hit) return hit;
  }

  if (options.allowlist !== false) {
    const allow = classifyAllowlistCommand(command, options.extraCommands, {
      analysis,
      dialect: options?.dialect,
      allowDevCommands: options?.allowDevCommands
    });
    if (allow.allowlisted) {
      if (allow.category === "dev-task") {
        return {
          risk: RISK.LOW,
          reason: "allowlisted dev command",
          ruleId: "shell.dev_command",
          isDevCommand: true
        };
      }
      if (allow.category === "dev-version") {
        return {
          risk: RISK.LOW,
          reason: "read-only version probe",
          ruleId: "shell.dev_version_probe"
        };
      }
      return {
        risk: RISK.LOW,
        reason: "read-only or low-risk command",
        ruleId: "shell.allowlist_read"
      };
    }
  }
  return {
    risk: RISK.MEDIUM,
    reason: "command not in the safe allowlist",
    ruleId: "shell.unallowlisted",
    hasWriteTarget: Boolean(
      analysis.hasOutputRedirect ||
      analysis.writeTargets.length > 0 ||
      analysis.hasDynamicWriteTarget
    )
  };
}
