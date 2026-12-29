import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLAN_READ_ONLY_TOOLS, RISK } from "#protocol/permission";
import { normalizeMsysDrivePath } from "#protocol/path-safety";
import { analyzeShellAst } from "./shell-ast.mjs";
import { classifyBash, classifyBashLegacy } from "./policy/bash-rules.mjs";
import { parseConnectorToolTarget, resolveConnectorToolPolicy } from "./policy/connector.mjs";
import { containsSecretLikeInput, validateToolInput } from "./policy/input-validation.mjs";
import {
  inspectProtectedShellTarget,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchProtectedPathWithRealpath,
  matchesProtectedPath,
  normalizeForPolicy,
  protectedShellWriteTarget,
  protectedShellWriteTargetLegacy,
  resolveNearestExistingRealPath
} from "./policy/path-protection.mjs";

export {
  RISK,
  classifyBash,
  classifyBashLegacy,
  containsSecretLikeInput,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchProtectedPathWithRealpath,
  matchesProtectedPath,
  normalizeForPolicy,
  parseConnectorToolTarget,
  protectedShellWriteTarget,
  protectedShellWriteTargetLegacy,
  resolveConnectorToolPolicy,
  resolveNearestExistingRealPath,
  validateToolInput
};

/**
 * Stable fingerprint of the decision-relevant policy configuration.
 */
export function policyRuleVersion(config) {
  if (!config || typeof config !== "object") return "unversioned";
  try {
    const subset = {
      approval: config.approval ?? null,
      limits: config.limits ?? null,
      policy: config.policy ?? null,
      allowlist: config.allowlist ?? config.commandAllowlist ?? null,
      protectedPaths: config.protectedPaths ?? config.protectPaths ?? null,
      ...(config.connectorPolicies !== undefined ? { connectorPolicies: config.connectorPolicies } : {})
    };
    return createHash("sha256").update(JSON.stringify(subset)).digest("hex").slice(0, 16);
  } catch {
    return "unversioned";
  }
}

export const UNREGISTERED_SHELL_TOOLS = new Set([
  "cmd", "cmd.exe", "shell", "sh", "zsh", "dash", "ash", "ksh", "mksh", "fish",
  "terminal_exec", "run_command", "exec_command", "execute_command",
  "shell_exec", "bash_exec", "pwsh_exec", "powershell_exec", "win_shell"
]);

function pushNormalizedHomeCandidate(list, raw) {
  if (typeof raw !== "string" || !raw.trim()) return;
  const trimmed = raw.trim();
  const pushOne = (candidate) => {
    const norm = normalizeMsysDrivePath(candidate.replace(/^\\\\\?\\/, "").replaceAll("\\", "/"))
      .replace(/\/+$/, "")
      .toLowerCase();
    if (norm && !list.includes(norm)) list.push(norm);
  };
  pushOne(trimmed);
  try {
    const real = fs.realpathSync.native(trimmed);
    if (real) pushOne(real);
  } catch {
    // catch-ok: 家目录别名或自定义 agentDir 尚未存在时保留词法归一化路径
  }
}

function collectKnownHomeDirs() {
  const rawHomes = [os.homedir(), process.env.HOME, process.env.USERPROFILE];
  const homes = [];
  for (const raw of rawHomes) {
    pushNormalizedHomeCandidate(homes, raw);
  }
  const rawAgentDir =
    (typeof process.env.EQUAXIS_AGENT_DIR === "string" && process.env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof process.env.PI_CODING_AGENT_DIR === "string" ? process.env.PI_CODING_AGENT_DIR.trim() : "");
  const agentDirs = [];
  pushNormalizedHomeCandidate(agentDirs, rawAgentDir);
  homes.sort((a, b) => b.length - a.length);
  agentDirs.sort((a, b) => b.length - a.length);
  return { homes, agentDirs };
}

function canonicalizeSlashPath(slashPath) {
  const raw = String(slashPath ?? "");
  const isHome = raw === "<home>" || raw.startsWith("<home>/");
  const prefix = isHome ? "<home>" : "";
  const body = isHome ? raw.slice(prefix.length) : raw;
  const driveMatch = !isHome ? /^([a-z]:)\/(.*)$/.exec(body) : null;
  const rootPrefix = isHome ? "<home>" : driveMatch ? driveMatch[1] : body.startsWith("/") ? "" : null;
  const rest = driveMatch ? driveMatch[2] : body;
  const stack = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (rootPrefix === null) stack.push("..");
      continue;
    }
    stack.push(seg);
  }
  if (rootPrefix === "<home>") return stack.length > 0 ? `<home>/${stack.join("/")}` : "<home>";
  if (rootPrefix !== null) return `${rootPrefix}/${stack.join("/")}`;
  return stack.join("/");
}

