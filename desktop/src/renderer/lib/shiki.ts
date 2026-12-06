import type { BundledLanguage, BundledTheme, Highlighter } from "shiki/bundle/web";

const EXT_TO_LANG: Record<string, BundledLanguage> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "mjs",
  cjs: "cjs",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  json5: "json5",
  md: "markdown",
  mdx: "mdx",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yml",
  py: "python",
  sh: "bash",
  bash: "bash",
  zsh: "zsh",
  sql: "sql",
  graphql: "graphql",
  gql: "gql",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  java: "java",
  php: "php",
  svelte: "svelte",
  vue: "vue",
  astro: "astro"
};

const CORE_LANGS: BundledLanguage[] = [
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

let highlighterPromise: Promise<Highlighter> | null = null;
let cachedHighlighter: Highlighter | null = null;
const loadedLangs = new Set<string>(CORE_LANGS);
const loadedThemes = new Set<string>(["github-dark-default", "github-light-default"]);
const pendingLangLoads = new Map<string, Promise<void>>();
const pendingThemeLoads = new Map<string, Promise<void>>();

async function getShiki(): Promise<Highlighter> {
  if (!highlighterPromise) {
    // 惰性按需加载 shiki/bundle/web，避免首屏入口主包静态打入 Shiki 引擎与语言注册表
    highlighterPromise = import("shiki/bundle/web")
      .then(({ createHighlighter }) =>
        createHighlighter({
          themes: ["github-dark-default", "github-light-default"],
          langs: CORE_LANGS
        })
      )
      .then((hl) => {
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

async function ensureLanguageLoaded(hl: Highlighter, lang: BundledLanguage): Promise<void> {
  if (loadedLangs.has(lang)) return;
  let pending = pendingLangLoads.get(lang);
  if (!pending) {
    pending = hl
      .loadLanguage(lang)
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

async function ensureThemeLoaded(hl: Highlighter, theme: BundledTheme): Promise<boolean> {
  if (loadedThemes.has(theme)) return true;
  let pending = pendingThemeLoads.get(theme);
  if (!pending) {
    pending = hl
      .loadTheme(theme)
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
    // 自定义主题加载失败时回退默认内置主题
    return false;
  }
}

export function inferLanguageFromPath(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0];
  const base = clean.split(/[/\\]/).pop() ?? "";
  const ext = base.includes(".") ? base.split(".").pop()?.toLowerCase() ?? "" : "";
  if (ext in EXT_TO_LANG) return EXT_TO_LANG[ext];
  if (ext === "rs") return "rust";
  if (ext === "toml") return "toml";
  if (ext === "ps1") return "powershell";
  return ext || "text";
}

function resolveBundledLang(lang?: string): BundledLanguage | null {
  if (!lang) return null;
  const lower = lang.trim().toLowerCase();
  const coreAliases: Record<string, BundledLanguage> = {
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    typescript: "typescript",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    javascript: "javascript",
    py: "python",
    python: "python",
    sh: "bash",
    shell: "bash",
    bash: "bash",
    md: "markdown",
    markdown: "markdown",
    yml: "yaml",
    yaml: "yaml",
    htm: "html",
    html: "html",
    css: "css",
    json: "json",
    tsx: "tsx",
    jsx: "jsx",
    sql: "sql"
  };
  if (lower in coreAliases) return coreAliases[lower];
  if (lower in EXT_TO_LANG) return EXT_TO_LANG[lower];
  if ((CORE_LANGS as string[]).includes(lower)) return lower as BundledLanguage;
  const aliases: Record<string, BundledLanguage> = {
    zsh: "zsh",
    scss: "scss",
    c: "c",
    cpp: "cpp",
    "c++": "cpp",
    java: "java",
    vue: "vue",
    svelte: "svelte",
    svg: "xml",
    xml: "xml"
  };
  return aliases[lower] ?? null;
}

export async function ensureHighlighterReady(
  lang: string | undefined,
  themeMode: "dark" | "light",
  themeOverride?: string
): Promise<boolean> {
  const defaultTheme: BundledTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = (themeOverride?.trim() || defaultTheme) as BundledTheme;
  const resolved = resolveBundledLang(lang);
  if (!resolved) return false;

  try {
    const hl = await getShiki();
    await ensureLanguageLoaded(hl, resolved);
    await ensureThemeLoaded(hl, targetTheme);
    return true;
  } catch {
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
  const lines = code.split("\n").map((line) => `<span class="line">${escapeHtml(line)}</span>`).join("\n");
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

  const defaultTheme: BundledTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = (themeOverride?.trim() || defaultTheme) as BundledTheme;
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
  const defaultTheme: BundledTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = (themeOverride?.trim() || defaultTheme) as BundledTheme;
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
      const plain = renderPlainShikiHtml(code);
      setCachedHighlightHtml(key, plain);
      return plain;
    }
    const themeReady = await ensureThemeLoaded(hl, targetTheme);
    const activeTheme: BundledTheme = themeReady ? targetTheme : defaultTheme;
    const rendered = hl.codeToHtml(code, { lang: resolved, theme: activeTheme });
    setCachedHighlightHtml(key, rendered);
    return rendered;
  } catch {
    const plain = renderPlainShikiHtml(code);
    setCachedHighlightHtml(key, plain);
    return plain;
  }
}
