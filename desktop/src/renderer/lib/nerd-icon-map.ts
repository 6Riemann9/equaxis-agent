export type NerdFileIconKind =
  | "typescript"
  | "react"
  | "javascript"
  | "rust"
  | "python"
  | "html"
  | "css"
  | "json"
  | "markdown"
  | "config"
  | "shell"
  | "git"
  | "docker"
  | "database"
  | "image"
  | "lock"
  | "package"
  | "file";

export type NerdToolIconKind =
  | "terminal"
  | "read"
  | "edit"
  | "search"
  | "git"
  | "web"
  | "mcp"
  | "spark";

export interface NerdFileIconMeta {
  kind: NerdFileIconKind;
  colorClass: string;
}

const EXACT_NAME_MAP: Record<string, NerdFileIconMeta> = {
  "package.json": { kind: "package", colorClass: "text-emerald-600 dark:text-emerald-400" },
  "package-lock.json": { kind: "lock", colorClass: "text-amber-600 dark:text-amber-400" },
  "pnpm-lock.yaml": { kind: "lock", colorClass: "text-amber-600 dark:text-amber-400" },
  "yarn.lock": { kind: "lock", colorClass: "text-sky-600 dark:text-sky-400" },
  "bun.lockb": { kind: "lock", colorClass: "text-amber-600 dark:text-amber-300" },
  "cargo.toml": { kind: "package", colorClass: "text-orange-600 dark:text-orange-400" },
  "cargo.lock": { kind: "lock", colorClass: "text-orange-600/85 dark:text-orange-300" },
  dockerfile: { kind: "docker", colorClass: "text-sky-600 dark:text-sky-400" },
  ".gitignore": { kind: "git", colorClass: "text-rose-600 dark:text-rose-400" },
  ".gitattributes": { kind: "git", colorClass: "text-rose-600 dark:text-rose-400" },
  ".gitmodules": { kind: "git", colorClass: "text-rose-600 dark:text-rose-400" },
  "tsconfig.json": { kind: "config", colorClass: "text-sky-600 dark:text-sky-400" },
  "vite.config.ts": { kind: "config", colorClass: "text-amber-600 dark:text-amber-300" },
  "playwright.config.ts": { kind: "config", colorClass: "text-emerald-600 dark:text-emerald-400" }
};

const EXT_MAP: Record<string, NerdFileIconMeta> = {
  ts: { kind: "typescript", colorClass: "text-sky-600 dark:text-sky-400" },
  mts: { kind: "typescript", colorClass: "text-sky-600 dark:text-sky-400" },
  cts: { kind: "typescript", colorClass: "text-sky-600 dark:text-sky-400" },
  tsx: { kind: "react", colorClass: "text-cyan-600 dark:text-cyan-300" },
  jsx: { kind: "react", colorClass: "text-cyan-600 dark:text-cyan-300" },
  js: { kind: "javascript", colorClass: "text-amber-600 dark:text-amber-300" },
  mjs: { kind: "javascript", colorClass: "text-amber-600 dark:text-amber-300" },
  cjs: { kind: "javascript", colorClass: "text-amber-600 dark:text-amber-300" },
  rs: { kind: "rust", colorClass: "text-orange-600 dark:text-orange-400" },
  py: { kind: "python", colorClass: "text-amber-600 dark:text-amber-300" },
  pyi: { kind: "python", colorClass: "text-amber-600 dark:text-amber-300" },
  html: { kind: "html", colorClass: "text-orange-600 dark:text-orange-400" },
  htm: { kind: "html", colorClass: "text-orange-600 dark:text-orange-400" },
  css: { kind: "css", colorClass: "text-indigo-600 dark:text-indigo-300" },
  scss: { kind: "css", colorClass: "text-pink-600 dark:text-pink-400" },
  less: { kind: "css", colorClass: "text-indigo-600 dark:text-indigo-300" },
  json: { kind: "json", colorClass: "text-amber-600 dark:text-amber-300" },
  jsonc: { kind: "json", colorClass: "text-amber-600 dark:text-amber-300" },
  jsonl: { kind: "json", colorClass: "text-amber-600 dark:text-amber-300" },
  md: { kind: "markdown", colorClass: "text-teal-700 dark:text-teal-300" },
  mdx: { kind: "markdown", colorClass: "text-teal-700 dark:text-teal-300" },
  csv: { kind: "database", colorClass: "text-emerald-600 dark:text-emerald-400" },
  tsv: { kind: "database", colorClass: "text-emerald-600 dark:text-emerald-400" },
  xlsx: { kind: "database", colorClass: "text-emerald-600 dark:text-emerald-400" },
  docx: { kind: "markdown", colorClass: "text-sky-600 dark:text-sky-400" },
  pptx: { kind: "markdown", colorClass: "text-orange-600 dark:text-orange-400" },
  pdf: { kind: "file", colorClass: "text-rose-600 dark:text-rose-400" },
  toml: { kind: "config", colorClass: "text-slate-600 dark:text-slate-300" },
  yaml: { kind: "config", colorClass: "text-rose-600 dark:text-rose-300" },
  yml: { kind: "config", colorClass: "text-rose-600 dark:text-rose-300" },
  ini: { kind: "config", colorClass: "text-slate-500 dark:text-slate-400" },
  conf: { kind: "config", colorClass: "text-slate-500 dark:text-slate-400" },
  sh: { kind: "shell", colorClass: "text-emerald-600 dark:text-emerald-400" },
  bash: { kind: "shell", colorClass: "text-emerald-600 dark:text-emerald-400" },
  zsh: { kind: "shell", colorClass: "text-emerald-600 dark:text-emerald-400" },
  ps1: { kind: "shell", colorClass: "text-sky-600 dark:text-sky-400" },
  cmd: { kind: "shell", colorClass: "text-emerald-600 dark:text-emerald-400" },
  bat: { kind: "shell", colorClass: "text-emerald-600 dark:text-emerald-400" },
  sql: { kind: "database", colorClass: "text-violet-600 dark:text-violet-300" },
  db: { kind: "database", colorClass: "text-violet-600 dark:text-violet-300" },
  sqlite: { kind: "database", colorClass: "text-violet-600 dark:text-violet-300" },
  svg: { kind: "image", colorClass: "text-amber-600 dark:text-amber-300" },
  png: { kind: "image", colorClass: "text-emerald-600 dark:text-emerald-300" },
  jpg: { kind: "image", colorClass: "text-emerald-600 dark:text-emerald-300" },
  jpeg: { kind: "image", colorClass: "text-emerald-600 dark:text-emerald-300" },
  webp: { kind: "image", colorClass: "text-emerald-600 dark:text-emerald-300" },
  ico: { kind: "image", colorClass: "text-amber-600 dark:text-amber-300" },
  lock: { kind: "lock", colorClass: "text-amber-600/80 dark:text-amber-300/80" }
};