function stripShellPathObfuscation(raw) {
  return String(raw ?? "")
    .replace(/`/g, "")
    .replace(/\\([^\\/:*?"<>|\s])/g, "$1")
    .replace(/['"]+/g, "");
}

function normalizeSymbolicHome(rawSlash, homes, agentDirs) {
  const agentList = Array.isArray(agentDirs) ? agentDirs : agentDirs ? [agentDirs] : [];
  let s = rawSlash.trim().replace(/^\\\\\?\\/, "").replaceAll("\\", "/").replace(/\/+/g, "/");
  s = s
    .replace(/^(?:\$\{env:(?:equaxis_agent_dir|pi_coding_agent_dir)\}|\$env:(?:equaxis_agent_dir|pi_coding_agent_dir)|\$\{(?:equaxis_agent_dir|pi_coding_agent_dir)\}|\$(?:equaxis_agent_dir|pi_coding_agent_dir)|%(?:equaxis_agent_dir|pi_coding_agent_dir)%)(?=$|\/)/i, "<home>/.equaxis/agent")
    .replace(/^(?:~|\$\{env:(?:userprofile|home)\}|\$env:(?:userprofile|home)|\$\{(?:userprofile|home|homepath)\}|\$(?:userprofile|home|homepath)|%(?:userprofile|home|homepath)%|%homedrive%%homepath%|\$env:homedrive\$env:homepath)(?=$|\/)/i, "<home>");
  const hasWinDriveHome =
    process.platform === "win32" ||
    homes.some((h) => /^[a-z]:\//.test(h)) ||
    agentList.some((d) => /^[a-z]:\//.test(d));
  if (hasWinDriveHome) {
    s = normalizeMsysDrivePath(s, "win32");
  }
  const lower = s.toLowerCase();
  const candidates = lower.includes("..") ? [canonicalizeSlashPath(lower), lower] : [lower];
  for (const cand of candidates) {
    for (const agentDir of agentList) {
      if (cand === agentDir || cand.startsWith(`${agentDir}/`)) {
        return `<home>/.equaxis/agent${cand.slice(agentDir.length)}`;
      }
    }
    for (const h of homes) {
      if (cand === h || cand.startsWith(`${h}/`)) {
        return `<home>${cand.slice(h.length)}`;
      }
    }
  }
  return lower;
}

function matchNormalizedCredentialCandidate(norm) {
  if (!norm) return null;
  if (norm.includes("\0")) return "null-byte";
  const canon = canonicalizeSlashPath(norm);

  if (/(?:^|\/)\.ssh(?:\/|$)/.test(canon)) return "~/.ssh";
  if (/(?:^|\/)\.aws(?:\/|$)/.test(canon)) return "~/.aws";
  if (/(?:^|\/)\.gnupg(?:\/|$)/.test(canon)) return "~/.gnupg";
  if (/(?:^|\/)(?:\.equaxis|\.pi)\/auth\.json$/.test(canon)) return ".equaxis/auth.json";
  if (/(?:^|\/)(?:\.equaxis|\.pi)\/agent\/(?:auth\.json|oauth[^/]*|credentials[^/]*|models\.json)$/.test(canon)) {
    return "~/.equaxis/agent/auth.json";
  }
  if (/(?:^|\/)(?:\.equaxis|\.pi)\/agent(?:$|\/\*|\/\*\*|\/[^/]*\*)/.test(canon)) {
    return "~/.equaxis/agent/**";
  }

  if (canon === "<home>" || canon.startsWith("<home>/")) {
    const rel = canon === "<home>" ? "" : canon.slice("<home>/".length);
    if (!rel) return null;
    if (rel === ".pi" || /^\.pi\/(?:\*|\*\*)/.test(rel)) return "~/.pi/**";
    if (rel === ".equaxis" || /^\.equaxis\/(?:\*|\*\*)/.test(rel)) return "~/.equaxis/**";
    if (rel === ".pi/agent" || rel.startsWith(".pi/agent/") || rel === ".equaxis/agent" || rel.startsWith(".equaxis/agent/")) {
      const prefix = rel === ".equaxis/agent" || rel.startsWith(".equaxis/agent/") ? ".equaxis/agent" : ".pi/agent";
      const sub = rel === prefix ? "" : rel.slice(`${prefix}/`.length);
      const isExplicitSkill =
        (sub === "skills" || sub.startsWith("skills/")) &&
        !sub.includes("*") &&
        !sub.includes("?") &&
        !/(?:^|\/)(?:auth|oauth|credential|secret|token)/.test(sub);
      return isExplicitSkill ? null : "~/.equaxis/agent/**";
    }
    if (/^\.(?:\*|(?:e|p|s|a|g|k)[^/]*\*)(?:\/|$)/.test(rel) || /^\.(?:e|p)[^/]*\*\/(?:\*|agent\b)/.test(rel)) {
      return "~/.credentials-glob";
    }
    if (rel === ".kube" || rel.startsWith(".kube/")) return "~/.kube";
    if (rel === ".docker/config.json" || /^\.docker\/(?:\*|\*\*)/.test(rel)) return "~/.docker/config.json";
    if (rel === ".config/gh" || rel.startsWith(".config/gh/")) return "~/.config/gh";
    if (rel === ".config/gcloud" || rel.startsWith(".config/gcloud/")) return "~/.config/gcloud";
    if (rel === ".azure" || rel.startsWith(".azure/")) return "~/.azure";
    if (rel === ".npmrc" || rel === ".pypirc" || rel === ".netrc" || rel === ".git-credentials" || rel === ".vault-token") {
      return `~/${rel}`;
    }
    if (rel === ".equaxis/hub" || rel.startsWith(".equaxis/hub/") || /^\.equaxis\/(?:auth|credential|secret)/.test(rel)) {
      return "~/.equaxis/hub";
    }
    if (rel === "**" || /^\*\*(?:\/|$)/.test(rel) || /^\*\/.*(?:json|key|pem|auth|ssh|aws|gnupg|pi)/.test(rel)) {
      return "~/**";
    }
  }
  return null;
}

function splitCredentialPathCandidates(rawValue) {
  const raw = String(rawValue ?? "").trim();
  if (!raw) return [];
  const items = [];
  const rawItems = raw.includes(",") ? raw.split(",") : [raw];
  for (const part of rawItems) {
    const cleaned = part.trim().replace(/^['"]+|['"]+$/g, "");
    if (cleaned) items.push(cleaned);
  }
  return items;
}

function expandEnvRefsForCredentialCheck(text, envMap) {
  if (!envMap || envMap.size === 0) return [text];
  const expanded = text
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => envMap.get(k) ?? envMap.get(k.toUpperCase()) ?? m)
    .replace(/\$(?!env:)([A-Za-z_][A-Za-z0-9_]*)/g, (m, k) => envMap.get(k) ?? envMap.get(k.toUpperCase()) ?? m)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => envMap.get(k.toUpperCase()) ?? envMap.get(k) ?? m);
  return expanded !== text ? [text, expanded] : [text];
}

export function inspectHostCredentialPath(targetPath, cwd, envMap = null) {
  const candidates = splitCredentialPathCandidates(targetPath);
  if (candidates.length === 0) return null;
  const { homes, agentDirs } = collectKnownHomeDirs();

  for (const candidate of candidates) {
    if (candidate.includes("\0")) return { pattern: "null-byte", target: candidate };
    for (const expanded of expandEnvRefsForCredentialCheck(candidate, envMap)) {
      const variants = [expanded];
      const deobf = stripShellPathObfuscation(expanded);
      if (deobf && deobf !== expanded) variants.push(deobf);

      for (const variant of variants) {
        const symNorm = normalizeSymbolicHome(variant, homes, agentDirs);
        const directHit = matchNormalizedCredentialCandidate(symNorm);
        if (directHit) return { pattern: directHit, target: candidate };

        const hasSymbolicPrefix = symNorm.startsWith("<home>") || /[$%]/.test(variant);
        if (cwd && !hasSymbolicPrefix && !variant.includes("*") && !variant.includes("?")) {
          try {
            const abs = path.resolve(normalizeMsysDrivePath(cwd), normalizeMsysDrivePath(variant));
            const absHit = matchNormalizedCredentialCandidate(normalizeSymbolicHome(abs, homes, agentDirs));
            if (absHit) return { pattern: absHit, target: candidate };
            const real = resolveNearestExistingRealPath(abs, cwd);
            if (real) {
              const realHit = matchNormalizedCredentialCandidate(normalizeSymbolicHome(real, homes, agentDirs));
              if (realHit) return { pattern: realHit, target: candidate };
            }
          } catch {
            // catch-ok: 非法路径字符忽略
          }
        }
      }
    }
  }
  return null;
}

function collectAssignmentEnvMap(command, analysis) {
  const envMap = new Map();
  const record = (name, val) => {
    if (!name || typeof val !== "string") return;
    const cleaned = val.trim().replace(/^['"]+|['"]+$/g, "");
    envMap.set(name, cleaned);
    envMap.set(name.toUpperCase(), cleaned);
  };
  for (const item of analysis?.assignments ?? []) {
    record(item?.name, item?.value);
  }
  for (const cmd of analysis?.commands ?? []) {
    for (const item of cmd?.assignments ?? []) {
      record(item?.name, item?.value);
    }
  }
  const assignRe = /(?:^|[;\r\n&|]\s*)(?:\$)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s;&|\r\n]+)/g;
  for (const match of String(command ?? "").matchAll(assignRe)) {
    record(match[1], match[2]);
  }
  return envMap;
}

const SKIP_PATTERN_ARG_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg"]);
const LITERAL_PRINT_COMMANDS = new Set(["echo", "printf", "write-output", "true", "false"]);

function extractShellCommandPathCandidates(cmd) {
  const name = cmd?.name ?? "";
  const rawArgs = Array.isArray(cmd?.rawArgs) ? cmd.rawArgs : [];
  const argPairs = rawArgs.map((w, idx) => ({
    norm: w?.normalizedText || w?.text || cmd.args?.[idx] || "",
    win: w?.windowsText || w?.normalizedText || w?.text || cmd.args?.[idx] || ""
  }));
  const targets = [];
  const pushArg = (pair) => {
    if (!pair) return;
    if (pair.win) targets.push(pair.win);
    if (pair.norm && pair.norm !== pair.win) targets.push(pair.norm);
  };

  if (LITERAL_PRINT_COMMANDS.has(name)) {
    return targets;
  }

  if (SKIP_PATTERN_ARG_COMMANDS.has(name)) {
    let stopOpts = false;
    let hasExplicitPattern = false;
    let skipFirstPositional = true;
    for (let i = 0; i < argPairs.length; i += 1) {
      const a = argPairs[i].norm;
      const low = a.toLowerCase();
      if (!stopOpts && a === "--") {
        stopOpts = true;
        skipFirstPositional = !hasExplicitPattern;
        continue;
      }
      if (!stopOpts && a.startsWith("-") && a.length > 1) {
        if (a.startsWith("--")) {
          if (/^--reg(?:e(?:x(?:p)?)?)?$/.test(low)) {
            hasExplicitPattern = true;
            i += 1;
          } else if (/^--reg(?:e(?:x(?:p)?)?)?=/.test(low)) {
            hasExplicitPattern = true;
          } else if (low === "--file") {
            hasExplicitPattern = true;
            if (i + 1 < argPairs.length) pushArg(argPairs[++i]);
          } else if (low.startsWith("--file=")) {
            hasExplicitPattern = true;
            targets.push(argPairs[i].win.slice(argPairs[i].win.indexOf("=") + 1));
          } else if (/^--exclude-f(?:r(?:o(?:m)?)?)?$/.test(low)) {
            if (i + 1 < argPairs.length) pushArg(argPairs[++i]);
          } else if (/^--exclude-f(?:r(?:o(?:m)?)?)?=/.test(low)) {
            targets.push(argPairs[i].win.slice(argPairs[i].win.indexOf("=") + 1));
          } else if (low === "--glob" || low === "--iglob" || low === "--ignore-file") {
            if (i + 1 < argPairs.length) pushArg(argPairs[++i]);
          } else if (low.startsWith("--glob=") || low.startsWith("--iglob=") || low.startsWith("--ignore-file=")) {
            targets.push(argPairs[i].win.slice(argPairs[i].win.indexOf("=") + 1));
          } else if (
            low === "--max-count" ||
            low === "--type" ||
            low === "--type-not" ||
            low === "--context" ||
            low === "--before-context" ||
            low === "--after-context"
          ) {
            i += 1;
          }
          continue;
        }
        const rawWin = argPairs[i].win;
        const flags = a.slice(1);
        for (let j = 0; j < flags.length; j += 1) {
          const ch = flags[j];
          if (ch === "e") {
            hasExplicitPattern = true;
            if (j === flags.length - 1) i += 1;
            break;
          }
          if (ch === "f") {
            hasExplicitPattern = true;
            if (j < flags.length - 1) {
              const attached = rawWin.slice(1 + j + 1);
              if (attached) {
                targets.push(attached);
                if (attached.startsWith("=")) targets.push(attached.slice(1));
              }
            } else if (i + 1 < argPairs.length) {
              pushArg(argPairs[++i]);
            }
            break;
          }
          if (ch === "g") {
            if (j < flags.length - 1) {
              const attached = rawWin.slice(1 + j + 1);
              if (attached) {
                targets.push(attached);
                if (attached.startsWith("=")) targets.push(attached.slice(1));
              }
            } else if (i + 1 < argPairs.length) {
              pushArg(argPairs[++i]);
            }
            break;
          }
          if (ch === "m" || ch === "A" || ch === "B" || ch === "C" || (name === "rg" && (ch === "t" || ch === "T"))) {
            if (j === flags.length - 1) i += 1;
            break;
          }
        }
        continue;
      }
      if (skipFirstPositional && !hasExplicitPattern) {
        skipFirstPositional = false;
        continue;
      }
      pushArg(argPairs[i]);
    }
    return targets;
  }

  if (name === "select-string" || name === "sls") {
    let hasExplicitPattern = false;
    let hasExplicitPath = false;
    for (let i = 0; i < argPairs.length; i += 1) {
      const low = argPairs[i].norm.toLowerCase();
      if (/^[-/](?:pat|patt|patte|patter|pattern)(?:[:=]|$)/i.test(low)) {
        hasExplicitPattern = true;
        if (!low.includes(":") && !low.includes("=") && i + 1 < argPairs.length) i += 1;
        continue;
      }
      if (/^[-/](?:path|literalpath|lp)(?:[:=]|$)/i.test(low)) {
        hasExplicitPath = true;
        if (low.includes(":") || low.includes("=")) {
          targets.push(argPairs[i].win.slice(argPairs[i].win.search(/[:=]/) + 1));
        } else if (i + 1 < argPairs.length) {
          pushArg(argPairs[++i]);
        }
        continue;
      }
      if (low.startsWith("-") || low.startsWith("/")) {
        if ((low === "-encoding" || low === "-context") && i + 1 < argPairs.length) i += 1;
        continue;
      }
      if (!hasExplicitPattern && !hasExplicitPath) {
        hasExplicitPattern = true;
        continue;
      }
      pushArg(argPairs[i]);
    }
    return targets;
  }

  for (const pair of argPairs) {
    const eqOrColon = pair.win.search(/[:=]/);
    if ((pair.win.startsWith("-") || pair.win.startsWith("/")) && eqOrColon !== -1) {
      targets.push(pair.win.slice(eqOrColon + 1));
    }
    pushArg(pair);
  }
  return targets;
}

const INLINE_CREDENTIAL_TEXT_RE =
  /(?:^|[\s"'`(/\\])(?:~|[.$%]?(?:env:)?(?:userprofile|home|equaxis_agent_dir|pi_coding_agent_dir)|[a-z]:|\/[a-z])?[/\\]*(?:\.(?:equaxis|pi)[/\\]+agent(?:[/\\]+(?:auth\.json|oauth|credentials|models\.json|\*\*?)|$)|\.(?:equaxis|pi)[/\\]+auth\.json|\.ssh(?:[/\\]|$)|\.aws(?:[/\\]|$)|\.gnupg(?:[/\\]|$)|\.kube(?:[/\\]|$)|\.docker[/\\]+config\.json|\.config[/\\]+(?:gh|gcloud)(?:[/\\]|$)|\.azure(?:[/\\]|$)|\.git-credentials|\.netrc|\.npmrc|\.pypirc|\.vault-token|\.equaxis[/\\]+hub)/i;

function inspectHostCredentialShellCall(command, { dialect = "auto", analysis, cwd } = {}) {
  const ast = analysis ?? analyzeShellAst(command, { dialect });
  const envMap = collectAssignmentEnvMap(command, ast);

  for (const [, val] of envMap.entries()) {
    const hit = inspectHostCredentialPath(val, cwd, envMap);
    if (hit) return hit;
  }

  for (const cmd of ast.commands) {
    for (const candidate of extractShellCommandPathCandidates(cmd)) {
      const hit = inspectHostCredentialPath(candidate, cwd, envMap);
      if (hit) return hit;
    }
  }

  for (const redir of ast.redirects) {
    const cand = redir?.target?.windowsText || redir?.target?.normalizedText || redir?.target?.text;
    if (cand) {
      const hit = inspectHostCredentialPath(cand, cwd, envMap);
      if (hit) return hit;
    }
  }

  for (const interp of ast.inlineInterpreters) {
    if (interp?.code && INLINE_CREDENTIAL_TEXT_RE.test(interp.code)) {
      return { pattern: "host credential directory", target: interp.command };
    }
  }

  if (ast.parseError || ast.dynamicEvaluations.length > 0) {
    for (const token of String(command ?? "").split(/[\s;|&()<>]+/)) {
      const hit = inspectHostCredentialPath(token, cwd, envMap);
      if (hit) return hit;
    }
  }

  return null;
}

function credentialBlockVerdict(hit) {
  return {
    risk: RISK.BLOCKED,
    reason: `host credential path access blocked: ${hit.pattern}`,
    approval: false,
    ruleId: "policy.credential_path_blocked",
    allowHint: "Never read, scan, or modify host credential directories (~/.equaxis/agent/auth.json, ~/.ssh, ~/.aws, ~/.gnupg)."
  };
}

function classifyRegisteredShellCall(dialect, input, config, cwd) {
  const command = String(input?.command ?? "");
  const analysis = analyzeShellAst(command, { dialect });
  const credHit = inspectHostCredentialShellCall(command, { dialect, analysis, cwd });
  if (credHit) {
    return credentialBlockVerdict(credHit);
  }
  const targetHit = inspectProtectedShellTarget(command, config?.protectPaths, { dialect, analysis, cwd });
  if (targetHit && targetHit.kind !== "inline-read") {
    return {
      risk: RISK.BLOCKED,
      reason: `shell write targets protected path: ${targetHit.pattern} (explicit write blocked)`,
      approval: false,
      ruleId: "shell.protected_path_write",
      allowHint: "Write to an unprotected workspace file instead."
    };
  }
  if (targetHit && targetHit.kind === "inline-read") {
    return {
      risk: RISK.HIGH,
      reason: `inline ${targetHit.interpreter ?? "script"} references protected path (${targetHit.pattern}) in suspected read/inspect operation; approval required`,
      approval: true,
      ruleId: "shell.inline_protected_inspect",
      allowHint: "Prefer read-only workspace tools or approve this inline inspection."
    };
  }
  const result = classifyBash(command, {
    dialect,
    allowlist: config?.commandAllowlist?.enabled !== false,
    extraCommands: config?.commandAllowlist?.extraCommands ?? [],
    allowDevCommands: config?.approval?.allowDevCommands !== false,
    analysis
  });
  return {
    ...result,
    approval: result.risk === RISK.HIGH && Boolean(config?.approval?.highRiskBash)
  };
}

function classifyUnregisteredShellCall(toolName, input, config, cwd) {
  const rawCmd =
    typeof input?.command === "string"
      ? input.command
      : typeof input?.cmd === "string"
        ? input.cmd
        : typeof input?.script === "string"
          ? input.script
          : "";
  if (rawCmd) {
    const credHit = inspectHostCredentialShellCall(rawCmd, { dialect: "auto", cwd });
    if (credHit) {
      return credentialBlockVerdict(credHit);
    }
    const protectedPattern = protectedShellWriteTarget(rawCmd, config?.protectPaths, { dialect: "auto", cwd });
    if (protectedPattern) {
      return {
        risk: RISK.BLOCKED,
        reason: `shell write targets protected path: ${protectedPattern} (explicit write blocked)`,
        approval: false,
        ruleId: "shell.protected_path_write",
        allowHint: "Write to an unprotected workspace file instead."
      };
    }
  }
  return {
    risk: RISK.HIGH,
    reason: `unregistered shell tool "${toolName}" requires explicit approval (fail-closed)`,
    approval: true,
    ruleId: "shell.unregistered_tool",
    allowHint: "Use registered bash or powershell tools instead of unregistered shell runners."
  };
}

function classifyReadInspectionTool(ruleId, input, cwd, { checkPatternAsPath = false } = {}) {
  const candidates = [input?.path, input?.file_path, input?.dir, input?.glob];
  if (checkPatternAsPath) candidates.push(input?.pattern);
  for (const cand of candidates) {
    if (typeof cand !== "string" || !cand.trim()) continue;
    const credHit = inspectHostCredentialPath(cand, cwd);
    if (credHit) return credentialBlockVerdict(credHit);
  }
  return { risk: RISK.LOW, reason: "read-only workspace inspection", approval: false, ruleId };
}

function classifyBatchReadInspectionTool(ruleId, input, config, cwd) {
  const protectPaths = Array.isArray(config?.protectPaths) ? config.protectPaths : [];
  const rawQueries = Array.isArray(input?.queries) ? input.queries : [];
  const checkCand = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    if (raw.includes("\0")) {
      return { risk: RISK.BLOCKED, reason: "invalid NUL byte in search path", approval: false, ruleId: "fs.protected_path" };
    }
    const credHit = inspectHostCredentialPath(raw, cwd);
    if (credHit) return credentialBlockVerdict(credHit);
    const cleaned = raw.replace(/^!+/, "");
    if (cleaned) {
      const protHit = matchProtectedPathWithRealpath(cleaned, protectPaths, cwd, { exemptEnvTemplate: true });
      if (protHit) {
        return {
          risk: RISK.BLOCKED,
          reason: `protected path matched: ${protHit}`,
          approval: false,
          ruleId: "fs.protected_path",
          allowHint: "Search an unprotected workspace path instead."
        };
      }
    }
    return null;
  };
  for (const cand of [input?.path, input?.dir, input?.glob]) {
    const blocked = checkCand(cand);
    if (blocked) return blocked;
  }
  for (const q of rawQueries) {
    if (!q || typeof q !== "object") continue;
    for (const cand of [q.path, q.file_path, q.dir, q.glob]) {
      const blocked = checkCand(cand);
      if (blocked) return blocked;
    }
    if (typeof q.path === "string" && q.path.trim() && isOutsideWorkspace(q.path, cwd)) {
      return {
        risk: RISK.BLOCKED,
        reason: `batch grep path escapes workspace: ${q.path}`,
        approval: false,
        ruleId: "fs.outside_workspace",
        allowHint: "Keep batch grep paths inside the workspace root."
      };
    }
  }
  return { risk: RISK.LOW, reason: "read-only workspace inspection", approval: false, ruleId };
}

