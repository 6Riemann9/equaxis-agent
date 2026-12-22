import test from "node:test";
import assert from "node:assert/strict";
import { collect, isDoubleBlindRequest, isRepairTask } from "../src/repair-context.mjs";
import { decideReview, reviewRepair, oraclePacket, parseOracle } from "../src/repair-review.mjs";
import { BLIND_REVIEW, BLIND_PASS, lockedCheck, checkResult, freezeTools } from "../src/double-blind.mjs";

const user = {role:"user",content:"/skill:test-catalog 双盲 修复整数求和"};
const end = {role:"assistant",stopReason:"stop",content:"implementation narrative"};
const event = (...m) => ({outcome:"completed",context:{contextMessages:[user,...m,end]}});
const cmd = (id, name, args, value, isError=false) => [
  {role:"assistant",content:[{type:"toolCall",id,name,arguments:args}]},
  {role:"toolResult",toolName:name,toolCallId:id,content:value,isError}
];
const shell = (id, command, out, err) => cmd(id,"bash",{command},out,err);
const candidate = [
  ...cmd("r","read",{path:"sum.mjs"},"prior public contract"),
  ...cmd("e","edit",{path:"sum.mjs",oldText:"a",newText:"b"},"changed"),
  ...cmd("s","read",{path:"sum.mjs"},"observation after editing"),
  ...shell("d","git diff HEAD -- sum.mjs","diff --git a/sum.mjs b/sum.mjs\n@@ -1 +1 @@\n-old\n+candidate"),
  ...shell("t","node --test","ℹ pass 1\nℹ fail 0")
];

test("only explicit invocation selects the mode, and test opt-outs win",()=>{
  assert.ok(isDoubleBlindRequest(user.content));
  assert.ok(isDoubleBlindRequest("/skill:test-catalog double-blind review the change"));
  for (const x of ["fix this bug","介绍 /skill:test-catalog 双盲","/skill:test-catalog 普通审查","/skill:test-catalog 双盲是什么"]) {
    assert.equal(isDoubleBlindRequest(x),false);
  }
  assert.equal(isRepairTask(user.content+"，不要运行测试"),false);
  assert.equal(decideReview(event({...user,content:user.content+"，不要子代理"},...candidate)).action,"skip");
});

test("two blind packets exclude the writer's opinion, test logs and post-edit reads",()=>{
  const {packets:{critic,challenge},issues}=decideReview(event(...candidate));
  assert.deepEqual(issues,[]);
  assert.match(critic.patch,/candidate/);
  assert.match(JSON.stringify(challenge),/prior public contract/);
  assert.doesNotMatch(JSON.stringify(challenge),/candidate|patch|observation|existing suite/);
  assert.doesNotMatch(JSON.stringify(critic),/existing suite|observation|implementation narrative/);
  assert.equal(critic.request,"修复整数求和");
});

const oracle = {runner:"node",case:"sum",test:'import {test} from "node:test"; import assert from "node:assert";\ntest("sum",()=>assert.equal(1+1,2));'};
test("oracle audit gets the public contract and exact test without author or patch information",()=>{
  const data=oraclePacket({request:"sum",sources:[],patch:"must not copy",critic:{verdict:"pass"}},oracle);
  assert.deepEqual(data,{request:"sum",sources:[],runner:"node",test:oracle.test});
  const checks={expected:true,relevant:true,control:true,safe:true};
  assert.equal(parseOracle(JSON.stringify(checks)).verdict,"pass");
  assert.equal(parseOracle(JSON.stringify({...checks,verdict:"revise"})),null);
  for(const key of Object.keys(checks)){
    assert.deepEqual(parseOracle(JSON.stringify({...checks,[key]:false})).rejected,[key]);
    assert.equal(parseOracle(JSON.stringify({...checks,[key]:"true"})),null);
  }
  for (const raw of ["", "null", "[]", '{"verdict":"pass"}']) assert.equal(parseOracle(raw),null);
});
test("only the original challenge and the exact approved command can clear a review",()=>{
  const check=lockedCheck(oracle);
  const stage=cmd("w","write",{path:check.file,content:oracle.test},"wrote");
  const receipt="TC_LOCKED_PASS node "+check.sha256;
  const after=(...xs)=>collect(event(...candidate,...xs).context.contextMessages).records.slice(5);
  const good=shell("g",check.command,receipt);
  assert.equal(checkResult(check,after(...stage,...good)).length,0);
  assert.match(checkResult(check,after(...stage,...shell("f",check.command,"assertion failed",true)))[0],/执行未通过/);
  assert.match(checkResult(check,after(...stage,...shell("f",check.command,"success")))[0],/缺少/);
  assert.match(checkResult(check,after(...stage,...shell("f",check.command+" || true",receipt)))[0],/命令/);
  for(const xs of [
    [...stage,...shell("f",check.command,receipt,true)],
    [...stage,...shell("f",check.command+" || true",receipt)],
    [...stage,...shell("f",check.command,"success")],
    [...stage,...shell("f",check.command,receipt+"0")],
    [...cmd("w","write",{path:check.file,content:oracle.test+"//change"},"wrote"),...good],
    [...stage,...good,...cmd("again","edit",{path:"sum.mjs"},"changed")],
    [...stage,...good,...shell("m","echo changed","")],good
  ]) assert.ok(checkResult(check,after(...xs)).length);
  for (const bad of [{...oracle,runner:"bash"},{...oracle,test:"".padEnd(9000,"a")},{...oracle,test:""}]) {
    assert.equal(lockedCheck(bad),null);
  }
});

