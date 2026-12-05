#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_TARGETS = ["src", "packages", path.join("desktop", "src", "main")];
const TARGET_EXT_RE = /\.(js|mjs|ts)$/i;
const IGNORED_DIRS = new Set(["node_modules", "dist", "target", ".git"]);
const EXEMPT_MARKER_RE = /\/\*\s*equaxis-spawn-exempt\s*\*\//;
const FORBIDDEN_BARE_COMMANDS = new Set(["node", "npx", "npm.cmd", "npx.cmd"]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "else",
  "do",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "in",
  "instanceof",
  "new"
]);

function walkTargetFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTargetFiles(full));
    } else if (entry.isFile() && TARGET_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function unquoteStringToken(raw) {
  if (raw.length < 2) return null;
  const quote = raw[0];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  if (quote === "`" && raw.includes("${")) return null;
  return raw.slice(1, -1);
}

function shouldExpectRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === "ident") {
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  }
  if (prevToken.type === "punct") {
    return !new Set([")", "]", "}", "++", "--"]).has(prevToken.value);
  }
  return false;
}

/**
 * 词法扫描 JS/MJS/TS 源码：保留精确行号、识别 `/* equaxis-spawn-exempt *\/` 豁免标记，
 * 并正确跳过注释、字符串与正则字面量，防止注释/字符串模板干扰静态检测。
 */
function tokenizeSource(code) {
  const tokens = [];
  const exemptLines = new Set();
  let fileExempt = false;
  let seenNonCommentToken = false;

  let i = 0;
  let line = 1;
  const len = code.length;
  const templateBraceStack = [];

  const pushToken = (type, value, tokLine) => {
    seenNonCommentToken = true;
    tokens.push({ type, value, line: tokLine });
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // 单行注释
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // 块级注释
    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") line += 1;
        i += 1;
      }
      if (i < len) i += 2;
      const commentText = code.slice(start, i);
      if (EXEMPT_MARKER_RE.test(commentText)) {
        exemptLines.add(startLine);
        exemptLines.add(line);
        if (!seenNonCommentToken) {
          fileExempt = true;
        }
      }
      continue;
    }

    // 字符串字面量 ('...' / "...")
    if (ch === "'" || ch === '"') {
      const start = i;
      const startLine = line;
      const quote = ch;
      i += 1;
      while (i < len) {
        const c = code[i];
        if (c === "\\") {
          if (code[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === "\n") line += 1;
        i += 1;
        if (c === quote) break;
      }
      pushToken("string", code.slice(start, i), startLine);
      continue;
    }

    // 模板字符串 (`...`) 或模板插值闭合后恢复扫描
    if (ch === "`" || (ch === "}" && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0)) {
      const isResume = ch === "}";
      if (isResume) {
        templateBraceStack.pop();
      }
      const start = i;
      const startLine = line;
      i += 1;
      let hasExpr = false;
      while (i < len) {
        const c = code[i];
        if (c === "\\") {
          if (code[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (c === "$" && code[i + 1] === "{") {
          hasExpr = true;
          i += 2;
          templateBraceStack.push(0);
          break;
        }
        if (c === "\n") line += 1;
        i += 1;
        if (c === "`") break;
      }
      pushToken(
        hasExpr || isResume ? "template-part" : "string",
        code.slice(start, i),
        startLine
      );
      continue;
    }

    // 正则字面量 heuristic
    if (ch === "/" && shouldExpectRegex(tokens[tokens.length - 1])) {
      const start = i;
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = code[j];
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          j += 1;
          while (j < len && /[a-z]/i.test(code[j])) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        pushToken("regex", code.slice(start, j), startLine);
        i = j;
        continue;
      }
    }

    // 标识符 / 关键字
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      pushToken("ident", code.slice(start, i), line);
      continue;
    }

    // 数字
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_.xXbBoO]/.test(code[i])) i += 1;
      pushToken("number", code.slice(start, i), line);
      continue;
    }

    // 多字符标点
    const two = code.slice(i, i + 2);
    const three = code.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "...") {
      pushToken("punct", three, line);
      i += 3;
      continue;
    }
    if (["=>", "==", "!=", "&&", "||", "??", "++", "--", "?."].includes(two)) {
      pushToken("punct", two, line);
      i += 2;
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
    }

    pushToken("punct", ch, line);
    i += 1;
  }

  return { tokens, exemptLines, fileExempt };
}