function classifyFileMutation(input, config, cwd) {
  const targetPath = String(input?.path ?? "");
  const credHit = inspectHostCredentialPath(targetPath, cwd);
  if (credHit) {
    return credentialBlockVerdict(credHit);
  }
  const realTarget = resolveNearestExistingRealPath(targetPath, cwd);
  if (realTarget) {
    const realCredHit = inspectHostCredentialPath(realTarget, cwd);
    if (realCredHit) return credentialBlockVerdict(realCredHit);
  }
  const protectedPattern = matchProtectedPathWithRealpath(targetPath, config?.protectPaths, cwd);
  if (protectedPattern) {
    return {
      risk: RISK.BLOCKED,
      reason: `protected path matched: ${protectedPattern}`,
      approval: false,
      ruleId: "fs.protected_path",
      allowHint: "Edit an unprotected workspace file instead."
    };
  }
  if (isOutsideWorkspace(targetPath, cwd)) {
    const externalPolicy = config?.approval?.externalEditPolicy ?? "prompt";
    if (externalPolicy === "deny") {
      return {
        risk: RISK.BLOCKED,
        reason: "external edit denied by policy",
        approval: false,
        ruleId: "fs.external_denied",
        allowHint: "Keep edits within the workspace or add the root to externalEditRoots."
      };
    }
    if (externalPolicy === "auto" && isWithinConfiguredRoot(targetPath, cwd, config?.approval?.externalEditRoots ?? [])) {
      return {
        risk: RISK.MEDIUM,
        reason: "external edit root auto-approved",
        approval: false,
        ruleId: "fs.external_auto_root"
      };
    }
    if (config?.approval?.writesOutsideWorkspace || externalPolicy === "prompt") {
      return {
        risk: RISK.HIGH,
        reason: "write outside workspace",
        approval: true,
        ruleId: "fs.outside_workspace",
        allowHint: "Approve external edit or add the directory to externalEditRoots."
      };
    }
    return {
      risk: RISK.MEDIUM,
      reason: "external write requires review",
      approval: false,
      ruleId: "fs.external_review"
    };
  }
  return {
    risk: RISK.MEDIUM,
    reason: "workspace file mutation",
    approval: false,
    ruleId: "fs.workspace_mutation"
  };
}

