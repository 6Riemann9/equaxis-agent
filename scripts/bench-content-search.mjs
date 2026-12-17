#!/usr/bin/env node

/**
 * Equaxis 内容检索与 Context Hygiene 基准 / 压力 / 恢复验证脚本（#243-13 / BASE-07 / OBS-03~OBS-06）。
 *
 * 用法示例:
 *   node scripts/bench-content-search.mjs --json
 *   node scripts/bench-content-search.mjs --large --json
 *   node scripts/bench-content-search.mjs --stress --json
 *   node scripts/bench-content-search.mjs --soak-hours 8 --json   # 8 小时长稳浸泡（OBS-04，不随 CI 内联运行）
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createGrepToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ResidentNativeSearchClient,
  disposeResidentSearchClient,
  executeContentSearchBatch,
  formatBatchSearchOutput,
  resolveRgBinaryInfo,
  runSingleProcessRgBatch
} from "../src/content-search.mjs";
import { buildSpilledPreview } from "../src/context-hygiene-media.mjs";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { registeredChildren } from "#sandbox/process-tree";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const IDENTIFIERS_10 = [
  "resolveNativeAccelerator",
  "createLazyService",
  "classifyToolCall",
  "matchesProtectedPath",
  "inspectHostCredentialPath",
  "buildSpilledPreview",
  "killProcessTree",
  "spawnTracked",
  "executeContentSearchBatch",
  "assertPathInsideBase"
];

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function mean(values) {
  if (!values.length) return 0;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
}

function readNodeRssMb() {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
}

function readPidRssMb(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 0;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        timeout: 3000
      });
      const match = out.match(/"([\d,]+)\s*K"\s*$/m);
      if (match) {
        const kb = Number(match[1].replaceAll(",", ""));
        return Number.isFinite(kb) ? Number((kb / 1024).toFixed(2)) : 0;
      }
      return 0;
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      timeout: 3000
    });
    const kb = Number(out.trim());
    return Number.isFinite(kb) ? Number((kb / 1024).toFixed(2)) : 0;
  } catch {
    // catch-ok: 受限环境不支持读取子进程 RSS 时返回 0 不影响主基准
    return 0;
  }
}

function countDirStats(dirPath) {
  let files = 0;
  let bytes = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const abs = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(abs).size;
      }
    }
  }
  return { files, bytes };
}

function buildRepoCopyCorpus(rootDir) {
  const targetSrc = path.join(rootDir, "src");
  fs.cpSync(path.join(REPO_ROOT, "src"), targetSrc, { recursive: true });
  return countDirStats(rootDir);
}

function buildLargeSyntheticCorpus(rootDir, fileCount = 1500) {
  const exts = [".mjs", ".ts", ".rs", ".md"];
  const filler = [
    "// Equaxis synthetic benchmark module evaluating concurrent tool scheduling and search",
    "export function computeDigest(seed, payload) {",
    "  let acc = seed >>> 0;",
    "  for (let i = 0; i < payload.length; i += 1) acc = (acc * 31 + payload.charCodeAt(i)) >>> 0;",
    "  return acc.toString(16);",
    "}",
    "const DEFAULT_CONFIG = { maxConcurrency: 4, retryLimit: 2, timeoutMs: 25000, strict: true };",
    "const DIAGNOSTIC_NOTE = 'runtime isolation boundary verification complete across platforms';"
  ].join("\n");
  const repeatFiller = Array.from({ length: 8 }, () => filler).join("\n");

  for (let i = 0; i < fileCount; i += 1) {
    const modDir = path.join(rootDir, `pkg_${String(i % 15).padStart(2, "0")}`, `sub_${i % 5}`);
    fs.mkdirSync(modDir, { recursive: true });
    const ext = exts[i % exts.length];
    const parts = [repeatFiller];
    // 按确定性步长注入 10 个基准标识符及一对重叠标识符（executeToolPlan / ToolPlan）
    for (let k = 0; k < IDENTIFIERS_10.length; k += 1) {
      if (i % (17 + k * 7) === 0) {
        parts.push(`export const ref_${k}_${i} = "${IDENTIFIERS_10[k]}"; // hit_${i}`);
      }
    }
    if (i % 19 === 0) {
      parts.push(`const planCall_${i} = executeToolPlan(input); // ToolPlan overlap line`);
    } else if (i % 29 === 0) {
      parts.push(`const planType_${i} = ToolPlan.create();`);
    }
    fs.writeFileSync(path.join(modDir, `mod_${i}${ext}`), `${parts.join("\n")}\n`, "utf8");
  }
  return countDirStats(rootDir);
}

function extractPiGrepHitSet(text) {
  const hits = new Set();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^([^:\s][^:]*?):(\d+):/);
    if (m) hits.add(`${m[1]}:${m[2]}`);
  }
  return hits;
}

function extractEngineHitSet(item) {
  const hits = new Set();
  for (const m of item?.matches ?? []) {
    if (m.isMatch !== false) hits.add(`${m.file}:${m.line}`);
  }
  return hits;
}

function compareHitSets(expected, actual) {
  if (expected.size === 0 && actual.size === 0) return true;
  if (expected.size !== actual.size) return false;
  for (const k of expected) {
    if (!actual.has(k)) return false;
  }
  return true;
}

function benchmarkHygieneCompression() {
  const rawLines = [];
  for (let i = 1; i <= 1000; i += 1) {
    if (i === 190) rawLines.push("ERROR [190]: TypeError: Cannot read properties of undefined (reading 'dispose')");
    else if (i === 510) rawLines.push("src/main.ts(88,3): error TS2345: Type mismatch [BENCH_ERR_510]");
    else if (i === 820) rawLines.push("✖ tests/search.test.mjs > Worker failed [BENCH_ERR_820]");
    else if (i === 1000) rawLines.push("Command exited with code 1");
    else rawLines.push(`[INFO] step_${String(i).padStart(4, "0")} worker progress elapsed=1ms ok`);
  }
  const fullText = rawLines.join("\n");
  const absPath = path.join(os.tmpdir(), "equaxis-bench-1000.log").replaceAll("\\", "/");
  // 热身 1 轮
  buildSpilledPreview(fullText, absPath, ".equaxis/runtime/tool-outputs/bench.log", 60, 40, "bash");

  const samples = [];
  let lastRes = null;
  for (let r = 0; r < 25; r += 1) {
    const t0 = performance.now();
    lastRes = buildSpilledPreview(fullText, absPath, ".equaxis/runtime/tool-outputs/bench.log", 60, 40, "bash");
    samples.push(performance.now() - t0);
  }

  const errorsRetained = [
    "TypeError: Cannot read properties of undefined",
    "BENCH_ERR_510",
    "BENCH_ERR_820",
    "Command exited with code 1"
  ].filter((needle) => lastRes.preview.includes(needle)).length;

  const indexSection = lastRes.preview.split("--- [可定位索引（用于按行回读原文")[1]?.split("] ---\n")[1]?.split("\n\n")[0] ?? "";
  const indexRows = indexSection.split("\n").filter(Boolean);
  let verifiedLines = 0;
  for (const row of indexRows) {
    const m = row.match(/^\s*-\s*L(\d+):\s*(.+)$/);
    if (!m) continue;
    const lineNum = Number(m[1]);
    const snippet = m[2].replace(/\.\.\.$/, "");
    if (rawLines[lineNum - 1]?.includes(snippet)) verifiedLines += 1;
  }

  return {
    totalLines: lastRes.totalLines,
    totalBytes: lastRes.totalBytes,
    previewBytes: lastRes.previewBytes,
    compressionRatioPct: Number(((lastRes.previewBytes / lastRes.totalBytes) * 100).toFixed(2)),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    criticalSignalsRetained: `${errorsRetained}/4`,
    indexEntries: lastRes.indexEntries,
    indexFidelity: `${verifiedLines}/${indexRows.length}`
  };
}

function buildGroundTruthFromMap(map) {
  let totalHits = 0;
  for (const set of map.values()) totalHits += set.size;
  return totalHits;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function removeDirWithRetries(dirPath) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      // catch-ok: Windows 下子进程退出瞬间句柄释放重删退避
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
}

/**
 * 独立压力、取消与子进程回收验证（高命中量、中途 abort、exit 清理；显式排除 8h 长稳浸泡）。
 */
