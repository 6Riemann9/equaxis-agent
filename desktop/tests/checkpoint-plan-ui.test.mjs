import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-chk-plan-ui-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { countFileLines } from "../../scripts/check-file-size.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

// Windows 下临时编译目录必须建在 desktop/node_modules/.cache/ 下，严禁使用 os.tmpdir()
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-checkpoint-plan-ui-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理测试临时缓存目录失败时静默忽略
  }
});

function readLines(relPathFromRepo) {
  return countFileLines(fs.readFileSync(path.join(repoRoot, relPathFromRepo), "utf8"));
}

let compiledPromise = null;
async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const uiOutDir = path.join(cacheDir, "ui");
      const mainOutDir = path.join(cacheDir, "main");
      fs.mkdirSync(uiOutDir, { recursive: true });
      fs.mkdirSync(mainOutDir, { recursive: true });

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
            args.namespace === "zustand-wrapper"
              ? { path: "zustand", external: true }
              : { path: "zustand", namespace: "zustand-wrapper" }
          );
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => typeof fn !== "function"
                ? (inner) => create(inner)
                : realCreate((set, get, api) => {
                    api.getInitialState = () => api.getState();
                    return fn(set, get, api);
                  });
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export { CheckpointTimelineBar, executeCheckpointRestore, previewCheckpointRestoreImpact } from "./src/renderer/components/CheckpointTimelineBar.tsx";',
              'export { CheckpointRestoreDialog } from "./src/renderer/components/changes/CheckpointRestoreDialog.tsx";',
              'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
              'export { PlanConfirmationCard } from "./src/renderer/components/PlanConfirmationCard.tsx";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { CHECKPOINT_RPC_METHODS } from "./src/shared/rpc/domains/git.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: path.join(uiOutDir, "bundle.mjs"),
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        }),
        build({
          entryPoints: {
            "native-client": path.join(desktopRoot, "src", "main", "native-client.ts"),
            "checkpoint-ops": path.join(desktopRoot, "src", "main", "desktop-runtime", "checkpoint-ops.ts"),
            "workspace-auth": path.join(desktopRoot, "src", "main", "desktop-runtime", "workspace-auth.ts"),
            "desktop-runtime": path.join(desktopRoot, "src", "main", "desktop-runtime.ts")
          },
          outdir: mainOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, nativeClientMod, checkpointOpsMod, workspaceAuthMod, desktopRuntimeMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "native-client.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "checkpoint-ops.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "workspace-auth.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "desktop-runtime.mjs")).href)
      ]);
      return { uiMod, nativeClientMod, checkpointOpsMod, workspaceAuthMod, desktopRuntimeMod };
    })();
  }
  return await compiledPromise;
}