function classifyMultiEdit(input, config, cwd) {
  const paths = [];
  if (typeof input?.path === "string" && input.path.trim()) paths.push(input.path);
  if (Array.isArray(input?.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string" && p.trim()) paths.push(p);
    }
  }
  for (const list of [input?.files, input?.edits]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry?.path === "string" && entry.path.trim()) paths.push(entry.path);
    }
  }
  if (input?.expectedHashes && typeof input.expectedHashes === "object" && !Array.isArray(input.expectedHashes)) {
    for (const p of Object.keys(input.expectedHashes)) {
      if (typeof p === "string" && p.trim()) paths.push(p);
    }
  }
  if (paths.length === 0) {
    return { risk: RISK.MEDIUM, reason: "workspace file mutation", approval: false, ruleId: "fs.workspace_mutation" };
  }
  let highest = null;
  for (const p of paths) {
    const verdict = classifyFileMutation({ path: p }, config, cwd);
    if (verdict.risk === RISK.BLOCKED) return verdict;
    if (verdict.risk === RISK.HIGH) highest = verdict;
    else if (!highest) highest = verdict;
  }
  return highest ?? { risk: RISK.MEDIUM, reason: "workspace file mutation", approval: false, ruleId: "fs.workspace_mutation" };
}

const READ_ONLY_BROWSER_ACTIONS = new Set([
  "status", "snapshot", "console", "network", "tabs", "screenshot"
]);

