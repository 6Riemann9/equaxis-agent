import { execFile } from "node:child_process";
import fs from "node:fs";
import { ISOLATED_SANDBOX_BACKENDS } from "#protocol/permission";
import { probeSshBackend } from "./ssh-backend.mjs";
import { probeWindowsNativeSandbox } from "./windows-sandbox.mjs";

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
      // ignore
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
    tiers.push({
      tier: "os-sandbox",
      label: winProbe.kernelIsolated ? "Windows Restricted Token" : "Windows Process Confine",
      engine: winProbe.engine,
      available: winNativeReady,
      binary: winProbe.binary,
      kernelIsolated: Boolean(winProbe.kernelIsolated && winNativeReady),
      appContainer,
      networkIsolation,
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
