import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeToolSubprocessEnv } from "#sandbox/os-backends";
import { killProcessTree, spawnTracked } from "#sandbox/process-tree";
import { canonicalFileUri, LspClient } from "./lsp-client.mjs";
import { resolveProtocolCommand } from "./protocol-transport.mjs";
import { ownPackageRoot } from "./runtime-root.mjs";

const requireFromHere = createRequire(import.meta.url);
const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_UNAVAILABLE_TTL_MS = 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_DIAGNOSTIC_WAIT_MS = 1200;
const MAX_DIAGNOSTIC_WAIT_MS = 5000;
const DEFAULT_EMPTY_PULSE_SETTLE_MS = 350;

const LANGUAGE_SPECS = Object.freeze({
  typescript: {
    group: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: {
      ".ts": "typescript", ".tsx": "typescriptreact", ".mts": "typescript", ".cts": "typescript",
      ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript"
    }
  },
  rust: { group: "rust", command: "rust-analyzer", args: [], extensions: { ".rs": "rust" } },
  python: { group: "python", command: "pyright-langserver", args: ["--stdio"], extensions: { ".py": "python", ".pyi": "python" } }
});

/** 依据文件扩展名解析所属 LSP 语言组及标准 languageId。 */
export function resolveLspLanguageForFile(filePath) {
  const ext = path.extname(String(filePath ?? "")).toLowerCase();
  for (const spec of Object.values(LANGUAGE_SPECS)) {
    if (Object.prototype.hasOwnProperty.call(spec.extensions, ext)) {
      return { language: spec.group, languageId: spec.extensions[ext], spec };
    }
  }
  return null;
}

