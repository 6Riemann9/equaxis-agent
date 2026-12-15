import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

const ISOLATED_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "EQUAXIS_HOME",
  "EQUAXIS_E2E_HOME",
  "EQUAXIS_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "EQUAXIS_HUB_STATE_DIR",
  "EQUAXIS_HUB_PORT"
];

/**
 * 带指数退避重试的目录清理辅助函数，规避 Windows 文件句柄瞬态占用导致的 `EPERM`/`EBUSY`。
 */
async function removeDirWithRetry(dirPath, options = {}) {
  if (!dirPath) return;
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 14;
  const baseDelayMs =
    Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0 ? options.baseDelayMs : 25;
  const maxDelayMs =
    Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0 ? options.maxDelayMs : 250;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        return;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.6, attempt)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * 为单元测试创建完全隔离的临时用户主目录与 Hub 状态环境，防止读写宿主机 `~/.equaxis/*` 或撞上宿主机服务端口。
 *
 * 会临时覆写 `HOME`、`USERPROFILE`、`PI_CODING_AGENT_DIR`、`EQUAXIS_HUB_STATE_DIR` 与 `EQUAXIS_HUB_PORT="0"`，
 * 并通过 `t.after()`（以及返回的 `restore()`）精准还原原有环境变量并带重试清理临时目录。
 */
export function withIsolatedHome(t, prefix = "equaxis-test-home-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  const piAgentDir = path.join(homeDir, ".pi", "agent");
  const equaxisDir = path.join(homeDir, ".equaxis");
  const equaxisAgentDir = path.join(equaxisDir, "agent");
  const hubStateDir = path.join(equaxisDir, "hub");

  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(equaxisAgentDir, { recursive: true });
  fs.mkdirSync(hubStateDir, { recursive: true });

  // 逐键记录修改前状态，区分“原本未定义”与“原本为空串/具体值”
  const previousEnv = new Map();
  for (const key of ISOLATED_ENV_KEYS) {
    const hasOwn = Object.prototype.hasOwnProperty.call(process.env, key);
    previousEnv.set(key, hasOwn ? process.env[key] : undefined);
  }

  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.EQUAXIS_HOME = homeDir;
  process.env.EQUAXIS_E2E_HOME = homeDir;
  delete process.env.EQUAXIS_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  process.env.EQUAXIS_HUB_STATE_DIR = hubStateDir;
  process.env.EQUAXIS_HUB_PORT = "0";

  const env = { ...process.env };

  let restored = false;
  let cleanupPromise = null;

  /**
   * 同步精准还原进程环境变量，并异步带重试清理隔离临时目录（可安全幂等调用）。
   */
  const restore = () => {
    if (!restored) {
      restored = true;
      for (const [key, prevValue] of previousEnv.entries()) {
        if (prevValue === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prevValue;
        }
      }
    }
    if (!cleanupPromise) {
      cleanupPromise = removeDirWithRetry(root);
    }
    return cleanupPromise;
  };

  if (t && typeof t.after === "function") {
    t.after(() => restore());
  }

  return {
    root,
    homeDir,
    piAgentDir,
    equaxisDir,
    equaxisAgentDir,
    hubStateDir,
    env,
    restore
  };
}