test("a missing model cannot silently fall back or issue a pass",async()=>{
  const note=await reviewRepair(event(...candidate),{},new AbortController().signal);
  assert.equal(note.customType,"equaxis-review-incomplete");
  assert.equal(note.display,true);
});

test("the final verdict requires both independent approval and a bound passing check",async()=>{
  const check=lockedCheck(oracle);
  const submit=(verdict, ...args)=>reviewRepair(event(...candidate,
    {role:"custom",customType:BLIND_REVIEW,details:{check,critic:{verdict,finding:"evidence"}}},
    ...args),{},new AbortController().signal);
  const evidence=[...cmd("w","write",{path:check.file,content:oracle.test},"ok"),
    ...shell("g",check.command,"TC_LOCKED_PASS node "+check.sha256)];
  assert.equal((await submit("pass",...evidence)).customType,BLIND_PASS);
  for (const result of [await submit("revise",...evidence),await submit("pass")]) {
    assert.equal(result.customType,"equaxis-review-incomplete");
    assert.equal(result.display,true);
  }
});

test("existing diffs require direct suite evidence and no unresolved scope",()=>{
  const diff=candidate.slice(6,8);
  const check=(...xs)=>decideReview(event(...diff,...xs)).issues;
  const ok=shell("ok","node --test core.test.js","# pass 4\n# fail 0");
  const bad=shell("bad","node --test other.test.js","terminated",true);
  assert.deepEqual(check(...ok),[]);
  assert.ok(check(...bad,...ok).length);
  assert.deepEqual(check(...bad,...ok,...shell("fixed","node --test other.test.js","ℹ pass 2\nℹ fail 0")),[]);
  for (const [command,out] of [
    ["echo pytest","1 passed in 0.2s"],["node --test","ok 1 - tests # SKIP\n# pass 0\n# fail 0"],
    ["node --test","ℹ pass 1\nℹ fail 1"],["pytest || true","1 passed in 0.2s"]
  ]) assert.ok(check(...shell("x",command,out)).length);
  assert.deepEqual(check(...shell("py","python -m pytest -q","..... [100%]\n5 passed in 0.39s")),[]);
  const filtered=shell("short","node --test core.test.js | tail -n 8","# pass 4\n# fail 0");
  assert.ok(check(...filtered).length);
  assert.deepEqual(check(...filtered,...ok),[]);
  assert.ok(decideReview(event(...shell("partial","git diff -- sum.mjs","diff --git a/sum.mjs b/sum.mjs\n+partial"),...ok)).issues.length);
  assert.ok(decideReview(event(...cmd("extra","edit",{path:"not-reviewed.mjs"},"ok"),...candidate)).issues.length);
});