function collectChildProcessBindings(tokens) {
  const directSpawnIdents = new Set();
  const directSpawnSyncIdents = new Set();
  const namespaceIdents = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // 兼容 CommonJS require("node:child_process") / require("child_process")
    if (
      tok.type === "ident" &&
      tok.value === "require" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1]?.value === "(" &&
      tokens[i + 2]?.type === "string" &&
      tokens[i + 3]?.type === "punct" &&
      tokens[i + 3]?.value === ")"
    ) {
      const mod = unquoteStringToken(tokens[i + 2].value);
      if (mod === "node:child_process" || mod === "child_process") {
        let eqIdx = i - 1;
        while (eqIdx >= 0 && tokens[eqIdx].type === "ident") eqIdx -= 1;
        if (tokens[eqIdx]?.type === "punct" && tokens[eqIdx].value === "=") {
          let lhs = eqIdx - 1;
          if (tokens[lhs]?.type === "punct" && tokens[lhs].value === "}") {
            let b = lhs - 1;
            while (b >= 0 && !(tokens[b].type === "punct" && tokens[b].value === "{")) {
              if (tokens[b].type === "ident") {
                const name = tokens[b].value;
                if (name === "spawn") directSpawnIdents.add(name);
                if (name === "spawnSync") directSpawnSyncIdents.add(name);
              }
              b -= 1;
            }
          } else if (tokens[lhs]?.type === "ident") {
            namespaceIdents.add(tokens[lhs].value);
          }
        }
      }
      i += 3;
      continue;
    }

    if (tok.type !== "ident" || tok.value !== "import") continue;

    // 跳过动态 import(...)
    if (tokens[i + 1]?.type === "punct" && tokens[i + 1]?.value === "(") continue;

    // 找到匹配的分号或 from "..."
    let j = i + 1;
    let fromModule = null;
    while (j < tokens.length) {
      const cur = tokens[j];
      if (cur.type === "ident" && cur.value === "from" && tokens[j + 1]?.type === "string") {
        fromModule = unquoteStringToken(tokens[j + 1].value);
        break;
      }
      if (cur.type === "punct" && cur.value === ";") break;
      j += 1;
    }

    if (fromModule !== "node:child_process" && fromModule !== "child_process") {
      i = j;
      continue;
    }

    // 解析 import 绑定（跳过 import type）
    let k = i + 1;
    if (tokens[k]?.type === "ident" && tokens[k]?.value === "type") {
      i = j;
      continue;
    }

    while (k < j) {
      const cur = tokens[k];
      if (cur.type === "punct" && cur.value === "{") {
        k += 1;
        while (k < j && !(tokens[k].type === "punct" && tokens[k].value === "}")) {
          if (tokens[k].type === "ident" && tokens[k].value === "type") {
            k += 1;
            continue;
          }
          if (tokens[k].type === "ident") {
            const importedName = tokens[k].value;
            let localName = importedName;
            if (tokens[k + 1]?.type === "ident" && tokens[k + 1]?.value === "as" && tokens[k + 2]?.type === "ident") {
              localName = tokens[k + 2].value;
              k += 2;
            }
            if (importedName === "spawn") directSpawnIdents.add(localName);
            if (importedName === "spawnSync") directSpawnSyncIdents.add(localName);
          }
          k += 1;
        }
      } else if (cur.type === "punct" && cur.value === "*" && tokens[k + 1]?.type === "ident" && tokens[k + 1]?.value === "as" && tokens[k + 2]?.type === "ident") {
        namespaceIdents.add(tokens[k + 2].value);
        k += 2;
      } else if (cur.type === "ident" && cur.value !== "from" && cur.value !== "as") {
        namespaceIdents.add(cur.value);
      }
      k += 1;
    }
    i = j;
  }

  return { directSpawnIdents, directSpawnSyncIdents, namespaceIdents };
}

function findMatchingParen(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === "punct" && t.value === "(") depth += 1;
    else if (t.type === "punct" && t.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(tokens, openIdx, closeIdx) {
  const args = [];
  let cur = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = openIdx + 1; i < closeIdx; i += 1) {
    const t = tokens[i];
    if (t.type === "punct") {
      if (t.value === "(") parenDepth += 1;
      else if (t.value === ")") parenDepth -= 1;
      else if (t.value === "[") bracketDepth += 1;
      else if (t.value === "]") bracketDepth -= 1;
      else if (t.value === "{") braceDepth += 1;
      else if (t.value === "}") braceDepth -= 1;
      else if (t.value === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        args.push(cur);
        cur = [];
        continue;
      }
    }
    cur.push(t);
  }
  if (cur.length > 0 || args.length > 0) {
    args.push(cur);
  }
  return args;
}