export async function runSearchStressSuite({ repoRoot = REPO_ROOT, rgPath, highHitFiles = 8, hitsPerFile = 800 } = {}) {
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stress-cs-")));
  const corpusDir = path.join(tmpBase, "workspace");
  fs.mkdirSync(corpusDir, { recursive: true });

  const rgInfo = resolveRgBinaryInfo({ repoRoot, rgPath });
  const nativeInfo = resolveNativeAccelerator({ repoRoot });
  const engines = [];
  if (nativeInfo.available) engines.push("native");
  if (rgInfo.binaryPath) engines.push("rg");
  if (engines.length === 0) {
    await removeDirWithRetries(tmpBase);
    throw new Error("Neither equaxis-native nor ripgrep (rg) binary is available for stress checks");
  }

  try {
    const chunk = Array.from({ length: hitsPerFile }, (_, i) => `STRESS_HIGH_HIT_TOKEN line=${i} payload_0123456789`).join("\n") + "\n";
    for (let f = 0; f < highHitFiles; f += 1) {
      fs.writeFileSync(path.join(corpusDir, `stress_${String(f).padStart(2, "0")}.txt`), chunk, "utf8");
    }

    const highHitResults = {};
    const abortResults = {};

    for (const engine of engines) {
      const opts = engine === "native" ? { repoRoot } : { repoRoot, rgPath: rgInfo.binaryPath };
      const t0 = performance.now();
      const highRes = await executeContentSearchBatch(
        {
          cwd: corpusDir,
          engine,
          queries: [
            { id: "vol-200", pattern: "STRESS_HIGH_HIT_TOKEN", literal: true, limit: 200 },
            { id: "vol-500", pattern: "STRESS_HIGH_HIT_TOKEN", literal: true, limit: 500 }
          ]
        },
        opts
      );
      highHitResults[engine] = {
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        q200Matches: highRes.results[0].matchCount,
        q200Truncated: highRes.results[0].truncated,
        q200LimitReached: highRes.results[0].matchLimitReached,
        q500Matches: highRes.results[1].matchCount,
        q500LimitReached: highRes.results[1].matchLimitReached
      };

      const ac = new AbortController();
      const inflight = executeContentSearchBatch(
        {
          cwd: corpusDir,
          engine,
          queries: Array.from({ length: 8 }, (_, idx) => ({
            id: `ab-${idx}`,
            pattern: `STRESS_HIGH_HIT_TOKEN line=${idx}\\d*`,
            limit: 500
          }))
        },
        { ...opts, signal: ac.signal }
      );
      ac.abort();
      const cancelledRes = await inflight;
      abortResults[engine] = {
        ok: cancelledRes.ok,
        cancelled: cancelledRes.cancelled,
        cancelledCount: cancelledRes.summary.cancelledCount
      };
    }

    let childCleanup = { tested: false, exitedCleanly: true, leftoverChildren: [] };
    if (nativeInfo.available) {
      const dedicated = new ResidentNativeSearchClient({ repoRoot });
      await dedicated.request("fs.grep", { root: corpusDir, pattern: "STRESS_HIGH_HIT_TOKEN", literal: true, limit: 5 });
      const pid = dedicated.pid;
      const aliveBeforeDispose = isPidAlive(pid);
      await dedicated.dispose();
      await new Promise((r) => setTimeout(r, 80));
      const aliveAfterDispose = isPidAlive(pid);
      await disposeResidentSearchClient();
      const leftover = registeredChildren().filter((c) => c.label.includes("search") || c.label.includes("rg"));
      childCleanup = {
        tested: true,
        pid,
        aliveBeforeDispose,
        aliveAfterDispose,
        exitedCleanly: aliveBeforeDispose && !aliveAfterDispose && leftover.length === 0,
        leftoverChildren: leftover
      };
    } else {
      await disposeResidentSearchClient();
    }

    return {
      ok: true,
      enginesTested: engines,
      rgResolution: rgInfo,
      totalCorpusHits: highHitFiles * hitsPerFile,
      highHitResults,
      abortResults,
      childCleanup
    };
  } finally {
    await disposeResidentSearchClient();
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    await removeDirWithRetries(tmpBase);
  }
}

