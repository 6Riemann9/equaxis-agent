import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { verifyDesktopBuildConfig } from "../scripts/verify-release-signing.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-win-shell-test-${process.pid}`
);
fs.mkdirSync(tmpBuildDir, { recursive: true });
const tmpAssetsDir = path.join(tmpBuildDir, "assets");
fs.mkdirSync(tmpAssetsDir, { recursive: true });
for (const iconFile of ["icon.ico", "icon-256.png"]) {
  fs.copyFileSync(path.join(desktopRoot, "build", iconFile), path.join(tmpAssetsDir, iconFile));
}

process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译缓存目录失败时忽略
  }
});

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function createMutableElectronPlugin(globalKey) {
  return {
    name: `mock-electron-${globalKey}`,
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^electron$/ }, () => ({
        path: "electron",
        namespace: "mock-electron-shell"
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "mock-electron-shell" }, () => ({
        contents: `
          const target = () => globalThis[${JSON.stringify(globalKey)}] || {};
          function proxyObj(key) {
            return new Proxy({}, {
              get: (_t, prop) => {
                const obj = target()[key];
                if (!obj) return undefined;
                const val = obj[prop];
                return typeof val === "function" ? val.bind(obj) : val;
              }
            });
          }
          function proxyCtor(key) {
            return new Proxy(function () {}, {
              construct: (_t, args) => {
                const Ctor = target()[key];
                return new Ctor(...args);
              },
              get: (_t, prop) => {
                const Ctor = target()[key];
                if (!Ctor) return undefined;
                const val = Ctor[prop];
                return typeof val === "function" ? val.bind(Ctor) : val;
              }
            });
          }
          export const app = proxyObj("app");
          export const BrowserWindow = proxyCtor("BrowserWindow");
          export const dialog = proxyObj("dialog");
          export const globalShortcut = proxyObj("globalShortcut");
          export const ipcMain = proxyObj("ipcMain");
          export const Menu = proxyObj("Menu");
          export const nativeImage = proxyObj("nativeImage");
          export const nativeTheme = proxyObj("nativeTheme");
          export const Notification = proxyCtor("Notification");
          export const powerSaveBlocker = proxyObj("powerSaveBlocker");
          export const protocol = proxyObj("protocol");
          export const screen = proxyObj("screen");
          export const session = proxyObj("session");
          export const shell = proxyObj("shell");
          export const Tray = proxyCtor("Tray");
        `,
        loader: "js"
      }));
    }
  };
}

const ELECTRON_GLOBAL_KEY = "__EQUAXIS_TEST_WIN_SHELL_ELECTRON__";

await build({
  entryPoints: {
    "window-bounds": path.join(desktopRoot, "src", "main", "window-bounds.ts"),
    "app-icons": path.join(desktopRoot, "src", "main", "app-icons.ts"),
    "window-shell-helpers": path.join(desktopRoot, "src", "main", "window-shell-helpers.ts"),
    "window-manager": path.join(desktopRoot, "src", "main", "window-manager.ts"),
    "main-index": path.join(desktopRoot, "src", "main", "index.ts")
  },
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  external: ["ws", "@earendil-works/*", "fsevents"],
  plugins: [createMutableElectronPlugin(ELECTRON_GLOBAL_KEY)],
  logLevel: "silent"
});

function createDefaultNativeImageStub(calls = []) {
  return {
    createEmpty() {
      return {
        isEmpty: () => true,
        addRepresentation() {}
      };
    },
    createFromPath(filePath) {
      calls.push({ kind: "path", filePath });
      return {
        isEmpty: () => false,
        kind: "path",
        filePath
      };
    },
    createFromBuffer(buf) {
      calls.push({ kind: "buffer", size: buf.length });
      return {
        isEmpty: () => false,
        kind: "buffer",
        size: buf.length
      };
    }
  };
}

globalThis[ELECTRON_GLOBAL_KEY] = {
  nativeImage: createDefaultNativeImageStub()
};

const prevSkipAutoboot = process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = "1";

const [windowBoundsMod, appIconsMod, shellHelpersMod, windowManagerMod, mainIndexMod] = await Promise.all([
  import(pathToFileURL(path.join(tmpBuildDir, "window-bounds.mjs")).href),
  import(pathToFileURL(path.join(tmpBuildDir, "app-icons.mjs")).href),
  import(pathToFileURL(path.join(tmpBuildDir, "window-shell-helpers.mjs")).href),
  import(pathToFileURL(path.join(tmpBuildDir, "window-manager.mjs")).href),
  import(pathToFileURL(path.join(tmpBuildDir, "main-index.mjs")).href)
]);

if (prevSkipAutoboot === undefined) delete process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
else process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = prevSkipAutoboot;

const {
  attachWindowBoundsController,
  clampWindowBoundsToWorkArea,
  loadWindowBoundsState,
  resolveWindowBoundsFilePath,
  saveWindowBoundsState
} = windowBoundsMod;

const {
  createTrayIcon,
  mapAsarPathToUnpacked,
  resolveAppIconFilePath,
  resolveDesktopIconPath,
  resolveNotificationIconPath
} = appIconsMod;

const {
  bootstrapElectronApp,
  buildLoginItemSettings,
  buildWindowsAppDetailsOptions,
  createQuitLifecycleState,
  shouldStartWindowHidden,
  trackAndShowNotification
} = mainIndexMod;

const {
  buildAppRelaunchOptions,
  computeMainArtifactsSignature,
  decideSystemReloadAction,
  DEV_SUPERVISOR_RESTART_EXIT_CODE,
  resolveRelaunchStrategy
} = shellHelpersMod;

