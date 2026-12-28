import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { desktopRoot, loadMainModule } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

async function loadRendererLibModule(name) {
  const cacheRoot = path.join(desktopRoot, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheRoot, `equaxis-rsi-ui-${process.pid}-`));
  const outfile = path.join(tmpDir, `${name}.mjs`);
  await build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", `${name}.ts`)],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent"
  });
  try {
    return await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("DesktopRuntime 完整打通 RSI / Skill / Dream / Goal 全套 RPC 并严格拦截未授权工作区", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desk-rsi-"));
  const unauthorized = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desk-unauth-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desk-home-"));
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = home;

  const runtime = new DesktopRuntime({
    defaultCwd: workspace,
    authorizedRoots: [workspace]
  });

  try {
    // 1. 未授权目录在全部新增 RPC 出口必须被拒访
    for (const [method, params] of [
      ["refineScan", { cwd: unauthorized }],
      ["refineCreate", { cwd: unauthorized, kind: "prompt", target: ".equaxis/instructions.md", content: "x", reason: "x" }],
      ["skillsCandidatesList", { cwd: unauthorized }],
      ["memoryDreamStatus", { cwd: unauthorized }],
      ["goalGet", { cwd: unauthorized }]
    ]) {
      await assert.rejects(
        () => runtime.invokeRpc(method, params),
        /authorized|outside|denied|access|未授权|授权/i,
        `${method} 必须拒绝未授权目录`
      );
    }

    // 2. RSI 巡检 -> 创建提案 -> 详情读取 -> 协同编辑 -> 写前校验 -> 批准应用 -> 回滚
    const scan = await runtime.invokeRpc("refineScan", { cwd: workspace });
    assert.equal(scan.projectRoot, fs.realpathSync(workspace));
    assert.equal(typeof scan.summary.eventsScanned, "number");

    const created = await runtime.invokeRpc("refineCreate", {
      cwd: workspace,
      kind: "prompt",
      target: ".equaxis/instructions.md",
      title: "桌面端 RSI 提案",
      reason: "测试桌面端全链路",
      content: "# Rule\nInitial draft\n",
      source: "manual"
    });
    assert.equal(created.proposal.status, "pending");

    const detail = await runtime.invokeRpc("refineGet", { cwd: workspace, id: created.proposal.id });
    assert.equal(detail.content, "# Rule\nInitial draft\n");

    const edited = await runtime.invokeRpc("refineEdit", {
      cwd: workspace,
      id: created.proposal.id,
      content: "# Rule\nHuman co-edited version\n",
      humanNotes: "已调整表述"
    });
    assert.equal(edited.proposal.humanNotes, "已调整表述");
    assert.match(edited.proposal.diff, /Human co-edited version/);

    const verified = await runtime.invokeRpc("refineVerify", { cwd: workspace, id: created.proposal.id });
    assert.equal(verified.verification.status, "passed");

    const applied = await runtime.invokeRpc("refineApprove", { cwd: workspace, id: created.proposal.id });
    assert.equal(applied.conflict, false);
    const targetFile = path.join(workspace, ".equaxis", "instructions.md");
    assert.match(fs.readFileSync(targetFile, "utf8"), /Human co-edited version/);

    const rolledBack = await runtime.invokeRpc("refineRollback", { cwd: workspace, id: created.proposal.id });
    assert.equal(rolledBack.conflict, false);
    assert.equal(fs.existsSync(targetFile), false);

    // 3. 带批注驳回
    const created2 = await runtime.invokeRpc("refineCreate", {
      cwd: workspace,
      kind: "prompt",
      target: "docs/reject-me.md",
      reason: "Will reject",
      content: "# Reject\n"
    });
    const rejected = await runtime.invokeRpc("refineReject", {
      cwd: workspace,
      id: created2.proposal.id,
      humanNotes: "范围过大，拆分后再提交"
    });
    const rejectedRow = rejected.proposals.find((p) => p.id === created2.proposal.id);
    assert.equal(rejectedRow?.status, "rejected");
    assert.equal(rejectedRow?.humanNotes, "范围过大，拆分后再提交");

    // 4. Skill 候选与 Memory Dream 状态 RPC
    const skillsState = await runtime.invokeRpc("skillsCandidatesList", { cwd: workspace });
    assert.ok(Array.isArray(skillsState.candidates));
    assert.ok(Array.isArray(skillsState.retired));

    const dreamState = await runtime.invokeRpc("memoryDreamStatus", { cwd: workspace });
    assert.equal(dreamState.ok, true);
    assert.ok(Array.isArray(dreamState.history));
    assert.ok(Array.isArray(dreamState.drifted));

    // 5. 长程目标激活、打开阻塞人机门与解门闭环
    const activated = await runtime.invokeRpc("goalUpdate", {
      cwd: workspace,
      action: "activate",
      objective: "完成通用 Agent 季度研报",
      nextAction: "收集竞品一手数据"
    });
    assert.equal(activated.active?.objective, "完成通用 Agent 季度研报");

    const gated = await runtime.invokeRpc("goalUpdate", {
      cwd: workspace,
      action: "gate",
      gateName: "scope-confirm",
      gateStatus: "open",
      question: "是否需要纳入开源本地模型对比？"
    });
    assert.equal(gated.active?.gates.length, 1);
    assert.equal(gated.active?.gates[0].status, "open");

    const resolved = await runtime.invokeRpc("goalUpdate", {
      cwd: workspace,
      action: "gate",
      gateName: "scope-confirm",
      gateStatus: "satisfied",
      resolution: "纳入 Ollama 与 llama.cpp 两组基准"
    });
    assert.equal(resolved.active?.gates[0].status, "satisfied");
    assert.equal(resolved.active?.gates[0].resolution, "纳入 Ollama 与 llama.cpp 两组基准");

    const fetched = await runtime.invokeRpc("goalGet", { cwd: workspace });
    assert.equal(fetched.active?.gates[0].status, "satisfied");
  } finally {
    await runtime.dispose?.();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(unauthorized, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("内置工作流库包含 4 套工程流 + 4 套通用与 RSI 流水线，且全部可通过参数校验与多阶段编译", async () => {
  const presets = await loadRendererLibModule("workflow-presets");
  const engine = await loadRendererLibModule("workflow-engine");

  const expectedIds = [
    "develop",
    "refactor",
    "debug",
    "test",
    "research",
    "writing",
    "data_analysis",
    "rsi_audit"
  ];

  for (const locale of ["zh", "en"]) {
    const list = presets.createBuiltinWorkflows(locale);
    assert.deepEqual(
      list.map((w) => w.id),
      expectedIds,
      `${locale} 工作流列表必须包含全部 8 套内置预设`
    );
    for (const wf of list) {
      const defaults = engine.buildDefaultInputValues(wf);
      for (const field of wf.inputs) {
        if (field.required && !defaults[field.key]) defaults[field.key] = "sample-value";
      }
      const validation = engine.validateWorkflowRun(wf, defaults);
      assert.equal(validation.ok, true, `${locale}/${wf.id} 参数校验必须通过`);
      const compiled = engine.compileWorkflowPipeline(wf, defaults, locale);
      assert.ok(compiled.length >= 3, `${locale}/${wf.id} 至少应包含 3 个执行阶段`);
      for (const step of compiled) {
        assert.equal(step.prompt.includes("{{"), false, `${locale}/${wf.id}/${step.id} 不得残留未替换模板变量`);
      }
    }
  }
});
