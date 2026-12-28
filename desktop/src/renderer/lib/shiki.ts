import type {
  HighlighterCore,
  LanguageInput,
  ThemeInput
} from "shiki/core";

export const SUPPORTED_SHIKI_LANGS = [
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "python",
  "rust",
  "go",
  "bash",
  "powershell",
  "json",
  "yaml",
  "sql",
  "css",
  "html",
  "markdown",
  "diff",
  "toml",
  "c",
  "cpp",
  "java"
] as const;

export type SupportedShikiLang = (typeof SUPPORTED_SHIKI_LANGS)[number];

export const SUPPORTED_SHIKI_THEMES = [
  "github-dark-default",
  "github-light-default",
  "vitesse-light",
  "one-light",
  "catppuccin-latte",
  "min-light",
  "vitesse-dark",
  "one-dark-pro",
  "tokyo-night",
  "catppuccin-mocha"
] as const;

export type SupportedShikiTheme = (typeof SUPPORTED_SHIKI_THEMES)[number];

const DEFAULT_THEMES: readonly SupportedShikiTheme[] = [
  "github-dark-default",
  "github-light-default"
];

const CORE_LANGS: readonly SupportedShikiLang[] = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "bash",
  "python",
  "css",
  "html",
  "markdown",
  "yaml",
  "sql"
];

const LANG_LOADERS: Record<SupportedShikiLang, LanguageInput> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  java: () => import("shiki/langs/java.mjs")
};

const THEME_LOADERS: Record<SupportedShikiTheme, ThemeInput> = {
  "github-dark-default": () => import("shiki/themes/github-dark-default.mjs"),
  "github-light-default": () => import("shiki/themes/github-light-default.mjs"),
  "vitesse-light": () => import("shiki/themes/vitesse-light.mjs"),
  "one-light": () => import("shiki/themes/one-light.mjs"),
  "catppuccin-latte": () => import("shiki/themes/catppuccin-latte.mjs"),
  "min-light": () => import("shiki/themes/min-light.mjs"),
  "vitesse-dark": () => import("shiki/themes/vitesse-dark.mjs"),
  "one-dark-pro": () => import("shiki/themes/one-dark-pro.mjs"),
  "tokyo-night": () => import("shiki/themes/tokyo-night.mjs"),
  "catppuccin-mocha": () => import("shiki/themes/catppuccin-mocha.mjs")
};

const EXT_AND_ALIAS_TO_LANG: Record<string, SupportedShikiLang> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  py: "python",
  pyw: "python",
  pyi: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  pwsh: "powershell",
  powershell: "powershell",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
  toml: "toml",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  "c++": "cpp",
  java: "java"
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
let cachedHighlighter: HighlighterCore | null = null;
const loadedLangs = new Set<string>();
const loadedThemes = new Set<string>();
const pendingLangLoads = new Map<string, Promise<void>>();
const pendingThemeLoads = new Map<string, Promise<void>>();

async function getShiki(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    // 惰性按需加载 shiki/core 与纯 JS 正则引擎，彻底移除 onig.wasm 依赖并避免打入入口主包
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript")
    ])
      .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
        createHighlighterCore({
          engine: createJavaScriptRegexEngine({ forgiving: true }),
          themes: DEFAULT_THEMES.map((theme) => THEME_LOADERS[theme]),
          langs: CORE_LANGS.map((lang) => LANG_LOADERS[lang])
        })
      )
      .then((hl) => {
        for (const theme of DEFAULT_THEMES) loadedThemes.add(theme);
        for (const lang of CORE_LANGS) loadedLangs.add(lang);
        cachedHighlighter = hl;
        return hl;
      })
      .catch((err) => {
        highlighterPromise = null;
        throw err;
      });
  }
  const hl = await highlighterPromise;
  cachedHighlighter = hl;
  return hl;
}

async function ensureLanguageLoaded(
  hl: HighlighterCore,
  lang: SupportedShikiLang
): Promise<void> {
  if (loadedLangs.has(lang)) return;
  let pending = pendingLangLoads.get(lang);
  if (!pending) {
    pending = hl
      .loadLanguage(LANG_LOADERS[lang])
      .then(() => {
        loadedLangs.add(lang);
      })
      .finally(() => {
        pendingLangLoads.delete(lang);
      });
    pendingLangLoads.set(lang, pending);
  }
  await pending;
}

function resolveSupportedTheme(theme?: string): SupportedShikiTheme | null {
  if (!theme) return null;
  const trimmed = theme.trim();
  return trimmed in THEME_LOADERS ? (trimmed as SupportedShikiTheme) : null;
}