const { WindowManager } = windowManagerMod;

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 80 });
  });
  return dir;
}

function isolateEnv(t, overrides) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("W2: createQuitLifecycleState 正确拆分 allowWindowClose 与 cleanupStarted，托盘退出不跳过 cleanup", async () => {
  let quitCalls = 0;
  let exitCode = null;
  let cleanupCalls = 0;
  let resolveCleanup;

  const lifecycle = createQuitLifecycleState({
    onQuitApp: () => {
      quitCalls += 1;
    },
    onExitApp: (code) => {
      exitCode = code;
    },
    cleanup: () => {
      cleanupCalls += 1;
      return new Promise((resolve) => {
        resolveCleanup = resolve;
      });
    }
  });

  // 1. 初始状态开启托盘关闭隐藏时应拦截关窗，未开启时放行
  assert.equal(lifecycle.state.allowWindowClose, false);
  assert.equal(lifecycle.state.cleanupStarted, false);
  assert.equal(lifecycle.shouldAllowWindowClose(true), false);
  assert.equal(lifecycle.shouldAllowWindowClose(false), true);

  // 2. 托盘退出仅设置 allowWindowClose = true 并触发 app.quit()，绝不提前置 cleanupStarted = true
  lifecycle.onTrayQuit();
  assert.equal(quitCalls, 1);
  assert.equal(lifecycle.state.allowWindowClose, true);
  assert.equal(lifecycle.state.cleanupStarted, false);
  assert.equal(lifecycle.shouldAllowWindowClose(true), true);

  // 3. before-quit 必须执行 cleanup() 并在完成后才 app.exit(0)
  let prevented1 = false;
  const accepted1 = lifecycle.onBeforeQuit({
    preventDefault: () => {
      prevented1 = true;
    }
  });
  assert.equal(accepted1, true);
  assert.equal(prevented1, true);
  assert.equal(lifecycle.state.cleanupStarted, true);
  assert.equal(cleanupCalls, 1);
  assert.equal(exitCode, null, "异步 cleanup 完成前不得提前 app.exit(0)");

  // 4. 重入 before-quit 不再重复执行 cleanup
  let prevented2 = false;
  const accepted2 = lifecycle.onBeforeQuit({
    preventDefault: () => {
      prevented2 = true;
    }
  });
  assert.equal(accepted2, false);
  assert.equal(prevented2, false);
  assert.equal(cleanupCalls, 1);

  resolveCleanup();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(exitCode, 0);

  // 5. Windows session-end 允许关窗并立即触发清理
  let sessionCleanupCount = 0;
  const sessionLifecycle = createQuitLifecycleState({
    onQuitApp: () => {},
    onExitApp: () => {},
    cleanup: async () => {
      sessionCleanupCount += 1;
    }
  });
  await sessionLifecycle.onSessionEnd();
  assert.equal(sessionLifecycle.state.allowWindowClose, true);
  assert.equal(sessionLifecycle.shouldAllowWindowClose(true), true);
  assert.equal(sessionCleanupCount, 1);
});

