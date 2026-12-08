import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
const LOOPBACK_SHORTHAND_RE =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):\d+(?:[/?#].*)?$/i;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ALLOWED_TARGET_URL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"]);

const PREVIEW_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".map": "application/json; charset=utf-8"
};

interface ManagedPreview {
  cwd: string;
  status: PreviewServerState["status"];
  mode?: PreviewServerState["mode"];
  scriptName?: string;
  targetPath?: string;
  revision: number;
  url?: string;
  pid?: number;
  scripts: PreviewScriptOption[];
  logs: PreviewLogEntry[];
  error?: string;
  child?: ChildProcess;
  intentionalStop?: boolean;
  seq: number;
  lineBuffers: { stdout: string; stderr: string; system: string };
  staticServer?: http.Server;
  staticRoot?: string;
  staticPort?: number;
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

function normalizeHostname(raw: string): string {
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    return ALLOWED_LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname));
  } catch {
    return false;
  }
}

function resolveCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // 目标尚不存在时向上解析最近存在的祖先真实路径，避免 Windows RUNNER~1 短路径或 /tmp 符号链接导致误判越界
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.unshift(path.basename(probe));
      probe = parent;
      try {
        const realAncestor = fs.realpathSync.native(probe);
        return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
      } catch {
        // catch-ok: 祖先目录尚不存在时继续向上探测真实路径
      }
    }
  }
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function encodeRelPosixPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return "/";
  return (
    "/" +
    normalized
      .split("/")
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join("/")
  );
}

