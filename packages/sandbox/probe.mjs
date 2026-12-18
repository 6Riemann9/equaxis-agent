import { execFile } from "node:child_process";
import fs from "node:fs";
import { ISOLATED_SANDBOX_BACKENDS } from "#protocol/permission";
import { startUnixSocketProxyBridge } from "./network-proxy.mjs";
import { probeSshBackend } from "./ssh-backend.mjs";
import { normalizeWfpAppContainerEval, probeWindowsNativeSandbox } from "./windows-sandbox.mjs";
import { createWfpEnforcedCheck } from "./windows-wfp-service.mjs";

const ISOLATED_BACKENDS = new Set(ISOLATED_SANDBOX_BACKENDS);

function runProbeCmd(command, args, { execFileImpl = execFile, timeout = 4000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFileImpl(command, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? "").trim(),
          stderr: String(stderr ?? "").trim(),
          error
        });
      });
    } catch (error) {
      resolve({ ok: false, stdout: "", stderr: "", error });
    }
  });
}

function whichCmd(binary, { platform = process.platform, execFileImpl = execFile } = {}) {
  const probe = platform === "win32" ? "where" : "which";
  return runProbeCmd(probe, [binary], { execFileImpl }).then((res) =>
    res.ok && res.stdout ? res.stdout.split(/\r?\n/)[0].trim() : null
  );
}

/**
 * 检测当前进程自身是否已经运行在强隔离容器 / 内核沙箱内部。
 * 拒绝轻信可轻易伪造的裸环境变量（如单独设置 EQUAXIS_SANDBOXED=1 / EQUAXIS_SANDBOX_BACKEND=ssh），
 * 仅依据容器标记文件 / Kubernetes 服务账号凭证 / 显式内核判定回调确认隔离身份。
 */
export function detectCurrentSandbox(
  env = process.env,
  { platform = process.platform, fileExists = fs.existsSync, isKernelIsolated } = {}
) {
  const explicit = env.EQUAXIS_SANDBOXED?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false" || explicit === "no") return false;

  const backend = env.EQUAXIS_SANDBOX_BACKEND?.trim().toLowerCase();
  if (backend && !ISOLATED_BACKENDS.has(backend)) {
    return false;
  }

  if (isKernelIsolated === true) return true;
  if (typeof isKernelIsolated === "function" && isKernelIsolated()) return true;

  if (platform === "linux") {
    try {
      if (fileExists("/.dockerenv") || fileExists("/run/.containerenv")) return true;
      if (env.KUBERNETES_SERVICE_HOST?.trim() && fileExists("/var/run/secrets/kubernetes.io/serviceaccount/token")) {
        return true;
      }
      if (env.container?.trim() && ISOLATED_BACKENDS.has(env.container.trim().toLowerCase()) && fileExists("/run/systemd/container")) {
        return true;
      }
    } catch {
      // catch-ok: 读取 /proc 或容器特征文件受限时按未隔离返回 false（Fail-Closed）
    }
  }
  return false;
}

/**
 * 诚实探测当前平台全部 5 层隔离后端能力（host / worktree / os-sandbox / container / ssh）。
 */
