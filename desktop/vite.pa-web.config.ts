import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { MESSAGES } from "./src/renderer/lib/locales";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 折叠重复译文键名并按语言分流拼接提升 gzip 压缩率，保持同步翻译 API */
function compactTranslations(): Plugin {
  return {
    name: "equaxis-pa-web-translations",
    apply: "build",
    enforce: "pre",
    transform(_source, id) {
      if (!id.replace(/\\/g, "/").endsWith("/src/renderer/lib/locales/index.ts")) return null;
      const keys = Object.keys(MESSAGES.zh) as Array<keyof typeof MESSAGES.zh>;
      const enKeys = Object.keys(MESSAGES.en);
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
        const packedKeys: string[] = [];
        const zhValues: string[] = [];
        const enValues: string[] = [];
        for (const key of keys) {
          const dot = key.lastIndexOf(".");
          const prefix = dot > 0 ? key.slice(0, dot + 1) : "";
          const idx = prefix ? prefixIndex.get(prefix) : undefined;
          packedKeys.push(idx !== undefined ? `${idx.toString(36)}:${key.slice(dot + 1)}` : `:${key}`);
          zhValues.push(MESSAGES.zh[key]);
          enValues.push(MESSAGES.en[key]);
        }
        return {
          code: `
            function createMessages() {
              const p = ${JSON.stringify(prefixes.join(SEP))}.split(${JSON.stringify(SEP)});
              const k = ${JSON.stringify(packedKeys.join(SEP))}.split(${JSON.stringify(SEP)});
              const z = ${JSON.stringify(zhValues.join(SEP))}.split(${JSON.stringify(SEP)});
              const e = ${JSON.stringify(enValues.join(SEP))}.split(${JSON.stringify(SEP)});
              const zh = {}, en = {};
              for (let i = 0; i < k.length; i += 1) {
                const raw = k[i];
                const c = raw.indexOf(":");
                const key = c > 0 ? p[parseInt(raw.slice(0, c), 36)] + raw.slice(c + 1) : raw.slice(1);
                zh[key] = z[i];
                en[key] = e[i];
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

/** 对 Shiki C++ 大语法定义做 gzip 内联压缩并在首次高亮时浏览器端解压 */
function compressCppGrammars(): Plugin {
  return {
    name: "equaxis-pa-web-cpp-grammar",
    apply: "build",
    enforce: "pre",
    transform(source, id) {
      if (!/\/@shikijs\/langs\/dist\/cpp(?:-macro)?\.mjs$/.test(id.replace(/\\/g, "/"))) return null;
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

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  if (normalized.endsWith(".css")) return undefined;

  if (normalized.includes("/src/renderer/lib/locales/")) return "translations";

  if (
    normalized.endsWith("/src/renderer/lib/tts-player.ts") ||
    normalized.endsWith("/src/renderer/lib/tts-text-splitter.ts")
  ) {
    return "tts-player";
  }

  // 将共享 Zustand Store 切片拆分为独立可缓存 chunk，保持 PA Web 主入口严格 < 500 kB
  if (normalized.includes("/src/renderer/store/")) {
    return "store";
  }

  if (normalized.includes("vite/preload-helper") || normalized.includes("commonjsHelpers")) {
    return "vendor";
  }

  if (!normalized.includes("/node_modules/")) return undefined;

  if (
    normalized.includes("/node_modules/@shikijs/themes/") ||
    normalized.includes("/node_modules/shiki/dist/themes/")
  ) {
    return "shiki-themes";
  }
  if (
    /\/node_modules\/(?:@shikijs\/langs|shiki\/dist\/langs)\/(?:json|toml|yaml|diff|rust|sql|bash|powershell|java|go|css|html|markdown|python)\.mjs$/.test(
      normalized
    )
  ) {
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

  if (normalized.includes("/node_modules/lucide-react/")) {
    return "vendor-icons";
  }

  if (
    /\/node_modules\/(react-markdown|remark-[^/]+|rehype-[^/]+|unified|bail|trough|vfile[^/]*|micromark[^/]*|mdast-[^/]+|hast-util-to-jsx-runtime|hast-util-whitespace|unist-[^/]+|zwitch|devlop|ccount|markdown-table|character-entities[^/]*|decode-named-character-reference|stringify-entities|parse-entities|property-information|html-url-attributes|space-separated-tokens|comma-separated-tokens|trim-lines|longest-streak|style-to-[^/]+|inline-style-parser|is-plain-obj|escape-string-regexp|estree-util-is-identifier-name)\//.test(
      normalized
    )
  ) {
    return "vendor-markdown";
  }

  if (
    /\/node_modules\/(react|react-dom|scheduler|zustand|use-sync-external-store|@tanstack\/react-virtual|@tanstack\/virtual-core)\//.test(
      normalized
    )
  ) {
    return "vendor";
  }

  return undefined;
}

export default defineConfig({
  root: resolve(__dirname, "src/pa-web"),
  base: "/",
  publicDir: false,
  plugins: [react(), tailwindcss(), compactTranslations(), compressCppGrammars()],
  resolve: {
    alias: {
      "#protocol/schedule-spec": resolve(__dirname, "../packages/protocol/schedule-spec.mjs"),
      "#protocol/secrets": resolve(__dirname, "../packages/protocol/secrets.mjs"),
      "@": resolve(__dirname, "src/renderer"),
      "@shared": resolve(__dirname, "src/shared"),
      "@xterm/xterm/css/xterm.css": resolve(__dirname, "src/pa-web/empty.css")
    }
  },
  esbuild: {
    legalComments: "none"
  },
  build: {
    outDir: resolve(__dirname, "../relay/public"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
        experimentalMinChunkSize: 8_000
      }
    }
  }
});
