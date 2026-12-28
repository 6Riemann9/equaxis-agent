import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveNativeAccelerator } from "./native-accelerator.mjs";
import { killProcessTree } from "./process-tree.mjs";
import {
  FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
  createWfpEnforcedCheck,
  evaluateWfpServiceStatus
} from "./windows-wfp-service.mjs";

const DEFAULT_ELEVATED_USER = "equaxis-sandbox";

/**
 * 规范化来自原生探针或兜底逻辑的 Windows WFP AppContainer SID 评估结果，仅提权且规则激活时返回 kernel-wfp。
 */
export function normalizeWfpAppContainerEval(raw, { appContainer = false, defaultReason } = {}) {
  if (raw && typeof raw === "object") {
    const tokenElevated =
      raw.tokenElevated !== undefined ? Boolean(raw.tokenElevated) : raw.requiresElevation === false;
    const bfeServiceRunning = Boolean(raw.bfeServiceRunning);
    const wfpApiAvailable = Boolean(raw.wfpApiAvailable);
    const alePackageIdSupported = Boolean(raw.alePackageIdSupported);
    const appContainerSupported =
      raw.appContainerSupported !== undefined ? Boolean(raw.appContainerSupported) : Boolean(appContainer);
    const prerequisitesMet =
      raw.prerequisitesMet !== undefined
        ? Boolean(raw.prerequisitesMet)
        : appContainerSupported && bfeServiceRunning && wfpApiAvailable && alePackageIdSupported;
    const requiresElevation =
      raw.requiresElevation !== undefined ? Boolean(raw.requiresElevation) : !tokenElevated;
    const wfpRulesActive = Boolean(raw.wfpRulesActive);
    const status = evaluateWfpServiceStatus({
      ...raw,
      tokenElevated,
      requiresElevation,
      bfeServiceRunning,
      wfpApiAvailable,
      alePackageIdSupported,
      appContainerSupported,
      prerequisitesMet,
      wfpRulesActive
    });
    const supported = status.active;
    const mode = supported ? "kernel-wfp" : String(status.mode || "proxy-env");
    const reason =
      String(raw.reason ?? "").trim() ||
      defaultReason ||
      "Windows WFP AppContainer SID rules inactive; using soft proxy-env";
    return {
      supported,
      prerequisitesMet,
      requiresElevation,
      tokenElevated,
      bfeServiceRunning,
      wfpApiAvailable,
      alePackageIdSupported,
      appContainerSupported,
      wfpRulesActive,
      conditionGuid: String(raw.conditionGuid || FWPM_CONDITION_ALE_PACKAGE_ID_GUID),
      mode,
      networkIsolationMode: mode,
      networkEnforcedByKernel: supported,
      reason
    };
  }

  return {
    supported: false,
    prerequisitesMet: false,
    requiresElevation: true,
    tokenElevated: false,
    bfeServiceRunning: false,
    wfpApiAvailable: false,
    alePackageIdSupported: false,
    appContainerSupported: Boolean(appContainer),
    wfpRulesActive: false,
    conditionGuid: FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
    mode: "proxy-env",
    networkIsolationMode: "proxy-env",
    networkEnforcedByKernel: false,
    reason:
      defaultReason ||
      "Windows WFP AppContainer SID filtering inactive (requires elevation & active WFP rules); using soft proxy-env"
  };
}

function matchProtectedName(name, patternLower) {
  const lower = name.toLowerCase();
  if (patternLower.startsWith("*.")) {
    return lower.endsWith(patternLower.slice(1));
  }
  if (patternLower === ".env") {
    return lower === ".env" || lower.startsWith(".env.");
  }
  return lower === patternLower;
}

function isExistingNonSymlinkPath(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function collectMatchingPathsRecursive(rootDir, parsedPatterns, out, maxDepth = 8) {
  const visit = (dirPath, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const relSlash = path.relative(rootDir, fullPath).replaceAll("\\", "/").toLowerCase();
      let matched = false;
      for (const pat of parsedPatterns) {
        if (pat.includes("/")) {
          if (relSlash === pat || relSlash.endsWith(`/${pat}`)) matched = true;
        } else if (matchProtectedName(entry.name, pat)) {
          matched = true;
        }
      }
      if (matched) {
        out.add(fullPath);
        if (entry.isDirectory() && entry.name.toLowerCase() === ".git") continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === ".git" || entry.name.toLowerCase() === "node_modules") {
          continue;
        }
        visit(fullPath, depth + 1);
      }
    }
  };
  visit(rootDir, 0);
}

