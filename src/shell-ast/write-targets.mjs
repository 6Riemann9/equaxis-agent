import {
  MUTATING_FILE_COMMANDS,
  POWERSHELL_WRITE_CMDLETS,
  matchesPowerShellFlag
} from "./constants.mjs";

/** 若 Word 内含简单 `$VAR` / `${VAR}` / `%VAR%` 引用，按当前赋值表展开，以便追踪间接写路径。 */
export function expandWordVariables(rawTarget, envMap) {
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
export function collectTargetCandidates(word, envMap) {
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

/** 判定 GNU getopt_long 长选项缩写（含精确名与 `=` 内联赋值形态），如 `--dir` 匹配 `--directory`。 */
function matchGnuLongOption(arg, minPrefix, fullName) {
  if (!arg || !arg.startsWith("--")) return null;
  const eqIdx = arg.indexOf("=");
  const name = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).slice(2).toLowerCase();
  if (name.length < minPrefix.length || !fullName.startsWith(name)) return null;
  return eqIdx === -1 ? { kind: "flag", value: null } : { kind: "inline", value: arg.slice(eqIdx + 1) };
}

/**
 * 提取命令自身的写目标路径（涵盖 `tee`、`cp`/`mv`/`rm`、`sed -i`、`find -delete/-fprintf`、
 * `curl -o`、`wget -O`、`tar -x`、`unzip`、`Set-Content`/`Add-Content`/`Out-File` 与 .NET I/O）。
 */
export function extractCommandWriteTargets(cmdName, args, envMap, analysis) {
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
        const longTargetDir = matchGnuLongOption(a, "t", "target-directory");
        if (longTargetDir) {
          if (longTargetDir.kind === "inline") {
            if (longTargetDir.value) pushTarget(longTargetDir.value, "command");
          } else if (i + 1 < args.length) {
            pushTarget(args[i + 1], "command");
            i += 1;
          }
          continue;
        }
        if ((a === "-t" || (!a.startsWith("--") && /^-[a-zA-Z]*t$/.test(a))) && i + 1 < args.length) {
          pushTarget(args[i + 1], "command");
          i += 1;
        } else if (!a.startsWith("--") && /^-[a-zA-Z]*t(.+)$/.test(a)) {
          const m = /^-[a-zA-Z]*t(.+)$/.exec(a);
          if (m) pushTarget(m[1], "command");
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
    const hasInPlace = argTexts.some((a) => Boolean(matchGnuLongOption(a, "i", "in-place")) || (!a.startsWith("--") && /^-[a-zA-Z]*i/.test(a)));
    if (!hasInPlace) return;
    let stopOpts = false;
    let hasExplicitScript = false;
    const positionals = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (!stopOpts && a === "--") {
        stopOpts = true;
        continue;
      }
      if (!stopOpts && a.startsWith("-")) {
        const longScript = matchGnuLongOption(a, "e", "expression") || matchGnuLongOption(a, "f", "file");
        if (longScript) {
          hasExplicitScript = true;
          if (longScript.kind === "flag" && i + 1 < args.length) i += 1;
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*[ef]$/.test(a)) {
          hasExplicitScript = true;
          i += 1;
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*[ef].+$/.test(a)) {
          hasExplicitScript = true;
          continue;
        }
        continue;
      }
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
      const longOutput = matchGnuLongOption(a, cmdName === "sort" ? "o" : "out", "output");
      if (longOutput) {
        if (longOutput.kind === "inline") {
          if (longOutput.value) pushTarget(longOutput.value, "command");
        } else if (i + 1 < args.length) {
          pushTarget(args[i + 1], "command");
          i += 1;
        }
      } else if (cmdName === "sort" && !a.startsWith("--") && /^-[a-zA-Z]*o$/.test(a) && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (cmdName === "sort" && !a.startsWith("--") && /^-[a-zA-Z]*o(.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*o(.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
      }
    }
    return;
  }

  if (cmdName === "curl" || cmdName === "wget") {
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      const wgetLongOut =
        cmdName === "wget"
          ? matchGnuLongOption(a, "output-d", "output-document") || matchGnuLongOption(a, "dir", "directory-prefix")
          : null;
      if (wgetLongOut) {
        if (wgetLongOut.kind === "inline") {
          if (wgetLongOut.value) pushTarget(wgetLongOut.value, "command");
        } else if (i + 1 < args.length) {
          pushTarget(args[i + 1], "command");
          i += 1;
        }
        continue;
      }
      const isSeparateOutFlag =
        a === "-o" ||
        a === "--output" ||
        a === "--output-document" ||
        a === "-T" ||
        a === "--upload-file" ||
        (cmdName === "curl" && !a.startsWith("--") && /^-[a-zA-Z]*[oT]$/.test(a)) ||
        (cmdName === "wget" && (a === "-O" || (!a.startsWith("--") && /^-[a-zA-Z]*[OP]$/.test(a))));
      if (isSeparateOutFlag && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (a.startsWith("--output=") || a.startsWith("--output-document=") || a.startsWith("--upload-file=")) {
        pushTarget(a.slice(a.indexOf("=") + 1), "command");
      } else if (cmdName === "curl" && !a.startsWith("--") && /^-[a-zA-Z]*o(.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*o(.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
      } else if (cmdName === "wget" && !a.startsWith("--") && /^-[a-zA-Z]*[OP](.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*[OP](.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
      } else if (
        cmdName === "curl" &&
        (a === "-O" || a === "--remote-name" || (!a.startsWith("--") && /^-[a-zA-Z]*O[a-zA-Z]*$/.test(a)))
      ) {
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
    const isCreateOrArchiveWrite = argTexts.some(
      (a, idx) =>
        Boolean(matchGnuLongOption(a, "cr", "create")) ||
        Boolean(matchGnuLongOption(a, "ap", "append")) ||
        Boolean(matchGnuLongOption(a, "up", "update")) ||
        Boolean(matchGnuLongOption(a, "del", "delete")) ||
        (!a.startsWith("--") && /^-[a-zA-Z]*[cru]/.test(a)) ||
        (idx === 0 && /^[a-zA-Z]*[cru][a-zA-Z]*$/.test(a))
    );
    const isExtract = argTexts.some(
      (a, idx) =>
        Boolean(matchGnuLongOption(a, "ex", "extract")) ||
        Boolean(matchGnuLongOption(a, "ge", "get")) ||
        (!a.startsWith("--") && /^-[a-zA-Z]*x/.test(a)) ||
        (idx === 0 && /^[a-zA-Z]*x[a-zA-Z]*$/.test(a))
    );
    if (!isCreateOrArchiveWrite && !isExtract) return;
    let stopOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (!stopOpts && a === "--") {
        stopOpts = true;
        continue;
      }
      if (!stopOpts) {
        const longDir = matchGnuLongOption(a, "dir", "directory");
        if (longDir) {
          if (longDir.kind === "inline") {
            if (longDir.value) pushTarget(longDir.value, "command");
          } else if (i + 1 < args.length) {
            pushTarget(args[i + 1], "command");
            i += 1;
          }
          continue;
        }
        const longFile = matchGnuLongOption(a, "fi", "file");
        if (longFile) {
          if (longFile.kind === "inline") {
            if (isCreateOrArchiveWrite && longFile.value) pushTarget(longFile.value, "command");
          } else if (i + 1 < args.length) {
            if (isCreateOrArchiveWrite) pushTarget(args[i + 1], "command");
            i += 1;
          }
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*C$/.test(a) && i + 1 < args.length) {
          pushTarget(args[i + 1], "command");
          i += 1;
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*C(.+)$/.test(a)) {
          const m = /^-[a-zA-Z]*C(.+)$/.exec(a);
          if (m) pushTarget(m[1], "command");
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*f$/.test(a) && i + 1 < args.length) {
          if (isCreateOrArchiveWrite) pushTarget(args[i + 1], "command");
          i += 1;
          continue;
        }
        if (!a.startsWith("--") && /^-[a-zA-Z]*f(.+)$/.test(a)) {
          const m = /^-[a-zA-Z]*f(.+)$/.exec(a);
          if (isCreateOrArchiveWrite && m) pushTarget(m[1], "command");
          continue;
        }
        if (a.startsWith("-")) continue;
      }
      pushTarget(args[i], "command");
    }
    return;
  }

  if (cmdName === "unzip") {
    if (argTexts.some((a) => a === "-l" || a === "-t" || a === "-Z")) return;
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (!a.startsWith("--") && /^-[a-zA-Z]*d$/.test(a) && i + 1 < args.length) {
        pushTarget(args[i + 1], "command");
        i += 1;
      } else if (!a.startsWith("--") && /^-[a-zA-Z]*d(.+)$/.test(a)) {
        const m = /^-[a-zA-Z]*d(.+)$/.exec(a);
        if (m) pushTarget(m[1], "command");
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

  const pushPowerShellTarget = (wordOrText, source) => {
    pushTarget(wordOrText, source);
    const raw = typeof wordOrText === "string" ? wordOrText : (wordOrText?.windowsText || wordOrText?.normalizedText || wordOrText?.text || "");
    if (raw.includes(",")) {
      for (const seg of raw.split(",")) {
        const cleaned = seg.trim().replace(/^["']|["']$/g, "");
        if (cleaned) pushTarget(cleaned, source);
      }
    }
  };

  if (POWERSHELL_WRITE_CMDLETS.has(cmdName)) {
    const positionals = [];
    let hasExplicitPathFlag = false;
    const explicitPathVals = [];
    const explicitNameVals = [];
    const consumePowerShellPathArgs = (startIdx) => {
      let idx = startIdx;
      while (idx < args.length) {
        const curText = argTexts[idx];
        pushPowerShellTarget(args[idx], "powershell-cmdlet");
        explicitPathVals.push(curText.replace(/,+$/, "").trim());
        if (curText.endsWith(",") && idx + 1 < args.length) {
          idx += 1;
          continue;
        }
        break;
      }
      return idx;
    };
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      const isPathFlag =
        matchesPowerShellFlag(a, "Path") ||
        matchesPowerShellFlag(a, "LiteralPath") ||
        matchesPowerShellFlag(a, "FilePath") ||
        matchesPowerShellFlag(a, "Destination");
      const isNameFlag = matchesPowerShellFlag(a, "Name") || matchesPowerShellFlag(a, "NewName");
      if (isPathFlag && !a.includes(":") && !a.includes("=") && i + 1 < args.length) {
        hasExplicitPathFlag = true;
        i = consumePowerShellPathArgs(i + 1);
        continue;
      }
      if (isNameFlag && !a.includes(":") && !a.includes("=") && i + 1 < args.length) {
        pushPowerShellTarget(args[i + 1], "powershell-cmdlet");
        explicitNameVals.push(argTexts[i + 1]);
        i += 1;
        continue;
      }
      if (a.startsWith("-") || a.startsWith("/")) {
        if (a.includes(":") || a.includes("=")) {
          if (isPathFlag) hasExplicitPathFlag = true;
          const val = a.slice(a.search(/[:=]/) + 1);
          if (val) {
            pushPowerShellTarget(val, "powershell-cmdlet");
            if (isPathFlag) explicitPathVals.push(val);
            if (isNameFlag) explicitNameVals.push(val);
          }
        } else if (
          matchesPowerShellFlag(a, "Value") ||
          matchesPowerShellFlag(a, "Encoding") ||
          matchesPowerShellFlag(a, "InputObject") ||
          matchesPowerShellFlag(a, "ItemType")
        ) {
          i += 1;
        }
        continue;
      }
      positionals.push(args[i]);
    }
    if (explicitPathVals.length > 0 && explicitNameVals.length > 0) {
      for (const dirVal of explicitPathVals) {
        if (!dirVal) continue;
        for (const nameVal of explicitNameVals) {
          if (!nameVal) continue;
          pushPowerShellTarget(`${dirVal.replace(/[\\/]+$/, "")}/${nameVal.replace(/^[\\/]+/, "")}`, "powershell-cmdlet");
        }
      }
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
    let posTargets;
    if (multiPathCmdlet) {
      posTargets = positionals;
    } else if (hasExplicitPathFlag) {
      posTargets = [];
    } else {
      posTargets = [];
      for (let i = 0; i < positionals.length; i += 1) {
        posTargets.push(positionals[i]);
        const curText = positionals[i].normalizedText || positionals[i].text || "";
        const nextText = positionals[i + 1] ? (positionals[i + 1].normalizedText || positionals[i + 1].text || "") : "";
        if (!curText.endsWith(",") && !nextText.startsWith(",")) break;
      }
    }
    for (const p of posTargets) pushPowerShellTarget(p, "powershell-cmdlet");
    return;
  }

  if (cmdName === "iwr" || cmdName === "invoke-webrequest" || cmdName === "irm" || cmdName === "invoke-restmethod") {
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (matchesPowerShellFlag(a, "OutFile")) {
        if (a.includes(":") || a.includes("=")) {
          const val = a.slice(a.search(/[:=]/) + 1);
          if (val) pushPowerShellTarget(val, "powershell-cmdlet");
        } else if (i + 1 < args.length) {
          pushPowerShellTarget(args[i + 1], "powershell-cmdlet");
          i += 1;
        }
      }
    }
    return;
  }

  if (cmdName === "start-process" || cmdName === "saps") {
    for (let i = 0; i < args.length; i += 1) {
      const a = argTexts[i];
      if (matchesPowerShellFlag(a, "RedirectStandardOutput") || matchesPowerShellFlag(a, "RedirectStandardError")) {
        if (a.includes(":") || a.includes("=")) {
          const val = a.slice(a.search(/[:=]/) + 1);
          if (val) pushPowerShellTarget(val, "start-process");
        } else if (i + 1 < args.length) {
          pushPowerShellTarget(args[i + 1], "start-process");
          i += 1;
        }
      }
    }
    return;
  }

  const fullHead = args.length > 0 ? `${cmdName} ${argTexts.join(" ")}` : cmdName;
  const dotnetMatch = /\[(?:system\.)?io\.file\]::(?:writeall|appendall|create|openwrite|copy|move|delete|replace)[a-z]*\(/i.exec(fullHead);
  if (dotnetMatch) {
    const argParts = extractDotnetParenArgs(fullHead, dotnetMatch.index + dotnetMatch[0].length);
    for (const rawPart of argParts) {
      const cleaned = rawPart.trim().replace(/^["']|["']$/g, "");
      if (cleaned) pushTarget(cleaned, "dotnet-io");
    }
  }
}

function extractDotnetParenArgs(text, startIdx) {
  const parts = [];
  let quote = null;
  let depth = 1;
  let segStart = startIdx;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        parts.push(text.slice(segStart, i));
        return parts;
      }
      continue;
    }
    if (ch === "," && depth === 1) {
      parts.push(text.slice(segStart, i));
      segStart = i + 1;
    }
  }
  return [];
}