test("W5: package.json asarUnpack、app.asar.unpacked 图标映射与 Jump List execPath,0 回退", (t) => {
  const desktopPkg = JSON.parse(
    fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8")
  );
  assert.ok(
    Array.isArray(desktopPkg.build?.asarUnpack) &&
      desktopPkg.build.asarUnpack.includes("dist/main/assets/**/*"),
    "desktop/package.json build.asarUnpack 必须包含 dist/main/assets/**/*"
  );
  assert.ok(verifyDesktopBuildConfig(desktopPkg, undefined, desktopRoot));

  // mapAsarPathToUnpacked 纯路径映射与防重复映射
  assert.equal(
    mapAsarPathToUnpacked(
      "C:\\Program Files\\Equaxis Desktop\\resources\\app.asar\\dist\\main\\assets\\icon.ico"
    ),
    "C:\\Program Files\\Equaxis Desktop\\resources\\app.asar.unpacked\\dist\\main\\assets\\icon.ico"
  );
  assert.equal(
    mapAsarPathToUnpacked("/opt/Equaxis/resources/app.asar/dist/main/assets/icon-256.png"),
    "/opt/Equaxis/resources/app.asar.unpacked/dist/main/assets/icon-256.png"
  );
  const alreadyUnpacked =
    "C:\\Program Files\\Equaxis Desktop\\resources\\app.asar.unpacked\\dist\\main\\assets\\icon.ico";
  assert.equal(mapAsarPathToUnpacked(alreadyUnpacked), alreadyUnpacked);

  // 构造模拟 app.asar 与 app.asar.unpacked 物理目录树
  const tmpDir = createTempDir(t, "equaxis-asar-icons-");
  const fakeAsarMainDir = path.join(tmpDir, "resources", "app.asar", "dist", "main");
  const fakeUnpackedAssetsDir = path.join(
    tmpDir,
    "resources",
    "app.asar.unpacked",
    "dist",
    "main",
    "assets"
  );
  fs.mkdirSync(fakeAsarMainDir, { recursive: true });
  fs.mkdirSync(fakeUnpackedAssetsDir, { recursive: true });

  for (const name of ["icon.ico", "icon-256.png", "tray-icon-16.png", "tray-icon-32.png"]) {
    fs.copyFileSync(
      path.join(desktopRoot, "build", name),
      path.join(fakeUnpackedAssetsDir, name)
    );
  }

  const resolvedIco = resolveDesktopIconPath("icon.ico", fakeAsarMainDir);
  assert.equal(resolvedIco, path.join(fakeUnpackedAssetsDir, "icon.ico"));

  const resolvedPng = resolveDesktopIconPath("icon-256.png", fakeAsarMainDir);
  assert.equal(resolvedPng, path.join(fakeUnpackedAssetsDir, "icon-256.png"));

  // app.asar.unpacked 中的 icon-256.png 应被直接返回（无需提取到 fallbackExtractDir）
  const extractDir = path.join(tmpDir, "user-data");
  assert.equal(
    resolveNotificationIconPath(fakeAsarMainDir, extractDir),
    path.join(fakeUnpackedAssetsDir, "icon-256.png")
  );
  assert.equal(fs.existsSync(extractDir), false);

  // 校验存在 app.asar 但未解包 icon-256.png 时安全回退提取到 fallbackExtractDir
  const virtualAsarMainDir = path.join(tmpDir, "virtual", "app.asar", "dist", "main");
  const virtualAssetsDir = path.join(virtualAsarMainDir, "assets");
  fs.mkdirSync(virtualAssetsDir, { recursive: true });
  fs.copyFileSync(
    path.join(desktopRoot, "build", "icon-256.png"),
    path.join(virtualAssetsDir, "icon-256.png")
  );
  const extracted = resolveNotificationIconPath(virtualAsarMainDir, extractDir);
  assert.equal(extracted, path.join(extractDir, "equaxis-notification-icon.png"));
  assert.equal(fs.existsSync(extracted), true);

  if (process.platform === "win32") {
    assert.equal(
      resolveAppIconFilePath(fakeAsarMainDir),
      path.join(fakeUnpackedAssetsDir, "icon.ico")
    );
    assert.equal(resolveAppIconFilePath(virtualAsarMainDir), null);

    const nativeCalls = [];
    globalThis[ELECTRON_GLOBAL_KEY] = {
      nativeImage: createDefaultNativeImageStub(nativeCalls)
    };
    const trayFromUnpacked = createTrayIcon(fakeAsarMainDir);
    assert.equal(trayFromUnpacked.kind, "path");
    assert.equal(trayFromUnpacked.filePath, path.join(fakeUnpackedAssetsDir, "icon.ico"));

    // 当 icon.ico 未解包时应回退到高分辨率 PNG buffer
    const trayFromBuffer = createTrayIcon(virtualAsarMainDir);
    assert.equal(trayFromBuffer.kind, "buffer");
    assert.ok(trayFromBuffer.size > 1000);
  }

  // icoFilePath 为 null 时仍使用 process.execPath + index 0 调用 setAppDetails
  const detailsFallback = buildWindowsAppDetailsOptions({
    appId: "dev.equaxis.desktop",
    icoFilePath: null,
    execPath: "C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe",
    isPackaged: true,
    mainEntryPath: "C:\\Program Files\\Equaxis Desktop\\resources\\app.asar\\dist\\main\\index.mjs"
  });
  assert.equal(detailsFallback.appId, "dev.equaxis.desktop");
  assert.equal(
    detailsFallback.appIconPath,
    "C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe"
  );
  assert.equal(detailsFallback.appIconIndex, 0);
  assert.equal(detailsFallback.relaunchDisplayName, "Equaxis Desktop");
});

