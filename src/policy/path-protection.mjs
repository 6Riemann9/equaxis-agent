import fs from "node:fs";
import path from "node:path";
import { normalizeMsysDrivePath, resolveSafeRealPath } from "#protocol/path-safety";
import { analyzeShellAst } from "../shell-ast.mjs";

export function normalizeForPolicy(value) {
  const slashed = String(value ?? "").replaceAll("\\", "/");
  return normalizeMsysDrivePath(slashed).toLowerCase();
}

function canonicalizeSegmentsForPolicy(value) {
  const normalized = normalizeForPolicy(value).replace(/\/+/g, "/");
  const stack = [];
  for (const rawPart of normalized.split("/")) {
    if (!rawPart) continue;
    const trimmed = rawPart.replace(/^[a-z]:/, "").replace(/:.*$/, "").replace(/ +$/, "");
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else stack.push("..");
      continue;
    }
    const part = trimmed.replace(/\.+$/, "");
    if (part) stack.push(part);
  }
  return stack;
}

const ENV_TEMPLATE_SUFFIXES = [".env.example", ".env.sample", ".env.template"];
const ENV_TEMPLATE_PATH_RE = /(?:^|[\\/])[^\\/]*\.env\.(?:example|sample|template)$/i;

function isEnvTemplateSegment(part) {
  return ENV_TEMPLATE_SUFFIXES.some((suffix) => part === suffix || part.endsWith(suffix));
}

export function matchesProtectedPath(targetPath, patterns) {
  if (!targetPath || !Array.isArray(patterns)) return null;
  if (String(targetPath).includes("\0")) return patterns[0] ?? "null-byte";
  const parts = canonicalizeSegmentsForPolicy(targetPath);
  if (parts.length === 0) return null;
  const normalized = parts.join("/");
  return patterns.find((rawPattern) => {
    const pattern = normalizeForPolicy(rawPattern).replace(/^\.\//, "");
    if (pattern.startsWith("*.")) {
      const ext = pattern.slice(1);
      return parts.some((part) => part !== "." && part !== ".." && part.endsWith(ext));
    }
    const literalParts = canonicalizeSegmentsForPolicy(pattern);
    const literal = literalParts.join("/");
    if (!literal) return false;
    if (literal === ".env") {
      return parts.some((part) => (part === ".env" || part.startsWith(".env.")) && !isEnvTemplateSegment(part));
    }
    if (literal.includes("/")) {
      return normalized === literal || normalized.startsWith(`${literal}/`) || normalized.includes(`/${literal}/`) || normalized.endsWith(`/${literal}`);
    }
    return parts.includes(literal);
  }) ?? null;
}

/**
 * 解析目标路径最近存在祖先的真实路径（含悬空符号链接解引用），用于防 symlink/junction 绕过受保护路径检查。
 */
export function resolveNearestExistingRealPath(targetPath, cwd) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) return null;
  const base = typeof cwd === "string" && cwd.trim() ? path.resolve(normalizeMsysDrivePath(cwd)) : process.cwd();
  const normTarget = normalizeMsysDrivePath(targetPath);
  let cursor = path.resolve(isPortableAbsolute(normTarget) ? normTarget : path.resolve(base, normTarget));
  const tail = [];
  const seen = new Set();
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code === "ELOOP") return null;
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink() && !seen.has(cursor)) {
          seen.add(cursor);
          const rawLink = fs.readlinkSync(cursor);
          cursor = path.resolve(path.dirname(cursor), normalizeMsysDrivePath(rawLink));
          continue;
        }
      } catch {
        // catch-ok: 目标或祖先尚不存在/无权限时继续向父目录回溯
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return null;
}

/**
 * 同时对词法路径与最近存在真实路径解析后的工作区相对路径执行受保护路径匹配。
 */
export function matchProtectedPathWithRealpath(targetPath, patterns, cwd, { exemptEnvTemplate = false } = {}) {
  if (!targetPath || !Array.isArray(patterns)) return null;
  if (String(targetPath).includes("\0")) return patterns[0] ?? "null-byte";
  if (!exemptEnvTemplate || !ENV_TEMPLATE_PATH_RE.test(targetPath)) {
    const lexicalHit = matchesProtectedPath(targetPath, patterns);
    if (lexicalHit) return lexicalHit;
  }
  const realTarget = resolveNearestExistingRealPath(targetPath, cwd);
  if (!realTarget) return null;
  const base = typeof cwd === "string" && cwd.trim() ? path.resolve(normalizeMsysDrivePath(cwd)) : process.cwd();
  let realBase = base;
  try {
    realBase = fs.realpathSync.native(base);
  } catch {
    // catch-ok: 工作区根目录不可解析 realpath 时回退到 path.resolve
  }
  const relReal = path.relative(realBase, realTarget);
  if (!relReal || relReal === ".") return null;
  if (exemptEnvTemplate && ENV_TEMPLATE_PATH_RE.test(relReal)) return null;
  return matchesProtectedPath(relReal, patterns);
}

/**
 * Extract file targets of output redirections (`>`, `>>`, `2>`, `&>`, `*>`, ...).
 */
