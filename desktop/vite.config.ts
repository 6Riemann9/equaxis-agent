import { resolve, dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { MESSAGES } from "./src/renderer/lib/locales";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Each translation key occurs in both dictionaries. Emit it once with shared
 * namespace prefix deduplication, keeping the synchronous API and exact key order. */
function compactTranslations(): Plugin {
  return {
    name: "equaxis-translations",
    apply: (config, env) => env.command === "build" && !config.build?.watch,
    enforce: "pre",
    transform(_source, id) {
      if (!id.replace(/\\/g, "/").endsWith("/src/renderer/lib/locales/index.ts")) return null;
      const keys = Object.keys(MESSAGES.zh) as Array<keyof typeof MESSAGES.zh>;
      const enKeys = Object.keys(MESSAGES.en);
      // Preserve enumeration order if a future locale uses a different order.
      if (keys.length !== enKeys.length || keys.some((key, i) => enKeys[i] !== key)) return null;
      const SEP = "\u001f";
      const canUsePackedString = keys.every(
        (key) => !key.includes(SEP) && !MESSAGES.zh[key].includes(SEP) && !MESSAGES.en[key].includes(SEP)
      );
      if (canUsePackedString) {
        const prefixCounts = new Map<string, number>();
        for (const key of keys) {
          const dot = key.lastIndexOf(".");
          if (dot > 0) {
            const prefix = key.slice(0, dot + 1);
            prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
          }
        }
        const prefixes: string[] = [];
        const prefixIndex = new Map<string, number>();
        for (const [prefix, count] of prefixCounts) {
          if (count >= 2 && prefix.length >= 4) {
            prefixIndex.set(prefix, prefixes.length);
            prefixes.push(prefix);
          }
        }
        const cells: string[] = [];
        for (const key of keys) {
          const dot = key.lastIndexOf(".");
          const prefix = dot > 0 ? key.slice(0, dot + 1) : "";
          const idx = prefix ? prefixIndex.get(prefix) : undefined;
          const packedKey = idx !== undefined ? `${idx.toString(36)}:${key.slice(dot + 1)}` : `:${key}`;
          cells.push(packedKey, MESSAGES.zh[key], MESSAGES.en[key]);
        }
        return {
          code: `
            function createMessages() {
              const p = ${JSON.stringify(prefixes.join(SEP))}.split(${JSON.stringify(SEP)});
              const r = ${JSON.stringify(cells.join(SEP))}.split(${JSON.stringify(SEP)});
              const zh = {}, en = {};
              for (let i = 0; i < r.length; i += 3) {
                const k = r[i];
                const c = k.indexOf(":");
                const key = c > 0 ? p[parseInt(k.slice(0, c), 36)] + k.slice(c + 1) : k.slice(1);
                zh[key] = r[i + 1];
                en[key] = r[i + 2];
              }
              return { zh, en };
            }
            export const MESSAGES = createMessages();
            export const { zh: zhMessages, en: enMessages } = MESSAGES;
            export * from "./zh";
            export * from "./en";
          `,
          map: null
        };
      }
      const rows = keys.flatMap((key) => [key, MESSAGES.zh[key], MESSAGES.en[key]]);
      return {
        code: `
          function createMessages() {
            const rows = ${JSON.stringify(rows)};
            const zh = {}, en = {};
            for (let i = 0; i < rows.length; i += 3) {
              const key = rows[i];
              zh[key] = rows[i + 1];
              en[key] = rows[i + 2];
            }
            return { zh, en };
          }
          export const MESSAGES = createMessages();
          export const { zh: zhMessages, en: enMessages } = MESSAGES;
          export * from "./zh";
          export * from "./en";
        `,
        map: null
      };
    }
  };
}

/** Keep Shiki's exact grammar and dependency list. Only inflate these large,
 * repetitive TextMate patterns on the first C++ highlight, including file://. */
function compressCppGrammars(): Plugin {
  return {
    name: "equaxis-cpp-grammar",
    apply: "build",
    enforce: "pre",
    transform(source, id) {
      if (!/\/@shikijs\/langs\/dist\/cpp(?:-macro)?\.mjs$/.test(id.replace(/\\/g, "/"))) return null;
      // If Shiki changes its data format leave it untouched. The bundle size
      // test will flag a regression without compromising grammar semantics.
      const match = /const lang = Object\.freeze\(JSON\.parse\(("(?:[^"\\]|\\.)*")\)\)/.exec(source);
      if (!match) return null;
      const raw: string = JSON.parse(match[1]);
      const payload = gzipSync(raw, { level: 9 }).toString("base64");
      const inflate = `
        const bytes = Uint8Array.from(atob("${payload}"), c => c.charCodeAt(0));
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        const lang = Object.freeze(await new Response(stream).json());
      `;
      return { code: source.replace(match[0], inflate), map: null };
    }
  };
}

/**
 * 约束 @pierre/diffs 仅使用纯 JS 正则 Shiki 引擎（shiki-js）与精选语言子集：
 * - 阻断对 WASM Oniguruma 引擎的任何静态/动态打包，保证产物零 WASM；
 * - 主线程将 @pierre/diffs 的全量语言表重定向至精选语言子集（复用既有 Shiki 分包），
 *   Worker 线程直接桩化为空表（语言统一由主线程预解析后通过 resolvedLanguages 传入）；
 * - 将未使用的外部主题目录桩化为空表，仅使用 Equaxis 注册的三套品牌主题。
 */
function pierreJsEngineOnly(opts: { isWorker?: boolean } = {}): Plugin {
  const BLOCKED_ONIG_ID = "\0equaxis-blocked-onig-engine";
  const EMPTY_THEMES_ID = "\0equaxis-pierre-empty-themes";
  const EMPTY_LANGS_ID = "\0equaxis-pierre-empty-langs";
  const BLOCKED_HIGHLIGHTS_ID = "\0equaxis-blocked-pierre-highlights";
  const pierreLangsPath = resolve(__dirname, "src/renderer/lib/pierre-shiki-langs.ts");

  return {
    name: opts.isWorker ? "equaxis-pierre-js-only-worker" : "equaxis-pierre-js-only",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "shiki/wasm" || source === "shiki/engine/oniguruma") {
        return BLOCKED_ONIG_ID;
      }
      if (source === "@pierre/highlights" || source.startsWith("@pierre/highlights/")) {
        return BLOCKED_HIGHLIGHTS_ID;
      }
      const normImporter = importer ? importer.replace(/\\/g, "/") : "";
      const fromPierre = normImporter.includes("/node_modules/@pierre/");
      if (fromPierre && source === "shiki/langs") {
        return opts.isWorker ? EMPTY_LANGS_ID : pierreLangsPath;
      }
      if (
        fromPierre &&
        (source === "@pierre/theming/themes" || source === "shiki/themes")
      ) {
        return EMPTY_THEMES_ID;
      }
      return null;
    },
    load(id) {
      if (id === BLOCKED_ONIG_ID) {
        return `
          export function createOnigurumaEngine() {
            throw new Error("Oniguruma WASM engine is disabled in Equaxis Desktop; use shiki-js");
          }
          export default {};
        `;
      }
      if (id === BLOCKED_HIGHLIGHTS_ID) {
        return `
          export class LiveTokenizer {}
          export function codeToTokens() {
            throw new Error("Highlights backend is disabled in Equaxis Desktop; use shiki-js");
          }
          export function isSupportedLanguage() { return false; }
          export function registerLanguages() {}
          export const themes = {};
          export default {};
        `;
      }
      if (id === EMPTY_THEMES_ID) {
        return `export const themes = {}; export const bundledThemes = {}; export default {};`;
      }
      if (id === EMPTY_LANGS_ID) {
        return `export const bundledLanguages = {}; export default {};`;
      }
      return null;
    }
  };
}

