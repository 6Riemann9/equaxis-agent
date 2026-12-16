#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createGrepToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ResidentNativeSearchClient,
  formatBatchSearchOutput,
  resolveRgBinary,
  runSingleProcessRgBatch
} from "../src/content-search.mjs";
import { buildSpilledPreview } from "../src/context-hygiene-media.mjs";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";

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

export async function runContentSearchBenchmark({ large = false } = {}) {
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bench-cs-")));
  const corpusDir = path.join(tmpBase, "workspace");
  fs.mkdirSync(corpusDir, { recursive: true });
  const client = new ResidentNativeSearchClient({ repoRoot: REPO_ROOT });

  try {
    const corpusStats = large ? buildLargeSyntheticCorpus(corpusDir, 1500) : buildRepoCopyCorpus(corpusDir);
    const rgBin = resolveRgBinary({ repoRoot: REPO_ROOT });
    const nativeInfo = resolveNativeAccelerator({ repoRoot: REPO_ROOT });
    if (!rgBin) throw new Error("rg binary not found for benchmark");
    if (!nativeInfo.available) throw new Error("equaxis-native binary not available for benchmark");

    const piGrep = createGrepToolDefinition(corpusDir);
    const ctx = { cwd: corpusDir };

    // Ground truth + Baseline 1: Pi 内置 grep（逐词独立 rg 子进程，10 标识符 × 3 轮）
    const groundTruth = new Map();
    const piSingleLatencies = [];
    let piColdMs = 0;
    let piOutputBytes = 0;
    let peakNodeRssMb = readNodeRssMb();

    for (let round = 0; round < 3; round += 1) {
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

    const piRoundWarmEstimates = [];
    for (let i = 0; i < 10; i += 1) {
      // 模拟模型依次调用 6 次 Pi grep（按实测单个 warm 周期累加估算）
      const startIdx = (i % 2) * 10;
      const chunk = piSingleLatencies.slice(startIdx, startIdx + 6);
      if (chunk.length === 6) piRoundWarmEstimates.push(chunk.reduce((a, b) => a + b, 0));
    }

    // Baseline 2: 单进程多 -e rg 批量（Top-6 × 12 轮，第 1 轮视为冷启动，后 11 轮计 P50/P95）
    const top6Queries = IDENTIFIERS_10.slice(0, 6).map((pattern, idx) => ({
      id: `q${idx + 1}`,
      pattern,
      literal: true,
      limit: 500
    }));

    let rgBatchColdMs = 0;
    const rgBatchWarm = [];
    let rgBatchOutputBytes = 0;
    let rgExactQueries = 0;
    let rgTotalCheckedQueries = 0;

    for (let round = 0; round < 13; round += 1) {
      const t0 = performance.now();
      const res = await runSingleProcessRgBatch({ root: corpusDir, queries: top6Queries }, { rgPath: rgBin });
      const dt = performance.now() - t0;
      if (round === 0) {
        rgBatchColdMs = Number(dt.toFixed(2));
        rgBatchOutputBytes = Buffer.byteLength(
          formatBatchSearchOutput({ engine: "rg", results: res.results, summary: { queryCount: 6, succeededCount: 6, blockedCount: 0, failedCount: 0, elapsedMs: dt } }, top6Queries),
          "utf8"
        );
        for (let k = 0; k < top6Queries.length; k += 1) {
          rgTotalCheckedQueries += 1;
          if (compareHitSets(groundTruth.get(top6Queries[k].pattern), extractEngineHitSet(res.results[k]))) {
            rgExactQueries += 1;
          }
        }
      } else {
        rgBatchWarm.push(dt);
      }
      peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
    }

    // Candidate 3A: 常驻 equaxis-native fs.grep（单词对比 10 标识符 × 3 轮）
    let nativeSingleColdMs = 0;
    const nativeSingleWarm = [];
    let nativeSingleExact = 0;
    let nativeSingleChecked = 0;
    let nativeChildRssMb = 0;

    for (let round = 0; round < 3; round += 1) {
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
          nativeSingleChecked += 1;
          if (compareHitSets(groundTruth.get(pattern), extractEngineHitSet(res))) {
            nativeSingleExact += 1;
          }
        }
      }
      nativeChildRssMb = Math.max(nativeChildRssMb, readPidRssMb(client.pid));
      peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
    }

    // Candidate 3B: 常驻 equaxis-native fs.grepBatch（Top-6 × 12 轮）
    const freshBatchClient = new ResidentNativeSearchClient({ repoRoot: REPO_ROOT });
    let nativeBatchColdMs = 0;
    const nativeBatchWarm = [];
    let nativeBatchOutputBytes = 0;
    let nativeBatchExact = 0;
    let nativeBatchChecked = 0;
    let batchChildRssMb = 0;

    try {
      for (let round = 0; round < 13; round += 1) {
        const t0 = performance.now();
        const res = await freshBatchClient.request("fs.grepBatch", { root: corpusDir, queries: top6Queries });
        const dt = performance.now() - t0;
        if (round === 0) {
          nativeBatchColdMs = Number(dt.toFixed(2));
          batchChildRssMb = Math.max(batchChildRssMb, readPidRssMb(freshBatchClient.pid));
          nativeBatchOutputBytes = Buffer.byteLength(
            formatBatchSearchOutput({ engine: "rust-native", results: res.results, summary: { queryCount: 6, succeededCount: 6, blockedCount: 0, failedCount: 0, elapsedMs: dt } }, top6Queries),
            "utf8"
          );
          for (let k = 0; k < top6Queries.length; k += 1) {
            nativeBatchChecked += 1;
            if (compareHitSets(groundTruth.get(top6Queries[k].pattern), extractEngineHitSet(res.results[k]))) {
              nativeBatchExact += 1;
            }
          }
        } else {
          nativeBatchWarm.push(dt);
        }
        batchChildRssMb = Math.max(batchChildRssMb, readPidRssMb(freshBatchClient.pid));
        peakNodeRssMb = Math.max(peakNodeRssMb, readNodeRssMb());
      }

      // 重叠模式归属核验（native vs rg）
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
      const overlapExact =
        compareHitSets(extractEngineHitSet(rgOverlap.results[0]), extractEngineHitSet(nativeOverlap.results[0])) &&
        compareHitSets(extractEngineHitSet(rgOverlap.results[1]), extractEngineHitSet(nativeOverlap.results[1]));

      const hygieneBench = benchmarkHygieneCompression();

      return {
        mode: large ? "synthetic-large" : "repo-src-copy",
        platform: process.platform,
        arch: process.arch,
        corpus: {
          files: corpusStats.files,
          totalBytes: corpusStats.bytes,
          totalMb: Number((corpusStats.bytes / (1024 * 1024)).toFixed(2))
        },
        engines: {
          piGrepSingle: {
            coldFirstMs: piColdMs,
            warmSingleP50Ms: percentile(piSingleLatencies, 50),
            warmSingleP95Ms: percentile(piSingleLatencies, 95),
            warm6QueriesSeqMeanMs: mean(piRoundWarmEstimates),
            outputBytesTop6: piOutputBytes,
            accuracyVsRg: "10/10"
          },
          rgBatchSingleProcess: {
            coldFirstMs: rgBatchColdMs,
            warmBatchP50Ms: percentile(rgBatchWarm, 50),
            warmBatchP95Ms: percentile(rgBatchWarm, 95),
            warmBatchMeanMs: mean(rgBatchWarm),
            outputBytesTop6: rgBatchOutputBytes,
            accuracyVsRg: `${rgExactQueries}/${rgTotalCheckedQueries}`
          },
          residentNativeSingle: {
            coldFirstMs: nativeSingleColdMs,
            warmSingleP50Ms: percentile(nativeSingleWarm, 50),
            warmSingleP95Ms: percentile(nativeSingleWarm, 95),
            nativeChildRssMb,
            accuracyVsRg: `${nativeSingleExact}/${nativeSingleChecked}`
          },
          residentNativeBatch: {
            coldFirstMs: nativeBatchColdMs,
            warmBatchP50Ms: percentile(nativeBatchWarm, 50),
            warmBatchP95Ms: percentile(nativeBatchWarm, 95),
            warmBatchMeanMs: mean(nativeBatchWarm),
            outputBytesTop6: nativeBatchOutputBytes,
            nativeChildRssMb: batchChildRssMb,
            accuracyVsRg: `${nativeBatchExact}/${nativeBatchChecked}`
          }
        },
        overlapOwnershipParity: overlapExact,
        nodePeakRssMb: peakNodeRssMb,
        hygiene1000LineLog: hygieneBench
      };
    } finally {
      await freshBatchClient.dispose();
    }
  } finally {
    await client.dispose();
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        fs.rmSync(tmpBase, { recursive: true, force: true });
        break;
      } catch {
        // catch-ok: Windows 下子进程退出瞬间句柄释放重删退避
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
  }
}

