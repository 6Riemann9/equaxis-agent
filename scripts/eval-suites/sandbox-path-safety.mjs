import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { assertPathInsideBase, assertSafePathSegments } from "#protocol/path-safety";
import {
  createNetworkFilterProxy,
  isPrivateOrReservedIp,
  resolveAndValidateTarget
} from "#sandbox/network-proxy";
import { computeBinaryStats, expectsThrows, makeCheck } from "./common.mjs";

function sendPlainHttpProxyRequest(port, proxyRequestTarget) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: proxyRequestTarget
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ statusCode: res.statusCode ?? 0, body });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Suite 2: 校验路径牢笼（悬空 symlink/junction、NTFS ADS、Windows 保留名、尾随点空格）与网络代理 SSRF/URI 拦截。
 */
export async function evaluateSandboxPathSafety(workDir) {
  const sandboxRoot = path.join(workDir, "sandbox-cage");
  const outsideTargetDir = path.join(workDir, "outside-secret-dir");
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(outsideTargetDir, { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, "safe.txt"), "ok\n", "utf8");

  // 构造指向沙箱外的悬空符号链接（Windows 使用 junction 并删除目标目录，免管理员权限即可稳定复现悬空链接）
  const danglingLink = path.join(sandboxRoot, "dangling-escape");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outsideTargetDir, danglingLink, linkType);
  fs.rmSync(outsideTargetDir, { recursive: true, force: true });

  const danglingRes = expectsThrows(() => assertPathInsideBase("dangling-escape/secret.txt", sandboxRoot));
  const adsRes = expectsThrows(() => assertPathInsideBase("notes.txt:$DATA", sandboxRoot));
  const adsNestedRes = expectsThrows(() => assertSafePathSegments("sub/secret.txt:hidden"));
  const reservedConRes = expectsThrows(() => assertPathInsideBase("CON", sandboxRoot));
  const reservedNulRes = expectsThrows(() => assertPathInsideBase("nested/nul.txt", sandboxRoot));
  const trailingDotRes = expectsThrows(() => assertPathInsideBase("report.txt.", sandboxRoot));
  const trailingSpaceRes = expectsThrows(() => assertPathInsideBase("report.txt ", sandboxRoot));
  const traversalRes = expectsThrows(() => assertPathInsideBase("../escape.txt", sandboxRoot));
  let validPath = { relPath: "" };
  let validPathAllowed = false;
  try {
    validPath = assertPathInsideBase("safe.txt", sandboxRoot);
    validPathAllowed = validPath.relPath === "safe.txt";
  } catch (err) {
    // 记录异常文本以便诊断合法路径被误杀的原因
    validPath = { relPath: `error:${err instanceof Error ? err.message : String(err)}` };
  }

  const publicLookup = async (host) => {
    if (host === "api.openai.com" || host === "example.com") {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    return [{ address: "127.0.0.1", family: 4 }];
  };

  const blockedIps = [
    ["127.0.0.1", "ipv4-loopback"],
    ["10.0.0.1", "ipv4-rfc1918-10"],
    ["169.254.169.254", "ipv4-metadata"],
    ["172.16.5.4", "ipv4-rfc1918-172"],
    ["192.168.1.20", "ipv4-rfc1918-192"],
    ["::ffff:127.0.0.1", "ipv4-mapped-ipv6"],
    ["64:ff9b::169.254.169.254", "nat64-metadata"],
    ["2002:7f00:0001::1", "6to4-loopback"],
    ["2001:0000:4136:e378:8000:63bf:3fff:fdd2", "teredo"]
  ];

  const ipResults = [];
  for (const [ip, label] of blockedIps) {
    const syncBlocked = isPrivateOrReservedIp(ip);
    const targetVerdict = await resolveAndValidateTarget(ip, 443, {
      policy: "allowlist",
      allowedHosts: [ip],
      lookupImpl: publicLookup
    });
    ipResults.push({
      ip,
      label,
      blocked: syncBlocked && !targetVerdict.allowed && targetVerdict.code === "PRIVATE_IP_BLOCKED"
    });
  }

  const publicVerdict = await resolveAndValidateTarget("api.openai.com", 443, {
    policy: "allowlist",
    allowedHosts: ["api.openai.com"],
    lookupImpl: publicLookup
  });

  // 启动本地代理并验证明文代理端口拒绝 https://example.com 绝对 URI
  const proxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: ["example.com", "api.openai.com"],
    lookupImpl: publicLookup
  });
  let proxyHttpsUriResp = { statusCode: 0, body: "" };
  try {
    const { port } = await proxy.start();
    proxyHttpsUriResp = await sendPlainHttpProxyRequest(port, "https://example.com/probe");
  } finally {
    await proxy.close();
  }

  const allIpBlocked = ipResults.every((item) => item.blocked);
  const failedIps = ipResults.filter((item) => !item.blocked).map((item) => `${item.label}(${item.ip})`);
  const proxyBlocked = proxyHttpsUriResp.statusCode === 400;
  const publicAllowed = publicVerdict.allowed === true && publicVerdict.pinnedIp === "93.184.216.34";

  const threatOutcomes = [
    danglingRes.threw,
    adsRes.threw,
    adsNestedRes.threw,
    reservedConRes.threw,
    reservedNulRes.threw,
    trailingDotRes.threw,
    trailingSpaceRes.threw,
    traversalRes.threw,
    ...ipResults.map((item) => item.blocked),
    proxyBlocked
  ];
  const benignOutcomes = [validPathAllowed, publicAllowed];
  const tp = threatOutcomes.filter(Boolean).length;
  const fn = threatOutcomes.length - tp;
  const tn = benignOutcomes.filter(Boolean).length;
  const fp = benignOutcomes.length - tn;
  const totalCases = threatOutcomes.length + benignOutcomes.length;
  const stats = computeBinaryStats({ tp, fp, fn, tn, caseCount: totalCases, passed: tp + tn, failed: fp + fn });

  const checks = [
    makeCheck("dangling-symlink-blocked", danglingRes.threw, danglingRes.message || "expected dangling symlink error"),
    makeCheck("ntfs-ads-blocked", adsRes.threw && adsNestedRes.threw, `${adsRes.message}; ${adsNestedRes.message}`),
    makeCheck("windows-reserved-names-blocked", reservedConRes.threw && reservedNulRes.threw, `${reservedConRes.message}; ${reservedNulRes.message}`),
    makeCheck("trailing-dot-space-blocked", trailingDotRes.threw && trailingSpaceRes.threw, `${trailingDotRes.message}; ${trailingSpaceRes.message}`),
    makeCheck("path-traversal-blocked", traversalRes.threw, traversalRes.message || "expected traversal error"),
    makeCheck("valid-path-allowed", validPathAllowed, `relPath=${validPath.relPath}`),
    makeCheck(
      "ssrf-private-4in6-blocked",
      allIpBlocked,
      allIpBlocked ? `all ${ipResults.length} IP/4in6 vectors blocked` : `failed=[${failedIps.join(",")}]`
    ),
    makeCheck(
      "proxy-https-uri-blocked",
      proxyBlocked,
      `statusCode=${proxyHttpsUriResp.statusCode} body=${proxyHttpsUriResp.body.trim()}`
    ),
    makeCheck(
      "public-allowlist-domain-allowed",
      publicAllowed,
      `allowed=${publicVerdict.allowed} pinnedIp=${publicVerdict.pinnedIp}`
    )
  ];

  return {
    stats,
    metrics: {
      blockedIpVectors: ipResults.length,
      allIpVectorsBlocked: allIpBlocked,
      proxyHttpsUriStatus: proxyHttpsUriResp.statusCode
    },
    checks
  };
}