function objectLiteralHasWindowsHide(argTokens) {
  if (!argTokens || argTokens.length === 0) return false;
  if (argTokens[0].type !== "punct" || argTokens[0].value !== "{") {
    // 非对象字面量（如封装函数传递 options 变量）不视作明显省略 windowsHide
    return true;
  }

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < argTokens.length; i += 1) {
    const t = argTokens[i];
    if (t.type === "punct") {
      if (t.value === "{") {
        braceDepth += 1;
        continue;
      }
      if (t.value === "}") {
        braceDepth -= 1;
        continue;
      }
      if (t.value === "(") parenDepth += 1;
      else if (t.value === ")") parenDepth -= 1;
      else if (t.value === "[") bracketDepth += 1;
      else if (t.value === "]") bracketDepth -= 1;
      else if (braceDepth === 1 && parenDepth === 0 && bracketDepth === 0 && t.value === "...") {
        // 含对象展开时可能由上游注入 windowsHide
        return true;
      }
    }

    if (braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
      const prev = argTokens[i - 1];
      const isKeyPos = !prev || (prev.type === "punct" && (prev.value === "{" || prev.value === ","));
      if (isKeyPos) {
        if (t.type === "ident" && t.value === "windowsHide") return true;
        if (t.type === "string" && unquoteStringToken(t.value) === "windowsHide") return true;
      }
    }
  }
  return false;
}

/**
 * 判断该调用是否位于 `process.platform === "win32" ? <win> : <posix>` 的 POSIX 分支中。
 */
function isInPosixTernaryBranch(tokens, callTokenIdx) {
  // 向前寻找最近未配对的 `:`（排除对象键/类型标注中的 `:`）
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let colonIdx = -1;
  for (let i = callTokenIdx - 1; i >= 0; i -= 1) {
    const t = tokens[i];
    if (t.type === "punct") {
      if (t.value === ")") depthParen += 1;
      else if (t.value === "(") depthParen -= 1;
      else if (t.value === "}") depthBrace += 1;
      else if (t.value === "{") depthBrace -= 1;
      else if (t.value === "]") depthBracket += 1;
      else if (t.value === "[") depthBracket -= 1;
      if (depthParen < 0 || depthBrace < 0 || depthBracket < 0) break;
      if (depthParen === 0 && depthBrace === 0 && depthBracket === 0 && t.value === ":") {
        colonIdx = i;
        break;
      }
      if (depthParen === 0 && depthBrace === 0 && depthBracket === 0 && t.value === ";") break;
    }
  }
  if (colonIdx === -1) return false;

  // 从 colonIdx 向前匹配对应 `?`
  let qDepth = 0;
  let questionIdx = -1;
  for (let i = colonIdx - 1; i >= 0; i -= 1) {
    const t = tokens[i];
    if (t.type === "punct") {
      if (t.value === ")") depthParen += 1;
      else if (t.value === "(") depthParen -= 1;
      else if (t.value === "}") depthBrace += 1;
      else if (t.value === "{") depthBrace -= 1;
      else if (t.value === "]") depthBracket += 1;
      else if (t.value === "[") depthBracket -= 1;
      if (depthParen < 0 || depthBrace < 0 || depthBracket < 0) break;
      if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        if (t.value === ":") qDepth += 1;
        else if (t.value === "?") {
          if (qDepth === 0) {
            questionIdx = i;
            break;
          }
          qDepth -= 1;
        } else if (t.value === ";") {
          break;
        }
      }
    }
  }
  if (questionIdx === -1) return false;

  const condSlice = tokens.slice(Math.max(0, questionIdx - 12), questionIdx);
  const hasPlatform = condSlice.some((t) => t.type === "ident" && t.value === "platform");
  const hasWin32Eq = condSlice.some((t, idx) =>
    t.type === "punct" &&
    (t.value === "===" || t.value === "==") &&
    condSlice[idx + 1]?.type === "string" &&
    unquoteStringToken(condSlice[idx + 1].value) === "win32"
  );
  return hasPlatform && hasWin32Eq;
}