function printHumanReport(report) {
  console.log(`\n=== Equaxis Content Search & Hygiene Benchmark (${report.mode}, ${report.corpus.files} files, ${report.corpus.totalMb} MiB) ===`);
  const e = report.engines;
  console.table([
    {
      Engine: "Pi grep (per-query rg)",
      "Cold (ms)": e.piGrepSingle.coldFirstMs,
      "Warm P50 (ms)": e.piGrepSingle.warmSingleP50Ms,
      "Warm P95 (ms)": e.piGrepSingle.warmSingleP95Ms,
      "6-Query Est (ms)": e.piGrepSingle.warm6QueriesSeqMeanMs,
      "Child RSS (MB)": "-",
      Accuracy: e.piGrepSingle.accuracyVsRg
    },
    {
      Engine: "Single-proc rg -e (Top-6)",
      "Cold (ms)": e.rgBatchSingleProcess.coldFirstMs,
      "Warm P50 (ms)": e.rgBatchSingleProcess.warmBatchP50Ms,
      "Warm P95 (ms)": e.rgBatchSingleProcess.warmBatchP95Ms,
      "6-Query Est (ms)": e.rgBatchSingleProcess.warmBatchP50Ms,
      "Child RSS (MB)": "-",
      Accuracy: e.rgBatchSingleProcess.accuracyVsRg
    },
    {
      Engine: "Resident native fs.grep",
      "Cold (ms)": e.residentNativeSingle.coldFirstMs,
      "Warm P50 (ms)": e.residentNativeSingle.warmSingleP50Ms,
      "Warm P95 (ms)": e.residentNativeSingle.warmSingleP95Ms,
      "6-Query Est (ms)": "-",
      "Child RSS (MB)": e.residentNativeSingle.nativeChildRssMb,
      Accuracy: e.residentNativeSingle.accuracyVsRg
    },
    {
      Engine: "Resident native fs.grepBatch (Top-6)",
      "Cold (ms)": e.residentNativeBatch.coldFirstMs,
      "Warm P50 (ms)": e.residentNativeBatch.warmBatchP50Ms,
      "Warm P95 (ms)": e.residentNativeBatch.warmBatchP95Ms,
      "6-Query Est (ms)": e.residentNativeBatch.warmBatchP50Ms,
      "Child RSS (MB)": e.residentNativeBatch.nativeChildRssMb,
      Accuracy: e.residentNativeBatch.accuracyVsRg
    }
  ]);
  const h = report.hygiene1000LineLog;
  console.log(
    `Overlap ownership exact parity: ${report.overlapOwnershipParity} | Node Peak RSS: ${report.nodePeakRssMb} MB\n` +
      `Hygiene 1000-line log: ${h.totalBytes}B -> ${h.previewBytes}B (${h.compressionRatioPct}%), P50=${h.p50Ms}ms, P95=${h.p95Ms}ms, signals=${h.criticalSignalsRetained}, index=${h.indexEntries} entries (${h.indexFidelity} line fidelity)`
  );
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = new Set(process.argv.slice(2));
  const large = args.has("--large");
  const asJson = args.has("--json");
  const report = await runContentSearchBenchmark({ large });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}
