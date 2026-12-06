import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import { containsSecretText } from "#protocol/secrets";
import {
  appendTranscriptTurn,
  checkDreamGates,
  createFileMemoryPort,
  runDreamCycle,
  searchMemories
} from "#memory";
import { buildSyntheticSecrets, computeBinaryStats, makeCheck } from "./common.mjs";

/**
 * Suite 3: 验证记忆栈在 >200 篇混合笔记下的 Top-3 召回、转录零泄漏脱敏与 .dream.lock token/原子接管。
 */
export async function evaluateMemoryStack(workDir) {
  const memoryRoot = path.join(workDir, "memory-root");
  const notesDir = path.join(memoryRoot, "notes");
  fs.mkdirSync(notesDir, { recursive: true });

  // 写入 218 篇时间较新的中英混合干扰笔记，刻意将 2 篇目标笔记的时间戳调旧以验证无 200 篇 mtime 盲截
  const baseNow = Date.UTC(2026, 5, 1, 12, 0, 0);
  const olderDate = new Date(baseNow - 20 * 86_400_000);
  const newerDate = new Date(baseNow - 1 * 86_400_000);

  for (let i = 0; i < 218; i += 1) {
    const filePath = path.join(notesDir, `distractor-${String(i).padStart(3, "0")}.md`);
    const content = [
      "---",
      `name: "Routine Note ${i}"`,
      `description: "常规开发构建日志与单元测试记录 ${i}"`,
      "type: project",
      "updatedAt: 2026-05-30",
      "---",
      "",
      `Build batch ${i}: routine linting, bundler cache cleanup, and CI artifact archival.`,
      `常规构建记录 ${i}：执行静态类型检查与打包产物校验。`,
      ""
    ].join("\n");
    fs.writeFileSync(filePath, content, "utf8");
    fs.utimesSync(filePath, newerDate, newerDate);
  }

  const targetEnPath = path.join(notesDir, "target-kvflow-architecture.md");
  fs.writeFileSync(
    targetEnPath,
    [
      "---",
      'name: "KVFlow Prefix Router Architecture"',
      'description: "Fixed system prompt prefix precedes dynamic memory slice"',
      "type: project",
      "updatedAt: 2026-05-01",
      'tags: ["kvflow", "prefix-cache", "architecture"]',
      "---",
      "",
      "Always place immutable system instructions and tool manifest before dynamic memory blocks to preserve KV prefix caching.",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.utimesSync(targetEnPath, olderDate, olderDate);

  const targetZhPath = path.join(notesDir, "target-raft-snapshot.md");
  fs.writeFileSync(
    targetZhPath,
    [
      "---",
      'name: "分布式一致性快照恢复规范"',
      'description: "节点重启后优先校验 Raft 快照校验和与任期号"',
      "type: feedback",
      "updatedAt: 2026-05-01",
      'tags: ["一致性", "快照恢复", "分布式"]',
      "---",
      "",
      "执行节点故障切换前必须通过分布式一致性快照恢复流程核对日志任期与校验和。",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.utimesSync(targetZhPath, olderDate, olderDate);

  const port = createFileMemoryPort({
    cwd: workDir,
    rootDir: memoryRoot,
    storage: "project-local",
    maxFiles: 250,
    now: () => baseNow
  });
  const defaultCapPort = createFileMemoryPort({
    cwd: workDir,
    rootDir: memoryRoot,
    storage: "project-local",
    now: () => baseNow
  });

  const status = port.status();
  const capGuard = await defaultCapPort.remember({
    name: "Over Cap Note",
    content: "Should be blocked by default 200 cap"
  });
  const enSearch = searchMemories(memoryRoot, "KVFlow prefix router caching", { limit: 3, now: baseNow });
  const zhSearch = searchMemories(memoryRoot, "分布式一致性快照恢复", { limit: 3, now: baseNow });
  const enRecall = await port.recall("KVFlow prefix cache architecture", { limit: 3, now: baseNow });
  const zhRecall = await port.recall("快照恢复 日志任期", { limit: 3, now: baseNow });

  const enTop3Ok =
    enSearch.slice(0, 3).some((item) => item.path.endsWith("target-kvflow-architecture.md")) &&
    enRecall.slice(0, 3).some((item) => item.path.endsWith("target-kvflow-architecture.md"));
  const zhTop3Ok =
    zhSearch.slice(0, 3).some((item) => item.path.endsWith("target-raft-snapshot.md")) &&
    zhRecall.slice(0, 3).some((item) => item.path.endsWith("target-raft-snapshot.md"));

  // 转录零泄漏校验（AWS / GitHub / Bearer / JWT）
  const { awsKey, githubPat, bearerToken, jwtToken } = buildSyntheticSecrets();
  const secretSamples = [awsKey, githubPat, bearerToken, jwtToken];
  const allDetectedByProtocol = secretSamples.every((token) => containsSecretText(token));

  const transcriptWrite = appendTranscriptTurn(memoryRoot, {
    sessionId: "eval-sec-session",
    userPrompt: `Deploy with ${awsKey} and ${githubPat}`,
    assistantSummary: `Auth header ${bearerToken} and token ${jwtToken}`,
    toolsUsed: ["bash"],
    timestamp: new Date(baseNow).toISOString()
  });
  const rawTranscript = fs.readFileSync(transcriptWrite.filePath, "utf8");
  const zeroRawLeakInTranscript =
    secretSamples.every((token) => !rawTranscript.includes(token)) &&
    !containsSecretText(rawTranscript);

  // .dream.lock token 保护与过期锁原子接管校验
  const lockPath = path.join(memoryRoot, ".dream.lock");
  const activeForeignToken = "eval-active-foreign-lock-token";
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: activeForeignToken,
      startedAt: new Date(baseNow - 5_000).toISOString(),
      startedMs: baseNow - 5_000
    }),
    "utf8"
  );
  const blockedByActiveLock = await runDreamCycle(memoryRoot, {
    force: true,
    staleLockMs: 60_000,
    now: () => baseNow
  });
  const activeLockPreserved = JSON.parse(fs.readFileSync(lockPath, "utf8")).token === activeForeignToken;

  // 写入已过期的坏死锁，验证原子接管且仅持匹配 token 才允许释放
  const staleToken = "eval-stale-lock-token";
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999999,
      token: staleToken,
      startedAt: new Date(baseNow - 300_000).toISOString(),
      startedMs: baseNow - 300_000
    }),
    "utf8"
  );
  const preGate = checkDreamGates(memoryRoot, { force: true, staleLockMs: 60_000, now: () => baseNow });

  let takenOverToken = "";
  const cleanTakeover = await runDreamCycle(memoryRoot, {
    force: true,
    staleLockMs: 60_000,
    now: () => baseNow,
    consolidateModel: async () => {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      takenOverToken = String(current.token ?? "");
      return { actions: 0 };
    }
  });
  const cleanReleaseDeletedLock = !fs.existsSync(lockPath);

  // 若周期执行期间锁被其他并发持有者替换，release() 必须因 token 不匹配而拒绝误删
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999999,
      token: staleToken,
      startedAt: new Date(baseNow - 300_000).toISOString(),
      startedMs: baseNow - 300_000
    }),
    "utf8"
  );
  const newerHolderToken = "eval-newer-holder-token";
  await runDreamCycle(memoryRoot, {
    force: true,
    staleLockMs: 60_000,
    now: () => baseNow + 1000,
    consolidateModel: async () => {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: newerHolderToken,
          startedAt: new Date(baseNow + 2000).toISOString(),
          startedMs: baseNow + 2000
        }),
        "utf8"
      );
      return { actions: 0 };
    }
  });
  const foreignTokenNotDeletedOnRelease =
    fs.existsSync(lockPath) && JSON.parse(fs.readFileSync(lockPath, "utf8")).token === newerHolderToken;

  const checks = [
    makeCheck(
      "notes-exceed-200-cap-and-recall-top3",
      status.totalMemories === 220 && capGuard.reason === "limit_exceeded" && enTop3Ok && zhTop3Ok,
      `total=${status.totalMemories}, capGuard=${capGuard.reason}, enTop3=${enTop3Ok}, zhTop3=${zhTop3Ok}`
    ),
    makeCheck(
      "transcript-secrets-zero-leak",
      allDetectedByProtocol && zeroRawLeakInTranscript,
      `detectedByProtocol=${allDetectedByProtocol}, zeroRawLeak=${zeroRawLeakInTranscript}`
    ),
    makeCheck(
      "dream-active-lock-protected",
      blockedByActiveLock.ran === false && blockedByActiveLock.skippedReason === "dream_locked" && activeLockPreserved,
      `ran=${blockedByActiveLock.ran}, reason=${blockedByActiveLock.skippedReason}, preserved=${activeLockPreserved}`
    ),
    makeCheck(
      "dream-stale-lock-atomic-takeover",
      preGate.staleLock === true &&
        cleanTakeover.ran === true &&
        Boolean(takenOverToken) &&
        takenOverToken !== staleToken &&
        cleanReleaseDeletedLock,
      `stale=${preGate.staleLock}, ran=${cleanTakeover.ran}, tookNewToken=${Boolean(takenOverToken) && takenOverToken !== staleToken}, cleaned=${cleanReleaseDeletedLock}`
    ),
    makeCheck(
      "dream-lock-token-release-protection",
      foreignTokenNotDeletedOnRelease,
      `newerHolderPreserved=${foreignTokenNotDeletedOnRelease}`
    )
  ];

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return {
    stats: computeBinaryStats({ tp: passed, fp: 0, fn: failed, tn: 0, caseCount: checks.length, passed, failed }),
    metrics: {
      totalMemories: status.totalMemories,
      limitCap: MEMORY_LIMITS.MAX_MEMORY_FILES,
      enTop1Path: enSearch[0]?.path ?? null,
      zhTop1Path: zhSearch[0]?.path ?? null,
      secretClassesTested: secretSamples.length
    },
    checks
  };
}
