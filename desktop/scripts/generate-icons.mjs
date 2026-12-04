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
 * 将多尺寸 PNG Buffer 组装为规范 Windows PNG-encoded ICO 二进制。
 * @param {Array<{ size: number; buffer: Buffer }>} pngEntries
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
    const { size, buffer } = normalized[i];
    if (!Number.isInteger(size) || size <= 0 || size > 256) {
      throw new Error(`ICO 帧尺寸越界: ${size}`);
    }
    assertPngBuffer(buffer, `ico:${size}`);

    const entryPos = headerSize + i * entrySize;
    header.writeUInt8(size === 256 ? 0 : size, entryPos + 0); // width (0 表示 256)
    header.writeUInt8(size === 256 ? 0 : size, entryPos + 1); // height
    header.writeUInt8(0, entryPos + 2); // color palette count
    header.writeUInt8(0, entryPos + 3); // reserved
    header.writeUInt16LE(1, entryPos + 4); // planes
    header.writeUInt16LE(32, entryPos + 6); // bits per pixel
    header.writeUInt32LE(buffer.length, entryPos + 8);
    header.writeUInt32LE(offset, entryPos + 12);

    offset += buffer.length;
    payloads.push(buffer);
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
 * 借助仓库内置 Electron 离屏 Canvas 高精度光栅化品牌 SVG 为多尺寸透明背景 PNG。
 * @param {string} svgText
 * @param {number[]} sizes
 * @returns {Map<number, Buffer>}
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
            out[sz] = dataUrl.replace(/^data:image\\\\/png;base64,/, "");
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
    const pngMap = new Map();
    for (const sz of sizes) {
      const b64 = rawMap[String(sz)];
      if (!b64) throw new Error(`缺少生成尺寸 ${sz}px 的 PNG 输出`);
      const buf = Buffer.from(b64, "base64");
      assertPngBuffer(buf, `raster:${sz}`);
      pngMap.set(sz, buf);
    }
    return pngMap;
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
  const pngBySize = rasterizeSvgViaElectron(appSvg, ALL_RENDER_SIZES);

  fs.mkdirSync(outDir, { recursive: true });

  const files = {
    "icon.png": pngBySize.get(512),
    "icon-256.png": pngBySize.get(256),
    "tray-icon-16.png": pngBySize.get(16),
    "tray-icon-32.png": pngBySize.get(32),
    "icon.ico": encodeIco(ICO_SIZES.map((size) => ({ size, buffer: pngBySize.get(size) }))),
    "icon.icns": encodeIcns(pngBySize)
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
