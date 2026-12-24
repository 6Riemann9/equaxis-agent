import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFileMemoryPort } from "#memory";
import { ORCHESTRATION_MODES, routeOrchestrationMode } from "../src/agent-orchestration-router.mjs";
import { buildDocIndex, docIndexPath, saveDocIndex } from "../src/doc-index.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";
import { searchUnifiedKnowledge } from "../src/unified-knowledge-search.mjs";

function assertValidOrchestrationDecision(decision, expectedMode, expectedLifecycle, expectedTool) {
  assert.equal(decision.mode, expectedMode);
  assert.equal(decision.lifecycle, expectedLifecycle);
  if (expectedTool) {
    assert.equal(decision.recommendedTool, expectedTool);
  }
  assert.equal(typeof decision.rationale, "string");
  assert.ok(decision.rationale.length > 10, "rationale must explain the decision");
  assert.ok(Array.isArray(decision.alternatives));
  assert.equal(decision.alternatives.length, 2, "must list the other two orchestration modes as alternatives");
  const altModes = new Set(decision.alternatives.map((a) => a.mode));
  assert.equal(altModes.size, 2);
  assert.equal(altModes.has(decision.mode), false, "alternatives must not repeat the selected mode");
  for (const alt of decision.alternatives) {
    assert.ok(Object.hasOwn(ORCHESTRATION_MODES, alt.mode));
    assert.equal(alt.lifecycle, ORCHESTRATION_MODES[alt.mode].lifecycle);
    assert.equal(typeof alt.recommendedTool, "string");
    assert.ok(alt.recommendedTool.length > 0);
    assert.equal(typeof alt.whenInstead, "string");
    assert.ok(alt.whenInstead.length > 10);
  }
}

test("agent-orchestration-router: 统一收敛 Subagent / Swarm / Companion 全部场景与异常输入", () => {
  // 1. 元数据事实源完整性与不可变性
  assert.deepEqual(Object.keys(ORCHESTRATION_MODES).sort(), ["companion", "subagent", "swarm"]);
  assert.equal(ORCHESTRATION_MODES.subagent.lifecycle, "ephemeral");
  assert.equal(ORCHESTRATION_MODES.swarm.lifecycle, "collaborative");
  assert.equal(ORCHESTRATION_MODES.companion.lifecycle, "persistent");
  assert.equal(Object.isFrozen(ORCHESTRATION_MODES), true);

  // 2. 会话内一次性单任务 -> subagent_spawn
  assertValidOrchestrationDecision(
    routeOrchestrationMode({ task: "检查测试日志并提取报错栈" }),
    "subagent",
    "ephemeral",
    "subagent_spawn"
  );

  // 3. 会话内无公告板多路并行 DAG -> subagent_schedule
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "并行扫描 3 个模块的依赖并汇总",
      needsSharedBoard: false,
      needsIsolatedWorktree: false,
      persistentAcrossSessions: false,
      parallelCount: 3
    }),
    "subagent",
    "ephemeral",
    "subagent_schedule"
  );

  // 4. 单个隔离 worktree 子任务（无共享公告板）-> subagent_spawn（低开销）
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "在独立 worktree 做一次验证性重构",
      needsSharedBoard: false,
      needsIsolatedWorktree: true,
      persistentAcrossSessions: false,
      parallelCount: 1
    }),
    "subagent",
    "ephemeral",
    "subagent_spawn"
  );

  // 5. 共享公告板协同 -> swarm
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "前后端代理分工开发并互相审查",
      needsSharedBoard: true,
      parallelCount: 2
    }),
    "swarm",
    "collaborative",
    "swarm"
  );

  // 6. 多并发隔离 Worktree 写作者 -> swarm（需要 worktree 隔离与合并协调）
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "同时重构三个子包",
      needsIsolatedWorktree: true,
      parallelCount: 3
    }),
    "swarm",
    "collaborative",
    "swarm"
  );

  // 7. 跨会话持久队友 -> companion（按意图细分推荐工具）
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "把夜间日志巡检交给长期队友处理",
      persistentAcrossSessions: true
    }),
    "companion",
    "persistent",
    "companion_submit_task"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "创建一个跨会话持久队友专门负责前端视觉回归",
      persistentAcrossSessions: true
    }),
    "companion",
    "persistent",
    "companion_create_teammate"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "给持久队友设置每 2 小时定时巡检 routine",
      persistentAcrossSessions: true
    }),
    "companion",
    "persistent",
    "companion_routines"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "leave a message in teammate inbox about tomorrow release",
      persistentAcrossSessions: true
    }),
    "companion",
    "persistent",
    "companion_send_message"
  );

  // 8. 纯自然语言文本推断（不传布尔标记）
  assertValidOrchestrationDecision(
    routeOrchestrationMode({ task: "新建常驻队友每天跟踪 issue 进度" }),
    "companion",
    "persistent",
    "companion_create_teammate"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({ task: "组建协作团队通过公告板讨论接口并互相审查" }),
    "swarm",
    "collaborative",
    "swarm"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({ task: "parallel fan-out check across 4 modules" }),
    "subagent",
    "ephemeral",
    "subagent_schedule"
  );

  // 9. 显式标记优先级高于文本启发式（persistentAcrossSessions=false 抑制误判，true 优先于 sharedBoard）
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "companion 词只是引用说明，本次仅在当前会话一次性执行",
      persistentAcrossSessions: false,
      needsSharedBoard: false,
      parallelCount: 1
    }),
    "subagent",
    "ephemeral",
    "subagent_spawn"
  );
  assertValidOrchestrationDecision(
    routeOrchestrationMode({
      task: "跨会话持久协作",
      persistentAcrossSessions: true,
      needsSharedBoard: true,
      parallelCount: 2
    }),
    "companion",
    "persistent",
    "companion_submit_task"
  );

  // 10. 异常/畸形输入防御（不抛错、不产生 NaN）
  for (const malformed of [undefined, null, 42, "raw", [], { task: 12345, parallelCount: -3 }, { task: ["a"], parallelCount: Number.NaN }]) {
    const decision = routeOrchestrationMode(malformed);
    assertValidOrchestrationDecision(decision, "subagent", "ephemeral", "subagent_spawn");
    assert.equal(decision.signals.parallelCount, 1);
  }
});