test("W6: clampWindowBoundsToWorkArea、Bounds 持久化与 display-metrics-changed 动态钳制及销毁清理", async (t) => {
  // 1. 1920x1080 @ 150% DPI (workArea = 1280x672) 必须安全钳制 1440x920 与 min 1024x680
  const hidpiWorkArea = { x: 0, y: 0, width: 1280, height: 672 };
  const clamped = clampWindowBoundsToWorkArea(
    { width: 1440, height: 920 },
    hidpiWorkArea,
    { defaultWidth: 1440, defaultHeight: 920, minWidth: 1024, minHeight: 680 }
  );
  assert.ok(clamped.width <= hidpiWorkArea.width);
  assert.ok(clamped.height <= hidpiWorkArea.height);
  assert.ok(clamped.minWidth <= hidpiWorkArea.width);
  assert.ok(clamped.minHeight <= hidpiWorkArea.height);
  assert.equal(clamped.width, 1280);
  assert.equal(clamped.height, 672);
  assert.equal(clamped.minHeight, 672);
  assert.equal(clamped.x, 0);
  assert.equal(clamped.y, 0);

  // 2. 脱离副屏的越界坐标应被拉回当前可用工作区内，且支持负坐标副屏
  const pulledBack = clampWindowBoundsToWorkArea(
    { x: 3200, y: 1800, width: 1100, height: 600 },
    hidpiWorkArea
  );
  assert.ok(pulledBack.x >= hidpiWorkArea.x);
  assert.ok(pulledBack.y >= hidpiWorkArea.y);
  assert.ok(pulledBack.x + pulledBack.width <= hidpiWorkArea.x + hidpiWorkArea.width);
  assert.ok(pulledBack.y + pulledBack.height <= hidpiWorkArea.y + hidpiWorkArea.height);

  const negativeMonitor = { x: -1920, y: 0, width: 1920, height: 1040 };
  const onLeftMonitor = clampWindowBoundsToWorkArea(
    { x: -1800, y: 50, width: 1400, height: 900 },
    negativeMonitor
  );
  assert.equal(onLeftMonitor.x, -1800);
  assert.equal(onLeftMonitor.y, 50);

  // 3. loadWindowBoundsState / saveWindowBoundsState 容错与读写
  const tmpDir = createTempDir(t, "equaxis-window-bounds-");
  const stateFile = resolveWindowBoundsFilePath(tmpDir);
  assert.equal(path.basename(stateFile), "window-bounds.json");
  assert.equal(loadWindowBoundsState(stateFile), null);

  fs.writeFileSync(stateFile, "{corrupted-json", "utf8");
  assert.equal(loadWindowBoundsState(stateFile), null);

  assert.equal(
    saveWindowBoundsState(stateFile, {
      width: 1200,
      height: 760,
      x: 40,
      y: 20,
      isMaximized: true
    }),
    true
  );
  assert.deepEqual(loadWindowBoundsState(stateFile), {
    width: 1200,
    height: 760,
    x: 40,
    y: 20,
    isMaximized: true
  });

  // 4. attachWindowBoundsController 监听 resize/move/maximize/unmaximize 与 display-metrics-changed
  class MockWindow extends EventEmitter {
    constructor(bounds) {
      super();
      this.bounds = { ...bounds };
      this.normalBounds = { ...bounds };
      this.minSize = [bounds.minWidth, bounds.minHeight];
      this.destroyed = false;
      this.minimized = false;
      this.maximized = false;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return this.minimized;
    }
    isMaximized() {
      return this.maximized;
    }
    getBounds() {
      return { ...this.bounds };
    }
    getNormalBounds() {
      return { ...this.normalBounds };
    }
    setBounds(next) {
      this.bounds = { ...next };
      this.normalBounds = { ...next };
    }
    setMinimumSize(w, h) {
      this.minSize = [w, h];
    }
  }

  class MockScreen extends EventEmitter {
    constructor(workArea) {
      super();
      this.workArea = { ...workArea };
    }
    getPrimaryDisplay() {
      return { workArea: { ...this.workArea } };
    }
    getDisplayMatching() {
      return { workArea: { ...this.workArea } };
    }
  }

  const mockWin = new MockWindow({
    x: 100,
    y: 50,
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680
  });
  const mockScreen = new MockScreen({ x: 0, y: 0, width: 1920, height: 1040 });
  const liveStateFile = path.join(tmpDir, "live-bounds.json");

  attachWindowBoundsController({
    win: mockWin,
    screenApi: mockScreen,
    stateFile: liveStateFile,
    initialBounds: { x: 100, y: 50, width: 1400, height: 900, minWidth: 1024, minHeight: 680 },
    debounceMs: 25
  });

  assert.equal(mockScreen.listenerCount("display-metrics-changed"), 1);

  // 最小化到 (-32000, -32000) 不得污染磁盘状态
  mockWin.bounds = { x: 120, y: 60, width: 1320, height: 820 };
  mockWin.normalBounds = { ...mockWin.bounds };
  mockWin.emit("resize");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(loadWindowBoundsState(liveStateFile), {
    x: 120,
    y: 60,
    width: 1320,
    height: 820,
    isMaximized: false
  });

  mockWin.minimized = true;
  mockWin.bounds = { x: -32000, y: -32000, width: 160, height: 28 };
  mockWin.emit("move");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(loadWindowBoundsState(liveStateFile)?.x, 120);
  mockWin.minimized = false;
  mockWin.bounds = { ...mockWin.normalBounds };

  // 缩放从 100% 切到 150% (1280x672) 时自动降低 minimumSize 并重新钳制窗口尺寸位置
  mockScreen.workArea = { x: 0, y: 0, width: 1280, height: 672 };
  mockScreen.emit("display-metrics-changed");
  assert.deepEqual(mockWin.minSize, [1024, 672]);
  assert.ok(mockWin.bounds.width <= 1280);
  assert.ok(mockWin.bounds.height <= 672);
  assert.ok(mockWin.bounds.x + mockWin.bounds.width <= 1280);
  assert.ok(mockWin.bounds.y + mockWin.bounds.height <= 672);

  // 最大化记录 isMaximized: true，同时保留 normalBounds
  mockWin.maximized = true;
  mockWin.bounds = { x: 0, y: 0, width: 1280, height: 672 };
  mockWin.emit("maximize");
  await new Promise((r) => setTimeout(r, 60));
  const afterMax = loadWindowBoundsState(liveStateFile);
  assert.equal(afterMax?.isMaximized, true);
  assert.ok(afterMax && afterMax.width <= 1280);

  // 关闭销毁后必须移除 screen 监听器避免泄漏
  mockWin.destroyed = true;
  mockWin.emit("closed");
  assert.equal(mockScreen.listenerCount("display-metrics-changed"), 0);
});

