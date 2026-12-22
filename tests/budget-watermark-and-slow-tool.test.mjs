import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCostBrakeAtTurnEnd,
  evaluateBudgetWatermark,
  annotateToolTiming,
  mergeBudgetMessage,
  checkCostBrakeBeforeCall,
  isBlockedByCostBrake,
  handleBudgetCommand
} from "../src/harness/budget-guard.mjs";
import { loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
const config = { costBrake:{enabled:true,maxSessionCostUsd:1,warnThresholds:[.8,.9,.95],slowToolThresholdMs:15000} };

test("warn once per threshold, preserving plan controls and hard-stop notice",()=>{
  const state={};
  const check=costUsd=>evaluateBudgetWatermark({state,config,costUsd});
  assert.equal(check(.79),null);
  assert.match(check(.91),/90%/);
  assert.equal(check(.91),null);
  assert.deepEqual(state.costWarnedThresholds,[.8,.9]);
  const plan={customType:"plan",content:"Read only",display:false};
  assert.match(mergeBudgetMessage(plan,check(.96)).content,/Read only[\s\S]*95%/);
  assert.match(check(1.1),/100%/);
  assert.equal(check(1.1),null);
  assert.equal(mergeBudgetMessage(plan,null),plan);
});
test("tool timing uses execution time only, leaves blocked, abort, waiting and structured content alone",()=>{
  const result={content:[{type:"text",text:"guarded"}],details:{x:1}};
  const invoke=(toolName,opts={})=>annotateToolTiming({config,state:{},event:{toolName},execDurationMs:18400,result,...opts});
  assert.match(invoke("read").content.at(-1).text,/18.4s/);
  assert.equal(invoke("read").structuredContent,undefined);
  for(const tool of ["ask_user","swarm_wait","subagent_wait"])assert.equal(invoke(tool),result);
  assert.equal(invoke("read",{aborted:true}),result);
  assert.equal(invoke("read",{execDurationMs:50}),result);
  assert.equal(invoke("read",{blocked:true}),result);

  // P2-10: 附加 timing / budget / loopGuidance 尾注时保留 event.structuredContent，不让 Pi 删掉
  const structuredPayload={ok:true,items:["a","b"]};
  const preserved=annotateToolTiming({
    config,
    state:{},
    event:{toolName:"read",content:[{type:"text",text:"body"}],structuredContent:structuredPayload},
    execDurationMs:18400,
    loopGuidance:"[equaxis:loop-guard] hint"
  });
  assert.deepEqual(preserved.structuredContent,structuredPayload);
  assert.match(preserved.content.at(-1).text,/18\.4s[\s\S]*loop-guard/);

  // 若前置 result 显式覆写或清空 structuredContent，以 result 为准
  const overridden=annotateToolTiming({
    config,
    state:{},
    event:{toolName:"read",content:[{type:"text",text:"body"}],structuredContent:structuredPayload},
    result:{content:[{type:"text",text:"sanitized"}],structuredContent:{clean:true}},
    execDurationMs:18400
  });
  assert.deepEqual(overridden.structuredContent,{clean:true});

  const stripped=annotateToolTiming({
    config,
    state:{},
    event:{toolName:"read",content:[{type:"text",text:"body"}],structuredContent:structuredPayload},
    result:{content:[{type:"text",text:"stripped"}],structuredContent:undefined},
    execDurationMs:18400
  });
  assert.equal(stripped.structuredContent,undefined);
});
test("production defaults are bounded and opt in for sharing", async (t) => {
  const home = withIsolatedHome(null, "equaxis-budget-defaults-");
  t.after(async () => await home.restore());
  const cfg=loadEquaxisConfig(process.cwd());
  assert.equal(cfg.compaction.contextHygiene.maxPins,8);
  assert.equal(cfg.memory.crossProject.enabled,false);
  assert.equal(cfg.reliability.costBrake.slowToolThresholdMs,15000);
});

test("P1-5: costBrakeTriggered 激活后阻断全部带副作用写/变更与非 low 工具，同时保持只读低风险诊断可用", () => {
  const state = { mode: "enforce", costBrakeTriggered: true, costBaselineUsd: 0 };
  const ctx = {
    sessionManager: {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 1.5 } } } }]
    }
  };

  // 1) 纯只读低风险诊断（read / grep / git status 等）保持放行
  for (const allowed of [
    { risk: "low" },
    { risk: "low", sideEffect: "read" }
  ]) {
    assert.equal(isBlockedByCostBrake(allowed), false);
    const res = checkCostBrakeBeforeCall({ state, config, ctx, classification: allowed, effectiveMode: "enforce" });
    assert.equal(res.blocked, false, `read-only low tool should remain allowed: ${JSON.stringify(allowed)}`);
  }

  // 2) 中风险写/变更（write / edit / bash）、高风险、被拒风险以及显式带副作用的 low 工具全部拦截止损
  for (const blocked of [
    { risk: "medium" },
    { risk: "medium", sideEffect: "write" },
    { risk: "medium", sideEffect: "read" },
    { risk: "high" },
    { risk: "blocked" },
    { risk: "low", sideEffect: "write" },
    { risk: "low", sideEffect: "side-effect" },
    { risk: "low", sideEffect: "unknown" },
    null
  ]) {
    assert.equal(isBlockedByCostBrake(blocked), true);
    const res = checkCostBrakeBeforeCall({ state, config, ctx, classification: blocked, effectiveMode: "enforce" });
    assert.equal(res.blocked, true, `mutating/non-low tool must be blocked under cost brake: ${JSON.stringify(blocked)}`);
    assert.match(res.reason ?? "", /session cost budget reached/);
  }

  // 3) 非 enforce 模式（audit / off）或关闭 costBrake 不拦截
  assert.equal(
    checkCostBrakeBeforeCall({ state, config, ctx, classification: { risk: "medium" }, effectiveMode: "audit" }).blocked,
    false
  );
  assert.equal(
    checkCostBrakeBeforeCall({
      state,
      config: { costBrake: { enabled: false, maxSessionCostUsd: 1 } },
      ctx,
      classification: { risk: "medium" },
      effectiveMode: "enforce"
    }).blocked,
    false
  );
});