test("unified-knowledge-search: 真实双源检索（#memory + DocWiki）、中文 bigram、跨源去重、热更新与外部目录零污染", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-unified-ws-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-unified-home-"));
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. 构造真实外部工作区 Markdown 文档（无 docs/ 目录，检验 fallbackToWorkspaceRoot 行为）
  fs.writeFileSync(
    path.join(workspace, "产品架构.md"),
    "# 产品架构\n系统核心采用人机协同自进化流水线，相关规则见 [[安全护栏]]。\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(workspace, "安全护栏.md"),
    "# 安全护栏\n所有高危操作与规则修改必须经过人类显式审批才可生效。\n\n## 审批边界\n安全护栏严禁无头静默跳过。\n",
    "utf8"
  );
  const initialWorkspaceEntries = fs.readdirSync(workspace).sort();

  // 2. 通过真实 #memory createFileMemoryPort 写入 notes 与 memory wiki（均落盘在隔离 EQUAXIS_HOME）
  const memPort = createFileMemoryPort({ cwd: workspace, env: process.env });
  const storedNote = await memPort.remember({
    name: "人机协同自进化经验",
    type: "project",
    content: "在人机协同自进化闭环中，先收集摩擦聚类再生成可编辑提案，严禁静默改写策略内核。"
  });
  assert.equal(storedNote.ok, true);

  // 在 memory wiki 中写入与工作区 DocWiki 同标题的“安全护栏”，用于验证跨源去重
  const storedWiki = memPort.executeToolCommand({
    command: "create",
    path: "/memories/wiki/safety-guard.md",
    file_text: [
      "---",
      'name: "安全护栏"',
      'description: "项目长期记忆中的安全护栏规范"',
      "type: project",
      "---",
      "",
      "安全护栏核心铁律：所有高危写操作与安全护栏变更必须经人类确认。"
    ].join("\n")
  });
  assert.equal(storedWiki.ok, true);

  // 3. 一次调用同时命中 #memory 与 doc_wiki（中文 bigram 检索）
  const dualRes = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "人机协同自进化",
    limit: 8
  });
  assert.equal(dualRes.query, "人机协同自进化");
  assert.ok(dualRes.results.some((r) => r.source === "memory" && r.title.includes("人机协同自进化")));
  assert.ok(dualRes.results.some((r) => r.source === "doc_wiki" && r.title === "产品架构"));
  for (const item of dualRes.results) {
    assert.ok(item.source === "memory" || item.source === "doc_wiki");
    assert.equal(typeof item.title, "string");
    assert.ok(item.title.length > 0);
    assert.equal(typeof item.path, "string");
    assert.ok(item.path.length > 0);
    assert.equal(typeof item.score, "number");
    assert.ok(Number.isFinite(item.score) && item.score > 0);
    assert.equal(typeof item.snippet, "string");
    assert.ok(item.snippet.length > 0);
  }

  // 4. 跨源同标题 + 同文件多章节去重校验
  const dedupRes = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "安全护栏",
    limit: 8
  });
  assert.ok(dedupRes.counts.memory >= 1);
  assert.ok(dedupRes.counts.doc_wiki >= 1);
  assert.ok(dedupRes.counts.deduplicated >= 1, "同标题/同路径重复命中应被合并去重");
  const normalizedTitles = dedupRes.results.map((r) => r.title.trim().toLowerCase());
  assert.equal(new Set(normalizedTitles).size, normalizedTitles.length, "输出不得包含重复标题");
  const normalizedPaths = dedupRes.results.map((r) => r.path.replace(/\\/g, "/").toLowerCase());
  assert.equal(new Set(normalizedPaths).size, normalizedPaths.length, "输出不得包含重复路径");

  // 5. 外部工作区零瞬态污染校验
  assert.equal(fs.existsSync(path.join(workspace, ".equaxis")), false, "严禁向外部工作区写入 .equaxis/");
  assert.equal(fs.existsSync(path.join(workspace, ".pi")), false, "严禁向外部工作区写入 .pi/");
  assert.deepEqual(fs.readdirSync(workspace).sort(), initialWorkspaceEntries);

  // 6. 单源开关与 fallbackToWorkspaceRoot 开关校验
  const memOnly = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "人机协同自进化",
    includeMemory: true,
    includeDocWiki: false
  });
  assert.ok(memOnly.results.length >= 1);
  assert.ok(memOnly.results.every((r) => r.source === "memory"));

  const wikiOnly = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "人机协同自进化",
    includeMemory: false,
    includeDocWiki: true
  });
  assert.ok(wikiOnly.results.length >= 1);
  assert.ok(wikiOnly.results.every((r) => r.source === "doc_wiki"));

  const noFallback = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "产品架构",
    includeMemory: false,
    includeDocWiki: true,
    fallbackToWorkspaceRoot: false
  });
  assert.equal(noFallback.results.length, 0, "无 docs/ 目录且关闭根目录回退时 DocWiki 应为空");

  // 7. 持久化缓存过期感知：旧 index.json 落后于工作区新文档时自动在内存重建并检出新内容
  const staleIdxFile = docIndexPath(workspace);
  const oldIndex = buildDocIndex([{ path: "产品架构.md", text: "# 产品架构\n旧版快照。\n" }], {
    now: () => "2020-01-01T00:00:00.000Z"
  });
  saveDocIndex(oldIndex, staleIdxFile);
  fs.writeFileSync(
    path.join(workspace, "双源热更新.md"),
    "# 双源热更新\n检测到最新量子路由协议文档。\n",
    "utf8"
  );
  const freshHit = searchUnifiedKnowledge({
    projectRoot: workspace,
    query: "量子路由协议",
    includeMemory: false,
    includeDocWiki: true
  });
  assert.ok(freshHit.results.some((r) => r.source === "doc_wiki" && r.title === "双源热更新"));
  assert.equal(fs.existsSync(path.join(workspace, ".equaxis")), false);

  // 8. 空查询与不存在目录的边界防御
  const emptyRes = searchUnifiedKnowledge({ projectRoot: workspace, query: "   " });
  assert.deepEqual(emptyRes.results, []);
  const missingDirRes = searchUnifiedKnowledge({
    projectRoot: path.join(workspace, "does-not-exist"),
    query: "安全护栏"
  });
  assert.deepEqual(missingDirRes.results, []);
});