const toFileUri = (filePath) => (/^file:\/\//i.test(String(filePath)) ? String(filePath) : pathToFileURL(path.resolve(String(filePath))).href);

function findExecutableOnPath(command, workspaceRoot) {
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return fs.existsSync(command) ? command : null;
  }
  const searchDirs = [
    path.join(workspaceRoot, "node_modules", ".bin"),
    path.join(ownPackageRoot(import.meta.url), "node_modules", ".bin"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  ];
  const candidates = process.platform === "win32" ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`] : [command];
  for (const dir of searchDirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // catch-ok: 忽略单个 PATH 条目的文件系统权限或失效目录访问异常
      }
    }
  }
  return null;
}

/** 解析本地 LSP 启动命令，TS/JS 优先直走 process.execPath + ELECTRON_RUN_AS_NODE=1 执行 cli.mjs。 */
function resolveDefaultServerSpec(language, workspaceRoot) {
  const spec = LANGUAGE_SPECS[language];
  if (!spec) return null;

  if (language === "typescript") {
    const cliCandidates = [path.join(workspaceRoot, "node_modules", "typescript-language-server", "lib", "cli.mjs")];
    try {
      cliCandidates.push(path.join(path.dirname(requireFromHere.resolve("typescript-language-server/package.json")), "lib", "cli.mjs"));
    } catch {
      // catch-ok: 未安装内置 typescript-language-server 时回退到 PATH 检索
    }
    for (const cliPath of cliCandidates) {
      if (fs.existsSync(cliPath)) {
        return {
          command: process.execPath,
          args: [cliPath, "--stdio"],
          env: sanitizeToolSubprocessEnv({ ...process.env, ELECTRON_RUN_AS_NODE: "1" })
        };
      }
    }
  }

  const found = findExecutableOnPath(spec.command, workspaceRoot);
  return found ? { command: found, args: [...spec.args], env: sanitizeToolSubprocessEnv(process.env) } : null;
}

/** 创建基于 stdio 的 JSON-RPC 传输适配器（按 UTF-8 字节长度解析 Content-Length 帧）。 */
function createStdioTransport(serverSpec, { workspaceRoot, language, onClose, spawnImpl }) {
  const rawOptions = {
    cwd: workspaceRoot,
    env: sanitizeToolSubprocessEnv(serverSpec.env ?? process.env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  };
  const resolved = !spawnImpl
    ? resolveProtocolCommand(serverSpec.command, serverSpec.args ?? [], { env: rawOptions.env })
    : { command: serverSpec.command, args: serverSpec.args ?? [], envPatch: {}, windowsVerbatimArguments: false };
  const invocation = {
    command: resolved.command,
    args: resolved.args,
    options: {
      ...rawOptions,
      env: { ...rawOptions.env, ...resolved.envPatch },
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    }
  };

  const child = spawnTracked({
    command: invocation.command,
    args: invocation.args,
    options: { ...invocation.options, windowsHide: true },
    label: `lsp-${language}`,
    ...(spawnImpl ? { spawnImpl } : {})
  });

  const MAX_HEADER_BYTES = 64 * 1024;
  let messageHandler = null;
  const closeHandlers = new Set();
  let buffer = Buffer.alloc(0);
  let closed = false;
  const stderrChunks = [];

  const pumpFrames = () => {
    while (true) {
      const crlfIdx = buffer.indexOf("\r\n\r\n");
      const lfIdx = buffer.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
        headerEnd = crlfIdx;
        sepLen = 4;
      } else if (lfIdx !== -1) {
        headerEnd = lfIdx;
        sepLen = 2;
      }
      if (headerEnd === -1) {
        if (buffer.length > MAX_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
        }
        return;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        buffer = Buffer.alloc(0);
        return;
      }

      const match = /content-length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"));
      if (!match) { buffer = buffer.subarray(headerEnd + sepLen); continue; }
      const contentLength = Number.parseInt(match[1], 10);
      const bodyStart = headerEnd + sepLen;
      if (buffer.length < bodyStart + contentLength) return;

      const bodyBuf = buffer.subarray(bodyStart, bodyStart + contentLength);
      buffer = buffer.subarray(bodyStart + contentLength);
      try {
        messageHandler?.(JSON.parse(bodyBuf.toString("utf8")));
      } catch {
        // catch-ok: 忽略残缺或非 JSON 的单帧输出，避免中断后续 LSP 流解析
      }
    }
  };

  child.stdout?.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    pumpFrames();
  });
  child.stderr?.on("data", (chunk) => {
    stderrChunks.push(String(chunk));
    if (stderrChunks.length > 20) stderrChunks.shift();
  });

  const handleTerminate = () => {
    if (closed) return;
    closed = true;
    for (const handler of [...closeHandlers]) handler();
    onClose?.({ stderr: stderrChunks.join("") });
  };
  child.once("exit", handleTerminate);
  child.once("error", handleTerminate);
  // During CLI shutdown the process tracker may close the server's pipe first.
  // Stream errors are asynchronous and do not reach the ChildProcess listener.
  child.stdin?.on("error", () => {
    if (closed) return;
    handleTerminate();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      void killProcessTree(child.pid, { timeoutMs: 1500 }).catch(() => undefined);
    }
  });

  return {
    child,
    send: (frame) => { if (!closed && child.stdin && child.stdin.writable) child.stdin.write(frame, "utf8"); },
    onClose: (handler) => {
      if (typeof handler !== "function") return;
      closeHandlers.add(handler);
      if (closed) handler();
    },
    onMessage: (handler) => { messageHandler = handler; },
    async close() {
      if (closed) return;
      handleTerminate();
      try { child.stdin?.end(); } catch { /* catch-ok: 进程关闭清理阶段 stdin 可能已被对端关闭 */ }
      if (child.pid) await killProcessTree(child.pid, { timeoutMs: 1500 });
    }
  };
}

/** 创建工作区 + 语言级惰性常驻 LSP 会话池（含单次缺失缓存、10 分钟空闲回收与进程树销毁）。 */
export function createLspSessionPool(options = {}) {
  const protocolCfg = options.protocolConfig && typeof options.protocolConfig === "object" ? options.protocolConfig : null;
  const idleTtlMs = Math.max(100, Number(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
  const unavailableTtlMs = Math.max(0, Number(options.unavailableTtlMs ?? DEFAULT_UNAVAILABLE_TTL_MS));
  const requestTimeoutMs = Math.max(
    200,
    Number(options.requestTimeoutMs ?? protocolCfg?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
  );
  const defaultDiagnosticWaitMs = Math.min(
    Math.max(50, Number(options.diagnosticWaitMs ?? DEFAULT_DIAGNOSTIC_WAIT_MS)),
    MAX_DIAGNOSTIC_WAIT_MS
  );
  const resolveServerSpec =
    options.resolveServerSpec ??
    ((language, workspaceRoot) => {
      if (
        protocolCfg?.allowCommandOverride === true &&
        typeof protocolCfg.command === "string" &&
        protocolCfg.command.trim()
      ) {
        return {
          command: protocolCfg.command.trim(),
          args: Array.isArray(protocolCfg.args) ? protocolCfg.args.map(String) : [],
          env: sanitizeToolSubprocessEnv(process.env)
        };
      }
      return resolveDefaultServerSpec(language, workspaceRoot);
    });
  const transportFactory = options.transportFactory ?? null;
  const spawnImpl = options.spawnImpl ?? null;
  const onUnavailable = options.onUnavailable ?? null;
  const nowFn = options.now ?? (() => Date.now());

  const sessions = new Map();
  const pendingStarts = new Map();
  const startingTransports = new Set();
  const unavailableCache = new Map();
  let disposed = false;

  const normalizePoolKey = (workspaceRoot, language) => {
    const resolved = path.resolve(workspaceRoot ?? process.cwd());
    const rootKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    return `${rootKey}::${language}`;
  };

  const reaperTimer = setInterval(() => { void reapIdle(); }, Math.min(Math.max(500, Math.floor(idleTtlMs / 4)), 60_000));
  reaperTimer.unref?.();

  function isUnavailableActive(poolKey) {
    const entry = unavailableCache.get(poolKey);
    if (!entry) return false;
    if (unavailableTtlMs > 0 && nowFn() - entry.recordedAt >= unavailableTtlMs) {
      unavailableCache.delete(poolKey);
      return false;
    }
    return true;
  }

  function markUnavailable(poolKey, language, workspaceRoot, reason) {
    const existing = unavailableCache.get(poolKey);
    const now = nowFn();
    if (!existing || (unavailableTtlMs > 0 && now - existing.recordedAt >= unavailableTtlMs)) {
      const entry = { key: poolKey, language, workspaceRoot, reason, recordedAt: now };
      unavailableCache.set(poolKey, entry);
      onUnavailable?.(entry);
    }
    return unavailableCache.get(poolKey);
  }

  function wakeAllDiagWaiters(session, reason) {
    if (!session) return;
    if (!session.closedReason) session.closedReason = reason;
    for (const waiters of session.diagWaiters.values()) {
      for (const wake of [...waiters]) wake();
      waiters.clear();
    }
    session.diagWaiters.clear();
  }

  async function destroySession(poolKey, reason = "disposed") {
    const session = sessions.get(poolKey);
    if (!session) return false;
    sessions.delete(poolKey);
    wakeAllDiagWaiters(session, reason);
    const shutdownTimeoutMs = Math.min(requestTimeoutMs, 1000);
    let shutdownTimer = null;
    try {
      await Promise.race([
        session.client.request("shutdown", {}).catch(() => null),
        new Promise((resolve) => {
          shutdownTimer = setTimeout(resolve, shutdownTimeoutMs);
        })
      ]).finally(() => {
        if (shutdownTimer) clearTimeout(shutdownTimer);
      });
      session.client.notify("exit", {});
    } catch {
      // catch-ok: shutdown/exit 为优雅退出尝试，失败后直接由传输层强杀进程树
    }
    session.client.dispose?.(reason);
    await session.transport.close?.();
    return true;
  }

  async function startSession(poolKey, language, workspaceRoot) {
    const serverSpec = transportFactory ? null : resolveServerSpec(language, workspaceRoot);
    if (!transportFactory && !serverSpec) {
      markUnavailable(poolKey, language, workspaceRoot, `LSP server binary not found for ${language}`);
      return null;
    }

    let transport;
    let session = null;
    try {
      const handleUnexpectedClose = () => {
        const current = sessions.get(poolKey);
        if (current?.transport === transport) sessions.delete(poolKey);
        wakeAllDiagWaiters(session, "closed");
      };
      transport = transportFactory
        ? await transportFactory({ language, workspaceRoot, poolKey })
        : createStdioTransport(serverSpec, { workspaceRoot, language, spawnImpl, onClose: handleUnexpectedClose });
      if (!transport) {
        markUnavailable(poolKey, language, workspaceRoot, `LSP transport unavailable for ${language}`);
        return null;
      }
      if (disposed) {
        await transport.close?.();
        return null;
      }
      startingTransports.add(transport);

      const client = new LspClient(transport, { rootPath: workspaceRoot, requestTimeoutMs, name: "equaxis-code-intelligence" });
      session = {
        key: poolKey, language, workspaceRoot, client, transport,
        documents: new Map(), diagSeqByUri: new Map(), diagMetaByUri: new Map(), diagWaiters: new Map(),
        lastUsedAt: nowFn(), closedReason: null
      };
      if (transportFactory) {
        transport.onClose?.(handleUnexpectedClose);
      }

      const origHandle = client.handleMessage.bind(client);
      client.handleMessage = (message) => {
        origHandle(message);
        if (message?.method === "textDocument/publishDiagnostics" && message.params?.uri) {
          const uriKey = canonicalFileUri(message.params.uri);
          const nextSeq = (session.diagSeqByUri.get(uriKey) ?? 0) + 1;
          const rawVersion = message.params?.version;
          const version = typeof rawVersion === "number" && Number.isFinite(rawVersion) ? rawVersion : null;
          const count = Array.isArray(message.params?.diagnostics) ? message.params.diagnostics.length : 0;
          session.diagSeqByUri.set(uriKey, nextSeq);
          session.diagMetaByUri.set(uriKey, { seq: nextSeq, version, count });
          const waiters = session.diagWaiters.get(uriKey);
          if (waiters) for (const wake of [...waiters]) wake();
        }
      };

      await client.initialize({
        capabilities: {
          textDocument: {
            synchronization: { didSave: true, didOpen: true, didChange: true },
            publishDiagnostics: { relatedInformation: true, versionSupport: true }
          }
        }
      });

      if (disposed) {
        session.client.dispose?.("disposed");
        await transport.close?.();
        return null;
      }
      sessions.set(poolKey, session);
      return session;
    } catch (err) {
      session?.client?.dispose?.("init_failed");
      await transport?.close?.();
      markUnavailable(poolKey, language, workspaceRoot, `LSP initialization failed (${err instanceof Error ? err.message : String(err)})`);
      return null;
    } finally {
      if (transport) startingTransports.delete(transport);
    }
  }

  async function ensureSessionForFile(filePath, explicitRoot) {
    if (disposed) return null;
    const langInfo = resolveLspLanguageForFile(filePath);
    if (!langInfo) return null;
    const workspaceRoot = path.resolve(explicitRoot ?? process.cwd());
    const poolKey = normalizePoolKey(workspaceRoot, langInfo.language);
    if (isUnavailableActive(poolKey)) return null;

    const existing = sessions.get(poolKey);
    if (existing) { existing.lastUsedAt = nowFn(); return { session: existing, ...langInfo }; }

    let pending = pendingStarts.get(poolKey);
    if (!pending) {
      pending = startSession(poolKey, langInfo.language, workspaceRoot).finally(() => pendingStarts.delete(poolKey));
      pendingStarts.set(poolKey, pending);
    }
    const session = await pending;
    if (!session) return null;
    session.lastUsedAt = nowFn();
    return { session, ...langInfo };
  }

  const resolveDiskText = (filePath, providedText) => {
    if (typeof providedText === "string") return providedText;
    const absPath = path.resolve(filePath);
    return fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : "";
  };

  async function ensureDocumentOpened(ctx, filePath) {
    const absPath = path.resolve(filePath);
    const uri = toFileUri(absPath);
    const uriKey = canonicalFileUri(uri);
    if (!ctx.session.documents.has(uriKey)) {
      const docText = resolveDiskText(absPath);
      ctx.session.client.openDocument(absPath, docText, ctx.languageId, 1);
      ctx.session.documents.set(uriKey, { version: 1, languageId: ctx.languageId, text: docText });
    }
    return { absPath, uri, uriKey };
  }

  async function didOpen({ filePath, workspaceRoot, text, languageId } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, reason: "lsp_unavailable" };
    const absPath = path.resolve(filePath);
    const uri = toFileUri(absPath);
    const uriKey = canonicalFileUri(uri);
    const docText = resolveDiskText(absPath, text);
    const version = (ctx.session.documents.get(uriKey)?.version ?? 0) + 1;
    const effectiveLangId = languageId ?? ctx.languageId;
    ctx.session.client.openDocument(absPath, docText, effectiveLangId, version);
    ctx.session.documents.set(uriKey, { version, languageId: effectiveLangId, text: docText });
    return { available: true, uri, version, language: ctx.language };
  }

  async function didChange({ filePath, workspaceRoot, text, version } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, reason: "lsp_unavailable" };
    const absPath = path.resolve(filePath);
    const uri = toFileUri(absPath);
    const uriKey = canonicalFileUri(uri);
    const docText = resolveDiskText(absPath, text);
    const prev = ctx.session.documents.get(uriKey);
    if (!prev) return await didOpen({ filePath: absPath, workspaceRoot, text: docText, languageId: ctx.languageId });
    const nextVersion = Number.isInteger(version) ? version : prev.version + 1;
    ctx.session.client.notify("textDocument/didChange", { textDocument: { uri, version: nextVersion }, contentChanges: [{ text: docText }] });
    ctx.session.documents.set(uriKey, { ...prev, version: nextVersion, text: docText });
    return { available: true, uri, version: nextVersion, language: ctx.language };
  }

  async function didSave({ filePath, workspaceRoot, text } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, reason: "lsp_unavailable" };
    const absPath = path.resolve(filePath);
    const uri = toFileUri(absPath);
    const uriKey = canonicalFileUri(uri);
    if (!ctx.session.documents.has(uriKey)) await didOpen({ filePath: absPath, workspaceRoot, text });
    ctx.session.client.notify("textDocument/didSave", { textDocument: { uri }, ...(typeof text === "string" ? { text } : {}) });
    return { available: true, uri };
  }

  async function runPositionQuery(method, { filePath, workspaceRoot, line = 0, character = 0, extra = {}, emptyResult = null } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, result: emptyResult };
    const { uri } = await ensureDocumentOpened(ctx, filePath);
    const result = await ctx.session.client.request(method, {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line ?? 0)), character: Math.max(0, Number(character ?? 0)) },
      ...extra
    });
    return { available: true, result: Array.isArray(emptyResult) ? (Array.isArray(result) ? result : []) : (result ?? null) };
  }

  const definition = (opts = {}) => runPositionQuery("textDocument/definition", opts);
  const references = ({ includeDeclaration = true, ...opts } = {}) =>
    runPositionQuery("textDocument/references", { ...opts, extra: { context: { includeDeclaration: Boolean(includeDeclaration) } }, emptyResult: [] });
  const hover = (opts = {}) => runPositionQuery("textDocument/hover", opts);

  async function symbols({ filePath, workspaceRoot, query } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, result: [] };
    if (typeof query === "string" && query.trim()) {
      const res = await ctx.session.client.request("workspace/symbol", { query: query.trim() });
      return { available: true, result: Array.isArray(res) ? res : [] };
    }
    const { uri } = await ensureDocumentOpened(ctx, filePath);
    const res = await ctx.session.client.request("textDocument/documentSymbol", { textDocument: { uri } });
    return { available: true, result: Array.isArray(res) ? res : [] };
  }

  async function waitForDiagnosticPulse(
    session,
    uriOrKey,
    sinceSeq,
    timeoutMs,
    { expectedVersion = null, settleEmptyMs = 0 } = {}
  ) {
    const uriKey = canonicalFileUri(uriOrKey);
    if (session.closedReason) return false;
    const deadline = Date.now() + Math.max(10, Number(timeoutMs ?? defaultDiagnosticWaitMs));
    const boundedSettleMs = Math.max(0, Number(settleEmptyMs ?? 0));

    const classify = () => {
      const seq = session.diagSeqByUri.get(uriKey) ?? 0;
      if (seq <= sinceSeq) return { status: "pending", seq };
      const meta = session.diagMetaByUri?.get(uriKey);
      const version = meta && typeof meta.version === "number" ? meta.version : null;
      const count = meta && typeof meta.count === "number"
        ? meta.count
        : session.client.getDiagnostics(uriKey).length;
      if (expectedVersion !== null && version !== null) {
        if (version < expectedVersion) return { status: "pending", seq };
        return { status: "ready", seq };
      }
      if (count > 0 || boundedSettleMs <= 0) {
        return { status: "ready", seq };
      }
      return { status: "settle_empty", seq };
    };

    const initial = classify();
    if (initial.status === "ready") return true;

    return await new Promise((resolve) => {
      let settled = false;
      let hardTimer = null;
      let settleTimer = null;
      let lastEmptySeq = 0;

      const done = (arrived) => {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (settleTimer) clearTimeout(settleTimer);
        session.diagWaiters.get(uriKey)?.delete(onUpdate);
        resolve(arrived);
      };

      const armSettle = (seq) => {
        if (seq <= lastEmptySeq && settleTimer) return;
        lastEmptySeq = seq;
        if (settleTimer) clearTimeout(settleTimer);
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          done(true);
          return;
        }
        settleTimer = setTimeout(() => done(true), Math.min(boundedSettleMs, remaining));
      };

      const onUpdate = () => {
        if (session.closedReason) {
          done(false);
          return;
        }
        const state = classify();
        if (state.status === "ready") {
          done(true);
        } else if (state.status === "settle_empty") {
          armSettle(state.seq);
        }
      };

      let set = session.diagWaiters.get(uriKey);
      if (!set) { set = new Set(); session.diagWaiters.set(uriKey, set); }
      set.add(onUpdate);

      if (initial.status === "settle_empty") {
        armSettle(initial.seq);
      }

      const hardRemaining = Math.max(1, deadline - Date.now());
      hardTimer = setTimeout(() => done(lastEmptySeq > 0), hardRemaining);
    });
  }

  async function diagnostics({ filePath, workspaceRoot, waitMs = defaultDiagnosticWaitMs } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, diagnostics: [], timedOut: false };
    const { absPath, uriKey } = await ensureDocumentOpened(ctx, filePath);
    const boundedWait = Math.min(Math.max(50, Number(waitMs ?? defaultDiagnosticWaitMs)), MAX_DIAGNOSTIC_WAIT_MS);
    const docVersion = ctx.session.documents.get(uriKey)?.version ?? null;
    const settleEmptyMs = Math.min(DEFAULT_EMPTY_PULSE_SETTLE_MS, Math.max(50, Math.floor(boundedWait / 2)));
    const timedOut = (ctx.session.diagSeqByUri.get(uriKey) ?? 0) === 0
      ? !(await waitForDiagnosticPulse(ctx.session, uriKey, 0, boundedWait, { expectedVersion: docVersion, settleEmptyMs }))
      : false;
    return { available: true, diagnostics: ctx.session.client.getDiagnostics(absPath), timedOut };
  }

  function getCachedDiagnostics({ filePath, workspaceRoot } = {}) {
    const langInfo = resolveLspLanguageForFile(filePath);
    if (!langInfo) return [];
    const session = sessions.get(normalizePoolKey(workspaceRoot ?? process.cwd(), langInfo.language));
    return session ? session.client.getDiagnostics(path.resolve(filePath)) : [];
  }

  /** 推送磁盘最新文本到常驻 LSP 并限时等待该文件的最新诊断更新。 */
  async function pushDocumentUpdateAndCollectDiagnostics({ filePath, workspaceRoot, text, waitMs = defaultDiagnosticWaitMs } = {}) {
    const ctx = await ensureSessionForFile(filePath, workspaceRoot);
    if (!ctx) return { available: false, diagnostics: [], timedOut: false };
    const absPath = path.resolve(filePath);
    const uriKey = canonicalFileUri(toFileUri(absPath));
    const prevSeq = ctx.session.diagSeqByUri.get(uriKey) ?? 0;
    const nextText = resolveDiskText(absPath, text);
    const boundedWait = Math.min(Math.max(50, Number(waitMs ?? defaultDiagnosticWaitMs)), MAX_DIAGNOSTIC_WAIT_MS);
    const settleEmptyMs = Math.min(DEFAULT_EMPTY_PULSE_SETTLE_MS, Math.max(50, Math.floor(boundedWait / 2)));

    const changeRes = await didChange({ filePath: absPath, workspaceRoot, text: nextText });
    await didSave({ filePath: absPath, workspaceRoot, text: nextText });
    const expectedVersion = typeof changeRes?.version === "number" ? changeRes.version : null;
    const arrived = await waitForDiagnosticPulse(ctx.session, uriKey, prevSeq, boundedWait, {
      expectedVersion,
      settleEmptyMs
    });
    return { available: true, diagnostics: ctx.session.client.getDiagnostics(absPath), timedOut: !arrived };
  }

  /**
   * 两阶段批量同步与并发诊断收集：
   * Phase 1 先全量推送本批所有修改文件的 didChange + didSave，避免跨文件重构中产生瞬态假报错；
   * Phase 2 共享同一限时窗口并发等待所有文件诊断脉冲，不把总预算按文件数切碎。
   */
  async function pushBatchUpdatesAndCollectDiagnostics({ files = [], workspaceRoot, waitMs = defaultDiagnosticWaitMs } = {}) {
    const boundedWait = Math.min(Math.max(50, Number(waitMs ?? defaultDiagnosticWaitMs)), MAX_DIAGNOSTIC_WAIT_MS);
    const settleEmptyMs = Math.min(DEFAULT_EMPTY_PULSE_SETTLE_MS, Math.max(50, Math.floor(boundedWait / 2)));
    const prepared = [];
    for (const item of files) {
      const filePath = typeof item === "string" ? item : item?.filePath;
      if (!filePath) continue;
      const ctx = await ensureSessionForFile(filePath, workspaceRoot);
      if (!ctx) {
        prepared.push({ filePath: path.resolve(filePath), available: false });
        continue;
      }
      const absPath = path.resolve(filePath);
      const uriKey = canonicalFileUri(toFileUri(absPath));
      const prevSeq = ctx.session.diagSeqByUri.get(uriKey) ?? 0;
      const nextText = resolveDiskText(absPath, typeof item === "object" ? item.text : undefined);
      prepared.push({ filePath: absPath, uriKey, prevSeq, nextText, ctx, available: true, expectedVersion: null });
    }

    for (const entry of prepared) {
      if (!entry.available) continue;
      const changeRes = await didChange({ filePath: entry.filePath, workspaceRoot, text: entry.nextText });
      entry.expectedVersion = typeof changeRes?.version === "number" ? changeRes.version : null;
      await didSave({ filePath: entry.filePath, workspaceRoot, text: entry.nextText });
    }

    const results = await Promise.all(
      prepared.map(async (entry) => {
        if (!entry.available) {
          return { filePath: entry.filePath, available: false, diagnostics: [], timedOut: false };
        }
        const arrived = await waitForDiagnosticPulse(entry.ctx.session, entry.uriKey, entry.prevSeq, boundedWait, {
          expectedVersion: entry.expectedVersion,
          settleEmptyMs
        });
        return {
          filePath: entry.filePath,
          available: true,
          diagnostics: entry.ctx.session.client.getDiagnostics(entry.filePath),
          timedOut: !arrived
        };
      })
    );
    return results;
  }

  async function reapIdle(now = nowFn()) {
    const evicted = [];
    for (const [key, session] of [...sessions.entries()]) {
      if (now - session.lastUsedAt >= idleTtlMs) {
        await destroySession(key, "idle_reaped");
        evicted.push(key);
      }
    }
    return evicted;
  }

  async function disposeAll() {
    disposed = true;
    clearInterval(reaperTimer);
    const activeDisposals = [...sessions.keys()].map((key) => destroySession(key, "disposeAll"));
    const inFlightCloses = [...startingTransports].map((t) =>
      Promise.resolve().then(() => t.close?.())
    );
    await Promise.allSettled([...activeDisposals, ...inFlightCloses]);
    if (pendingStarts.size > 0) {
      await Promise.allSettled([...pendingStarts.values()]);
    }
  }

  return {
    didOpen, didChange, didSave, definition, references, hover, symbols,
    diagnostics, getCachedDiagnostics, pushDocumentUpdateAndCollectDiagnostics,
    pushBatchUpdatesAndCollectDiagnostics, reapIdle, disposeAll,
    isUnavailable: (workspaceRoot, language) => isUnavailableActive(normalizePoolKey(workspaceRoot, language)),
    listSessions: () => [...sessions.values()].map((s) => ({
      key: s.key, language: s.language, workspaceRoot: s.workspaceRoot,
      openDocuments: s.documents.size, lastUsedAt: s.lastUsedAt
    }))
  };
}
