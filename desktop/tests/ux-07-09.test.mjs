import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-ux-07-09-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理临时测试缓存目录失败时静默忽略
  }
});

let bundlePromise = null;
async function loadBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "ux-07-09-bundle.mjs");
      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") {
                  return (inner) => create(inner);
                }
                return realCreate((set, get, api) => {
                  api.getInitialState = () => api.getState();
                  return fn(set, get, api);
                });
              };
            `,
            loader: "js"
          }));
        }
      };

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { commitSessionCacheUpdate } from "./src/renderer/store/slices/session-cache-helpers.ts";',
            'export { ComposerBox } from "./src/renderer/components/ComposerBox.tsx";',
            'export { ComposerQueueDock } from "./src/renderer/components/composer/ComposerQueueDock.tsx";',
            'export { ComposerAttachmentStrip } from "./src/renderer/components/composer/ComposerAttachments.tsx";',
            'export { ChangesPane } from "./src/renderer/components/ChangesPane.tsx";',
            'export { submitComposerFromBox, readSessionReviewComments } from "./src/renderer/components/composer/composer-submit.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "react-markdown",
          "remark-gfm",
          "shiki",
          "@tanstack/react-virtual"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

function makeSession(id, cwd, overrides = {}) {
  return {
    id,
    path: `${cwd}/${id}.jsonl`,
    cwd,
    name: `Session ${id}`,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    messageCount: 1,
    firstMessage: `Hello ${id}`,
    isRunning: false,
    permissionMode: "default",
    ...overrides
  };
}

function createMockApi(sessionsById, hooks = {}) {
  return {
    isElectron: false,
    platform: "win32",
    sessionsRead: async ({ sessionPath }) => {
      const match = Object.values(sessionsById).find((s) => s.path === sessionPath);
      const id = match?.id ?? "unknown";
      return {
        session: match ?? makeSession(id, repoRoot),
        messages: [{ id: `${id}-m1`, role: "user", text: `hi ${id}`, timestamp: 1 }]
      };
    },
    sessionsCreate: async ({ cwd, permissionMode }) => {
      const created = makeSession(`created-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, cwd, {
        permissionMode: permissionMode ?? "default",
        messageCount: 0,
        firstMessage: ""
      });
      sessionsById[created.id] = created;
      return { session: created, messages: [] };
    },
    sessionsDelete: async ({ sessionIds }) => ({ ok: true, deletedIds: sessionIds, errors: [] }),
    sessionMetaUpdate: async ({ sessionId, patch }) => ({ [sessionId]: patch }),
    projectsList: async () => [],
    projectConfigGet: async () => null,
    modelsList: async () => [],
    commandsList: async () => [],
    previewState: async () => null,
    gitStatus: async () => ({ isRepo: false, branch: "", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [], elapsedMs: 0 }),
    gitDiff: async () => ({ cwd: "", files: [], added: 0, removed: 0, elapsedMs: 0 }),
    gitWorktrees: async () => [],
    fsTree: async () => [],
    approvalsList: async () => [],
    sessionApprovalRulesList: async () => [],
    scheduledList: async () => [],
    harnessSnapshot: async () => null,
    memoryStats: async () => null,
    memoryGraph: async () => null,
    companionOverview: async () => null,
    backgroundTasksSnapshot: async () => null,
    setPermissionMode: async ({ mode }) => ({ ok: true, mode }),
    agentSend: hooks.agentSend ?? (async () => ({ accepted: true, disposition: "started" }))
  };
}