test("tool-catalog contextPreview: 清晰区分三套多代理与双知识源角色且保持目录不变量", () => {
  const preview = defaultToolCatalog.contextPreview();
  assert.equal(preview.total, defaultToolCatalog.size);
  const allNames = new Set([...preview.common.map((t) => t.name), ...preview.tail]);
  assert.equal(allNames.size, preview.total);

  // 多代理角色指南完整覆盖 subagent / swarm / companion
  assert.ok(preview.roleGuides);
  const orchModes = preview.roleGuides.orchestration.map((entry) => entry.mode);
  assert.deepEqual(orchModes, ["subagent", "swarm", "companion"]);
  const orchByMode = new Map(preview.roleGuides.orchestration.map((entry) => [entry.mode, entry]));
  assert.equal(orchByMode.get("subagent").lifecycle, "ephemeral");
  assert.ok(orchByMode.get("subagent").tools.includes("subagent_spawn"));
  assert.ok(orchByMode.get("subagent").tools.includes("subagent_schedule"));
  assert.equal(orchByMode.get("swarm").lifecycle, "collaborative");
  assert.ok(orchByMode.get("swarm").tools.includes("swarm"));
  assert.ok(orchByMode.get("swarm").tools.includes("post_message"));
  assert.equal(orchByMode.get("companion").lifecycle, "persistent");
  assert.ok(orchByMode.get("companion").tools.includes("companion_submit_task"));
  assert.ok(orchByMode.get("companion").tools.includes("companion_create_teammate"));

  // 知识源角色指南明确区分 memory vs doc_wiki
  const knowledgeSources = preview.roleGuides.knowledge.map((entry) => entry.source);
  assert.deepEqual(knowledgeSources, ["memory", "doc_wiki"]);
  const knowledgeBySource = new Map(preview.roleGuides.knowledge.map((entry) => [entry.source, entry]));
  assert.ok(knowledgeBySource.get("memory").tools.includes("memory"));
  assert.ok(knowledgeBySource.get("doc_wiki").tools.includes("wiki_search"));

  // 任务层角色指南区分 task_graph / goal / scheduled
  assert.deepEqual(
    preview.roleGuides.tasks.map((entry) => entry.layer),
    ["task_graph", "goal", "scheduled"]
  );

  // 搜索可发现 Companion 工具且不干扰 memory / wiki_search 既有排序
  const companionHits = defaultToolCatalog.search("持久队友 companion", { limit: 3 });
  assert.ok(
    companionHits.some((h) => h.name === "companion_submit_task" || h.name === "companion_create_teammate")
  );
  assert.equal(defaultToolCatalog.search("memory notes wiki", { limit: 2 })[0].name, "memory");
});