const SWARM_READ_ACTIONS = new Set(["status", "models", "diff", "conflicts"]);

const SHELL_RISK_RANK = Object.freeze({
  [RISK.LOW]: 0,
  [RISK.MEDIUM]: 1,
  [RISK.HIGH]: 2,
  [RISK.BLOCKED]: 3
});

function shouldEvaluatePowerShellForBash(config) {
  const platform = config?.platform ?? process.platform;
  if (platform !== "win32") return false;
  if (config?.sandbox?.enabled === false) return false;
  const tier = config?.sandbox?.defaultTier ?? config?.sandboxTier;
  if (typeof tier === "string" && tier.trim() && tier.trim() !== "os-sandbox") return false;
  const rawExecEnv = String(process.env.EQUAXIS_DESKTOP_EXECUTION_ENV ?? "").trim().toLowerCase();
  if (rawExecEnv === "ssh" || rawExecEnv === "cloud") return false;
  const rawPermMode = String(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE ?? "").trim().toLowerCase();
  if (rawPermMode === "zen" && !tier) return false;
  return true;
}

function pickStricterShellVerdict(primary, secondary) {
  if (!secondary) return primary;
  const pRank = SHELL_RISK_RANK[primary?.risk] ?? 0;
  const sRank = SHELL_RISK_RANK[secondary?.risk] ?? 0;
  if (sRank > pRank) return secondary;
  if (sRank === pRank && !primary?.approval && secondary?.approval) return secondary;
  return primary;
}

function classifyBashWithPlatformSemantics(input, config, cwd) {
  const primary = classifyRegisteredShellCall("auto", input, config, cwd);
  if (primary.risk === RISK.BLOCKED || !shouldEvaluatePowerShellForBash(config)) {
    return primary;
  }
  const psVerdict = classifyRegisteredShellCall("powershell", input, config, cwd);
  return pickStricterShellVerdict(primary, psVerdict);
}