test("mid-turn cost brake trip still emits cost_brake_triggered once at turn_end; zen skips and audit avoids enforce latch/wording", () => {
  const notices = [];
  const traces = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (msg, level) => notices.push({ msg, level }) },
    sessionManager: {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 1.25 } } } }]
    }
  };
  const cfg = { costBrake: { enabled: true, maxSessionCostUsd: 1, warnAtFraction: 0.8, warnThresholds: [0.8] } };
  const state = { mode: "enforce", costBrakeTriggered: false, costBrakeEventEmitted: false, costBaselineUsd: 0 };

  // mid-turn 触发阻断
  const blocked = checkCostBrakeBeforeCall({ state, config: cfg, ctx, classification: { risk: "medium" }, effectiveMode: "enforce" });
  assert.equal(blocked.blocked, true);
  assert.equal(state.costBrakeTriggered, true);
  assert.equal(state.costBrakeEventEmitted, false);

  // turn_end 必须仍补发一次 telemetry 与 UI error
  applyCostBrakeAtTurnEnd({ state, config: cfg, ctx, trace: (_c, ev, data) => traces.push({ ev, data }), effectiveMode: "enforce" });
  applyCostBrakeAtTurnEnd({ state, config: cfg, ctx, trace: (_c, ev, data) => traces.push({ ev, data }), effectiveMode: "enforce" });
  assert.equal(traces.filter((t) => t.ev === "cost_brake_triggered").length, 1);
  assert.equal(notices.filter((n) => n.level === "error").length, 1);
  assert.match(notices.find((n) => n.level === "error").msg, /now blocked/);

  // reset 与 set 提高限额后均复位 costBrakeEventEmitted
  handleBudgetCommand({ args: "reset", ctx, state, config: cfg, saveState: () => {}, trace: () => {} });
  assert.equal(state.costBrakeTriggered, false);
  assert.equal(state.costBrakeEventEmitted, false);

  state.costBaselineUsd = 0;
  state.costBrakeTriggered = true;
  state.costBrakeEventEmitted = true;
  handleBudgetCommand({ args: "set 5", ctx, state, config: cfg, saveState: () => {}, trace: () => {} });
  assert.equal(state.costBrakeTriggered, false);
  assert.equal(state.costBrakeEventEmitted, false);

  // zen 模式不产生水位提示也不触发 turn_end 熔断
  const zenState = { mode: "audit", costBrakeTriggered: false, costBrakeEventEmitted: false, costBaselineUsd: 0 };
  assert.equal(evaluateBudgetWatermark({ state: zenState, config: cfg, ctx, effectiveMode: "audit", isZen: true }), null);
  assert.equal(applyCostBrakeAtTurnEnd({ state: zenState, config: cfg, ctx, trace: () => {}, effectiveMode: "audit", isZen: true }).triggered, false);
  assert.equal(zenState.costBrakeTriggered, false);

  // audit 模式不锁存 costBrakeTriggered，且文案明确为 monitoring/warning only
  const auditNotices = [];
  const auditTraces = [];
  const auditState = { mode: "audit", costBrakeTriggered: false, costBrakeEventEmitted: false, costBaselineUsd: 0 };
  const auditCtx = { ...ctx, ui: { notify: (msg, level) => auditNotices.push({ msg, level }) } };
  const wm = evaluateBudgetWatermark({ state: auditState, config: cfg, ctx: auditCtx, effectiveMode: "audit" });
  assert.match(wm, /audit mode: warning only/);
  assert.equal(auditState.costBrakeTriggered, false);
  applyCostBrakeAtTurnEnd({ state: auditState, config: cfg, ctx: auditCtx, trace: (_c, ev, data) => auditTraces.push({ ev, data }), effectiveMode: "audit" });
  assert.equal(auditState.costBrakeTriggered, false);
  assert.equal(auditTraces.filter((t) => t.ev === "cost_brake_triggered").length, 1);
  assert.match(auditNotices.find((n) => n.level === "error").msg, /audit mode: monitoring only/);
});