test("freeze blocks edits, wrong digests and overlapping or repeated tool calls before execution",()=>{
  const check=lockedCheck(oracle);
  const stage={toolCallId:"w",toolName:"write",input:{path:check.file,content:oracle.test}};
  const run={toolCallId:"r",toolName:"bash",input:{command:check.command}};
  for (const ev of [run,{...stage,toolName:"edit"},{...stage,input:{...stage.input,content:"changed"}}]) {
    assert.equal(freezeTools(check).allow(ev),false);
  }
  // P1-23: 并行发出 write + 精确 bash 时拒绝未就绪 bash，但不应把正在进行的 write 打死为 closed
  const race=freezeTools(check);
  assert.ok(race.allow(stage));
  assert.equal(race.allow(run),false);
  race.result({toolCallId:"w"});
  assert.equal(race.allow(run),true);
  assert.equal(race.allow(run),false);

  // 反向并行（stage 阶段先收到精确 bash 再收到 write）同样拒绝未就绪 bash 但不锁死 stage
  const reverseRace=freezeTools(check);
  assert.equal(reverseRace.allow(run),false);
  assert.ok(reverseRace.allow(stage));
  reverseRace.result({toolCallId:"w"});
  assert.ok(reverseRace.allow(run));
  assert.equal(reverseRace.allow(run),false);

  // writing 期间若出现越权工具（edit 或非目标 bash）或 write 失败，仍永久关闭
  const tampered=freezeTools(check);
  assert.ok(tampered.allow(stage));
  assert.equal(tampered.allow({toolCallId:"e",toolName:"edit",input:{path:"sum.mjs"}}),false);
  tampered.result({toolCallId:"w"});
  assert.equal(tampered.allow(run),false);

  const failedWrite=freezeTools(check);
  assert.ok(failedWrite.allow(stage));
  failedWrite.result({toolCallId:"w",isError:true});
  assert.equal(failedWrite.allow(run),false);

  const valid=freezeTools(check);
  assert.ok(valid.allow(stage));
  valid.result({toolCallId:"w"});
  assert.ok(valid.allow(run));
  assert.equal(valid.allow(run),false);
});

test("only a redundant cd to the same project may prefix test and diff evidence",()=>{
  const assess=dir=>decideReview(event(
    ...shell("t","cd "+dir+" && node --test","ℹ pass 1\nℹ fail 0"),
    ...shell("d","cd "+dir+" && git diff HEAD -- sum.mjs","diff --git a/sum.mjs b/sum.mjs\n+change")
  ),"/workspace").issues;
  assert.deepEqual(assess("/workspace"),[]);
  assert.deepEqual(assess('"/workspace"'),[]);
  assert.ok(assess("/elsewhere").length);
  assert.ok(assess("/workspace && echo nope").length);
});

test("packetIssues verifies all mutated paths across multi_edit, checkpoint_undo, and applied ast_rename", () => {
  const diff = (paths) =>
    shell(
      "d",
      "git diff HEAD -- " + paths.join(" "),
      paths.map((p) => `diff --git a/${p} b/${p}\n@@ -1 +1 @@\n-old\n+new`).join("\n")
    );
  const okTest = shell("t", "node --test", "ℹ pass 1\nℹ fail 0");

  // multi_edit 改动多个文件：仅 diff 覆盖其中一个必须报错
  const multiEdit = cmd("m1", "multi_edit", { files: [{ path: "a.mjs", edits: [] }, { path: "b.mjs", edits: [] }] }, "ok");
  assert.ok(decideReview(event(...multiEdit, ...diff(["a.mjs"]), ...okTest)).issues.length > 0);
  assert.deepEqual(decideReview(event(...multiEdit, ...diff(["a.mjs", "b.mjs"]), ...okTest)).issues, []);

  // checkpoint_undo 改动 paths[]：缺失任意路径必须报错
  const undo = cmd("u1", "checkpoint_undo", { paths: ["x.mjs", "y.mjs"] }, "ok");
  assert.ok(decideReview(event(...undo, ...diff(["x.mjs"]), ...okTest)).issues.length > 0);
  assert.deepEqual(decideReview(event(...undo, ...diff(["x.mjs", "y.mjs"]), ...okTest)).issues, []);

  // 已应用的 ast_rename：expectedHashes 中的全部文件均须被 diff 覆盖
  const rename = cmd(
    "ar1",
    "ast_rename",
    { path: "entry.ts", newName: "next", apply: true, expectedHashes: { "entry.ts": "h1", "consumer.ts": "h2" } },
    "ok"
  );
  assert.ok(decideReview(event(...rename, ...diff(["entry.ts"]), ...okTest)).issues.length > 0);
  assert.deepEqual(decideReview(event(...rename, ...diff(["entry.ts", "consumer.ts"]), ...okTest)).issues, []);

  // 空路径写入记录不得通过
  const emptyEdit = cmd("e0", "multi_edit", { files: [] }, "ok");
  assert.ok(decideReview(event(...emptyEdit, ...diff(["a.mjs"]), ...okTest)).issues.length > 0);
});