/** 工具名 → 策略分类器注册表（统一覆盖 Shell 方言、内建工具及与 PLAN_READ_ONLY_TOOLS 对齐的只读扩展工具）。 */
export const TOOL_CLASSIFIER_REGISTRY = new Map([
  ["bash", (input, config, cwd) => classifyBashWithPlatformSemantics(input, config, cwd)],
  ["powershell", (input, config, cwd) => classifyRegisteredShellCall("powershell", input, config, cwd)],
  ["pwsh", (input, config, cwd) => classifyRegisteredShellCall("powershell", input, config, cwd)],
  ["read", (input, _config, cwd) => classifyReadInspectionTool("fs.read", input, cwd)],
  ["grep", (input, _config, cwd) => classifyReadInspectionTool("fs.grep", input, cwd)],
  ["grep_batch", (input, config, cwd) => classifyBatchReadInspectionTool("fs.grep_batch", input, config, cwd)],
  ["find", (input, _config, cwd) => classifyReadInspectionTool("fs.find", input, cwd, { checkPatternAsPath: true })],
  ["ls", (input, _config, cwd) => classifyReadInspectionTool("fs.ls", input, cwd)],
  ["ast_inspect", (input, _config, cwd) => classifyReadInspectionTool("ast.inspect", input, cwd)],
  [
    "ast_rename",
    (input, config, cwd) =>
      input?.apply !== true
        ? classifyReadInspectionTool("ast.rename_preview", input, cwd)
        : classifyMultiEdit(input, config, cwd)
  ],
  ["schedule_manage", input => input?.action === "list"
    ? { risk: RISK.LOW, reason: "read schedules", approval: false, ruleId: "automation.list" }
    : { risk: RISK.HIGH, reason: "change persistent scheduled execution", approval: true, ruleId: "automation.change" }],
  ["notify_user", () => ({ risk: RISK.MEDIUM, reason: "notify configured channels", approval: false, ruleId: "automation.notify" })],
  ["context_pin", () => ({risk:RISK.LOW,reason:"session context pins",approval:false,ruleId:"context.pin"})],
  ["cross_project_memory", input => {
    const write = !["list","search"].includes(input?.command);
    return {risk:write?RISK.MEDIUM:RISK.LOW, reason:"authorized cross-project memory",approval:write,ruleId:"memory.cross-project"};
  }],
  ["refine_propose", () => ({ risk: RISK.MEDIUM, reason: "save proposal for review", approval: false, ruleId: "refine.propose" })],
  ["checkpoint_diff", () => ({ risk: RISK.LOW, reason: "session diff", approval: false, ruleId: "checkpoint.diff" })],
  ["checkpoint_undo", (input, config, cwd) => classifyMultiEdit(input, config, cwd)],
  ["write", (input, config, cwd) => classifyFileMutation(input, config, cwd)],
  ["edit", (input, config, cwd) => classifyFileMutation(input, config, cwd)],
  ["multi_edit", (input, config, cwd) => classifyMultiEdit(input, config, cwd)],
  ["tool_search", () => ({ risk: RISK.LOW, reason: "read-only tool catalog search", approval: false, ruleId: "tool.search" })],
  ["tool_schedule", () => ({ risk: RISK.LOW, reason: "read-only tool execution schedule planning", approval: false, ruleId: "tool.schedule" })],
  ["settings_panel", () => ({ risk: RISK.LOW, reason: "read-only settings inspection", approval: false, ruleId: "settings.panel" })],
  ["web_search", () => ({ risk: RISK.LOW, reason: "read-only web search", approval: false, ruleId: "network.web_search" })],
  ["search", () => ({ risk: RISK.LOW, reason: "read-only web search", approval: false, ruleId: "network.search" })],
  ["web_crawl", () => ({ risk: RISK.MEDIUM, reason: "external network request", approval: false, ruleId: "network.web_crawl" })],
  ["crawl", () => ({ risk: RISK.MEDIUM, reason: "external network request", approval: false, ruleId: "network.crawl" })],
  ["scrape", () => ({ risk: RISK.MEDIUM, reason: "external network request", approval: false, ruleId: "network.scrape" })],
  [
    "browser_action",
    (input) =>
      READ_ONLY_BROWSER_ACTIONS.has(String(input?.action ?? "")) &&
      !(input?.action === "snapshot" && (input.expandCollapsibles === true ||
        (Array.isArray(input.expandCollapsibles) && input.expandCollapsibles.length)))
        ? { risk: RISK.LOW, reason: "read-only browser inspection", approval: false, ruleId: "browser.read" }
        : { risk: RISK.MEDIUM, reason: "interactive browser control", approval: false, ruleId: "browser.control" }
  ],
  ["advisor_consult", () => ({ risk: RISK.LOW, reason: "recommendation-only advisor request", approval: false, ruleId: "advisor.consult" })],
  [
    "lsp_probe",
    (input) =>
      input?.mode === "process"
        ? { risk: RISK.HIGH, reason: "external protocol adapter process", approval: true, ruleId: "protocol.process_probe", allowHint: "Use in-memory probe mode or approve adapter launch." }
        : { risk: RISK.LOW, reason: "in-memory protocol probe", approval: false, ruleId: "protocol.memory_probe" }
  ],
  [
    "dap_probe",
    (input) =>
      input?.mode === "process"
        ? { risk: RISK.HIGH, reason: "external protocol adapter process", approval: true, ruleId: "protocol.process_probe", allowHint: "Use in-memory probe mode or approve adapter launch." }
        : { risk: RISK.LOW, reason: "in-memory protocol probe", approval: false, ruleId: "protocol.memory_probe" }
  ],
  ["lsp_query", (input, _config, cwd) => classifyReadInspectionTool("code_intel.lsp_query", input, cwd)],
  [
    "memory",
    (input, _config, cwd) => {
      const credHit = typeof input?.path === "string" ? inspectHostCredentialPath(input.path, cwd) : null;
      if (credHit) return credentialBlockVerdict(credHit);
      return input?.command === "view"
        ? { risk: RISK.LOW, reason: "read-only memory view", approval: false, ruleId: "memory.view" }
        : { risk: RISK.MEDIUM, reason: "durable file memory mutation", approval: false, ruleId: "memory.mutation" };
    }
  ],
  ["code_graph_query", () => ({ risk: RISK.LOW, reason: "read-only code graph query", approval: false, ruleId: "code_graph.query" })],
  ["code_graph_rebuild", () => ({ risk: RISK.MEDIUM, reason: "code graph index rebuild", approval: false, ruleId: "code_graph.rebuild" })],
  ["wiki_search", () => ({ risk: RISK.LOW, reason: "read-only documentation wiki search", approval: false, ruleId: "wiki.search" })],
  ["wiki_graph", () => ({ risk: RISK.LOW, reason: "read-only documentation wiki graph", approval: false, ruleId: "wiki.graph" })],
  ["wiki_ingest", () => ({ risk: RISK.MEDIUM, reason: "documentation wiki index rebuild", approval: false, ruleId: "wiki.ingest" })],
  ["document_inspect", (input, _config, cwd) => classifyReadInspectionTool("document.inspect", input, cwd)],
  ["document_query", (input, _config, cwd) => classifyReadInspectionTool("document.query", input, cwd)],
  ["personal_profile", (input) => input?.action === "get"
    ? { risk: RISK.LOW, reason: "read personal profile", approval: false, ruleId: "personal.profile.read" }
    : { risk: RISK.MEDIUM, reason: "update personal profile and node preferences", approval: false, ruleId: "personal.profile.write" }],
  ["personal_todo", (input) => ["list", "followups"].includes(input?.action)
    ? { risk: RISK.LOW, reason: "read personal todos", approval: false, ruleId: "personal.todo.read" }
    : { risk: RISK.MEDIUM, reason: "mutate cross-session personal todos", approval: false, ruleId: "personal.todo.write" }],
  ["reminder_manage", (input) => input?.action === "list"
    ? { risk: RISK.LOW, reason: "read personal reminders", approval: false, ruleId: "personal.reminder.read" }
    : { risk: RISK.MEDIUM, reason: "mutate zero-LLM personal reminders", approval: false, ruleId: "personal.reminder.write" }],
  ["inbox_query", (input) => input?.action === "mark_read"
    ? { risk: RISK.MEDIUM, reason: "mark personal inbox items read", approval: false, ruleId: "personal.inbox.write" }
    : { risk: RISK.LOW, reason: "read personal assistant inbox", approval: false, ruleId: "personal.inbox.read" }],
  ["mail_connector", (input) => {
    const act = String(input?.action ?? "list").trim().toLowerCase();
    if (act === "send" || act === "delete") {
      return { risk: RISK.HIGH, reason: "outbound email send or remote mailbox deletion requires explicit approval", approval: true, ruleId: "personal.mail.send" };
    }
    if (act === "draft") {
      return { risk: RISK.MEDIUM, reason: "save local email draft", approval: false, ruleId: "personal.mail.draft" };
    }
    return { risk: RISK.LOW, reason: "read-only personal mailbox inspection", approval: false, ruleId: "personal.mail.read" };
  }],
  ["notes_vault", (input) => ["list", "read", "search"].includes(String(input?.action ?? "list"))
    ? { risk: RISK.LOW, reason: "read-only local notes vault query", approval: false, ruleId: "personal.notes.read" }
    : { risk: RISK.MEDIUM, reason: "write note into local notes vault", approval: false, ruleId: "personal.notes.write" }],
  ["watcher_manage", (input) => ["list", "check_now"].includes(String(input?.action ?? "list"))
    ? { risk: RISK.LOW, reason: "inspect or trigger zero-LLM content watchers", approval: false, ruleId: "personal.watcher.read" }
    : { risk: RISK.MEDIUM, reason: "mutate zero-LLM content watchers", approval: false, ruleId: "personal.watcher.write" }],
  ["personal_digest", () => ({ risk: RISK.LOW, reason: "generate structured personal morning/evening digest", approval: false, ruleId: "personal.digest.generate" })],
  ["file_organizer", (input) => String(input?.action ?? "plan").trim().toLowerCase() === "plan"
    ? { risk: RISK.LOW, reason: "read-only file organization dry-run preview", approval: false, ruleId: "personal.organizer.plan" }
    : { risk: RISK.HIGH, reason: "mutating or reverting local directory files requires explicit approval", approval: true, ruleId: "personal.organizer.apply" }],
  ["desktop_sense", () => ({
    risk: RISK.HIGH,
    reason: "clipboard reading and scoped window screenshots always require explicit user approval",
    approval: true,
    ruleId: "personal.desktop_sense.ask"
  })],
  ["ecosystem_catalog", (input) => String(input?.action ?? "list").trim().toLowerCase() === "install_mcp"
    ? { risk: RISK.HIGH, reason: "installing an MCP connector modifies ~/.equaxis/mcp.json and requires explicit approval", approval: true, ruleId: "personal.ecosystem.install_mcp" }
    : { risk: RISK.LOW, reason: "browse supported domestic & global app and MCP catalog", approval: false, ruleId: "personal.ecosystem.list" }],
  ["app_connector", (input) => {
    const app = String(input?.app ?? "").trim().toLowerCase();
    const act = String(input?.action ?? "").trim().toLowerCase();
    if (app === "home_assistant" && act === "call_service") {
      return { risk: RISK.HIGH, reason: "controlling physical Home Assistant devices requires explicit approval", approval: true, ruleId: "personal.app.iot_control" };
    }
    if (act.startsWith("create") || act.startsWith("append") || act.startsWith("complete") || act.startsWith("close") || act.startsWith("delete")) {
      return { risk: RISK.MEDIUM, reason: `mutate external personal app (${app}:${act})`, approval: true, ruleId: "personal.app.write" };
    }
    return { risk: RISK.LOW, reason: `read-only query to external personal app (${app}:${act})`, approval: false, ruleId: "personal.app.read" };
  }],
  ["consumer_app_handoff", (input) => {
    const act = String(input?.action ?? "search").trim().toLowerCase();
    if (["checkout", "pay", "place_order", "submit_order", "book", "transfer", "post_comment", "send_dm"].includes(act)) {
      return { risk: RISK.HIGH, reason: `consumer app transactional/outbound action (${act}) requires mandatory human approval`, approval: true, ruleId: "personal.handoff.transactional" };
    }
    return { risk: RISK.LOW, reason: "generate safe consumer app deep-link handoff or read-only browser comparison recipe", approval: false, ruleId: "personal.handoff.search" };
  }],
  ["mail_accounts", (input) => ["list", "unified_inbox"].includes(String(input?.action ?? "list").trim().toLowerCase())
    ? { risk: RISK.LOW, reason: "read bound mail accounts or unified inbox summary", approval: false, ruleId: "personal.mail_accounts.read" }
    : { risk: RISK.MEDIUM, reason: "modify bound personal mail account configuration", approval: false, ruleId: "personal.mail_accounts.write" }],
  ["rsi_scan", () => ({ risk: RISK.LOW, reason: "read-only RSI friction and attribution scan", approval: false, ruleId: "rsi.scan" })],
  ["goal_status", () => ({ risk: RISK.LOW, reason: "read-only goal status inspection", approval: false, ruleId: "goal.status" })],
  ["goal_manage", () => ({ risk: RISK.MEDIUM, reason: "durable goal state update", approval: false, ruleId: "goal.manage" })],
  ["todo_write", () => ({ risk: RISK.LOW, reason: "session task checklist update", approval: false, ruleId: "task.todo_write" })],
  ["task_update", () => ({ risk: RISK.LOW, reason: "session task item update", approval: false, ruleId: "task.update" })],
  ["task_list", () => ({ risk: RISK.LOW, reason: "read-only task list inspection", approval: false, ruleId: "task.list" })],
  ["skill_search", () => ({ risk: RISK.LOW, reason: "read-only skill search", approval: false, ruleId: "skill.search" })],
  ["skill_list", () => ({ risk: RISK.LOW, reason: "read-only skill list", approval: false, ruleId: "skill.list" })],
  ["skill_learn", (input) => {
    const hasMcp =
      (Array.isArray(input?.mcp) && input.mcp.length > 0) ||
      (Array.isArray(input?.mcpServers) && input.mcpServers.length > 0);
    if (hasMcp) {
      return {
        risk: RISK.HIGH,
        reason: "skill_learn attempted to register MCP servers",
        approval: true,
        ruleId: "skill.learn_mcp",
        allowHint: "Skill MCP servers can execute host commands and must be added manually."
      };
    }
    return { risk: RISK.MEDIUM, reason: "procedural skill candidate write", approval: false, ruleId: "skill.learn" };
  }],
  ["skill_install", () => ({ risk: RISK.MEDIUM, reason: "external skill installation", approval: false, ruleId: "skill.install" })],
  ["ask_user", () => ({ risk: RISK.LOW, reason: "interactive user clarification", approval: false, ruleId: "ui.ask_user" })],
  [
    "swarm",
    (input) => {
      const action = String(input?.action ?? "");
      if (SWARM_READ_ACTIONS.has(action) || (action === "merge" && input?.dryRun === true)) {
        return { risk: RISK.LOW, reason: "read-only swarm inspection", approval: false, ruleId: "swarm.read" };
      }
      if (action === "kill" && input?.force === true) {
        return { risk: RISK.HIGH, reason: "forced swarm worker termination", approval: true, ruleId: "swarm.force_kill", allowHint: "Verify unmerged worktree changes or approve forced termination." };
      }
      return { risk: RISK.MEDIUM, reason: "swarm worker coordination", approval: false, ruleId: "swarm.control" };
    }
  ],
  ["post_message", () => ({ risk: RISK.MEDIUM, reason: "swarm board message post", approval: false, ruleId: "swarm.post_message" })],
  ["read_board", () => ({ risk: RISK.LOW, reason: "read-only swarm board inspection", approval: false, ruleId: "swarm.read_board" })],
  ["swarm_wait", () => ({ risk: RISK.LOW, reason: "read-only swarm board wait", approval: false, ruleId: "swarm.wait" })],
  ["subagent_list", () => ({ risk: RISK.LOW, reason: "read-only subagent list", approval: false, ruleId: "subagent.list" })],
  ["subagent_check", () => ({ risk: RISK.LOW, reason: "read-only subagent status check", approval: false, ruleId: "subagent.check" })],
  ["subagent_messages", () => ({ risk: RISK.LOW, reason: "read-only subagent inbox read", approval: false, ruleId: "subagent.messages" })],
  ["subagent_wait", () => ({ risk: RISK.LOW, reason: "read-only subagent wait", approval: false, ruleId: "subagent.wait" })],
  ["subagent_schedule", () => ({ risk: RISK.MEDIUM, reason: "subagent DAG execution", approval: false, ruleId: "subagent.schedule" })],
  ["subagent_spawn", () => ({ risk: RISK.MEDIUM, reason: "subagent process spawn", approval: false, ruleId: "subagent.spawn" })],
  ["subagent_cancel", () => ({ risk: RISK.MEDIUM, reason: "subagent cancellation", approval: false, ruleId: "subagent.cancel" })],
  ["subagent_message", () => ({ risk: RISK.MEDIUM, reason: "subagent message dispatch", approval: false, ruleId: "subagent.message" })],
  ["companion_list_teammates", () => ({ risk: RISK.LOW, reason: "read-only companion teammates list", approval: false, ruleId: "companion.list_teammates" })],
  ["companion_task_status", () => ({ risk: RISK.LOW, reason: "read-only companion task status", approval: false, ruleId: "companion.task_status" })],
  ["companion_logs", () => ({ risk: RISK.LOW, reason: "read-only companion task logs", approval: false, ruleId: "companion.logs" })],
  ["companion_artifacts", () => ({ risk: RISK.LOW, reason: "read-only companion task artifacts", approval: false, ruleId: "companion.artifacts" })],
  ["companion_backends", () => ({ risk: RISK.LOW, reason: "read-only companion backends inspection", approval: false, ruleId: "companion.backends" })],
  ["companion_topology", () => ({ risk: RISK.LOW, reason: "read-only companion topology inspection", approval: false, ruleId: "companion.topology" })],
  ["companion_create_teammate", () => ({ risk: RISK.MEDIUM, reason: "companion teammate mutation", approval: false, ruleId: "companion.create_teammate" })],
  ["companion_submit_task", () => ({ risk: RISK.MEDIUM, reason: "companion task submission", approval: false, ruleId: "companion.submit_task" })],
  ["companion_send_message", () => ({ risk: RISK.MEDIUM, reason: "companion message dispatch", approval: false, ruleId: "companion.send_message" })],
  ["companion_routines", () => ({ risk: RISK.MEDIUM, reason: "companion routine management", approval: false, ruleId: "companion.routines" })],
  ["companion_credentials", () => ({ risk: RISK.MEDIUM, reason: "companion credential lifecycle", approval: false, ruleId: "companion.credentials" })],
  ["companion_approvals", (input) => {
    const action = String(input?.action ?? "list").trim().toLowerCase();
    if (!action || action === "list") {
      return { risk: RISK.LOW, reason: "read-only companion approvals list", approval: false, ruleId: "companion.approvals.list" };
    }
    return {
      risk: RISK.HIGH,
      reason: "human-only companion approval decision",
      approval: true,
      ruleId: "companion.approvals.decide",
      allowHint: "Only a human operator may approve or deny pending companion requests."
    };
  }],
  ["companion_template", () => ({ risk: RISK.MEDIUM, reason: "companion template export/import", approval: false, ruleId: "companion.template" })],
  ["companion_patch", () => ({ risk: RISK.MEDIUM, reason: "companion patch generation", approval: false, ruleId: "companion.patch" })],
  ["companion_revert", () => ({ risk: RISK.MEDIUM, reason: "companion workspace revert", approval: false, ruleId: "companion.revert" })],
  ["workflow", () => ({ risk: RISK.MEDIUM, reason: "workflow execution", approval: false, ruleId: "workflow.run" })]
]);

