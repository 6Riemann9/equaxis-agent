/**
 * 供 @pierre/diffs 使用的精简 Shiki 语言注册表（纯按需懒加载，复用既有 Shiki 语言分包）。
 * 避免 Vite 扫描全量 `shiki/langs` 产生 200+ 个冗余语言 chunk。
 */

type LangLoader = () => Promise<{ default: unknown }>;

const jsLoader: LangLoader = () => import("shiki/langs/javascript.mjs");
const tsLoader: LangLoader = () => import("shiki/langs/typescript.mjs");
const jsxLoader: LangLoader = () => import("shiki/langs/jsx.mjs");
const tsxLoader: LangLoader = () => import("shiki/langs/tsx.mjs");
const jsonLoader: LangLoader = () => import("shiki/langs/json.mjs");
const cssLoader: LangLoader = () => import("shiki/langs/css.mjs");
const htmlLoader: LangLoader = () => import("shiki/langs/html.mjs");
const mdLoader: LangLoader = () => import("shiki/langs/markdown.mjs");
const pyLoader: LangLoader = () => import("shiki/langs/python.mjs");
const rustLoader: LangLoader = () => import("shiki/langs/rust.mjs");
const cLoader: LangLoader = () => import("shiki/langs/c.mjs");
const cppLoader: LangLoader = () => import("shiki/langs/cpp.mjs");
const javaLoader: LangLoader = () => import("shiki/langs/java.mjs");
const goLoader: LangLoader = () => import("shiki/langs/go.mjs");
const sqlLoader: LangLoader = () => import("shiki/langs/sql.mjs");
const yamlLoader: LangLoader = () => import("shiki/langs/yaml.mjs");
const tomlLoader: LangLoader = () => import("shiki/langs/toml.mjs");
const bashLoader: LangLoader = () => import("shiki/langs/bash.mjs");
const psLoader: LangLoader = () => import("shiki/langs/powershell.mjs");
const diffLoader: LangLoader = () => import("shiki/langs/diff.mjs");

export const bundledLanguages: Record<string, LangLoader> = {
  javascript: jsLoader,
  js: jsLoader,
  mjs: jsLoader,
  cjs: jsLoader,
  typescript: tsLoader,
  ts: tsLoader,
  mts: tsLoader,
  cts: tsLoader,
  jsx: jsxLoader,
  tsx: tsxLoader,
  json: jsonLoader,
  jsonc: jsonLoader,
  css: cssLoader,
  scss: cssLoader,
  less: cssLoader,
  html: htmlLoader,
  xml: htmlLoader,
  svg: htmlLoader,
  vue: htmlLoader,
  svelte: htmlLoader,
  markdown: mdLoader,
  md: mdLoader,
  mdx: mdLoader,
  python: pyLoader,
  py: pyLoader,
  rust: rustLoader,
  rs: rustLoader,
  c: cLoader,
  cpp: cppLoader,
  "c++": cppLoader,
  cc: cppLoader,
  cxx: cppLoader,
  hpp: cppLoader,
  java: javaLoader,
  go: goLoader,
  sql: sqlLoader,
  yaml: yamlLoader,
  yml: yamlLoader,
  toml: tomlLoader,
  bash: bashLoader,
  sh: bashLoader,
  shell: bashLoader,
  shellscript: bashLoader,
  zsh: bashLoader,
  powershell: psLoader,
  ps1: psLoader,
  diff: diffLoader
};