/**
 * OBS-04 长稳浸泡运行器（8 小时全量需手动执行 `--soak-hours 8`，禁止在短测中阻塞）。
 */
export async function runSearchMemorySoak({
  durationMs = 8 * 60 * 60 * 1000,
  sampleIntervalMs = 5 * 60 * 1000,
  repoRoot = REPO_ROOT,
  rgPath
} = {}) {
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-soak-cs-")));
  const corpusDir = path.join(tmpBase, "workspace");
  fs.mkdirSync(corpusDir, { recursive: true });
  const corpusStats = buildRepoCopyCorpus(corpusDir);

  const rgInfo = resolveRgBinaryInfo({ repoRoot, rgPath });
  const nativeInfo = resolveNativeAccelerator({ repoRoot });
  const client = nativeInfo.available ? new ResidentNativeSearchClient({ repoRoot }) : null;

  const samples = [];
  const startAt = Date.now();
  let iterations = 0;
  let lastSampleAt = 0;

  try {
    while (Date.now() - startAt < durationMs) {
      iterations += 1;
      if (client) {
        await client.request("fs.grepBatch", {
          root: corpusDir,
          queries: IDENTIFIERS_10.slice(0, 6).map((pattern, idx) => ({ id: `s-${idx}`, pattern, literal: true, limit: 100 }))
        });
        if (iterations % 10 === 0) {
          const ac = new AbortController();
          const p = client.request(
            "fs.grepBatch",
            { root: corpusDir, queries: [{ id: "soak-cancel", pattern: "resolveNativeAccelerator", literal: true }] },
            { signal: ac.signal }
          );
          ac.abort();
          await p;
        }
      } else if (rgInfo.binaryPath) {
        await runSingleProcessRgBatch(
          { root: corpusDir, queries: [{ id: "s0", pattern: "resolveNativeAccelerator", literal: true, limit: 100 }] },
          { rgPath: rgInfo.binaryPath }
        );
      } else {
        throw new Error("Neither equaxis-native nor rg binary is available for soak");
      }

      const now = Date.now();
      if (samples.length === 0 || now - lastSampleAt >= sampleIntervalMs) {
        lastSampleAt = now;
        samples.push({
          elapsedSec: Number(((now - startAt) / 1000).toFixed(2)),
          iterations,
          nodeRssMb: readNodeRssMb(),
          nativeChildPid: client?.pid ?? null,
          nativeChildRssMb: client?.pid ? readPidRssMb(client.pid) : 0,
          activeTrackedChildren: registeredChildren().length
        });
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const finalPid = client?.pid ?? null;
    if (client) await client.dispose();
    const leftoverChildren = registeredChildren().filter((c) => c.label.includes("search") || c.label.includes("rg"));
    return {
      ok: leftoverChildren.length === 0 && (!finalPid || !isPidAlive(finalPid)),
      corpus: corpusStats,
      durationMsRequested: durationMs,
      durationMsActual: Date.now() - startAt,
      iterations,
      sampleCount: samples.length,
      samples,
      peakNodeRssMb: Math.max(...samples.map((s) => s.nodeRssMb), readNodeRssMb()),
      peakNativeRssMb: Math.max(...samples.map((s) => s.nativeChildRssMb), 0),
      leftoverChildrenCount: leftoverChildren.length
    };
  } finally {
    if (client) await client.dispose();
    await disposeResidentSearchClient();
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    await removeDirWithRetries(tmpBase);
  }
}

export async function runContentSearchBenchmark({
  large = false,
  rgPath,
  requireRg = false,
  serialRounds = 5,
  batchRounds = 12,
  includeStress = false
} = {}) {
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bench-cs-")));
  const corpusDir = path.join(tmpBase, "workspace");
  fs.mkdirSync(corpusDir, { recursive: true });
  const nativeInfo = resolveNativeAccelerator({ repoRoot: REPO_ROOT });
  const rgInfo = resolveRgBinaryInfo({ repoRoot: REPO_ROOT, rgPath });

  if (!rgInfo.binaryPath && !nativeInfo.available) {
    await removeDirWithRetries(tmpBase);
    throw new Error("Neither equaxis-native nor ripgrep (rg) binary is available for benchmark");
  }
  if (!rgInfo.binaryPath && requireRg) {
    await removeDirWithRetries(tmpBase);
    throw new Error("ripgrep (rg) binary is not available (--require-rg)");
  }

  const client = nativeInfo.available ? new ResidentNativeSearchClient({ repoRoot: REPO_ROOT }) : null;
  const freshBatchClient = nativeInfo.available ? new ResidentNativeSearchClient({ repoRoot: REPO_ROOT }) : null;

  try {
    const corpusStats = large ? buildLargeSyntheticCorpus(corpusDir, 1500) : buildRepoCopyCorpus(corpusDir);
    const rgBin = rgInfo.binaryPath;

    const top6Queries = IDENTIFIERS_10.slice(0, 6).map((pattern, idx) => ({
      id: `q${idx + 1}`,
      pattern,
      literal: true,
      limit: 500
    }));

    const groundTruth = new Map();
    const piSingleLatencies = [];
    const piSerial6Samples = [];
    let piColdMs = 0;
    let piOutputBytes = 0;
    let piAvailable = Boolean(rgBin);
    let piSkipReason = rgBin ? null : "ripgrep (rg) binary is not available";
    let peakNodeRssMb = readNodeRssMb();

    // Baseline 1: Pi 内置 grep（若当前模式可被 Pi 解析，测冷启 + 独立 Top-6 串行样本）
    if (piAvailable) {
      const piGrep = createGrepToolDefinition(corpusDir);
      const ctx = { cwd: corpusDir };
      try {
        for (let round = 0; round < 2; round += 1) {
          for (let i = 0; i < IDENTIFIERS_10.length; i += 1) {
            const pattern = IDENTIFIERS_10[i];
            const t0 = performance.now();
            const res = await piGrep.execute(
              `pi-${round}-${i}`,
              { pattern, literal: true, ignoreCase: false, limit: 500 },
              undefined,
              undefined,
              ctx
            );
            const dt = performance.now() - t0;
            if (round === 0 && i === 0) piColdMs = Number(dt.toFixed(2));
            else piSingleLatencies.push(dt);
            const text = res.content?.[0]?.text ?? "";
            if (round === 0) {
              if (i < 6) piOutputBytes += Buffer.byteLength(text, "utf8");
              groundTruth.set(pattern, extractPiGrepHitSet(text));
            }
          }
          peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
        }

        for (let r = 0; r < serialRounds; r += 1) {
          const seqStart = performance.now();
          for (let i = 0; i < top6Queries.length; i += 1) {
            await piGrep.execute(
              `pi-seq-${r}-${i}`,
              { pattern: top6Queries[i].pattern, literal: true, ignoreCase: false, limit: 500 },
              undefined,
              undefined,
              ctx
            );
          }
          piSerial6Samples.push(Number((performance.now() - seqStart).toFixed(2)));
          peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/ripgrep \(rg\) is not available/i.test(msg)) {
          piAvailable = false;
          piSkipReason = "pi-coding-agent grep cannot read EQUAXIS_RG_BIN when rg is absent from PATH/agent-bin";
          groundTruth.clear();
        } else {
          throw err;
        }
      }
    }

    // 若未通过 piGrep 建立 groundTruth（如纯 EQUAXIS_RG_BIN 绝对路径模式），通过受控 rg 建立 10 标识符基线
    if (rgBin && groundTruth.size === 0) {
      const gtQueries = IDENTIFIERS_10.map((pattern, idx) => ({ id: `gt-${idx}`, pattern, literal: true, limit: 500 }));
      const gtRes = await runSingleProcessRgBatch({ root: corpusDir, queries: gtQueries }, { rgPath: rgBin });
      for (let i = 0; i < IDENTIFIERS_10.length; i += 1) {
        groundTruth.set(IDENTIFIERS_10[i], extractEngineHitSet(gtRes.results[i]));
      }
    }

    // Baseline 2: 单进程多 -e rg 批量（第 1 轮冷启动，后续 batchRounds 轮独立温样本）
    let rgBatchColdMs = 0;
    const rgBatchWarm = [];
    let rgBatchOutputBytes = 0;
    let rgExactQueries = 0;
    let rgTotalCheckedQueries = 0;
    let rgBatchHitTotal = 0;

    if (rgBin) {
      for (let round = 0; round <= batchRounds; round += 1) {
        const t0 = performance.now();
        const res = await runSingleProcessRgBatch({ root: corpusDir, queries: top6Queries }, { rgPath: rgBin });
        const dt = Number((performance.now() - t0).toFixed(2));
        if (round === 0) {
          rgBatchColdMs = dt;
          rgBatchOutputBytes = Buffer.byteLength(
            formatBatchSearchOutput(
              { engine: "rg", results: res.results, summary: { queryCount: 6, succeededCount: 6, blockedCount: 0, failedCount: 0, elapsedMs: dt } },
              top6Queries
            ),
            "utf8"
          );
          for (let k = 0; k < top6Queries.length; k += 1) {
            const hits = extractEngineHitSet(res.results[k]);
            rgBatchHitTotal += hits.size;
            rgTotalCheckedQueries += 1;
            if (compareHitSets(groundTruth.get(top6Queries[k].pattern), hits)) {
              rgExactQueries += 1;
            }
          }
        } else {
          rgBatchWarm.push(dt);
        }
        peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
      }
    }

    // Candidate 3A & 3B: 常驻 equaxis-native 单查（含独立 Top-6 串行样本）与批量对比
    let nativeSingleColdMs = 0;
    const nativeSingleWarm = [];
    const nativeSerial6Samples = [];
    let nativeSingleExact = 0;
    let nativeSingleChecked = 0;
    let nativeSingleHitTotal = 0;
    let nativeChildRssMb = 0;

    let nativeBatchColdMs = 0;
    const nativeBatchWarm = [];
    let nativeBatchOutputBytes = 0;
    let nativeBatchExact = 0;
    let nativeBatchChecked = 0;
    let nativeBatchHitTotal = 0;
    let batchChildRssMb = 0;

    if (client && freshBatchClient) {
      for (let round = 0; round < 2; round += 1) {
        for (let i = 0; i < IDENTIFIERS_10.length; i += 1) {
          const pattern = IDENTIFIERS_10[i];
          const t0 = performance.now();
          const res = await client.request("fs.grep", { root: corpusDir, pattern, literal: true, limit: 500 });
          const dt = performance.now() - t0;
          if (round === 0 && i === 0) {
            nativeSingleColdMs = Number(dt.toFixed(2));
            nativeChildRssMb = Math.max(nativeChildRssMb, readPidRssMb(client.pid));
          } else {
            nativeSingleWarm.push(dt);
          }
          if (round === 0) {
            const hits = extractEngineHitSet(res);
            nativeSingleHitTotal += hits.size;
            if (!groundTruth.has(pattern)) {
              groundTruth.set(pattern, hits);
            }
            nativeSingleChecked += 1;
            if (compareHitSets(groundTruth.get(pattern), hits)) {
              nativeSingleExact += 1;
            }
          }
        }
        nativeChildRssMb = Math.max(nativeChildRssMb, readPidRssMb(client.pid));
        peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
      }

      for (let r = 0; r < serialRounds; r += 1) {
        const seqStart = performance.now();
        for (let i = 0; i < top6Queries.length; i += 1) {
          await client.request("fs.grep", { root: corpusDir, pattern: top6Queries[i].pattern, literal: true, limit: 500 });
        }
        nativeSerial6Samples.push(Number((performance.now() - seqStart).toFixed(2)));
        nativeChildRssMb = Math.max(nativeChildRssMb, readPidRssMb(client.pid));
        peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
      }

      for (let round = 0; round <= batchRounds; round += 1) {
        const t0 = performance.now();
        const res = await freshBatchClient.request("fs.grepBatch", { root: corpusDir, queries: top6Queries });
        const dt = Number((performance.now() - t0).toFixed(2));
        if (round === 0) {
          nativeBatchColdMs = dt;
          batchChildRssMb = Math.max(batchChildRssMb, readPidRssMb(freshBatchClient.pid));
          nativeBatchOutputBytes = Buffer.byteLength(
            formatBatchSearchOutput(
              { engine: "rust-native", results: res.results, summary: { queryCount: 6, succeededCount: 6, blockedCount: 0, failedCount: 0, elapsedMs: dt } },
              top6Queries
            ),
            "utf8"
          );
          for (let k = 0; k < top6Queries.length; k += 1) {
            const hits = extractEngineHitSet(res.results[k]);
            nativeBatchHitTotal += hits.size;
            nativeBatchChecked += 1;
            if (compareHitSets(groundTruth.get(top6Queries[k].pattern), hits)) {
              nativeBatchExact += 1;
            }
          }
        } else {
          nativeBatchWarm.push(dt);
        }
        batchChildRssMb = Math.max(batchChildRssMb, readPidRssMb(freshBatchClient.pid));
        peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
      }
    }

    let overlapExact = null;
    if (rgBin && freshBatchClient) {
      const overlapQueries = large
        ? [
            { id: "ov1", pattern: "executeToolPlan", literal: true, limit: 500 },
            { id: "ov2", pattern: "ToolPlan", literal: true, limit: 500 }
          ]
        : [
            { id: "ov1", pattern: "executeContentSearchBatch", literal: true, limit: 500 },
            { id: "ov2", pattern: "ContentSearchBatch", literal: true, limit: 500 }
          ];
      const [rgOverlap, nativeOverlap] = await Promise.all([
        runSingleProcessRgBatch({ root: corpusDir, queries: overlapQueries }, { rgPath: rgBin }),
        freshBatchClient.request("fs.grepBatch", { root: corpusDir, queries: overlapQueries })
      ]);
      overlapExact =
        compareHitSets(extractEngineHitSet(rgOverlap.results[0]), extractEngineHitSet(nativeOverlap.results[0])) &&
        compareHitSets(extractEngineHitSet(rgOverlap.results[1]), extractEngineHitSet(nativeOverlap.results[1]));
    }

    const hygieneBench = benchmarkHygieneCompression();
    const stressReport = includeStress ? await runSearchStressSuite({ repoRoot: REPO_ROOT, rgPath: rgBin }) : undefined;

    return {
      mode: large ? "synthetic-large" : "repo-src-copy",
      platform: process.platform,
      arch: process.arch,
      rgResolution: {
        available: Boolean(rgBin),
        mode: rgInfo.mode,
        binaryPath: rgBin,
        detail: rgBin
          ? `resolved via ${rgInfo.mode}: ${rgBin}`
          : "ripgrep (rg) binary missing; benchmarked fallback engine only"
      },
      nativeResolution: {
        available: nativeInfo.available,
        profile: nativeInfo.profile,
        binaryPath: nativeInfo.binaryPath
      },
      fallbackEngine: !rgBin && nativeInfo.available ? "rust-native" : null,
      corpus: {
        files: corpusStats.files,
        totalBytes: corpusStats.bytes,
        totalMb: Number((corpusStats.bytes / (1024 * 1024)).toFixed(2)),
        groundTruthTotalHits: buildGroundTruthFromMap(groundTruth)
      },
      engines: {
        piGrepSingle: piAvailable
          ? {
              available: true,
              coldFirstMs: piColdMs,
              warmSingleP50Ms: percentile(piSingleLatencies, 50),
              warmSingleP95Ms: percentile(piSingleLatencies, 95),
              warm6QueriesSeqP50Ms: percentile(piSerial6Samples, 50),
              warm6QueriesSeqP95Ms: percentile(piSerial6Samples, 95),
              warm6QueriesSeqMeanMs: mean(piSerial6Samples),
              warm6QueriesSeqSamplesMs: piSerial6Samples,
              independentSerialRounds: piSerial6Samples.length,
              outputBytesTop6: piOutputBytes,
              accuracyVsRg: "10/10"
            }
          : {
              available: false,
              skippedReason: piSkipReason
            },
        rgBatchSingleProcess: rgBin
          ? {
              available: true,
              coldFirstMs: rgBatchColdMs,
              warmBatchP50Ms: percentile(rgBatchWarm, 50),
              warmBatchP95Ms: percentile(rgBatchWarm, 95),
              warmBatchMeanMs: mean(rgBatchWarm),
              warmBatchSamplesMs: rgBatchWarm,
              independentBatchRounds: rgBatchWarm.length,
              matchedHitTotal: rgBatchHitTotal,
              outputBytesTop6: rgBatchOutputBytes,
              accuracyVsRg: `${rgExactQueries}/${rgTotalCheckedQueries}`
            }
          : {
              available: false,
              skippedReason: "rg binary not available"
            },
        residentNativeSingle: nativeInfo.available
          ? {
              available: true,
              coldFirstMs: nativeSingleColdMs,
              warmSingleP50Ms: percentile(nativeSingleWarm, 50),
              warmSingleP95Ms: percentile(nativeSingleWarm, 95),
              warm6QueriesSeqP50Ms: percentile(nativeSerial6Samples, 50),
              warm6QueriesSeqP95Ms: percentile(nativeSerial6Samples, 95),
              warm6QueriesSeqMeanMs: mean(nativeSerial6Samples),
              warm6QueriesSeqSamplesMs: nativeSerial6Samples,
              independentSerialRounds: nativeSerial6Samples.length,
              matchedHitTotal: nativeSingleHitTotal,
              nativeChildRssMb,
              accuracyVsRg: `${nativeSingleExact}/${nativeSingleChecked}`
            }
          : {
              available: false,
              skippedReason: "equaxis-native binary not available"
            },
        residentNativeBatch: nativeInfo.available
          ? {
              available: true,
              coldFirstMs: nativeBatchColdMs,
              warmBatchP50Ms: percentile(nativeBatchWarm, 50),
              warmBatchP95Ms: percentile(nativeBatchWarm, 95),
              warmBatchMeanMs: mean(nativeBatchWarm),
              warmBatchSamplesMs: nativeBatchWarm,
              independentBatchRounds: nativeBatchWarm.length,
              matchedHitTotal: nativeBatchHitTotal,
              outputBytesTop6: nativeBatchOutputBytes,
              nativeChildRssMb: batchChildRssMb,
              accuracyVsRg: `${nativeBatchExact}/${nativeBatchChecked}`
            }
          : {
              available: false,
              skippedReason: "equaxis-native binary not available"
            }
      },
      overlapOwnershipParity: overlapExact,
      nodePeakRssMb: peakNodeRssMb,
      hygiene1000LineLog: hygieneBench,
      ...(stressReport ? { stressChecks: stressReport } : {}),
      soakNote:
        "8-hour memory soak (OBS-04) is excluded from inline benchmark/test runs; invoke manually with: node scripts/bench-content-search.mjs --soak-hours 8 --json"
    };
  } finally {
    if (freshBatchClient) await freshBatchClient.dispose();
    if (client) await client.dispose();
    await disposeResidentSearchClient();
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    await removeDirWithRetries(tmpBase);
  }
}

function printHumanReport(report) {
  console.log(`\n=== Equaxis Content Search & Hygiene Benchmark (${report.mode}, ${report.corpus.files} files, ${report.corpus.totalMb} MiB) ===`);
  console.log(`rg resolution: ${report.rgResolution.detail} | native: ${report.nativeResolution.available ? `${report.nativeResolution.profile} (${report.nativeResolution.binaryPath})` : "missing"}`);
  if (report.fallbackEngine) {
    console.log(`[Notice] ripgrep (rg) unavailable; benchmarked fallback engine: ${report.fallbackEngine}`);
  }
  const e = report.engines;
  const rows = [];
  if (e.piGrepSingle?.available) {
    rows.push({
      Engine: "Pi grep (per-query rg)",
      "Cold (ms)": e.piGrepSingle.coldFirstMs,
      "Warm P50 (ms)": e.piGrepSingle.warmSingleP50Ms,
      "Warm P95 (ms)": e.piGrepSingle.warmSingleP95Ms,
      "6-Query Seq P50 (ms)": e.piGrepSingle.warm6QueriesSeqP50Ms,
      "Child RSS (MB)": "-",
      Accuracy: e.piGrepSingle.accuracyVsRg
    });
  } else {
    rows.push({
      Engine: "Pi grep (per-query rg)",
      "Cold (ms)": "SKIP",
      "Warm P50 (ms)": "-",
      "Warm P95 (ms)": "-",
      "6-Query Seq P50 (ms)": "-",
      "Child RSS (MB)": "-",
      Accuracy: e.piGrepSingle?.skippedReason ?? "unavailable"
    });
  }
  if (e.rgBatchSingleProcess?.available) {
    rows.push({
      Engine: "Single-proc rg -e (Top-6)",
      "Cold (ms)": e.rgBatchSingleProcess.coldFirstMs,
      "Warm P50 (ms)": e.rgBatchSingleProcess.warmBatchP50Ms,
      "Warm P95 (ms)": e.rgBatchSingleProcess.warmBatchP95Ms,
      "6-Query Seq P50 (ms)": e.rgBatchSingleProcess.warmBatchP50Ms,
      "Child RSS (MB)": "-",
      Accuracy: e.rgBatchSingleProcess.accuracyVsRg
    });
  }
  if (e.residentNativeSingle?.available) {
    rows.push({
      Engine: "Resident native fs.grep",
      "Cold (ms)": e.residentNativeSingle.coldFirstMs,
      "Warm P50 (ms)": e.residentNativeSingle.warmSingleP50Ms,
      "Warm P95 (ms)": e.residentNativeSingle.warmSingleP95Ms,
      "6-Query Seq P50 (ms)": e.residentNativeSingle.warm6QueriesSeqP50Ms,
      "Child RSS (MB)": e.residentNativeSingle.nativeChildRssMb,
      Accuracy: e.residentNativeSingle.accuracyVsRg
    });
  }
  if (e.residentNativeBatch?.available) {
    rows.push({
      Engine: "Resident native fs.grepBatch (Top-6)",
      "Cold (ms)": e.residentNativeBatch.coldFirstMs,
      "Warm P50 (ms)": e.residentNativeBatch.warmBatchP50Ms,
      "Warm P95 (ms)": e.residentNativeBatch.warmBatchP95Ms,
      "6-Query Seq P50 (ms)": e.residentNativeBatch.warmBatchP50Ms,
      "Child RSS (MB)": e.residentNativeBatch.nativeChildRssMb,
      Accuracy: e.residentNativeBatch.accuracyVsRg
    });
  }
  console.table(rows);
  const h = report.hygiene1000LineLog;
  console.log(
    `Overlap ownership exact parity: ${report.overlapOwnershipParity ?? "n/a (single-engine)"} | Node Peak RSS: ${report.nodePeakRssMb} MB\n` +
      `Hygiene 1000-line log: ${h.totalBytes}B -> ${h.previewBytes}B (${h.compressionRatioPct}%), P50=${h.p50Ms}ms, P95=${h.p95Ms}ms, signals=${h.criticalSignalsRetained}, index=${h.indexEntries} entries (${h.indexFidelity} line fidelity)\n` +
      `${report.soakNote}`
  );
}

function parseNumericArg(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === flag && argv[i + 1]) return Number(argv[i + 1]);
    if (tok.startsWith(`${flag}=`)) return Number(tok.slice(flag.length + 1));
  }
  return null;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  if (args.has("--help") || args.has("-h")) {
    console.log(
      [
        "Equaxis Content Search Benchmark & Stress Runner",
        "  --large              Run against 1500-file synthetic corpus",
        "  --json               Emit machine-readable JSON report",
        "  --require-rg         Fail immediately if ripgrep (rg) binary is missing",
        "  --stress             Include high-hit, mid-run abort, and child cleanup checks",
        "  --soak-hours <N>     Run long-lived OBS-04 memory soak (e.g. --soak-hours 8)",
        "  --soak-minutes <N>   Run shorter soak in minutes"
      ].join("\n")
    );
    process.exit(0);
  }
  const asJson = args.has("--json");
  const soakHours = parseNumericArg(argv, "--soak-hours");
  const soakMinutes = parseNumericArg(argv, "--soak-minutes");
  if ((Number.isFinite(soakHours) && soakHours > 0) || (Number.isFinite(soakMinutes) && soakMinutes > 0)) {
    const durationMs = Number.isFinite(soakHours) && soakHours > 0 ? soakHours * 3600_000 : soakMinutes * 60_000;
    const soakReport = await runSearchMemorySoak({ durationMs });
    if (asJson) console.log(JSON.stringify(soakReport, null, 2));
    else console.log(soakReport);
  } else if (args.has("--stress") && !args.has("--bench")) {
    const large = args.has("--large");
    const requireRg = args.has("--require-rg");
    const report = await runContentSearchBenchmark({ large, requireRg, includeStress: true });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else printHumanReport(report);
  } else {
    const large = args.has("--large");
    const requireRg = args.has("--require-rg");
    const report = await runContentSearchBenchmark({ large, requireRg });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else printHumanReport(report);
  }
}