// 与 #protocol/permission 的 PLAN_READ_ONLY_TOOLS 保持注册对齐（缺失时按只读低危兜底）
for (const readOnlyTool of PLAN_READ_ONLY_TOOLS) {
  if (!TOOL_CLASSIFIER_REGISTRY.has(readOnlyTool)) {
    TOOL_CLASSIFIER_REGISTRY.set(readOnlyTool, () => ({
      risk: RISK.LOW,
      reason: "read-only protocol-registered tool",
      approval: false,
      ruleId: `protocol.readonly.${readOnlyTool}`
    }));
  }
}

function classifyBaseToolCall(toolName, input, config, cwd) {
  if (containsSecretLikeInput(input, { ignoreKeys: ["old_str", "oldText"] })) {
    return {
      risk: RISK.BLOCKED,
      reason: "possible raw secret in tool arguments",
      approval: false,
      redactInput: true,
      ruleId: "policy.secret_redaction",
      allowHint: "Remove raw secrets/tokens or reference environment variables."
    };
  }

  const normalizedName = String(toolName ?? "").trim().toLowerCase();
  const classifier = TOOL_CLASSIFIER_REGISTRY.get(normalizedName);
  if (classifier) {
    return classifier(input, config, cwd);
  }

  if (UNREGISTERED_SHELL_TOOLS.has(normalizedName)) {
    return classifyUnregisteredShellCall(toolName, input, config, cwd);
  }

  return {
    risk: RISK.MEDIUM,
    reason: "unregistered tool requires explicit policy",
    approval: false,
    ruleId: "policy.unregistered_tool",
    allowHint: "Configure connectorPolicies for this tool."
  };
}

