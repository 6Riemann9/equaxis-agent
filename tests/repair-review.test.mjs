import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REVIEW_TIMEOUT_MS, buildPacket, challengePacket, decideReview, completionIssues, parseJudgement, reviewRepair, skipHistory } from "../src/repair-review.mjs";
import { projectRepairContext } from "../src/repair-context.mjs";

const user = {role:"user",content:"Fix this bug and run the tests"};
const end = {role:"assistant",stopReason:"stop",content:[{type:"text",text:"All resolved by me!"}]};
const event = (...messages) => ({outcome:"completed",context:{contextMessages:[user,...messages,end],canContinue:false}});
function pair(id, command, value, isError=false) {
  const name = typeof command === "string" ? "bash" : "edit";
  const args = name === "bash" ? {command} : command;
  return [{role:"assistant",content:[{type:"toolCall",id,name,arguments:args}]},
    {role:"toolResult",toolCallId:id,toolName:name,content:[{type:"text",text:value}],isError}];
}
const edit=pair("edit",{path:"src/lib.py",edits:[{oldText:"return 1",newText:"return 2"}]},"Success");
const passed=pair("t","pytest -q","19 passed");
const diff=patch=>pair("patch","git diff","diff --git a/src/lib.py b/src/lib.py\n--- a/src/lib.py\n+++ b/src/lib.py\n@@ -1 +1 @@\n"+patch);
const marker={role:"custom",customType:"equaxis-independent-review",details:{marker:"EQX_CHECK_abcd"}};

test("settlement requests independent review even after green tests, without leaking the agent narrative",()=>{
  const decision=decideReview(event(...edit,...passed));
  assert.equal(decision.action,"review");
  const packet=JSON.stringify(buildPacket(decision.run));
  assert.match(packet,/return 2/);
  assert.doesNotMatch(packet,/All resolved/);
});

test("only newly added unfinished work counts, and a later diff supersedes old edits",()=>{
  const analyze = (...args)=>completionIssues(decideReview(event(...args)).run);
  assert.match(analyze(...edit,...diff("-ok\n+# TODO: this is not correct"),...passed).join(" "),/TODO/);
  assert.deepEqual(analyze(...edit,...diff("-# FIXME\n # TODO old\n+return 1"),...passed),[]);
  assert.ok(analyze(...edit,...diff("+    raise NotImplementedError()"),...passed).length);
});

test("a test proposal, failed command, or unaudited subsequent change cannot clear the check",()=>{
  for(const probe of [pair("echo","echo EQX_CHECK_abcd","EQX_CHECK_abcd"),
    pair("print","python -c 'print(\"EQX_CHECK_abcd\")'","EQX_CHECK_abcd"),
    pair("mask","python /tmp/EQX_CHECK_abcd.py | tail -2","done"),
    pair("bad","python /tmp/EQX_CHECK_abcd.py","AssertionError",true)]){
    assert.equal(decideReview(event(...edit,...passed,marker,...probe)).action,"retry");
  }
  const run=pair("check","python /tmp/EQX_CHECK_abcd.py","checks passed");
  assert.equal(decideReview(event(...edit,...passed,marker,...run)).action,"done");
  assert.notEqual(decideReview(event(...edit,...passed,marker,...run,...edit)).action,"done");
  const repeat={role:"custom",customType:"equaxis-verification-retry"};
  assert.equal(decideReview(event(...edit,...passed,marker,repeat)).action,"unverified");
});

test("no escalation for opt-outs, aborts, no change, queued inputs or active continuations",()=>{
  const e=event(...edit);
  for (const v of [event(...passed),{...e,continue:true},{...e,outcome:"aborted"},
    {...e,context:{...e.context,pendingMessages:[user]}},event({...user,content:"Fix this bug but don't run tests"},...edit)]) {
    assert.equal(decideReview(v).action,"skip");
  }
});

test("repeated history queries pivot, but never block explicit requests, edits or test commands",()=>{
  const msgs=[user,...pair("a","git log --all","one"),...pair("b","git show HEAD","two"),...pair("c","git blame src/a","three")];
  const view=projectRepairContext(msgs);
  assert.ok(skipHistory(view,"bash","cd repo && git log --oneline"));
  for (const cmd of ["git diff","git log && pytest tests","git log && git restore x","git show HEAD > x"]) {
    assert.equal(skipHistory(view,"bash",cmd),false);
  }
  assert.equal(skipHistory(projectRepairContext([{...user,content:"Fix this bug and check git log"},...msgs.slice(1)]),"bash","git log"),false);
});

test("malformed reviewer replies do not count as approval",()=>{
  assert.equal(parseJudgement("looks fine","critic"),null);
  assert.equal(parseJudgement('{"verdict":"pass","finding":"ok"}',"critic").verdict,"pass");
  assert.equal(parseJudgement('{"case":"something"}',"challenge"),null);
});

test("classify write-and-run probes from the executed command, not test file text", () => {
  const write = "cd repo && cat > /tmp/EQX_CHECK_abcd.py <<'EOF'\nassert True\nEOF";
  const execute = "python -m pytest /tmp/EQX_CHECK_abcd.py -q";
  const rc = '; rc=$?; echo "exit code: $rc"; exit $rc';
  const assess = (command, error = false) => decideReview(event(...edit,...passed,marker,
    ...pair("probe",command,"1 passed",error))).action;
  assert.equal(assess(write + "\n" + execute + rc),"done");
  assert.equal(assess(execute+rc),"done");
  assert.equal(assess(write + "\n" + execute + rc,true),"retry");
  assert.equal(assess(write),"retry");
  assert.equal(assess(write + "\npython -m pytest other.py"),"retry");
  assert.equal(assess(write + "\n" + execute + " || true"),"retry");
  assert.equal(assess("python /tmp/other.py # EQX_CHECK_abcd"),"retry");
});

