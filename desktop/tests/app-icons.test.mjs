import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
