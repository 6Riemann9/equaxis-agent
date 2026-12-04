import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 将第三方重型依赖与 Vite 运行时辅助模块稳定拆分至独立 chunk，压降首屏入口体积 */
function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  if (normalized.endsWith(".css")) {
    return undefined;
  }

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

  // Shiki 语法高亮：核心引擎归入 shiki chunk，语言/主题与内联 wasm 各自保持独立惰性 chunk
  if (
    normalized.includes("/node_modules/@shikijs/langs/") ||
    normalized.includes("/node_modules/@shikijs/themes/")
  ) {
    return undefined;
  }
  if (
    normalized.includes("/node_modules/@shikijs/engine-oniguruma/dist/wasm-inlined") ||
    normalized.includes("/node_modules/shiki/dist/wasm")
  ) {
    return "shiki-wasm";
  }
  if (
    normalized.includes("/node_modules/shiki/") ||
    normalized.includes("/node_modules/@shikijs/") ||
    normalized.includes("/node_modules/vscode-oniguruma/")
  ) {
    return "shiki";
  }

  // 终端仿真库（随 TerminalPane 按需加载）
  if (normalized.includes("/node_modules/@xterm/")) {
    return "vendor-xterm";
  }

  // 图标库单独分包
  if (normalized.includes("/node_modules/lucide-react/")) {
    return "vendor-icons";
  }

  // Markdown 与 GFM 解析栈单独分包
  if (
    /\/node_modules\/(react-markdown|remark-[^/]+|rehype-[^/]+|unified|bail|trough|vfile[^/]*|micromark[^/]*|mdast-[^/]+|hast-util-to-jsx-runtime|hast-util-whitespace|unist-[^/]+|zwitch|devlop|ccount|markdown-table|character-entities[^/]*|decode-named-character-reference|stringify-entities|parse-entities|property-information|html-url-attributes|space-separated-tokens|comma-separated-tokens|trim-lines|longest-streak|style-to-[^/]+|inline-style-parser|is-plain-obj|escape-string-regexp|estree-util-is-identifier-name)\//.test(
      normalized
    )
  ) {
    return "vendor-markdown";
  }

  // 核心运行时依赖（react / react-dom / zustand / @tanstack/react-virtual）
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
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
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
        manualChunks: resolveManualChunk
      }
    }
  }
});
