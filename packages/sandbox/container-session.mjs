import { execFile, spawn } from "node:child_process";
import { buildProxyEnv } from "./network-proxy.mjs";
import {
  appendProtectedReadOnlyMounts,
  assertSafeContainerMounts,
  buildToolSubprocessEnv,
  createContainerPathMapper,
  resolveContainerUserArgs,
  resolveNetworkIsolationMetadata,
  sanitizeToolSubprocessEnv
} from "./os-backends.mjs";
import { killProcessTree, spawnTracked } from "./process-tree.mjs";
import { createManagedStreamDecoder } from "./spawn-managed.mjs";

/**
 * 构建支持会话级复用的 OCI 容器隔离运行器（docker run -d -> docker exec -> docker rm -f）。
 */
export function createContainerSession({
  spec,
  engine = "docker",
  proxyPort = null,
  spawnImpl = spawn,
  execFileImpl = execFile,
  lstatSyncImpl,
  platform = process.platform
} = {}) {
  const cCfg = spec?.container ?? {};
  const image = cCfg.image || spec?.containerImage || "node:22-alpine";
  const memoryMb = cCfg.memoryMb ?? 2048;
  const pidsLimit = cCfg.pidsLimit ?? 256;
  const validProxyPort =
    Number.isInteger(Number(proxyPort)) && Number(proxyPort) > 0 && Number(proxyPort) <= 65535
      ? Number(proxyPort)
      : null;
  const allowHostGateway = cCfg.allowHostGateway !== false;
  const networkMeta = resolveNetworkIsolationMetadata({
    spec,
    backend: "container",
    proxyPort: validProxyPort
  });

  const pathMapper = createContainerPathMapper(spec, { platform });

  let containerId = null;
  let startPromise = null;
  let disposePromise = null;
  let disposed = false;
  const HOST_SYSTEM_ENV_KEYS = new Set(["PATH", "Path", "COMSPEC", "ComSpec", "SYSTEMROOT", "SystemRoot"]);

  function runCli(args, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      execFileImpl(engine, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(String(stderr || err.message || `${engine} ${args[0]} failed`).trim()));
        } else {
          resolve(String(stdout ?? "").trim());
        }
      });
    });
  }

  function buildRunDaemonArgs() {
    assertSafeContainerMounts(spec);
    const args = [
      "run",
      "-d",
      "--init",
      ...resolveContainerUserArgs(cCfg),
      "--label", "equaxis.sandbox=1",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      `--pids-limit=${pidsLimit}`,
      `--memory=${memoryMb}m`,
      "--tmpfs", "/tmp:rw,noexec,nosuid"
    ];

    if (spec.network === "none") {
      args.push("--network=none");
    } else if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
      // 仅当存在有效代理端口且未禁用 allowHostGateway 时才向容器暴露宿主机网关
      if (allowHostGateway) {
        args.push("--add-host=host.docker.internal:host-gateway");
      }
      const proxyEnv = buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
        containerHost: true,
        allowLoopback: spec.network === "loopback" || spec.network === "full"
      });
      for (const [k, v] of Object.entries(proxyEnv)) {
        args.push("-e", `${k}=${v}`);
      }
    }

    for (const hostEntry of cCfg.extraHosts ?? []) {
      args.push("--add-host", hostEntry);
    }

    const writableEntries = [];
    const seenWritableTargets = new Set();
    for (const rw of spec.writablePaths ?? []) {
      const rwHost = pathMapper.resolveHostPath(rw);
      const rwContainer = pathMapper.toContainerPath(rwHost);
      if (!seenWritableTargets.has(rwContainer)) {
        seenWritableTargets.add(rwContainer);
        writableEntries.push({ host: rwHost, container: rwContainer });
      }
    }

    if (!seenWritableTargets.has(pathMapper.rootContainer)) {
      args.push("-v", `${pathMapper.hostRoot}:${pathMapper.rootContainer}:ro`);
    }

    for (const entry of writableEntries) {
      args.push("-v", `${entry.host}:${entry.container}:rw`);
    }

    // 对真实存在的受保护路径加挂 :ro 只读覆盖，防止写入 .env / .git / *.pem / *.key（异常 Fail-Closed）
    appendProtectedReadOnlyMounts(args, spec, pathMapper, { lstatSyncImpl });

    args.push("-w", pathMapper.toContainerPath(spec.cwd), image, "sh", "-c", "trap 'exit 0' TERM INT; while :; do sleep 3600; done");
    return args;
  }

  async function ensureStarted() {
    if (disposed) throw new Error("ContainerSession has been disposed");
    if (containerId) return containerId;
    if (!startPromise) {
      startPromise = (async () => {
        const id = await runCli(buildRunDaemonArgs(), 20_000);
        if (!id) throw new Error(`${engine} run -d did not return container ID`);
        const resolvedId = id.split(/\r?\n/)[0].trim();
        if (disposed) {
          try {
            await runCli(["rm", "-f", resolvedId], 8000);
          } catch {
            // catch-ok: dispose 竞态窗口下容器已提前移除或停止时忽略清理报错
          }
          throw new Error("ContainerSession was disposed during startup");
        }
        containerId = resolvedId;
        return containerId;
      })().finally(() => {
        startPromise = null;
      });
    }
    return startPromise;
  }

  function killInContainerExec(id, execRunId) {
    const cleanToken = String(execRunId).replace(/[^A-Za-z0-9_-]/g, "");
    if (!cleanToken) return;
    const sweepScript = `for p in /proc/[0-9]*; do grep -qa EQUAXIS_CONTAINER_EXEC_ID=${cleanToken} "$p/environ" 2>/dev/null && kill -KILL "\${p##*/}" 2>/dev/null; done; true`;
    void runCli(["exec", id, "sh", "-c", sweepScript], 4000).catch(() => {});
  }

  async function exec(command, args = [], { cwd, env, timeoutMs = 60_000, signal, onData, baseEnv = process.env } = {}) {
    const id = await ensureStarted();
    const cleanEnv = buildToolSubprocessEnv(baseEnv, spec.envPolicy);
    if (env && typeof env === "object") {
      Object.assign(cleanEnv, sanitizeToolSubprocessEnv(env));
    }
    if (validProxyPort && (spec.network === "allowlist" || spec.network === "loopback" || spec.network === "full")) {
      Object.assign(
        cleanEnv,
        buildProxyEnv(`http://127.0.0.1:${validProxyPort}`, {
          containerHost: true,
          allowLoopback: spec.network === "loopback" || spec.network === "full"
        })
      );
    }

    const execRunId = `eqx_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
    cleanEnv.EQUAXIS_CONTAINER_EXEC_ID = execRunId;

    const allowlistSet = new Set(Array.isArray(spec?.envPolicy?.allowlist) ? spec.envPolicy.allowlist : []);
    const extraEnv = spec?.envPolicy?.extra && typeof spec.envPolicy.extra === "object" ? spec.envPolicy.extra : null;
    const spawnEnv = { ...baseEnv };
    const execArgs = ["exec", "-w", pathMapper.toContainerPath(cwd || spec.cwd)];
    for (const [k, v] of Object.entries(cleanEnv)) {
      if (v === undefined) continue;
      // 避免覆盖容器内部 PATH 与 Windows 系统变量（除非调用方在 env/extra/allowlist 中显式指定）
      const isExplicitHostKey =
        Boolean(env && Object.prototype.hasOwnProperty.call(env, k) && env[k] !== undefined) ||
        Boolean(extraEnv && Object.prototype.hasOwnProperty.call(extraEnv, k) && extraEnv[k] !== undefined) ||
        allowlistSet.has(k);
      if (HOST_SYSTEM_ENV_KEYS.has(k) && !isExplicitHostKey) {
        continue;
      }
      spawnEnv[k] = String(v);
      // 仅传递变量名，由 docker/podman 从 spawnEnv 读取值，防止命令行泄露秘钥
      execArgs.push("-e", k);
    }
    execArgs.push(id, command, ...args);

    const startMs = Date.now();
    return await new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;

      const child = spawnTracked({
        command: engine,
        args: execArgs,
        options: {
          cwd: spec.cwd,
          env: spawnEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: platform !== "win32",
          windowsHide: true
        },
        label: `sandbox:container:${id.slice(0, 12)}`,
        spawnImpl
      });

      let stdout = "";
      let stderr = "";

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };

      const terminateBothSides = () => {
        killInContainerExec(id, execRunId);
        if (child?.pid) void killProcessTree(child.pid, { platform }).catch(() => {});
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateBothSides();
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        aborted = true;
        terminateBothSides();
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      const stdoutDecoder = createManagedStreamDecoder({ platform: "linux" });
      const stderrDecoder = createManagedStreamDecoder({ platform: "linux" });

      child.stdout?.on?.("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const decoded = stdoutDecoder.write(buf);
        if (decoded) {
          stdout += decoded;
          if (typeof onData === "function") onData(Buffer.from(decoded, "utf8"));
        }
      });

      child.stderr?.on?.("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const decoded = stderrDecoder.write(buf);
        if (decoded) {
          stderr += decoded;
          if (typeof onData === "function") onData(Buffer.from(decoded, "utf8"));
        }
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
          aborted,
          durationMs: Date.now() - startMs,
          stdout,
          stderr,
          networkEnforcedByKernel: networkMeta.networkEnforcedByKernel,
          networkIsolationMode: networkMeta.networkIsolationMode
        });
      });
    });
  }

  async function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const pendingStart = startPromise;
      if (pendingStart) {
        try {
          await pendingStart;
        } catch {
          // catch-ok: dispose 期间启动失败或因 disposed 中止属预期，继续清理已登记 containerId
        }
      }
      const id = containerId;
      containerId = null;
      if (!id) return;
      try {
        await runCli(["rm", "-f", id], 8000);
      } catch {
        // catch-ok: 容器已提前移除或停止时安全忽略清理报错
      }
    })();
    return disposePromise;
  }

  return {
    image,
    engine,
    networkEnforcedByKernel: networkMeta.networkEnforcedByKernel,
    networkIsolationMode: networkMeta.networkIsolationMode,
    get containerId() {
      return containerId;
    },
    get started() {
      return Boolean(containerId);
    },
    ensureStarted,
    exec,
    dispose
  };
}
