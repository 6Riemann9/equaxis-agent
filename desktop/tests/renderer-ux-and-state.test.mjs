import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-renderer-ux-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理测试临时编译缓存目录
  }
});

let bundlePromise = null;
async function loadModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "bundle.mjs");
      const res = await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/lib/sanitize-notice.ts";',
            'export * from "./src/renderer/lib/useFocusTrap.ts";',
            'export * from "./src/renderer/lib/chat-turn-groups.ts";',
            'export { zhMessages, enMessages } from "./src/renderer/lib/locales/index.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        packages: "external",
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

test("Stage 4: sanitizeUserFacingError 剥离 IPC 包装、脱敏凭证并安全截断", async () => {
  const { sanitizeUserFacingError } = await loadModules();

  assert.equal(sanitizeUserFacingError("   "), "Operation failed");
  assert.equal(sanitizeUserFacingError(null, "Fallback msg"), "Fallback msg");

  const leaked = new Error(
    "Error invoking remote method 'equaxis:agentSend': Error: Upstream Bearer tok_secret_123456 failed with sk-abcdef1234567890 &token=xyz999 and ghp_SecretToken12345\n    at Object.run (main.js:10:2)"
  );
  const clean = sanitizeUserFacingError(leaked);
  assert.equal(clean.includes("Error invoking remote method"), false);
  assert.equal(clean.includes("tok_secret_123456"), false);
  assert.equal(clean.includes("sk-abcdef1234567890"), false);
  assert.equal(clean.includes("xyz999"), false);
  assert.equal(clean.includes("ghp_SecretToken12345"), false);
  assert.equal(clean.includes("at Object.run"), false);
  assert.match(clean, /\[REDACTED\]/);

  // 常规英文报错含冒号不得被误脱敏（如 "Missing API key: please configure it"）
  assert.equal(
    sanitizeUserFacingError("Missing API key: please configure it"),
    "Missing API key: please configure it"
  );
  assert.equal(
    sanitizeUserFacingError("Invalid authorization: forbidden"),
    "Invalid authorization: forbidden"
  );
  // HTTP 头或带数字高熵凭据、键值赋值格式仍严格脱敏
  const headerLeaked = sanitizeUserFacingError("x-equaxis-token: my_tok_abc and password: Secret99Pass and secret=val123");
  assert.equal(headerLeaked.includes("my_tok_abc"), false);
  assert.equal(headerLeaked.includes("Secret99Pass"), false);
  assert.equal(headerLeaked.includes("val123"), false);

  const longErr = "X".repeat(320);
  const clipped = sanitizeUserFacingError(longErr);
  assert.equal(clipped.length, 240);
  assert.ok(clipped.endsWith("..."));
});