test("UX-07 (#244): inline review comments strictly isolate by sessionId across switch, create, split, rollback, delete and LRU eviction", async (t) => {
  const {
    useDesktopStore,
    commitSessionCacheUpdate,
    ComposerBox,
    ChangesPane,
    submitComposerFromBox,
    readSessionReviewComments
  } = await loadBundle();

  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;
  const projectA = path.join(repoRoot, "proj-ux07-a");
  const projectB = path.join(repoRoot, "proj-ux07-b");
  const sA = makeSession("ux07-a", projectA);
  const sB = makeSession("ux07-b", projectA);
  const sOtherProj = makeSession("ux07-other", projectB);
  const sessionsMap = { [sA.id]: sA, [sB.id]: sB, [sOtherProj.id]: sOtherProj };

  const sentPayloads = [];
  let rejectNextSend = false;
  globalThis.window = {
    equaxis: createMockApi(sessionsMap, {
      agentSend: async (payload) => {
        sentPayloads.push(payload);
        if (rejectNextSend) {
          rejectNextSend = false;
          return { accepted: false, disposition: "rejected_for_test" };
        }
        return { accepted: true, disposition: "started" };
      }
    })
  };

  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopStore.setState(prevState, true);
  });

  useDesktopStore.setState({
    locale: "zh",
    cwd: projectA,
    activeSessionCwd: projectA,
    registeredProjects: [
      { id: "pa", path: projectA, name: "A", exists: true },
      { id: "pb", path: projectB, name: "B", exists: true }
    ],
    sessions: [sA, sB, sOtherProj],
    activeSessionId: sA.id,
    activeSessionPath: sA.path,
    messagesBySession: {
      [sA.id]: [{ id: "ma1", role: "user", text: "msg a", timestamp: 1 }],
      [sB.id]: [{ id: "mb1", role: "user", text: "msg b", timestamp: 2 }],
      [sOtherProj.id]: [{ id: "mo1", role: "user", text: "msg o", timestamp: 3 }]
    },
    reviewComments: [],
    reviewCommentsBySession: {},
    composerDraft: "",
    composerDraftsBySession: {},
    composerAttachments: [],
    composerAttachmentsBySession: {},
    gitDiff: { cwd: projectA, files: [], added: 0, removed: 0, elapsedMs: 0 }
  });

  // 1. 会话 A 添加两条批注
  useDesktopStore.getState().addReviewComment({
    filePath: "src/alpha.ts",
    side: "new",
    line: 12,
    body: "comment-only-for-A-1"
  });
  useDesktopStore.getState().addReviewComment({
    filePath: "src/alpha.ts",
    side: "new",
    line: 24,
    body: "comment-only-for-A-2"
  });
  assert.equal(useDesktopStore.getState().reviewComments.length, 2);
  assert.equal(useDesktopStore.getState().reviewCommentsBySession[sA.id]?.length, 2);

  // 2. 同项目切换至会话 B：不得泄漏 A 的任何批注
  await useDesktopStore.getState().selectSession(sB);
  assert.equal(useDesktopStore.getState().activeSessionId, sB.id);
  assert.deepEqual(useDesktopStore.getState().reviewComments, []);
  assert.equal(useDesktopStore.getState().reviewCommentsBySession[sA.id]?.length, 2);

  const composerBHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
  assert.equal(composerBHtml.includes("comment-only-for-A-1"), false);
  const changesBHtml = renderToStaticMarkup(React.createElement(ChangesPane, {}));
  assert.equal(changesBHtml.includes("待发送行内评审"), false);

  // 3. 在 B 中添加 B 专属批注，切回 A 恢复 A 的 2 条且不混入 B
  useDesktopStore.getState().addReviewComment({
    filePath: "src/beta.ts",
    side: "new",
    line: 5,
    body: "comment-only-for-B"
  });
  assert.equal(useDesktopStore.getState().reviewComments.length, 1);

  await useDesktopStore.getState().selectSession(sA);
  assert.equal(useDesktopStore.getState().activeSessionId, sA.id);
  assert.deepEqual(
    useDesktopStore.getState().reviewComments.map((c) => c.body),
    ["comment-only-for-A-1", "comment-only-for-A-2"]
  );

  // 4. 分屏渲染非激活会话 B 的 ComposerBox 与提交，仅读取/消费/回滚 B 自己的批注
  const splitBHtml = renderToStaticMarkup(React.createElement(ComposerBox, { sessionId: sB.id, mode: "code" }));
  assert.ok(splitBHtml.includes("comment-only-for-B"));
  assert.equal(splitBHtml.includes("comment-only-for-A-1"), false);
  assert.deepEqual(
    readSessionReviewComments(useDesktopStore.getState(), sB.id).map((c) => c.body),
    ["comment-only-for-B"]
  );

  // 4a. 对分屏非激活会话 B 发起提交且拒绝回滚时，B 的批注只能回滚到 reviewCommentsBySession[sB]，不能污染激活态 A
  rejectNextSend = true;
  await submitComposerFromBox({
    mode: "code",
    locale: "zh",
    sessionIdProp: sB.id,
    fallbackSessionId: sB.id,
    fallbackMidTurnSendMode: "queue",
    fallbackMessagesCount: 1,
    forceSteer: false,
    getLiveState: () => useDesktopStore.getState(),
    getCurrentPropSessionId: () => sB.id,
    closeMenus: () => {}
  });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].sessionId, sB.id);
  assert.deepEqual(sentPayloads[0].reviewComments?.map((c) => c.body), ["comment-only-for-B"]);
  assert.deepEqual(
    useDesktopStore.getState().reviewComments.map((c) => c.body),
    ["comment-only-for-A-1", "comment-only-for-A-2"],
    "非激活会话 B 回滚不得污染当前激活会话 A 的批注"
  );
  assert.deepEqual(
    useDesktopStore.getState().reviewCommentsBySession[sB.id]?.map((c) => c.body),
    ["comment-only-for-B"]
  );

  // 4b. 非激活会话 B 正常发送后清空 B 自己的批注，不影响 A
  await submitComposerFromBox({
    mode: "code",
    locale: "zh",
    sessionIdProp: sB.id,
    fallbackSessionId: sB.id,
    fallbackMidTurnSendMode: "queue",
    fallbackMessagesCount: 1,
    forceSteer: false,
    getLiveState: () => useDesktopStore.getState(),
    getCurrentPropSessionId: () => sB.id,
    closeMenus: () => {}
  });
  assert.equal(useDesktopStore.getState().reviewCommentsBySession[sB.id], undefined);
  assert.equal(useDesktopStore.getState().reviewComments.length, 2);

  // 5. 同项目新建会话不得继承 A 的批注，且保留 A 在映射中的批注
  const created = await useDesktopStore.getState().createSession({ cwd: projectA, mode: "code" });
  assert.ok(created);
  assert.deepEqual(useDesktopStore.getState().reviewComments, []);
  assert.equal(useDesktopStore.getState().reviewCommentsBySession[sA.id]?.length, 2);

  // 6. 跨项目切换并切回后仍精确隔离；删除会话时清理批注缓存
  await useDesktopStore.getState().selectSession(sA);
  assert.equal(useDesktopStore.getState().reviewComments.length, 2);
  await useDesktopStore.getState().selectSession(sOtherProj);
  assert.deepEqual(useDesktopStore.getState().reviewComments, []);
  await useDesktopStore.getState().selectSession(sA);
  assert.equal(useDesktopStore.getState().reviewComments.length, 2);

  await useDesktopStore.getState().deleteSession(sA.id);
  assert.deepEqual(useDesktopStore.getState().reviewComments, []);
  assert.equal(useDesktopStore.getState().reviewCommentsBySession[sA.id], undefined);

  // 7. LRU 淘汰超过 12 个会话时同步回收 reviewCommentsBySession
  const messagesBySession = {};
  const accessOrder = [];
  for (let i = 0; i < 13; i += 1) {
    const id = i === 0 ? "rc-lru-evict" : `rc-lru-${i}`;
    messagesBySession[id] = [{ id: `m-${i}`, role: "user", text: "x", timestamp: i + 1 }];
    accessOrder.push(id);
  }
  useDesktopStore.setState({
    activeSessionId: "rc-lru-12",
    messagesBySession,
    sessionAccessOrder: accessOrder,
    reviewCommentsBySession: {
      "rc-lru-evict": [{ id: "rc-ev", filePath: "e.ts", side: "new", line: 1, body: "evict", createdAt: 1 }],
      "rc-lru-12": [{ id: "rc-keep", filePath: "k.ts", side: "new", line: 1, body: "keep", createdAt: 1 }]
    }
  });
  const pruned = commitSessionCacheUpdate({
    state: useDesktopStore.getState(),
    sessionId: "rc-lru-12",
    messages: [{ id: "mk", role: "user", text: "keep", timestamp: 99 }],
    touch: true,
    prune: true
  });
  assert.equal(pruned.reviewCommentsBySession?.["rc-lru-evict"], undefined);
  assert.equal(pruned.reviewCommentsBySession?.["rc-lru-12"]?.length, 1);
});

