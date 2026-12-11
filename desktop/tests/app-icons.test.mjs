import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  buildAppIconSvg,
  encodeIcns,
  encodeIco,
  ICNS_CHUNKS,
  ICO_SIZES
} from "../scripts/generate-icons.mjs";
import {
  runReleaseSigningVerification,
  verifyDesktopBuildConfig
} from "../scripts/verify-release-signing.mjs";
import { ensureBrandedWindowsDevElectron } from "../scripts/windows-dev-brand.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const buildDir = path.join(desktopRoot, "build");

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(buf, label) {
  assert.ok(buf.length >= 24, `${label} 字节长度不足 24`);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${label} PNG 签名无效`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `${label} 首 chunk 非 IHDR`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

test("desktop/build 全部品牌 PNG / ICO / ICNS 图标文件存在、尺寸精确且魔数合法", () => {
  const expectedPngs = [
    { file: "icon.png", size: 512 },
    { file: "icon-256.png", size: 256 },
    { file: "tray-icon-16.png", size: 16 },
    { file: "tray-icon-32.png", size: 32 }
  ];

  for (const item of expectedPngs) {
    const filePath = path.join(buildDir, item.file);
    assert.ok(fs.existsSync(filePath), `缺少 PNG 图标文件: ${filePath}`);
    const buf = fs.readFileSync(filePath);
    const dims = readPngDimensions(buf, item.file);
    assert.deepEqual(dims, { width: item.size, height: item.size }, `${item.file} 尺寸不匹配`);
  }

  // 验证 icon.ico 包含 7 帧 PNG-encoded 数据且尺寸覆盖 16..256
  const icoPath = path.join(buildDir, "icon.ico");
  assert.ok(fs.existsSync(icoPath), "缺少 Windows icon.ico");
  const icoBuf = fs.readFileSync(icoPath);
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1);
  const icoCount = icoBuf.readUInt16LE(4);
  assert.equal(icoCount, ICO_SIZES.length, "icon.ico 帧数与预期不符");

  const parsedIcoSizes = [];
  for (let i = 0; i < icoCount; i += 1) {
    const entryOffset = 6 + i * 16;
    const rawW = icoBuf.readUInt8(entryOffset);
    const rawH = icoBuf.readUInt8(entryOffset + 1);
    const w = rawW === 0 ? 256 : rawW;
    const h = rawH === 0 ? 256 : rawH;
    const bytesInRes = icoBuf.readUInt32LE(entryOffset + 8);
    const imgOffset = icoBuf.readUInt32LE(entryOffset + 12);
    const frameBuf = icoBuf.subarray(imgOffset, imgOffset + bytesInRes);
    const frameDims = readPngDimensions(frameBuf, `ico[${w}]`);
    assert.deepEqual(frameDims, { width: w, height: h });
    parsedIcoSizes.push(w);
  }
  assert.deepEqual(parsedIcoSizes, ICO_SIZES);

  // 验证 icon.icns 包含 7 个标准 icp4..ic10 PNG chunks
  const icnsPath = path.join(buildDir, "icon.icns");
  assert.ok(fs.existsSync(icnsPath), "缺少 macOS icon.icns");
  const icnsBuf = fs.readFileSync(icnsPath);
  assert.equal(icnsBuf.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(icnsBuf.readUInt32BE(4), icnsBuf.length);

  let cursor = 8;
  const parsedChunks = [];
  while (cursor < icnsBuf.length) {
    const chunkType = icnsBuf.subarray(cursor, cursor + 4).toString("ascii");
    const chunkLen = icnsBuf.readUInt32BE(cursor + 4);
    assert.ok(chunkLen > 8, `ICNS chunk ${chunkType} 长度非法`);
    const payload = icnsBuf.subarray(cursor + 8, cursor + chunkLen);
    const dims = readPngDimensions(payload, `icns:${chunkType}`);
    parsedChunks.push({ type: chunkType, size: dims.width });
    cursor += chunkLen;
  }
  assert.equal(cursor, icnsBuf.length);
  assert.deepEqual(
    parsedChunks,
    ICNS_CHUNKS.map((c) => ({ type: c.type, size: c.size }))
  );
});

test("encodeIco / encodeIcns / buildAppIconSvg 纯函数行为与缺失图标门禁拦截", () => {
  const markSvg = fs.readFileSync(path.join(repoRoot, "assets", "equaxis-mark-dark.svg"), "utf8");
  const appSvg = buildAppIconSvg(markSvg);
  assert.ok(appSvg.includes('<rect width="100" height="100" rx="22" fill="#0C0D10"/>'));

  const makeFakePng = (w, h) => {
    const ihdr = Buffer.alloc(24);
    PNG_SIG.copy(ihdr, 0);
    ihdr.write("IHDR", 12, 4, "ascii");
    ihdr.writeUInt32BE(w, 16);
    ihdr.writeUInt32BE(h, 20);
    return ihdr;
  };

  const ico = encodeIco([
    { size: 32, buffer: makeFakePng(32, 32) },
    { size: 16, buffer: makeFakePng(16, 16) }
  ]);
  assert.equal(ico.readUInt16LE(4), 2);
  assert.equal(ico.readUInt8(6), 16);
  assert.equal(ico.readUInt8(22), 32);

  const pngMap = new Map(ICNS_CHUNKS.map((c) => [c.size, makeFakePng(c.size, c.size)]));
  const icns = encodeIcns(pngMap);
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length);

  // 静态门禁验证缺失三端图标配置时拦截
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
  assert.ok(runReleaseSigningVerification({ repoRoot, mode: "static" }).ok);

  const noWinIconPkg = structuredClone(desktopPkg);
  delete noWinIconPkg.build.win.icon;
  assert.throws(() => verifyDesktopBuildConfig(noWinIconPkg), /win\.icon/);

  const noMacIconPkg = structuredClone(desktopPkg);
  delete noMacIconPkg.build.mac.icon;
  assert.throws(() => verifyDesktopBuildConfig(noMacIconPkg), /mac\.icon/);

  const noLinuxIconPkg = structuredClone(desktopPkg);
  delete noLinuxIconPkg.build.linux.icon;
  assert.throws(() => verifyDesktopBuildConfig(noLinuxIconPkg), /linux\.icon/);
});

test("buildWindowsAumidRegistryCommands 与 registerWindowsAppUserModelMetadata 正确校验参数并调用 reg.exe", async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-aumid-test-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const electronStubPlugin = {
    name: "electron-stub",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^electron$/ }, () => ({
        path: "electron",
        namespace: "electron-stub"
      }));
      buildApi.onLoad({ filter: /.*/, namespace: "electron-stub" }, () => ({
        contents:
          "export const nativeImage = { createEmpty: () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) };",
        loader: "js"
      }));
    }
  };

  await build({
    entryPoints: {
      "windows-aumid": path.join(desktopRoot, "src", "main", "windows-aumid.ts"),
      "app-icons": path.join(desktopRoot, "src", "main", "app-icons.ts")
    },
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [electronStubPlugin],
    logLevel: "silent"
  });

  const {
    buildWindowsAumidRegistryCommands,
    cleanupStaleElectronAumidShortcut,
    registerWindowsAppUserModelMetadata,
    resolveWindowsRelaunchCommand
  } = await import(pathToFileURL(path.join(outDir, "windows-aumid.mjs")).href);
  const { resolveNotificationIconPath } = await import(
    pathToFileURL(path.join(outDir, "app-icons.mjs")).href
  );

  // 1. 生成包含 DisplayName、IconUri、IconBackgroundColor 的命令参数
  const withIconCmds = buildWindowsAumidRegistryCommands({
    appUserModelId: "dev.equaxis.desktop.live",
    displayName: "Equaxis Desktop",
    iconPath: "D:\\test\\equaxis-agent\\desktop\\dist\\main\\assets\\icon-256.png"
  });
  assert.deepEqual(withIconCmds, [
    [
      "add",
      "HKCU\\Software\\Classes\\AppUserModelId\\dev.equaxis.desktop.live",
      "/v",
      "DisplayName",
      "/t",
      "REG_SZ",
      "/d",
      "Equaxis Desktop",
      "/f"
    ],
    [
      "add",
      "HKCU\\Software\\Classes\\AppUserModelId\\dev.equaxis.desktop.live",
      "/v",
      "IconUri",
      "/t",
      "REG_SZ",
      "/d",
      "D:\\test\\equaxis-agent\\desktop\\dist\\main\\assets\\icon-256.png",
      "/f"
    ],
    [
      "add",
      "HKCU\\Software\\Classes\\AppUserModelId\\dev.equaxis.desktop.live",
      "/v",
      "IconBackgroundColor",
      "/t",
      "REG_SZ",
      "/d",
      "0",
      "/f"
    ]
  ]);

  // 2. 无 iconPath 时仅写入 DisplayName
  const displayOnlyCmds = buildWindowsAumidRegistryCommands({
    appUserModelId: "dev.equaxis.desktop",
    displayName: "Equaxis Desktop"
  });
  assert.equal(displayOnlyCmds.length, 1);

  // 3. 拒绝非法 AUMID 与空显示名称
  for (const badId of ["", "bad id", "a\\b", "dev.equaxis&calc", "../foo"]) {
    assert.throws(
      () =>
        buildWindowsAumidRegistryCommands({
          appUserModelId: badId,
          displayName: "Equaxis Desktop"
        }),
      /Invalid Windows AppUserModelId/
    );
  }
  assert.throws(
    () =>
      buildWindowsAumidRegistryCommands({
        appUserModelId: "dev.equaxis.desktop.live",
        displayName: "   "
      }),
    /displayName/
  );

  // 4. mock execFileImpl 验证按序执行与异常安全降级
  const recordedCalls = [];
  const ok = await registerWindowsAppUserModelMetadata({
    appUserModelId: "dev.equaxis.desktop.live",
    displayName: "Equaxis Desktop",
    iconPath: "C:\\Equaxis\\icon-256.png",
    execFileImpl: async (file, args, options) => {
      recordedCalls.push({ file, args, options });
    }
  });
  assert.equal(ok, true);
  assert.equal(recordedCalls.length, 3);
  assert.equal(recordedCalls[0].file, "reg.exe");
  assert.equal(recordedCalls[0].options.windowsHide, true);

  const failed = await registerWindowsAppUserModelMetadata({
    appUserModelId: "dev.equaxis.desktop.live",
    displayName: "Equaxis Desktop",
    iconPath: "C:\\Equaxis\\icon-256.png",
    execFileImpl: async () => {
      throw new Error("reg access denied");
    }
  });
  assert.equal(failed, false);

  // 5. 验证 resolveNotificationIconPath 在非 ASAR 源码目录返回实际存在的 icon-256.png
  const resolvedPng = resolveNotificationIconPath(path.join(desktopRoot, "src", "main"), outDir);
  assert.ok(resolvedPng && fs.existsSync(resolvedPng));
  assert.equal(path.basename(resolvedPng), "icon-256.png");

  // 6. 验证 resolveWindowsRelaunchCommand 三种分支
  assert.equal(
    resolveWindowsRelaunchCommand({
      envCommand: 'wscript.exe //Nologo "C:\\Users\\demo\\.equaxis\\launcher\\launch-equaxis-live.vbs"',
      isPackaged: false,
      execPath: "C:\\electron.exe",
      mainEntryPath: "C:\\index.mjs"
    }),
    'wscript.exe //Nologo "C:\\Users\\demo\\.equaxis\\launcher\\launch-equaxis-live.vbs"'
  );
  assert.equal(
    resolveWindowsRelaunchCommand({
      isPackaged: true,
      execPath: "C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe",
      mainEntryPath: "C:\\resources\\app.asar\\dist\\main\\index.mjs"
    }),
    '"C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe"'
  );
  assert.equal(
    resolveWindowsRelaunchCommand({
      envCommand: "   ",
      isPackaged: false,
      execPath: "D:\\equaxis\\EquaxisDesktop.exe",
      mainEntryPath: "D:\\equaxis\\dist\\main\\index.mjs"
    }),
    '"D:\\equaxis\\EquaxisDesktop.exe" "D:\\equaxis\\dist\\main\\index.mjs"'
  );

  // 7. 验证 cleanupStaleElectronAumidShortcut 仅删除带同 AUMID + electron.exe 且无 icon.ico 的脏 Electron.lnk
  const menuCustomDir = path.join(outDir, "menu-custom");
  fs.mkdirSync(menuCustomDir, { recursive: true });
  const customShortcut = path.join(menuCustomDir, "Electron.lnk");
  fs.writeFileSync(
    customShortcut,
    Buffer.concat([
      Buffer.from("C:\\tools\\electron.exe\0", "utf16le"),
      Buffer.from([0x01]),
      Buffer.from("dev.equaxis.desktop.live\0desktop\\build\\icon.ico\0", "utf16le")
    ])
  );
  assert.equal(
    cleanupStaleElectronAumidShortcut({
      appUserModelId: "dev.equaxis.desktop.live",
      startMenuProgramsDir: menuCustomDir
    }),
    false,
    "含自定义 icon.ico 的快捷方式不得被误删"
  );
  assert.equal(fs.existsSync(customShortcut), true);

  const menuOtherAumidDir = path.join(outDir, "menu-other-aumid");
  fs.mkdirSync(menuOtherAumidDir, { recursive: true });
  const otherShortcut = path.join(menuOtherAumidDir, "Electron.lnk");
  fs.writeFileSync(
    otherShortcut,
    Buffer.from("C:\\tools\\electron.exe\0com.other.app\0", "utf16le")
  );
  assert.equal(
    cleanupStaleElectronAumidShortcut({
      appUserModelId: "dev.equaxis.desktop.live",
      startMenuProgramsDir: menuOtherAumidDir
    }),
    false,
    "不同 AUMID 的 Electron.lnk 不得被误删"
  );
  assert.equal(fs.existsSync(otherShortcut), true);

  // 偶字节与奇字节偏移混合编码的脏 Electron.lnk 均应被清除
  const menuStaleDir = path.join(outDir, "menu-stale");
  fs.mkdirSync(menuStaleDir, { recursive: true });
  const staleShortcut = path.join(menuStaleDir, "Electron.lnk");
  fs.writeFileSync(
    staleShortcut,
    Buffer.concat([
      Buffer.from("C:\\equaxis-agent\\desktop\\node_modules\\electron\\dist\\electron.exe\0", "utf16le"),
      Buffer.from([0x5a]),
      Buffer.from("dev.equaxis.desktop.live\0", "utf16le")
    ])
  );
  assert.equal(
    cleanupStaleElectronAumidShortcut({
      appUserModelId: "dev.equaxis.desktop.live",
      startMenuProgramsDir: menuStaleDir
    }),
    true,
    "命中同 AUMID + electron.exe 且无自定义 icon.ico 的脏 Electron.lnk 应被清除"
  );
  assert.equal(fs.existsSync(staleShortcut), false);
});

test("ensureBrandedWindowsDevElectron 按指纹缓存品牌化开发二进制并安全处理异常回退", async (t) => {
  const tmpDesktop = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-dev-brand-"));
  t.after(() => fs.rmSync(tmpDesktop, { recursive: true, force: true }));

  const distDir = path.join(tmpDesktop, "node_modules", "electron", "dist");
  const buildDirTmp = path.join(tmpDesktop, "build");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(buildDirTmp, { recursive: true });
  fs.writeFileSync(path.join(tmpDesktop, "package.json"), JSON.stringify({ version: "1.5.0" }), "utf8");
  const fakeElectronExe = path.join(distDir, "electron.exe");
  const fakeIcon = path.join(buildDirTmp, "icon.ico");
  fs.writeFileSync(fakeElectronExe, "electron-binary-v1", "utf8");
  fs.writeFileSync(fakeIcon, "ico-bytes-v1", "utf8");

  // 1. 非 win32 平台直接返回 null 且不执行复制/打补丁
  let patchCount = 0;
  const darwinRes = await ensureBrandedWindowsDevElectron({
    desktopRoot: tmpDesktop,
    platform: "darwin",
    patchImpl: async () => {
      patchCount += 1;
    }
  });
  assert.equal(darwinRes, null);
  assert.equal(patchCount, 0);

  // 2. win32 首次运行复制生成 equaxis-desktop.exe 并执行 patchImpl，二次调用命中缓存跳过
  const expectedBranded = path.join(distDir, "equaxis-desktop.exe");
  const firstRes = await ensureBrandedWindowsDevElectron({
    desktopRoot: tmpDesktop,
    platform: "win32",
    patchImpl: async ({ exePath, productName, exeName, version }) => {
      patchCount += 1;
      assert.equal(productName, "Equaxis Desktop");
      assert.equal(exeName, "equaxis-desktop.exe");
      assert.equal(version, "1.5.0");
      fs.appendFileSync(exePath, "+branded", "utf8");
    }
  });
  assert.equal(firstRes, expectedBranded);
  assert.equal(patchCount, 1);
  assert.equal(fs.readFileSync(expectedBranded, "utf8"), "electron-binary-v1+branded");
  assert.equal(fs.existsSync(fakeElectronExe), true);
  assert.equal(fs.readFileSync(fakeElectronExe, "utf8"), "electron-binary-v1");

  const secondRes = await ensureBrandedWindowsDevElectron({
    desktopRoot: tmpDesktop,
    platform: "win32",
    patchImpl: async () => {
      patchCount += 1;
    }
  });
  assert.equal(secondRes, expectedBranded);
  assert.equal(patchCount, 1, "命中品牌指纹缓存后不应重复打补丁");

  // 3. icon 内容/尺寸变更触发重建；若 patchImpl 抛错则清理临时文件并安全回退
  fs.writeFileSync(fakeIcon, "ico-bytes-v2-changed", "utf8");
  const thirdRes = await ensureBrandedWindowsDevElectron({
    desktopRoot: tmpDesktop,
    platform: "win32",
    patchImpl: async ({ exePath }) => {
      patchCount += 1;
      fs.appendFileSync(exePath, "+branded-v2", "utf8");
    }
  });
  assert.equal(thirdRes, expectedBranded);
  assert.equal(patchCount, 2);
  assert.equal(fs.readFileSync(expectedBranded, "utf8"), "electron-binary-v1+branded-v2");

  // 4. 初次即失败（尚无旧 brandedExe）时清理 tmp 文件并安全返回 null
  fs.unlinkSync(expectedBranded);
  fs.unlinkSync(path.join(distDir, ".equaxis-dev-brand-stamp.json"));
  const failRes = await ensureBrandedWindowsDevElectron({
    desktopRoot: tmpDesktop,
    platform: "win32",
    patchImpl: async () => {
      throw new Error("mock patch failure");
    }
  });
  assert.equal(failRes, null);
  const leftoverTmp = fs.readdirSync(distDir).filter((n) => n.includes(".tmp-"));
  assert.deepEqual(leftoverTmp, []);
});
