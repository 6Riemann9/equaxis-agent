import React, { useMemo } from "react";

export type QrEcLevel = "L" | "M";

export interface QrMatrixResult {
  version: number;
  size: number;
  ecLevel: QrEcLevel;
  maskPattern: number;
  modules: Uint8Array;
  dataCodewords: number;
  totalCodewords: number;
}

interface QrVersionEcSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
}

const ALIGNMENT_COORDS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74]
};

/** ISO/IEC 18004 Version 1–16 Error Correction Level L & M 块参数表 */
const EC_SPECS: Record<QrEcLevel, readonly QrVersionEcSpec[]> = {
  L: [
    { version: 1, totalCodewords: 26, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0 },
    { version: 2, totalCodewords: 44, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0 },
    { version: 3, totalCodewords: 70, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0 },
    { version: 4, totalCodewords: 100, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0 },
    { version: 5, totalCodewords: 134, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0 },
    { version: 6, totalCodewords: 172, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0 },
    { version: 7, totalCodewords: 196, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0 },
    { version: 8, totalCodewords: 242, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0 },
    { version: 9, totalCodewords: 292, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0 },
    { version: 10, totalCodewords: 346, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69 },
    { version: 11, totalCodewords: 404, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0 },
    { version: 12, totalCodewords: 466, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93 },
    { version: 13, totalCodewords: 532, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0 },
    { version: 14, totalCodewords: 581, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116 },
    { version: 15, totalCodewords: 655, ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88 },
    { version: 16, totalCodewords: 733, ecPerBlock: 24, g1Blocks: 5, g1Data: 98, g2Blocks: 1, g2Data: 99 }
  ],
  M: [
    { version: 1, totalCodewords: 26, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 },
    { version: 2, totalCodewords: 44, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 },
    { version: 3, totalCodewords: 70, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 },
    { version: 4, totalCodewords: 100, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0 },
    { version: 5, totalCodewords: 134, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0 },
    { version: 6, totalCodewords: 172, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0 },
    { version: 7, totalCodewords: 196, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0 },
    { version: 8, totalCodewords: 242, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39 },
    { version: 9, totalCodewords: 292, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37 },
    { version: 10, totalCodewords: 346, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44 },
    { version: 11, totalCodewords: 404, ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51 },
    { version: 12, totalCodewords: 466, ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37 },
    { version: 13, totalCodewords: 532, ecPerBlock: 22, g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38 },
    { version: 14, totalCodewords: 581, ecPerBlock: 24, g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41 },
    { version: 15, totalCodewords: 655, ecPerBlock: 24, g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42 },
    { version: 16, totalCodewords: 733, ecPerBlock: 28, g1Blocks: 7, g1Data: 45, g2Blocks: 3, g2Data: 46 }
  ]
};

// 初始化 GF(256) 对数与指数查表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d）
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let val = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = val;
    GF_LOG[val] = i;
    val <<= 1;
    if (val & 0x100) val ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const rsGeneratorCache = new Map<number, Uint8Array>();

function getRsGeneratorPoly(degree: number): Uint8Array {
  const cached = rsGeneratorCache.get(degree);
  if (cached) return cached;
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  rsGeneratorCache.set(degree, poly);
  return poly;
}

function computeRsEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = getRsGeneratorPoly(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = work[i];
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j += 1) {
      work[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return work.subarray(data.length);
}

function bchRemainder(value: number, poly: number, polyDegree: number): number {
  let rem = value;
  const topBit = 1 << polyDegree;
  while (rem >= topBit) {
    let shift = 0;
    let probe = rem;
    while (probe >= topBit) {
      probe >>= 1;
      shift += 1;
    }
    rem ^= poly << (shift - 1);
  }
  return rem;
}

function computeFormatBits(ecLevel: QrEcLevel, maskPattern: number): number {
  const ecIndicator = ecLevel === "L" ? 0b01 : 0b00;
  const raw5 = ((ecIndicator & 0b11) << 3) | (maskPattern & 0b111);
  const bch = bchRemainder(raw5 << 10, 0x537, 10);
  return (((raw5 << 10) | bch) ^ 0x5412) & 0x7fff;
}

function computeVersionBits(version: number): number {
  const bch = bchRemainder(version << 12, 0x1f25, 12);
  return ((version << 12) | bch) & 0x3ffff;
}

function buildDataCodewords(bytes: Uint8Array, spec: QrVersionEcSpec): Uint8Array {
  const dataCodewordsCount = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const totalBits = dataCodewordsCount * 8;
  const countBitsLen = spec.version <= 9 ? 8 : 16;

  const bits: number[] = [];
  const pushBits = (val: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBitsLen);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminatorLen; i += 1) bits.push(0);

  // Align to 8-bit boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(dataCodewordsCount);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j];
    }
    codewords[byteIdx] = b;
    byteIdx += 1;
  }

  let padToggle = true;
  while (byteIdx < dataCodewordsCount) {
    codewords[byteIdx] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
    byteIdx += 1;
  }

  return codewords;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: QrVersionEcSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(blk);
    eccBlocks.push(computeRsEcc(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(blk);
    eccBlocks.push(computeRsEcc(blk, spec.ecPerBlock));
  }

  const out = new Uint8Array(spec.totalCodewords);
  let outIdx = 0;
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      if (col < dataBlocks[b].length) {
        out[outIdx] = dataBlocks[b][col];
        outIdx += 1;
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (let b = 0; b < eccBlocks.length; b += 1) {
      out[outIdx] = eccBlocks[b][col];
      outIdx += 1;
    }
  }
  return out;
}