test("CheckpointTimelineBar SSR 渲染空态、时间线胶囊与选中详情动作按钮", async () => {
  const { uiMod } = await loadModules();
  const { CheckpointTimelineBar, ChangesPane, useDesktopStore, CHECKPOINT_RPC_METHODS } = uiMod;

  assert.deepEqual([...CHECKPOINT_RPC_METHODS], ["checkpointList", "checkpointDiff", "checkpointRestore"]);

  useDesktopStore.setState({
    cwd: "D:\\repo",
    locale: "zh",
    activeSessionId: "sess-cp-1",
    gitStatus: { isRepo: true, branch: "main", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [], elapsedMs: 1 },
    gitDiff: { cwd: "D:\\repo", files: [], added: 0, removed: 0, elapsedMs: 1 },
    reviewComments: []
  });

  const emptyHtml = renderToStaticMarkup(React.createElement(CheckpointTimelineBar, { initialCheckpoints: [] }));
  assert.ok(emptyHtml.includes('data-testid="checkpoint-timeline-bar"'));
  assert.ok(emptyHtml.includes("暂无影子快照"));

  const sampleCheckpoint = {
    id: "chk_100_abc",
    commit: "deadbeef",
    label: "before-bash-edit",
    createdAt: "2026-12-06T00:10:00.000Z",
    fileCount: 4,
    changedCount: 2,
    skippedLargeFiles: 0
  };
  const sampleDiff = {
    backend: "shadow-git",
    from: "chk_100_abc",
    to: null,
    files: [{ path: "src/app.ts", status: "modified", added: 3, removed: 1, binary: false }],
    added: 3,
    removed: 1,
    unifiedDiff: "--- a/src/app.ts\n+++ b/src/app.ts\n+const fixed = true;\n",
    truncated: false,
    shadowDir: null,
    elapsedMs: 4
  };

  const activeHtml = renderToStaticMarkup(
    React.createElement(CheckpointTimelineBar, {
      initialCheckpoints: [sampleCheckpoint],
      initialBackend: "shadow-git",
      initialSelectedId: "chk_100_abc",
      initialDiff: sampleDiff
    })
  );
  assert.ok(activeHtml.includes('data-testid="checkpoint-item-chk_100_abc"'));
  assert.ok(activeHtml.includes("before-bash-edit"));
  assert.ok(activeHtml.includes("Shadow Git"));
  assert.ok(activeHtml.includes('data-testid="checkpoint-detail-drawer"'));
  assert.ok(activeHtml.includes('data-testid="checkpoint-restore-code-btn"'));
  assert.ok(activeHtml.includes('data-testid="checkpoint-restore-sync-btn"'));
  assert.ok(activeHtml.includes("仅回滚代码"));
  assert.ok(activeHtml.includes("代码+对话同步回滚"));
  assert.ok(activeHtml.includes('data-testid="checkpoint-diff-preview"'));

  // ChangesPane 已集成 CheckpointTimelineBar
  const changesHtml = renderToStaticMarkup(React.createElement(ChangesPane));
  assert.ok(changesHtml.includes('data-testid="checkpoint-timeline-bar"'));
});

test("executeCheckpointRestore 正确执行「仅回滚代码」与「代码+对话同步回滚」", async () => {
  const { uiMod } = await loadModules();
  const { executeCheckpointRestore, useDesktopStore } = uiMod;

  const t1 = Date.parse("2026-12-06T00:05:00.000Z");
  const tCheckpoint = Date.parse("2026-12-06T00:10:00.000Z");
  const t2 = Date.parse("2026-12-06T00:15:00.000Z");

  useDesktopStore.setState({
    activeSessionId: "sess-sync-1",
    messagesBySession: {
      "sess-sync-1": [
        { id: "m1", role: "user", text: "before checkpoint", timestamp: t1 },
        { id: "m2", role: "assistant", text: "after checkpoint", timestamp: t2 }
      ]
    }
  });

  const calls = [];
  const mockApi = {
    async checkpointRestore(params) {
      calls.push({ kind: "restore", params });
      return {
        ok: true, backend: "shadow-git", id: params.id, commit: "c1", dryRun: false,
        restoredFiles: ["a.ts"], deletedFiles: [], restoredCount: 1, deletedCount: 0,
        skippedLargeFiles: 0, shadowDir: null, elapsedMs: 2
      };
    }
  };
  let refreshed = 0;
  const checkpoint = {
    id: "chk_sync_1", commit: "c1", label: "snap",
    createdAt: new Date(tCheckpoint).toISOString(), fileCount: 1, changedCount: 1, skippedLargeFiles: 0
  };

  await executeCheckpointRestore({
    mode: "code_only",
    cwd: "D:\\repo",
    checkpoint,
    api: mockApi,
    activeSessionId: "sess-sync-1",
    refreshGit: async () => { refreshed += 1; }
  });
  assert.equal(refreshed, 1);
  assert.equal(useDesktopStore.getState().messagesBySession["sess-sync-1"].length, 2);

  await executeCheckpointRestore({
    mode: "code_and_chat",
    cwd: "D:\\repo",
    checkpoint,
    api: mockApi,
    activeSessionId: "sess-sync-1",
    refreshGit: async () => { refreshed += 1; }
  });
  assert.equal(refreshed, 2);
  assert.deepEqual(
    useDesktopStore.getState().messagesBySession["sess-sync-1"].map((m) => m.id),
    ["m1"]
  );
});