const LUCIDE_BARREL_SUFFIX = "/node_modules/lucide-react/dist/esm/lucide-react.js";
const LUCIDE_ICONS_INDEX_SUFFIX = "/node_modules/lucide-react/dist/esm/icons/index.js";
const LUCIDE_ICONS_DIR = "/node_modules/lucide-react/dist/esm/icons/";

interface EstreeNameLike {
  type?: string;
  name?: string;
  value?: unknown;
}

interface EstreeModuleStmt {
  type?: string;
  source?: { value?: unknown } | null;
  specifiers?: Array<{
    type?: string;
    imported?: EstreeNameLike | null;
    exported?: EstreeNameLike | null;
    local?: EstreeNameLike | null;
  }>;
}

function readAstName(node: EstreeNameLike | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function isLucideBarrelSpecifier(specifier: unknown): boolean {
  return (
    specifier === "lucide-react" ||
    specifier === "lucide-react/dist/esm/lucide-react.js" ||
    specifier === "lucide-react/dist/esm/lucide-react"
  );
}

/**
 * 基于 Rollup 解析后的模块 AST 追踪首屏入口静态可达的 lucide-react 图标子集：
 * - 首屏必需的少量图标与轻量运行时（createLucideIcon 等）归入 vendor（不新增 chunk 计数、无循环依赖）；
 * - 其余仅被懒加载视图/设置页使用的图标归入独立惰性 chunk `vendor-icons`，避免被首屏 modulepreload；
 * - 若遇到命名空间导入、导出 `icons` 全表或无法识别的 barrel 导出，则保守回退为全部归入 `vendor-icons`。
 */
function createLucideIconSplitter() {
  let barrelId: string | null = null;
  const barrelExports = new Map<string, string>();
  const moduleLucideImports = new Map<string, Set<string> | "ALL">();
  const eagerLucideIds = new Set<string>();
  let allEager = false;
  let computed = false;

  const plugin: Plugin = {
    name: "equaxis-lucide-icon-split",
    apply: (config, env) => env.command === "build" && !config.build?.watch,
    buildStart() {
      barrelId = null;
      barrelExports.clear();
      moduleLucideImports.clear();
      eagerLucideIds.clear();
      allEager = false;
      computed = false;
    },
    moduleParsed(info) {
      const normalized = info.id.split("?", 1)[0].replace(/\\/g, "/");
      const body = (info.ast as { body?: EstreeModuleStmt[] } | null | undefined)?.body;
      if (normalized.endsWith(LUCIDE_BARREL_SUFFIX)) {
        barrelId = info.id;
        barrelExports.clear();
        if (!body) return;
        for (const stmt of body) {
          if (stmt.type === "ExportAllDeclaration") {
            allEager = true;
            return;
          }
          if (stmt.type === "ExportNamedDeclaration" && typeof stmt.source?.value === "string") {
            for (const spec of stmt.specifiers ?? []) {
              const exported = readAstName(spec.exported);
              if (exported) barrelExports.set(exported, stmt.source.value);
            }
          }
        }
        return;
      }

      if (normalized.includes("/node_modules/lucide-react/")) return;
      moduleLucideImports.delete(info.id);
      if (!body) return;

      for (const stmt of body) {
        if (!isLucideBarrelSpecifier(stmt.source?.value)) continue;
        if (stmt.type === "ImportDeclaration") {
          for (const spec of stmt.specifiers ?? []) {
            const imported = readAstName(spec.imported);
            if (
              spec.type === "ImportNamespaceSpecifier" ||
              spec.type === "ImportDefaultSpecifier" ||
              imported === "icons"
            ) {
              moduleLucideImports.set(info.id, "ALL");
              return;
            }
            if (imported) {
              let set = moduleLucideImports.get(info.id);
              if (set === "ALL") return;
              if (!set) {
                set = new Set();
                moduleLucideImports.set(info.id, set);
              }
              set.add(imported);
            }
          }
        } else if (stmt.type === "ExportAllDeclaration") {
          moduleLucideImports.set(info.id, "ALL");
          return;
        } else if (stmt.type === "ExportNamedDeclaration") {
          for (const spec of stmt.specifiers ?? []) {
            const local = readAstName(spec.local);
            if (local === "icons") {
              moduleLucideImports.set(info.id, "ALL");
              return;
            }
            if (local) {
              let set = moduleLucideImports.get(info.id);
              if (set === "ALL") return;
              if (!set) {
                set = new Set();
                moduleLucideImports.set(info.id, set);
              }
              set.add(local);
            }
          }
        }
      }
    },
    buildEnd() {
      const visited = new Set<string>();
      const queue: string[] = [];
      for (const id of this.getModuleIds()) {
        if (this.getModuleInfo(id)?.isEntry) queue.push(id);
      }

      const eagerNames = new Set<string>();
      while (queue.length > 0 && !allEager) {
        const current = queue.shift()!;
        if (visited.has(current) || current === barrelId) continue;
        visited.add(current);

        const normalized = current.split("?", 1)[0].replace(/\\/g, "/");
        if (normalized.endsWith(LUCIDE_ICONS_INDEX_SUFFIX)) {
          allEager = true;
          break;
        }
        if (normalized.includes(LUCIDE_ICONS_DIR)) {
          eagerLucideIds.add(normalized);
          continue;
        }

        const imports = moduleLucideImports.get(current);
        if (imports === "ALL") {
          allEager = true;
          break;
        }
        if (imports) {
          for (const name of imports) eagerNames.add(name);
        }

        const info = this.getModuleInfo(current);
        if (!info) continue;
        for (const next of info.importedIds) {
          if (next !== barrelId && !visited.has(next)) queue.push(next);
        }
      }

      if (!allEager && eagerNames.size > 0) {
        if (!barrelId || barrelExports.size === 0) {
          allEager = true;
        } else {
          const barrelDir = posix.dirname(barrelId.split("?", 1)[0].replace(/\\/g, "/"));
          for (const name of eagerNames) {
            const rel = barrelExports.get(name);
            if (!rel) {
              allEager = true;
              break;
            }
            eagerLucideIds.add(posix.normalize(posix.join(barrelDir, rel)));
          }
        }
      }
      computed = true;
    }
  };

  function classify(normalized: string): string | undefined {
    if (allEager || !computed || eagerLucideIds.size === 0) {
      return "vendor-icons";
    }
    const clean = normalized.split("?", 1)[0];
    if (clean.endsWith(LUCIDE_BARREL_SUFFIX) || clean.endsWith(LUCIDE_ICONS_INDEX_SUFFIX)) {
      return undefined;
    }
    if (!clean.includes(LUCIDE_ICONS_DIR) || eagerLucideIds.has(clean)) {
      return "vendor";
    }
    return "vendor-icons";
  }

  return { plugin, classify };
}

const lucideIconSplitter = createLucideIconSplitter();

/** 将第三方重型依赖与 Vite 运行时辅助模块稳定拆分至独立 chunk，压降首屏入口体积 */
function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  if (normalized.endsWith(".css")) {
    return undefined;
  }

  // 合并 @pierre/diffs 的虚拟阻断桩与精简语言入口，避免产生 < 3 KB 的碎片 chunk
  if (
    normalized.includes("equaxis-blocked-") ||
    normalized.includes("equaxis-pierre-empty-") ||
    normalized.includes("/src/renderer/lib/pierre-shiki-langs.ts")
  ) {
    return "vendor-pierre-diffs";
  }

  // tts-text-splitter 与 tts-player 均为零 store 依赖且始终成对导入，合并减少一次请求与一个碎片 chunk
  if (
    normalized.endsWith("/src/renderer/lib/tts-player.ts") ||
    normalized.endsWith("/src/renderer/lib/tts-text-splitter.ts")
  ) {
    return "tts-player";
  }

  // Keep built-in synchronous translations cacheable across UI-only changes.
  if (normalized.includes("/src/renderer/lib/locales/")) return "translations";

  // 将 Vite 动态导入预加载辅助函数与 CommonJS 桥接辅助函数归入 vendor，
  // 避免被 Rollup 误归入 shiki 等惰性 chunk 导致首屏静态反向依赖 shiki
  if (
    normalized.includes("vite/preload-helper") ||
    normalized.includes("commonjsHelpers")
  ) {
    return "vendor";
  }

  if (!normalized.includes("/node_modules/")) {
    return undefined;
  }

  // @pierre/diffs 差异对比引擎（随 ChangesPane 按需加载，剔除未用后端后单包 < 450 KB）
  if (
    normalized.includes("/node_modules/@pierre/") ||
    normalized.includes("/node_modules/diff/") ||
    normalized.includes("/node_modules/lru_map/")
  ) {
    return "vendor-pierre-diffs";
  }

  // Shiki 语法高亮：主题合并至惰性 shiki-themes，常用小语种合并至 shiki-langs-extra，保留核心与大型语言按需拆包
  if (
    normalized.includes("/node_modules/@shikijs/themes/") ||
    normalized.includes("/node_modules/shiki/dist/themes/")
  ) {
    return "shiki-themes";
  }
  if (/\/node_modules\/(?:@shikijs\/langs|shiki\/dist\/langs)\/(?:json|toml|yaml|diff|rust|sql|bash|powershell|java|go|css|html|markdown|python)\.mjs$/.test(normalized)) {
    return "shiki-langs-extra";
  }
  if (/\/node_modules\/(?:@shikijs\/langs|shiki\/dist\/langs)\/(?:javascript|typescript)\.mjs$/.test(normalized)) {
    return "shiki-langs-js";
  }
  if (/\/node_modules\/(?:@shikijs\/langs|shiki\/dist\/langs)\/(?:jsx|tsx)\.mjs$/.test(normalized)) {
    return "shiki-langs-jsx";
  }
  if (
    normalized.includes("/node_modules/@shikijs/langs/") ||
    normalized.includes("/node_modules/shiki/dist/langs/")
  ) {
    return undefined;
  }
  if (
    normalized.includes("/node_modules/shiki/") ||
    normalized.includes("/node_modules/@shikijs/") ||
    normalized.includes("/node_modules/oniguruma-to-es/")
  ) {
    return "shiki";
  }

  // 终端仿真库（随 TerminalPane 按需加载）
  if (normalized.includes("/node_modules/@xterm/")) {
    return "vendor-xterm";
  }

  // CodeMirror 6 源码编辑器（随 FilesEditorPane 按需加载：核心与两档语言解析器拆包，单包均 < 500 KB）
  if (
    /\/node_modules\/(?:@codemirror\/lang-(?:javascript|json|css|html|markdown|xml)|@lezer\/(?:javascript|json|css|html|markdown|xml))\//.test(
      normalized
    )
  ) {
    return "cm6-langs-web";
  }
  if (
    /\/node_modules\/(?:@codemirror\/lang-(?:python|rust|cpp|java|go|sql|yaml)|@lezer\/(?:python|rust|cpp|java|go|yaml))\//.test(
      normalized
    )
  ) {
    return "cm6-langs-sys";
  }
  if (
    normalized.includes("/node_modules/@codemirror/") ||
    normalized.includes("/node_modules/@lezer/") ||
    normalized.includes("/node_modules/style-mod/") ||
    normalized.includes("/node_modules/w3c-keyname/") ||
    normalized.includes("/node_modules/crelt/")
  ) {
    return "vendor-cm6";
  }

  // 图标库按首屏静态可达性分包：仅首屏必需的 lucide-react 图标与运行时归入 vendor，其余保留为惰性 vendor-icons
  if (normalized.includes("/node_modules/lucide-react/")) {
    return lucideIconSplitter.classify(normalized);
  }

  // Markdown 与 GFM 解析栈单独分包（含 shiki 与 @pierre/diffs 共享的 hast-util-to-html，彻底消除 vendor-pierre-diffs <-> shiki 循环分包）
  if (
    /\/node_modules\/(react-markdown|remark-[^/]+|rehype-[^/]+|unified|bail|trough|vfile[^/]*|micromark[^/]*|mdast-[^/]+|hast-util-to-html|hast-util-to-jsx-runtime|hast-util-whitespace|unist-[^/]+|zwitch|devlop|ccount|markdown-table|character-entities[^/]*|decode-named-character-reference|stringify-entities|parse-entities|property-information|html-url-attributes|space-separated-tokens|comma-separated-tokens|trim-lines|longest-streak|style-to-[^/]+|inline-style-parser|is-plain-obj|escape-string-regexp|estree-util-is-identifier-name)\//.test(
      normalized
    )
  ) {
    return "vendor-markdown";
  }

  // 核心运行时依赖（react / react-dom / zustand）；@tanstack/react-virtual 仅由惰性聊天视图使用，不强制打入首屏 vendor
  if (
    /\/node_modules\/(react|react-dom|scheduler|zustand|use-sync-external-store)\//.test(
      normalized
    )
  ) {
    return "vendor";
  }

  return undefined;
}

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    tailwindcss(),
    pierreJsEngineOnly(),
    compactTranslations(),
    compressCppGrammars(),
    lucideIconSplitter.plugin
  ],
  worker: {
    format: "es",
    plugins: () => [pierreJsEngineOnly({ isWorker: true })],
    rollupOptions: {
      output: {
        inlineDynamicImports: true
      }
    }
  },
  resolve: {
    alias: {
      "#protocol/schedule-spec": resolve(__dirname, "../packages/protocol/schedule-spec.mjs"),
      "#protocol/secrets": resolve(__dirname, "../packages/protocol/secrets.mjs"),
      "@": resolve(__dirname, "src/renderer"),
      "@shared": resolve(__dirname, "src/shared")
    }
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:30142",
      "/ws": {
        target: "ws://127.0.0.1:30142",
        ws: true
      }
    }
  },
  build: {
    outDir: "dist/renderer",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
        experimentalMinChunkSize: 4_000
      }
    }
  }
});
