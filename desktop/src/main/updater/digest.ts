import crypto from "node:crypto";
import { AutoUpdaterError } from "./types.js";

/**
 * 校验并规范化 Base64 编码的 512-bit SHA-512 摘要字符串。
 */
export function assertSha512Base64(value: string, label: string): string {
  const normalized = value.trim();
  const decoded = Buffer.from(normalized, "base64");
  if (
    decoded.length !== 64 ||
    decoded.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")
  ) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `${label} 包含无效 sha512 摘要`);
  }
  return normalized;
}

export function computeSha256Hex(data: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function computeSha512Base64(data: Uint8Array | Buffer): string {
  return crypto.createHash("sha512").update(data).digest("base64");
}

/**
 * 常量时间核验安装包字节大小、SHA-256 与 SHA-512 摘要，防止静默篡改与截断。
 */
export function verifyArtifactDigest(
  bytes: Uint8Array | Buffer,
  expected: { expectedSha256Hex?: string | null; expectedSha512Base64?: string | null; expectedSize?: number }
): { sha256Hex: string; sha512Base64: string; byteLength: number } {
  if (expected.expectedSize !== undefined && bytes.byteLength !== expected.expectedSize) {
    throw new AutoUpdaterError(
      "ERR_SIZE_MISMATCH",
      `安装包大小校验失败: expected=${expected.expectedSize}, actual=${bytes.byteLength}`
    );
  }

  const actualSha256Hex = computeSha256Hex(bytes);
  const actualSha512Base64 = computeSha512Base64(bytes);

  if (expected.expectedSha256Hex) {
    const cleanExpected = expected.expectedSha256Hex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanExpected)) {
      throw new AutoUpdaterError("ERR_CHECKSUM_MISMATCH", "期望 SHA-256 摘要格式非法");
    }
    const a = Buffer.from(actualSha256Hex, "hex");
    const b = Buffer.from(cleanExpected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AutoUpdaterError(
        "ERR_CHECKSUM_MISMATCH",
        `安装包 SHA-256 摘要校验失败（疑似文件篡改）: expected=${cleanExpected}, actual=${actualSha256Hex}`
      );
    }
  }

  if (expected.expectedSha512Base64) {
    const cleanExpected512 = assertSha512Base64(expected.expectedSha512Base64, "expectedSha512Base64");
    const a = Buffer.from(actualSha512Base64, "base64");
    const b = Buffer.from(cleanExpected512, "base64");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AutoUpdaterError(
        "ERR_CHECKSUM_MISMATCH",
        "安装包 SHA-512 摘要校验失败（与 latest*.yml 不一致）"
      );
    }
  }

  return {
    sha256Hex: actualSha256Hex,
    sha512Base64: actualSha512Base64,
    byteLength: bytes.byteLength
  };
}

/**
 * 计算与目标 blockmap 摘要格式兼容的块指纹（支持标准 SHA-256 Base64 及 electron-builder 截断长度）。
 */
export function computeBlockChecksum(chunk: Uint8Array | Buffer, expectedSampleChecksum?: string): string {
  const digestBytes = crypto.createHash("sha256").update(chunk).digest();
  if (expectedSampleChecksum) {
    const decodedLen = Buffer.from(expectedSampleChecksum, "base64").length;
    if (decodedLen > 0 && decodedLen < digestBytes.length) {
      return digestBytes.subarray(0, decodedLen).toString("base64");
    }
  }
  return digestBytes.toString("base64");
}
