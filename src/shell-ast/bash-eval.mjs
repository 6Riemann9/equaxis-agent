import {
  BASH_SHELL_HOSTS,
  KNOWN_POWERSHELL_DEOBFUSCATED_WORDS,
  MAX_AST_DEPTH,
  SCRIPT_INTERPRETERS,
  WRAPPER_COMMANDS,
  normalizeCommandBasename
} from "./constants.mjs";
import { extractLeadingCommandFromAst, parseShellAst } from "./parser.mjs";
import { handlePowerShellEvalSemantics, inspectMultilinePowerShellList } from "./powershell-eval.mjs";
import { collectTargetCandidates, expandWordVariables, extractCommandWriteTargets } from "./write-targets.mjs";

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

  const visitSubNode = (subNode, subCtx) => {
    if (Array.isArray(subNode.substitutions) && subNode.substitutions.length > 0) {
      for (const innerSub of subNode.substitutions) {
        if (innerSub?.body) visitNode(innerSub.body, subCtx);
      }
      return;
    }
    if (subNode.body) visitNode(subNode.body, subCtx);
  };

  const visitWordParts = (word, ctx) => {
    if (!word || !Array.isArray(word.parts)) return;
    let visitedSub = false;
    for (const part of word.parts) {
      if (part.type === "DoubleQuoted") {
        for (const inner of part.parts) {
          if (inner.type === "CommandSubstitution" || inner.type === "PowerShellSubExpr") {
            analysis.hasCommandSubstitution = true;
            visitedSub = true;
            visitSubNode(inner, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
          } else if (inner.type === "VarExpansion" && inner.nestedSubs) {
            for (const ns of inner.nestedSubs) {
              analysis.hasCommandSubstitution = true;
              visitedSub = true;
              visitSubNode(ns, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
            }
          }
        }
      } else if (part.type === "CommandSubstitution" || part.type === "PowerShellSubExpr") {
        if (part.type === "CommandSubstitution") analysis.hasCommandSubstitution = true;
        else analysis.hasScriptBlock = true;
        visitedSub = true;
        visitSubNode(part, { ...ctx, inSubstitution: true });
      } else if (part.type === "ProcessSubstitution") {
        analysis.hasProcessSubstitution = true;
        visitedSub = true;
        if (part.body) visitNode(part.body, { ...ctx, inSubstitution: true });
      } else if (part.type === "PowerShellScriptBlock" || part.type === "Subshell") {
        analysis.hasScriptBlock = true;
        if (part.body) visitNode(part.body, { ...ctx, depth: ctx.depth + 1 });
        visitPostfixEffects(part, ctx);
      } else if (part.type === "HereDoc" && Array.isArray(part.substitutions)) {
        for (const sub of part.substitutions) {
          analysis.hasCommandSubstitution = true;
          visitedSub = true;
          visitSubNode(sub, { ...ctx, inSubstitution: true });
        }
      } else if (part.type === "PowerShellHashLiteral") {
        if (part.hasScriptBlock || part.hasSubExpr) analysis.hasScriptBlock = true;
        for (const inner of part.embeddedNodes ?? []) {
          if (inner.type === "DoubleQuoted") {
            for (const dqPart of inner.parts ?? []) {
              if (dqPart.type === "CommandSubstitution" || dqPart.type === "PowerShellSubExpr") {
                analysis.hasCommandSubstitution = true;
                visitedSub = true;
                visitSubNode(dqPart, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
              } else if (dqPart.type === "VarExpansion" && dqPart.nestedSubs) {
                for (const ns of dqPart.nestedSubs) {
                  analysis.hasCommandSubstitution = true;
                  visitedSub = true;
                  visitSubNode(ns, { ...ctx, inSubstitution: true, inDoubleQuotes: true });
                }
              }
            }
          } else if (inner.type === "CommandSubstitution" || inner.type === "PowerShellSubExpr") {
            if (inner.type === "CommandSubstitution") analysis.hasCommandSubstitution = true;
            else analysis.hasScriptBlock = true;
            visitedSub = true;
            visitSubNode(inner, { ...ctx, inSubstitution: true });
          } else if (inner.type === "PowerShellScriptBlock" || inner.type === "Subshell") {
            analysis.hasScriptBlock = true;
            if (inner.body) visitNode(inner.body, { ...ctx, depth: ctx.depth + 1 });
            visitPostfixEffects(inner, ctx);
          }
        }
      } else if (part.type === "VarExpansion" && part.nestedSubs) {
        for (const ns of part.nestedSubs) {
          analysis.hasCommandSubstitution = true;
          visitedSub = true;
          visitSubNode(ns, { ...ctx, inSubstitution: true });
        }
      }
    }
    if (word.hasCommandSubstitution && !visitedSub) {
      analysis.hasCommandSubstitution = true;
      analysis.dynamicEvaluations.push({
        kind: "opaque-substitution",
        operator: "substitution",
        target: word.raw ?? word.text ?? "",
        isDynamicTarget: true,
        depth: ctx.depth
      });
    }
  };

  const handleSpecialCommandSemantics = (cmdName, args, ctx) => {
    const argTexts = args.map((w) => w.normalizedText || w.text);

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

    if (cmdName === "eval" && args.length > 0) {
      analysis.dynamicEvaluations.push({
        kind: "eval",
        operator: "eval",
        target: argTexts.join(" "),
        isDynamicTarget: true,
        depth: ctx.depth
      });
    }

    handlePowerShellEvalSemantics(cmdName, args, argTexts, ctx, {
      analysis,
      recordObfuscation,
      mergeInnerScript
    });

    if (BASH_SHELL_HOSTS.has(cmdName) || cmdName === "cmd" || cmdName === "cmd.exe") {
      for (let i = 0; i < args.length; i += 1) {
        const a = argTexts[i];
        const isInlineFlag = cmdName.startsWith("cmd")
          ? /^\/[ckr]$/i.test(a)
          : (a === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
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

    if (SCRIPT_INTERPRETERS.has(cmdName)) {
      const isNodeLike = cmdName === "node" || cmdName === "nodejs" || cmdName === "bun";
      const isPython = cmdName === "python" || cmdName === "python3" || cmdName === "python2";
      const isPerl = cmdName === "perl";
      const isRuby = cmdName === "ruby";
      const isPhp = cmdName === "php";
      for (let i = 0; i < args.length; i += 1) {
        const a = argTexts[i];
        if (a === "--") break;
        const eqMatch = /^(--eval|--print|-[epcrE])=(.+)$/s.exec(a);
        if (eqMatch) {
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: eqMatch[1],
            code: eqMatch[2],
            isDynamic: Boolean(args[i]?.hasVariable),
            kind: "script"
          });
          continue;
        }
        const isSeparateFlag =
          a === "-e" ||
          a === "-p" ||
          a === "-c" ||
          a === "-r" ||
          a === "-E" ||
          a === "--eval" ||
          a === "--print" ||
          a === "eval" ||
          (isNodeLike && !a.startsWith("--") && /^-[a-zA-Z]*[ep][a-zA-Z]*$/.test(a)) ||
          (isPython && !a.startsWith("--") && /^-[a-zA-Z]*c$/.test(a)) ||
          (isPerl && !a.startsWith("--") && /^-[a-zA-Z]*[eE]$/.test(a)) ||
          (isRuby && !a.startsWith("--") && /^-[a-zA-Z]*e$/.test(a)) ||
          (isPhp && !a.startsWith("--") && /^-[a-zA-Z]*r$/.test(a));
        if (isSeparateFlag) {
          const code = argTexts[i + 1] ?? "";
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: a,
            code,
            isDynamic: Boolean(args[i + 1]?.hasVariable),
            kind: "script"
          });
          i += 1;
          continue;
        }
        const pyAttached = isPython && !a.startsWith("--") ? /^(-[bBdEhiIOPqsSuv]*c)(.+)$/s.exec(a) : null;
        if (pyAttached) {
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: pyAttached[1],
            code: pyAttached[2],
            isDynamic: Boolean(args[i]?.hasVariable),
            kind: "script"
          });
          continue;
        }
        const perlAttached = isPerl && !a.startsWith("--") ? /^(-[npwilasuTC]*[eE])(.+)$/s.exec(a) : null;
        if (perlAttached) {
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: perlAttached[1],
            code: perlAttached[2],
            isDynamic: Boolean(args[i]?.hasVariable),
            kind: "script"
          });
          continue;
        }
        const rubyAttached = isRuby && !a.startsWith("--") ? /^(-[npwlasuTK]*e)(.+)$/s.exec(a) : null;
        if (rubyAttached) {
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: rubyAttached[1],
            code: rubyAttached[2],
            isDynamic: Boolean(args[i]?.hasVariable),
            kind: "script"
          });
          continue;
        }
        const phpAttached = isPhp && !a.startsWith("--") ? /^(-[a-zA-Z]*r)(.+)$/s.exec(a) : null;
        if (phpAttached) {
          analysis.inlineInterpreters.push({
            command: cmdName,
            flag: phpAttached[1],
            code: phpAttached[2],
            isDynamic: Boolean(args[i]?.hasVariable),
            kind: "script"
          });
        }
      }
    }

    if (WRAPPER_COMMANDS.has(cmdName) && args.length > 0 && ctx.depth < MAX_AST_DEPTH) {
      let idx = 0;
      let handledEnvSplitString = false;
      while (idx < args.length) {
        const cur = argTexts[idx];
        if (cur === "--") {
          idx += 1;
          break;
        }
        if (cmdName === "env") {
          if (cur === "-i" || cur === "--ignore-environment" || cur === "-0" || cur === "--null" || cur === "-v" || cur === "--debug" || cur === "-") {
            idx += 1;
            continue;
          }
          if ((cur === "-u" || cur === "--unset" || cur === "-C" || cur === "--chdir" || cur === "-a") && idx + 1 < args.length) {
            idx += 2;
            continue;
          }
          if (cur === "-S" || cur === "--split-string") {
            if (idx + 1 < args.length) {
              mergeInnerScript(argTexts[idx + 1], "bash", ctx.depth, Boolean(args[idx + 1]?.hasDoubleQuotes));
              handledEnvSplitString = true;
              idx += 2;
              continue;
            }
            idx += 1;
            continue;
          }
          if (cur.startsWith("--split-string=")) {
            mergeInnerScript(cur.slice("--split-string=".length), "bash", ctx.depth, Boolean(args[idx]?.hasDoubleQuotes));
            handledEnvSplitString = true;
            idx += 1;
            continue;
          }
          if (cur.startsWith("-S") && cur.length > 2) {
            mergeInnerScript(cur.slice(2), "bash", ctx.depth, Boolean(args[idx]?.hasDoubleQuotes));
            handledEnvSplitString = true;
            idx += 1;
            continue;
          }
          if (cur.startsWith("--unset=") || cur.startsWith("--chdir=") || (cur.startsWith("-u") && cur.length > 2) || (cur.startsWith("-C") && cur.length > 2)) {
            idx += 1;
            continue;
          }
        }
        if (cur.startsWith("-")) {
          if ((cur === "-u" || cur === "-g" || cur === "-n") && idx + 1 < args.length) idx += 2;
          else idx += 1;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) {
          const eq = cur.indexOf("=");
          const k = cur.slice(0, eq).trim();
          const v = cur.slice(eq + 1).trim();
          envMap.set(k, v);
          envMap.set(k.toUpperCase(), v);
          analysis.assignments.push({ name: k, value: v });
          idx += 1;
          continue;
        }
        break;
      }
      if (cmdName === "env") {
        while (idx < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argTexts[idx])) {
          const eq = argTexts[idx].indexOf("=");
          const k = argTexts[idx].slice(0, eq).trim();
          const v = argTexts[idx].slice(eq + 1).trim();
          envMap.set(k, v);
          envMap.set(k.toUpperCase(), v);
          analysis.assignments.push({ name: k, value: v });
          idx += 1;
        }
      }
      if (!handledEnvSplitString && idx < args.length && !args[idx].hasCommandSubstitution) {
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
          handleSpecialCommandSemantics(innerName, innerArgs, { ...ctx, depth: ctx.depth + 1 });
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
            const subRest = subArgs.slice(1);
            analysis.commands.push({
              name: subName,
              rawName: subArgs[0].raw,
              args: subRest.map((w) => w.normalizedText || w.text),
              rawArgs: subRest,
              assignments: [],
              redirects: [],
              depth: ctx.depth + 1,
              inSubstitution: ctx.inSubstitution,
              inInlineShell: ctx.inInlineShell,
              inDoubleQuotes: ctx.inDoubleQuotes
            });
            if (ctx.depth < MAX_AST_DEPTH) {
              handleSpecialCommandSemantics(subName, subRest, { ...ctx, depth: ctx.depth + 1 });
            }
            extractCommandWriteTargets(subName, subRest, envMap, analysis);
          }
        }
      }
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

  const visitPostfixEffects = (node, ctx) => {
    for (const sub of node.postfixSubstitutions ?? []) {
      analysis.hasCommandSubstitution = true;
      if (sub?.body) visitNode(sub.body, { ...ctx, depth: ctx.depth + 1, inSubstitution: true });
    }
    for (const arg of node.postfixArgs ?? []) {
      inspectWordObfuscations(arg);
      visitWordParts(arg, ctx);
    }
    for (const redir of node.postfixRedirects ?? []) {
      visitRedirect(redir, "subshell", ctx);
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
        inspectMultilinePowerShellList(node.items, analysis);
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
        if (node.type === "CommandSubstitution" || node.type === "PowerShellSubExpr") {
          visitSubNode(node, { ...ctx, depth: ctx.depth + 1, inSubstitution: true });
        } else if (node.body) {
          visitNode(node.body, { ...ctx, depth: ctx.depth + 1 });
        }
        visitPostfixEffects(node, ctx);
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

  visitNode(ast, {
    depth: 0,
    inSubstitution: false,
    inInlineShell: false,
    inDoubleQuotes: false
  });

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