function unwrapQuotedInput(input: string): string {
  const trimmed = input.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function sendPlainError(res: ServerResponse, statusCode: number, message: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(message);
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
      ...(entry.mode ? { mode: entry.mode } : {}),
      ...(entry.scriptName ? { scriptName: entry.scriptName } : {}),
      ...(entry.targetPath ? { targetPath: entry.targetPath } : {}),
      revision: entry.revision,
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
        // catch-ok: 隔离单个预览状态监听器异常，防止影响其它订阅方
      }
    }
  }

  private cwdKey(cwd: string): { resolvedCwd: string; key: string } {
    const resolvedCwd = path.resolve(cwd);
    const key = process.platform === "win32" ? resolvedCwd.toLowerCase() : resolvedCwd;
    return { resolvedCwd, key };
  }

  private pushLog(
    entry: ManagedPreview,
    stream: PreviewLogEntry["stream"],
    chunk: string,
    flush = false
  ): void {
    const combined = `${entry.lineBuffers[stream]}${chunk}`.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = combined.split("\n");
    if (flush || stream === "system") {
      entry.lineBuffers[stream] = "";
    } else {
      entry.lineBuffers[stream] = lines.pop() ?? "";
    }
    let urlFound = false;
    let appended = false;

    for (const rawLine of lines) {
      const cleaned = rawLine.replace(ANSI_ESCAPE_RE, "").trimEnd();
      if (!cleaned) continue;
      appended = true;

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

    if (urlFound || appended) {
      this.emitState(entry);
    }
  }

  private getOrCreateEntry(cwd: string): ManagedPreview {
    const { resolvedCwd, key } = this.cwdKey(cwd);
    let entry = this.servers.get(key);
    const scripts = readPackageScripts(resolvedCwd);
    if (!entry) {
      entry = {
        cwd: resolvedCwd,
        status: "stopped",
        revision: 0,
        scripts,
        logs: [],
        seq: 0,
        lineBuffers: { stdout: "", stderr: "", system: "" }
      };
      this.servers.set(key, entry);
    } else {
      entry.cwd = resolvedCwd;
      entry.scripts = scripts;
    }
    return entry;
  }

  private async closeStaticServer(entry: ManagedPreview): Promise<void> {
    const server = entry.staticServer;
    entry.staticServer = undefined;
    entry.staticRoot = undefined;
    entry.staticPort = undefined;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async stopChildProcess(entry: ManagedPreview): Promise<void> {
    const child = entry.child;
    const pid = entry.pid;
    entry.intentionalStop = true;
    entry.child = undefined;
    entry.pid = undefined;
    if (pid) {
      await killProcessTreeSafe(pid, { repoRoot: this.repoRoot });
    } else if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // catch-ok: 停止预览子进程时目标进程可能已先行退出
      }
    }
  }

  private async ensureStaticServer(entry: ManagedPreview, staticRoot: string): Promise<number> {
    const canonicalRoot = resolveCanonicalPath(staticRoot);
    if (entry.staticServer && entry.staticRoot === canonicalRoot && entry.staticPort) {
      return entry.staticPort;
    }
    await this.closeStaticServer(entry);

    const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      if (!isLoopbackHostHeader(req.headers.host)) {
        sendPlainError(res, 403, "Forbidden Host header");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendPlainError(res, 405, "Method not allowed");
        return;
      }

      const rawRequestPath = (req.url ?? "/").split(/[?#]/)[0];
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawRequestPath);
      } catch {
        sendPlainError(res, 400, "Invalid request path");
        return;
      }
      if (decodedPath.includes("\0")) {
        sendPlainError(res, 400, "Invalid request path");
        return;
      }

      const rawSegments = rawRequestPath.split("/");
      for (const seg of rawSegments) {
        let decodedSeg = seg;
        try {
          decodedSeg = decodeURIComponent(seg);
        } catch {
          sendPlainError(res, 400, "Invalid request path");
          return;
        }
        if (decodedSeg === ".." || decodedSeg.includes("\\")) {
          sendPlainError(res, 403, "Forbidden");
          return;
        }
      }

      const rootPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
      const rel = decodedPath.replace(/^\/+/, "");
      const resolvedTarget = path.resolve(canonicalRoot, rel);
      let candidate =
        resolvedTarget === canonicalRoot
          ? path.join(canonicalRoot, "index.html")
          : resolvedTarget;
      if (
        !candidate.startsWith(rootPrefix) ||
        !isPathInsideDir(canonicalRoot, candidate)
      ) {
        sendPlainError(res, 403, "Forbidden");
        return;
      }

      if (!fs.existsSync(candidate)) {
        sendPlainError(res, 404, "Not found");
        return;
      }

      try {
        let stat = fs.statSync(candidate);
        if (stat.isDirectory()) {
          const indexFile = path.resolve(candidate, "index.html");
          if (
            !indexFile.startsWith(rootPrefix) ||
            !isPathInsideDir(canonicalRoot, indexFile)
          ) {
            sendPlainError(res, 403, "Forbidden");
            return;
          }
          if (!fs.existsSync(indexFile)) {
            sendPlainError(res, 404, "Not found");
            return;
          }
          candidate = indexFile;
          stat = fs.statSync(candidate);
        }
        if (!stat.isFile()) {
          sendPlainError(res, 404, "Not found");
          return;
        }

        const canonicalFile = resolveCanonicalPath(candidate);
        if (
          !canonicalFile.startsWith(rootPrefix) ||
          !isPathInsideDir(canonicalRoot, canonicalFile)
        ) {
          sendPlainError(res, 403, "Forbidden");
          return;
        }

        const ext = path.extname(canonicalFile).toLowerCase();
        const contentType = PREVIEW_MIME_TYPES[ext] ?? "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": String(stat.size),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });

        if (req.method === "HEAD") {
          res.end();
          return;
        }

        const stream = fs.createReadStream(canonicalFile);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendPlainError(res, 500, "Failed to read file");
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
      } catch {
        if (!res.headersSent) {
          sendPlainError(res, 500, "Internal server error");
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;
    if (!port) {
      server.closeAllConnections?.();
      server.close();
      throw new Error("Failed to bind local static preview server");
    }

    entry.staticServer = server;
    entry.staticRoot = canonicalRoot;
    entry.staticPort = port;
    return port;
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
    await this.closeStaticServer(entry);

    const scripts = readPackageScripts(resolvedCwd);
    entry.scripts = scripts;

    const chosen = scriptName?.trim()
      ? scripts.find((s) => s.name === scriptName.trim())
      : scripts.find((s) => PREFERRED_SCRIPT_ORDER.includes(s.name)) ?? scripts[0];

    if (!chosen) {
      entry.status = "error";
      entry.mode = undefined;
      entry.targetPath = undefined;
      entry.error = scriptName
        ? `Script "${scriptName}" was not found in ${path.join(resolvedCwd, "package.json")}`
        : `No runnable scripts found in ${path.join(resolvedCwd, "package.json")}`;
      this.emitState(entry);
      return this.toPublicState(entry);
    }

    if (!SAFE_SCRIPT_NAME_RE.test(chosen.name)) {
      entry.status = "error";
      entry.mode = undefined;
      entry.targetPath = undefined;
      entry.error = `Unsafe script name rejected: ${chosen.name}`;
      this.emitState(entry);
      return this.toPublicState(entry);
    }

    entry.status = "starting";
    entry.mode = "script";
    entry.scriptName = chosen.name;
    entry.targetPath = undefined;
    entry.revision += 1;
    entry.url = undefined;
    entry.error = undefined;
    entry.logs = [];
    entry.lineBuffers = { stdout: "", stderr: "", system: "" };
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
      if (entry.lineBuffers.stdout) this.pushLog(entry, "stdout", "", true);
      if (entry.lineBuffers.stderr) this.pushLog(entry, "stderr", "", true);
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

  async openTarget(
    cwd: string,
    rawTarget: string,
    options?: { isPathAllowed?: (candidatePath: string) => boolean }
  ): Promise<PreviewServerState> {
    const resolvedCwd = path.resolve(cwd);
    const trimmed = unwrapQuotedInput(String(rawTarget ?? ""));
    if (!trimmed) {
      throw new Error("Preview target is required");
    }
    if (trimmed.includes("\0")) {
      throw new Error("Invalid preview target");
    }

    const entry = this.getOrCreateEntry(resolvedCwd);
    const candidateInput = LOOPBACK_SHORTHAND_RE.test(trimmed) ? `http://${trimmed}` : trimmed;

    if (/^https?:\/\//i.test(candidateInput)) {
      let parsed: URL;
      try {
        parsed = new URL(candidateInput);
      } catch {
        throw new Error(`Invalid preview URL: ${trimmed}`);
      }
      if (parsed.username || parsed.password) {
        throw new Error("Preview URL must not include credentials");
      }
      const host = normalizeHostname(parsed.hostname);
      if (!ALLOWED_TARGET_URL_HOSTS.has(host) && !host.endsWith(".localhost")) {
        throw new Error(
          `Preview only supports localhost/loopback URLs or local workspace files: ${parsed.hostname}`
        );
      }

      const normalizedUrl = normalizeLoopbackUrl(parsed.toString());
      let sameOriginAsRunningChild = false;
      if (entry.child && entry.url) {
        try {
          sameOriginAsRunningChild = new URL(entry.url).origin === new URL(normalizedUrl).origin;
        } catch {
          sameOriginAsRunningChild = false;
        }
      }

      if (!sameOriginAsRunningChild) {
        if (entry.child) {
          await this.stopChildProcess(entry);
        }
        await this.closeStaticServer(entry);
        entry.mode = "url";
        entry.scriptName = undefined;
      }

      entry.status = "running";
      entry.url = normalizedUrl;
      entry.targetPath = undefined;
      entry.error = undefined;
      entry.revision += 1;
      this.pushLog(entry, "system", `Preview navigated to ${normalizedUrl}`);
      return this.toPublicState(entry);
    }

    let fsTarget = candidateInput;
    if (/^file:\/\//i.test(candidateInput)) {
      try {
        fsTarget = fileURLToPath(candidateInput);
      } catch {
        throw new Error(`Invalid file:// URL: ${trimmed}`);
      }
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(candidateInput)) {
      throw new Error(`Unsupported preview URL protocol: ${trimmed}`);
    }

    const resolvedCandidate = path.isAbsolute(fsTarget)
      ? path.resolve(fsTarget)
      : path.resolve(resolvedCwd, fsTarget);
    const canonicalCwd = resolveCanonicalPath(resolvedCwd);
    let canonicalTarget = resolveCanonicalPath(resolvedCandidate);

    const checkAllowed = (targetPath: string): boolean =>
      options?.isPathAllowed
        ? options.isPathAllowed(targetPath)
        : isPathInsideDir(canonicalCwd, targetPath);

    if (!checkAllowed(canonicalTarget)) {
      throw new Error(`Refusing to preview file outside authorized workspaces: ${trimmed}`);
    }
    if (!fs.existsSync(canonicalTarget)) {
      throw new Error(`Preview target does not exist: ${trimmed}`);
    }

    const stat = fs.statSync(canonicalTarget);
    if (stat.isDirectory()) {
      const indexCandidate = path.join(canonicalTarget, "index.html");
      if (!fs.existsSync(indexCandidate) || !fs.statSync(indexCandidate).isFile()) {
        throw new Error(`Directory does not contain index.html: ${trimmed}`);
      }
      canonicalTarget = resolveCanonicalPath(indexCandidate);
      if (!checkAllowed(canonicalTarget)) {
        throw new Error(`Refusing to preview file outside authorized workspaces: ${trimmed}`);
      }
    } else if (!stat.isFile()) {
      throw new Error(`Preview target is not a file: ${trimmed}`);
    }

    const insideWorkspace = isPathInsideDir(canonicalCwd, canonicalTarget);
    const staticRoot = insideWorkspace ? canonicalCwd : path.dirname(canonicalTarget);

    await this.stopChildProcess(entry);
    const port = await this.ensureStaticServer(entry, staticRoot);
    const relToRoot = path.relative(staticRoot, canonicalTarget);
    const previewUrl = `http://127.0.0.1:${port}${encodeRelPosixPath(relToRoot)}`;
    const displayTargetPath = insideWorkspace
      ? relToRoot.replace(/\\/g, "/")
      : canonicalTarget;

    entry.mode = "static";
    entry.status = "running";
    entry.scriptName = undefined;
    entry.url = previewUrl;
    entry.targetPath = displayTargetPath;
    entry.error = undefined;
    entry.revision += 1;
    this.pushLog(entry, "system", `Serving static preview ${displayTargetPath} at ${previewUrl}`);
    return this.toPublicState(entry);
  }

  async stop(cwd: string): Promise<PreviewServerState> {
    const resolvedCwd = path.resolve(cwd);
    const entry = this.getOrCreateEntry(resolvedCwd);
    const pid = entry.pid;

    entry.intentionalStop = true;
    entry.child = undefined;
    entry.pid = undefined;
    entry.mode = undefined;
    entry.scriptName = undefined;
    entry.targetPath = undefined;
    entry.status = "stopped";
    entry.url = undefined;

    await this.closeStaticServer(entry);

    if (pid) {
      await killProcessTreeSafe(pid, { repoRoot: this.repoRoot });
      this.pushLog(entry, "system", `Stopped preview server (pid=${pid})`);
    } else {
      this.emitState(entry);
    }

    return this.toPublicState(entry);
  }

  async dispose(): Promise<void> {
    const active = [...this.servers.values()].filter(
      (s) => Boolean(s.pid) || Boolean(s.staticServer)
    );
    await Promise.all(active.map((s) => this.stop(s.cwd).catch(() => {})));
  }
}