export async function probeSandboxEnvironments(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execFileImpl = options.execFileImpl ?? execFile;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;

  const tiers = [];

  // 1. host
  tiers.push({
    tier: "host",
    label: "Host Process",
    engine: "host",
    available: true,
    kernelIsolated: false,
    detail: "host subprocess without OS sandbox"
  });

  // 2. worktree
  const gitRes = await runProbeCmd("git", ["--version"], { execFileImpl });
  tiers.push({
    tier: "worktree",
    label: "Git Worktree",
    engine: "git-worktree",
    available: gitRes.ok,
    kernelIsolated: false,
    detail: gitRes.ok ? gitRes.stdout : "git not found on PATH"
  });

  // 3. os-sandbox
  if (platform === "linux") {
    const bwrapBin = await whichCmd("bwrap", { platform, execFileImpl });
    if (!bwrapBin) {
      tiers.push({
        tier: "os-sandbox",
        label: "Linux Bubblewrap",
        engine: "bwrap",
        available: false,
        kernelIsolated: false,
        detail: "bwrap not installed"
      });
    } else {
      const ver = await runProbeCmd(bwrapBin, ["--version"], { execFileImpl });
      tiers.push({
        tier: "os-sandbox",
        label: "Linux Bubblewrap",
        engine: "bwrap",
        available: true,
        binary: bwrapBin,
        kernelIsolated: true,
        detail: ver.stdout || "bwrap available"
      });
    }
  } else if (platform === "darwin") {
    const seatbeltPath = "/usr/bin/sandbox-exec";
    const ok = existsSyncImpl(seatbeltPath);
    tiers.push({
      tier: "os-sandbox",
      label: "macOS Seatbelt",
      engine: "seatbelt",
      available: ok,
      binary: ok ? seatbeltPath : null,
      kernelIsolated: ok,
      detail: ok ? "sandbox-exec available" : "/usr/bin/sandbox-exec missing"
    });
  } else if (platform === "win32") {
    const winProbe = await probeWindowsNativeSandbox({
      platform,
      repoRoot: options.repoRoot,
      explicitPath: options.nativeBinaryPath,
      env,
      elevatedUser: options.elevatedUser,
      spawnImpl: options.spawnImpl,
      existsSyncImpl
    });
    const winNativeReady = Boolean(winProbe.available && winProbe.binary);
    const appContainer = Boolean(winProbe.appContainer && winNativeReady);
    const networkIsolation = Boolean((winProbe.networkIsolation ?? winProbe.appContainer) && winNativeReady);
    const mergedWfpEval = winProbe.wfpAppContainerEval
      ? normalizeWfpAppContainerEval({
          ...winProbe.wfpAppContainerEval,
          ...(options.wfpServiceStatus && typeof options.wfpServiceStatus === "object" ? options.wfpServiceStatus : {})
        })
      : null;
    tiers.push({
      tier: "os-sandbox",
      label: winProbe.kernelIsolated ? "Windows Restricted Token" : "Windows Process Confine",
      engine: winProbe.engine,
      available: winNativeReady,
      binary: winProbe.binary,
      kernelIsolated: Boolean(winProbe.kernelIsolated && winNativeReady),
      appContainer,
      networkIsolation,
      ...(mergedWfpEval ? { wfpAppContainerEval: mergedWfpEval } : {}),
      ...(mergedWfpEval
        ? {
            networkEnforcedByKernel: Boolean(mergedWfpEval.supported),
            networkIsolationMode: mergedWfpEval.networkIsolationMode
          }
        : {}),
      elevatedUserReady: winProbe.elevatedUserReady,
      detail: winProbe.detail
    });
  } else {
    tiers.push({
      tier: "os-sandbox",
      label: "OS Sandbox",
      engine: null,
      available: false,
      kernelIsolated: false,
      detail: `unsupported platform: ${platform}`
    });
  }

  // 4. container
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    tiers.push({
      tier: "container",
      label: "OCI Container",
      engine: null,
      available: false,
      kernelIsolated: false,
      detail: `unsupported platform: ${platform}`
    });
  } else {
    let containerTier = null;
    for (const engine of ["docker", "podman"]) {
      const bin = await whichCmd(engine, { platform, execFileImpl });
      if (!bin) continue;
      const ver = await runProbeCmd(engine, ["version", "--format", "{{.Server.Version}}"], {
        execFileImpl,
        timeout: 6000
      });
      if (ver.ok && ver.stdout) {
        containerTier = {
          tier: "container",
          label: "OCI Container",
          engine,
          binary: bin,
          available: true,
          kernelIsolated: true,
          detail: `${engine} ${ver.stdout}`
        };
        break;
      }
      containerTier = {
        tier: "container",
        label: "OCI Container",
        engine,
        binary: bin,
        available: false,
        kernelIsolated: false,
        detail: `${engine} found but daemon is unreachable`
      };
    }
    tiers.push(
      containerTier ?? {
        tier: "container",
        label: "OCI Container",
        engine: null,
        available: false,
        kernelIsolated: false,
        detail: "neither docker nor podman found"
      }
    );
  }

  // 5. ssh
  const sshTier = await probeSshBackend({
    platform,
    execFileImpl,
    sshConfigPath: options.sshConfigPath
  });
  tiers.push(sshTier);

  const byTier = Object.fromEntries(tiers.map((item) => [item.tier, item]));
  return {
    platform,
    currentlySandboxed: detectCurrentSandbox(env, { platform, fileExists: existsSyncImpl }),
    tiers,
    byTier
  };
}

