import zlib from "node:zlib";
import { computeBlockChecksum, verifyArtifactDigest } from "./digest.js";
import { fetchTrustedResource } from "./net-guard.js";
import {
  AutoUpdaterError,
  MAX_BLOCKMAP_COMPRESSED_BYTES,
  MAX_BLOCKMAP_UNCOMPRESSED_BYTES,
  type BlockmapFileEntry,
  type DifferentialBlockPlan,
  type FetchLikeFn,
  type ParsedBlockmap,
  type ResolveHostFn,
  type TrustedOriginOptions
} from "./types.js";

/**
 * 解析 electron-builder `.blockmap` 增量元数据（支持 Gzip 压缩与纯 JSON 载荷）。
 */
export function parseBlockmap(rawBytes: Uint8Array | Buffer): ParsedBlockmap {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (buf.byteLength === 0 || buf.byteLength > MAX_BLOCKMAP_COMPRESSED_BYTES) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap 体积为空或超出上限");
  }

  let jsonText: string;
  if (buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      const inflated = zlib.gunzipSync(buf, { maxOutputLength: MAX_BLOCKMAP_UNCOMPRESSED_BYTES });
      jsonText = inflated.toString("utf8");
    } catch (err) {
      throw new AutoUpdaterError(
        "ERR_INVALID_BLOCKMAP",
        `blockmap gzip 解压失败: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    jsonText = buf.toString("utf8");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap JSON 语法非法");
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { files?: unknown }).files)) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap 缺少 files 数组");
  }

  const rawObj = parsed as { version?: unknown; files: Array<Record<string, unknown>> };
  const files: BlockmapFileEntry[] = rawObj.files.map((item, idx) => {
    const name = typeof item.name === "string" && item.name.trim() ? item.name : `file-${idx}`;
    const offset = Number(item.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] offset 非法`);
    }
    if (!Array.isArray(item.sizes) || !Array.isArray(item.checksums)) {
      throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 缺少 sizes/checksums`);
    }
    if (item.sizes.length !== item.checksums.length || item.sizes.length === 0) {
      throw new AutoUpdaterError(
        "ERR_INVALID_BLOCKMAP",
        `blockmap files[${idx}] sizes 与 checksums 长度不一致`
      );
    }
    const sizes = item.sizes.map((s) => {
      const n = Number(s);
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 包含非法块大小`);
      }
      return n;
    });
    const checksums = item.checksums.map((c) => {
      if (typeof c !== "string" || !c.trim()) {
        throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", `blockmap files[${idx}] 包含空校验和`);
      }
      return c.trim();
    });
    return { name, offset, sizes, checksums };
  });

  if (files.length === 0) {
    throw new AutoUpdaterError("ERR_INVALID_BLOCKMAP", "blockmap files 列表为空");
  }

  return {
    version: String(rawObj.version ?? "2"),
    files
  };
}

/**
 * 根据本地基线安装包字节内容与目标 `.blockmap` 规划增量差分复用块与最小 HTTP Range 下载区间。
 */
export function planDifferentialBlocks(
  baseBytes: Uint8Array | Buffer,
  targetEntry: BlockmapFileEntry
): DifferentialBlockPlan {
  const baseBuf = Buffer.isBuffer(baseBytes) ? baseBytes : Buffer.from(baseBytes);
  const blockOffsets: DifferentialBlockPlan["blockOffsets"] = [];
  const rawMissingRanges: Array<{ start: number; end: number; blockIndex: number }> = [];

  // 构建本地同尺寸候选块索引（以精确尺寸或分片匹配提升变更后偏移重用率）
  const localBlockCache = new Map<string, number>();
  let cursor = targetEntry.offset;
  for (let i = 0; i < targetEntry.sizes.length; i += 1) {
    const size = targetEntry.sizes[i];
    const start = cursor;
    const expectedChecksum = targetEntry.checksums[i];
    if (start + size <= baseBuf.byteLength) {
      const slice = baseBuf.subarray(start, start + size);
      const fp = computeBlockChecksum(slice, expectedChecksum);
      if (!localBlockCache.has(`${size}:${fp}`)) {
        localBlockCache.set(`${size}:${fp}`, start);
      }
    }
    cursor += size;
  }

  let reusedBlocks = 0;
  let downloadBlocks = 0;
  let reusedBytes = 0;
  let downloadBytes = 0;
  cursor = targetEntry.offset;

  for (let i = 0; i < targetEntry.sizes.length; i += 1) {
    const size = targetEntry.sizes[i];
    const start = cursor;
    const end = start + size - 1;
    const expectedChecksum = targetEntry.checksums[i];

    let reused = false;
    if (start + size <= baseBuf.byteLength) {
      const directSlice = baseBuf.subarray(start, start + size);
      if (computeBlockChecksum(directSlice, expectedChecksum) === expectedChecksum) {
        reused = true;
      }
    }
    if (!reused && localBlockCache.has(`${size}:${expectedChecksum}`)) {
      reused = true;
    }

    blockOffsets.push({ index: i, start, end, size, checksum: expectedChecksum, reused });
    if (reused) {
      reusedBlocks += 1;
      reusedBytes += size;
    } else {
      downloadBlocks += 1;
      downloadBytes += size;
      rawMissingRanges.push({ start, end, blockIndex: i });
    }
    cursor += size;
  }

  // 合并相邻缺失字节区间，减少 HTTP Range 往返次数
  const downloadRanges: DifferentialBlockPlan["downloadRanges"] = [];
  for (const item of rawMissingRanges) {
    const prev = downloadRanges[downloadRanges.length - 1];
    if (prev && prev.end + 1 === item.start) {
      prev.end = item.end;
      prev.blockIndices.push(item.blockIndex);
    } else {
      downloadRanges.push({ start: item.start, end: item.end, blockIndices: [item.blockIndex] });
    }
  }

  return {
    totalBytes: reusedBytes + downloadBytes,
    totalBlocks: targetEntry.sizes.length,
    reusedBlocks,
    downloadBlocks,
    reusedBytes,
    downloadBytes,
    blockOffsets,
    downloadRanges
  };
}

