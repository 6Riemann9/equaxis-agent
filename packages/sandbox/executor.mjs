import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSandboxSpec,
  isolationTierRank,
  validateSandboxSpec
} from "#protocol/sandbox-spec";
import { analyzeEscalationFromResult, classifySandboxDenial, isProtectedTarget } from "./denial-classifier.mjs";
import { buildProxyEnv, createNetworkFilterProxy, normalizeTunFakeIpMode } from "./network-proxy.mjs";
import {
  buildContainerInvocation,
  buildLinuxBwrapInvocation,
  buildMacosSeatbeltInvocation,
  buildToolSubprocessEnv,
  buildWindowsRestrictedInvocation,
  resolveNetworkIsolationMetadata
} from "./os-backends.mjs";
import { detectCurrentSandbox, probeSandboxEnvironments } from "./probe.mjs";
import { killProcessTree, spawnTracked } from "./process-tree.mjs";
import { createManagedStreamDecoder } from "./spawn-managed.mjs";
import { buildSshInvocation } from "./ssh-backend.mjs";
import { execInWindowsNativeSandbox } from "./windows-sandbox.mjs";
import { assertPathInside } from "./workspace-guard.mjs";

export { analyzeEscalationFromResult, classifySandboxDenial, isProtectedTarget };

export class SandboxPolicyError extends Error {
  constructor(message, code = "SANDBOX_POLICY_DENIED") {
    super(message);
    this.name = "SandboxPolicyError";
    this.code = code;
  }
}

/**
 * Policy -> SandboxSpec 编译器：把 Control 层权限定性与上下文边界编译为纯数据执行契约。
 */
export function compileSandboxSpecFromPolicy({
  policyDecision = null,
  permissionMode = "default",
  cwd,
  projectRoot = cwd,
  requestedTier,
  fallbackAllowed = true,
  writablePaths,
  readOnlyPaths,
  protectedPaths,
  network,
  allowedHosts,
  timeoutMs = 60_000,
  outputIdleTimeoutMs,
  envPolicy,
  worktree,
  containerImage,
  container,
  ssh,
  windowsSandbox,
  homeDir,
  currentEnv = process.env,
  platform = process.platform,
  fileExists
} = {}) {
  const resolvedCwd = path.resolve(cwd ?? process.cwd());
  const resolvedRoot = path.resolve(projectRoot ?? resolvedCwd);

  if (policyDecision?.decision === "deny" || policyDecision?.risk === "blocked") {
    throw new SandboxPolicyError(
      policyDecision.reason || "Blocked by deterministic security policy",
      "POLICY_BLOCKED"
    );
  }

  const sandboxed = detectCurrentSandbox(currentEnv, { platform, fileExists });
  if (permissionMode === "bypass" && !sandboxed) {
    throw new SandboxPolicyError(
      "Permission mode 'bypass' is strictly forbidden outside an isolated sandbox (bwrap/container/os-sandbox)",
      "BYPASS_REQUIRES_SANDBOX"
    );
  }

  let finalWritable = [];
  const finalReadOnly = Array.isArray(readOnlyPaths) ? [...readOnlyPaths] : [resolvedRoot];
  let finalNetwork = network;

  if (permissionMode === "plan") {
    finalWritable = [];
    if (!finalReadOnly.includes(resolvedCwd)) finalReadOnly.push(resolvedCwd);
    finalNetwork = finalNetwork ?? "none";
  } else if (Array.isArray(writablePaths)) {
    finalWritable = writablePaths.map((p) => path.resolve(resolvedCwd, p));
  } else {
    finalWritable = [resolvedCwd];
  }

  if (policyDecision?.decision !== "allow" && permissionMode !== "bypass") {
    for (const rw of finalWritable) {
      assertPathInside(rw, resolvedRoot);
    }
  }

  const defaultTier = permissionMode === "plan" ? "os-sandbox" : "host";
  const tier = requestedTier ?? defaultTier;

  return createSandboxSpec({
    cwd: resolvedCwd,
    projectRoot: resolvedRoot,
    tier,
    fallbackAllowed: permissionMode === "plan" ? true : fallbackAllowed,
    writablePaths: finalWritable,
    readOnlyPaths: finalReadOnly,
    protectedPaths,
    network: finalNetwork ?? "full",
    allowedHosts,
    timeoutMs,
    ...(outputIdleTimeoutMs !== undefined ? { outputIdleTimeoutMs } : {}),
    envPolicy,
    worktree,
    containerImage,
    container,
    ssh,
    windowsSandbox,
    homeDir
  });
}