test("PlanConfirmationCard 渲染 4 个按钮并保留默认向后兼容", async () => {
  const { uiMod } = await loadModules();
  const { PlanConfirmationCard } = uiMod;

  const noop = () => {};
  const zhHtml = renderToStaticMarkup(
    React.createElement(PlanConfirmationCard, {
      locale: "zh",
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onRefinePlan: noop,
      onExecuteSwarm: noop
    })
  );
  assert.ok(zhHtml.includes("按 Auto 模式执行"));
  assert.ok(zhHtml.includes('data-testid="plan-exec-swarm-btn"'));
  assert.ok(zhHtml.includes("作为 Swarm 并发执行"));
  assert.ok(zhHtml.includes("逐步审批执行"));
  assert.ok(zhHtml.includes("补充修改意见"));

  const enHtml = renderToStaticMarkup(
    React.createElement(PlanConfirmationCard, {
      locale: "en",
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onRefinePlan: noop,
      onExecuteSwarm: noop
    })
  );
  assert.ok(enHtml.includes("Execute as Swarm"));

  // 未传 locale 与 onExecuteSwarm 时保持兼容
  const compatHtml = renderToStaticMarkup(
    React.createElement(PlanConfirmationCard, {
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onRefinePlan: noop
    })
  );
  assert.ok(compatHtml.includes('data-testid="plan-exec-swarm-btn"'));
});

test("NativeClient 转发 checkpoint.* RPC 且 checkpoint-ops 强制校验授权工作区", async (t) => {
  const { nativeClientMod, checkpointOpsMod, workspaceAuthMod } = await loadModules();
  const { NativeClient } = nativeClientMod;
  const { checkpointListOperation, checkpointDiffOperation, checkpointRestoreOperation } = checkpointOpsMod;
  const { WorkspaceAuthManager } = workspaceAuthMod;

  const rpcCalls = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.pid = 31337;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const stdin = new PassThrough();
    stdin.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        rpcCalls.push(req);
        const result =
          req.method === "checkpoint.list"
            ? { checkpoints: [{ id: "chk_ops_1", commit: "abc", label: "ops", createdAt: "2026-12-06T00:00:00Z", fileCount: 1, changedCount: 1, skippedLargeFiles: 0 }], shadowDir: ".pi/s.git", elapsedMs: 1 }
            : req.method === "checkpoint.diff"
              ? { from: req.params.from, to: null, files: [], added: 0, removed: 0, unifiedDiff: "", truncated: false, shadowDir: ".pi/s.git", elapsedMs: 1 }
              : req.method === "checkpoint.restore" || req.method === "checkpoint.restoreVerified"
                ? { ok: true, id: req.params.id, commit: "abc", dryRun: Boolean(req.params.dryRun), previewHash: "shadow-v1:" + "a".repeat(64), restoredFiles: [], deletedFiles: [], restoredCount: 0, deletedCount: 0, skippedLargeFiles: 0, shadowDir: ".pi/s.git", elapsedMs: 1 }
                : { method: req.method, params: req.params };
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        });
      }
    });
    child.stdin = stdin;
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(repoRoot, "package.json"),
    spawnImpl: fakeSpawn
  });
  t.after(async () => await client.dispose());

  await client.checkpointSnapshot({ cwd: repoRoot, label: "s1" });
  await client.checkpointList({ cwd: repoRoot, limit: 5 });
  await client.checkpointDiff({ cwd: repoRoot, from: "chk_1" });
  await client.checkpointRestore({ cwd: repoRoot, id: "chk_1", dryRun: true });
  assert.deepEqual(
    rpcCalls.map((c) => c.method),
    ["checkpoint.snapshot", "checkpoint.list", "checkpoint.diff", "checkpoint.restore"]
  );

  // 未授权工作区必须被 checkpoint-ops 拒绝，授权工作区可顺利桥接
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cp-auth-"));
  const tmpWs = path.join(tmpState, "ws");
  fs.mkdirSync(tmpWs, { recursive: true });
  t.after(() => fs.rmSync(tmpState, { recursive: true, force: true }));
  const auth = new WorkspaceAuthManager({
    defaultCwd: tmpWs,
    projectsFile: path.join(tmpState, "projects.json"),
    scratchSessionsDir: path.join(tmpState, "scratch")
  });
  auth.authorizeWorkspace(tmpWs);
  const ctx = { repoRoot, nativeClient: client, workspaceAuth: auth };

  const okList = await checkpointListOperation(ctx, { cwd: tmpWs, limit: 5 });
  assert.equal(okList.checkpoints[0]?.id, "chk_ops_1");
  const okDiff = await checkpointDiffOperation(ctx, { cwd: tmpWs, from: "chk_ops_1" });
  assert.equal(okDiff.from, "chk_ops_1");
  const okRestore = await checkpointRestoreOperation(ctx, { cwd: tmpWs, id: "chk_ops_1", dryRun: true });
  assert.equal(okRestore.ok, true);
  assert.match(okRestore.previewHash, /^shadow-v1:[a-f0-9]{64}$/);
  await checkpointRestoreOperation(ctx, { cwd: tmpWs, id: "chk_ops_1", dryRun: false, previewHash: okRestore.previewHash });
  assert.equal(rpcCalls.at(-1).method, "checkpoint.restoreVerified");
  assert.equal(rpcCalls.at(-1).params.previewHash, okRestore.previewHash);

  await assert.rejects(
    () => checkpointListOperation(ctx, { cwd: os.tmpdir() }),
    /Unauthorized workspace/
  );
  await assert.rejects(
    () => checkpointDiffOperation(ctx, { cwd: os.tmpdir(), from: "chk_1" }),
    /Unauthorized workspace/
  );
  await assert.rejects(
    () => checkpointRestoreOperation(ctx, { cwd: os.tmpdir(), id: "chk_1" }),
    /Unauthorized workspace/
  );
});

