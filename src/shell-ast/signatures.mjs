import { createHash } from "node:crypto";
import { analyzeShellAst } from "./bash-eval.mjs";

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