function buildAbortedSandboxResult(spec, effectiveTier = spec.tier, extra = {}) {
  return {
    ok: false,
    exitCode: 137,
    signal: null,
    timedOut: false,
    aborted: true,
    durationMs: 0,
    stdout: "",
    stderr: "",
    requestedTier: spec.tier,
    effectiveTier,
    fallbackUsed: false,
    networkEnforcedByKernel: false,
    networkIsolationMode: "unrestricted",
    tierRank: isolationTierRank(effectiveTier),
    proxyDenials: [],
    blockedBySandbox: false,
    escalation: null,
    ...extra
  };
}

function buildHostFallbackEnv(baseEnv, spec, proxyPort) {
  const env = buildToolSubprocessEnv(baseEnv, spec.envPolicy);
  if (proxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
    Object.assign(
      env,
      buildProxyEnv(`http://127.0.0.1:${proxyPort}`, {
        allowLoopback: spec.network === "loopback" || spec.network === "full"
      })
    );
  }
  return env;
}

function buildInvocationForTier(tier, probe, spec, command, args, options) {
  const tierInfo = probe.byTier?.[tier];
  const baseEnv = options.baseEnv ?? process.env;
  const proxyPort = options.proxyPort ?? null;

  if (tier === "host" || tier === "worktree") {
    const env = buildHostFallbackEnv(baseEnv, spec, proxyPort);
    return {
      mode: "spawn",
      effectiveTier: tier,
      fallbackUsed: false,
      kernelIsolated: false,
      ...resolveNetworkIsolationMetadata({ spec, backend: tier, proxyPort }),
      invocation: {
        command,
        args: [...args],
        env
      }
    };
  }

  if (tier === "os-sandbox") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "os-sandbox" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "os-sandbox unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }

    if (tierInfo.engine === "bwrap") {
      const invocation = buildLinuxBwrapInvocation(spec, command, args, {
        bwrapPath: tierInfo.binary ?? "bwrap",
        baseEnv,
        proxyPort
      });
      return {
        mode: "spawn",
        effectiveTier: "os-sandbox",
        fallbackUsed: false,
        kernelIsolated: true,
        networkEnforcedByKernel: invocation.networkEnforcedByKernel,
        networkIsolationMode: invocation.networkIsolationMode,
        invocation
      };
    }
    if (tierInfo.engine === "seatbelt") {
      const invocation = buildMacosSeatbeltInvocation(spec, command, args, {
        sandboxExecPath: tierInfo.binary ?? "/usr/bin/sandbox-exec",
        baseEnv,
        proxyPort
      });
      return {
        mode: "spawn",
        effectiveTier: "os-sandbox",
        fallbackUsed: false,
        kernelIsolated: true,
        networkEnforcedByKernel: invocation.networkEnforcedByKernel,
        networkIsolationMode: invocation.networkIsolationMode,
        invocation
      };
    }

    const isWindowsNativeEngine =
      tierInfo.engine === "windows-restricted-token" || tierInfo.engine === "windows-appcontainer";
    const useNativeWindows =
      options.platform === "win32" &&
      isWindowsNativeEngine &&
      Boolean(tierInfo.binary) &&
      !options.hasCustomSpawn &&
      options.useNativeWindows !== false;

    if (options.platform === "win32" && !useNativeWindows && !options.hasCustomSpawn) {
      if (!spec.fallbackAllowed) {
        throw new Error("Requested tier \"os-sandbox\" requires Windows native sandbox binary");
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: "Windows native sandbox disabled or missing binary; running on host",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }

    const isolatedTmp = options.isolatedTempDir ?? path.join(os.tmpdir(), "equaxis-sbx");
    fs.mkdirSync(isolatedTmp, { recursive: true });
    const windowsAppContainerCapable = Boolean(
      tierInfo.appContainer || tierInfo.networkIsolation || tierInfo.engine === "windows-appcontainer"
    );
    const windowsNetworkIsolated = Boolean(
      useNativeWindows &&
        spec.network === "none" &&
        spec.windowsSandbox?.mode !== "restricted-token" &&
        windowsAppContainerCapable
    );
    const winInv = buildWindowsRestrictedInvocation(spec, command, args, {
      baseEnv,
      isolatedTempDir: isolatedTmp,
      proxyPort,
      engine: windowsNetworkIsolated ? "windows-appcontainer" : (tierInfo.engine ?? "win-restricted"),
      windowsNetworkIsolated
    });

    return {
      mode: useNativeWindows ? "windows-native" : "spawn",
      nativeBinaryPath: tierInfo.binary ?? null,
      isolatedTempDir: isolatedTmp,
      effectiveTier: "os-sandbox",
      fallbackUsed: false,
      kernelIsolated: Boolean(useNativeWindows),
      networkEnforcedByKernel: winInv.networkEnforcedByKernel,
      networkIsolationMode: winInv.networkIsolationMode,
      invocation: winInv
    };
  }

  if (tier === "container") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "container" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "container unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }
    if (options.containerSession) {
      const hostSysKeys = new Set(["PATH", "Path", "COMSPEC", "ComSpec", "SYSTEMROOT", "SystemRoot"]);
      const allowlistSet = new Set(Array.isArray(spec.envPolicy?.allowlist) ? spec.envPolicy.allowlist : []);
      const extraEnv = spec.envPolicy?.extra && typeof spec.envPolicy.extra === "object" ? spec.envPolicy.extra : null;
      const sanitizedEnv = buildToolSubprocessEnv(baseEnv, spec.envPolicy);
      for (const k of hostSysKeys) {
        const isExplicit =
          Boolean(extraEnv && Object.prototype.hasOwnProperty.call(extraEnv, k) && extraEnv[k] !== undefined) ||
          allowlistSet.has(k);
        if (!isExplicit) delete sanitizedEnv[k];
      }
      return {
        mode: "container-session",
        effectiveTier: "container",
        fallbackUsed: false,
        kernelIsolated: true,
        ...resolveNetworkIsolationMetadata({ spec, backend: "container", proxyPort }),
        invocation: {
          command,
          args: [...args],
          env: sanitizedEnv
        }
      };
    }
    const invocation = buildContainerInvocation(spec, command, args, {
      engine: tierInfo.engine ?? "docker",
      baseEnv,
      proxyPort
    });
    return {
      mode: "spawn",
      effectiveTier: "container",
      fallbackUsed: false,
      kernelIsolated: true,
      networkEnforcedByKernel: invocation.networkEnforcedByKernel,
      networkIsolationMode: invocation.networkIsolationMode,
      invocation
    };
  }

  if (tier === "ssh") {
    if (!tierInfo?.available) {
      if (!spec.fallbackAllowed) {
        throw new Error(`Requested tier "ssh" unavailable: ${tierInfo?.detail ?? "unknown"}`);
      }
      return {
        mode: "spawn",
        effectiveTier: "host",
        fallbackUsed: true,
        kernelIsolated: false,
        fallbackReason: tierInfo?.detail ?? "ssh unavailable",
        ...resolveNetworkIsolationMetadata({ spec, backend: "host", proxyPort, fallbackUsed: true }),
        invocation: {
          command,
          args: [...args],
          env: buildHostFallbackEnv(baseEnv, spec, proxyPort)
        }
      };
    }
    return {
      mode: "spawn",
      effectiveTier: "ssh",
      fallbackUsed: false,
      kernelIsolated: false,
      ...resolveNetworkIsolationMetadata({ spec, backend: "ssh", proxyPort }),
      invocation: buildSshInvocation(spec, command, args, {
        platform: options.platform,
        sshPath: tierInfo.binary ?? "ssh",
        sshConfigPath: options.sshConfigPath,
        baseEnv,
        rawCommand: Boolean(options.rawCommand)
      })
    };
  }

  throw new Error(`Unsupported sandbox tier: ${tier}`);
}