test("previewCheckpointRestoreImpact 前置必触发 dryRun: true 且 CheckpointRestoreDialog SSR 展示影响摘要", async () => {
  const { uiMod } = await loadModules();
  const { CheckpointTimelineBar, CheckpointRestoreDialog, previewCheckpointRestoreImpact, useDesktopStore } = uiMod;

  const t1 = Date.parse("2026-12-06T00:05:00.000Z");
  const tCheckpoint = Date.parse("2026-12-06T00:10:00.000Z");
  const t2 = Date.parse("2026-12-06T00:15:00.000Z");

  const dryRunCalls = [];
  const sampleCheckpoint = {
    id: "chk_dry_preview_1",
    commit: "cafebabe",
    label: "before-refactor",
    createdAt: new Date(tCheckpoint).toISOString(),
    fileCount: 3,
    changedCount: 2,
    skippedLargeFiles: 0
  };
  const sessionMessages = [
    { id: "m1", role: "user", text: "Turn 1 user", timestamp: t1 },
    { id: "m2", role: "assistant", text: "Turn 1 assistant", timestamp: t1 + 1000 },
    { id: "m3", role: "user", text: "Turn 2 user (after checkpoint)", timestamp: t2 },
    { id: "m4", role: "assistant", text: "Turn 2 assistant (after checkpoint)", timestamp: t2 + 1000 }
  ];

  const preview = await previewCheckpointRestoreImpact({
    mode: "code_and_chat",
    cwd: "D:\\repo",
    checkpoint: sampleCheckpoint,
    sessionMessages,
    api: {
      async checkpointRestore(params) {
        dryRunCalls.push(params);
        return {
          ok: true,
          backend: "shadow-git",
          id: params.id,
          commit: "cafebabe",
          dryRun: Boolean(params.dryRun),
          restoredFiles: ["src/index.ts", "src/utils.ts"],
          deletedFiles: ["src/new-temp.ts"],
          restoredCount: 2,
          deletedCount: 1,
          skippedLargeFiles: 0,
          shadowDir: null,
          elapsedMs: 3
        };
      }
    }
  });

  assert.equal(dryRunCalls.length, 1);
  assert.equal(dryRunCalls[0].dryRun, true, "实操前必须先触发一次 dryRun: true");
  assert.equal(preview.removedTurnsCount, 1);
  assert.equal(preview.removedMessagesCount, 2);
  assert.deepEqual(preview.dryRunResult.restoredFiles, ["src/index.ts", "src/utils.ts"]);
  assert.deepEqual(preview.dryRunResult.deletedFiles, ["src/new-temp.ts"]);

  useDesktopStore.setState({ cwd: "D:\\repo", locale: "zh", activeSessionId: "sess-dry-1" });
  const dialogHtml = renderToStaticMarkup(
    React.createElement(CheckpointRestoreDialog, {
      preview,
      isZh: true,
      restoring: false,
      onCancel: () => {},
      onConfirm: () => {}
    })
  );
  assert.ok(dialogHtml.includes('data-testid="checkpoint-restore-confirm-dialog"'));
  assert.ok(dialogHtml.includes('data-testid="checkpoint-preview-restored-files"'));
  assert.ok(dialogHtml.includes("src/index.ts"));
  assert.ok(dialogHtml.includes('data-testid="checkpoint-preview-deleted-files"'));
  assert.ok(dialogHtml.includes("src/new-temp.ts"));
  assert.ok(dialogHtml.includes('data-testid="checkpoint-preview-chat-turns"'));
  assert.ok(dialogHtml.includes("1 轮对话"));
  assert.ok(dialogHtml.includes('data-testid="checkpoint-confirm-cancel-btn"'));
  assert.ok(dialogHtml.includes('data-testid="checkpoint-confirm-execute-btn"'));

  const timelineWithDialogHtml = renderToStaticMarkup(
    React.createElement(CheckpointTimelineBar, {
      initialCheckpoints: [sampleCheckpoint],
      initialSelectedId: sampleCheckpoint.id,
      initialPendingPreview: preview
    })
  );
  assert.ok(timelineWithDialogHtml.includes('data-testid="checkpoint-restore-confirm-dialog"'));
});

