import { spawn } from "node:child_process";
import { isolationTierRank, validateSandboxSpec } from "#protocol/sandbox-spec";
import { createContainerSession } from "./container-session.mjs";
import { classifySandboxDenial, executeInSandbox } from "./executor.mjs";
import {
  createNetworkFilterProxy,
  normalizeTunFakeIpMode,
  parseHostPort,
  startUnixSocketProxyBridge
} from "./network-proxy.mjs";
import { buildLinuxBwrapInvocation, sanitizeToolSubprocessEnv } from "./os-backends.mjs";
import { probeKernelNetworkAllowlist, probeSandboxEnvironments } from "./probe.mjs";
import { killProcessTree, spawnTracked } from "./process-tree.mjs";
import { createManagedStreamDecoder } from "./spawn-managed.mjs";
import {
  POWERSHELL_PARSER_ERROR_RE,
  POWERSHELL_SYNTAX_DIAGNOSTIC_HINT,
  WINDOWS_POWERSHELL_SANDBOX_NOTE,
  adaptCommandForWindowsPowerShell,
  describeWindowsSandboxShell,
  isMsysBashShell,
  resolveDefaultBashShell,
  resolveDefaultPowerShell,
  resolveWindowsNativePosixShell,
  shouldEmitWindowsPowerShellHint,
  wrapCommandForWindowsBusyBox,
  wrapCommandForWindowsSandboxPowerShell
} from "./windows-shell-hints.mjs";
import { scheduleWindowsBusyBoxBootstrap } from "./windows-busybox-bootstrap.mjs";

export {
  adaptCommandForWindowsPowerShell,
  describeWindowsSandboxShell,
  isMsysBashShell,
  resolveDefaultBashShell,
  resolveDefaultPowerShell,
  resolveWindowsNativePosixShell,
  shouldEmitWindowsPowerShellHint,
  wrapCommandForWindowsBusyBox,
  wrapCommandForWindowsSandboxPowerShell
};

/**
 * @typedef {Object} SandboxTierProbeEntry
 * @property {string} tier
 * @property {string} label
 * @property {string | null} engine
 * @property {boolean} available
 * @property {string | null} [binary]
 * @property {boolean} kernelIsolated
 * @property {string} detail
 *
 * @typedef {Object} SandboxProbeReport
 * @property {string} platform
 * @property {boolean} currentlySandboxed
 * @property {SandboxTierProbeEntry[]} tiers
 * @property {Record<string, SandboxTierProbeEntry>} byTier
 *
 * @typedef {Object} SandboxExecutionOutcome
 * @property {boolean} ok
 * @property {number} exitCode
 * @property {string | null} signal
 * @property {boolean} timedOut
 * @property {boolean} aborted
 * @property {number} durationMs
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} requestedTier
 * @property {string} effectiveTier
 * @property {boolean} fallbackUsed
 * @property {string} [fallbackReason]
 * @property {boolean} [kernelIsolated]
 * @property {string} [engine]
 * @property {string} [effectiveShell]
 * @property {boolean} [routedToPowerShell]
 * @property {number} tierRank
 * @property {any[]} proxyDenials
 * @property {boolean} blockedBySandbox
 * @property {any} escalation
 * @property {boolean} [escalated]
 * @property {any} [initialEscalation]
 * @property {boolean} [escalationDeniedByUser]
 *
 * @typedef {Object} PiBashOperationsOptions
 * @property {(cwd: string, env?: NodeJS.ProcessEnv) => any | Promise<any>} resolveSpec
 * @property {Record<string, string | undefined>} [baseEnv]
 * @property {(ctx: { spec: any; cwd: string }) => { shell: string; args: string[]; kind: string }} [resolveShell]
 * @property {string} [toolCallId]
 * @property {(escalation: any, opts?: { signal?: AbortSignal }) => Promise<{ approved?: boolean; rememberForSession?: boolean }>} [onEscalation]
 * @property {boolean | "dns" | "off" | "all"} [allowTunFakeIp]
 * @property {(ev: { spec: any; command: string; cwd: string; effectiveShell: string; routedToPowerShell: boolean; result: SandboxExecutionOutcome }) => void} [onExecutionEvent]
 */

function buildSessionAbortedResult(spec) {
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
    effectiveTier: spec.tier,
    fallbackUsed: false,
    tierRank: isolationTierRank(spec.tier),
    proxyDenials: [],
    blockedBySandbox: false,
    escalation: null
  };
}

/**
 * 创建会话级 SandboxSession：缓存环境探测、懒启/复用网络过滤代理与 OCI 容器，并提供 Pi BashOperations 与单次提权闭环。
 */