test("Stage 4: handleFocusTrapKeyDown 在 EquaxisSelect Portal 打开或聚焦于 Portal 时不偷走 Tab/Escape", async () => {
  const { handleFocusTrapKeyDown } = await loadModules();

  const btnInside = { disabled: false, focus: () => {} };
  const container = {
    contains: (el) => el === btnInside,
    querySelectorAll: (sel) => (typeof sel === "string" && sel.includes("listbox") ? [] : [btnInside])
  };
  let escaped = false;

  // 1) 事件来源位于 [data-equaxis-select-portal="true"] 内 -> 焦点陷阱放行
  const selectPortalItem = {
    closest: (sel) => (sel.includes("equaxis-select-portal") ? {} : null),
    ownerDocument: { querySelectorAll: () => [] }
  };
  const consumedTab = handleFocusTrapKeyDown({
    event: { key: "Tab", target: selectPortalItem, preventDefault() {}, stopPropagation() {} },
    container,
    activeElement: selectPortalItem,
    onEscape: () => {
      escaped = true;
    }
  });
  assert.equal(consumedTab, false);

  // 2) 页面存在可见 EquaxisSelect Portal 或弹窗内部存在可见 listbox 时，Escape 优先放行给下拉层；
  //    但弹窗外部的背景输入框 / 或 @ 补全 listbox 不得阻塞弹窗 Escape 关闭
  const makeMockOverlay = (attrs) => ({
    hidden: false,
    inert: false,
    getAttribute: (name) => attrs[name] ?? null,
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    closest: () => null
  });
  const visiblePortalOverlay = makeMockOverlay({ "data-equaxis-select-portal": "true" });
  const visibleListboxOverlay = makeMockOverlay({ role: "listbox" });
  const portalTrigger = {
    closest: () => null,
    ownerDocument: {
      querySelectorAll: (sel) => (sel.includes("equaxis-select-portal") ? [visiblePortalOverlay] : [])
    }
  };
  const consumedPortalEsc = handleFocusTrapKeyDown({
    event: { key: "Escape", target: portalTrigger, preventDefault() {}, stopPropagation() {} },
    container,
    activeElement: btnInside,
    onEscape: () => {
      escaped = true;
    }
  });
  assert.equal(consumedPortalEsc, false);
  assert.equal(escaped, false);

  const localContainerWithListbox = {
    contains: (el) => el === btnInside,
    querySelectorAll: (sel) => (sel.includes("listbox") ? [visibleListboxOverlay] : [btnInside])
  };
  const consumedLocalListboxEsc = handleFocusTrapKeyDown({
    event: {
      key: "Escape",
      target: { closest: () => null, ownerDocument: { querySelectorAll: () => [] } },
      preventDefault() {},
      stopPropagation() {}
    },
    container: localContainerWithListbox,
    activeElement: btnInside,
    onEscape: () => {
      escaped = true;
    }
  });
  assert.equal(consumedLocalListboxEsc, false);
  assert.equal(escaped, false);

  // 背景存在弹窗外 [role="listbox"]（如输入框 / 补全菜单）时，Escape 必须正常关闭顶层弹窗
  const backgroundListboxTrigger = {
    closest: () => null,
    ownerDocument: {
      querySelectorAll: (sel) => (sel.includes("listbox") ? [visibleListboxOverlay] : [])
    }
  };
  const consumedBgListboxEsc = handleFocusTrapKeyDown({
    event: { key: "Escape", target: backgroundListboxTrigger, preventDefault() {}, stopPropagation() {} },
    container,
    activeElement: btnInside,
    onEscape: () => {
      escaped = true;
    }
  });
  assert.equal(consumedBgListboxEsc, true);
  assert.equal(escaped, true);

  // 3) 下拉已关闭后 Escape 正常回调关闭弹窗
  escaped = false;
  const closedTrigger = {
    closest: () => null,
    ownerDocument: { querySelectorAll: () => [] }
  };
  const consumedModalEsc = handleFocusTrapKeyDown({
    event: { key: "Escape", target: closedTrigger, preventDefault() {}, stopPropagation() {} },
    container,
    activeElement: btnInside,
    onEscape: () => {
      escaped = true;
    }
  });
  assert.equal(consumedModalEsc, true);
  assert.equal(escaped, true);
});

test("Stage 4: SettingsModal 搜索索引所有 titleKey 均存在于中英文词库且聊天回合分组 ID 稳定", async () => {
  const { zhMessages, enMessages, groupMessagesIntoTurnItems } = await loadModules();

  const modalSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "SettingsModal.tsx"),
    "utf8"
  );
  const titleKeys = [...modalSrc.matchAll(/titleKey:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(titleKeys.length >= 35);
  assert.ok(titleKeys.includes("sx.settings.search.sysTts"));
  assert.ok(titleKeys.includes("sx.settings.search.sysNetwork"));
  for (const key of titleKeys) {
    assert.ok(zhMessages[key], `Missing zh locale entry for ${key}`);
    assert.ok(enMessages[key], `Missing en locale entry for ${key}`);
  }

  // 验证流式追加助手分片后 turnGroup.id 保持首消息 ID 不漂移
  const chunk1 = [{ id: "a1", role: "assistant", text: "", tools: [{ id: "t1", name: "read", status: "done" }], timestamp: 100 }];
  const g1 = groupMessagesIntoTurnItems(chunk1);
  assert.equal(g1[0].id, "a1");

  const chunk2 = [
    ...chunk1,
    { id: "a2", role: "assistant", text: "Final answer", timestamp: 200 }
  ];
  const g2 = groupMessagesIntoTurnItems(chunk2);
  assert.equal(g2.length, 1);
  assert.equal(g2[0].kind, "assistant_turn");
  assert.equal(g2[0].group.id, "a1");
  assert.equal(g2[0].id, "a1");
});