test("UX-08 (#244): unsaved queue item edit drafts persist by (sessionId, itemId) across session switches, block auto-flush while editing, and clean up cleanly", async (t) => {
  const {
    useDesktopStore,
    commitSessionCacheUpdate,
    ComposerBox,
    ComposerQueueDock
  } = await loadBundle();

  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;
  const projectA = path.join(repoRoot, "proj-ux08");
  const sA = makeSession("ux08-a", projectA, { isRunning: true });
  const sB = makeSession("ux08-b", projectA, { isRunning: true });
  const sessionsMap = { [sA.id]: sA, [sB.id]: sB };

  const sentPayloads = [];
  globalThis.window = {
    equaxis: createMockApi(sessionsMap, {
      agentSend: async (payload) => {
        sentPayloads.push(payload);
        return { accepted: true, disposition: "started" };
      }
    })
  };

  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopStore.setState(prevState, true);
  });

  useDesktopStore.setState({
    locale: "zh",
    cwd: projectA,
    activeSessionCwd: projectA,
    sessions: [sA, sB],
    activeSessionId: sA.id,
    activeSessionPath: sA.path,
    streamingSessionIds: [sA.id, sB.id],
    queuedPromptsBySession: {},
    queueHolds: {},
    queueEditDraftsBySession: {},
    approvals: [],
    backgroundTasks: null,
    backgroundTasksStale: false,
    queueRecoveryEnabled: null,
    queueRecoveryFailed: false
  });

  const qA1 = useDesktopStore.getState().enqueuePrompt({ sessionId: sA.id, text: "original A1" });
  const qA2 = useDesktopStore.getState().enqueuePrompt({ sessionId: sA.id, text: "original A2" });
  const qB1 = useDesktopStore.getState().enqueuePrompt({ sessionId: sB.id, text: "original B1" });
  assert.ok(qA1 && qA2 && qB1);

  // 1. 在会话 A 中开始编辑 qA1 并输入未保存内容 -> 自动置位 hold='editing' 且按键 (sessionId, itemId) 存储
  useDesktopStore.getState().setQueueEditDraft(sA.id, qA1.id, "unsaved draft in A1");
  assert.equal(useDesktopStore.getState().queueHolds[sA.id], "editing");
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id]?.[qA1.id], "unsaved draft in A1");

  // 编辑未保存期间：尝试取消暂停或触发回合结束自动出队均必须拦截
  useDesktopStore.getState().setQueueHold(sA.id, null);
  assert.equal(useDesktopStore.getState().queueHolds[sA.id], "editing", "编辑未保存前不得解除暂停");
  useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: sA.id });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sentPayloads.length, 0, "编辑中即使后端回合结束也不得自动发出原队列消息");

  // 2. 切走至会话 B -> B 展示自己的队列且不串入 A 的编辑框；A 的草稿与暂停态继续保留
  await useDesktopStore.getState().selectSession(sB);
  assert.equal(useDesktopStore.getState().activeSessionId, sB.id);
  const dockBHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
  assert.ok(dockBHtml.includes("original B1"));
  assert.equal(dockBHtml.includes(`data-testid="queue-edit-input-${qA1.id}"`), false);
  assert.equal(dockBHtml.includes("unsaved draft in A1"), false);
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id]?.[qA1.id], "unsaved draft in A1");
  assert.equal(useDesktopStore.getState().queueHolds[sA.id], "editing");

  // 会话 B 也可独立编辑自己的 qB1 而不干扰 A
  useDesktopStore.getState().setQueueEditDraft(sB.id, qB1.id, "unsaved draft in B1");
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sB.id]?.[qB1.id], "unsaved draft in B1");
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id]?.[qA1.id], "unsaved draft in A1");

  // 3. 切回会话 A -> 立即恢复 qA1 的编辑输入框与未保存草稿、保持 editing 暂停且继续按钮禁用
  await useDesktopStore.getState().selectSession(sA);
  const dockAHtml = renderToStaticMarkup(React.createElement(ComposerBox, {}));
  assert.ok(dockAHtml.includes(`data-testid="queue-edit-input-${qA1.id}"`));
  assert.ok(dockAHtml.includes("unsaved draft in A1"));
  assert.ok(dockAHtml.includes('data-hold="editing"'));
  assert.match(dockAHtml, /data-testid="queue-toggle-pause"[^>]*disabled/);

  // 4. 保存后清理 (sA, qA1) 草稿并允许后续继续发送；取消（放弃）也清理草稿
  useDesktopStore.getState().updateQueuedPrompt(sA.id, qA1.id, "saved text A1");
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id], undefined);
  assert.equal(useDesktopStore.getState().queuedPromptsBySession[sA.id][0].text, "saved text A1");
  assert.equal(useDesktopStore.getState().queueHolds[sA.id], "editing");
  const dockAfterSaveHtml = renderToStaticMarkup(
    React.createElement(ComposerQueueDock, {
      sessionId: sA.id,
      items: useDesktopStore.getState().queuedPromptsBySession[sA.id],
      isRunning: false,
      hold: useDesktopStore.getState().queueHolds[sA.id],
      locale: "zh",
      onHold: (reason) => useDesktopStore.getState().setQueueHold(sA.id, reason),
      onSteer: () => {},
      onUpdate: () => {},
      onRemove: () => {}
    })
  );
  assert.equal(dockAfterSaveHtml.includes(`data-testid="queue-edit-input-${qA1.id}"`), false);

  // 显式取消编辑清理草稿
  useDesktopStore.getState().setQueueEditDraft(sA.id, qA2.id, "temp discardable edit");
  useDesktopStore.getState().clearQueueEditDraft(sA.id, qA2.id);
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id], undefined);
  // 保存/取消完成后可以正常恢复队列发送
  useDesktopStore.getState().setQueueHold(sA.id, null);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].message, "saved text A1");

  // 5. 移除条目 / 清空队列 / 删除会话 / LRU 淘汰均彻底清理草稿
  useDesktopStore.getState().setQueueEditDraft(sA.id, qA2.id, "remove-me");
  useDesktopStore.getState().removeQueuedPrompt(sA.id, qA2.id);
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sA.id], undefined);

  // 验证 deleteSession 清理 sB 的队列编辑草稿
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sB.id]?.[qB1.id], "unsaved draft in B1");
  await useDesktopStore.getState().deleteSession(sB.id);
  assert.equal(useDesktopStore.getState().queueEditDraftsBySession[sB.id], undefined);

  // 验证 LRU 淘汰同步回收 queueEditDraftsBySession
  const messagesBySession = {};
  const accessOrder = [];
  for (let i = 0; i < 13; i += 1) {
    const id = i === 0 ? "qe-lru-evict" : `qe-lru-${i}`;
    messagesBySession[id] = [{ id: `m-${i}`, role: "user", text: "x", timestamp: i + 1 }];
    accessOrder.push(id);
  }
  useDesktopStore.setState({
    activeSessionId: "qe-lru-12",
    messagesBySession,
    sessionAccessOrder: accessOrder,
    queueEditDraftsBySession: {
      "qe-lru-evict": { q1: "evict-draft" },
      "qe-lru-12": { q2: "keep-draft" }
    }
  });
  const pruned = commitSessionCacheUpdate({
    state: useDesktopStore.getState(),
    sessionId: "qe-lru-12",
    messages: [{ id: "mk", role: "user", text: "keep", timestamp: 99 }],
    touch: true,
    prune: true
  });
  assert.equal(pruned.queueEditDraftsBySession?.["qe-lru-evict"], undefined);
  assert.equal(pruned.queueEditDraftsBySession?.["qe-lru-12"]?.q2, "keep-draft");
});

