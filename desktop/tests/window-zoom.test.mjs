import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-window-zoom-test-${process.pid}-`));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let modPromise = null;
async function loadWindowZoomModule() {
  if (!modPromise) {
    modPromise = (async () => {
      const clientStub = path.join(tmpDir, "client-stub.ts");
      fs.writeFileSync(
        clientStub,
        `export function getDesktopClient() { return { isElectron: false, platform: "win32" }; }\n`,
        "utf8"
      );
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "window-zoom.ts")],
        outfile: path.join(tmpDir, "window-zoom.mjs"),
        bundle: true,
        platform: "neutral",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        plugins: [
          {
            name: "stub-client",
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /^\.\/client$/ }, () => ({ path: clientStub }));
            }
          }
        ],
        logLevel: "silent"
      });
      return import(pathToFileURL(path.join(tmpDir, "window-zoom.mjs")).href);
    })();
  }
  return await modPromise;
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    }
  };
}

test("window-zoom 纯函数：倍率钳制、自然刻度步进与百分比格式化", async () => {
  const mod = await loadWindowZoomModule();
  assert.equal(mod.clampZoomFactor(1), 1);
  assert.equal(mod.clampZoomFactor(0.1), 0.6);
  assert.equal(mod.clampZoomFactor(5), 2);
  assert.equal(mod.clampZoomFactor(Number.NaN), 1);
  assert.equal(mod.clampZoomFactor(1.1234), 1.12);

  assert.equal(mod.stepZoomFactor(1, "in"), 1.1);
  assert.equal(mod.stepZoomFactor(1.1, "in"), 1.25);
  assert.equal(mod.stepZoomFactor(2, "in"), 2);
  assert.equal(mod.stepZoomFactor(1, "out"), 0.9);
  assert.equal(mod.stepZoomFactor(0.67, "out"), 0.6);

  assert.equal(mod.formatZoomPercent(1), "100%");
  assert.equal(mod.formatZoomPercent(1.25), "125%");
});

test("window-zoom 在 Electron 与 Web 模式下分别应用原生 zoomFactor / CSS zoom 并持久化恢复", async () => {
  const mod = await loadWindowZoomModule();
  const storage = createMemoryStorage();

  // 1. Electron 原生模式（webFrame API）
  let currentZoom = 1;
  const electronApi = {
    isElectron: true,
    platform: "win32",
    getZoomFactor: () => currentZoom,
    setZoomFactor: (next) => {
      currentZoom = next;
      return currentZoom;
    }
  };

  assert.equal(mod.zoomInApp({ api: electronApi, storage }), 1.1);
  assert.equal(currentZoom, 1.1);
  assert.equal(storage.getItem(mod.ZOOM_STORAGE_KEY), "1.1");

  assert.equal(mod.zoomInApp({ api: electronApi, storage }), 1.25);
  assert.equal(mod.zoomOutApp({ api: electronApi, storage }), 1.1);
  assert.equal(mod.resetAppZoom({ api: electronApi, storage }), 1);
  assert.equal(currentZoom, 1);

  // 2. 启动恢复持久化倍率
  const savedStorage = createMemoryStorage({ [mod.ZOOM_STORAGE_KEY]: "1.33" });
  currentZoom = 1;
  assert.equal(mod.restoreSavedAppZoom({ api: electronApi, storage: savedStorage }), 1.33);
  assert.equal(currentZoom, 1.33);

  // 3. Web 兜底模式（CSS zoom）
  const mockDoc = { documentElement: { style: { zoom: "" } } };
  const webApi = { isElectron: false, platform: "win32" };
  const webStorage = createMemoryStorage();
  assert.equal(mod.zoomInApp({ api: webApi, storage: webStorage, doc: mockDoc }), 1.1);
  assert.equal(mockDoc.documentElement.style.zoom, "1.1");
  assert.equal(mod.resetAppZoom({ api: webApi, storage: webStorage, doc: mockDoc }), 1);
  assert.equal(mockDoc.documentElement.style.zoom, "");
});
