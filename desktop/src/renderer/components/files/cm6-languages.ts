/**
 * CodeMirror 6 语言扩展按需懒加载映射。
 * 依据文件扩展名动态导入 `@codemirror/lang-*`，不支持的扩展名平滑回退纯文本模式。
 */

import type { Extension } from "@codemirror/state";

export type Cm6LanguageKey =
  | "javascript"
  | "jsx"
  | "typescript"
  | "tsx"
  | "json"
  | "css"
  | "html"
  | "markdown"
  | "python"
  | "rust"
  | "cpp"
  | "java"
  | "go"
  | "sql"
  | "yaml"
  | "xml";

const EXT_TO_LANG: Record<string, Cm6LanguageKey> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  htm: "html",
  vue: "html",
  svelte: "html",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  py: "python",
  pyw: "python",
  rs: "rust",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  java: "java",
  go: "go",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  csproj: "xml"
};

/** 依据文件路径解析 CodeMirror 6 语言键；未知后缀返回 null（走纯文本回退）。 */
export function resolveCm6LanguageKey(filePath: string | null | undefined): Cm6LanguageKey | null {
  const raw = String(filePath ?? "").trim();
  if (!raw) return null;
  const base = raw.split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? null;
}

const LOADERS: Record<Cm6LanguageKey, () => Promise<Extension>> = {
  javascript: async () => (await import("@codemirror/lang-javascript")).javascript(),
  jsx: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  typescript: async () =>
    (await import("@codemirror/lang-javascript")).javascript({ typescript: true }),
  tsx: async () =>
    (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  json: async () => (await import("@codemirror/lang-json")).json(),
  css: async () => (await import("@codemirror/lang-css")).css(),
  html: async () => (await import("@codemirror/lang-html")).html(),
  markdown: async () => (await import("@codemirror/lang-markdown")).markdown(),
  python: async () => (await import("@codemirror/lang-python")).python(),
  rust: async () => (await import("@codemirror/lang-rust")).rust(),
  cpp: async () => (await import("@codemirror/lang-cpp")).cpp(),
  java: async () => (await import("@codemirror/lang-java")).java(),
  go: async () => (await import("@codemirror/lang-go")).go(),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  yaml: async () => (await import("@codemirror/lang-yaml")).yaml(),
  xml: async () => (await import("@codemirror/lang-xml")).xml()
};

const LOADED_CACHE = new Map<Cm6LanguageKey, Extension>();

/** 按需加载对应路径的 CodeMirror 6 语言扩展；未知类型或加载异常安全回退空数组。 */
export async function loadCm6LanguageExtension(
  filePath: string | null | undefined
): Promise<Extension> {
  const key = resolveCm6LanguageKey(filePath);
  if (!key) return [];
  const cached = LOADED_CACHE.get(key);
  if (cached) return cached;
  try {
    const ext = await LOADERS[key]();
    LOADED_CACHE.set(key, ext);
    return ext;
  } catch {
    // catch-ok: 语言包异步加载失败时安全降级为纯文本编辑
    return [];
  }
}