function redirectFileTargets(command) {
  const text = String(command ?? "");
  const targets = [];
  let quote = null;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }

    let opStart = -1;
    if ((ch === "&" || ch === "*" || (ch >= "0" && ch <= "9")) && text[i + 1] === ">") {
      opStart = i + 1;
    } else if (ch === ">") {
      const prev = i > 0 ? text[i - 1] : "";
      const next = text[i + 1] ?? "";
      if (prev !== "<" && prev !== "-" && prev !== "=" && next !== "=") {
        opStart = i;
      }
    }

    if (opStart === -1) {
      i += 1;
      continue;
    }

    let pos = opStart + 1;
    if (text[pos] === ">" || text[pos] === "|") pos += 1;
    if (text[pos] === "(") {
      i = pos + 1;
      continue;
    }
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;

    let target = "";
    if (text[pos] === "$" && (text[pos + 1] === "'" || text[pos + 1] === '"')) {
      pos += 1;
    }
    const targetQuote = text[pos];
    if (targetQuote === '"' || targetQuote === "'") {
      pos += 1;
      const start = pos;
      while (pos < text.length && text[pos] !== targetQuote) {
        if (targetQuote === '"' && text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      target = text.slice(start, pos);
      if (text[pos] === targetQuote) pos += 1;
    } else {
      const start = pos;
      while (pos < text.length && !/[\s|;&<>()"'`]/.test(text[pos])) {
        if (text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      target = text.slice(start, pos);
    }

    i = pos;
    if (!target || target.startsWith("&") || /^\/dev\/null$/i.test(target)) continue;
    targets.push(target);
    if (targetQuote !== "'" && target.includes("\\")) {
      const unescaped = target.replace(/\\(.)/g, "$1");
      if (unescaped && unescaped !== target) targets.push(unescaped);
    }
  }
  return targets;
}

const WRITE_COMMAND_RE = /\b(?:cp|mv|copy|move|xcopy|robocopy|mklink|ren|rename|del|erase|rm|rmdir|rd|touch|truncate|shred|ln|install|chmod|chown|rsync|tee|dd|unzip)\b|\bsed\b[\s\S]*?\s-i\b|\bfind\b[\s\S]*?-(?:delete|fprint(?:0|f)?|fls)\b|\bsort\b[\s\S]*?(?:\s-o|\s--output(?:=|\s|$))|\bcurl\b[\s\S]*?(?:\s-[a-zA-Z]*[oO]|\s--output(?:=|\s|$)|\s--remote-name\b)|\bwget\b[\s\S]*?(?:\s-[a-zA-Z]*[OP]|\s--output-document(?:=|\s|$))|\btar\b[\s\S]*?(?:\s-[a-zA-Z]*[xc]|\s--(?:extract|create)\b)|\b[gm]?awk\b[\s\S]*?>|\b(?:Set|Add|Clear)-Content\b|\bOut-File\b|\b(?:New|Copy|Move|Remove|Rename|Set)-Item\b|\bExport-(?:Csv|Clixml)\b|\bStart-Process\b/i;
const INLINE_INTERPRETER_RE = /\b(?:node|python[3]?|ruby|perl)\b[\s\S]*?(?:-[ec]\b|--eval\b)|\b(?:powershell|pwsh)(?:\.exe)?\b|\bcmd(?:\.exe)?\b[\s\S]*?\/[ckr]\b|\b(?:bash|sh|zsh|dash)\b[\s\S]*?\s-[a-zA-Z]*c\b|\bInvoke-Expression\b|(?:^|[;|&(`{\n\r]\s*)iex(?=$|[\s;|&)`}"'\n\r(])/i;
const COMMAND_SUBSTITUTION_RE = /\$\(|`/;
const VAR_INDIRECTION_RE = /(?:^|[;&|\r\n]\s*)(?:set\s+(?:\/[ap]\s+)?["']?[A-Za-z_][A-Za-z0-9_]*=|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=|\$[A-Za-z_][A-Za-z0-9_]*\s*=)/i;
const CHAIN_OR_WRITE_OP_RE = /[&|;\r\n]|>/;

/**
 * 对非结构化脚本代码段（如 node -e / 动态 eval / 语法报错命令）做保守路径扫描，防止绕过受保护路径检查。
 */
function scanConservativePathTokens(rawText, patterns) {
  const text = String(rawText ?? "");
  if (!text) return null;
  const normalizedOpts = text.replace(/(?:^|\s)-[oOfO](?=\S)/g, "/");
  const pathLike = normalizedOpts.replace(/[\s"'`=<>|;&(),{}]+/g, "/");
  const hit = matchesProtectedPath(pathLike, patterns);
  if (hit) return hit;
  if (text.includes("\\")) {
    const unescapedPathLike = normalizedOpts.replace(/\\([^\\])/g, "$1").replace(/[\s"'`=<>|;&(),{}]+/g, "/");
    return matchesProtectedPath(unescapedPathLike, patterns);
  }
  return null;
}

/** Legacy 正则版受保护路径写检查（保留供 eval:bench 对比基准）。 */
export function protectedShellWriteTargetLegacy(command, patterns) {
  const text = String(command ?? "");
  for (const target of redirectFileTargets(text)) {
    const hit = matchesProtectedPath(target, patterns);
    if (hit) return hit;
  }
  if (
    WRITE_COMMAND_RE.test(text) ||
    INLINE_INTERPRETER_RE.test(text) ||
    COMMAND_SUBSTITUTION_RE.test(text) ||
    (VAR_INDIRECTION_RE.test(text) && CHAIN_OR_WRITE_OP_RE.test(text))
  ) {
    return scanConservativePathTokens(text, patterns);
  }
  return null;
}

const INLINE_SCRIPT_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|openWrite|writeAllText|writeAllBytes|writeAllLines|appendAllText|unlinkSync|unlink|rmSync|rmdirSync|renameSync|copyFileSync|copyFile|truncateSync|chmodSync|chownSync|mkdirSync|fs\.(?:write|rm|rmdir|rename|truncate|chmod|chown|mkdir)|Deno\.write[A-Za-z]*|Bun\.write|Set-Content|Add-Content|Clear-Content|Out-File|Remove-Item|New-Item|Copy-Item|Move-Item|Rename-Item|Set-Item|write_text|write_bytes|rmtree|makedirs|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rmdir|rename|chmod)|(?:File|IO)\.(?:write|binwrite|delete|unlink|rename|truncate)|file_put_contents)\b|open\s*\([^)]*,\s*["'][waxr+]|(?:>>?|\|&?\s*tee\b)|exec(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(/i;

/**
 * 细粒度检查 Shell 命令是否触及受保护路径，区分：
 * - `write` / `dynamic`：显式写入或动态求值命中，需硬阻断（BLOCKED）
 * - `inline-read`：内联解释器保守 token 命中且无显式写特征（疑似读取/检查），降级为可审批（HIGH + approval）
 */
export function inspectProtectedShellTarget(command, patterns, options = {}) {
  if (options?.engine === "legacy") {
    const hit = protectedShellWriteTargetLegacy(command, patterns);
    return hit ? { pattern: hit, kind: "write" } : null;
  }
  const astOpts = options?.dialect ? { dialect: options.dialect } : {};
  const analysis = options?.analysis ?? analyzeShellAst(command, astOpts);
  const cwd = options?.cwd;
  for (const target of analysis.writeTargetPaths) {
    const hit = cwd ? matchProtectedPathWithRealpath(target, patterns, cwd) : matchesProtectedPath(target, patterns);
    if (hit) return { pattern: hit, kind: "write" };
  }
  for (const interp of analysis.inlineInterpreters) {
    if (interp.kind === "script" && interp.code) {
      const hit = scanConservativePathTokens(interp.code, patterns);
      if (hit) {
        if (INLINE_SCRIPT_WRITE_RE.test(interp.code)) {
          return { pattern: hit, kind: "write", interpreter: interp.command };
        }
        return { pattern: hit, kind: "inline-read", interpreter: interp.command };
      }
    }
  }
  if (analysis.hasDynamicWriteTarget || analysis.dynamicEvaluations.length > 0 || analysis.parseError) {
    const hit = scanConservativePathTokens(command, patterns);
    if (hit) return { pattern: hit, kind: "dynamic" };
  }
  return null;
}

/**
 * 基于 AST 提取命令中的精确写目标路径并校验是否触及受保护路径。
 */
export function protectedShellWriteTarget(command, patterns, options = {}) {
  const hit = inspectProtectedShellTarget(command, patterns, options);
  if (!hit || hit.kind === "inline-read") return null;
  return hit.pattern;
}

const PORTABLE_ABSOLUTE_RE = /^([A-Za-z]:[\\/]|[\\/]{2})/;
const DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

function isPortableAbsolute(value) {
  return typeof value === "string" && PORTABLE_ABSOLUTE_RE.test(value);
}

function resolvePortable(base, target) {
  const normBase = normalizeMsysDrivePath(base);
  const normTarget = normalizeMsysDrivePath(target);
  return path.resolve(isPortableAbsolute(normTarget) ? normTarget : path.resolve(normBase, normTarget));
}

export function isOutsideWorkspace(targetPath, cwd) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0") || DRIVE_RELATIVE_RE.test(targetPath)) {
    return true;
  }
  try {
    const rootAbs = path.resolve(normalizeMsysDrivePath(cwd));
    const targetAbs = resolvePortable(cwd, targetPath);
    resolveSafeRealPath(targetAbs, rootAbs);
    return false;
  } catch {
    return true;
  }
}

export function isWithinConfiguredRoot(targetPath, cwd, roots = []) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0") || DRIVE_RELATIVE_RE.test(targetPath)) {
    return false;
  }
  const targetAbs = resolvePortable(cwd, targetPath);
  return roots.some((root) => {
    try {
      const resolvedRoot = path.resolve(normalizeMsysDrivePath(root === "<workspace>" ? cwd : root));
      resolveSafeRealPath(targetAbs, resolvedRoot);
      return true;
    } catch {
      return false;
    }
  });
}
