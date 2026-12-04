import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheDir = fs.mkdtempSync(
  path.join(desktopRoot, "node_modules", ".cache", `equaxis-nerd-icons-test-${process.pid}-`)
);

async function loadNerdModules() {
  const result = await build({
    entryPoints: {
      iconMap: path.join(desktopRoot, "src", "renderer", "lib", "nerd-icon-map.ts"),
      NerdIcons: path.join(desktopRoot, "src", "renderer", "components", "NerdIcons.tsx")
    },
    outdir: cacheDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    jsx: "automatic",
    external: ["react"],
    logLevel: "silent"
  });
  assert.equal(result.errors.length, 0);
  const mapMod = await import(pathToFileURL(path.join(cacheDir, "iconMap.mjs")).href);
  const iconsMod = await import(pathToFileURL(path.join(cacheDir, "NerdIcons.mjs")).href);
  return { mapMod, iconsMod };
}

test("nerd-icon-map 精确映射各类文件、特殊配置文件与工具名", async (t) => {
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const { mapMod, iconsMod } = await loadNerdModules();

  assert.equal(mapMod.resolveFileIconMeta("src/App.tsx").kind, "react");
  assert.equal(mapMod.resolveFileIconMeta("types/env.d.ts").kind, "typescript");
  assert.equal(mapMod.resolveFileIconMeta("crates\\equaxis-native\\src\\lib.rs").kind, "rust");
  assert.equal(mapMod.resolveFileIconMeta("package-lock.json").kind, "lock");
  assert.equal(mapMod.resolveFileIconMeta("Cargo.toml").kind, "package");
  assert.equal(mapMod.resolveFileIconMeta("Dockerfile.hub").kind, "docker");
  assert.equal(mapMod.resolveFileIconMeta(".env.production").kind, "config");
  assert.equal(mapMod.resolveFileIconMeta(".gitignore").kind, "git");
  assert.equal(mapMod.resolveFileIconMeta("scripts/setup.ps1").kind, "shell");
  assert.equal(mapMod.resolveFileIconMeta("README.md").kind, "markdown");
  assert.equal(mapMod.resolveFileIconMeta("unknown.xyz").kind, "file");

  assert.equal(mapMod.resolveToolIconKind("bash"), "terminal");
  assert.equal(mapMod.resolveToolIconKind("read_file"), "read");
  assert.equal(mapMod.resolveToolIconKind("edit_file"), "edit");
  assert.equal(mapMod.resolveToolIconKind("grep_search"), "search");
  assert.equal(mapMod.resolveToolIconKind("git_status"), "git");
  assert.equal(mapMod.resolveToolIconKind("web_fetch"), "web");
  assert.equal(mapMod.resolveToolIconKind("mcp_github_issue"), "mcp");

  const samples = [
    React.createElement(iconsMod.NerdFileIcon, { fileName: "App.tsx" }),
    React.createElement(iconsMod.NerdFolderIcon, { open: true, name: "crates" }),
    React.createElement(iconsMod.NerdToolIcon, { toolName: "bash" }),
    React.createElement(iconsMod.NerdGitBranchIcon, {}),
    React.createElement(iconsMod.NerdGitDiffIcon, {}),
    React.createElement(iconsMod.NerdChevronIcon, { direction: "right" }),
    React.createElement(iconsMod.NerdMcpPlugIcon, {}),
    React.createElement(iconsMod.NerdHooksBoltIcon, {})
  ];

  for (const el of samples) {
    const html = renderToStaticMarkup(el);
    assert.match(html, /^<svg[^>]*viewBox="0 0 16 16"/);
  }
});

test("NerdIcons.tsx 保持轻量级源码体积且无冗余重型依赖", () => {
  const srcPath = path.join(desktopRoot, "src", "renderer", "components", "NerdIcons.tsx");
  const bytes = fs.statSync(srcPath).size;
  assert.ok(bytes < 22 * 1024, `NerdIcons.tsx 应保持轻量（当前 ${bytes} bytes）`);
});
