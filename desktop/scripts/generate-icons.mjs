#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

export const ICNS_CHUNKS = [
  { size: 16, type: "icp4" },
  { size: 32, type: "icp5" },
  { size: 64, type: "icp6" },
  { size: 128, type: "ic07" },
  { size: 256, type: "ic08" },
  { size: 512, type: "ic09" },
  { size: 1024, type: "ic10" }
];

const ALL_RENDER_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertPngBuffer(buffer, label) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`无效 PNG 图像缓冲区: ${label}`);
  }
}

/**
 * 将指定尺寸的 RGBA 像素缓冲区编码为 Windows 标准 32-bit BMP DIB 图标帧
 * （BITMAPINFOHEADER 40 字节 + 自底向上 BGRA XOR 位图 + 自底向上 1-bit AND 透明掩码）。
 * @param {number} size
 * @param {Buffer} rgbaBuffer
 * @returns {Buffer}
 */
export function encodeBmpDibIconFrame(size, rgbaBuffer) {
  if (!Number.isInteger(size) || size <= 0 || size >= 256) {
    throw new Error(`BMP DIB 图标帧尺寸越界（仅支持 1..255）: ${size}`);
  }
  const expectedBytes = size * size * 4;
  if (!Buffer.isBuffer(rgbaBuffer) || rgbaBuffer.length !== expectedBytes) {
    throw new Error(`BMP DIB 像素缓冲区长度不匹配: 预期 ${expectedBytes}，实际 ${rgbaBuffer?.length ?? 0}`);
  }

  const xorSize = expectedBytes;
  const maskRowStride = Math.ceil(size / 32) * 4;
  const maskSize = maskRowStride * size;

  // BITMAPINFOHEADER（biHeight 为 XOR 与 AND 两部分高度之和，即 size * 2）
  const bih = Buffer.alloc(40);
  bih.writeUInt32LE(40, 0); // biSize
  bih.writeInt32LE(size, 4); // biWidth
  bih.writeInt32LE(size * 2, 8); // biHeight
  bih.writeUInt16LE(1, 12); // biPlanes
  bih.writeUInt16LE(32, 14); // biBitCount
  bih.writeUInt32LE(0, 16); // biCompression = BI_RGB
  bih.writeUInt32LE(xorSize + maskSize, 20); // biSizeImage

  const xorPixels = Buffer.alloc(xorSize);
  const andMask = Buffer.alloc(maskSize);

  for (let rowIdx = 0; rowIdx < size; rowIdx += 1) {
    const srcY = size - 1 - rowIdx;
    const dstXorRowOffset = rowIdx * size * 4;
    const dstMaskRowOffset = rowIdx * maskRowStride;
    for (let x = 0; x < size; x += 1) {
      const srcOffset = (srcY * size + x) * 4;
      const r = rgbaBuffer[srcOffset];
      const g = rgbaBuffer[srcOffset + 1];
      const b = rgbaBuffer[srcOffset + 2];
      const a = rgbaBuffer[srcOffset + 3];

      const dstOffset = dstXorRowOffset + x * 4;
      xorPixels[dstOffset] = b;
      xorPixels[dstOffset + 1] = g;
      xorPixels[dstOffset + 2] = r;
      xorPixels[dstOffset + 3] = a;

      // 完全透明像素置位 1-bit AND 掩码（MSB 在前），其余保持 0
      if (a === 0) {
        andMask[dstMaskRowOffset + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([bih, xorPixels, andMask]);
}

/**
 * 将多尺寸图标条目组装为 Windows 混合格式 ICO 二进制：
 * 当提供 rgba 且尺寸 < 256 时编码为标准 32-bit BMP DIB 帧，否则使用 PNG 帧（256px 及向后兼容场景）。
 * @param {Array<{ size: number; buffer: Buffer; rgba?: Buffer | null }>} pngEntries
 * @returns {Buffer}
 */
export function encodeIco(pngEntries) {
  if (!Array.isArray(pngEntries) || pngEntries.length === 0) {
    throw new Error("encodeIco 需要至少 1 个尺寸条目");
  }

  const normalized = [...pngEntries].sort((a, b) => a.size - b.size);
  const headerSize = 6;
  const entrySize = 16;
  const dirSize = headerSize + entrySize * normalized.length;

  const header = Buffer.alloc(dirSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // image type: 1 = ICO
  header.writeUInt16LE(normalized.length, 4);

  let offset = dirSize;
  const payloads = [];

  for (let i = 0; i < normalized.length; i += 1) {
    const { size, buffer, rgba } = normalized[i];
    if (!Number.isInteger(size) || size <= 0 || size > 256) {
      throw new Error(`ICO 帧尺寸越界: ${size}`);
    }

    let frameBuffer;
    if (size < 256 && Buffer.isBuffer(rgba)) {
      frameBuffer = encodeBmpDibIconFrame(size, rgba);
    } else {
      assertPngBuffer(buffer, `ico:${size}`);
      frameBuffer = buffer;
    }

    const entryPos = headerSize + i * entrySize;
    header.writeUInt8(size === 256 ? 0 : size, entryPos + 0); // width (0 表示 256)
    header.writeUInt8(size === 256 ? 0 : size, entryPos + 1); // height
    header.writeUInt8(0, entryPos + 2); // color palette count
    header.writeUInt8(0, entryPos + 3); // reserved
    header.writeUInt16LE(1, entryPos + 4); // planes
    header.writeUInt16LE(32, entryPos + 6); // bits per pixel
    header.writeUInt32LE(frameBuffer.length, entryPos + 8);
    header.writeUInt32LE(offset, entryPos + 12);

    offset += frameBuffer.length;
    payloads.push(frameBuffer);
  }

  return Buffer.concat([header, ...payloads]);
}

/**
 * 将多尺寸 PNG Buffer 映射表组装为规范 macOS ICNS 二进制（PNG chunk 格式）。
 * @param {Map<number, Buffer> | Record<number, Buffer>} pngBySize
 * @returns {Buffer}
 */
export function encodeIcns(pngBySize) {
  const getBuf = (size) =>
    pngBySize instanceof Map ? pngBySize.get(size) : pngBySize?.[size];

  const chunks = [];
  for (const { size, type } of ICNS_CHUNKS) {
    const buf = getBuf(size);
    if (!buf) {
      throw new Error(`encodeIcns 缺少必需尺寸 PNG: ${size} (${type})`);
    }
    assertPngBuffer(buf, `icns:${type}:${size}`);
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(type, 0, 4, "ascii");
    chunkHeader.writeUInt32BE(8 + buf.length, 4);
    chunks.push(chunkHeader, buf);
  }

  const body = Buffer.concat(chunks);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([fileHeader, body]);
}

/**
 * 基于仓库定稿品牌标识 SVG 提取路径，包装为圆角深色应用图标 SVG。
 * @param {string} markSvgText
 * @returns {string}
 */
export function buildAppIconSvg(markSvgText) {
  const paths = markSvgText.match(/<path\b[^>]*\/>/g) ?? [];
  if (paths.length === 0) {
    throw new Error("未在品牌源 SVG 中解析到 <path> 元素");
  }
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 100 100" fill="none">',
    '<rect width="100" height="100" rx="22" fill="#0C0D10"/>',
    '<rect x="2" y="2" width="96" height="96" rx="20" fill="none" stroke="#E2E8F0" stroke-opacity="0.22" stroke-width="2.5"/>',
    '<g transform="translate(10 10) scale(0.8)">',
    ...paths,
    "</g>",
    "</svg>"
  ].join("");
}

function resolveElectronExecutable() {
  const req = createRequire(import.meta.url);
  return req(path.join(desktopRoot, "node_modules", "electron", "index.js"));
}

/**
 * 借助仓库内置 Electron 离屏 Canvas 高精度光栅化品牌 SVG 为多尺寸透明背景 PNG 与 RGBA 像素数据。
 * @param {string} svgText
 * @param {number[]} sizes
 * @returns {Map<number, { png: Buffer; rgba: Buffer | null }>}
 */
function rasterizeSvgViaElectron(svgText, sizes) {
  const electronExe = resolveElectronExecutable();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-icon-gen-"));
  const runnerPath = path.join(tmpDir, "rasterize.cjs");
  const outJsonPath = path.join(tmpDir, "pngs.json");

  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;

  const runnerCode = `
const fs = require("node:fs");
const { app, BrowserWindow } = require("electron");

const sizes = ${JSON.stringify(sizes)};
const svgUrl = ${JSON.stringify(svgDataUrl)};
const outPath = ${JSON.stringify(outJsonPath)};

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 1024,
    transparent: true,
    frame: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true
    }
  });
  try {
    await win.loadURL("data:text/html;charset=utf-8,<html><body style='margin:0;background:transparent'></body></html>");
    const result = await win.webContents.executeJavaScript(\`
      new Promise((resolve, reject) => {
        const bytesToBase64 = (bytes) => {
          const chunks = [];
          const chunkSize = 8192;
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const slice = bytes.subarray(offset, offset + chunkSize);
            chunks.push(String.fromCharCode.apply(null, slice));
          }
          return btoa(chunks.join(""));
        };
        const img = new Image();
        img.onload = () => {
          const out = {};
          for (const sz of \${JSON.stringify(sizes)}) {
            const canvas = document.createElement("canvas");
            canvas.width = sz;
            canvas.height = sz;
            const ctx = canvas.getContext("2d");
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.clearRect(0, 0, sz, sz);
            ctx.drawImage(img, 0, 0, sz, sz);
            const dataUrl = canvas.toDataURL("image/png");
            const pngB64 = dataUrl.replace(/^data:image\\\\/png;base64,/, "");
            let rgbaB64 = null;
            if (sz < 256) {
              const rgbaBytes = ctx.getImageData(0, 0, sz, sz).data;
              rgbaB64 = bytesToBase64(rgbaBytes);
            }
            out[sz] = { png: pngB64, rgba: rgbaB64 };
          }
          resolve(out);
        };
        img.onerror = (err) => reject(new Error("SVG load failed"));
        img.src = \${JSON.stringify(svgUrl)};
      })
    \`);
    fs.writeFileSync(outPath, JSON.stringify(result), "utf8");
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
`;

  try {
    fs.writeFileSync(runnerPath, runnerCode, "utf8");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const proc = spawnSync(
      electronExe,
      [runnerPath, "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      { env, stdio: "inherit" }
    );
    if (proc.error) throw proc.error;
    if (proc.status !== 0 || !fs.existsSync(outJsonPath)) {
      throw new Error(`Electron 离屏光栅化失败 (exit=${proc.status})`);
    }
    const rawMap = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
    const rasterMap = new Map();
    for (const sz of sizes) {
      const entry = rawMap[String(sz)];
      if (!entry?.png) throw new Error(`缺少生成尺寸 ${sz}px 的 PNG 输出`);
      const pngBuf = Buffer.from(entry.png, "base64");
      assertPngBuffer(pngBuf, `raster:${sz}`);
      let rgbaBuf = null;
      if (sz < 256) {
        if (!entry.rgba) throw new Error(`缺少生成尺寸 ${sz}px 的 RGBA 像素输出`);
        rgbaBuf = Buffer.from(entry.rgba, "base64");
        if (rgbaBuf.length !== sz * sz * 4) {
          throw new Error(`尺寸 ${sz}px RGBA 长度异常: ${rgbaBuf.length}`);
        }
      }
      rasterMap.set(sz, { png: pngBuf, rgba: rgbaBuf });
    }
    return rasterMap;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function generateDesktopIcons({
  sourceSvgPath = path.join(repoRoot, "assets", "equaxis-mark-dark.svg"),
  outDir = path.join(desktopRoot, "build")
} = {}) {
  const markSvg = fs.readFileSync(sourceSvgPath, "utf8");
  const appSvg = buildAppIconSvg(markSvg);
  const rasterBySize = rasterizeSvgViaElectron(appSvg, ALL_RENDER_SIZES);
  const pngOnlyBySize = new Map(
    Array.from(rasterBySize.entries(), ([sz, item]) => [sz, item.png])
  );

  fs.mkdirSync(outDir, { recursive: true });

  const files = {
    "icon.png": rasterBySize.get(512).png,
    "icon-256.png": rasterBySize.get(256).png,
    "tray-icon-16.png": rasterBySize.get(16).png,
    "tray-icon-32.png": rasterBySize.get(32).png,
    "icon.ico": encodeIco(
      ICO_SIZES.map((size) => {
        const item = rasterBySize.get(size);
        return { size, buffer: item.png, rgba: item.rgba };
      })
    ),
    "icon.icns": encodeIcns(pngOnlyBySize)
  };

  for (const [name, buf] of Object.entries(files)) {
    fs.writeFileSync(path.join(outDir, name), buf);
  }

  return Object.fromEntries(
    Object.entries(files).map(([name, buf]) => [name, { bytes: buf.length, path: path.join(outDir, name) }])
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    const summary = generateDesktopIcons();
    console.log("Generated desktop icons:", JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error("generate-icons failed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
