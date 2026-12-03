import { createHighlighter, type BundledLanguage, type BundledTheme, type Highlighter } from "shiki/bundle/web";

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
const loadedLangs = new Set<string>(CORE_LANGS);
const loadedThemes = new Set<string>(["github-dark-default", "github-light-default"]);

async function getShiki(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: ["github-dark-default", "github-light-default"],
      langs: CORE_LANGS
    });
  }
  return highlighterPromise;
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
  if (lower in EXT_TO_LANG) return EXT_TO_LANG[lower];
  if ((CORE_LANGS as string[]).includes(lower)) return lower as BundledLanguage;
  const aliases: Record<string, BundledLanguage> = {
    typescript: "typescript",
    javascript: "javascript",
    python: "python",
    shell: "bash",
    sh: "bash",
    bash: "bash",
    zsh: "zsh",
    markdown: "markdown",
    md: "markdown",
    yml: "yml",
    yaml: "yaml",
    json: "json",
    html: "html",
    css: "css",
    scss: "scss",
    sql: "sql",
    c: "c",
    cpp: "cpp",
    "c++": "cpp",
    java: "java",
    vue: "vue",
    svelte: "svelte"
  };
  return aliases[lower] ?? null;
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
  const defaultTheme: BundledTheme =
    themeMode === "dark" ? "github-dark-default" : "github-light-default";
  const targetTheme = (themeOverride?.trim() || defaultTheme) as BundledTheme;
  const resolved = resolveBundledLang(lang);
  if (!resolved) {
    const lines = code.split("\n").map((line) => `<span class="line">${escapeHtml(line)}</span>`).join("\n");
    return `<pre class="shiki"><code>${lines}</code></pre>`;
  }

  try {
    const hl = await getShiki();
    if (!loadedLangs.has(resolved)) {
      try {
        await hl.loadLanguage(resolved);
        loadedLangs.add(resolved);
      } catch {
        const lines = code.split("\n").map((line) => `<span class="line">${escapeHtml(line)}</span>`).join("\n");
        return `<pre class="shiki"><code>${lines}</code></pre>`;
      }
    }
    let activeTheme: BundledTheme = targetTheme;
    if (!loadedThemes.has(activeTheme)) {
      try {
        await hl.loadTheme(activeTheme);
        loadedThemes.add(activeTheme);
      } catch {
        activeTheme = defaultTheme;
      }
    }
    return hl.codeToHtml(code, {
      lang: resolved,
      theme: activeTheme
    });
  } catch {
    const lines = code.split("\n").map((line) => `<span class="line">${escapeHtml(line)}</span>`).join("\n");
    return `<pre class="shiki"><code>${lines}</code></pre>`;
  }
}
