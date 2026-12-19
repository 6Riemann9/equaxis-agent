import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

import { withProtocolEsbuildOptions } from "../scripts/protocol-alias.mjs";

const desktopRoot = path.resolve(import.meta.dirname, "..");

async function loadExternalIdeModule() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-ide-"));
  const outFile = path.join(tmpDir, "external-ide.mjs");
  await esbuild({
    entryPoints: [path.join(desktopRoot, "src", "main", "external-ide.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    alias: {
      "#sandbox/spawn-managed": path.resolve(desktopRoot, "..", "packages", "sandbox", "spawn-managed.mjs")
    }
  });
  return {
    mod: await import(pathToFileURL(outFile).href),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test("detectExternalIdes 在 Windows / macOS / Linux 下准确探测 PATH、默认安装位与自定义命令", async () => {
  const { mod, cleanup } = await loadExternalIdeModule();
  try {
    const winFiles = new Set([
      "C:\\Users\\Dev\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd",
      "C:\\Tools\\cursor.cmd",
      "D:\\Custom\\my-ide.exe"
    ]);
    const winIdes = mod.detectExternalIdes({
      platform: "win32",
      homeDir: "C:\\Users\\Dev",
      env: {
        PATH: "C:\\Tools",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        LOCALAPPDATA: "C:\\Users\\Dev\\AppData\\Local"
      },
      customCommand: "D:\\Custom\\my-ide.exe",
      existsSyncImpl: (p) => winFiles.has(p)
    });
    const cursor = winIdes.find((i) => i.id === "cursor");
    const vscode = winIdes.find((i) => i.id === "vscode");
    const custom = winIdes.find((i) => i.id === "custom");
    const zed = winIdes.find((i) => i.id === "zed");
    assert.equal(cursor?.available, true);
    assert.equal(cursor?.command, "C:\\Tools\\cursor.cmd");
    assert.equal(vscode?.available, true);
    assert.equal(
      vscode?.command,
      "C:\\Users\\Dev\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd"
    );
    assert.equal(custom?.available, true);
    assert.equal(custom?.command, "D:\\Custom\\my-ide.exe");
    assert.equal(zed?.available, false);

    // 含 shell 元字符的非法自定义命令不得被判为可用
    const injected = mod.detectExternalIdes({
      platform: "linux",
      homeDir: "/home/dev",
      env: { PATH: "/usr/bin" },
      customCommand: "code; rm -rf /",
      existsSyncImpl: () => true
    });
    assert.equal(injected.find((i) => i.id === "custom")?.available, false);

    // macOS 默认 /Applications 探测
    const macFiles = new Set(["/Applications/Zed.app/Contents/MacOS/cli"]);
    const macIdes = mod.detectExternalIdes({
      platform: "darwin",
      homeDir: "/Users/dev",
      env: { PATH: "" },
      existsSyncImpl: (p) => macFiles.has(p)
    });
    assert.equal(macIdes.find((i) => i.id === "zed")?.available, true);
    assert.equal(
      macIdes.find((i) => i.id === "zed")?.command,
      "/Applications/Zed.app/Contents/MacOS/cli"
    );
  } finally {
    cleanup();
  }
});

test("buildExternalIdeArgs 按各 IDE 约定生成精准 file:line[:col] 参数且目录/非法行号不附带行号", async () => {
  const { mod, cleanup } = await loadExternalIdeModule();
  try {
    assert.deepEqual(
      mod.buildExternalIdeArgs("vscode", "/repo/src/app.ts", {
        isDirectory: false,
        line: 42,
        column: 7
      }),
      ["--goto", "/repo/src/app.ts:42:7"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("cursor", "C:\\repo\\main.ts", {
        isDirectory: false,
        line: 15
      }),
      ["--goto", "C:\\repo\\main.ts:15"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("zed", "/repo/lib.rs", {
        isDirectory: false,
        line: 88,
        column: 3
      }),
      ["/repo/lib.rs:88:3"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("webstorm", "/repo/index.ts", {
        isDirectory: false,
        line: 12,
        column: 4
      }),
      ["--line", "12", "--column", "4", "/repo/index.ts"]
    );
    // 目录与非法行号不附带 --goto / --line
    assert.deepEqual(
      mod.buildExternalIdeArgs("vscode", "/repo", { isDirectory: true, line: 10 }),
      ["/repo"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("vscode", "/repo/a.ts", { isDirectory: false, line: 0 }),
      ["/repo/a.ts"]
    );
    // Terminal / Git Bash / WSL 打开文件时自动取父目录并生成各自目录参数
    assert.deepEqual(
      mod.buildExternalIdeArgs("terminal", "C:\\repo\\src\\a.ts", {
        isDirectory: false,
        command: "C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"
      }),
      ["-d", path.dirname("C:\\repo\\src\\a.ts")]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("terminal", "/repo/src/a.ts", {
        isDirectory: false,
        command: "/usr/bin/gnome-terminal"
      }),
      ["--working-directory", path.dirname("/repo/src/a.ts")]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("terminal", "/repo", {
        isDirectory: true,
        command: "/usr/bin/open"
      }),
      ["-a", "Terminal", "/repo"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("git-bash", "C:\\repo", { isDirectory: true }),
      ["--cd=C:\\repo"]
    );
    assert.deepEqual(
      mod.buildExternalIdeArgs("wsl", "C:\\repo", { isDirectory: true }),
      ["--cd", "C:\\repo"]
    );
  } finally {
    cleanup();
  }
});

test("launchExternalIde 遵守优先级、传递 detached/windowsHide 并在即时 ENOENT 时真实拒错", async () => {
  const { mod, cleanup } = await loadExternalIdeModule();
  try {
    const detectedIdes = [
      { id: "cursor", label: "Cursor", command: "C:\\cursor.cmd", available: true, supportsLineJump: true },
      { id: "vscode", label: "VS Code", command: "C:\\code.cmd", available: true, supportsLineJump: true }
    ];

    const calls = [];
    const spawnSuccess = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.unref = () => {
        calls[calls.length - 1].unreffed = true;
      };
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };

    const res = await mod.launchExternalIde({
      targetPath: "C:\\repo\\src\\index.ts",
      isDirectory: false,
      line: 27,
      preferredIde: "vscode",
      detectedIdes,
      spawnManagedImpl: spawnSuccess
    });

    assert.equal(res.ok, true);
    assert.equal(res.ideId, "vscode");
    assert.equal(res.line, 27);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "C:\\code.cmd");
    assert.deepEqual(calls[0].args, ["--goto", "C:\\repo\\src\\index.ts:27"]);
    assert.equal(calls[0].options.detached, true);
    assert.equal(calls[0].options.windowsHide, true);
    assert.equal(calls[0].unreffed, true);

    // 即时 spawn ENOENT 必须 reject 而非静默成功
    const spawnFail = () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    };
    await assert.rejects(
      () =>
        mod.launchExternalIde({
          targetPath: "C:\\repo\\src\\index.ts",
          isDirectory: false,
          detectedIdes,
          spawnManagedImpl: spawnFail
        }),
      /ENOENT/
    );

    // 未安装任何 IDE 时报错清晰
    await assert.rejects(
      () =>
        mod.launchExternalIde({
          targetPath: "C:\\repo\\src\\index.ts",
          isDirectory: false,
          detectedIdes: [{ id: "vscode", label: "VS Code", command: "code", available: false, supportsLineJump: true }],
          spawnManagedImpl: spawnSuccess
        }),
      /No supported external IDE found/
    );
  } finally {
    cleanup();
  }
});

test("DesktopRuntime.systemOpenInIde 强制校验工作区 canonical 边界并拒绝越界路径", async () => {
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-ext-ide-rt-"));
  const outFile = path.join(tmpDir, "desktop-runtime.mjs");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ws-auth-"));
  try {
    await esbuild(
      withProtocolEsbuildOptions({
        entryPoints: [path.join(desktopRoot, "src", "main", "desktop-runtime.ts")],
        outfile: outFile,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external"
      })
    );
    const { DesktopRuntime } = await import(pathToFileURL(outFile).href);
    assert.equal(typeof DesktopRuntime, "function");

    const workspaceDir = path.join(tmpRoot, "workspace");
    const outsideFile = path.join(tmpRoot, "outside-secret.txt");
    const settingsFile = path.join(tmpRoot, "settings.json");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(outsideFile, "secret", "utf8");

    const runtime = new DesktopRuntime({
      defaultCwd: workspaceDir,
      settingsFile,
      projectsFile: path.join(tmpRoot, "projects.json")
    });
    try {
      // 越界文件必须直接被工作区边界拒绝
      await assert.rejects(
        () => runtime.systemOpenInIde({ path: outsideFile }),
        /Refusing to open path outside authorized Equaxis directories/
      );
      // NUL 字节与空路径拒绝
      await assert.rejects(
        () => runtime.systemOpenInIde({ path: "foo\0bar" }),
        /Target path is required/
      );
      // 工作区内不存在的文件拒绝
      await assert.rejects(
        () => runtime.systemOpenInIde({ path: path.join(workspaceDir, "missing.ts") }),
        /Target path does not exist/
      );
      // systemListExternalIdes 正常返回结构
      const list = await runtime.systemListExternalIdes();
      assert.equal(Array.isArray(list.ides), true);
      assert.equal(list.preferredIde, "auto");
    } finally {
      await runtime.dispose?.().catch(() => undefined);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("auto 偏好优先选择非终端图形 IDE，不把系统终端当默认编辑器", async () => {
  const { mod, cleanup } = await loadExternalIdeModule();
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-renderer-ide-"));
  const rendererOut = path.join(tmpDir, "renderer-external-ide.mjs");
  try {
    await esbuild({
      entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "external-ide.ts")],
      outfile: rendererOut,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external"
    });
    const rendererMod = await import(pathToFileURL(rendererOut).href);

    const spawned = [];
    const spawnSuccess = (cmd, args) => {
      spawned.push({ cmd, args });
      const child = new EventEmitter();
      child.unref = () => {};
      return child;
    };

    const mixedIdes = [
      { id: "terminal", label: "PowerShell", command: "pwsh.exe", available: true, supportsLineJump: false },
      { id: "git-bash", label: "Git Bash", command: "bash.exe", available: true, supportsLineJump: false },
      { id: "vscode", label: "VS Code", command: "code.cmd", available: true, supportsLineJump: true }
    ];
    const autoLaunch = await mod.launchExternalIde({
      targetPath: "C:\\repo\\src\\index.ts",
      isDirectory: false,
      preferredIde: "auto",
      detectedIdes: mixedIdes,
      spawnManagedImpl: spawnSuccess
    });
    assert.equal(autoLaunch.ideId, "vscode");
    assert.equal(spawned.at(-1)?.cmd, "code.cmd");
    assert.equal(rendererMod.resolvePreferredExternalIde(mixedIdes, "auto")?.id, "vscode");

    // 显式指定 terminal 时允许启动终端
    const explicitTerminal = await mod.launchExternalIde({
      targetPath: "C:\\repo",
      isDirectory: true,
      ideId: "terminal",
      detectedIdes: mixedIdes,
      spawnManagedImpl: spawnSuccess
    });
    assert.equal(explicitTerminal.ideId, "terminal");
    assert.equal(rendererMod.resolvePreferredExternalIde(mixedIdes, "terminal")?.id, "terminal");

    // 仅终端可用时：主进程 auto 回退与前端首选解析都不把终端当作默认图形 IDE
    const terminalOnly = [
      { id: "terminal", label: "PowerShell", command: "pwsh.exe", available: true, supportsLineJump: false },
      { id: "vscode", label: "VS Code", command: "code.cmd", available: false, supportsLineJump: true }
    ];
    await assert.rejects(
      () =>
        mod.launchExternalIde({
          targetPath: "C:\\repo\\src\\index.ts",
          isDirectory: false,
          preferredIde: "auto",
          detectedIdes: terminalOnly,
          spawnManagedImpl: spawnSuccess
        }),
      /No supported external IDE found/
    );
    assert.equal(rendererMod.resolvePreferredExternalIde(terminalOnly, "auto"), null);
  } finally {
    cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("equaxis:openPath 将相对路径基于当前活动工作区解析并拦截相对越界", async () => {
  const tmpDir = fs.mkdtempSync(path.join(desktopRoot, ".tmp-ipc-openpath-"));
  const outFile = path.join(tmpDir, "ipc-handlers.mjs");
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-openpath-ws-"));
  const handlers = new Map();
  const openedPaths = [];
  const revealedPaths = [];
  globalThis.__equaxisTestElectron = {
    handlers,
    openedPaths,
    revealedPaths
  };
  try {
    const electronStubPlugin = {
      name: "electron-stub",
      setup(buildApi) {
        buildApi.onResolve({ filter: /^electron$/ }, () => ({
          path: "electron",
          namespace: "electron-stub"
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "electron-stub" }, () => ({
          contents: [
            "export const app = { isPackaged: false, getPath: () => '', getVersion: () => '1.5.0' };",
            "export const BrowserWindow = { fromWebContents: () => null };",
            "export const ipcMain = { handle: (ch, fn) => { globalThis.__equaxisTestElectron.handlers.set(ch, fn); } };",
            "export const shell = {",
            "  openExternal: async () => {},",
            "  openPath: async (p) => { globalThis.__equaxisTestElectron.openedPaths.push(p); return ''; },",
            "  showItemInFolder: (p) => { globalThis.__equaxisTestElectron.revealedPaths.push(p); }",
            "};",
            "export const clipboard = { readText: () => '', writeText: () => {} };",
            "export default { app, BrowserWindow, ipcMain, shell, clipboard };"
          ].join("\n"),
          loader: "js"
        }));
      }
    };
    await esbuild(
      withProtocolEsbuildOptions({
        entryPoints: [path.join(desktopRoot, "src", "main", "ipc-handlers.ts")],
        outfile: outFile,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        plugins: [electronStubPlugin]
      })
    );
    const { registerIpcHandlers } = await import(pathToFileURL(outFile).href);

    const projectA = path.join(wsRoot, "project-a");
    const projectB = path.join(wsRoot, "project-b");
    fs.mkdirSync(path.join(projectA, "src"), { recursive: true });
    fs.mkdirSync(path.join(projectB, "src"), { recursive: true });
    const fileInB = path.join(projectB, "src", "target.ts");
    const outsideFile = path.join(wsRoot, "outside-secret.txt");
    fs.writeFileSync(fileInB, "export const b = 1;\n", "utf8");
    fs.writeFileSync(outsideFile, "secret", "utf8");

    const runtime = {
      defaultCwd: projectA,
      getActiveWorkspaceCwd: () => projectB,
      getAuthorizedWorkspaceRoots: () => [projectA, projectB],
      isAuthorizedReadPath: () => false,
      settingsGet: async () => ({ cowork: { artifactsDir: projectA } })
    };
    const mainFrame = { url: "equaxis://app/index.html", parent: null };
    const fakeSender = {
      id: 1,
      getURL: () => "equaxis://app/index.html",
      mainFrame
    };
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: fakeSender
    };
    const fakeEvent = {
      senderFrame: mainFrame,
      sender: fakeSender
    };

    registerIpcHandlers(runtime, () => fakeWindow);

    const openPathHandler = handlers.get("equaxis:openPath");
    assert.equal(typeof openPathHandler, "function");

    // 传入相对路径时必须解析到 activeWorkspaceCwd (projectB)，而非 defaultCwd (projectA) 或 process.cwd()
    await openPathHandler(fakeEvent, "src/target.ts", { mode: "open" });
    assert.equal(openedPaths.length, 1);
    assert.equal(fs.realpathSync.native(openedPaths[0]), fs.realpathSync.native(fileInB));

    // 默认 reveal 模式
    await openPathHandler(fakeEvent, "src/target.ts");
    assert.equal(revealedPaths.length, 1);
    assert.equal(fs.realpathSync.native(revealedPaths[0]), fs.realpathSync.native(fileInB));

    // 相对越界必须被拒绝
    await assert.rejects(
      () => openPathHandler(fakeEvent, "../outside-secret.txt", { mode: "open" }),
      /Refusing to open path outside authorized Equaxis directories/
    );
  } finally {
    delete globalThis.__equaxisTestElectron;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});
