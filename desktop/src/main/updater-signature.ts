import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutoUpdaterError } from "./auto-updater.js";

function findFirstMacAppBundle(rootDir: string, maxDepth = 2): string | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch (err) {
    throw new AutoUpdaterError(
      "ERR_SIGNATURE_MISMATCH",
      `macOS 验签临时目录不可访问: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const walk = (dir: string, depth: number): string | null => {
    if (depth > maxDepth) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);
      const realEntry = fs.realpathSync(fullPath);
      const rel = path.relative(realRoot, realEntry);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      if (entry.name.toLowerCase().endsWith(".app")) {
        return realEntry;
      }
      const nested = walk(fullPath, depth + 1);
      if (nested) return nested;
    }
    return null;
  };

  return walk(realRoot, 1);
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MINISIGN_ALG_PURE = 0x6445; // "Ed" little-endian ('E'=0x45, 'd'=0x64)
const MINISIGN_ALG_PREHASH = 0x4445; // "ED" ('E'=0x45, 'D'=0x44)

export type UpdateSignatureExecFn = (
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
) => { status: number | null; stdout: string; stderr: string };

/** 安装前代码签名与发布者身份强校验策略 */
export interface UpdateSignaturePolicy {
  /** 是否强制要求安装器通过 OS 原生代码签名校验（默认 false，未配置商业证书时不阻断） */
  requireCodeSignature?: boolean;
  /** 允许的 Windows Authenticode 证书 SHA-1/SHA-256 指纹（大小写不敏感、忽略空格） */
  expectedWindowsThumbprints?: string[];
  /** 允许的 Windows SignerCertificate.Subject 必须包含的子串（例如 CN=Equaxis） */
  expectedWindowsSubjectContains?: string[];
  /** 允许的 macOS Apple Developer TeamIdentifier（10 位字母数字） */
  expectedMacTeamIds?: string[];
  /** 可注入的子进程执行器（仅用于自动化单元测试） */
  execFileImpl?: UpdateSignatureExecFn;
}

export interface CodeSignatureVerifyResult {
  verified: boolean;
  skipped?: boolean;
  signer?: string;
  thumbprint?: string;
  teamId?: string;
  reason?: string;
}

interface ParsedPublicKey {
  keyObject: crypto.KeyObject;
  keyId: Buffer | null;
}

function defaultExecFile(
  command: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(command, [...args], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : ""
  };
}

function createEd25519KeyObjectFromRaw(raw32: Buffer): crypto.KeyObject {
  if (raw32.byteLength !== 32) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `Ed25519 裸公钥长度必须为 32 字节，实际为 ${raw32.byteLength}`);
  }
  const der = Buffer.concat([ED25519_SPKI_PREFIX, raw32]);
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

function parseEd25519PublicKey(publicKey: string | Buffer): ParsedPublicKey {
  if (Buffer.isBuffer(publicKey)) {
    if (publicKey.byteLength === 32) {
      return { keyObject: createEd25519KeyObjectFromRaw(publicKey), keyId: null };
    }
    const asText = publicKey.toString("utf8");
    if (asText.includes("BEGIN PUBLIC KEY") || asText.trim().startsWith("untrusted comment:")) {
      return parseEd25519PublicKey(asText);
    }
    try {
      return { keyObject: crypto.createPublicKey({ key: publicKey, format: "der", type: "spki" }), keyId: null };
    } catch (err) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `无法解析二进制 Ed25519 公钥: ${String(err)}`);
    }
  }

  const trimmed = String(publicKey ?? "").trim();
  if (!trimmed) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "发布者 Ed25519 公钥为空");
  }

  if (trimmed.includes("BEGIN PUBLIC KEY")) {
    try {
      const keyObj = crypto.createPublicKey(trimmed);
      if (keyObj.asymmetricKeyType !== "ed25519") {
        throw new Error(`期望 ed25519 密钥，实际为 ${keyObj.asymmetricKeyType}`);
      }
      return { keyObject: keyObj, keyId: null };
    } catch (err) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `PEM 公钥非法: ${String(err)}`);
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const minisigLine = lines[0]?.startsWith("untrusted comment:") ? lines[1] : lines.length === 1 ? lines[0] : "";

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { keyObject: createEd25519KeyObjectFromRaw(Buffer.from(trimmed, "hex")), keyId: null };
  }

  const decoded = Buffer.from(minisigLine || trimmed, "base64");
  if (decoded.byteLength === 42 && decoded.subarray(0, 2).toString("ascii") === "Ed") {
    const keyId = Buffer.from(decoded.subarray(2, 10));
    const raw32 = decoded.subarray(10, 42);
    return { keyObject: createEd25519KeyObjectFromRaw(raw32), keyId };
  }
  if (decoded.byteLength === 32) {
    return { keyObject: createEd25519KeyObjectFromRaw(decoded), keyId: null };
  }

  throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "不支持的 Ed25519/Minisign 公钥格式");
}

function parseMinisignBlock(signatureText: string): {
  algTag: string;
  keyId: Buffer;
  sigBytes: Buffer;
  trustedCommentBytes: Buffer | null;
  globalSigBytes: Buffer | null;
} {
  const lines = signatureText
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);
  if (lines.length < 2 || !lines[0].startsWith("untrusted comment:")) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Minisign 签名缺少 untrusted comment 头");
  }
  const sigPayload = Buffer.from(lines[1].trim(), "base64");
  if (sigPayload.byteLength !== 74) {
    throw new AutoUpdaterError(
      "ERR_SIGNATURE_MISMATCH",
      `Minisign 签名载荷长度非法: 期望 74 字节，实际 ${sigPayload.byteLength} 字节`
    );
  }
  const algCode = sigPayload.readUInt16LE(0);
  const algTag = sigPayload.subarray(0, 2).toString("ascii");
  if (algCode !== MINISIGN_ALG_PURE && algCode !== MINISIGN_ALG_PREHASH) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `不支持的 Minisign 算法标识: ${algTag}`);
  }
  const keyId = Buffer.from(sigPayload.subarray(2, 10));
  const sigBytes = Buffer.from(sigPayload.subarray(10, 74));

  let trustedCommentBytes: Buffer | null = null;
  let globalSigBytes: Buffer | null = null;
  if (lines.length >= 4 && lines[2].startsWith("trusted comment:")) {
    trustedCommentBytes = Buffer.from(lines[2].slice("trusted comment:".length).trimStart(), "utf8");
    const globalBuf = Buffer.from(lines[3].trim(), "base64");
    if (globalBuf.byteLength !== 64) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Minisign global signature 长度必须为 64 字节");
    }
    globalSigBytes = globalBuf;
  }

  return { algTag, keyId, sigBytes, trustedCommentBytes, globalSigBytes };
}

/**
 * 离线校验 `SHA256SUMS.txt` 发布者数字签名（兼容标准 Ed25519 与 Minisign Ed/ED 格式）。
 * 任何格式异常、KeyID 不匹配或单字节篡改均抛出 `ERR_SIGNATURE_MISMATCH`。
 */
export function verifySha256SumsSignature(params: {
  sumsBytes: Buffer | string;
  signatureText: string;
  publicKey: string | Buffer;
}): { ok: true; format: "ed25519" | "minisign" } {
  const data = Buffer.isBuffer(params.sumsBytes)
    ? params.sumsBytes
    : Buffer.from(String(params.sumsBytes ?? ""), "utf8");
  const sigText = String(params.signatureText ?? "").trim();
  if (data.byteLength === 0 || !sigText) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "SHA256SUMS 内容或签名文本为空");
  }

  const parsedKey = parseEd25519PublicKey(params.publicKey);

  if (sigText.startsWith("untrusted comment:")) {
    const mini = parseMinisignBlock(sigText);
    if (parsedKey.keyId && !crypto.timingSafeEqual(parsedKey.keyId, mini.keyId)) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Minisign 公钥与签名的 KeyID 不匹配");
    }
    let messageToVerify: Buffer = data;
    if (mini.algTag === "ED") {
      messageToVerify = crypto.createHash("blake2b512").update(data).digest();
    }
    const ok = crypto.verify(null, messageToVerify, parsedKey.keyObject, mini.sigBytes);
    if (!ok) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Minisign SHA256SUMS 数字签名验证失败");
    }
    if (mini.trustedCommentBytes && mini.globalSigBytes) {
      const globalInput = Buffer.concat([mini.sigBytes, mini.trustedCommentBytes]);
      const globalOk = crypto.verify(null, globalInput, parsedKey.keyObject, mini.globalSigBytes);
      if (!globalOk) {
        throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Minisign trusted comment 全局签名验证失败");
      }
    }
    return { ok: true, format: "minisign" };
  }

  const compactSig = sigText.replace(/\s+/g, "");
  const sigBuf = /^[0-9a-fA-F]{128}$/.test(compactSig)
    ? Buffer.from(compactSig, "hex")
    : Buffer.from(compactSig, "base64");
  if (sigBuf.byteLength !== 64) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `Ed25519 签名长度必须为 64 字节，实际为 ${sigBuf.byteLength}`);
  }

  const verified = crypto.verify(null, data, parsedKey.keyObject, sigBuf);
  if (!verified) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "Ed25519 SHA256SUMS 数字签名验证失败");
  }
  return { ok: true, format: "ed25519" };
}

function normalizeThumbprint(value: string): string {
  return value.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
}

function hasActiveSignaturePolicy(policy?: UpdateSignaturePolicy): boolean {
  if (!policy) return false;
  return Boolean(
    policy.requireCodeSignature ||
      (policy.expectedWindowsThumbprints && policy.expectedWindowsThumbprints.length > 0) ||
      (policy.expectedWindowsSubjectContains && policy.expectedWindowsSubjectContains.length > 0) ||
      (policy.expectedMacTeamIds && policy.expectedMacTeamIds.length > 0)
  );
}

/**
 * 安装器执行前操作系统级代码签名与发布者身份强校验：
 * - Windows：调用 PowerShell `Get-AuthenticodeSignature` 核验 `Status === Valid`、证书指纹与 Subject；
 * - macOS：调用 `codesign --verify --deep --strict` 与 `codesign -dv` 核验 TeamIdentifier；
 * - 未开启 `requireCodeSignature` 且未配置期望发布者身份时按无签名构建周期跳过并返回 `skipped: true`。
 */
export function verifyInstallerCodeSignature(params: {
  filePath: string;
  platform?: NodeJS.Platform;
  policy?: UpdateSignaturePolicy;
}): CodeSignatureVerifyResult {
  const policy = params.policy;
  if (!hasActiveSignaturePolicy(policy)) {
    return { verified: false, skipped: true, reason: "policy-not-enforced" };
  }

  const targetPath = String(params.filePath ?? "").trim();
  if (!targetPath) {
    throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", "待验签安装器路径为空");
  }

  const platform = params.platform ?? process.platform;
  const execFn = policy?.execFileImpl ?? defaultExecFile;

  if (platform === "win32") {
    const psScript =
      "& { $sig = Get-AuthenticodeSignature -LiteralPath $env:EQUAXIS_VERIFY_TARGET; " +
      "[pscustomobject]@{ Status = [string]$sig.Status; Subject = [string]$sig.SignerCertificate.Subject; " +
      "Thumbprint = [string]$sig.SignerCertificate.Thumbprint } | ConvertTo-Json -Compress }";
    const res = execFn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { EQUAXIS_VERIFY_TARGET: targetPath }
    );
    if (res.status !== 0) {
      throw new AutoUpdaterError(
        "ERR_SIGNATURE_MISMATCH",
        `Windows Authenticode 查询进程失败 (exit=${String(res.status)}): ${res.stderr.trim()}`
      );
    }

    let parsed: { Status?: string; Subject?: string; Thumbprint?: string };
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch (err) {
      throw new AutoUpdaterError("ERR_SIGNATURE_MISMATCH", `无法解析 Windows Authenticode 输出: ${String(err)}`);
    }

    if (parsed.Status !== "Valid") {
      throw new AutoUpdaterError(
        "ERR_SIGNATURE_MISMATCH",
        `Windows 安装包代码签名无效 (Status=${String(parsed.Status ?? "Unknown")})`
      );
    }

    const thumbprint = normalizeThumbprint(String(parsed.Thumbprint ?? ""));
    const subject = String(parsed.Subject ?? "").trim();

    if (policy?.expectedWindowsThumbprints?.length) {
      const allowed = new Set(policy.expectedWindowsThumbprints.map(normalizeThumbprint).filter(Boolean));
      if (!thumbprint || !allowed.has(thumbprint)) {
        throw new AutoUpdaterError(
          "ERR_SIGNATURE_MISMATCH",
          `Windows 签名证书指纹未命中发布者白名单: ${thumbprint || "<empty>"}`
        );
      }
    }

    if (policy?.expectedWindowsSubjectContains?.length) {
      const matched = policy.expectedWindowsSubjectContains.some(
        (needle) => needle && subject.toLowerCase().includes(needle.toLowerCase())
      );
      if (!matched) {
        throw new AutoUpdaterError(
          "ERR_SIGNATURE_MISMATCH",
          `Windows 签名证书 Subject 不匹配期望发布者: ${subject || "<empty>"}`
        );
      }
    }

    return {
      verified: true,
      signer: subject || undefined,
      thumbprint: thumbprint || undefined
    };
  }

  if (platform === "darwin") {
    let codesignTarget = targetPath;
    let extractDir: string | null = null;
    try {
      if (targetPath.toLowerCase().endsWith(".zip")) {
        extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mac-sig-"));
        const unzipRes = execFn("ditto", ["-x", "-k", targetPath, extractDir]);
        if (unzipRes.status !== 0) {
          throw new AutoUpdaterError(
            "ERR_SIGNATURE_MISMATCH",
            `macOS 更新压缩包解压验签失败: ${(unzipRes.stderr || unzipRes.stdout).trim()}`
          );
        }
        const foundApp = findFirstMacAppBundle(extractDir, 2);
        if (!foundApp) {
          throw new AutoUpdaterError(
            "ERR_SIGNATURE_MISMATCH",
            "macOS 更新压缩包中未找到可验签的 .app 应用包"
          );
        }
        codesignTarget = foundApp;
      }

      const verifyRes = execFn("codesign", ["--verify", "--deep", "--strict", "--verbose=2", codesignTarget]);
      if (verifyRes.status !== 0) {
        throw new AutoUpdaterError(
          "ERR_SIGNATURE_MISMATCH",
          `macOS codesign 完整性验证失败: ${(verifyRes.stderr || verifyRes.stdout).trim()}`
        );
      }

      const detailRes = execFn("codesign", ["-dv", "--verbose=4", codesignTarget]);
      if (detailRes.status !== 0) {
        throw new AutoUpdaterError(
          "ERR_SIGNATURE_MISMATCH",
          `macOS codesign 元数据读取失败: ${(detailRes.stderr || detailRes.stdout).trim()}`
        );
      }

      const combined = `${detailRes.stderr}\n${detailRes.stdout}`;
      const teamMatch = combined.match(/^\s*TeamIdentifier=([^\r\n]+)/m);
      const authorityMatch = combined.match(/^\s*Authority=([^\r\n]+)/m);
      const teamId = teamMatch?.[1]?.trim() ?? "";
      const signer = authorityMatch?.[1]?.trim() ?? "";

      if (policy?.expectedMacTeamIds?.length) {
        const allowedTeams = new Set(policy.expectedMacTeamIds.map((t) => t.trim()).filter(Boolean));
        if (!teamId || !allowedTeams.has(teamId)) {
          throw new AutoUpdaterError(
            "ERR_SIGNATURE_MISMATCH",
            `macOS 签名 TeamIdentifier 不匹配期望发布者: ${teamId || "<missing>"}`
          );
        }
      } else if (!teamId || teamId === "not set") {
        throw new AutoUpdaterError(
          "ERR_SIGNATURE_MISMATCH",
          `macOS 安装包缺少正式 Developer TeamIdentifier (TeamIdentifier=${teamId || "empty"})`
        );
      }

      return {
        verified: true,
        signer: signer || undefined,
        teamId
      };
    } finally {
      if (extractDir) {
        try {
          fs.rmSync(extractDir, { recursive: true, force: true });
        } catch {
          // catch-ok: macOS .zip 验签临时解压目录清理属于 best-effort，退出后不阻塞主流程
        }
      }
    }
  }

  throw new AutoUpdaterError(
    "ERR_SIGNATURE_MISMATCH",
    `当前平台 (${platform}) 尚无原生二进制签名验证器；启用强制验签时请通过 SHA256SUMS Ed25519 签名完成核验`
  );
}