test("Bug 4: PA reducer 跳过 willRetry agent_end、中止标记工具 aborted、审批优先精确匹配 approvalId", async () => {
  const outfile = path.join(cacheDir, "pa-helpers-bundle.mjs");
  await build({
    stdin: {
      contents: [
        'export { reduceNodeEventsToState, settleThreadStreaming, updateRemoteToolApprovalOutcome } from "./src/renderer/store/slices/pa-slice-helpers.ts";'
      ].join("\n"),
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    alias: getProtocolEsbuildAlias(repoRoot),
    packages: "external",
    logLevel: "silent"
  });
  const { reduceNodeEventsToState, settleThreadStreaming, updateRemoteToolApprovalOutcome } =
    await import(pathToFileURL(outfile).href);

  // 1) settleThreadStreaming(markAborted = true) 将 running 工具标为 aborted
  const abortedMsgs = settleThreadStreaming(
    [{ id: "m1", role: "assistant", text: "hi", streaming: true, timestamp: 1, tools: [{ id: "t1", name: "bash", argsSummary: "", status: "running" }] }],
    true
  );
  assert.equal(abortedMsgs[0].aborted, true);
  assert.equal(abortedMsgs[0].tools[0].status, "aborted");

  const doneMsgs = settleThreadStreaming(
    [{ id: "m1", role: "assistant", text: "hi", streaming: true, timestamp: 1, tools: [{ id: "t1", name: "bash", argsSummary: "", status: "running" }] }],
    false
  );
  assert.equal(doneMsgs[0].tools[0].status, "done");

  // 2) reduceNodeEventsToState 跳过 willRetry: true 的 agent_end
  const baseState = {
    paThreadsByKey: {
      "n1:s1": {
        nodeId: "n1", sessionId: "s1", sessionFile: "", cwd: "/repo",
        messages: [{ id: "m1", role: "assistant", text: "retrying", streaming: true, timestamp: 1 }],
        total: 1, loadedStart: 0, hasMore: false, loadingHistory: false, loadingOlder: false,
        loadedOnce: true, isRunning: true, streaming: true, permissionMode: "default", model: null, error: null
      }
    },
    paLiveApprovalsByNode: {},
    paSessionsByNode: {},
    paRecentlyResolvedApprovals: {},
    paActiveNodeId: "n1",
    paActiveSessionByNode: { n1: { sessionId: "s1", sessionFile: "", cwd: "/repo" } },
    paSelectedProjectByNode: {}
  };
  const retryRes = reduceNodeEventsToState(baseState, "n1", [{ type: "agent_end", sessionId: "s1", willRetry: true }]);
  assert.deepEqual(retryRes.endedSessions, []);
  assert.equal(retryRes.patch.paThreadsByKey, undefined);

  // 3) updateRemoteToolApprovalOutcome 优先精确匹配 approval.id，不误改其他 pending 工具
  const approvalMsgs = [
    {
      id: "m1", role: "assistant", text: "", timestamp: 1,
      tools: [
        { id: "t-no-id", name: "bash", argsSummary: "", status: "running", approval: { status: "pending", risk: "high", summary: "a" } },
        { id: "t-other", name: "write", argsSummary: "", status: "running", approval: { id: "ap-1", status: "pending", risk: "medium", summary: "b" } },
        { id: "t-target", name: "edit", argsSummary: "", status: "running", approval: { id: "ap-2", status: "pending", risk: "low", summary: "c" } }
      ]
    }
  ];
  const resolvedExact = updateRemoteToolApprovalOutcome(approvalMsgs, "ap-2", "approved", "allow_once");
  assert.equal(resolvedExact[0].tools[0].approval.status, "pending");
  assert.equal(resolvedExact[0].tools[1].approval.status, "pending");
  assert.equal(resolvedExact[0].tools[2].approval.status, "approved");

  // 无精确匹配时仅回退更新无 id 的 pending 工具
  const resolvedFallback = updateRemoteToolApprovalOutcome(approvalMsgs, "ap-missing", "denied", "deny");
  assert.equal(resolvedFallback[0].tools[0].approval.status, "denied");
  assert.equal(resolvedFallback[0].tools[1].approval.status, "pending");
  assert.equal(resolvedFallback[0].tools[2].approval.status, "pending");
});

test("Bug 8 & 10: chat 模式隔离 reviewComments、PA 懒展开竞态保护及 UI 细节修复", async () => {
  const layoutSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "store", "slices", "layout-slice.ts"), "utf8");
  assert.match(layoutSrc, /composerDraft: "", composerAttachments: \[\], reviewComments: \[\]/);

  const agentSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "store", "slices", "session", "session-agent-actions.ts"), "utf8");
  assert.match(agentSrc, /get\(\)\.topMode === "chat" && !explicitSessionId\s*\?\s*\[\]/);

  const paletteSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "CommandPalette.tsx"), "utf8");
  assert.match(paletteSrc, /prev\.trimStart\(\)\.startsWith\("@"\) \? prev\.trimStart\(\)\.slice\(1\)\.trimStart\(\) : prev/);

  const evalSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "models", "ModelEvalWorkbench.tsx"), "utf8");
  assert.match(evalSrc, /import \{ isImeComposingKeyEvent \} from "\.\.\/\.\.\/lib\/useImeSafeEnter";/);
  assert.equal(evalSrc.includes("e.nativeEvent.isComposing"), false);
  assert.equal((evalSrc.match(/isImeComposingKeyEvent\(e\)/g) ?? []).length >= 2, true);

  const projCtrlSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "settings", "projects", "useProjectDetailController.ts"), "utf8");
  assert.match(projCtrlSrc, /const seq = loadConfigSeqRef\.current;/);
  assert.match(projCtrlSrc, /if \(loadConfigSeqRef\.current !== seq\) return;/);

  const projectsTabSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "settings", "ProjectsAndSessionsTabs.tsx"), "utf8");
  assert.match(projectsTabSrc, /data-testid="project-worktree-location-readonly"/);
  assert.equal(projectsTabSrc.includes("SegmentedControl<WorktreeLocationMode>"), false);

  // 真实运行态验证 paLoadRemoteFilesOp 懒展开目录的 monotonic epoch 竞态拦截
  const paOutfile = path.join(cacheDir, "pa-files-ops-bundle.mjs");
  await build({
    stdin: {
      contents: 'export { paLoadRemoteFilesOp } from "./src/renderer/store/slices/pa-remote-files-ops.ts";',
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: paOutfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    alias: getProtocolEsbuildAlias(repoRoot),
    packages: "external",
    logLevel: "silent"
  });
  const { paLoadRemoteFilesOp } = await import(pathToFileURL(paOutfile).href);
  const pending = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: {
      paRemoteListFiles: async ({ dirPath }) =>
        await new Promise((resolve) => { pending.push({ dirPath, resolve }); })
    }
  };
  try {
    let state = {
      paSelectedProjectByNode: { n1: "/repo" },
      paActiveSessionByNode: {},
      paState: null,
      paFilesByKey: {
        "n1::/repo": {
          root: "/repo",
          nodes: [{ name: "src", path: "src", relPath: "src", kind: "dir", children: [] }],
          loading: false, error: null, truncated: false, selectedPath: null, targetLine: null,
          loadingFile: false, fileError: null, filesByPath: {}
        }
      }
    };
    const ctx = {
      get: () => state,
      set: (updater) => {
        const patch = typeof updater === "function" ? updater(state) : updater;
        state = { ...state, ...patch };
      }
    };
    const p1 = paLoadRemoteFilesOp(ctx, "n1", "/repo", "src");
    const p2 = paLoadRemoteFilesOp(ctx, "n1", "/repo", "src");
    pending[1].resolve({ ok: true, nodes: [{ name: "fresh.ts", path: "src/fresh.ts", relPath: "src/fresh.ts", kind: "file" }] });
    await p2;
    pending[0].resolve({ ok: true, nodes: [{ name: "stale.ts", path: "src/stale.ts", relPath: "src/stale.ts", kind: "file" }] });
    await p1;
    const srcChildren = state.paFilesByKey["n1::/repo"].nodes[0].children;
    assert.deepEqual(srcChildren.map((n) => n.name), ["fresh.ts"]);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