/**
 * 将 SandboxSpec.protectedPaths（如 .env, .env.*, .git/, *.key）递归展开为宿主机上真实存在的绝对路径，
 * 以便 Windows Restricted Token 为其打上显式 NTFS DENY_ACCESS 保护。
 */
export function expandProtectedPathsForWindows(spec) {
  const patterns = Array.isArray(spec?.protectedPaths) ? spec.protectedPaths : [];
  if (patterns.length === 0) return [];

  const roots = [];
  for (const r of [spec.projectRoot, spec.cwd, ...(spec.writablePaths ?? [])]) {
    if (!r) continue;
    const abs = path.resolve(r);
    if (!roots.includes(abs)) roots.push(abs);
  }

  const relativePatterns = [];
  const out = new Set();
  for (const rawPattern of patterns) {
    const clean = String(rawPattern ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (!clean) continue;

    if (path.isAbsolute(clean)) {
      if (isExistingNonSymlinkPath(clean)) out.add(path.resolve(clean));
      continue;
    }
    relativePatterns.push(clean.toLowerCase());
    if (!clean.includes("*")) {
      for (const root of roots) {
        const candidate = path.resolve(root, clean);
        if (isExistingNonSymlinkPath(candidate)) {
          out.add(candidate);
        }
      }
    }
  }

  if (relativePatterns.length > 0) {
    for (const root of roots) {
      if (fs.existsSync(root)) {
        collectMatchingPathsRecursive(root, relativePatterns, out, 8);
      }
    }
  }
  return [...out];
}

const DEFAULT_KILL_GRACE_MS = 1500;

function invokeSandboxRpc({
  binaryPath,
  method,
  params,
  spawnImpl = spawn,
  timeoutMs = 5000,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  signal,
  onData
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`Windows native sandbox "${method}" aborted`));
      return;
    }

    let child;
    try {
      const rpcArgs = method === "sandbox.exec" ? ["--stdio"] : ["--stdio", "--oneshot"];
      child = spawnImpl(binaryPath, rpcArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      reject(err);
      return;
    }

    const reqId = `sbx-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const runId = params?.runId ?? reqId;
    let buf = "";
    let stderrBuf = "";
    let settled = false;
    let killSent = false;
    let graceTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.stdin?.end();
      } catch {
        // catch-ok: 沙箱子进程退出或收敛阶段 stdin 句柄可能已关闭
      }
      if (err && child?.pid && child.exitCode === null) {
        void killProcessTree(child.pid).catch(() => {});
      }
      if (err) reject(err);
      else resolve(value);
    };

    const triggerGracefulKill = (fallbackErr) => {
      if (settled) return;
      if (method !== "sandbox.exec" || !child.stdin || child.stdin.destroyed) {
        finish(fallbackErr ?? new Error(`Windows native sandbox "${method}" aborted before cleanup`));
        return;
      }
      if (!killSent) {
        killSent = true;
        try {
          child.stdin.write(
            JSON.stringify({ id: `kill-${Date.now()}`, method: "sandbox.kill", params: { runId } }) + "\n"
          );
        } catch {
          finish(fallbackErr ?? new Error(`Windows native sandbox "${method}" aborted before cleanup`));
          return;
        }
      }
      if (!graceTimer) {
        // 预留宽限期等待 equaxis-native 终止作业并完成 AclCleanupGuard 撤销
        graceTimer = setTimeout(() => {
          finish(fallbackErr ?? new Error(`Windows native sandbox "${method}" did not exit cleanly after sandbox.kill`));
        }, Math.max(100, killGraceMs));
        graceTimer.unref?.();
      }
    };

    const onAbort = () => {
      triggerGracefulKill(new Error(`Windows native sandbox "${method}" aborted`));
    };

    const timer = setTimeout(() => {
      triggerGracefulKill(new Error(`Windows native sandbox RPC "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => {
      buf += String(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.event === "sandbox.data" && msg.payload?.runId === runId && typeof onData === "function") {
          try {
            const raw = Buffer.from(String(msg.payload.dataBase64 || ""), "base64");
            if (raw.length > 0) onData(raw);
          } catch {
            // catch-ok: 安全跳过沙箱流式数据事件中受损的 base64 负载
          }
          continue;
        }
        if (msg && msg.id === reqId) {
          if (msg.ok) finish(null, msg.result);
          else finish(new Error(String(msg.error || `Native RPC "${method}" failed`)));
          return;
        }
      }
    });

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += String(chunk);
    });

    child.once?.("error", (err) => finish(err));
    child.once?.("close", (code) => {
      if (!settled) {
        finish(
          new Error(`equaxis-native exited (${code}) before "${method}" completed${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`)
        );
      }
    });

    try {
      const payload = method === "sandbox.exec" ? { ...params, runId } : params;
      child.stdin.write(JSON.stringify({ id: reqId, method, params: payload ?? {} }) + "\n");
      if (method !== "sandbox.exec") {
        // exec 需要保持 stdin 打开以支持 AbortSignal 发送 sandbox.kill
        child.stdin.end();
      }
    } catch (err) {
      finish(err);
      return;
    }

    // 在写出 sandbox.exec 之后再挂载/检查 AbortSignal，确保取消竞态时 sandbox.kill 绝不先于 sandbox.exec 写入管道
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