test("UX-09 (#244): bottom queue dock, attachment strip and 14-line composer input stay height-bounded with internal scroll in 1024x680 viewport", async (t) => {
  const { useDesktopStore, ComposerBox } = await loadBundle();
  const prevState = useDesktopStore.getState();
  const prevWindow = globalThis.window;

  globalThis.window = { innerHeight: 680, innerWidth: 1024 };
  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopStore.setState(prevState, true);
  });

  const session = makeSession("ux09-s1", repoRoot, { isRunning: true });
  const fiveQueued = Array.from({ length: 5 }, (_, idx) => ({
    id: `q-${idx + 1}`,
    sessionId: session.id,
    ownerCwd: repoRoot,
    text: `Queued prompt #${idx + 1} with long details`,
    createdAt: idx + 1
  }));
  const eightAttachments = Array.from({ length: 8 }, (_, idx) => ({
    id: `att-${idx + 1}`,
    kind: "file",
    name: `file-${idx + 1}.ts`,
    mimeType: "text/plain",
    size: 512,
    content: `export const n${idx} = ${idx};`
  }));
  const fourteenLines = Array.from({ length: 14 }, (_, idx) => `Line ${idx + 1}: verify bottom controls`).join("\n");

  useDesktopStore.setState({
    locale: "zh",
    cwd: repoRoot,
    sessions: [session],
    activeSessionId: session.id,
    streamingSessionIds: [session.id],
    messagesBySession: { [session.id]: [{ id: "m1", role: "user", text: "hi", timestamp: 1 }] },
    queuedPromptsBySession: { [session.id]: fiveQueued },
    composerDraft: fourteenLines,
    composerAttachments: eightAttachments,
    reviewComments: []
  });

  const html = renderToStaticMarkup(React.createElement(ComposerBox, {}));
  assert.ok(html.includes('data-testid="composer-queue-dock"'));
  assert.ok(html.includes('data-testid="composer-attachment-strip"'));
  assert.ok(html.includes('data-testid="composer-textarea"'));
  assert.ok(html.includes('data-testid="composer-stop-btn"'));
  assert.ok(html.includes('data-testid="composer-queue-btn"'));
  assert.ok(html.includes('data-testid="composer-model-btn"'));
  assert.ok(html.includes('data-testid="composer-perm-btn"'));
  assert.ok(html.includes('data-testid="composer-context-ring"'));

  // 源码约束校验：队列列表、附件条、行内胶囊+输入框均具备有界 max-h + overflow-y-auto，且不截断外层向上弹层
  const queueDockSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "composer", "ComposerQueueDock.tsx"),
    "utf8"
  );
  const attachSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "composer", "ComposerAttachments.tsx"),
    "utf8"
  );
  const composerSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ComposerBox.tsx"),
    "utf8"
  );
  const chatModeSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatModeView.tsx"),
    "utf8"
  );
  const threadPaneSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatThreadPane.tsx"),
    "utf8"
  );

  assert.match(queueDockSrc, /max-h-\[min\(17vh,168px\)\].*overflow-y-auto/);
  assert.match(attachSrc, /max-h-\[min\(11vh,104px\)\].*overflow-y-auto/);
  assert.match(composerSrc, /max-h-\[min\(19vh,220px\)\].*overflow-y-auto/);
  assert.match(composerSrc, /max-h-\[min\(16vh,200px\)\]/);
  assert.match(composerSrc, /window\.innerHeight \* 0\.16/);
  assert.match(chatModeSrc, /min-h-0 flex-1 overflow-y-auto/);
  assert.match(threadPaneSrc, /min-h-0 flex-1 overflow-y-auto/);
});