/**
 * 完整执行管道：校验 SandboxSpec -> 按需启动/复用过滤代理 -> 编译 5 级隔离层 -> 受追踪进程流式执行与超时/取消熔断 -> 阻断检测产出 EscalationRequest。
 */
export async function executeInSandbox(
  spec,
  {
    command,
    args = [],
    rawCommand = false,
    onData,
    spawnImpl,
    probeImpl = probeSandboxEnvironments,
    probe,
    proxy = null,
    containerSession = null,
    enableNetworkProxy = true,
    useNativeWindows = true,
    nativeBinaryPath,
    repoRoot,
    sshConfigPath,
    platform = process.platform,
    execFileImpl,
    existsSyncImpl,
    baseEnv = process.env,
    allowTunFakeIp,
    fallbackEncoding,
    locale,
    signal,
    toolCallId
  } = {}
) {
  const check = validateSandboxSpec(spec);
  if (!check.ok) {
    throw new Error(`Invalid SandboxSpec: ${check.errors.join("; ")}`);
  }
  if (!String(command ?? "").trim()) {
    throw new Error("executeInSandbox: command is required");
  }
  if (signal?.aborted) {
    return buildAbortedSandboxResult(spec);
  }

  const effectiveProbe = probe ?? await probeImpl({
    platform,
    env: baseEnv,
    execFileImpl,
    existsSyncImpl,
    nativeBinaryPath,
    repoRoot,
    sshConfigPath
  });
  if (signal?.aborted) {
    return buildAbortedSandboxResult(spec);
  }

  // 按需创建临时本地代理（allowlist / loopback / full 下统一保底拦截私网/元数据 SSRF）
  let ownedProxy = null;
  let activeProxy = proxy;
  if (
    !activeProxy &&
    enableNetworkProxy &&
    (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full") &&
    spec.tier !== "ssh"
  ) {
    const resolvedFakeIpOption =
      allowTunFakeIp !== undefined
        ? normalizeTunFakeIpMode(allowTunFakeIp)
        : normalizeTunFakeIpMode(baseEnv?.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP);
    ownedProxy = createNetworkFilterProxy({
      policy: spec.network,
      allowedHosts: spec.allowedHosts,
      allowLoopback: spec.network === "loopback" || spec.network === "full",
      allowTunFakeIp: resolvedFakeIpOption
    });
    await ownedProxy.start();
    activeProxy = ownedProxy;
  }

  const denialWindowStartMs = Date.now();
  const denialStartId = activeProxy?.lastDenialId ?? 0;
  let ownedTempDir = null;
  if (spec.tier === "os-sandbox" && platform === "win32" && !signal?.aborted) {
    ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-"));
  }

  try {
    const resolved = buildInvocationForTier(spec.tier, effectiveProbe, spec, command, args, {
      baseEnv,
      platform,
      proxyPort: activeProxy?.port ?? null,
      isolatedTempDir: ownedTempDir,
      containerSession,
      rawCommand,
      sshConfigPath,
      hasCustomSpawn: typeof spawnImpl === "function",
      useNativeWindows
    });
    const { mode, invocation, effectiveTier, fallbackUsed, fallbackReason } = resolved;

    if (signal?.aborted) {
      return buildAbortedSandboxResult(spec, effectiveTier, {
        fallbackUsed: Boolean(fallbackUsed),
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(resolved.kernelIsolated !== undefined ? { kernelIsolated: resolved.kernelIsolated } : {}),
        networkEnforcedByKernel: Boolean(resolved.networkEnforcedByKernel),
        networkIsolationMode: resolved.networkIsolationMode
      });
    }

    const startMs = Date.now();
    let runOutcome;

    if (mode === "container-session" && containerSession) {
      runOutcome = await containerSession.exec(command, args, {
        cwd: spec.cwd,
        env: undefined,
        timeoutMs: spec.timeoutMs,
        signal,
        onData,
        baseEnv
      });
    } else if (mode === "windows-native" && resolved.nativeBinaryPath) {
      runOutcome = await execInWindowsNativeSandbox(spec, invocation.command, invocation.args, {
        binaryPath: resolved.nativeBinaryPath,
        env: invocation.env,
        isolatedTempDir: resolved.isolatedTempDir,
        onData,
        signal,
        spawnImpl: spawnImpl ?? spawn
      });
    } else {
      const activeSpawn = spawnImpl ?? spawn;
      runOutcome = await new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let idleTimedOut = false;
        let aborted = false;

        const child = spawnTracked({
          command: invocation.command,
          args: invocation.args,
          options: {
            cwd: spec.cwd,
            env: invocation.env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: platform !== "win32",
            windowsHide: true
          },
          label: `sandbox:${effectiveTier}`,
          spawnImpl: activeSpawn
        });

        let stdout = "";
        let stderr = "";
        const idleLimitMs =
          typeof spec.outputIdleTimeoutMs === "number" &&
          Number.isFinite(spec.outputIdleTimeoutMs) &&
          spec.outputIdleTimeoutMs > 0 &&
          spec.outputIdleTimeoutMs < spec.timeoutMs
            ? Math.floor(spec.outputIdleTimeoutMs)
            : 0;
        let idleTimer = null;

        const armIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          if (idleLimitMs <= 0 || settled) return;
          idleTimer = setTimeout(() => {
            if (settled) return;
            timedOut = true;
            idleTimedOut = true;
            if (child?.pid) {
              void killProcessTree(child.pid, { platform }).catch(() => {
                // catch-ok: 输出静默超时清理子进程树容错
              });
            }
          }, idleLimitMs);
          idleTimer.unref?.();
        };

        const cleanupListeners = () => {
          clearTimeout(timer);
          if (idleTimer) clearTimeout(idleTimer);
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          if (child?.pid) {
            void killProcessTree(child.pid, { platform }).catch(() => {
              // catch-ok: 命令超时清理子进程树容错
            });
          }
        }, spec.timeoutMs);
        timer.unref?.();
        armIdleTimer();

        const onAbort = () => {
          aborted = true;
          if (child?.pid) {
            void killProcessTree(child.pid, { platform }).catch(() => {});
          }
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        const stdoutDecoder = createManagedStreamDecoder({ platform, fallbackEncoding, locale });
        const stderrDecoder = createManagedStreamDecoder({ platform, fallbackEncoding, locale });

        const emitDecodedChunk = (decoder, rawChunk, append) => {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
          const decoded = decoder.write(buf);
          if (decoded) {
            append(decoded);
            if (typeof onData === "function") onData(Buffer.from(decoded, "utf8"));
          }
        };

        child.stdout?.on?.("data", (chunk) => {
          armIdleTimer();
          emitDecodedChunk(stdoutDecoder, chunk, (text) => {
            stdout += text;
          });
        });

        child.stderr?.on?.("data", (chunk) => {
          armIdleTimer();
          emitDecodedChunk(stderrDecoder, chunk, (text) => {
            stderr += text;
          });
        });

        child.once?.("error", (err) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          reject(err);
        });

        child.once?.("close", (code, sig) => {
          if (settled) return;
          settled = true;
          const outTail = stdoutDecoder.end();
          if (outTail) {
            stdout += outTail;
            if (typeof onData === "function") onData(Buffer.from(outTail, "utf8"));
          }
          const errTail = stderrDecoder.end();
          if (errTail) {
            stderr += errTail;
            if (typeof onData === "function") onData(Buffer.from(errTail, "utf8"));
          }
          cleanupListeners();
          resolve({
            exitCode: typeof code === "number" ? code : 1,
            signal: sig ?? null,
            timedOut,
            ...(idleTimedOut ? { idleTimedOut: true } : {}),
            aborted,
            durationMs: Date.now() - startMs,
            stdout,
            stderr
          });
        });
      });
    }

    const proxyDenials = activeProxy
      ? activeProxy.drainDenials({ sinceMs: denialWindowStartMs, sinceId: denialStartId })
      : [];

    const escalation = !runOutcome.timedOut && !runOutcome.aborted
      ? classifySandboxDenial({
          exitCode: runOutcome.exitCode,
          stdout: runOutcome.stdout,
          stderr: runOutcome.stderr,
          spec,
          command: [command, ...args].join(" ").trim(),
          toolCallId,
          proxyDenials
        })
      : null;

    const effectiveKernelIsolated = runOutcome.kernelIsolated ?? resolved.kernelIsolated;
    const effectiveNetworkEnforcedByKernel =
      runOutcome.networkEnforcedByKernel ?? Boolean(resolved.networkEnforcedByKernel);
    const effectiveNetworkIsolationMode =
      runOutcome.networkIsolationMode ?? resolved.networkIsolationMode;
    const effectiveFallbackReason =
      (typeof fallbackReason === "string" && fallbackReason.trim() ? fallbackReason.trim() : null) ??
      (typeof runOutcome.fallbackReason === "string" && runOutcome.fallbackReason.trim()
        ? runOutcome.fallbackReason.trim()
        : null);
    const effectiveFallbackUsed = Boolean(
      fallbackUsed || runOutcome.fallbackUsed || effectiveFallbackReason
    );

    return {
      ok: runOutcome.exitCode === 0 && !runOutcome.timedOut && !runOutcome.aborted,
      exitCode: runOutcome.exitCode,
      signal: runOutcome.signal ?? null,
      timedOut: Boolean(runOutcome.timedOut),
      idleTimedOut: Boolean(runOutcome.idleTimedOut),
      aborted: Boolean(runOutcome.aborted),
      durationMs: runOutcome.durationMs,
      stdout: runOutcome.stdout,
      stderr: runOutcome.stderr,
      requestedTier: spec.tier,
      effectiveTier,
      fallbackUsed: effectiveFallbackUsed,
      ...(effectiveFallbackReason ? { fallbackReason: effectiveFallbackReason } : {}),
      ...(effectiveKernelIsolated !== undefined ? { kernelIsolated: effectiveKernelIsolated } : {}),
      networkEnforcedByKernel: Boolean(effectiveNetworkEnforcedByKernel),
      networkIsolationMode: effectiveNetworkIsolationMode,
      ...(runOutcome.engine ? { engine: runOutcome.engine } : {}),
      tierRank: isolationTierRank(effectiveTier),
      proxyDenials,
      blockedBySandbox: Boolean(escalation),
      escalation
    };
  } finally {
    if (ownedTempDir) {
      try {
        fs.rmSync(ownedTempDir, { recursive: true, force: true });
      } catch {
        // catch-ok: 临时沙箱工作目录清理失败不影响主执行结果返回
      }
    }
    if (ownedProxy) {
      await ownedProxy.close();
    }
  }
}