test("W8: 自启 --hidden 判定、通知强引用防 GC、installer.nsh 与 nsis.include 配置", () => {
  assert.equal(shouldStartWindowHidden(["equaxis.exe", "--hidden"], false, true), true);
  assert.equal(shouldStartWindowHidden(["equaxis.exe", "--hidden"], false, false), false);
  assert.equal(shouldStartWindowHidden(["equaxis.exe"], true, true), true);
  assert.equal(shouldStartWindowHidden(["equaxis.exe"], true, false), false);
  assert.equal(shouldStartWindowHidden(["equaxis.exe"], false, true), false);

  assert.deepEqual(buildLoginItemSettings(true, "win32"), {
    openAtLogin: true,
    args: ["--hidden"]
  });
  assert.deepEqual(buildLoginItemSettings(false, "win32"), {
    openAtLogin: false,
    args: ["--hidden"]
  });
  assert.deepEqual(buildLoginItemSettings(true, "darwin"), {
    openAtLogin: true,
    openAsHidden: true
  });

  // 通知实例在 click / close / failed 触发前保留强引用，触发后精准释放
  const active = new Set();
  class MockNotification extends EventEmitter {
    constructor() {
      super();
      this.shown = false;
    }
    show() {
      this.shown = true;
    }
  }

  let clicks = 0;
  const n1 = new MockNotification();
  trackAndShowNotification(active, n1, () => {
    clicks += 1;
  });
  assert.equal(n1.shown, true);
  assert.equal(active.has(n1), true);
  n1.emit("click");
  assert.equal(clicks, 1);
  assert.equal(active.has(n1), false);

  const n2 = new MockNotification();
  trackAndShowNotification(active, n2, () => {});
  assert.equal(active.has(n2), true);
  n2.emit("close");
  assert.equal(active.has(n2), false);

  const n3 = new MockNotification();
  trackAndShowNotification(active, n3, () => {});
  assert.equal(active.has(n3), true);
  n3.emit("failed");
  assert.equal(active.has(n3), false);

  // NSIS 卸载脚本与 package.json include 校验
  const nshPath = path.join(desktopRoot, "build", "installer.nsh");
  assert.equal(fs.existsSync(nshPath), true, "必须存在 desktop/build/installer.nsh");
  const nshContent = fs.readFileSync(nshPath, "utf8");
  assert.match(nshContent, /!macro\s+customUnInstall\b/);
  assert.match(nshContent, /!macroend\b/);
  assert.match(
    nshContent,
    /DeleteRegKey\s+HKCU\s+"Software\\Classes\\AppUserModelId\\dev\.equaxis\.desktop"/
  );
  assert.match(
    nshContent,
    /DeleteRegKey\s+HKCU\s+"Software\\Classes\\AppUserModelId\\dev\.equaxis\.desktop\.dev"/
  );
  assert.match(
    nshContent,
    /DeleteRegKey\s+HKCU\s+"Software\\Classes\\AppUserModelId\\dev\.equaxis\.desktop\.live"/
  );

  const desktopPkg = JSON.parse(
    fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8")
  );
  assert.equal(desktopPkg.build?.nsis?.include, "build/installer.nsh");
});