test("the adversarial agent cannot anchor on the patch, the author's summary or post-edit output",()=>{
  const e = event(...pair("read","cat src/lib.py","existing sibling"), ...edit,
    ...pair("post","cat src/lib.py","proposed answer"),...passed);
  const data = JSON.stringify(challengePacket(decideReview(e).run));
  assert.match(data,/existing sibling/);
  assert.doesNotMatch(data,/proposed answer|All resolved|return 2|19 passed/);
});

test("changing a TODO comment does not resolve the questionable return value",()=>{
  const before = pair("initial","git diff","diff --git a/src/lib.py b/src/lib.py\n+# TODO: provisional\n+return x + y");
  const solve = patch => completionIssues(decideReview(event(...edit,...before,
    ...pair("rewrite",{path:"src/lib.py",oldText:"TODO",newText:"explanation"},"ok"),
    ...diff(patch),...passed)).run);
  assert.match(solve("+# explanation\n+return x + y").join(" "),/unchanged/);
  assert.deepEqual(solve("+# explanation\n+return combine(x, y)"),[]);
});

test("bound display-only history pipelines while preserving other pipelines", () => {
  const view = {historyCount:5};
  for (const cmd of ["git log --oneline | head -10","git show HEAD | cat", "cd repo && git log --all | tail -n 3"]) {
    assert.equal(skipHistory(view,"bash",cmd),true);
  }
  for (const cmd of ["git log | tee out","git log | head -2 && pytest", "git log | custom-filter", "git show --output=patch"]) {
    assert.equal(skipHistory(view,"bash",cmd),false);
  }
});

test("P0-13: reviewRepair enforces internal LLM timeout without external signal and honors abort signal", async () => {
  assert.equal(DEFAULT_REVIEW_TIMEOUT_MS, 30_000);
  const seenSignals = [];
  const hangingCtx = {
    cwd: process.cwd(),
    model: { provider: "mock", id: "mock-1" },
    modelRegistry: {
      streamSimple(_model, _context, options) {
        seenSignals.push(options?.signal);
        return { result: () => new Promise(() => {}) };
      }
    }
  };
  const started = Date.now();
  const res = await reviewRepair(event(...edit, ...passed), hangingCtx, undefined, undefined, { timeoutMs: 45 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `reviewRepair should time out promptly, took ${elapsed}ms`);
  assert.equal(res?.customType, "equaxis-independent-review");
  assert.equal(res?.details?.reviews?.length, 2);
  assert.ok(res.details.reviews.every((r) => r.stop === "timeout" && r.valid === false));
  assert.equal(seenSignals.length, 2);
  assert.ok(seenSignals.every((sig) => sig?.aborted === true));

  // External abort signal takes precedence before internal timeout
  const externalAbort = new AbortController();
  let discarded = null;
  setTimeout(() => externalAbort.abort(), 20);
  const abortedRes = await reviewRepair(
    event(...edit, ...passed),
    hangingCtx,
    externalAbort.signal,
    (reviews) => { discarded = reviews; },
    { timeoutMs: 5000 }
  );
  assert.equal(abortedRes, undefined);
  assert.ok(Array.isArray(discarded) && discarded.length === 2);
});

test("writing and running a workspace EQX_CHECK_* probe or PowerShell exit-preserving command clears review without spurious retry", () => {
  const writeProbe = [
    { role: "assistant", content: [{ type: "toolCall", id: "wp1", name: "write", arguments: { path: "check.EQX_CHECK_abcd.mjs", content: "import assert from 'node:assert/strict'; assert.ok(true);" } }] },
    { role: "toolResult", toolCallId: "wp1", toolName: "write", content: [{ type: "text", text: "Successfully wrote" }], isError: false }
  ];
  const psRun = pair(
    "ps1",
    "node --test check.EQX_CHECK_abcd.mjs; $ec = $LASTEXITCODE; Remove-Item check.EQX_CHECK_abcd.mjs; exit $ec",
    "# pass 1\n# fail 0"
  );
  assert.equal(decideReview(event(...edit, ...passed, marker, ...writeProbe, ...psRun)).action, "done");

  const multiLineEval = pair(
    "ml1",
    "node --input-type=module -e \"import assert from 'node:assert/strict';\n// EQX_CHECK_abcd counterexample for final patch\nassert.equal(1 + 1, 2);\"",
    ""
  );
  assert.equal(decideReview(event(...edit, ...passed, marker, ...multiLineEval)).action, "done");

  // Pure data-file recovery (e.g. JSONL ledger repair without source code edits or tests) skips code repair review
  const dataOnlyEvent = {
    outcome: "completed",
    continue: false,
    context: {
      contextMessages: [
        { role: "user", content: "修复 journal/：重写干净 ledger.jsonl 并更新 snapshot.json。" },
        { role: "assistant", content: [{ type: "toolCall", id: "dw1", name: "write", arguments: { path: "journal/ledger.jsonl", content: "{\"seq\":1}\n" } }] },
        { role: "toolResult", toolCallId: "dw1", toolName: "write", content: [{ type: "text", text: "ok" }], isError: false },
        { role: "assistant", content: [{ type: "toolCall", id: "dw2", name: "write", arguments: { path: "journal/snapshot.json", content: "{\"lastSeq\":1}\n" } }] },
        { role: "toolResult", toolCallId: "dw2", toolName: "write", content: [{ type: "text", text: "ok" }], isError: false },
        { role: "assistant", stopReason: "stop", content: "Done." }
      ]
    }
  };
  assert.equal(decideReview(dataOnlyEvent).action, "skip");
});