test("兼容模式通过桌面预览和真实文件校验保留项，阻止使用过期预览", async (t) => {
  const { uiMod, checkpointOpsMod, workspaceAuthMod } = await loadModules();
  const { createTurnCheckpoint } = await import("../../src/checkpoint-manager.mjs");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-checkpoint-retain-"));
  const cwd = path.join(base, "ws");
  fs.mkdirSync(cwd);
  const previous = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(base, "home");
  t.after(() => {
    if (previous === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const workspaceAuth = new workspaceAuthMod.WorkspaceAuthManager({
    defaultCwd: cwd, projectsFile: path.join(base, "projects.json"), scratchSessionsDir: path.join(base, "scratch")
  });
  workspaceAuth.authorizeWorkspace(cwd);
  const api = { checkpointRestore: (params) => checkpointOpsMod.checkpointRestoreOperation({ workspaceAuth, repoRoot }, params) };
  const note = path.join(cwd, "personal.txt");
  const tracked = path.join(cwd, "app.js");
  fs.writeFileSync(tracked, "before");
  const checkpoint = await createTurnCheckpoint({ cwd, files: [note, tracked] }, { forceFallback: true });
  fs.writeFileSync(note, "mine");
  fs.writeFileSync(tracked, "first change");
  const options = { mode: "code_only", api, cwd, checkpoint };
  const preview = await uiMod.previewCheckpointRestoreImpact(options);
  const html = renderToStaticMarkup(React.createElement(uiMod.CheckpointRestoreDialog, {
    preview, locale: "zh", restoring: false, onCancel() {}, onConfirm() {}
  }));
  assert.match(html, /data-testid="checkpoint-preview-retained-files"/);
  assert.match(html, /personal\.txt/);
  assert.deepEqual(preview.dryRunResult.deletedFiles, []);
  fs.writeFileSync(tracked, "edited while dialog open");
  await assert.rejects(uiMod.executeCheckpointRestore({
    ...options, previewHash: preview.dryRunResult.previewHash, refreshGit() { assert.fail("stale restore"); }
  }), /CHECKPOINT_PREVIEW_CHANGED/);
  assert.equal(fs.readFileSync(tracked, "utf8"), "edited while dialog open");
  assert.equal(fs.readFileSync(note, "utf8"), "mine");
});

test("端到端 Code+Chat 同步回滚持久化与 sessionFork：执行回滚后重启重载，消息与代码精确停留在目标检查点", async (t) => {
  const { uiMod, desktopRuntimeMod } = await loadModules();
  const { DesktopRuntime } = desktopRuntimeMod;
  const { executeCheckpointRestore, previewCheckpointRestoreImpact, useDesktopStore } = uiMod;
  const checkpointMgr = await import(pathToFileURL(path.join(repoRoot, "src", "checkpoint-manager.mjs")).href);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-w3-e2e-rewind-"));
  const repoDir = path.join(tmpRoot, "repo");
  const stateDir1 = path.join(tmpRoot, "state-1");
  const stateDir2 = path.join(tmpRoot, "state-2");
  const piHome = path.join(tmpRoot, "pi-home");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir1, { recursive: true });
  fs.mkdirSync(stateDir2, { recursive: true });
  fs.mkdirSync(path.join(piHome, ".pi", "agent", "sessions"), { recursive: true });

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(piHome, ".pi", "agent");

  const makeRuntime = (stateDir) =>
    new DesktopRuntime({
      desktopRoot,
      repoRoot,
      defaultCwd: repoDir,
      uiStateFile: path.join(stateDir, "ui-state.json"),
      schedulesFile: path.join(stateDir, "schedules.json"),
      connectorPoliciesFile: path.join(stateDir, "connector-policies.json"),
      settingsFile: path.join(stateDir, "settings.json"),
      mcpServersFile: path.join(stateDir, "mcp-servers.json"),
      userSkillsDir: path.join(stateDir, "skills"),
      projectsFile: path.join(stateDir, "projects.json"),
      scratchSessionsDir: path.join(stateDir, "scratch-sessions"),
      sessionIndexDbPath: path.join(stateDir, "session-index.sqlite"),
      piAgentHomeDir: piHome,
      autoStartScheduleRunner: false,
      autoStartSessionIndexWatcher: false
    });

  let runtime1 = makeRuntime(stateDir1);
  let runtime2 = null;

  t.after(async () => {
    try {
      await runtime1?.dispose();
    } catch {
      // catch-ok: 测试清理阶段容错销毁 runtime1
    }
    try {
      await runtime2?.dispose();
    } catch {
      // catch-ok: 测试清理阶段容错销毁 runtime2
    }
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: Windows 测试目录清理最佳努力容错
    }
  });

  // 1) 初始化真实 Git 工作区并提交基线代码
  execFileSync("git", ["init"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@equaxis.local"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "chore: initial baseline"], { cwd: repoDir, windowsHide: true });

  // 第 2 轮已改版文件并打下目标快照
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const version = 2;\n", "utf8");
  const tTurn1 = Date.now() - 25_000;
  const tTurn2 = Date.now() - 15_000;
  const cpTurn2 = await checkpointMgr.createTurnCheckpoint(
    { cwd: repoDir, label: "after-turn-2" },
    { repoRoot, nativeClient: runtime1.nativeClient }
  );
  const cpMs = Date.parse(cpTurn2.createdAt);
  const tTurn3 = Math.max(Date.now(), cpMs + 4_000);

  // 2) 创建真实 Pi 会话 .jsonl（含检查点前 2 轮对话 + 检查点后第 3 轮对话）
  const created = await runtime1.invokeRpc("sessionsCreate", { cwd: repoDir });
  const sessionId = created.session.id;
  const sessionPath = created.session.path;
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(
    sessionPath,
    [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date(tTurn1 - 1000).toISOString(), cwd: repoDir }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: new Date(tTurn1).toISOString(), message: { role: "user", content: [{ type: "text", text: "Turn 1 baseline" }], timestamp: tTurn1 } }),
      JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: new Date(tTurn1 + 500).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Turn 1 done (v1)" }], provider: "mock", model: "m1", stopReason: "stop", timestamp: tTurn1 + 500 } }),
      JSON.stringify({ type: "message", id: "u2", parentId: "a1", timestamp: new Date(tTurn2).toISOString(), message: { role: "user", content: [{ type: "text", text: "Turn 2 checkpoint target" }], timestamp: tTurn2 } }),
      JSON.stringify({ type: "message", id: "a2", parentId: "u2", timestamp: new Date(tTurn2 + 500).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Turn 2 kept at checkpoint (v2)" }], provider: "mock", model: "m1", stopReason: "stop", timestamp: tTurn2 + 500 } }),
      JSON.stringify({ type: "message", id: "u3", parentId: "a2", timestamp: new Date(tTurn3).toISOString(), message: { role: "user", content: [{ type: "text", text: "Turn 3 must vanish forever" }], timestamp: tTurn3 } }),
      JSON.stringify({ type: "message", id: "a3", parentId: "u3", timestamp: new Date(tTurn3 + 500).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Turn 3 modified code to v3" }], provider: "mock", model: "m1", stopReason: "stop", timestamp: tTurn3 + 500 } })
    ].join("\n") + "\n",
    "utf8"
  );

  // 第 3 轮修改已有文件并写入未跟踪新增文件
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const version = 3;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "turn3-extra.ts"), "export const addedInTurn3 = true;\n", "utf8");

  const initialRead = await runtime1.invokeRpc("sessionsRead", { sessionPath });
  assert.equal(initialRead.messages.length, 6);

  useDesktopStore.setState({
    cwd: repoDir,
    activeSessionId: sessionId,
    activeSessionPath: sessionPath,
    sessions: [initialRead.session],
    messagesBySession: { [sessionId]: initialRead.messages },
    messageWindowBySession: {
      [sessionId]: {
        windowStart: 99,
        totalMessages: 105,
        hasMoreBefore: true,
        hasMoreAfter: false
      }
    }
  });

  // 3) 通过 RPC 桥梁触发前置 dryRun 预览与真实 Code+Chat 同步回滚
  const rpcTrace = [];
  const rpcBridgeApi = {
    async checkpointRestore(params) {
      rpcTrace.push({ method: "checkpointRestore", dryRun: Boolean(params.dryRun) });
      return await runtime1.invokeRpc("checkpointRestore", params);
    },
    async sessionRewind(params) {
      rpcTrace.push({ method: "sessionRewind", checkpointId: params.checkpointId });
      return await runtime1.invokeRpc("sessionRewind", params);
    }
  };

  const listedCps = await runtime1.invokeRpc("checkpointList", { cwd: repoDir, limit: 10 });
  const targetCp = listedCps.checkpoints.find((c) => c.id === cpTurn2.id);
  assert.ok(targetCp, "DesktopRuntime 必须能列出目标检查点");

  const preview = await previewCheckpointRestoreImpact({
    mode: "code_and_chat",
    cwd: repoDir,
    checkpoint: targetCp,
    api: rpcBridgeApi,
    sessionMessages: initialRead.messages
  });
  assert.equal(preview.dryRunResult.dryRun, true);
  assert.ok(preview.dryRunResult.restoredFiles.includes("app.ts"));
  assert.ok(preview.dryRunResult.deletedFiles.includes("turn3-extra.ts"));
  assert.equal(preview.removedTurnsCount, 1);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const version = 3;\n", "dryRun 不应改变工作区文件");

  await executeCheckpointRestore({
    mode: "code_and_chat",
    cwd: repoDir,
    checkpoint: targetCp,
    api: rpcBridgeApi,
    activeSessionId: sessionId,
    activeSessionPath: sessionPath,
    refreshGit: async () => {},
    refreshFileTree: async () => {}
  });

  assert.deepEqual(
    rpcTrace.map((x) => `${x.method}${x.dryRun !== undefined ? `:${x.dryRun}` : ""}`),
    ["checkpointRestore:true", "checkpointRestore:false", "sessionRewind"]
  );

  // 验证代码文件与新增文件已被真实回滚，并生成 .bak 备份
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const version = 2;\n");
  assert.equal(fs.existsSync(path.join(repoDir, "turn3-extra.ts")), false);
  const bakFiles = fs
    .readdirSync(path.dirname(sessionPath))
    .filter((f) => f.startsWith(path.basename(sessionPath)) && f.endsWith(".bak"));
  assert.ok(bakFiles.length >= 1, "应生成以 .bak 结尾的会话回滚备份文件");

  // 验证渲染层 Store 与分页窗口已被接缝重置
  const storeAfterRewind = useDesktopStore.getState();
  assert.equal(storeAfterRewind.messagesBySession[sessionId].length, 4);
  assert.equal(storeAfterRewind.messageWindowBySession[sessionId].windowStart, 0);
  assert.equal(storeAfterRewind.messageWindowBySession[sessionId].hasMoreBefore, false);

  // 4) 彻底销毁 runtime1 并创建全新 runtime2（模拟应用重启），确认磁盘重读不会复活第 3 轮消息
  await runtime1.dispose();
  runtime1 = null;
  runtime2 = makeRuntime(stateDir2);

  const reloadedAfterRestart = await runtime2.invokeRpc("sessionsRead", { sessionPath });
  assert.equal(reloadedAfterRestart.messages.length, 4);
  assert.deepEqual(
    reloadedAfterRestart.messages.map((m) => m.text),
    [
      "Turn 1 baseline",
      "Turn 1 done (v1)",
      "Turn 2 checkpoint target",
      "Turn 2 kept at checkpoint (v2)"
    ]
  );
  assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const version = 2;\n");

  // 5) sessionFork 从第 1 轮分叉出独立新会话，且父会话完好无损
  const forked = await runtime2.invokeRpc("sessionFork", {
    sessionId,
    sessionPath,
    upToMessageId: "a1",
    name: "Turn 1 Experiment"
  });
  assert.equal(forked.ok, true);
  assert.notEqual(forked.session.id, sessionId);
  assert.notEqual(forked.session.path, sessionPath);
  assert.equal(forked.session.name, "Turn 1 Experiment");
  assert.equal(forked.detail.messages.length, 2);
  assert.equal(forked.detail.messages[1].text, "Turn 1 done (v1)");
  const forkedParsed = JSON.parse(fs.readFileSync(forked.session.path, "utf8").split(/\r?\n/)[0]);
  assert.equal(forkedParsed.parentSession, path.resolve(sessionPath));

  const parentStillIntact = await runtime2.invokeRpc("sessionsRead", { sessionPath });
  assert.equal(parentStillIntact.messages.length, 4);
});

test("新增与改动源码文件行数均严格符合架构与基线门禁", () => {
  assert.ok(readLines("desktop/src/renderer/components/ChangesPane.tsx") <= 1162);
  assert.ok(readLines("desktop/src/main/native-client.ts") <= 800);
  assert.ok(readLines("src/model-slots.mjs") <= 800);
  assert.ok(readLines("src/checkpoint-manager.mjs") < 350);
  assert.ok(readLines("desktop/src/renderer/components/CheckpointTimelineBar.tsx") < 260);
  assert.ok(readLines("desktop/src/main/desktop-runtime/checkpoint-ops.ts") < 180);
});
