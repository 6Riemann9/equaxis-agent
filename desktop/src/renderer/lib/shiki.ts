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
const highlightHtmlCache = new Map<string, string>();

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
  return cached;
}

function setCachedHighlightHtml(key: string, html: string): void {
  if (highlightHtmlCache.has(key)) highlightHtmlCache.delete(key);
  else if (highlightHtmlCache.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightHtmlCache.keys().next().value;
    if (oldest !== undefined) highlightHtmlCache.delete(oldest);
  }
  highlightHtmlCache.set(key, html);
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
  const key = buildHighlightCacheKey(code, lang, themeMode, themeOverride);
  const cached = getCachedHighlightHtml(key);
  if (cached !== null) return cached;

  const resolved = resolveBundledLang(lang);
  if (!resolved) {
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, plain);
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
    setCachedHighlightHtml(key, rendered);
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
    setCachedHighlightHtml(key, plain);
    return plain;
  }

  try {
    const hl = await getShiki();
    try {
      await ensureLanguageLoaded(hl, resolved);
    } catch {
      // catch-ok: 语言语法包加载失败时回退纯文本高亮 HTML
      const plain = renderPlainShikiHtml(code);
      setCachedHighlightHtml(key, plain);
      return plain;
    }
    const themeReady = await ensureThemeLoaded(hl, targetTheme);
    const activeTheme: SupportedShikiTheme = themeReady ? targetTheme : defaultTheme;
    const rendered = hl.codeToHtml(code, { lang: resolved, theme: activeTheme });
    setCachedHighlightHtml(key, rendered);
    return rendered;
  } catch {
    // catch-ok: 高亮器异常时降级返回安全转义的纯文本 HTML
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, plain);
    return plain;
  }
}