/**
 * 将文件路径解析为 Nerd 风格矢量图标类别与双主题协调配色。
 */
export function resolveFileIconMeta(filePath: string): NerdFileIconMeta {
  const clean = filePath.replace(/\\/g, "/").trim();
  const baseName = (clean.split("/").pop() ?? clean).toLowerCase();

  if (baseName in EXACT_NAME_MAP) {
    return EXACT_NAME_MAP[baseName];
  }
  if (baseName.startsWith("dockerfile.") || baseName === "compose.yml" || baseName === "docker-compose.yml") {
    return { kind: "docker", colorClass: "text-sky-600 dark:text-sky-400" };
  }
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return { kind: "config", colorClass: "text-amber-600 dark:text-amber-300" };
  }
  if (baseName.endsWith(".d.ts")) {
    return { kind: "typescript", colorClass: "text-sky-500 dark:text-sky-300" };
  }

  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const ext = baseName.slice(dotIdx + 1);
    if (ext in EXT_MAP) {
      return EXT_MAP[ext];
    }
  }

  return { kind: "file", colorClass: "text-[var(--text-muted)]" };
}

/**
 * 为工程常见目录提供柔和温润的图标语义色调。
 */
export function resolveFolderIconTone(folderName: string): string {
  const lower = folderName.trim().toLowerCase();
  if (lower === "src" || lower === "app" || lower === "lib") {
    return "text-[var(--accent-primary)]";
  }
  if (lower === "tests" || lower === "test" || lower === "__tests__") {
    return "text-emerald-600 dark:text-emerald-400";
  }
  if (lower === "crates" || lower === "rust" || lower === "native") {
    return "text-orange-600 dark:text-orange-400";
  }
  if (lower === ".github" || lower === ".equaxis" || lower === ".pi" || lower === "scripts") {
    return "text-sky-600 dark:text-sky-400";
  }
  if (lower === "docs" || lower === "assets") {
    return "text-amber-600 dark:text-amber-300";
  }
  return "text-[var(--accent-primary)]/85";
}

/**
 * 按工具名称解析 Nerd 矢量工具图标类型，替代全站千篇一律的扳手图标。
 */
export function resolveToolIconKind(toolName: string): NerdToolIconKind {
  const name = toolName.trim().toLowerCase();
  if (!name) return "spark";
  if (
    name === "bash" ||
    name === "sh" ||
    name === "shell" ||
    name.includes("exec") ||
    name.includes("command") ||
    name.includes("terminal") ||
    name.includes("pty")
  ) {
    return "terminal";
  }
  if (name.startsWith("git") || name.includes("diff") || name.includes("worktree")) {
    return "git";
  }
  if (
    name === "read" ||
    name.includes("read_file") ||
    name.includes("view") ||
    name.includes("inspect") ||
    name.includes("cat") ||
    name === "notes_vault"
  ) {
    return "read";
  }
  if (
    name === "edit" ||
    name === "write" ||
    name.includes("write_file") ||
    name.includes("edit_file") ||
    name.includes("patch") ||
    name.includes("replace") ||
    name === "file_organizer"
  ) {
    return "edit";
  }
  if (
    name.includes("grep") ||
    name.includes("glob") ||
    name.includes("find") ||
    name.includes("search") ||
    name.includes("query") ||
    name.includes("list")
  ) {
    return "search";
  }
  if (
    name.includes("web") ||
    name.includes("fetch") ||
    name.includes("browser") ||
    name.includes("http") ||
    name === "mail_connector" ||
    name === "watcher_manage" ||
    name === "app_connector" ||
    name === "consumer_app_handoff" ||
    name === "mail_accounts"
  ) {
    return "web";
  }
  if (name.startsWith("mcp")) {
    return "mcp";
  }
  return "spark";
}