export function createSandboxSession(options = {}) {
  const platform = options.platform ?? process.platform;
  const probeImpl = options.probeImpl ?? probeSandboxEnvironments;
  const containerFactory = options.containerFactory ?? createContainerSession;

  let cachedProbe = null;
  let probePromise = null;
  let cachedKernelNetProbe = null;
  let kernelNetProbePromise = null;
  let proxy = null;
  let proxyStartPromise = null;
  let disposed = false;

  const sessionAllowedHosts = new Set(
    Array.isArray(options.allowedHosts)
      ? options.allowedHosts.map((h) => String(h).trim()).filter(Boolean)
      : []
  );
  const containerSessions = new Map();

  let execCount = 0;
  let inFlightExecs = 0;
  let escalationCount = 0;
  let blockedCount = 0;

  async function ensureProbe(force = false) {
    if (force) {
      cachedProbe = null;
      probePromise = null;
      cachedKernelNetProbe = null;
      kernelNetProbePromise = null;
    }
    if (cachedProbe) return cachedProbe;
    if (!probePromise) {
      probePromise = Promise.resolve(
        probeImpl({
          platform,
          env: options.baseEnv ?? process.env,
          execFileImpl: options.execFileImpl,
          existsSyncImpl: options.existsSyncImpl,
          nativeBinaryPath: options.nativeBinaryPath,
          repoRoot: options.repoRoot,
          sshConfigPath: options.sshConfigPath,
          elevatedUser: options.elevatedUser
        })
      )
        .then((res) => {
          cachedProbe = res;
          return res;
        })
        .finally(() => {
          probePromise = null;
        });
    }
    return probePromise;
  }

  async function ensureKernelNetworkAllowlistProbe(force = false, probe = null) {
    if (force) {
      cachedKernelNetProbe = null;
      kernelNetProbePromise = null;
    }
    if (cachedKernelNetProbe) return cachedKernelNetProbe;
    if (!kernelNetProbePromise) {
      const kernelProbeImpl = options.probeKernelNetworkAllowlistImpl ?? probeKernelNetworkAllowlist;
      kernelNetProbePromise = Promise.resolve(
        kernelProbeImpl({
          platform,
          env: options.baseEnv ?? process.env,
          execFileImpl: options.execFileImpl,
          existsSyncImpl: options.existsSyncImpl,
          spawnImpl: options.spawnImpl,
          nativeBinaryPath: options.nativeBinaryPath,
          repoRoot: options.repoRoot,
          elevatedUser: options.elevatedUser,
          bwrapPath: probe?.byTier?.["os-sandbox"]?.binary ?? undefined
        })
      )
        .then((res) => {
          cachedKernelNetProbe = res;
          return res;
        })
        .finally(() => {
          kernelNetProbePromise = null;
        });
    }
    return kernelNetProbePromise;
  }

  async function runSpawnInvocation(invocation, spec, execOpts) {
    if (execOpts.signal?.aborted) {
      return {
        exitCode: 137,
        signal: null,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdout: "",
        stderr: ""
      };
    }
    const activeSpawn = execOpts.spawnImpl ?? options.spawnImpl ?? spawn;
    const startMs = Date.now();
    return await new Promise((resolve, reject) => {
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
        label: "sandbox:os-sandbox",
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
        if (execOpts.signal && onAbort) {
          execOpts.signal.removeEventListener("abort", onAbort);
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) {
          void killProcessTree(child.pid, { platform }).catch(() => {});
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
      if (execOpts.signal) {
        if (execOpts.signal.aborted) {
          onAbort();
        } else {
          execOpts.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const decoderOpts = {
        platform,
        fallbackEncoding: execOpts.fallbackEncoding ?? options.fallbackEncoding,
        locale: execOpts.locale ?? options.locale
      };
      const stdoutDecoder = createManagedStreamDecoder(decoderOpts);
      const stderrDecoder = createManagedStreamDecoder(decoderOpts);

      const emitDecoded = (decoder, rawChunk, append) => {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
        const decoded = decoder.write(buf);
        if (decoded) {
          append(decoded);
          if (typeof execOpts.onData === "function") execOpts.onData(Buffer.from(decoded, "utf8"));
        }
      };

      child.stdout?.on?.("data", (chunk) => {
        armIdleTimer();
        emitDecoded(stdoutDecoder, chunk, (text) => {
          stdout += text;
        });
      });

      child.stderr?.on?.("data", (chunk) => {
        armIdleTimer();
        emitDecoded(stderrDecoder, chunk, (text) => {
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
          if (typeof execOpts.onData === "function") execOpts.onData(Buffer.from(outTail, "utf8"));
        }
        const errTail = stderrDecoder.end();
        if (errTail) {
          stderr += errTail;
          if (typeof execOpts.onData === "function") execOpts.onData(Buffer.from(errTail, "utf8"));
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

  function resolveFakeIpPolicyFlag(execOpts) {
    if (execOpts?.allowTunFakeIp !== undefined) return normalizeTunFakeIpMode(execOpts.allowTunFakeIp);
    if (options.allowTunFakeIp !== undefined) return normalizeTunFakeIpMode(options.allowTunFakeIp);
    const rawEnv = execOpts?.baseEnv?.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP ??
      options.baseEnv?.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
    return normalizeTunFakeIpMode(rawEnv);
  }

  function mergedAllowedHosts(specHosts = []) {
    return [...new Set([...sessionAllowedHosts, ...(specHosts ?? [])])];
  }

  function needsProxyForNetwork(network) {
    return network === "allowlist" || network === "loopback" || network === "full";
  }

  async function ensureProxyForSpec(spec, allowTunFakeIp = false) {
    if (!needsProxyForNetwork(spec.network)) {
      return null;
    }
    if (spec.tier === "ssh") {
      return null;
    }
    if (options.enableNetworkProxy === false) {
      return null;
    }
    const allowLoopback = spec.network === "loopback" || spec.network === "full";
    if (!proxy) {
      if (!proxyStartPromise) {
        proxyStartPromise = (async () => {
          const p = createNetworkFilterProxy({
            policy: spec.network,
            allowedHosts: mergedAllowedHosts(spec.allowedHosts),
            allowLoopback,
            allowTunFakeIp,
            lookupImpl: options.lookupImpl
          });
          await p.start();
          proxy = p;
          return p;
        })().finally(() => {
          proxyStartPromise = null;
        });
      }
      await proxyStartPromise;
    } else {
      proxy.updatePolicy({
        policy: spec.network,
        allowedHosts: mergedAllowedHosts(spec.allowedHosts),
        allowLoopback,
        allowTunFakeIp
      });
    }
    return proxy;
  }

  async function getContainerSession(spec, probe, sessionOpts = {}) {
    if (spec.tier !== "container" || spec.container?.reuseSession === false) {
      return null;
    }
    const tierInfo = probe.byTier?.container;
    if (!tierInfo?.available) return null;

    const effectiveProxyPort =
      sessionOpts && typeof sessionOpts.isolatedProxyPort === "number"
        ? sessionOpts.isolatedProxyPort
        : proxy?.port ?? null;
    if (
      (spec.network === "allowlist" || spec.network === "loopback") &&
      options.enableNetworkProxy !== false &&
      !(typeof effectiveProxyPort === "number" && effectiveProxyPort > 0)
    ) {
      throw new Error("Container sandbox with restricted network requires a valid filter proxy port");
    }

    const image = spec.container?.image || spec.containerImage || "node:22-alpine";
    const key = [
      tierInfo.engine || "docker",
      image,
      spec.projectRoot || spec.cwd,
      spec.cwd,
      spec.network,
      (spec.writablePaths ?? []).join(","),
      (spec.readOnlyPaths ?? []).join(","),
      (spec.protectedPaths ?? []).join(","),
      (spec.container?.extraHosts ?? []).join(","),
      String(spec.container?.memoryMb ?? ""),
      String(spec.container?.pidsLimit ?? ""),
      String(effectiveProxyPort ?? "")
    ].join("|");

    let session = containerSessions.get(key);
    if (!session) {
      session = containerFactory({
        spec,
        engine: tierInfo.engine || "docker",
        proxyPort: effectiveProxyPort,
        spawnImpl: options.spawnImpl,
        execFileImpl: options.execFileImpl,
        platform
      });
      containerSessions.set(key, session);
    }
    return session;
  }

  async function exec(spec, execOpts = {}) {
    if (disposed) throw new Error("SandboxSession has been disposed");
    if (execOpts.signal?.aborted) {
      return buildSessionAbortedResult(spec);
    }
    execCount += 1;
    inFlightExecs += 1;

    try {
      const probe = await ensureProbe(false);
      if (execOpts.signal?.aborted) {
        return buildSessionAbortedResult(spec);
      }
      const effectiveSpec =
        sessionAllowedHosts.size > 0
          ? { ...spec, allowedHosts: mergedAllowedHosts(spec.allowedHosts) }
          : spec;

      // 并发多请求或单次提权重试（rememberForSession: false）使用独立一次性代理，防止污染共享代理白名单或串收拒绝记录
      const needsIsolatedProxy =
        Boolean(execOpts.isolatedProxy) ||
        (inFlightExecs > 1 &&
          needsProxyForNetwork(effectiveSpec.network) &&
          effectiveSpec.tier !== "ssh" &&
          options.enableNetworkProxy !== false);

      const allowTunFakeIp = resolveFakeIpPolicyFlag(execOpts);
      let activeProxy = null;
      let oneShotProxy = null;
      if (needsIsolatedProxy) {
        if (
          needsProxyForNetwork(effectiveSpec.network) &&
          effectiveSpec.tier !== "ssh" &&
          options.enableNetworkProxy !== false
        ) {
          oneShotProxy = createNetworkFilterProxy({
            policy: effectiveSpec.network,
            allowedHosts: mergedAllowedHosts(effectiveSpec.allowedHosts),
            allowLoopback: effectiveSpec.network === "loopback" || effectiveSpec.network === "full",
            allowTunFakeIp,
            lookupImpl: options.lookupImpl
          });
          await oneShotProxy.start();
          activeProxy = oneShotProxy;
        }
      } else {
        activeProxy = await ensureProxyForSpec(effectiveSpec, allowTunFakeIp);
      }

      if (execOpts.signal?.aborted) {
        return buildSessionAbortedResult(effectiveSpec);
      }

      try {
        // Linux bwrap + allowlist/loopback 优先探测并启用 0o600 UDS 代理桥接进入 --unshare-net 命名空间；不可用时透明回退 proxy-env
        const canTryLinuxKernelAllowlist =
          platform === "linux" &&
          effectiveSpec.tier === "os-sandbox" &&
          (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback") &&
          probe.byTier?.["os-sandbox"]?.available === true &&
          probe.byTier?.["os-sandbox"]?.engine === "bwrap" &&
          options.enableNetworkProxy !== false &&
          options.enableKernelNetworkAllowlist !== false &&
          execOpts.enableKernelNetworkAllowlist !== false &&
          Boolean(activeProxy?.port);

        let fallbackKernelReason = null;
        if (canTryLinuxKernelAllowlist) {
          const check = validateSandboxSpec(effectiveSpec);
          if (!check.ok) {
            throw new Error(`Invalid SandboxSpec: ${check.errors.join("; ")}`);
          }
          if (!String(execOpts.command ?? "").trim()) {
            throw new Error("executeInSandbox: command is required");
          }

          const kernelNetProbe = execOpts.kernelNetworkAllowlistProbe
            ? await Promise.resolve(execOpts.kernelNetworkAllowlistProbe)
            : await ensureKernelNetworkAllowlistProbe(false, probe);

          if (kernelNetProbe?.supported) {
            const startBridge =
              execOpts.startUnixSocketProxyBridgeImpl ??
              options.startUnixSocketProxyBridgeImpl ??
              startUnixSocketProxyBridge;
            let udsBridge = null;
            let bridgeStarted = false;
            try {
              udsBridge = await startBridge({ proxy: activeProxy });
              bridgeStarted = true;
            } catch (bridgeErr) {
              fallbackKernelReason = `UDS proxy bridge unavailable (${
                bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr)
              }); falling back to proxy-env`;
            }

            if (bridgeStarted && udsBridge) {
              try {
                const denialWindowStartMs = Date.now();
                const denialStartId = activeProxy.lastDenialId ?? 0;
                const invocation = buildLinuxBwrapInvocation(
                  effectiveSpec,
                  execOpts.command,
                  execOpts.args ?? [],
                  {
                    bwrapPath: probe.byTier["os-sandbox"].binary ?? "bwrap",
                    baseEnv: execOpts.baseEnv ?? options.baseEnv ?? process.env,
                    proxyPort: activeProxy.port,
                    kernelProxyBridge: {
                      hostSocketPath: udsBridge.hostSocketPath ?? udsBridge.socketPath,
                      guestSocketPath: execOpts.guestSocketPath ?? "/tmp/.equaxis-proxy.sock"
                    },
                    nodePath: execOpts.nodePath ?? options.nodePath
                  }
                );
                const runOutcome = await runSpawnInvocation(invocation, effectiveSpec, execOpts);
                const proxyDenials = activeProxy.drainDenials({
                  sinceMs: denialWindowStartMs,
                  sinceId: denialStartId
                });
                const escalation =
                  !runOutcome.timedOut && !runOutcome.aborted
                    ? classifySandboxDenial({
                        exitCode: runOutcome.exitCode,
                        stdout: runOutcome.stdout,
                        stderr: runOutcome.stderr,
                        spec: effectiveSpec,
                        command: [execOpts.command, ...(execOpts.args ?? [])].join(" ").trim(),
                        toolCallId: execOpts.toolCallId,
                        proxyDenials
                      })
                    : null;

                const bridgeRes = {
                  ok: runOutcome.exitCode === 0 && !runOutcome.timedOut && !runOutcome.aborted,
                  exitCode: runOutcome.exitCode,
                  signal: runOutcome.signal ?? null,
                  timedOut: Boolean(runOutcome.timedOut),
                  aborted: Boolean(runOutcome.aborted),
                  durationMs: runOutcome.durationMs,
                  stdout: runOutcome.stdout,
                  stderr: runOutcome.stderr,
                  requestedTier: effectiveSpec.tier,
                  effectiveTier: "os-sandbox",
                  fallbackUsed: false,
                  kernelIsolated: true,
                  networkEnforcedByKernel: Boolean(invocation.networkEnforcedByKernel),
                  networkIsolationMode: invocation.networkIsolationMode,
                  ...(invocation.networkIsolationReason
                    ? { networkIsolationReason: invocation.networkIsolationReason }
                    : {}),
                  engine: "bwrap",
                  tierRank: isolationTierRank("os-sandbox"),
                  proxyDenials,
                  blockedBySandbox: Boolean(escalation),
                  escalation
                };
                if (bridgeRes.blockedBySandbox) {
                  blockedCount += 1;
                }
                return bridgeRes;
              } finally {
                await udsBridge.close();
              }
            }
          } else {
            fallbackKernelReason =
              kernelNetProbe?.reason ||
              "Linux bwrap --unshare-net UDS bridge unavailable; falling back to proxy-env";
          }
        }

        const containerSession = await getContainerSession(effectiveSpec, probe, {
          isolatedProxyPort: activeProxy?.port ?? null
        });

        if (execOpts.signal?.aborted) {
          return buildSessionAbortedResult(effectiveSpec);
        }

        const res = await executeInSandbox(effectiveSpec, {
          ...execOpts,
          platform,
          probe,
          proxy: activeProxy,
          allowTunFakeIp,
          containerSession,
          enableNetworkProxy: false,
          spawnImpl: execOpts.spawnImpl ?? options.spawnImpl,
          execFileImpl: execOpts.execFileImpl ?? options.execFileImpl,
          existsSyncImpl: execOpts.existsSyncImpl ?? options.existsSyncImpl,
          nativeBinaryPath: execOpts.nativeBinaryPath ?? options.nativeBinaryPath,
          repoRoot: execOpts.repoRoot ?? options.repoRoot,
          sshConfigPath: execOpts.sshConfigPath ?? options.sshConfigPath,
          useNativeWindows: execOpts.useNativeWindows ?? options.useNativeWindows
        });

        // 当 Linux 降级回退或运行未启内核桥接的 allowlist/loopback 时，诚实上报 proxy-env 与原因
        if (fallbackKernelReason && (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback")) {
          res.networkEnforcedByKernel = false;
          res.networkIsolationMode = activeProxy?.port ? "proxy-env" : "unrestricted";
          res.networkIsolationReason = fallbackKernelReason;
        }

        if (res.blockedBySandbox) {
          blockedCount += 1;
        }
        return res;
      } finally {
        if (oneShotProxy) {
          await oneShotProxy.close();
        }
      }
    } finally {
      inFlightExecs -= 1;
    }
  }

  async function awaitEscalationDecision(onEscalation, esc, signal) {
    if (signal?.aborted) {
      return { approved: false, rememberForSession: false, aborted: true };
    }
    const decisionPromise = Promise.resolve().then(() => onEscalation(esc, { signal }));
    if (!signal) {
      return await decisionPromise;
    }
    decisionPromise.catch(() => {});
    return await new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolve({ approved: false, rememberForSession: false, aborted: true });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      decisionPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  async function execWithEscalation(spec, { onEscalation, ...execOpts } = {}) {
    if (execOpts.signal?.aborted) {
      return { ...buildSessionAbortedResult(spec), escalated: false };
    }
    const first = await exec(spec, execOpts);
    if (first.aborted || execOpts.signal?.aborted) {
      return { ...first, ok: false, aborted: true, escalated: false };
    }
    if (!first.blockedBySandbox || !first.escalation) {
      return { ...first, escalated: false };
    }

    const esc = first.escalation;
    if (!esc.escalatable || !esc.suggestedSpec || typeof onEscalation !== "function") {
      return { ...first, escalated: false };
    }

    const decision = await awaitEscalationDecision(onEscalation, esc, execOpts.signal);
    if (execOpts.signal?.aborted || decision?.aborted) {
      return { ...first, ok: false, aborted: true, escalated: false };
    }
    if (!decision?.approved) {
      return { ...first, escalated: false, escalationDeniedByUser: true };
    }

    escalationCount += 1;
    const isNetHost = esc.kind === "network" && esc.blockedTarget;
    const hostToken = isNetHost ? (parseHostPort(esc.blockedTarget)?.host ?? null) : null;
    if (hostToken && decision.rememberForSession) {
      sessionAllowedHosts.add(hostToken);
    }

    // 单次放行使用独立一次性代理执行重试，绝不修改共享代理策略
    const retry = await exec(esc.suggestedSpec, {
      ...execOpts,
      isolatedProxy: isNetHost ? !decision.rememberForSession : execOpts.isolatedProxy
    });

    return {
      ...retry,
      escalated: true,
      initialEscalation: esc
    };
  }

  /**
   * 构造供 Pi `Bash` / `PowerShell` 工具复用的受控命令执行器。
   * @param {PiBashOperationsOptions} opsOptions
   * @returns {{ exec: (command: string, cwd: string, opts?: { onData?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ exitCode: number | null }> }}
   */
  function createPiBashOperations(opsOptions = /** @type {any} */ ({})) {
    const effectiveBaseEnv = opsOptions.baseEnv ?? options.baseEnv ?? process.env;
    const effectiveExistsSync = opsOptions.existsSyncImpl ?? options.existsSyncImpl;
    const {
      resolveSpec,
      resolveShell = () =>
        resolveDefaultBashShell({
          platform,
          env: effectiveBaseEnv,
          existsSyncImpl: effectiveExistsSync
        }),
      onEscalation,
      onExecutionEvent
    } = opsOptions;
    if (typeof resolveSpec !== "function") {
      throw new Error("createPiBashOperations: resolveSpec function is required");
    }

    return {
      exec: async (command, cwd, { onData, signal, timeout, env } = {}) => {
        if (signal?.aborted) {
          throw new Error("aborted");
        }
        const baseSpec = await resolveSpec(cwd, env);
        if (signal?.aborted) {
          throw new Error("aborted");
        }
        const hasExplicitTimeout = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0;
        const timeoutMs = hasExplicitTimeout ? Math.floor(timeout * 1000) : baseSpec.timeoutMs;
        const spec = hasExplicitTimeout
          ? { ...baseSpec, timeoutMs, outputIdleTimeoutMs: 0 }
          : baseSpec;

        const mergedEnv = sanitizeToolSubprocessEnv({ ...effectiveBaseEnv, ...(env ?? {}) });
        let runCommand;
        let runArgs;
        let rawCommand = false;
        let routedToSandboxPowerShell = false;
        let routedToSandboxBusyBox = false;
        let routedPowerShellKind = "powershell";
        let isPowerShellCfg = false;
        let configuredPowerShellKind = "powershell";
        const hasCustomResolveShell = typeof opsOptions.resolveShell === "function";

        if (spec.tier === "ssh") {
          runCommand = command;
          runArgs = [];
          rawCommand = true;
        } else {
          const shellCfg = resolveShell({ spec, cwd });
          isPowerShellCfg =
            shellCfg?.kind === "powershell" ||
            shellCfg?.kind === "pwsh" ||
            /pwsh(?:\.exe)?$|powershell(?:\.exe)?$/i.test(String(shellCfg?.shell ?? "").trim());
          if (isPowerShellCfg) {
            configuredPowerShellKind =
              shellCfg?.kind === "pwsh" || /pwsh(?:\.exe)?$/i.test(String(shellCfg?.shell ?? "").trim())
                ? "pwsh"
                : "powershell";
          }
          if (platform === "win32" && spec.tier === "os-sandbox" && isMsysBashShell(shellCfg)) {
            const probe = await ensureProbe(false);
            if (signal?.aborted) {
              throw new Error("aborted");
            }
            const winTier = probe.byTier?.["os-sandbox"];
            if (
              winTier?.available &&
              (winTier?.engine === "windows-restricted-token" || winTier?.engine === "windows-appcontainer")
            ) {
              const bbCfg = resolveWindowsNativePosixShell({
                platform,
                env: mergedEnv,
                repoRoot: options.repoRoot,
                existsSyncImpl: effectiveExistsSync
              });
              if (bbCfg) {
                runCommand = bbCfg.shell;
                runArgs = [...bbCfg.args, wrapCommandForWindowsBusyBox(command)];
                if (!mergedEnv.LANG) mergedEnv.LANG = "C.UTF-8";
                if (!mergedEnv.LC_ALL) mergedEnv.LC_ALL = "C.UTF-8";
                if (!mergedEnv.PYTHONUTF8) mergedEnv.PYTHONUTF8 = "1";
                routedToSandboxBusyBox = true;
              } else {
                scheduleWindowsBusyBoxBootstrap({ platform, env: mergedEnv, repoRoot: options.repoRoot });
                const psCfg = resolveDefaultPowerShell({ env: mergedEnv, existsSyncImpl: effectiveExistsSync });
                runCommand = psCfg.shell;
                runArgs = [
                  ...(psCfg.args ?? ["-NoProfile", "-NonInteractive", "-Command"]),
                  wrapCommandForWindowsSandboxPowerShell(command)
                ];
                routedToSandboxPowerShell = true;
                routedPowerShellKind = psCfg.kind;
              }
            } else {
              runCommand = shellCfg.shell;
              runArgs = [...(shellCfg.args ?? ["-c"]), command];
            }
          } else if (platform === "win32" && isPowerShellCfg) {
            runCommand = shellCfg.shell;
            // 若默认 bash 查找已回退到 PowerShell 且处于 os-sandbox，优先尝试纯 Win32 busybox，否则走 PowerShell 包装
            const useSandboxPsWrapper = !hasCustomResolveShell && spec.tier === "os-sandbox";
            const bbFallback = useSandboxPsWrapper
              ? resolveWindowsNativePosixShell({
                  platform,
                  env: mergedEnv,
                  repoRoot: options.repoRoot,
                  existsSyncImpl: effectiveExistsSync
                })
              : null;
            if (bbFallback) {
              runCommand = bbFallback.shell;
              runArgs = [...bbFallback.args, wrapCommandForWindowsBusyBox(command)];
              if (!mergedEnv.LANG) mergedEnv.LANG = "C.UTF-8";
              if (!mergedEnv.LC_ALL) mergedEnv.LC_ALL = "C.UTF-8";
              if (!mergedEnv.PYTHONUTF8) mergedEnv.PYTHONUTF8 = "1";
              routedToSandboxBusyBox = true;
            } else {
              if (useSandboxPsWrapper) {
                scheduleWindowsBusyBoxBootstrap({ platform, env: mergedEnv, repoRoot: options.repoRoot });
              }
              const adaptedCommand = useSandboxPsWrapper
                ? wrapCommandForWindowsSandboxPowerShell(command)
                : adaptCommandForWindowsPowerShell(command);
              runArgs = [...(shellCfg.args ?? ["-NoProfile", "-NonInteractive", "-Command"]), adaptedCommand];
              if (useSandboxPsWrapper) {
                routedToSandboxPowerShell = true;
                routedPowerShellKind = configuredPowerShellKind;
              }
            }
          } else {
            runCommand = shellCfg.shell;
            runArgs = [...(shellCfg.args ?? ["-c"]), command];
          }
        }

        const effectiveShell = routedToSandboxBusyBox
          ? "busybox"
          : routedToSandboxPowerShell
            ? (routedPowerShellKind || "powershell")
            : isPowerShellCfg
              ? (configuredPowerShellKind || "powershell")
              : "bash";

        // 准备阶段（resolveSpec / resolveShell / ensureProbe）结束后在真正 spawn 前二次检查取消信号
        if (signal?.aborted) {
          throw new Error("aborted");
        }

        const rawResult = await execWithEscalation(spec, {
          command: runCommand,
          args: runArgs,
          rawCommand,
          onData,
          signal,
          ...(opsOptions.toolCallId ? { toolCallId: opsOptions.toolCallId } : {}),
          baseEnv: mergedEnv,
          ...(opsOptions.allowTunFakeIp !== undefined ? { allowTunFakeIp: opsOptions.allowTunFakeIp } : {}),
          onEscalation
        });

        const hasParserError =
          routedToSandboxPowerShell &&
          rawResult.exitCode !== 0 &&
          !rawResult.blockedBySandbox &&
          !rawResult.aborted &&
          !rawResult.timedOut &&
          POWERSHELL_PARSER_ERROR_RE.test(String(rawResult.stderr ?? ""));

        const needsSyntaxHint =
          hasParserError ||
          (routedToSandboxPowerShell &&
            rawResult.exitCode !== 0 &&
            !rawResult.blockedBySandbox &&
            !rawResult.aborted &&
            !rawResult.timedOut &&
            shouldEmitWindowsPowerShellHint(command, rawResult.stderr));

        const result = hasParserError
          ? {
              ...rawResult,
              effectiveShell,
              routedToPowerShell: routedToSandboxPowerShell,
              stderr: rawResult.stderr
                ? `${rawResult.stderr}\n${POWERSHELL_SYNTAX_DIAGNOSTIC_HINT}`
                : POWERSHELL_SYNTAX_DIAGNOSTIC_HINT,
              diagnostic: POWERSHELL_SYNTAX_DIAGNOSTIC_HINT
            }
          : {
              ...rawResult,
              effectiveShell,
              routedToPowerShell: routedToSandboxPowerShell
            };

        if (typeof onExecutionEvent === "function") {
          try {
            onExecutionEvent({
              spec,
              command,
              cwd,
              effectiveShell,
              routedToPowerShell: routedToSandboxPowerShell,
              result
            });
          } catch {
            // catch-ok: Shell 命令执行观察者回调异常绝不阻断主命令返回
          }
        }

        if (result.aborted || signal?.aborted) {
          throw new Error("aborted");
        }
        if (result.timedOut) {
          const timeoutSec = timeout ?? Math.ceil(spec.timeoutMs / 1000);
          throw new Error(`timeout:${timeoutSec}`);
        }

        if (result.blockedBySandbox && result.escalation && typeof onData === "function") {
          const esc = result.escalation;
          onData(
            Buffer.from(
              `\n[equaxis-sandbox] blocked (${esc.kind}${esc.escalatable ? "" : ", non-escalatable"}): ${esc.reason}\n`,
              "utf8"
            )
          );
        } else if (
          routedToSandboxPowerShell &&
          needsSyntaxHint &&
          result.exitCode !== 0 &&
          !result.blockedBySandbox &&
          typeof onData === "function"
        ) {
          const shellNote =
            routedPowerShellKind === "pwsh"
              ? "\n[equaxis-sandbox] Note: Windows os-sandbox runs commands via PowerShell 7 (pwsh) (MSYS2 Git Bash cannot start under Windows Restricted Token); retry with PowerShell syntax if bash-only syntax failed.\n"
              : WINDOWS_POWERSHELL_SANDBOX_NOTE;
          const note = hasParserError ? `\n${POWERSHELL_SYNTAX_DIAGNOSTIC_HINT}\n` : shellNote;
          onData(Buffer.from(note, "utf8"));
        }

        return hasParserError
          ? {
              exitCode: result.exitCode,
              effectiveShell,
              routedToPowerShell: routedToSandboxPowerShell,
              diagnostic: POWERSHELL_SYNTAX_DIAGNOSTIC_HINT,
              stderr: result.stderr
            }
          : {
              exitCode: result.exitCode,
              effectiveShell,
              routedToPowerShell: routedToSandboxPowerShell
            };
      }
    };
  }

  function allowHostForSession(host) {
    const clean = String(host ?? "").trim();
    if (!clean) return;
    sessionAllowedHosts.add(clean);
    if (proxy) proxy.allowHost(clean);
  }

  function status() {
    const winPosix =
      platform === "win32"
        ? resolveWindowsNativePosixShell({
            platform,
            env: options.baseEnv ?? process.env,
            repoRoot: options.repoRoot,
            existsSyncImpl: options.existsSyncImpl
          })
        : null;
    const defaultPs =
      platform === "win32" && !winPosix
        ? resolveDefaultPowerShell({
            env: options.baseEnv ?? process.env,
            existsSyncImpl: options.existsSyncImpl
          })
        : null;
    return {
      disposed,
      probeCached: Boolean(cachedProbe),
      probe: cachedProbe,
      kernelNetworkAllowlist: cachedKernelNetProbe,
      windowsSandboxShell: winPosix
        ? describeWindowsSandboxShell({ platform, shellKind: "busybox", routedToPowerShell: false })
        : defaultPs
          ? describeWindowsSandboxShell({ platform, shellKind: defaultPs.kind, routedToPowerShell: true })
          : null,
      proxy: proxy
        ? {
            running: proxy.running,
            url: proxy.url,
            port: proxy.port,
            ...proxy.snapshotPolicy(),
            recentDenials: proxy.getDenials()
          }
        : null,
      activeContainers: containerSessions.size,
      sessionAllowedHosts: [...sessionAllowedHosts],
      stats: { execCount, escalationCount, blockedCount }
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    const closings = [];
    if (proxy) {
      closings.push(proxy.close());
      proxy = null;
    }
    for (const cSession of containerSessions.values()) {
      closings.push(cSession.dispose());
    }
    containerSessions.clear();
    await Promise.allSettled(closings);
  }

  /**
   * @returns {Promise<SandboxProbeReport>}
   */
  const refreshProbe = () => ensureProbe(true);

  return {
    /** @type {(force?: boolean) => Promise<SandboxProbeReport>} */
    ensureProbe,
    refreshProbe,
    allowHostForSession,
    exec,
    execWithEscalation,
    createPiBashOperations,
    status,
    dispose
  };
}