test("集成校验: bootstrapElectronApp 完整覆盖托盘退出清理、--hidden 自启、bounds 恢复与 session-end", async (t) => {
  const tmpHome = createTempDir(t, "equaxis-shell-bootstrap-");
  const e2eHome = path.join(tmpHome, "e2e-home");
  const userDataDir = path.join(e2eHome, "electron-user-data");
  fs.mkdirSync(userDataDir, { recursive: true });
  // 写入带 isMaximized: true 的已保存 bounds，验证 --hidden 启动时不抢焦点并在点击托盘后恢复最大化
  saveWindowBoundsState(resolveWindowBoundsFilePath(userDataDir), {
    width: 1180,
    height: 700,
    x: 40,
    y: 30,
    isMaximized: true
  });

  isolateEnv(t, {
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    EQUAXIS_HOME: e2eHome,
    EQUAXIS_E2E_HOME: e2eHome,
    PI_CODING_AGENT_DIR: undefined,
    EQUAXIS_E2E_DISABLE_TRAY: "0",
    EQUAXIS_HUB_PORT: "0",
    EQUAXIS_MAIN_SKIP_AUTOBOOT: "1"
  });
  const prevElectronGlobal = globalThis[ELECTRON_GLOBAL_KEY];
  t.after(() => {
    globalThis[ELECTRON_GLOBAL_KEY] = prevElectronGlobal;
  });

  const prevArgv = process.argv;
  process.argv = ["node", "index.mjs", "--hidden"];
  t.after(() => {
    process.argv = prevArgv;
  });

  async function runBootstrapHarness() {
    const appEmitter = new EventEmitter();
    const exitCalls = [];
    let quitCalls = 0;
    const windows = [];
    const trays = [];

    class MockBrowserWindow extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.visible = Boolean(opts.show);
        this.focused = false;
        this.maximized = false;
        this.minimized = false;
        this.destroyed = false;
        this.showCount = 0;
        this.maximizeCount = 0;
        this.hideCount = 0;
        this.setIconCount = 0;
        this.appDetails = null;
        this.bounds = {
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: opts.width ?? 1440,
          height: opts.height ?? 920
        };
        this.webContents = {
          setWindowOpenHandler() {},
          send() {}
        };
        windows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      isVisible() {
        return this.visible;
      }
      isFocused() {
        return this.focused;
      }
      isMinimized() {
        return this.minimized;
      }
      isMaximized() {
        return this.maximized;
      }
      getBounds() {
        return { ...this.bounds };
      }
      getNormalBounds() {
        return { ...this.bounds };
      }
      setBounds(next) {
        this.bounds = { ...next };
      }
      setMinimumSize() {}
      show() {
        this.visible = true;
        this.showCount += 1;
      }
      hide() {
        this.visible = false;
        this.hideCount += 1;
      }
      focus() {
        this.focused = true;
      }
      moveTop() {}
      setAlwaysOnTop() {}
      restore() {
        this.minimized = false;
      }
      maximize() {
        this.maximized = true;
        this.maximizeCount += 1;
        this.emit("maximize");
      }
      unmaximize() {
        this.maximized = false;
        this.emit("unmaximize");
      }
      setIcon() {
        this.setIconCount += 1;
      }
      setBackgroundColor() {}
      setTitleBarOverlay() {}
      setAppDetails(details) {
        this.appDetails = details;
      }
      flashFrame() {}
      async loadURL() {}
    }

    class MockTray extends EventEmitter {
      constructor() {
        super();
        this.menuTemplate = [];
        this.destroyed = false;
        trays.push(this);
      }
      setToolTip() {}
      setContextMenu(menu) {
        this.menuTemplate = menu;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    class MockNotification extends EventEmitter {
      show() {}
    }
    MockNotification.isSupported = () => false;

    const mockScreen = new EventEmitter();
    mockScreen.getPrimaryDisplay = () => ({
      workArea: { x: 0, y: 0, width: 1280, height: 672 }
    });
    mockScreen.getDisplayMatching = () => ({
      workArea: { x: 0, y: 0, width: 1280, height: 672 }
    });

    const mockApp = Object.assign(appEmitter, {
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      setPath() {},
      getPath: () => userDataDir,
      getLoginItemSettings: () => ({ wasOpenedAsHidden: false }),
      setLoginItemSettings() {},
      whenReady: async () => {},
      quit: () => {
        quitCalls += 1;
        const ev = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          }
        };
        mockApp.emit("before-quit", ev);
      },
      exit: (code) => {
        exitCalls.push(code);
      }
    });

    globalThis[ELECTRON_GLOBAL_KEY] = {
      app: mockApp,
      BrowserWindow: MockBrowserWindow,
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      globalShortcut: { unregisterAll() {}, register() {} },
      ipcMain: { handle() {} },
      Menu: { buildFromTemplate: (tpl) => tpl },
      nativeImage: createDefaultNativeImageStub(),
      nativeTheme: { shouldUseDarkColors: true },
      Notification: MockNotification,
      powerSaveBlocker: { start: () => 1, isStarted: () => false, stop() {} },
      protocol: { handle() {}, registerSchemesAsPrivileged() {} },
      screen: mockScreen,
      session: { defaultSession: { setProxy: async () => {} } },
      shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder() {} },
      Tray: MockTray
    };

    await bootstrapElectronApp();
    return { mockApp, mockScreen, windows, trays, exitCalls, getQuitCalls: () => quitCalls };
  }

  // 1. 验证 --hidden 启动不显窗，点击托盘后才显窗并恢复最大化，关闭按钮隐藏到托盘，托盘退出完整触发 before-quit 清理并 app.exit(0)
  const h1 = await runBootstrapHarness();
  assert.equal(h1.windows.length, 1);
  const win1 = h1.windows[0];
  const tray1 = h1.trays[0];
  assert.ok(win1.opts.height <= 672 && win1.opts.minHeight <= 672);
  assert.equal(win1.showCount, 0, "--hidden 自启且托盘可用时初始不得 show()");
  const setIconBeforeReady = win1.setIconCount;
  assert.equal(setIconBeforeReady, 1, "创建窗口时应同步设置窗口图标");
  win1.emit("ready-to-show");
  assert.equal(win1.showCount, 0);
  assert.equal(win1.setIconCount, 2, "ready-to-show 时应二次同步窗口图标防止标题栏重绘丢图标");

  // 点击托盘显示窗口并恢复最大化
  tray1.emit("click");
  assert.equal(win1.showCount, 1);
  assert.equal(win1.maximizeCount, 1);

  // 正常关闭窗口时隐藏到托盘
  const closeToTrayEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
  win1.emit("close", closeToTrayEvent);
  assert.equal(closeToTrayEvent.defaultPrevented, true);
  assert.equal(win1.hideCount, 1);

  async function waitForCondition(predicate, timeoutMs = 1000, intervalMs = 10) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  // 点击托盘菜单“退出”：必须先允许关闭，再进入 before-quit 执行 cleanup 并最终调用 app.exit(0)
  const quitItem = tray1.menuTemplate.find((item) => item.label === "退出");
  assert.ok(quitItem?.click);
  quitItem.click();
  assert.equal(h1.getQuitCalls(), 1);
  await waitForCondition(() => h1.exitCalls.length > 0 && tray1.destroyed, 1000);
  assert.deepEqual(h1.exitCalls, [0]);
  assert.equal(tray1.destroyed, true);
  win1.destroyed = true;
  win1.emit("closed");

  // 2. 验证 session-end 放行关窗并销毁托盘完成清理
  const h2 = await runBootstrapHarness();
  const win2 = h2.windows[0];
  const tray2 = h2.trays[0];
  h2.mockApp.emit("session-end");
  await waitForCondition(() => tray2.destroyed, 1000);
  assert.equal(tray2.destroyed, true);
  const closeOnShutdownEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
  win2.emit("close", closeOnShutdownEvent);
  assert.equal(closeOnShutdownEvent.defaultPrevented, false);
  win2.destroyed = true;
  win2.emit("closed");
});