async function ensureThemeLoaded(
  hl: HighlighterCore,
  theme: SupportedShikiTheme
): Promise<boolean> {
  if (loadedThemes.has(theme)) return true;
  let pending = pendingThemeLoads.get(theme);
  if (!pending) {
    pending = hl
      .loadTheme(THEME_LOADERS[theme])
      .then(() => {
        loadedThemes.add(theme);
      })
      .finally(() => {
        pendingThemeLoads.delete(theme);
      });
    pendingThemeLoads.set(theme, pending);
  }
  try {
    await pending;
    return loadedThemes.has(theme);
  } catch {
    // catch-ok: 自定义主题加载失败时回退默认内置主题
    return false;
  }
}

export function inferLanguageFromPath(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0];
  const base = clean.split(/[/\\]/).pop() ?? "";
  const ext = base.includes(".") ? base.split(".").pop()?.toLowerCase() ?? "" : "";
  if (ext in EXT_AND_ALIAS_TO_LANG) return EXT_AND_ALIAS_TO_LANG[ext];
  return ext || "text";
}

function resolveBundledLang(lang?: string): SupportedShikiLang | null {
  if (!lang) return null;
  const lower = lang.trim().toLowerCase();
  if (lower in EXT_AND_ALIAS_TO_LANG) {
    return EXT_AND_ALIAS_TO_LANG[lower];
  }
  return null;
}

export async function ensureHighlighterReady(
  lang: string | undefined,
  themeMode: "dark" | "light",
  themeOverride?: string
): Promise<boolean> {
  const defaultTheme: SupportedShikiTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = resolveSupportedTheme(themeOverride) ?? defaultTheme;
  const resolved = resolveBundledLang(lang);
  if (!resolved) return false;

  try {
    const hl = await getShiki();
    await ensureLanguageLoaded(hl, resolved);
    await ensureThemeLoaded(hl, targetTheme);
    return true;
  } catch {
    // catch-ok: Shiki 引擎按需预热失败时交由调用方回退纯文本渲染
    return false;
  }
}

const MAX_HIGHLIGHT_CACHE = 256;
/** 单条可缓存源码最大字符数，避免大文件/长代码段长期占用渲染进程堆内存 */
export const MAX_HIGHLIGHT_CACHE_ENTRY_CHARS = 16_000;
/** 高亮缓存总字符预算（约 3 MB UTF-16），防止 256 条大块同时驻留导致堆膨胀 */
export const MAX_HIGHLIGHT_CACHE_TOTAL_CHARS = 1_500_000;
/** 触发纯文本回退的单代码块总字符上限（保障 ~800 行正常源码着色，同时将最坏稠密 JS 耗时限制在 <400ms） */
export const MAX_SHIKI_HIGHLIGHT_CHARS = 32_000;
/** 触发纯文本回退的单行字符上限（压缩/混淆单行代码会触发 Shiki 正则超时卡死主线程） */
export const MAX_SHIKI_HIGHLIGHT_LINE_LENGTH = 500;
/** 超过该长度的稠密长行计入累计字符预算，防止多行折叠压缩代码绕过单行阈值引发多秒主线程阻塞 */
const LONG_LINE_BUDGET_THRESHOLD = 200;
const MAX_SHIKI_LONG_LINE_TOTAL_CHARS = 4_000;
/**
 * 非字符串/非注释代码结构运算预算：按行累计 `ops * (1 + (unquotedNonWs / 60)^2)`，
 * 连续平滑拦截各类折行压缩代码、长参数/链式表达式与模板插值攻击，同时对 Tailwind JSX、Markdown 表格与常规源码零误伤。
 */
export const MAX_SHIKI_SYNTAX_WORK_BUDGET = 15_000;
const SYNTAX_WORK_LINE_SCALE = 60;

interface HighlightCacheEntry {
  html: string;
  chars: number;
}

const highlightHtmlCache = new Map<string, HighlightCacheEntry>();
let highlightHtmlCacheChars = 0;

function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

/** 判定高代价代码结构运算符/分隔符（排除 kebab-case 连字符、Markdown 单竖线与小数点） */
function isCodeStructuralOpCharCode(code: number, prev: number, next: number): boolean {
  if (
    code === 59 || code === 44 || code === 40 || code === 41 || // ; , ( )
    code === 123 || code === 125 || code === 91 || code === 93 || // { } [ ]
    code === 61 || code === 43 || code === 42 || code === 63 || // = + * ?
    code === 58 || code === 33 || code === 38 || code === 94 || // : ! & ^
    code === 37 || code === 126 || code === 47 || code === 60 || code === 62 // % ~ / < >
  ) {
    return true;
  }
  if (code === 46) {
    // 成员访问 `.`（排除 `..` 省略号与数字小数点）
    if (prev === 46 || next === 46) return false;
    if (prev >= 48 && prev <= 57 && next >= 48 && next <= 57) return false;
    return (
      (prev >= 65 && prev <= 90) ||
      (prev >= 97 && prev <= 122) ||
      prev === 95 ||
      prev === 36 ||
      prev === 41 ||
      prev === 93
    );
  }
  if (code === 124) {
    // 仅计入逻辑/按位组合 `||`、`|=`, 不误伤 Markdown 表格 `|`
    return prev === 124 || next === 124 || next === 61;
  }
  if (code === 45) {
    // 排除 Markdown 分割线 `---` 与 kebab-case 连字符 `text-xs`
    if (prev === 45 && next === 45) return false;
    if (isAsciiAlnum(prev) && isAsciiAlnum(next)) return false;
    return prev === 45 || next === 62 || next === 61 || prev === 32 || next === 32;
  }
  return false;
}