/**
 * 执行分块增量 diff 下载、逐块摘要核验与整包重构校验。
 */
export async function applyDifferentialUpdate(options: {
  baseBytes: Uint8Array | Buffer;
  blockmapEntry: BlockmapFileEntry;
  artifactUrl: string;
  expectedSha256Hex?: string | null;
  expectedSha512Base64?: string | null;
  expectedSize?: number;
  trustedOrigin?: TrustedOriginOptions;
  fetchImpl?: FetchLikeFn;
  resolveHostImpl?: ResolveHostFn;
}): Promise<{
  bytes: Buffer;
  sha256Hex: string;
  sha512Base64: string;
  plan: DifferentialBlockPlan;
}> {
  const baseBuf = Buffer.isBuffer(options.baseBytes) ? options.baseBytes : Buffer.from(options.baseBytes);
  const plan = planDifferentialBlocks(baseBuf, options.blockmapEntry);
  const output = Buffer.alloc(options.blockmapEntry.offset + plan.totalBytes);
  if (options.blockmapEntry.offset > 0 && baseBuf.byteLength >= options.blockmapEntry.offset) {
    baseBuf.copy(output, 0, 0, options.blockmapEntry.offset);
  }

  // 复用本地匹配块
  const localIndex = new Map<string, number>();
  for (const blk of plan.blockOffsets) {
    if (blk.start + blk.size <= baseBuf.byteLength) {
      const slice = baseBuf.subarray(blk.start, blk.start + blk.size);
      const fp = computeBlockChecksum(slice, blk.checksum);
      if (!localIndex.has(`${blk.size}:${fp}`)) {
        localIndex.set(`${blk.size}:${fp}`, blk.start);
      }
    }
  }

  for (const blk of plan.blockOffsets) {
    if (!blk.reused) continue;
    const directSlice =
      blk.start + blk.size <= baseBuf.byteLength
        ? baseBuf.subarray(blk.start, blk.start + blk.size)
        : null;
    if (directSlice && computeBlockChecksum(directSlice, blk.checksum) === blk.checksum) {
      directSlice.copy(output, blk.start);
    } else {
      const srcOffset = localIndex.get(`${blk.size}:${blk.checksum}`);
      if (srcOffset === undefined) {
        throw new AutoUpdaterError("ERR_DELTA_BLOCK_MISMATCH", `本地复用块 #${blk.index} 缺失`);
      }
      baseBuf.subarray(srcOffset, srcOffset + blk.size).copy(output, blk.start);
    }
  }

  // 仅拉取缺失差异字节区间并逐块核验 blockmap 校验和（若源端忽略 Range 返回 200 整包则复用缓存切片）
  let cachedFullArtifact: Buffer | null = null;
  const fullMaxBytes = Math.max(0, options.expectedSize ?? options.blockmapEntry.offset + plan.totalBytes);
  for (const range of plan.downloadRanges) {
    const expectedRangeLen = range.end - range.start + 1;
    let chunkBuf: Buffer;
    if (cachedFullArtifact && cachedFullArtifact.byteLength >= range.end + 1) {
      chunkBuf = cachedFullArtifact.subarray(range.start, range.end + 1);
    } else {
      const res = await fetchTrustedResource(options.artifactUrl, {
        ...(options.trustedOrigin ?? {}),
        headers: { Range: `bytes=${range.start}-${range.end}` },
        maxBytes: Math.max(expectedRangeLen, fullMaxBytes),
        fetchImpl: options.fetchImpl,
        resolveHostImpl: options.resolveHostImpl
      });
      if (res.status === 200) {
        cachedFullArtifact = res.bytes;
        chunkBuf =
          res.bytes.byteLength >= range.end + 1
            ? res.bytes.subarray(range.start, range.end + 1)
            : res.bytes;
      } else {
        chunkBuf = res.bytes;
      }
    }

    if (chunkBuf.byteLength !== expectedRangeLen) {
      throw new AutoUpdaterError(
        "ERR_SIZE_MISMATCH",
        `增量 Range (${range.start}-${range.end}) 返回字节数不符: expected=${expectedRangeLen}, actual=${chunkBuf.byteLength}`
      );
    }

    let rangeOffset = 0;
    for (const blkIdx of range.blockIndices) {
      const blk = plan.blockOffsets[blkIdx];
      const blkSlice = chunkBuf.subarray(rangeOffset, rangeOffset + blk.size);
      const actualBlkSum = computeBlockChecksum(blkSlice, blk.checksum);
      if (actualBlkSum !== blk.checksum) {
        throw new AutoUpdaterError(
          "ERR_DELTA_BLOCK_MISMATCH",
          `增量块 #${blk.index} 校验和被篡改或损坏`
        );
      }
      blkSlice.copy(output, blk.start);
      rangeOffset += blk.size;
    }
  }

  const verified = verifyArtifactDigest(output, {
    expectedSha256Hex: options.expectedSha256Hex,
    expectedSha512Base64: options.expectedSha512Base64,
    expectedSize: options.expectedSize
  });

  return {
    bytes: output,
    sha256Hex: verified.sha256Hex,
    sha512Base64: verified.sha512Base64,
    plan
  };
}
