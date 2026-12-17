/**
 * CLI `--mode json` 输出流终态追踪器。
 *
 * Pi 在 `--mode json --print` 下当上游请求失败（`stopReason === "error"` 或顶层 `type === "error"`）时
 * 进程本身仍可能以退出码 `0` 退出；本追踪器在不修改 stdout 原始字节的前提下解析行级 NDJSON，
 * 让 `equaxis --mode json` 在存在未恢复的模型/运行时错误时返回非零退出码。
 */
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export const PI_JSON_EVENT_TYPES = new Set([
  "session",
  "agent_start",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "turn_end",
  "agent_end",
  "agent_settled",
  "error"
]);

const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

/**
 * 创建流式 NDJSON 终态追踪器，支持跨 chunk UTF-8 解码与单行内存上限防爆。
 *
 * @param {{ maxLineBytes?: number }} [options]
 */
export function createPiJsonOutcomeTracker(options = {}) {
  const maxLineBytes =
    Number.isInteger(options?.maxLineBytes) && options.maxLineBytes > 0
      ? options.maxLineBytes
      : DEFAULT_MAX_LINE_BYTES;
  const decoder = new StringDecoder("utf8");

  let pending = "";
  let pendingBytes = 0;
  let overflowed = false;
  let sawPiStream = false;
  let hasTopLevelError = false;
  /** @type {"ok" | "error" | "aborted" | null} */
  let lastStopOutcome = null;

  function updateFromAssistantMessage(msg) {
    const stopReason = typeof msg?.stopReason === "string" ? msg.stopReason.trim() : "";
    if (stopReason === "error") {
      lastStopOutcome = "error";
    } else if (stopReason === "aborted") {
      lastStopOutcome = "aborted";
    } else if (stopReason) {
      lastStopOutcome = "ok";
      hasTopLevelError = false;
    }
  }

  function handleEvent(ev) {
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string" || !PI_JSON_EVENT_TYPES.has(ev.type)) {
      return;
    }
    sawPiStream = true;
    if (ev.type === "error") {
      hasTopLevelError = true;
      return;
    }
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      updateFromAssistantMessage(ev.message);
      return;
    }
    if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
        if (ev.messages[i]?.role === "assistant") {
          updateFromAssistantMessage(ev.messages[i]);
          break;
        }
      }
    }
  }

  function processLine(line) {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed || trimmed[0] !== "{") return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // catch-ok: 非 JSON 调试行不参与 Pi 事件流终态判定
      return;
    }
    handleEvent(parsed);
  }

  function consumeText(text) {
    if (!text) return;
    let start = 0;
    while (start < text.length) {
      const nlIdx = text.indexOf("\n", start);
      if (nlIdx === -1) {
        const tail = text.slice(start);
        if (!overflowed) {
          const tailBytes = Buffer.byteLength(tail, "utf8");
          if (pendingBytes + tailBytes > maxLineBytes) {
            pending = "";
            pendingBytes = 0;
            overflowed = true;
          } else {
            pending += tail;
            pendingBytes += tailBytes;
          }
        }
        break;
      }

      const segment = text.slice(start, nlIdx);
      if (overflowed) {
        pending = "";
        pendingBytes = 0;
        overflowed = false;
      } else {
        const segBytes = Buffer.byteLength(segment, "utf8");
        if (pendingBytes + segBytes <= maxLineBytes) {
          processLine(pending + segment);
        }
        pending = "";
        pendingBytes = 0;
      }
      start = nlIdx + 1;
    }
  }

  return {
    /**
     * 喂入一块来自子进程 `stdout` 的输出字节。
     * @param {Buffer | string} chunk
     */
    push(chunk) {
      if (chunk === undefined || chunk === null) return;
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      consumeText(text);
    },

    /** 刷新编码器残留并处理末尾无换行的末行输出。 */
    flush() {
      const rest = decoder.end();
      if (rest) consumeText(rest);
      if (!overflowed && pendingBytes > 0 && pendingBytes <= maxLineBytes) {
        processLine(pending);
      }
      pending = "";
      pendingBytes = 0;
      overflowed = false;
    },

    /** 返回当前追踪状态快照（便于测试断言）。 */
    getState() {
      return { sawPiStream, hasTopLevelError, lastStopOutcome };
    },

    /**
     * 结合子进程原始退出码与 JSONL 终态计算最终 CLI 退出码。
     * @param {number} childExitCode
     * @returns {number}
     */
    resolveExitCode(childExitCode) {
      if (childExitCode !== 0) return childExitCode;
      if (!sawPiStream) return 0;
      if (lastStopOutcome === "error" || hasTopLevelError) return 1;
      if (lastStopOutcome === "aborted") return 130;
      return 0;
    }
  };
}

/**
 * 以 `--mode json` 启动底层 Pi CLI，原样实时透传 stdout 字节并按 JSONL 终态纠正退出码。
 *
 * @param {string[]} args
 * @param {{ cwd?: string; env?: NodeJS.ProcessEnv; onSpawnError?: (error: Error) => void }} [options]
 * @returns {Promise<number>}
 */
export async function runPiJsonChild(args, { cwd = process.cwd(), env = process.env, onSpawnError } = {}) {
  const tracker = createPiJsonOutcomeTracker();
  return await new Promise((resolve) => {
    let settled = false;
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ["inherit", "pipe", "inherit"],
      windowsHide: true
    });
    const onSigint = () => {
      try { child.kill("SIGINT"); } catch { /* catch-ok: 子进程可能已先于信号转发退出 */ }
    };
    const onSigterm = () => {
      try { child.kill("SIGTERM"); } catch { /* catch-ok: 子进程可能已先于信号转发退出 */ }
    };
    const cleanupSignals = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    child.stdout?.on("data", (chunk) => {
      if (!process.stdout.destroyed) {
        process.stdout.write(chunk);
      }
      tracker.push(chunk);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      onSpawnError?.(error);
      resolve(1);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      tracker.flush();
      const rawExit = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : (code ?? 1);
      const finalExit = tracker.resolveExitCode(rawExit);
      if (process.stdout.writableNeedDrain && !process.stdout.destroyed) {
        const done = () => {
          process.stdout.off("drain", done);
          process.stdout.off("error", done);
          resolve(finalExit);
        };
        process.stdout.once("drain", done);
        process.stdout.once("error", done);
      } else {
        resolve(finalExit);
      }
    });
  });
}

/**
 * 统一启动底层 Pi CLI：`--mode json` 走流式终态退出码追踪，其余模式直接继承 stdio 同步执行。
 *
 * @param {string[]} args
 * @param {{ jsonMode?: boolean; cwd?: string; env?: NodeJS.ProcessEnv; onSpawnError?: (error: Error) => void }} [options]
 * @returns {Promise<number>}
 */
export async function launchPiChild(args, { jsonMode = false, cwd = process.cwd(), env = process.env, onSpawnError } = {}) {
  if (jsonMode) {
    return await runPiJsonChild(args, { cwd, env, onSpawnError });
  }
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) {
    onSpawnError?.(result.error);
    return 1;
  }
  return result.signal === "SIGINT" ? 130 : result.signal === "SIGTERM" ? 143 : (result.status ?? 1);
}