/** 判断代码文本是否超过安全高亮预算（总长、单行超长、累计超长行或平滑语法运算预算超限时跳过正则分词，直接走纯文本安全渲染） */
export function shouldFallbackToPlainHighlight(code: string): boolean {
  if (code.length > MAX_SHIKI_HIGHLIGHT_CHARS) return true;
  if (code.length <= LONG_LINE_BUDGET_THRESHOLD) return false;
  let lineStart = 0;
  let longLineTotalChars = 0;
  let syntaxWorkTotal = 0;
  while (lineStart < code.length) {
    const nl = code.indexOf("\n", lineStart);
    let lineEnd = nl === -1 ? code.length : nl;
    if (lineEnd > lineStart && code.charCodeAt(lineEnd - 1) === 13) {
      lineEnd -= 1;
    }
    const lineLen = lineEnd - lineStart;
    if (lineLen > MAX_SHIKI_HIGHLIGHT_LINE_LENGTH) {
      return true;
    }
    if (lineLen > LONG_LINE_BUDGET_THRESHOLD) {
      longLineTotalChars += lineLen;
      if (longLineTotalChars > MAX_SHIKI_LONG_LINE_TOTAL_CHARS) {
        return true;
      }
    }
    if (lineLen > 0) {
      let quote = 0; // 34=" 39=' 96=`
      let templateExprDepth = 0;
      let lineOps = 0;
      let unquotedNonWs = 0;
      for (let i = lineStart; i < lineEnd; i += 1) {
        const ch = code.charCodeAt(i);
        if (quote !== 0) {
          if (ch === 92) {
            i += 1;
            continue;
          }
          if (quote === 96 && ch === 36 && i + 1 < lineEnd && code.charCodeAt(i + 1) === 123) {
            // 模板字面量内 `${...}` 仍会进入 JS 表达式分词，照实计入预算
            quote = 0;
            templateExprDepth += 1;
            i += 1;
            continue;
          }
          if (ch === quote) quote = 0;
          continue;
        }
        if (ch === 47 && i + 1 < lineEnd && code.charCodeAt(i + 1) === 47) {
          break;
        }
        if (ch === 34 || ch === 39 || ch === 96) {
          quote = ch;
          continue;
        }
        if (ch === 125 && templateExprDepth > 0) {
          templateExprDepth -= 1;
          quote = 96;
          continue;
        }
        if (ch <= 32) continue;
        unquotedNonWs += 1;
        const prev = i > lineStart ? code.charCodeAt(i - 1) : 0;
        const next = i + 1 < lineEnd ? code.charCodeAt(i + 1) : 0;
        if (isCodeStructuralOpCharCode(ch, prev, next)) {
          lineOps += 1;
        }
      }
      if (lineOps >= 2) {
        const lineRatio = unquotedNonWs / SYNTAX_WORK_LINE_SCALE;
        syntaxWorkTotal += lineOps * (1 + lineRatio * lineRatio);
        if (syntaxWorkTotal > MAX_SHIKI_SYNTAX_WORK_BUDGET) {
          return true;
        }
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return false;
}

export function getHighlightCacheStats(): { entries: number; totalChars: number } {
  return {
    entries: highlightHtmlCache.size,
    totalChars: highlightHtmlCacheChars
  };
}

export function clearHighlightCache(): void {
  highlightHtmlCache.clear();
  highlightHtmlCacheChars = 0;
}

function buildHighlightCacheKey(
  code: string,
  lang: string | undefined,
  themeMode: "dark" | "light",
  themeOverride?: string
): string {
  return `${themeMode}\0${themeOverride?.trim() || ""}\0${lang?.trim().toLowerCase() || ""}\0${code}`;
}

function getCachedHighlightHtml(key: string): string | null {
  const cached = highlightHtmlCache.get(key);
  if (cached === undefined) return null;
  highlightHtmlCache.delete(key);
  highlightHtmlCache.set(key, cached);
  return cached.html;
}

function setCachedHighlightHtml(key: string, codeLength: number, html: string): void {
  if (codeLength > MAX_HIGHLIGHT_CACHE_ENTRY_CHARS) return;
  const entryChars = key.length + html.length;
  if (entryChars > MAX_HIGHLIGHT_CACHE_TOTAL_CHARS) return;

  const existing = highlightHtmlCache.get(key);
  if (existing !== undefined) {
    highlightHtmlCacheChars -= existing.chars;
    highlightHtmlCache.delete(key);
  }
  while (
    highlightHtmlCache.size >= MAX_HIGHLIGHT_CACHE ||
    (highlightHtmlCache.size > 0 &&
      highlightHtmlCacheChars + entryChars > MAX_HIGHLIGHT_CACHE_TOTAL_CHARS)
  ) {
    const oldestKey = highlightHtmlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = highlightHtmlCache.get(oldestKey);
    if (oldest) highlightHtmlCacheChars -= oldest.chars;
    highlightHtmlCache.delete(oldestKey);
  }
  highlightHtmlCache.set(key, { html, chars: entryChars });
  highlightHtmlCacheChars += entryChars;
}

function renderPlainShikiHtml(code: string): string {
  const lines = code
    .split("\n")
    .map((line) => `<span class="line">${escapeHtml(line)}</span>`)
    .join("\n");
  return `<pre class="shiki"><code>${lines}</code></pre>`;
}

export function highlightCodeToHtmlSync(
  code: string,
  lang: string | undefined,
  themeMode: "dark" | "light",
  themeOverride?: string
): string | null {
  if (shouldFallbackToPlainHighlight(code)) {
    return renderPlainShikiHtml(code);
  }

  const key = buildHighlightCacheKey(code, lang, themeMode, themeOverride);
  const cached = getCachedHighlightHtml(key);
  if (cached !== null) return cached;

  const resolved = resolveBundledLang(lang);
  if (!resolved) {
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, code.length, plain);
    return plain;
  }

  const hl = cachedHighlighter;
  if (!hl || !loadedLangs.has(resolved)) return null;

  const defaultTheme: SupportedShikiTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = resolveSupportedTheme(themeOverride) ?? defaultTheme;
  if (!loadedThemes.has(targetTheme)) return null;

  try {
    const rendered = hl.codeToHtml(code, { lang: resolved, theme: targetTheme });
    setCachedHighlightHtml(key, code.length, rendered);
    return rendered;
  } catch (err) {
    console.warn("[shiki] sync highlight failed:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function getFileTypeColorClass(fileName: string): string {
  const base = String(fileName ?? "").split(/[/\\]/).pop() ?? "";
  const ext = base.includes(".") ? base.split(".").pop()?.toLowerCase() ?? "" : "";
  switch (ext) {
    case "html":
    case "htm":
      return "text-orange-400";
    case "css":
    case "scss":
    case "less":
      return "text-sky-400";
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "text-blue-400";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "text-amber-400";
    case "json":
    case "jsonc":
    case "json5":
    case "yaml":
    case "yml":
    case "toml":
      return "text-yellow-400";
    case "md":
    case "mdx":
      return "text-emerald-400";
    case "rs":
      return "text-orange-500";
    case "py":
      return "text-teal-400";
    case "sh":
    case "bash":
    case "zsh":
    case "ps1":
      return "text-green-400";
    case "svg":
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "ico":
      return "text-purple-400";
    default:
      return "text-[var(--text-muted)]";
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export async function highlightCodeToHtml(
  code: string,
  lang: string | undefined,
  themeMode: "dark" | "light",
  themeOverride?: string
): Promise<string> {
  const syncHtml = highlightCodeToHtmlSync(code, lang, themeMode, themeOverride);
  if (syncHtml !== null) return syncHtml;

  const key = buildHighlightCacheKey(code, lang, themeMode, themeOverride);
  const defaultTheme: SupportedShikiTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = resolveSupportedTheme(themeOverride) ?? defaultTheme;
  const resolved = resolveBundledLang(lang);
  if (!resolved) {
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, code.length, plain);
    return plain;
  }

  try {
    const hl = await getShiki();
    try {
      await ensureLanguageLoaded(hl, resolved);
    } catch {
      // catch-ok: 语言语法包加载失败时回退纯文本高亮 HTML
      const plain = renderPlainShikiHtml(code);
      setCachedHighlightHtml(key, code.length, plain);
      return plain;
    }
    const themeReady = await ensureThemeLoaded(hl, targetTheme);
    const activeTheme: SupportedShikiTheme = themeReady ? targetTheme : defaultTheme;
    const rendered = hl.codeToHtml(code, { lang: resolved, theme: activeTheme });
    setCachedHighlightHtml(key, code.length, rendered);
    return rendered;
  } catch {
    // catch-ok: 高亮器异常时降级返回安全转义的纯文本 HTML
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, code.length, plain);
    return plain;
  }
}