const LINUX_UDS_PROBE_SCRIPT = [
  'const net=require("node:net");',
  "const sock=process.argv[1];",
  "if(!sock){process.exit(2);}",
  "const c=net.connect(sock);",
  "let out='';",
  "c.setEncoding('utf8');",
  "c.on('data',(d)=>{out+=d;if(out.includes('403')||out.includes('X-Equaxis-Sandbox-Deny')){c.destroy();process.stdout.write('UDS_BRIDGE_PROBE_OK');process.exit(0);}});",
  "c.on('connect',()=>{c.write('GET http://probe-check.invalid/ HTTP/1.1\\r\\nHost: probe-check.invalid\\r\\nConnection: close\\r\\n\\r\\n');});",
  "c.on('error',(e)=>{process.stderr.write((e&&e.message||String(e))+'\\n');process.exit(1);});",
  "c.on('end',()=>{process.exit(out.includes('403')?0:1);});"
].join("");

async function probeWindowsElevationFallback({ platform, execFileImpl }) {
  if (platform !== "win32" || process.platform !== "win32") {
    return null;
  }
  const whoamiRes = await runProbeCmd("whoami", ["/groups"], { execFileImpl, timeout: 1500 });
  if (!whoamiRes.ok || !whoamiRes.stdout) return null;
  return whoamiRes.stdout.includes("S-1-16-12288");
}

/**
 * 探测当前平台是否真正具备内核级网络白名单（allowlist / loopback）强制能力。
 * - Linux：实测探测 `bwrap --unshare-net` + `0o600` UDS 过滤代理桥接跨命名空间联通性；
 * - Windows：调用原生 WFP AppContainer SID 只读评估（检测 TokenElevation、BFE 服务与 FWPM_CONDITION_ALE_PACKAGE_ID 先决条件），未提权或无活跃规则时诚实返回 `mode: "proxy-env"`。
 * @returns {Promise<{ supported: boolean; requiresElevation: boolean; mode: "kernel-allowlist" | "kernel-wfp" | "proxy-env" | "unrestricted"; networkEnforcedByKernel?: boolean; networkIsolationMode?: string; reason: string; backend?: string; binary?: string | null; wfp?: any }>}
 */