test("W9: 主进程产物指纹、智能刷新决策与 App 重启参数构建", (t) => {
  const tempRoot = createTempDir(t, "equaxis-reload-sig-");
  const missingSig = computeMainArtifactsSignature(tempRoot);
  assert.ok(missingSig.includes(":missing"), "缺失产物文件时应安全返回 missing 标记而非抛错");

  fs.mkdirSync(path.join(tempRoot, "dist", "main"), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, "dist", "preload"), { recursive: true });
  fs.writeFileSync(path.join(tempRoot, "dist", "main", "index.mjs"), "console.log('v1');", "utf8");
  fs.writeFileSync(path.join(tempRoot, "dist", "preload", "index.cjs"), "module.exports = {};", "utf8");
  fs.writeFileSync(path.join(tempRoot, "dist", "main", "session-index-worker.mjs"), "// worker", "utf8");

  const sig1 = computeMainArtifactsSignature(tempRoot);
  assert.equal(sig1.includes(":missing"), false);

  fs.writeFileSync(
    path.join(tempRoot, "dist", "main", "index.mjs"),
    "console.log('v2-updated-build');",
    "utf8"
  );
  const sig2 = computeMainArtifactsSignature(tempRoot);
  assert.notEqual(sig1, sig2, "主进程产物变化后指纹必须改变");

  assert.equal(
    decideSystemReloadAction({
      mode: "smart",
      isPackaged: false,
      bootSignature: sig1,
      currentSignature: sig1
    }),
    "reload"
  );
  assert.equal(
    decideSystemReloadAction({
      mode: "smart",
      isPackaged: false,
      bootSignature: sig1,
      currentSignature: sig2
    }),
    "relaunch"
  );
  assert.equal(
    decideSystemReloadAction({
      mode: "smart",
      isPackaged: true,
      bootSignature: sig1,
      currentSignature: sig2
    }),
    "reload"
  );
  assert.equal(
    decideSystemReloadAction({
      mode: "renderer",
      isPackaged: false,
      bootSignature: sig1,
      currentSignature: sig2
    }),
    "reload"
  );
  assert.equal(
    decideSystemReloadAction({
      mode: "relaunch",
      isPackaged: true,
      bootSignature: sig1,
      currentSignature: sig1
    }),
    "relaunch"
  );

  assert.deepEqual(
    buildAppRelaunchOptions({
      execPath: "C:\\Equaxis\\equaxis-desktop.exe",
      argv: ["C:\\Equaxis\\equaxis-desktop.exe", "D:\\repo\\desktop\\dist\\main\\index.mjs", "--hidden", "--foo"]
    }),
    {
      execPath: "C:\\Equaxis\\equaxis-desktop.exe",
      args: ["D:\\repo\\desktop\\dist\\main\\index.mjs", "--foo"]
    }
  );
});

test("W10: 开发守护重启策略、失效 Dev URL 自动降级 equaxis:// 兜底与 dev.mjs 协作协议", async (t) => {
  assert.equal(DEV_SUPERVISOR_RESTART_EXIT_CODE, 75);
  assert.equal(resolveRelaunchStrategy({ EQUAXIS_DEV_SUPERVISOR: "1" }), "supervisor-exit");
  assert.equal(resolveRelaunchStrategy({}), "self-relaunch");

  const devScript = fs.readFileSync(path.join(desktopRoot, "scripts", "dev.mjs"), "utf8");
  assert.ok(devScript.includes('EQUAXIS_DEV_SUPERVISOR: "1"'));
  assert.ok(devScript.includes("DEV_SUPERVISOR_RESTART_EXIT_CODE = 75"));
  assert.ok(devScript.includes("restartRuntimeProcs"));

  const tempUd = createTempDir(t, "equaxis-wm-fallback-");
  const loadedUrls = [];
  let showCount = 0;

  class FallbackFakeWin extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.webContents = {
        isDestroyed: () => this.destroyed,
        setWindowOpenHandler() {},
        on() {}
      };
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isVisible() { return showCount > 0; }
    isFocused() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    isMaximized() { return false; }
    show() { showCount += 1; }
    focus() {}
    moveTop() {}
    setAlwaysOnTop() {}
    async loadURL(url) {
      loadedUrls.push(url);
      if (url.startsWith("http://127.0.0.1:5173")) {
        throw new Error("ERR_CONNECTION_REFUSED (-102) loading 'http://127.0.0.1:5173/'");
      }
    }
  }

  const wm = new WindowManager({
    getUserDataDir: () => tempUd,
    isE2e: true,
    getScreenApi: () => null,
    shouldCloseToTray: () => false,
    buildWindowOptions: (bounds) => ({ ...bounds, show: false }),
    createBrowserWindow: () => new FallbackFakeWin(),
    getEntryTarget: () => ({
      entryUrl: "http://127.0.0.1:5173/",
      fallbackEntryUrl: "equaxis://app/index.html"
    })
  });

  await wm.createPrimaryWindow({ startHidden: false });
  assert.deepEqual(loadedUrls, [
    "http://127.0.0.1:5173/",
    "equaxis://app/index.html"
  ]);
  assert.ok(showCount >= 1, "降级加载 equaxis:// 成功后应正常显示主窗口");

  await wm.openSessionWindow({ sessionId: "sess-fb-1" });
  assert.equal(loadedUrls[2], "http://127.0.0.1:5173/?session=sess-fb-1");
  assert.equal(loadedUrls[3], "equaxis://app/index.html?session=sess-fb-1");
});

