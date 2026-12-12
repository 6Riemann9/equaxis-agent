import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-brand-menu-test-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败时忽略
  }
});

let compiledPromise = null;
async function loadBrandMenuModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const storeStubPath = path.join(tmpDir, "store-stub.ts");
      const clientStubPath = path.join(tmpDir, "client-stub.ts");

      fs.writeFileSync(
        storeStubPath,
        `
        export const mockStoreState: Record<string, any> = {
          locale: "zh",
          brandTheme: "obsidian",
          topMode: "code",
          sidebarView: "sessions",
          cwd: "d:/test/equaxis-agent",
          bootstrap: {
            defaultCwd: "d:/test/equaxis-agent",
            equaxisVersion: "1.5.0",
            piVersion: "1.3.0",
            sandboxed: false,
            engineHealth: { ok: true, engine: "rust" },
            recentWorkspaces: []
          },
          harnessSnapshot: { ok: true },
          updateStatus: {
            ok: true,
            currentVersion: "1.5.0",
            latestVersion: "1.5.1",
            hasUpdate: true,
            checkedAt: "2026-12-05T00:00:00Z"
          },
          checkingUpdates: false,
          settings: {
            shortcuts: {
              newSession: "Mod+N",
              commandPalette: "Mod+K",
              openShortcutCheatsheet: "Mod+/",
              openSettings: "Mod+,"
            }
          },
          setTopMode: () => {},
          setSidebarView: () => {},
          createSession: async () => null,
          setCommandPaletteOpen: () => {},
          setShortcutCheatsheetOpen: () => {},
          openSettingsAt: () => {},
          setBrandTheme: () => {},
          toggleLocale: () => {},
          resetPaneLayout: () => {},
          checkUpdates: async () => null
        };
        export function useDesktopStore(selector: (s: any) => any) {
          return selector(mockStoreState);
        }
        `,
        "utf8"
      );

      fs.writeFileSync(
        clientStubPath,
        `
        export function getDesktopClient() {
          return {
            isElectron: true,
            platform: "win32",
            openPath: async () => {},
            openExternal: async () => {}
          };
        }
        `,
        "utf8"
      );

      await build({
        entryPoints: {
          brandAppMenu: path.join(desktopRoot, "src", "renderer", "components", "BrandAppMenu.tsx"),
          storeStub: storeStubPath
        },
        outdir: tmpDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
        plugins: [
          {
            name: "stub-store-and-client",
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /useDesktopStore$/ }, () => ({
                path: storeStubPath
              }));
              pluginBuild.onResolve({ filter: /lib\/client$/ }, () => ({
                path: clientStubPath
              }));
            }
          }
        ],
        logLevel: "silent"
      });

      const [menuMod, stubMod] = await Promise.all([
        import(pathToFileURL(path.join(tmpDir, "brandAppMenu.mjs")).href),
        import(pathToFileURL(path.join(tmpDir, "storeStub.mjs")).href)
      ]);
      return { BrandAppMenu: menuMod.BrandAppMenu, mockStoreState: stubMod.mockStoreState };
    })();
  }
  return await compiledPromise;
}

test("TopNavBar 已接入 BrandAppMenu 与 AppReloadButton 且总行数不超过基线 1096", () => {
  const topNavSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "TopNavBar.tsx"),
    "utf8"
  );
  assert.match(topNavSrc, /import\s*\{\s*BrandAppMenu\s*\}\s*from\s*"\.\/BrandAppMenu"/);
  assert.ok(topNavSrc.includes("<BrandAppMenu />"));
  assert.match(topNavSrc, /import\s*\{\s*AppReloadButton\s*\}\s*from\s*"\.\/AppReloadButton"/);
  assert.ok(topNavSrc.includes("<AppReloadButton />"));
  const lines = topNavSrc.split("\n").length;
  assert.ok(lines <= 1096, `TopNavBar.tsx 行数 (${lines}) 不得超过基线 1096`);
});

test("BrandAppMenu 默认收起并在展开态完整渲染状态抬头、视图快切、主题切换与系统入口", async () => {
  const { BrandAppMenu } = await loadBrandMenuModules();

  const closedHtml = renderToStaticMarkup(React.createElement(BrandAppMenu));
  assert.ok(closedHtml.includes('data-testid="brand-app-menu-btn"'));
  assert.equal(closedHtml.includes('data-testid="brand-app-menu"'), false);

  const openHtml = renderToStaticMarkup(React.createElement(BrandAppMenu, { defaultOpen: true }));
  for (const testId of [
    "brand-app-menu-btn",
    "brand-app-menu",
    "brand-menu-new-session",
    "brand-menu-command-palette",
    "brand-menu-route-chat",
    "brand-menu-route-code",
    "brand-menu-route-scheduled",
    "brand-menu-route-customize",
    "brand-menu-theme-obsidian",
    "brand-menu-theme-celadon",
    "brand-menu-theme-atelier",
    "brand-menu-toggle-locale",
    "brand-menu-reset-layout",
    "brand-menu-zoom-reset",
    "brand-menu-zoom-in",
    "brand-menu-zoom-out",
    "brand-menu-open-folder",
    "brand-menu-shortcuts",
    "brand-menu-settings",
    "brand-menu-check-updates",
    "brand-menu-homepage"
  ]) {
    assert.ok(openHtml.includes(`data-testid="${testId}"`), `缺少 data-testid="${testId}"`);
  }
  assert.equal(openHtml.includes('data-testid="brand-menu-route-cowork"'), false);

  assert.ok(openHtml.includes("Equaxis Desktop"));
  assert.ok(openHtml.includes("v1.5.0"));
  assert.ok(openHtml.includes("Rust Core 在线"));
  assert.ok(openHtml.includes("v1.5.1"));
});
