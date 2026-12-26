import {
  BASH_SHELL_HOSTS,
  POWERSHELL_HOSTS,
  deobfuscatePowerShellText,
  isPowerShellCommandFlag,
  isPowerShellEncodedFlag,
  matchesPowerShellFlag,
  normalizeCommandBasename,
  tryDecodeEncodedCommand
} from "./constants.mjs";

/**
 * 提取 PowerShell 语义（动态求值 `iex`、`-EncodedCommand` 解码、`-Command` 内联脚本与 `Start-Process` 嵌套）。
 */
export function handlePowerShellEvalSemantics(cmdName, args, argTexts, ctx, { analysis, recordObfuscation, mergeInnerScript }) {
  if (cmdName === "iex" || cmdName === "invoke-expression") {
    analysis.dynamicEvaluations.push({
      kind: cmdName === "iex" ? "iex" : "invoke-expression",
      operator: cmdName,
      target: argTexts[0] ?? null,
      isDynamicTarget: true,
      depth: ctx.depth
    });
  }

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

  if (cmdName === "start-process" || cmdName === "saps") {
    let rawExe = "";
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (matchesPowerShellFlag(a, "FilePath")) {
        rawExe = a.includes(":") || a.includes("=") ? a.slice(a.search(/[:=]/) + 1) : (argTexts[i + 1] ?? "");
        break;
      }
    }
    if (!rawExe) {
      rawExe = argTexts.find((a) => !a.startsWith("-") && !a.startsWith("/")) ?? "";
    }
    const targetExe = normalizeCommandBasename(rawExe);
    const isShellTarget = POWERSHELL_HOSTS.has(targetExe) || BASH_SHELL_HOSTS.has(targetExe) || targetExe === "cmd" || targetExe === "cmd.exe";
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (matchesPowerShellFlag(a, "ArgumentList") && isShellTarget) {
        const hasInline = a.includes(":") || a.includes("=");
        const argStr = hasInline ? a.slice(a.search(/[:=]/) + 1) : (argTexts[i + 1] ?? "");
        const argWord = hasInline ? args[i] : args[i + 1];
        if (!hasInline && i + 1 < args.length) i += 1;
        if (!argStr) continue;
        const innerDialect = POWERSHELL_HOSTS.has(targetExe) ? "powershell" : "bash";
        if (POWERSHELL_HOSTS.has(targetExe) && /^\s*[-/](?:e|en|enc|enco|encod|encode|encoded)/i.test(argStr)) {
          mergeInnerScript(`${targetExe} ${argStr}`, "powershell", ctx.depth, Boolean(argWord?.hasDoubleQuotes));
        } else {
          const stripped = argStr.replace(/^\s*(?:[-/](?:c|co|com|comm|comma|comman|command|k)\s+)/i, "");
          mergeInnerScript(stripped, innerDialect, ctx.depth, Boolean(argWord?.hasDoubleQuotes));
        }
      }
    }
  }
}

/** 处理跨换行拆分的多行 `powershell\n-enc ...` 隐蔽载荷。 */
export function inspectMultilinePowerShellList(items, analysis) {
  for (let i = 0; i + 1 < items.length; i += 1) {
    const prev = items[i];
    const next = items[i + 1];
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
}