test("W11: QuickEntryBinding 与 EQUAXIS_E2E_DISABLE_TRAY 解耦，独立受 EQUAXIS_E2E_DISABLE_QUICK_ENTRY 控制", async (t) => {
  const tmpHome = createTempDir(t, "equaxis-qe-decouple-");
  const e2eHome = path.join(tmpHome, "e2e-home");
  const userDataDir = path.join(e2eHome, "electron-user-data");
  fs.mkdirSync(userDataDir, { recursive: true });

  const prevElectronGlobal = globalThis[ELECTRON_GLOBAL_KEY];
  t.after(() => {
    globalThis[ELECTRON_GLOBAL_KEY] = prevElectronGlobal;
  });

  async function runQuickEntryProbe(envOverrides, registerConflict = false) {
    isolateEnv(t, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      EQUAXIS_HOME: e2eHome,
      EQUAXIS_E2E_HOME: e2eHome,
      PI_CODING_AGENT_DIR: undefined,
      EQUAXIS_HUB_PORT: "0",
      EQUAXIS_MAIN_SKIP_AUTOBOOT: "1",
      ...envOverrides
    });

    const appEmitter = new EventEmitter();
    const handlers = new Map();
    const registeredShortcuts = new Set();
    const windows = [];
    const trays = [];

    class FakeWin extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.visible = Boolean(opts?.show);
        this.bounds = { x: 0, y: 0, width: 1280, height: 800 };
        this.webContents = {
          mainFrame: { url: "equaxis://app/index.html" },
          setWindowOpenHandler() {},
          send() {},
          focus() {},
          isDestroyed: () => false
        };
        windows.push(this);
      }
      isDestroyed() { return false; }
      isVisible() { return this.visible; }
      isFocused() { return false; }
      isMinimized() { return false; }
      isMaximized() { return false; }
      getBounds() { return { ...this.bounds }; }
      getNormalBounds() { return { ...this.bounds }; }
      setBounds(next) { this.bounds = { ...next }; }
      setMinimumSize() {}
      show() { this.visible = true; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      focus() {}
      moveTop() {}
      setAlwaysOnTop() {}
      restore() {}
      maximize() {}
      unmaximize() {}
      setIcon() {}
      setBackgroundColor() {}
      setTitleBarOverlay() {}
      setAppDetails() {}
      flashFrame() {}
      async loadURL() {}
    }
    class FakeTray extends EventEmitter {
      constructor() { super(); trays.push(this); }
      setToolTip() {}
      setContextMenu() {}
      destroy() {}
    }
    class FakeNotification extends EventEmitter { show() {} }
    FakeNotification.isSupported = () => false;

    const mockScreen = new EventEmitter();
    mockScreen.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } });
    mockScreen.getDisplayMatching = () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } });

    let appExited = false;
    const mockApp = Object.assign(appEmitter, {
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      setAppUserModelId() {},
      setPath() {},
      getPath: () => userDataDir,
      getLoginItemSettings: () => ({ wasOpenedAsHidden: false }),
      setLoginItemSettings() {},
      whenReady: async () => {},
      quit() {
        const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
        mockApp.emit("before-quit", ev);
      },
      exit() {
        appExited = true;
      }
    });

    globalThis[ELECTRON_GLOBAL_KEY] = {
      app: mockApp,
      BrowserWindow: FakeWin,
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      globalShortcut: {
        register: (key) => {
          if (registerConflict || registeredShortcuts.has(key)) return false;
          registeredShortcuts.add(key);
          return true;
        },
        unregister: (key) => { registeredShortcuts.delete(key); },
        unregisterAll: () => { registeredShortcuts.clear(); },
        isRegistered: (key) => registeredShortcuts.has(key)
      },
      ipcMain: {
        handle: (channel, fn) => handlers.set(channel, fn)
      },
      Menu: { buildFromTemplate: (tpl) => tpl },
      nativeImage: createDefaultNativeImageStub(),
      nativeTheme: { shouldUseDarkColors: true },
      Notification: FakeNotification,
      powerSaveBlocker: { start: () => 1, isStarted: () => false, stop() {} },
      protocol: { handle() {}, registerSchemesAsPrivileged() {} },
      screen: mockScreen,
      session: { defaultSession: { setProxy: async () => {} } },
      shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder() {} },
      Tray: FakeTray
    };

    await bootstrapElectronApp();
    const win = windows[0];
    assert.ok(win, "应创建托管主窗口");
    const statusHandler = handlers.get("equaxis:quickEntryStatus");
    const status = await statusHandler({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame
    });
    const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    mockApp.emit("before-quit", ev);
    const deadline = Date.now() + 3000;
    while ((!appExited || registeredShortcuts.size > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return { status, traysCreated: trays.length, registeredShortcuts: [...registeredShortcuts] };
  }

  // 1) disableTray=1 但未设置 EQUAXIS_E2E_DISABLE_QUICK_ENTRY -> Tray 关闭但 QuickEntry 正常注册且返回 active
  const resActive = await runQuickEntryProbe({
    EQUAXIS_E2E_DISABLE_TRAY: "1",
    EQUAXIS_E2E_DISABLE_QUICK_ENTRY: undefined
  });
  assert.equal(resActive.traysCreated, 0);
  assert.equal(resActive.status.state, "active");

  // 2) 热键被其他进程占用时诚实返回 unavailable 而非崩溃或伪报 unsupported
  const resConflict = await runQuickEntryProbe(
    { EQUAXIS_E2E_DISABLE_TRAY: "1", EQUAXIS_E2E_DISABLE_QUICK_ENTRY: undefined },
    true
  );
  assert.equal(resConflict.traysCreated, 0);
  assert.equal(resConflict.status.state, "unavailable");

  // 3) 显式设置 EQUAXIS_E2E_DISABLE_QUICK_ENTRY=1 -> 仅此时关闭 QuickEntry 并返回 unsupported
  const resDisabled = await runQuickEntryProbe({
    EQUAXIS_E2E_DISABLE_TRAY: "0",
    EQUAXIS_E2E_DISABLE_QUICK_ENTRY: "1"
  });
  assert.equal(resDisabled.status.state, "unsupported");
});
