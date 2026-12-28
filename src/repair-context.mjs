import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { stripEquaxisControlBlocks } from "./pi-event-utils.mjs";
import { parseShellAst } from "./shell-ast/parser.mjs";

// Only project the current request. Branches, resumed sessions and parallel tool calls
// are reconstructed from Pi's messages, without a second mutable history.
const SHELL = new Set(["bash", "powershell"]);
const LOOKUP = new Set(["read", "grep", "grep_batch", "find", "ls"]);
const CHANGE = new Set(["write", "edit", "multi_edit", "apply_patch", "ast_rename", "checkpoint_undo"]);
const HISTORY = /\bgit\s+(?:log|show|tag|branch|blame|reflog|fsck|rev-list|count-objects|merge-base)\b/;
const HISTORY_REQUEST = /\b(?:bisect|blame|commit history|search history|git (?:log|show|reflog|rev-list|fsck|branch))\b|提交历史|追溯|二分查找|查.{0,5}历史/i;
const SEARCH = /^(?:cat|sed|rg|grep|ls|head|tail|find|awk|wc|git (?:status|diff|grep)|Get-Content|Select-String)\s|^(?:ls|pwd)$/i;
const PROBE = /(?:^|&&|;|\|\|)\s*(?:python[\d.]*|node|ruby|perl)\s+(?:-(?:c|e|$|\s)|<<)/i;
const SHELL_PATCH_CMD = /(?:^|[;&|\n]\s*(?:sudo\s+)?)(?:apply_patch|patch|git\s+apply)\b/i;
const WRITE = /(?:^|[;&|\n]\s*(?:sudo\s+)?)(?:apply_patch|patch|tee|Set-Content|Add-Content|Out-File)\b|(?:^|[;&|\n]\s*)sed\s+-\w*i\b|\.(?:write_text|write_bytes|writeFileSync|writeFile)\s*\(|\bopen\([^\n]{0,300}?,\s*['"][wax]|\bcat\s*>{1,2}\s*[^&]/i;
const TEST = /^(?:pytest|py\.test|(?:\S*\/)?(?:runtests\.py|pytest(?:\.exe)?)|(?:\.\/)?bin\/test|unittest|vitest|jest|tsc(?:\s+.*--noEmit)?|(?:python[\d.]*\s+-m\s+)(?:pytest|unittest)|(?:npm|pnpm|yarn|bun)\s+(?:(?:--filter|--prefix|-C)\s+\S+\s+)*(?:run\s+)?(?:test|typecheck|check)|(?:go|cargo|dotnet)\s+(?:nextest\s+run|test|check|clippy)|node\s+--test|mvn\s+test|(?:\.\/)?gradlew?\s+test)\b/i;
const FAIL = /(?:\b[1-9]\d*\s+(?:failed|failures?|errors?|exceptions?)\b|\b(?:failures|errors)=[1-9]|^[#ℹ] (?:fail|cancelled) [1-9]|^(?:FAIL(?:ED)?|ERROR)(?:\b|:)|^AssertionError\b|^--- FAIL:|^test\s+\S+\s+\.\.\.\s+FAILED\b|^✖\s|\berror\s+TS\d{4}:|\berror\[E\d+\]:|^Command exited with code [1-9])/im;
const PASS = /\b[1-9]\d*\s+passed\b|^(?:OK(?:\s|\(|$)|PASS\s|ok\s+\S|test result: ok\. [1-9])/im;
const GO_NO_TESTS_RE = /(?:\[no tests to run\]|testing:\s*warning:\s*no tests to run)/i;
const TYPECHECK_OR_LINT_RE = /^(?:tsc\b|cargo\s+(?:check|clippy)\b|(?:npm|pnpm|yarn|bun)\s+(?:(?:--filter|--prefix|-C)\s+\S+\s+)*(?:run\s+)?(?:typecheck|check)\b)/i;
const DIAGNOSTIC = /Traceback \(most recent|AssertionError|Command exited with code [1-9]|^\s*(?:TypeError|SyntaxError|ValueError|panic|error):/im;
const REVIEW = "equaxis-repair-review";
const KEEP_RECENT = 6;
const BATCH_CHARS = 64000;

// Only a leading skill invocation opts this user turn in. Never infer this
// from code, a reference in conversation, or a previous turn.
const BLIND_PREFIX = /^\/skill:test-catalog\s+(?:双盲(?:评测|模式)?|double-blind)(?=\s|$)\s*/i;

export function isDoubleBlindRequest(prompt) {
  return BLIND_PREFIX.test(stripEquaxisControlBlocks(prompt));
}

export function blindTaskText(prompt) {
  return stripEquaxisControlBlocks(prompt).replace(BLIND_PREFIX, "");
}

export function isRepairTask(text) {
  const prompt = stripEquaxisControlBlocks(text).slice(0, 4000);
  if (/(?:只读|只分析|只解释|(?:别|不要|禁止|暂不|先不)改(?:动)?代码|\bread.only\b|\b(?:don't|do not) modify (?:the )?(?:files?|code)\b)/i.test(prompt)) return false;
  if (/(?:不要|不用|别|无需|不允许|先不|禁止|暂不).{0,12}(?:测试|执行|运行|修改|动代码)|(?:do not|don't|never|skip|without|avoid|no)\s+(?:test(?:s|ing)?|(?:run(?:ning)?|execut\w*)\s+(?:(?:any|the|unit|automated)\s+){0,3}(?:tests?|commands?)|(?:chang\w*|edit\w*)\s+(?:the )?(?:code|files?))\b/i.test(prompt)) return false;
  // 纯文案/翻译/排版/语气润色场景（未提及代码/测试/报错）不误触发软件工程 Repair Review
  if (
    !isDoubleBlindRequest(prompt) &&
    /(?:文章|文案|段落|翻译|语病|错别字|标点|排版|润色|简历|邮件|周报|\b(?:grammar|typo|typos|prose|essay|translation|wording|phrasing|punctuation)\b)/i.test(prompt) &&
    !/(?:代码|函数|测试|单测|接口|编译|报错|异常|bug|regression|stack\s*trace|\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp)\b)/i.test(prompt)
  ) {
    return false;
  }
  // 剔除文档提取/汇总场景中作为名词出现的“安全修复/漏洞修复/修复清单”等词组，避免误触发代码修复审查
  const repairProbe = prompt.replace(
    /(?:安全|漏洞|历史|已发布|版本|核心|已知)修复|修复(?:清单|列表|记录|说明|项|条目|映射|汇总|统计)/g,
    ""
  );
  return isDoubleBlindRequest(prompt) || /(?:修复|修好|解决.{0,14}(?:bug|报错|回归)|修正.{0,12}(?:代码|错误)|改完.{0,12}测试)|\b(?:fix|repair|resolve)\s+(?:(?:this|a|the|these|an|my|our)\s+)?(?:repository|issue|bug|broken|failing|error|code|regression|test|failure)\b/i.test(repairProbe);
}

function text(message) {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content) ? message.content.filter(x => x.type === "text").map(x => x.text).join("\n") : "";
}

// Keep the directory, suite and selectors in the key. Only a terminal
// display filter, stderr merging, and leading temporary-probe cleanup are irrelevant to a direct rerun.
const DISPLAY_PIPE = /\|[ \t]*(?:(?:head|tail)(?:[ \t]+(?:-n[ \t]*)?-?\d+)?|(?:Select-Object|select)(?:[ \t]+-(?:First|Last)[ \t]+\d+)?)[ \t]*$/i;
const LEADING_TEMP_CLEANUP_RE = /^(?:Remove-Item|rm|del)\s+(?:-[A-Za-z]+(?:\s+SilentlyContinue)?\s+)*["']?([^\s;&|"']+)["']?(?:\s+-[A-Za-z]+(?:\s+SilentlyContinue)?)*\s*;\s*/i;
export function testScope(cmd) {
  let normalized = cmd.replace(DISPLAY_PIPE, "").trimEnd().replace(/[ \t]+2>&1$/, "").trim();
  const cleanup = LEADING_TEMP_CLEANUP_RE.exec(normalized);
  if (cleanup && isTemporaryPath(cleanup[1])) {
    normalized = normalized.slice(cleanup[0].length).trim();
  }
  return normalized;
}

function nodePassed(output, runner) {
  // Do not join a logged "# pass" to another run's failure count, or
  // accept a test-file wrapper after a filter selected zero subtests.
  const summary = /^([#ℹ]) pass [1-9]\d*[ \t]*\r?\n\1 fail 0[ \t]*$/m.exec(output);
  if (!summary || /^1\.\.0(?:[ \t]|$)/m.test(output)) return false;
  const totals = {};
  for (const [,format,key,n] of output.matchAll(/^([#ℹ]) (tests|pass|fail|cancelled|skipped|todo) (\d+)[ \t]*$/gm)) {
    if (format !== summary[1] || key in totals) return false;
    totals[key] = Number(n);
  }
  if (totals.tests !== undefined &&
      totals.tests !== totals.pass + (totals.skipped ?? 0) + (totals.todo ?? 0)) return false;
  if (summary[1] === "ℹ" && /--test-(?:name|skip)-pattern\b/.test(runner)) {
    // The spec reporter omits TAP's empty plan and only prints file names.
    const names = [...output.matchAll(/^[ \t]*✔[ \t]+(.+?)\s+\([\d.]+ms\)[ \t]*$/gm)];
    if (names.length && names.every(m => /\.[cm]?[jt]s$/i.test(m[1]))) return false;
  }
  return true;
}

function unittestPassed(output) {
  // Count executed cases only. Framework teardown messages can follow OK.
  const runs = [...output.matchAll(/^Ran (\d+) tests? in .+$/gm)];
  if (runs.length !== 1) return false;
  const run = runs[0];
  const status = /^\s*OK(?: \((?:skipped=(\d+)(?:, expected failures=(\d+))?|expected failures=(\d+))\))?[ \t]*(?:\r?\n|$)/
    .exec(output.slice(run.index + run[0].length));
  return Boolean(status && Number(run[1]) > Number(status[1] ?? 0) + Number(status[2] ?? status[3] ?? 0));
}

function stripTrailingExitWrapper(text, isPowerShell) {
  let exitSemi = text.lastIndexOf(";");
  if (exitSemi < 0) return text;
  const tail = text.slice(exitSemi + 1).trimStart();
  const exitMatch = isPowerShell
    ? /^exit\s+\$(\w+)\s*$/i.exec(tail)
    : /^exit ["']?\$(\w+)["']?$/.exec(tail);
  if (!exitMatch) return text;
  const varName = isPowerShell ? exitMatch[1].toLowerCase() : exitMatch[1];
  let cursor = exitSemi;
  while (cursor > 0) {
    const prevSemi = text.lastIndexOf(";", cursor - 1);
    if (prevSemi < 0) return text;
    const body = text.slice(prevSemi + 1, cursor).trimStart();
    if (isPowerShell) {
      const assignMatch = /^\$(\w+)\s*=\s*\$(?:\?|LASTEXITCODE)\s*$/i.exec(body);
      if (assignMatch && assignMatch[1].toLowerCase() === varName) {
        return text.slice(0, prevSemi);
      }
      if (!body.includes("\n") && /^(?:Remove-Item|rm|del|Write-Output|echo)\b/i.test(body)) {
        cursor = prevSemi;
        continue;
      }
      return text;
    }
    const assignMatch = /^(\w+)=\$\?$/.exec(body);
    if (assignMatch && assignMatch[1] === varName) {
      return text.slice(0, prevSemi);
    }
    if (!body.includes("\n") && /^(?:echo|rm)\s/.test(body)) {
      cursor = prevSemi;
      continue;
    }
    return text;
  }
  return text;
}

function runnerOf(key) {
  const base = key.replace(/^cd [^;&|\r\n]+&&\s*/, "")
    .replace(/^(?:(?:env|\w+=[^\s;&|]+|npx|bunx|uv run|poetry run|pnpm exec|yarn exec)\s+)+/, "")
    .replace(/^&\s+/, "")
    .replace(/^python[\d.]*\s+(?=(?:\.\/)?(?:bin\/test|[\w./-]*runtests\.py)\b)/, "");
  return stripTrailingExitWrapper(stripTrailingExitWrapper(base, false), true);
}

// Compound commands share one exit status. Without per-command results we
// cannot tell where && stopped, so require a rerun of every candidate suite.
function chainedScopes(key, dialect) {
  const {body,parseError} = parseShellAst(key,{dialect});
  if (parseError || body?.type !== "LogicalExpr" || body.operator !== "&&") return [];
  const parts = [], scopes = [];
  let part = body, directory = "";
  while (part.type === "LogicalExpr" && part.operator === "&&") {
    parts.push(part.right);
    part = part.left;
  }
  parts.push(part);
  for (const item of parts.reverse()) {
    const cmd = item.type === "Pipeline" ? item.commands[0] : item;
    if (cmd.type !== "Command" || !cmd.name) continue;
    const raw = [...cmd.assignments.map(a=>a.value.raw), cmd.name.raw, ...cmd.args.map(a=>a.raw)].join(" ");
    if (cmd.name.raw === "cd") directory += raw + " && ";
    else if (TEST.test(runnerOf(raw))) scopes.push(directory + raw);
  }
  return scopes;
}

export function testResult(cmd, raw, error, dialect) {
  const key = testScope(cmd);
  const runner = runnerOf(key);
  if (runner.includes("&&")) {
    const keys = chainedScopes(key,dialect);
    if (keys.length) return {keys,failed:true,incomplete:true,names:[],summary:false};
  }
  // A runner name in an echo, source listing or heredoc is not an invocation.
  if (!TEST.test(runner)) return;
  const output = stripVTControlCharacters(raw);
  const pytest = /^\s*=*\s*(?:\d+ [\w ]+, )*[1-9]\d* passed\b.*\bin [\d.]+s\b/im.test(output);
  const nodeRun = /^node\s+--test\b/.test(runner) || /^[#ℹ] (?:pass|fail|cancelled) \d/m.test(output);
  const unittest = /^(?:python[\d.]*\s+-m\s+)?unittest\b/.test(runner) || /^Ran \d+ tests? in /m.test(output);
  const goRun = /^go\s+test\b/i.test(runner);
  const typeOrLint = TYPECHECK_OR_LINT_RE.test(runner);
  const node = nodeRun && nodePassed(output, runner);
  const python = unittest && unittestPassed(output);
  const direct = !/[;&|<>\x60$\r\n]/.test(runner);
  // 防止 go test "[no tests to run]" 产生假阳性通过；typecheck/lint 在无错且退出码为 0 时即视为通过
  const goPassed = goRun && !GO_NO_TESTS_RE.test(output) && PASS.test(output);
  const passed = nodeRun
    ? node && !DISPLAY_PIPE.test(cmd)
    : unittest
      ? python
      : goRun
        ? goPassed
        : typeOrLint
          ? !error && !FAIL.test(output)
          : PASS.test(output);
  const failed = Boolean(error || FAIL.test(output));
  const incomplete = !failed && (!direct || !passed);
  const names = [
    ...new Set([
      ...[...output.matchAll(/^(?:--- )?(?:FAIL(?:ED)?|ERROR):?[ \t]+([^\n\r]+?)(?:[ \t]+-[ \t]+.*)?[ \t]*$/gm)].map((m) => m[1].trim()),
      ...[...output.matchAll(/^test[ \t]+([^\s]+)[ \t]+\.\.\.[ \t]+FAILED\b/gm)].map((m) => m[1].trim()),
      ...[...output.matchAll(/^[ \t]*[✖×✕][ \t]+([^\n\r(]+?)(?:[ \t]+\([\d.]+m?s\))?[ \t]*$/gm)].map((m) => m[1].trim())
    ].filter(Boolean))
  ];
  // The separate blind check still requires an unqualified unittest OK.
  const summary = node || (python && /\nOK\s*$/.test(output)) || pytest || goPassed || (typeOrLint && passed);
  const missingDirMatch = nodeRun && failed && !summary
    ? /Error: Cannot find module ['"][^'"]+[\\/]([^\\/.'"]+)['"]/.exec(output)
    : null;
  const missingDirName = missingDirMatch?.[1] ?? "";
  const invalidTargetArg = Boolean(
    missingDirName &&
    names.length <= 1 &&
    (!names[0] || names[0].toLowerCase() === missingDirName.toLowerCase()) &&
    new RegExp(`(?:^|\\s)(?:\\.[\\\\/])?${escapeRegex(missingDirName)}[\\\\/]?(?:\\s|$)`, "i").test(runner)
  );
  return {
    keys: [key],
    failed: failed || incomplete,
    incomplete,
    names,
    summary,
    ...(invalidTargetArg ? { invalidTargetArg: true } : {})
  };
}

function escapeRegex(value) {
  return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CHECK_MARKER_RE = /\bEQX_CHECK_[0-9a-f]{4,}\b/i;

function isTemporaryPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const trimmed = rawPath.trim();
  // 带 EQX_CHECK_<hex> 标记的临时反例校验文件属于验证脚手架，不得污染生产代码 changed/tested 状态
  if (CHECK_MARKER_RE.test(trimmed)) return true;
  const normalized = trimmed.replaceAll("\\", "/");
  if (/^(?:\/tmp\/|\/var\/tmp\/|\/private\/tmp\/)/i.test(normalized)) return true;
  if (/^[a-z]:\/(?:users\/[^/]+\/appdata\/local\/temp|windows\/temp)(?:\/|$)/i.test(normalized)) return true;
  if (/^(?:%temp%|%tmp%|\$env:temp|\$env:tmp|\$\{?(?:tmpdir|temp|tmp)\}?)(?:\/|$)/i.test(normalized)) return true;
  const sysTmp = path.resolve(os.tmpdir()).replaceAll("\\", "/").replace(/\/+$/, "");
  if (!sysTmp) return false;
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed).replaceAll("\\", "/") : normalized;
  const foldCase = process.platform === "win32" || /^[a-z]:\//i.test(sysTmp);
  const cmpPath = foldCase ? resolved.toLowerCase() : resolved;
  const cmpTmp = foldCase ? sysTmp.toLowerCase() : sysTmp;
  return cmpPath === cmpTmp || cmpPath.startsWith(`${cmpTmp}/`);
}

const INLINE_PROBE_RE = /(?:^|&&|;|\|\|)\s*(?:python[\d.]*|node|ruby|perl)\s+(?:[^;&|\n]*?\s)?(?:-(?:c|e)\b|<<)/i;
const TEMP_DIR_ALLOC_RE = /\b(?:mkdtempSync|mkdtemp|TemporaryDirectory|tempfile\.mkdtemp)\s*\(/;
const LITERAL_PROJECT_WRITE_RE = /\.(?:write_text|write_bytes|writeFileSync|writeFile)\s*\(\s*['"`](?:\.{0,2}[\\/])?(?:src|lib|app|packages|scripts|test|tests|spec|package\.json|tsconfig\.json)\b/i;

function isSelfContainedTempProbe(cmd) {
  return INLINE_PROBE_RE.test(cmd) &&
    !SHELL_PATCH_CMD.test(cmd) &&
    TEMP_DIR_ALLOC_RE.test(cmd) &&
    !LITERAL_PROJECT_WRITE_RE.test(cmd);
}

function isTemporaryShellCommand(cmd) {
  if (CHECK_MARKER_RE.test(cmd)) return true;
  if (/(?:\s|['">])\/(?:(?:var|private)\/)?tmp\//.test(cmd)) return true;
  if (/(?:\s|['">])(?:[a-z]:[\\/](?:users[\\/][^\\/\s'"]+[\\/]appdata[\\/]local[\\/]temp|windows[\\/]temp)[\\/]|(?:%temp%|%tmp%|\$env:temp|\$env:tmp|\$\{?(?:tmpdir|temp|tmp)\}?)[\\/])/i.test(cmd)) {
    return true;
  }
  const sysTmp = path.resolve(os.tmpdir()).replaceAll("\\", "/").replace(/\/+$/, "");
  if (!sysTmp) return false;
  const sepPattern = escapeRegex(sysTmp).replaceAll("/", "[\\\\/]");
  const flags = process.platform === "win32" || /^[a-z]:\//i.test(sysTmp) ? "i" : "";
  return new RegExp(`(?:\\s|['">])${sepPattern}(?:[\\\\/]|['"\\s]|$)`, flags).test(cmd);
}

export function collect(messages) {
  const start = messages.findLastIndex(m => m.role === "user");
  if (start < 0) return;
  const cleanPrompt = stripEquaxisControlBlocks(text(messages[start]));
  if (!isRepairTask(cleanPrompt)) return;
  const historyRequested = HISTORY_REQUEST.test(cleanPrompt);
  const calls = new Map(), records = [];
  for (let i = start + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) if (part.type === "toolCall") calls.set(part.id, part);
    }
    if (m.role !== "toolResult") continue;
    const call = calls.get(m.toolCallId);
    if (!call || call.name !== m.toolName) continue;
    const shell = SHELL.has(call.name);
    const args = call.arguments ?? {};
    const cmd = shell ? String(args.command ?? "").trim() : "";
    const out = text(m);
    // Command receipts survive transcript import even when isError was lost.
    const receipt = shell ? m.details?.equaxisExecution : undefined;
    const error = !!m.isError || receipt?.blockedBySandbox === true ||
      (Number.isSafeInteger(receipt?.exitCode) && receipt.exitCode !== 0);
    const preVerdict = shell ? m.details?.equaxisTestVerdict : undefined;
    const test = shell
      ? preVerdict && typeof preVerdict === "object" && Array.isArray(preVerdict.keys)
        ? {
            keys: preVerdict.keys.map(String),
            failed: Boolean(preVerdict.failed),
            incomplete: Boolean(preVerdict.incomplete),
            names: Array.isArray(preVerdict.names) ? preVerdict.names.map(String) : [],
            summary: Boolean(preVerdict.summary)
          }
        : testResult(cmd, out, error, call.name)
      : false;
    const pathTarget = args.path ?? args.file_path;
    const temporary = isTemporaryPath(pathTarget) ||
      (Array.isArray(args.files) && args.files.length > 0 && args.files.every((f) => isTemporaryPath(f?.path ?? f?.file_path))) ||
      (shell && isSelfContainedTempProbe(cmd)) ||
      (shell && isTemporaryShellCommand(cmd) && !SHELL_PATCH_CMD.test(cmd) && !/\.write_(?:text|bytes)\(|\bopen\(/.test(cmd));
    const isAppliedAst = call.name !== "ast_rename" || args.apply === true;
    const isAppliedUndo = call.name !== "checkpoint_undo" || (args.dryRun !== true && m.details?.dryRun !== true);
    const changed = !temporary && !error && isAppliedAst && isAppliedUndo && (CHANGE.has(call.name) || (shell && WRITE.test(cmd)));
    const history = !historyRequested && shell && HISTORY.test(cmd);
    const lookup = LOOKUP.has(call.name) || (shell && (history || SEARCH.test(cmd.replace(/^cd [^;&\n]+&&\s*/, ""))));
    records.push({index:i, id:m.toolCallId, out, test, changed, history, lookup, probe:shell && PROBE.test(cmd),
      cmd, args, tool:call.name, error,
      key:lookup ? call.name + JSON.stringify(args) : "", isTest:Boolean(test)});
  }
  return { start, records, prompt: cleanPrompt };
}

export function failureState(records) {
  const before = new Map(), pending = new Set(), invalidTargetKeys = new Set();
  let changed = false, tested = false;
  for (const r of records) {
    if (r.changed) { changed = true; tested = false; }
    if (!r.test) continue;
    const {keys, failed, names, incomplete, summary, invalidTargetArg} = r.test;
    if (changed && !incomplete) tested = true;
    for (const key of keys) {
      if (!changed) before.set(key, failed ? names : []);
      else if (!failed) {
        pending.delete(key);
        invalidTargetKeys.delete(key);
        if (summary && /^node\s+--test(?:\s|$)/i.test(runnerOf(key))) {
          for (const badKey of [...invalidTargetKeys]) {
            pending.delete(badKey);
            invalidTargetKeys.delete(badKey);
          }
        }
      } else if (!names.length || !names.every(name => before.get(key)?.includes(name))) {
        pending.add(key);
        if (invalidTargetArg) invalidTargetKeys.add(key);
      }
    }
  }
  return { changed, tested, pending:pending.size, scopes:[...pending] };
}

// Never run a shell command from this hook. A single continuation can verify
// the failure through the normal policy-checked tools or report a blocker.
export function reviewAtSettle(event) {
  if (event.outcome !== "completed" || event.continue || event.context?.pendingMessages?.length) return;
  if (!event.context) return;
  const messages = event.context.contextMessages;
  if (!Array.isArray(messages)) return;
  // Pi computes canContinue before applying our message. It is normally false
  // immediately after the final assistant answer. Pi rechecks it after append.
  const last = messages.at(-1);
  if (!event.context.canContinue && !(last?.role === "assistant" && last.stopReason === "stop")) return;
  const run = collect(messages);
  if (!run || messages.slice(run.start).some(m => m.customType === REVIEW)) return;
  const {changed, tested, pending} = failureState(run.records);
  if (!changed || (tested && !pending)) return;
  if (!pending && !/测试|验证|\b(?:test|tests|verify|retest)\b/i.test(run.prompt)) return;
  const reason = pending
    ? "A test run reported failures after an edit. A passing subset or a copy with changed expectations cannot clear the failed suite. Preserve existing behavior outside the requested change. Check against the unmodified baseline, fix the production code and rerun the original failing suite."
    : "I did not detect a completed test run after the latest change. Verify the final diff with focused tests if still needed.";
  return {type:"custom_message", customType:REVIEW, display:false,
    content:reason+" Respect the user's constraints. Do not reset or stash the working tree. If verification is unavailable or already complete, state the evidence and remaining uncertainty."};
}

// Never rewrite the stored session. Re-project whole blocks, not a sliding
// window that invalidates a cached prefix on each provider request.
export function projectRepairContext(messages, protectedIds = new Set()) {
  const run = collect(messages);
  const result = { messages, removedChars:0, hints:0, historyCount:0, recentQueries:[], explorations:0 };
  if (!run) return result;
  const { records } = run;
  result.historyCount = records.filter(r => r.history && !r.isTest && !r.changed).length;
  result.recentQueries = records.filter(r => r.lookup && !r.isTest && !r.changed && !r.error)
    .slice(-12).map(r => r.cmd).filter(Boolean);
  result.explorations = records.slice(records.findLastIndex(r => r.changed || r.isTest) + 1)
    .filter(r => r.lookup || r.probe).length;
  const seen = new Map();
  let lookups = 0, histories = 0, probes = 0, edited = false, checked = false;
  let batch = [], chars = 0;
  function replace(r, value) {
    if (result.messages === messages) result.messages = messages.slice();
    result.messages[r.index] = {...messages[r.index],content:[{type:"text",text:value}]};
  }
  for (const [pos,r] of records.entries()) {
    const m = messages[r.index];
    const eligible = !protectedIds.has(r.id) && Array.isArray(m.content) && m.content.length===1 && m.content[0].type==="text";
    let hint = "";
    if (r.changed || r.isTest || !r.lookup) {
      lookups = 0;
      if (r.changed) { seen.clear(); edited = true; histories = probes = 0; }
    }
    if (r.test && edited && !checked && r.test.failed) {
      checked = true;
      hint = r.test.incomplete && r.test.summary
        ? "Test output was piped or chained; rerun the test command directly without pipes (| head/| tail) or && chains to verify the raw exit code."
        : "Failing tests detected. Compare against a clean baseline before calling them unrelated, then rerun the failed suite.";
    } else if (r.probe && !r.changed && !r.isTest && ++probes % 5 === 0) {
      hint = edited
        ? "Several probes since the last change. Consolidate the distinguishing cases into assertions, run the repository tests and review the final diff."
        : "Several exploratory scripts already. Use the strongest counterexample to test a small patch now. If still inconclusive, identify the single missing fact before probing further.";
    } else if (r.lookup && !r.changed && !r.isTest) {
      lookups++;
      if (r.history) histories++;
      const prev = seen.get(r.key);
      if (r.history && histories % 3 === 0) {
        hint = `Several history queries already (${histories}). Stop mining commits. Compare current code paths on a distinguishing input and test a minimal change before exploring more.`;
      } else if (prev?.out===r.out && !prev.warned) {
        hint = "This lookup returned the same result. Reuse it and narrow the next check to a specific hypothesis.";
      } else if (lookups===8 && histories<3) {
        hint = "Pause broad searches. Identify the expected contract and test one distinguishing example before reading more.";
      }
      seen.set(r.key, {out:r.out, warned:prev?.out===r.out});
    }
    if (!eligible) continue;
    if (hint) {
      replace(r,r.out+"\n\n[Equaxis] "+hint);
      result.hints++;
    }
    if (records.length-pos<=KEEP_RECENT || !r.lookup || r.changed || r.isTest || m.isError ||
        r.out.length<1600 || DIAGNOSTIC.test(r.out) || FAIL.test(r.out)) continue;
    batch.push(r);
    chars+=r.out.length;
    if (chars<BATCH_CHARS) continue;
    for (const item of batch) {
      const body=item.out;
      const path = body.match(/完整路径:[^\r\n]+/)?.[0] ?? "";
      const preview=body.slice(0,560)+"\n[Equaxis] Earlier lookup shortened in model context. Original retained in session. "+path.slice(0,400)+"\n"+body.slice(-360);
      replace(item,preview);
      result.removedChars+=body.length-preview.length;
    }
    batch=[];chars=0;
  }
  return result;
}