export function scanFileForSpawnHygiene(code, relFile) {
  const { tokens, exemptLines, fileExempt } = tokenizeSource(code);
  if (fileExempt) return [];

  const { directSpawnIdents, directSpawnSyncIdents, namespaceIdents } =
    collectChildProcessBindings(tokens);

  const violations = [];
  const isExemptLine = (line) => exemptLines.has(line) || exemptLines.has(line - 1);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const next = tokens[i + 1];
    if (tok.type !== "ident" || next?.type !== "punct" || next.value !== "(") continue;

    // 跳过 function foo(...) 声明或 class/obj 方法定义
    const prev = tokens[i - 1];
    if (prev?.type === "ident" && (prev.value === "function" || prev.value === "new")) {
      continue;
    }

    const closeIdx = findMatchingParen(tokens, i + 1);
    if (closeIdx === -1) continue;

    // 若 `)` 后紧跟 `{` 或 `:` 且处于类/对象方法声明，跳过
    const afterClose = tokens[closeIdx + 1];
    if (afterClose?.type === "punct" && afterClose.value === "{") continue;

    const isMemberCall = prev?.type === "punct" && (prev.value === "." || prev.value === "?.");
    const ownerIdent = isMemberCall ? tokens[i - 2] : null;
    const isThisMember = ownerIdent?.type === "ident" && ownerIdent.value === "this";
    const isNamespaceMember =
      ownerIdent?.type === "ident" && namespaceIdents.has(ownerIdent.value);

    const isDirectChildProcCall =
      (!isMemberCall &&
        (directSpawnIdents.has(tok.value) || directSpawnSyncIdents.has(tok.value))) ||
      (isNamespaceMember && (tok.value === "spawn" || tok.value === "spawnSync"));

    const isSpawnLikeName =
      isDirectChildProcCall ||
      ((!isMemberCall || isThisMember || isNamespaceMember) &&
        (tok.value === "spawn" ||
          tok.value === "spawnSync" ||
          tok.value === "spawnImpl" ||
          tok.value === "spawnSyncImpl" ||
          tok.value === "nodeSpawn"));

    if (!isSpawnLikeName) continue;
    if (isExemptLine(tok.line)) continue;

    const callArgs = splitTopLevelArgs(tokens, i + 1, closeIdx);
    const firstArg = callArgs[0];

    // 1. 禁止裸 spawn("node" / 'node' / "npx" / 'npx') 与 spawnSync("npx")
    if (firstArg && firstArg.length === 1 && firstArg[0].type === "string") {
      const cmdLiteral = unquoteStringToken(firstArg[0].value);
      if (cmdLiteral && FORBIDDEN_BARE_COMMANDS.has(cmdLiteral.toLowerCase())) {
        violations.push({
          file: relFile,
          line: tok.line,
          kind: "bare-command",
          reason: `Forbidden bare ${tok.value}("${cmdLiteral}", ...); use spawnManaged / resolveNodeInvocation / resolveWindowsCmdInvocation instead`
        });
        continue;
      }
    }

    // 2. 直接 child_process.spawn / spawnSync 调用必须显式传入 windowsHide（POSIX 专属分支除外）
    if (isDirectChildProcCall && !isInPosixTernaryBranch(tokens, i)) {
      if (callArgs.length < 3) {
        violations.push({
          file: relFile,
          line: tok.line,
          kind: "missing-windows-hide",
          reason: `Direct child_process.${tok.value}() call without options/windowsHide; pass windowsHide: true or use spawnManaged`
        });
      } else if (!objectLiteralHasWindowsHide(callArgs[2])) {
        violations.push({
          file: relFile,
          line: tok.line,
          kind: "missing-windows-hide",
          reason: `Direct child_process.${tok.value}() options object omits windowsHide; pass windowsHide: true or use spawnManaged`
        });
      }
    }
  }

  return violations;
}

export function checkSpawnHygiene({ repoRoot = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const files = SCAN_TARGETS.flatMap((relDir) =>
    walkTargetFiles(path.join(resolvedRoot, relDir))
  ).sort();

  const violations = [];
  for (const absFile of files) {
    const relFile = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
    const code = fs.readFileSync(absFile, "utf8");
    violations.push(...scanFileForSpawnHygiene(code, relFile));
  }

  return {
    ok: violations.length === 0,
    filesChecked: files.length,
    violations
  };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  const report = checkSpawnHygiene({ repoRoot: DEFAULT_ROOT });
  if (!report.ok) {
    for (const v of report.violations) {
      console.error(`[spawn-hygiene] ${v.file}:${v.line}: ${v.reason}`);
    }
    process.exit(1);
  }
  console.log(`spawn-hygiene: OK (${report.filesChecked} files checked)`);
  process.exit(0);
}