function createFunctionGrid(version: number): {
  size: number;
  modules: Uint8Array;
  isFunction: Uint8Array;
} {
  const size = 17 + version * 4;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunction[idx] = 1;
  };

  // Finder patterns + 1px white separator
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuterRing = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuterRing || inCenter);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns (5x5)
  const coords = ALIGNMENT_COORDS[version] ?? [];
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === coords.length - 1) ||
        (i === coords.length - 1 && j === 0);
      if (isCorner) continue;
      const cr = coords[i];
      const cc = coords[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve Format Info slots (written later per mask)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 7; i += 1) {
    setFunc(size - 1 - i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 8 + i, false);
  }

  // Version Info (Version >= 7)
  if (version >= 7) {
    const verBits = computeVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((verBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(a, size - 11 + b, dark);
      setFunc(size - 11 + b, a, dark);
    }
  }

  return { size, modules, isFunction };
}

function writeFormatInfo(modules: Uint8Array, size: number, ecLevel: QrEcLevel, maskPattern: number): void {
  const fmt = computeFormatBits(ecLevel, maskPattern);
  const bitAt = (pos: number) => (fmt >> pos) & 1;

  // 第一份：左上寻像器周围（LSB bit 0 在 (8, 0)，MSB bit 14 在 (0, 8)）
  for (let i = 0; i <= 5; i += 1) modules[8 * size + i] = bitAt(i);
  modules[8 * size + 7] = bitAt(6);
  modules[8 * size + 8] = bitAt(7);
  modules[7 * size + 8] = bitAt(8);
  for (let i = 9; i < 15; i += 1) modules[(14 - i) * size + 8] = bitAt(i);

  // 第二份：右上寻像器下方（bit 0..7）与左下寻像器右侧（bit 8..14）
  for (let i = 0; i < 8; i += 1) modules[8 * size + (size - 1 - i)] = bitAt(i);
  for (let i = 8; i < 15; i += 1) modules[(size - 15 + i) * size + 8] = bitAt(i);
}

function placeCodewords(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  codewords: Uint8Array
): void {
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let col = size - 1;
  let upward = true;

  while (col > 0) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        const idx = row * size + c;
        if (isFunction[idx]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          const byteVal = codewords[bitIdx >> 3];
          dark = (byteVal >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[idx] = dark;
      }
    }
    col -= 2;
    upward = !upward;
  }
}

function maskMatches(pattern: number, r: number, c: number): boolean {
  switch (pattern) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function evaluatePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // N1 + N3 on rows & cols
  for (let r = 0; r < size; r += 1) {
    let rowRun = 1;
    let colRun = 1;
    for (let i = 1; i < size; i += 1) {
      if (modules[r * size + i] === modules[r * size + i - 1]) {
        rowRun += 1;
      } else {
        if (rowRun >= 5) penalty += 3 + (rowRun - 5);
        rowRun = 1;
      }
      if (modules[i * size + r] === modules[(i - 1) * size + r]) {
        colRun += 1;
      } else {
        if (colRun >= 5) penalty += 3 + (colRun - 5);
        colRun = 1;
      }
    }
    if (rowRun >= 5) penalty += 3 + (rowRun - 5);
    if (colRun >= 5) penalty += 3 + (colRun - 5);
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // N3: 1:1:3:1:1 finder-like pattern with 4 light modules on either side
  const matchesN3 = (getBit: (k: number) => number, start: number): boolean => {
    const a =
      getBit(start) === 1 &&
      getBit(start + 1) === 0 &&
      getBit(start + 2) === 1 &&
      getBit(start + 3) === 1 &&
      getBit(start + 4) === 1 &&
      getBit(start + 5) === 0 &&
      getBit(start + 6) === 1 &&
      getBit(start + 7) === 0 &&
      getBit(start + 8) === 0 &&
      getBit(start + 9) === 0 &&
      getBit(start + 10) === 0;
    const b =
      getBit(start) === 0 &&
      getBit(start + 1) === 0 &&
      getBit(start + 2) === 0 &&
      getBit(start + 3) === 0 &&
      getBit(start + 4) === 1 &&
      getBit(start + 5) === 0 &&
      getBit(start + 6) === 1 &&
      getBit(start + 7) === 1 &&
      getBit(start + 8) === 1 &&
      getBit(start + 9) === 0 &&
      getBit(start + 10) === 1;
    return a || b;
  };
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j <= size - 11; j += 1) {
      if (matchesN3((k) => modules[i * size + k], j)) penalty += 40;
      if (matchesN3((k) => modules[k * size + i], j)) penalty += 40;
    }
  }

  // N4: dark ratio deviation from 50%
  let darkCount = 0;
  const total = size * size;
  for (let i = 0; i < total; i += 1) {
    if (modules[i] === 1) darkCount += 1;
  }
  const percent = (darkCount * 100) / total;
  const prevMultiple = Math.floor(percent / 5) * 5;
  const nextMultiple = prevMultiple + 5;
  penalty += Math.min(Math.abs(prevMultiple - 50) / 5, Math.abs(nextMultiple - 50) / 5) * 10;

  return penalty;
}