/**
 * 探测 Windows 原生 Rust 内核沙箱（Restricted Token + NTFS ACL + Job Object）就绪状态。
 */
export async function probeWindowsNativeSandbox({
  platform = process.platform,
  repoRoot,
  explicitPath,
  env = process.env,
  elevatedUser = DEFAULT_ELEVATED_USER,
  spawnImpl = spawn,
  existsSyncImpl = fs.existsSync
} = {}) {
  if (platform !== "win32") {
    return {
      available: false,
      kernelIsolated: false,
      appContainer: false,
      networkIsolation: false,
      wfpAppContainerEval: normalizeWfpAppContainerEval(null, {
        appContainer: false,
        defaultReason: `Windows WFP AppContainer SID filtering is only available on Windows (not ${platform})`
      }),
      engine: "unsupported",
      binary: null,
      elevatedUser,
      elevatedUserReady: false,
      detail: `Windows native sandbox unsupported on ${platform}`
    };
  }

  const acc = resolveNativeAccelerator({ repoRoot, explicitPath, env, platform, existsSyncImpl });
  if (!acc.available || !acc.binaryPath) {
    return {
      available: false,
      kernelIsolated: false,
      appContainer: false,
      networkIsolation: false,
      wfpAppContainerEval: normalizeWfpAppContainerEval(null, {
        appContainer: false,
        defaultReason: "equaxis-native.exe missing; Windows WFP evaluation unavailable (using soft proxy-env)"
      }),
      engine: "win-restricted",
      binary: null,
      elevatedUser,
      elevatedUserReady: false,
      detail: "equaxis-native.exe missing (using env-scrub & temp fallback; run cargo build --release)"
    };
  }

  try {
    const res = await invokeSandboxRpc({
      binaryPath: acc.binaryPath,
      method: "sandbox.probe",
      params: { elevatedUser },
      spawnImpl,
      timeoutMs: 3500
    });
    const appContainer = Boolean(res?.appContainer);
    const networkIsolation = Boolean(res?.networkIsolation ?? res?.appContainer);
    const wfpAppContainerEval = normalizeWfpAppContainerEval(res?.wfpAppContainerEval, {
      appContainer,
      defaultReason: "Native probe did not report WFP AppContainer SID evaluation; using soft proxy-env"
    });
    return {
      available: Boolean(res?.supported),
      kernelIsolated: Boolean(res?.kernelIsolated),
      restrictedToken: Boolean(res?.restrictedToken),
      aclIsolation: Boolean(res?.aclIsolation),
      jobObject: Boolean(res?.jobObject),
      appContainer,
      networkIsolation,
      wfpAppContainerEval,
      engine: String(res?.engine ?? "windows-restricted-token"),
      binary: acc.binaryPath,
      elevatedUser: String(res?.elevatedUser ?? elevatedUser),
      elevatedUserReady: Boolean(res?.elevatedUserReady),
      detail: String(res?.detail ?? "Windows Restricted Token ready")
    };
  } catch (err) {
    return {
      available: false,
      kernelIsolated: false,
      appContainer: false,
      networkIsolation: false,
      wfpAppContainerEval: normalizeWfpAppContainerEval(null, {
        appContainer: false,
        defaultReason: `equaxis-native probe failed; WFP evaluation unavailable (${err instanceof Error ? err.message : String(err)})`
      }),
      engine: "win-restricted",
      binary: acc.binaryPath,
      elevatedUser,
      elevatedUserReady: false,
      detail: `equaxis-native probe failed (${err instanceof Error ? err.message : String(err)}); build release binary`
    };
  }
}

