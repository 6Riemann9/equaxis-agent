import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  PreviewLogEntry,
  PreviewScriptOption,
  PreviewServerState
} from "../shared/protocol.js";
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";

const MAX_LOG_ENTRIES = 300;
const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9:._-]+$/;
const PREFERRED_SCRIPT_ORDER = ["dev", "dev:web", "start", "preview", "serve"];
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const LISTEN_URL_RE =
  /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):\d+(?:\/[^\s"'<>)]*)?)/i;

interface ManagedPreview {
  cwd: string;
  status: PreviewServerState["status"];
  scriptName?: string;
  url?: string;
  pid?: number;
  scripts: PreviewScriptOption[];
  logs: PreviewLogEntry[];
  error?: string;
  child?: ChildProcess;
  intentionalStop?: boolean;
  seq: number;
}

function readPackageScripts(cwd: string): PreviewScriptOption[] {
  const pkgPath = path.join(path.resolve(cwd), "package.json");
  if (!fs.existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    const entries = Object.entries(scripts)
      .filter(([name, cmd]) => typeof name === "string" && typeof cmd === "string")
      .map(([name, command]) => ({ name, command }));

    entries.sort((a, b) => {
      const idxA = PREFERRED_SCRIPT_ORDER.indexOf(a.name);
      const idxB = PREFERRED_SCRIPT_ORDER.indexOf(b.name);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  } catch {
    return [];
  }
}

function normalizeLoopbackUrl(rawUrl: string): string {
  return rawUrl
    .replace("://0.0.0.0:", "://127.0.0.1:")
    .replace("://[::]:", "://127.0.0.1:");
}

const SENSITIVE_PREVIEW_ENV_KEY_RE =
  /^(?:EQUAXIS_DESKTOP_TOKEN|ANTHROPIC_|OPENAI_|DEEPSEEK_|GEMINI_|GOOGLE_API_|AZURE_.*KEY|AWS_.*KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|PI_CODING_AGENT_)|(?:_SECRET|_TOKEN|_PASSWORD|_API_KEY|_PRIVATE_KEY)$/i;

function sanitizePreviewEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_PREVIEW_ENV_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  clean.FORCE_COLOR = "0";
  return clean;
}

/**
 * 托管工作区 Dev Server（App Preview），提供日志环形缓存、监听 URL 正则探测与进程树清理。
 */
export class PreviewManager {
  private readonly repoRoot: string;
  private readonly servers = new Map<string, ManagedPreview>();
  private readonly listeners = new Set<(state: PreviewServerState) => void>();

  constructor(options: { repoRoot?: string } = {}) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
  }

  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private toPublicState(entry: ManagedPreview): PreviewServerState {
    return {
      cwd: entry.cwd,
      status: entry.status,
      ...(entry.scriptName ? { scriptName: entry.scriptName } : {}),
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.pid ? { pid: entry.pid } : {}),
      scripts: entry.scripts,
      logs: [...entry.logs],
      ...(entry.error ? { error: entry.error } : {})
    };
  }

  private emitState(entry: ManagedPreview): void {
    const snapshot = this.toPublicState(entry);
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // 单个监听器错误不影响其它订阅方
      }
    }
  }

  private pushLog(
    entry: ManagedPreview,
    stream: PreviewLogEntry["stream"],
    chunk: string
  ): void {
    const lines = chunk.replace(/\r\n/g, "\n").split("\n");
    let urlFound = false;

    for (const rawLine of lines) {
      const cleaned = rawLine.replace(ANSI_ESCAPE_RE, "").trimEnd();
      if (!cleaned) continue;

      entry.seq += 1;
      entry.logs.push({
        id: `log_${entry.seq}`,
        stream,
        text: cleaned,
        timestamp: Date.now()
      });
      if (entry.logs.length > MAX_LOG_ENTRIES) {
        entry.logs.splice(0, entry.logs.length - MAX_LOG_ENTRIES);
      }

      if (!entry.url) {
        const match = cleaned.match(LISTEN_URL_RE);
        if (match?.[1]) {
          entry.url = normalizeLoopbackUrl(match[1]);
          if (entry.status === "starting") {
            entry.status = "running";
          }
          urlFound = true;
        }
      }
    }

    if (urlFound || lines.some((l) => l.trim().length > 0)) {
      this.emitState(entry);
    }
  }

  private getOrCreateEntry(cwd: string): ManagedPreview {
    const resolvedCwd = path.resolve(cwd);
    let entry = this.servers.get(resolvedCwd);
    const scripts = readPackageScripts(resolvedCwd);
    if (!entry) {
      entry = {
        cwd: resolvedCwd,
        status: "stopped",
        scripts,
        logs: [],
        seq: 0
      };
      this.servers.set(resolvedCwd, entry);
    } else {
      entry.scripts = scripts;
    }
    return entry;
  }

  getState(cwd: string): PreviewServerState {
    return this.toPublicState(this.getOrCreateEntry(cwd));
  }

  async start(cwd: string, scriptName?: string): Promise<PreviewServerState> {
    const resolvedCwd = path.resolve(cwd);
    const entry = this.getOrCreateEntry(resolvedCwd);

    if (entry.child && entry.pid) {
      await this.stop(resolvedCwd);
    }

    const scripts = readPackageScripts(resolvedCwd);
    entry.scripts = scripts;

    const chosen = scriptName?.trim()
      ? scripts.find((s) => s.name === scriptName.trim())
      : scripts.find((s) => PREFERRED_SCRIPT_ORDER.includes(s.name)) ?? scripts[0];

    if (!chosen) {
      entry.status = "error";
      entry.error = scriptName
        ? `Script "${scriptName}" was not found in ${path.join(resolvedCwd, "package.json")}`
        : `No runnable scripts found in ${path.join(resolvedCwd, "package.json")}`;
      this.emitState(entry);
      return this.toPublicState(entry);
    }

    if (!SAFE_SCRIPT_NAME_RE.test(chosen.name)) {
      entry.status = "error";
      entry.error = `Unsafe script name rejected: ${chosen.name}`;
      this.emitState(entry);
      return this.toPublicState(entry);
    }

    entry.status = "starting";
    entry.scriptName = chosen.name;
    entry.url = undefined;
    entry.error = undefined;
    entry.logs = [];
    entry.intentionalStop = false;

    const cleanEnv = sanitizePreviewEnv(process.env);
    const child =
      process.platform === "win32"
        ? spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", `npm run ${chosen.name}`], {
            cwd: resolvedCwd,
            env: cleanEnv,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
          })
        : spawn("npm", ["run", chosen.name], {
            cwd: resolvedCwd,
            env: cleanEnv,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"]
          });

    entry.child = child;
    entry.pid = child.pid;
    this.pushLog(entry, "system", `Starting preview: npm run ${chosen.name} (${resolvedCwd})`);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (data: string) => {
      this.pushLog(entry, "stdout", data);
    });
    child.stderr?.on("data", (data: string) => {
      this.pushLog(entry, "stderr", data);
    });

    child.once("error", (err) => {
      if (entry.child !== child) return;
      entry.child = undefined;
      entry.pid = undefined;
      entry.status = "error";
      entry.error = err.message;
      this.pushLog(entry, "system", `Preview process error: ${err.message}`);
    });

    child.once("exit", (code, signal) => {
      if (entry.child !== child) return;
      entry.child = undefined;
      entry.pid = undefined;
      if (entry.intentionalStop || code === 0) {
        entry.status = "stopped";
        this.pushLog(entry, "system", `Preview server stopped (code=${code ?? 0})`);
      } else {
        entry.status = "error";
        entry.error = `Preview server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
        this.pushLog(entry, "system", entry.error);
      }
    });

    this.emitState(entry);
    return this.toPublicState(entry);
  }

  async stop(cwd: string): Promise<PreviewServerState> {
    const resolvedCwd = path.resolve(cwd);
    const entry = this.getOrCreateEntry(resolvedCwd);
    const pid = entry.pid;

    entry.intentionalStop = true;
    entry.child = undefined;
    entry.pid = undefined;
    entry.status = "stopped";
    entry.url = undefined;

    if (pid) {
      await killProcessTreeSafe(pid, { repoRoot: this.repoRoot });
      this.pushLog(entry, "system", `Stopped preview server (pid=${pid})`);
    } else {
      this.emitState(entry);
    }

    return this.toPublicState(entry);
  }

  async dispose(): Promise<void> {
    const running = [...this.servers.values()].filter((s) => Boolean(s.pid));
    await Promise.all(running.map((s) => this.stop(s.cwd).catch(() => {})));
  }
}