export async function probeKernelNetworkAllowlist(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execFileImpl = options.execFileImpl ?? execFile;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;

  if (platform === "linux") {
    const bwrapBin = options.bwrapPath ?? (await whichCmd("bwrap", { platform, execFileImpl }));
    if (!bwrapBin) {
      return {
        supported: false,
        requiresElevation: false,
        mode: "proxy-env",
        backend: "bwrap",
        binary: null,
        reason: "bwrap binary not installed on Linux host; falling back to proxy-env"
      };
    }

    const startBridge = options.startUdsBridgeImpl ?? startUnixSocketProxyBridge;
    let bridge = null;
    try {
      bridge = await startBridge({ policy: "allowlist", allowedHosts: [] });
      const guestSocketPath = "/tmp/.equaxis-probe.sock";
      const nodeBin =
        typeof options.nodePath === "string" && options.nodePath.trim()
          ? options.nodePath.trim()
          : process.platform === "linux" && process.execPath.startsWith("/")
            ? process.execPath
            : "node";

      const args = [
        "--ro-bind", "/usr", "/usr",
        "--ro-bind-try", "/lib", "/lib",
        "--ro-bind-try", "/lib64", "/lib64",
        "--ro-bind-try", "/bin", "/bin",
        "--ro-bind-try", "/sbin", "/sbin",
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
        "--unshare-net",
        "--die-with-parent"
      ];
      if (
        nodeBin.startsWith("/") &&
        !/^\/(?:usr|bin|sbin|lib|lib64)(?:\/|$)/.test(nodeBin)
      ) {
        args.push("--ro-bind-try", nodeBin, nodeBin);
      }
      args.push(
        "--bind",
        bridge.hostSocketPath ?? bridge.socketPath,
        guestSocketPath,
        "--",
        nodeBin,
        "-e",
        LINUX_UDS_PROBE_SCRIPT,
        guestSocketPath
      );

      const probeRes = await runProbeCmd(bwrapBin, args, {
        execFileImpl,
        timeout: options.probeTimeoutMs ?? 4000
      });
      if (probeRes.ok) {
        return {
          supported: true,
          requiresElevation: false,
          mode: "kernel-allowlist",
          backend: "bwrap",
          binary: bwrapBin,
          reason: "bwrap --unshare-net + 0o600 UDS filtering proxy bridge verified"
        };
      }

      const detail =
        probeRes.stderr ||
        probeRes.stdout ||
        (probeRes.error ? probeRes.error.message : "") ||
        "unknown probe error";
      return {
        supported: false,
        requiresElevation: false,
        mode: "proxy-env",
        backend: "bwrap",
        binary: bwrapBin,
        reason: `bwrap --unshare-net UDS bridge probe failed (${detail}); falling back to proxy-env`
      };
    } catch (err) {
      return {
        supported: false,
        requiresElevation: false,
        mode: "proxy-env",
        backend: "bwrap",
        binary: bwrapBin,
        reason: `UDS proxy bridge unavailable (${err instanceof Error ? err.message : String(err)}); falling back to proxy-env`
      };
    } finally {
      if (bridge) {
        await bridge.close().catch(() => {});
      }
    }
  }

  if (platform === "win32") {
    const winProbe =
      options.windowsNativeProbe ??
      (await probeWindowsNativeSandbox({
        platform,
        repoRoot: options.repoRoot,
        explicitPath: options.nativeBinaryPath,
        env,
        elevatedUser: options.elevatedUser,
        spawnImpl: options.spawnImpl,
        existsSyncImpl
      }));

    if (winProbe.available && winProbe.wfpAppContainerEval) {
      const mergedWfpInput = {
        ...winProbe.wfpAppContainerEval,
        ...(options.wfpServiceStatus && typeof options.wfpServiceStatus === "object" ? options.wfpServiceStatus : {})
      };
      const wfp = normalizeWfpAppContainerEval(mergedWfpInput, {
        appContainer: winProbe.appContainer
      });
      const checkWfp = createWfpEnforcedCheck(wfp);
      const decision = checkWfp({ spec: options.spec });
      return {
        supported: decision.enforced,
        requiresElevation: decision.requiresElevation,
        mode: decision.mode,
        networkEnforcedByKernel: decision.networkEnforcedByKernel,
        networkIsolationMode: decision.networkIsolationMode,
        backend: winProbe.engine || "windows-restricted-token",
        reason: decision.reason,
        wfp
      };
    }

    const tokenElev = await probeWindowsElevationFallback({ platform, execFileImpl });
    const requiresElevation = tokenElev === null ? true : !tokenElev;
    const wfp = normalizeWfpAppContainerEval(
      options.wfpServiceStatus ?? winProbe.wfpAppContainerEval,
      {
        appContainer: Boolean(winProbe.appContainer),
        defaultReason: winProbe.detail || "Windows native WFP evaluator unavailable; using soft proxy-env"
      }
    );
    return {
      supported: false,
      requiresElevation,
      mode: "proxy-env",
      networkEnforcedByKernel: false,
      networkIsolationMode: "proxy-env",
      backend: winProbe.engine || "win-restricted",
      reason: wfp.reason,
      wfp
    };
  }

  return {
    supported: false,
    requiresElevation: false,
    mode: "proxy-env",
    backend: platform === "darwin" ? "seatbelt" : platform,
    reason: `Kernel-enforced network allowlist unsupported on ${platform}; using soft proxy-env`
  };
}