/**
 * 纯前端零依赖 ISO/IEC 18004 Byte-mode QR Code 编码器（支持 Version 1–16，ECC Level L/M）。
 */
export function encodeQrMatrix(text: string, ecLevel: QrEcLevel = "M"): QrMatrixResult {
  const bytes = new TextEncoder().encode(text);
  const specs = EC_SPECS[ecLevel];
  const spec = specs.find((item) => {
    const dataCapBytes = item.g1Blocks * item.g1Data + item.g2Blocks * item.g2Data;
    const headerBits = 4 + (item.version <= 9 ? 8 : 16);
    return headerBits + bytes.length * 8 <= dataCapBytes * 8;
  });

  if (!spec) {
    throw new Error(`QR payload (${bytes.length} bytes) exceeds Version 16 (${ecLevel}) capacity`);
  }

  const dataCw = buildDataCodewords(bytes, spec);
  const allCodewords = interleaveBlocks(dataCw, spec);
  const { size, modules: baseModules, isFunction } = createFunctionGrid(spec.version);
  placeCodewords(baseModules, isFunction, size, allCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (!isFunction[idx] && maskMatches(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    writeFormatInfo(candidate, size, ecLevel, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    ecLevel,
    maskPattern: bestMask,
    modules: bestModules,
    dataCodewords: dataCw.length,
    totalCodewords: spec.totalCodewords
  };
}

function buildQrSvgPath(modules: Uint8Array, size: number, quietZone: number): string {
  const parts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (modules[r * size + c] === 1) {
        const start = c;
        while (c < size && modules[r * size + c] === 1) c += 1;
        const run = c - start;
        parts.push(`M${start + quietZone} ${r + quietZone}h${run}v1h-${run}Z`);
      } else {
        c += 1;
      }
    }
  }
  return parts.join("");
}

export interface QrCodeSvgProps {
  value: string;
  size?: number;
  ecLevel?: QrEcLevel;
  quietZone?: number;
  ariaLabel: string;
  className?: string;
}

/** 纯内联高对比度 SVG 二维码组件（白底黑块安全边距，适配任意深浅桌面主题） */
export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({
  value,
  size = 176,
  ecLevel = "M",
  quietZone = 4,
  ariaLabel,
  className = ""
}) => {
  const encoded = useMemo(() => {
    try {
      const qr = encodeQrMatrix(value, ecLevel);
      const total = qr.size + quietZone * 2;
      const pathD = buildQrSvgPath(qr.modules, qr.size, quietZone);
      return { ok: true as const, total, pathD, version: qr.version };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }, [value, ecLevel, quietZone]);

  if (!encoded.ok) {
    return (
      <div
        role="img"
        aria-label={ariaLabel}
        style={{ width: size, height: size }}
        className={`flex items-center justify-center rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] p-3 text-center text-[11px] text-[var(--status-danger)] ${className}`}
      >
        {encoded.error}
      </div>
    );
  }

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      data-testid="pa-qr-code-svg"
      data-qr-version={encoded.version}
      width={size}
      height={size}
      viewBox={`0 0 ${encoded.total} ${encoded.total}`}
      shapeRendering="crispEdges"
      className={`block shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[#FFFFFF] ${className}`}
    >
      <rect x={0} y={0} width={encoded.total} height={encoded.total} fill="#FFFFFF" />
      <path d={encoded.pathD} fill="#000000" />
    </svg>
  );
};
