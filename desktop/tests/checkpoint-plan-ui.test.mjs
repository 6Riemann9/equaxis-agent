import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { countFileLines } from "../../scripts/check-file-size.mjs";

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
              'export { CheckpointTimelineBar, executeCheckpointRestore } from "./src/renderer/components/CheckpointTimelineBar.tsx";',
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
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        }),
        build({
          entryPoints: {
            "native-client": path.join(desktopRoot, "src", "main", "native-client.ts"),
            "checkpoint-ops": path.join(desktopRoot, "src", "main", "desktop-runtime", "checkpoint-ops.ts"),
            "workspace-auth": path.join(desktopRoot, "src", "main", "desktop-runtime", "workspace-auth.ts")
          },
          outdir: mainOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, nativeClientMod, checkpointOpsMod, workspaceAuthMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "native-client.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "checkpoint-ops.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "workspace-auth.mjs")).href)
      ]);
      return { uiMod, nativeClientMod, checkpointOpsMod, workspaceAuthMod };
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
              : req.method === "checkpoint.restore"
                ? { ok: true, id: req.params.id, commit: "abc", dryRun: Boolean(req.params.dryRun), restoredFiles: [], deletedFiles: [], restoredCount: 0, deletedCount: 0, skippedLargeFiles: 0, shadowDir: ".pi/s.git", elapsedMs: 1 }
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
  t.after(() => fs.rmSync(tmpState, { recursive: true, force: true }));
  const auth = new WorkspaceAuthManager({
    defaultCwd: repoRoot,
    projectsFile: path.join(tmpState, "projects.json"),
    scratchSessionsDir: path.join(tmpState, "scratch")
  });
  auth.authorizeWorkspace(repoRoot);
  const ctx = { repoRoot, nativeClient: client, workspaceAuth: auth };

  const okList = await checkpointListOperation(ctx, { cwd: repoRoot, limit: 5 });
  assert.equal(okList.checkpoints[0]?.id, "chk_ops_1");
  const okDiff = await checkpointDiffOperation(ctx, { cwd: repoRoot, from: "chk_ops_1" });
  assert.equal(okDiff.from, "chk_ops_1");
  const okRestore = await checkpointRestoreOperation(ctx, { cwd: repoRoot, id: "chk_ops_1", dryRun: true });
  assert.equal(okRestore.ok, true);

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

test("新增与改动源码文件行数均严格符合架构与基线门禁", () => {
  assert.ok(readLines("desktop/src/renderer/components/ChangesPane.tsx") <= 1162);
  assert.ok(readLines("desktop/src/main/native-client.ts") <= 800);
  assert.ok(readLines("src/model-slots.mjs") <= 800);
  assert.ok(readLines("src/checkpoint-manager.mjs") < 350);
  assert.ok(readLines("desktop/src/renderer/components/CheckpointTimelineBar.tsx") < 260);
  assert.ok(readLines("desktop/src/main/desktop-runtime/checkpoint-ops.ts") < 180);
});