/**
 * 通过 equaxis-native 在真实 Windows Restricted Token + NTFS ACL + Job Object 中执行子进程。
 */
export async function execInWindowsNativeSandbox(
  spec,
  command,
  args = [],
  {
    binaryPath,
    env = {},
    isolatedTempDir,
    onData,
    signal,
    spawnImpl = spawn,
    wfpServiceStatus = null
  } = {}
) {
  if (!binaryPath) {
    throw new Error("execInWindowsNativeSandbox: binaryPath is required");
  }
  const winCfg = spec.windowsSandbox ?? {};
  if (signal?.aborted) {
    return {
      exitCode: 137,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      durationMs: 0,
      engine: winCfg.mode === "appcontainer" ? "windows-appcontainer" : "windows-restricted-token",
      kernelIsolated: false,
      networkEnforcedByKernel: false,
      networkIsolationMode: "unrestricted",
      fallbackReason: null,
      aclCleaned: true
    };
  }
  const runId = `wsbx-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const rpcTimeoutMs = Math.max(2000, Number(spec.timeoutMs ?? 60_000) + 5000);
  const protectedTargets = expandProtectedPathsForWindows(spec);

  const result = await invokeSandboxRpc({
    binaryPath,
    method: "sandbox.exec",
    params: {
      runId,
      command,
      args: Array.isArray(args) ? args.map(String) : [],
      cwd: spec.cwd,
      writablePaths: spec.writablePaths ?? [],
      readOnlyPaths: spec.readOnlyPaths ?? [],
      protectedPaths: protectedTargets,
      isolatedTempDir: isolatedTempDir ?? undefined,
      env: Object.fromEntries(
        Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])
      ),
      networkMode: spec.network ?? "full",
      windowsMode: winCfg.mode ?? "auto",
      timeoutMs: spec.timeoutMs ?? 60_000,
      cleanupAclOnExit: winCfg.cleanupAclOnExit !== false,
      maxProcesses: winCfg.maxProcesses ?? 64,
      maxMemoryMb: winCfg.maxMemoryMb ?? 2048
    },
    spawnImpl,
    timeoutMs: rpcTimeoutMs,
    signal,
    onData
  });

  const isFilterNetwork = spec?.network === "allowlist" || spec?.network === "loopback";
  const hasProxyEnv = Boolean(
    env?.HTTP_PROXY ||
      env?.HTTPS_PROXY ||
      env?.ALL_PROXY ||
      env?.http_proxy ||
      env?.https_proxy ||
      env?.EQUAXIS_SANDBOX_PROXY
  );
  const wfpCheck = createWfpEnforcedCheck({
    ...(wfpServiceStatus && typeof wfpServiceStatus === "object" ? wfpServiceStatus : {}),
    ...(result?.wfpAppContainerEval && typeof result.wfpAppContainerEval === "object" ? result.wfpAppContainerEval : {}),
    ...(result?.wfpRulesActive !== undefined ? { wfpRulesActive: result.wfpRulesActive } : {}),
    ...(result?.requiresElevation !== undefined ? { requiresElevation: result.requiresElevation } : {}),
    ...(result?.tokenElevated !== undefined ? { tokenElevated: result.tokenElevated } : {}),
    proxyConfigured: hasProxyEnv
  });
  const wfpDecision = wfpCheck({ spec });
  const wfpActive = Boolean(wfpDecision.enforced && result?.networkEnforcedByKernel !== false);

  let networkEnforcedByKernel;
  let networkIsolationMode;
  let networkIsolationReason;

  if (isFilterNetwork) {
    // 非管理员未提权或无活跃 WFP 规则时，严格诚实标记 networkEnforcedByKernel=false 与 proxy-env，绝不虚标
    if (wfpActive) {
      networkEnforcedByKernel = true;
      networkIsolationMode = "kernel-wfp";
      networkIsolationReason = String(
        result?.networkIsolationReason ?? "Windows WFP AppContainer SID kernel allowlist service active"
      );
    } else {
      networkEnforcedByKernel = false;
      networkIsolationMode = hasProxyEnv ? "proxy-env" : "unrestricted";
      networkIsolationReason = String(
        result?.networkIsolationReason ??
          (hasProxyEnv
            ? "Windows allowlist/loopback has no active elevated WFP service rules; using soft proxy-env"
            : "Windows allowlist/loopback has no filtering proxy configured; outbound sockets unrestricted")
      );
    }
  } else {
    networkEnforcedByKernel = Boolean(result?.networkEnforcedByKernel);
    networkIsolationMode = String(
      result?.networkIsolationMode ?? (networkEnforcedByKernel ? "kernel-none" : "unrestricted")
    );
    if (typeof result?.networkIsolationReason === "string" && result.networkIsolationReason.trim()) {
      networkIsolationReason = result.networkIsolationReason.trim();
    }
  }

  const fallbackReason =
    typeof result?.fallbackReason === "string" && result.fallbackReason.trim()
      ? result.fallbackReason.trim()
      : typeof result?.fallback_reason === "string" && result.fallback_reason.trim()
        ? result.fallback_reason.trim()
        : null;

  return {
    exitCode: typeof result?.exitCode === "number" ? result.exitCode : 1,
    stdout: String(result?.stdout ?? ""),
    stderr: String(result?.stderr ?? ""),
    timedOut: Boolean(result?.timedOut),
    aborted: Boolean(result?.aborted),
    durationMs: Number(result?.durationMs ?? 0),
    engine: String(result?.engine ?? "windows-restricted-token"),
    kernelIsolated: Boolean(result?.kernelIsolated),
    networkEnforcedByKernel,
    networkIsolationMode,
    ...(networkIsolationReason ? { networkIsolationReason } : {}),
    fallbackReason,
    aclCleaned: Boolean(result?.aclCleaned)
  };
}

/**
 * 生成可审阅的管理员 PowerShell 脚本，用于在宿主机上可选创建/卸载专用低权限 Windows 沙箱账户。
 */
export function generateWindowsSandboxUserSetupScript({ username = DEFAULT_ELEVATED_USER } = {}) {
  const safeUser = String(username || DEFAULT_ELEVATED_USER).replace(/[^A-Za-z0-9._-]/g, "");
  return [
    `# Equaxis Windows Sandbox Optional Dedicated Low-Privilege Account Setup`,
    `# Run inside an elevated PowerShell window (Run as Administrator).`,
    `param([switch]$Uninstall)`,
    `$ErrorActionPreference = 'Stop'`,
    `$Account = '${safeUser}'`,
    `if ($Uninstall) {`,
    `  if (Get-LocalUser -Name $Account -ErrorAction SilentlyContinue) {`,
    `    Remove-LocalUser -Name $Account`,
    `    Write-Host "[equaxis-sandbox] Removed local sandbox account '$Account'."`,
    `  } else {`,
    `    Write-Host "[equaxis-sandbox] Account '$Account' is not present."`,
    `  }`,
    `  exit 0`,
    `}`,
    `$Bytes = New-Object byte[] 32`,
    `[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)`,
    `$Password = ConvertTo-SecureString ([Convert]::ToBase64String($Bytes)) -AsPlainText -Force`,
    `if (-not (Get-LocalUser -Name $Account -ErrorAction SilentlyContinue)) {`,
    `  New-LocalUser -Name $Account -Password $Password -Description 'Equaxis Sandbox Unprivileged Account' -PasswordNeverExpires -UserMayNotChangePassword | Out-Null`,
    `}`,
    `# Remove from default Users interactive login groups if needed; keep minimal privileges`,
    `Write-Host "[equaxis-sandbox] Account '$Account' is provisioned. Re-run 'equaxis doctor' or '/sandbox probe' to verify."`
  ].join("\n");
}