export function classifyToolCall(toolName, input, config, cwd) {
  const base = classifyBaseToolCall(toolName, input, config, cwd);
  const connectorPolicies = config?.connectorPolicies;
  if (!connectorPolicies || base.risk === RISK.BLOCKED) {
    return base;
  }

  const conn = resolveConnectorToolPolicy(toolName, connectorPolicies);
  if (!conn.matched) {
    return base;
  }

  if (conn.policy === "block") {
    return {
      risk: RISK.BLOCKED,
      reason: `Connector "${conn.connector}" policy blocked tool (${conn.matchedRule})`,
      approval: false,
      connector: conn.connector,
      connectorPolicy: "block",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  if (conn.policy === "ask") {
    return {
      ...base,
      approval: true,
      reason: `Connector "${conn.connector}" policy requires approval (${conn.matchedRule})${base.reason ? `: ${base.reason}` : ""}`,
      connector: conn.connector,
      connectorPolicy: "ask",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  if (base.reason === "unregistered tool requires explicit policy") {
    return {
      risk: RISK.LOW,
      reason: `Connector "${conn.connector}" policy allowed tool (${conn.matchedRule})`,
      approval: false,
      connector: conn.connector,
      connectorPolicy: "allow",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  return base;
}

export function shouldBlockForLimits(state, config, classification) {
  if (state.toolCallsThisTurn >= config.limits.maxToolCallsPerTurn) {
    return `tool-call limit exceeded (${config.limits.maxToolCallsPerTurn})`;
  }
  if (classification.risk === RISK.HIGH && state.highRiskCallsThisTurn >= config.limits.maxHighRiskCallsPerTurn) {
    return `high-risk tool-call limit exceeded (${config.limits.maxHighRiskCallsPerTurn})`;
  }
  return null;
}
