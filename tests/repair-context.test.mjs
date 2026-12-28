import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { collect, isRepairTask, projectRepairContext, reviewAtSettle } from "../src/repair-context.mjs";

const user = {role: "user", content: [{type: "text", text: "Fix the repository issue and run the tests."}]};
function shell(id, command, text = "ok", isError = false) {
  return [
    {role: "assistant", content: [{type: "toolCall", id, name: "bash", arguments: {command}}]},
    {role: "toolResult", toolName: "bash", toolCallId: id, isError, content: [{type: "text", text}]}
  ];
}
const edit = shell("e", "python - <<'PY'\np.write_text(new)\nPY");
const fail = "tests finished: 8 passed, 1 failed\nAssertionError";
const suite = "cd repo && python bin/test tests/test_numbers.py 2>&1 | tail -30";
const boundary = messages => ({outcome:"completed", continue:false, context:{canContinue:true, contextMessages:messages}});

test("limit repair coaching to coding tasks and respect no-test requests", () => {
  assert.ok(isRepairTask("帮我修复导出格式的 bug 并测试"));
  assert.ok(isRepairTask("Fix the repository issue below."));
  for (const prompt of ["What does this regex do?", "仅解释报错，不要修改", "Fix this code but don't run tests", "修复这个 bug，先不跑测试"]) {
    assert.equal(isRepairTask(prompt), false);
  }
});

test("one history detour hint for varied commands, no blocking or editing the transcript", () => {
  const ms = [user, ...shell("1","git tag -l"), ...shell("2","git log --oneline"),
    ...shell("3","cd repo && git show abc"), ...shell("4","git log --all")];
  const copy = structuredClone(ms);
  const p = projectRepairContext(ms);
  assert.equal(p.hints, 1);
  assert.match(JSON.stringify(p.messages), /history/i);
  assert.deepEqual(ms, copy);
  assert.deepEqual(projectRepairContext(ms).messages, p.messages);
  assert.equal(projectRepairContext([...ms, user]).hints, 0);
});

test("identical nonconsecutive searches get feedback, changed output or an intervening edit resets it", () => {
  const a = shell("1","rg -n hello src","one");
  const b = shell("2","rg -n hello src","one");
  assert.equal(projectRepairContext([user,...a,...shell("q","ls"),...b]).hints,1);
  assert.equal(projectRepairContext([user,...a,...edit,...b]).hints,0);
  assert.equal(projectRepairContext([user,...a,...shell("2","rg -n hello src","two")]).hints,0);
});

test("project older successful reads in batches while retaining pinned results, recent evidence and pairing", () => {
  const ms=[user];
  for(let i=0;i<22;i++)ms.push(...shell("r"+i,"sed -n '1,90p' src/"+i,"line "+i+"\n"+"payload\n".repeat(690)));
  ms[4].isError=true;
  ms[6].content.push({type:"image",data:"image"});
  ms[8].content[0].text += "\nAssertionError: diagnostic";
  const orig=structuredClone(ms);
  const p=projectRepairContext(ms,new Set(["r0"]));
  assert.ok(p.removedChars>30000);
  assert.deepEqual(ms,orig);
  assert.deepEqual(p.messages.slice(0,9),ms.slice(0,9));
  assert.deepEqual(p.messages.slice(-12),ms.slice(-12));
  assert.deepEqual(p.messages.map(m=>[m.role,m.toolCallId]),ms.map(m=>[m.role,m.toolCallId]));
  assert.deepEqual(projectRepairContext([...ms,...shell("r22","ls")],new Set(["r0"])).messages.slice(0,21),p.messages.slice(0,21));
});

test("piped failures survive unrelated successful tests and a narrower rerun", () => {
  const ms=[user,...edit,...shell("1",suite,fail),...shell("2","pytest tests/other.py","5 passed"),
    ...shell("3","python bin/test tests/test_numbers.py -k subset","1 passed")];
  assert.ok(reviewAtSettle(boundary(ms)));
  assert.equal(reviewAtSettle(boundary([...ms,...shell("4",suite,"tests finished: 9 passed")])),undefined);
  assert.ok(reviewAtSettle(boundary([...ms,...shell("5",suite,"3 passed, 10 failed")])));
  assert.equal(reviewAtSettle(boundary([...ms,user])),undefined);
});

test("compare actual before/after failure evidence, allow only one safe continuation", () => {
  const before=shell("0",suite,fail);
  const after=shell("1",suite,fail);
  const base=[user,...before,...edit,...after];
  assert.ok(reviewAtSettle(boundary(base)), "anonymous failure counts cannot establish a baseline");
  const named="FAIL: test_format (cases.Test)\n1 failed";
  const known=[user,...shell("0",suite,named),...edit,...shell("1",suite,named)];
  assert.equal(reviewAtSettle(boundary(known)),undefined);
  assert.ok(reviewAtSettle(boundary([...known,...shell("2",suite,"FAIL: test_other (cases.Test)\n1 failed")])));
  assert.equal(reviewAtSettle({...boundary(base),outcome:"aborted"}),undefined);
  assert.equal(reviewAtSettle({...boundary(base),continue:true}),undefined);
  assert.equal(reviewAtSettle(boundary([...base,{role:"custom",customType:"equaxis-repair-review"}])),undefined);
  assert.equal(reviewAtSettle(boundary([user,...after])),undefined);
});

test("a later edit invalidates a passing test but respects queued user input and stop flags", () => {
  const changedAgain = [
    user, ...edit, ...shell("pass", "node --test tests", "# pass 13\n# fail 0"),
    ...shell("e2", "sed -i 's/a/b/' file")
  ];
  assert.equal(reviewAtSettle(boundary(changedAgain.slice(0, -2))), undefined);
  const event = boundary(changedAgain);
  assert.match(reviewAtSettle(event).content, /latest change/);
  event.context.pendingMessages = [{role: "user", content: "Stop"}];
  assert.equal(reviewAtSettle(event), undefined);
  event.context.pendingMessages = [];
  event.context.canContinue = false;
  assert.equal(reviewAtSettle(event), undefined);
});

test("a piped Node failure stays pending until a successful rerun of the same scope", () => {
  const failed = [user, ...edit, ...shell("fail", "node --test tests 2>&1 | tail -6", "# pass 13\n# fail 1")];
  const view = projectRepairContext(failed);
  assert.match(view.messages.at(-1).content[0].text, /Failing tests detected/);
  assert.equal(failed.at(-1).content[0].text, "# pass 13\n# fail 1");
  assert.match(reviewAtSettle(boundary(failed)).content, /reported failures/);
  assert.equal(reviewAtSettle(boundary([...failed, ...shell("success", "node --test tests", "# pass 14\n# fail 0")])), undefined);
});

test("Pi can append a review after a final assistant stop even when the pre-append context cannot continue", () => {
  const messages = [user, ...edit, ...shell("failed", suite, fail),
    {role:"assistant", stopReason:"stop", content:[{type:"text", text:"Done."}]}];
  const event = boundary(messages);
  event.context.canContinue = false;
  const review = reviewAtSettle(event);
  assert.equal(review?.customType, "equaxis-repair-review");
  assert.equal(review.display, false);
  assert.equal(reviewAtSettle({...event, outcome:"aborted"}), undefined);
  event.context.pendingMessages = [user];
  assert.equal(reviewAtSettle(event), undefined);
  event.context.pendingMessages = [];
  messages.at(-1).stopReason = "error";
  assert.equal(reviewAtSettle(event), undefined);
});

test("history drift is tracked across local probes unless the user explicitly asks for history", () => {
  const probes = [...shell("a","git log --all"), ...shell("b","python repro.py"),
    ...shell("c","git show HEAD~2"), ...shell("d","git merge-base HEAD ref")];
  assert.equal(projectRepairContext([user, ...probes]).hints, 1);
  const request = {role:"user", content:"Fix this bug and check git log."};
  assert.equal(projectRepairContext([request, ...probes]).hints, 0);
});

test("varying script probes trigger a concrete next step and reset after an edit", () => {
  const scripts = Array.from({length:5}, (_, i) =>
    shell("p" + i, "cd repo && python - <<'PY'\nprint(" + i + ")\nPY")).flat();
  const hint = messages => projectRepairContext(messages).messages.at(-1).content[0].text;
  assert.match(hint([user, ...scripts]), /strongest counterexample/);
  assert.match(hint([user, ...edit, ...scripts]), /Consolidate/);
  assert.equal(hint([user, ...scripts.slice(0, 8), ...edit, ...scripts.slice(8)]), "ok");
});

test("P1-14: strips <equaxis_memory> before regex checks and excludes Windows os.tmpdir() writes", () => {
  const wrappedUser = {
    role: "user",
    content: [
      {
        type: "text",
        text: "<equaxis_memory>\nRemember to verify changes and inspect git log when relevant.\n</equaxis_memory>\n\nUser request: Fix the bug in src/helper.mjs"
      }
    ]
  };
  const fileEdit = [
    { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/helper.mjs", oldText: "teh", newText: "the" } }] },
    { role: "toolResult", toolName: "edit", toolCallId: "e1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  // 真实用户请求里没有 "verify/test"，不得因 <equaxis_memory> 模板中的 "verify" 恒触发 reviewAtSettle
  assert.equal(reviewAtSettle(boundary([wrappedUser, ...fileEdit])), undefined);
  // 同理 <equaxis_memory> 中的 "git log" 不得误判为用户显式请求查历史
  const runWithHistory = collect([wrappedUser, ...shell("h1", "git log --oneline", "abc")]);
  assert.equal(runWithHistory.records[0].history, true);

  // 写入 os.tmpdir() 或 Windows Temp 路径视为 temporary，不算作仓库变更也不令已通过测试失效
  const tmpFile = path.join(os.tmpdir(), "eqx-temp-probe.mjs");
  const winTempFile = "C:\\Users\\Alice\\AppData\\Local\\Temp\\eqx-probe.py";
  const tmpWrite = [
    { role: "assistant", content: [{ type: "toolCall", id: "tw1", name: "write", arguments: { path: tmpFile, content: "console.log(1)" } }] },
    { role: "toolResult", toolName: "write", toolCallId: "tw1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const winTmpWrite = [
    { role: "assistant", content: [{ type: "toolCall", id: "tw2", name: "write", arguments: { path: winTempFile, content: "print(1)" } }] },
    { role: "toolResult", toolName: "write", toolCallId: "tw2", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const winShellTmp = shell("tw3", `cat > "${tmpFile}" <<'EOF'\nhi\nEOF`, "ok");
  const afterPass = [
    user,
    ...fileEdit,
    ...shell("t1", "node --test tests", "# pass 3\n# fail 0"),
    ...tmpWrite,
    ...winTmpWrite,
    ...winShellTmp
  ];
  const collected = collect(afterPass);
  assert.equal(collected.records.find((r) => r.id === "tw1").changed, false);
  assert.equal(collected.records.find((r) => r.id === "tw2").changed, false);
  assert.equal(collected.records.find((r) => r.id === "tw3").changed, false);
  assert.equal(reviewAtSettle(boundary(afterPass)), undefined);
});

test("collect prefers structurally valid details.equaxisTestVerdict over spilled preview text", () => {
  const messages = [
    { role: "user", content: "修复 calc.mjs 的边界条件 bug" },
    { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "calc.mjs", oldText: "a", newText: "b" } }] },
    { role: "toolResult", toolCallId: "e1", toolName: "edit", content: "ok", isError: false },
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "node --test calc.test.mjs" } }] },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "bash",
      content: "[context-hygiene] 工具输出超限已溢写，预览省略了汇总行",
      isError: false,
      details: {
        contextHygieneSpilled: true,
        equaxisTestVerdict: {
          keys: ["node --test calc.test.mjs"],
          failed: false,
          incomplete: false,
          names: [],
          summary: true
        }
      }
    },
    { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "node --test bad.test.mjs" } }] },
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "bash",
      content: "ℹ pass 1\nℹ fail 0",
      isError: false,
      details: { equaxisTestVerdict: { keys: "not-an-array", failed: true } }
    }
  ];
  const collected = collect(messages);
  const spilledRec = collected.records.find((r) => r.id === "t1");
  assert.deepEqual(spilledRec.test, {
    keys: ["node --test calc.test.mjs"],
    failed: false,
    incomplete: false,
    names: [],
    summary: true
  });
  const fallbackRec = collected.records.find((r) => r.id === "t2");
  assert.equal(fallbackRec.test.failed, false);
  assert.equal(fallbackRec.test.summary, true);
});

test("isRepairTask ignores document extraction nouns like 安全修复 and treats EQX_CHECK_* scaffolds as temporary", () => {
  assert.equal(
    isRepairTask(
      "综合解析 docs/releases/v1.4.md、docs/releases/v1.5.md 与 docs/breaking-matrix.md，提取所有 BRK-* 破坏性变更、SEC-*/CVE-* 安全修复与废弃 CLI 标志替换映射，输出 output/migration-manifest.json。"
    ),
    false
  );
  assert.equal(isRepairTask("修复安全修复清单脚本中的解析 bug"), true);

  const fileEdit = [
    { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/app.mjs", oldText: "1", newText: "2" } }] },
    { role: "toolResult", toolName: "edit", toolCallId: "e1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const writeCheckFile = [
    { role: "assistant", content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "probe.EQX_CHECK_a1b2c3.mjs", content: "import assert from 'node:assert/strict'; assert.equal(1,1);" } }] },
    { role: "toolResult", toolName: "write", toolCallId: "w1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const rmCheckFile = shell("rm1", "Remove-Item probe.EQX_CHECK_a1b2c3.mjs", "");
  const msgs = [
    user,
    ...fileEdit,
    ...shell("t1", "node --test tests", "# pass 2\n# fail 0"),
    ...writeCheckFile,
    ...rmCheckFile
  ];
  const collected = collect(msgs);
  assert.equal(collected.records.find((r) => r.id === "w1").changed, false);
  assert.equal(collected.records.find((r) => r.id === "rm1").changed, false);
  assert.equal(reviewAtSettle(boundary(msgs)), undefined);
});

test("PowerShell Select-Object display pipes normalize to direct scope and leading EQX_CHECK cleanup + direct test clears pending", () => {
  const fileEdit = [
    { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/app.mjs", oldText: "1", newText: "2" } }] },
    { role: "toolResult", toolName: "edit", toolCallId: "e1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const pipedFail = shell(
    "pf1",
    "node --test test/checkout.test.mjs 2>&1 | Select-Object -First 40",
    "ℹ tests 1\nℹ pass 0\nℹ fail 1",
    true
  );
  const pipedPass = shell(
    "pp1",
    "node --test test/checkout.test.mjs 2>&1 | Select-Object -First 20",
    "ℹ tests 1\nℹ pass 1\nℹ fail 0",
    false
  );
  // Piped Node test alone does not clear pending, keeping the anti-truncation invariant
  assert.ok(reviewAtSettle(boundary([user, ...fileEdit, ...pipedFail, ...pipedPass])));

  // Leading EQX_CHECK_* temp removal + direct rerun of the same scope clears pending cleanly
  const cleanupAndDirect = shell(
    "cd1",
    "Remove-Item test/EQX_CHECK_ad1d5d9fb4.counterexample.test.mjs; node --test test/checkout.test.mjs",
    "ℹ tests 1\nℹ pass 1\nℹ fail 0",
    false
  );
  assert.equal(reviewAtSettle(boundary([user, ...fileEdit, ...pipedFail, ...pipedPass, ...cleanupAndDirect])), undefined);

  // Comment word "patch" inside inline node -e probe must never be misclassified as a shell file edit
  const inlineProbeWithPatchWord = shell(
    "ip1",
    'node --input-type=module -e "// EQX_CHECK_486bca699f independent counterexample for final patch\nimport assert from \'node:assert/strict\'; assert.equal(1, 1);"',
    "EQX_CHECK_486bca699f passed"
  );
  const collected = collect([user, ...fileEdit, ...cleanupAndDirect, ...inlineProbeWithPatchWord]);
  assert.equal(collected.records.find((r) => r.id === "ip1").changed, false);
  assert.equal(reviewAtSettle(boundary([user, ...fileEdit, ...cleanupAndDirect, ...inlineProbeWithPatchWord])), undefined);
});

test("Windows Node 24 invalid dir arg clears after passing node --test, and mkdtempSync inline probes do not count as project edits", () => {
  const fileEdit = [
    { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/safe.mjs", oldText: "a", newText: "b" } }] },
    { role: "toolResult", toolName: "edit", toolCallId: "e1", isError: false, content: [{ type: "text", text: "ok" }] }
  ];
  const badDirArg = shell(
    "d1",
    "node --test test/",
    "Error: Cannot find module 'C:\\repo\\test'\n✖ test (12ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1",
    true
  );
  // 仅跑出错的目录参数、未跑通过测试时仍必须保留 pending
  assert.ok(reviewAtSettle(boundary([user, ...fileEdit, ...badDirArg])));

  // 随后直接运行通过的具体测试文件，应清理先前的无效目录参数报错
  const validPass = shell(
    "p1",
    "node --test test/safe.test.mjs",
    "✔ safe path (1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0",
    false
  );
  assert.equal(reviewAtSettle(boundary([user, ...fileEdit, ...badDirArg, ...validPass])), undefined);

  // 真实测试文件导入缺失源码模块时不得被误清
  const realMissingImport = shell(
    "m1",
    "node --test test/other.test.mjs",
    "Error: Cannot find module 'C:\\repo\\src\\missing.mjs'\n✖ test/other.test.mjs (12ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1",
    true
  );
  assert.ok(reviewAtSettle(boundary([user, ...fileEdit, ...realMissingImport, ...validPass])));

  // 使用 mkdtempSync 自建并清理临时夹具目录的内联 node 探针不算项目源码编辑
  const mkdtempProbe = shell(
    "t1",
    "node --input-type=module <<'EOF'\nimport fs from 'node:fs';\nimport path from 'node:path';\nconst base = fs.mkdtempSync(path.join(process.cwd(), '.probe-'));\nfs.writeFileSync(path.join(base, 'x.txt'), 'hi');\nfs.rmSync(base, { recursive: true, force: true });\nEOF",
    "PASS"
  );
  const collected = collect([user, ...fileEdit, ...validPass, ...mkdtempProbe]);
  assert.equal(collected.records.find((r) => r.id === "t1").changed, false);
  assert.equal(reviewAtSettle(boundary([user, ...fileEdit, ...validPass, ...mkdtempProbe])), undefined);

  // 管道化但已通过汇总的 node --test 应提示去管道重跑，而非误报 Failing tests detected
  const pipedPass = shell(
    "pp1",
    "node --test test/safe.test.mjs 2>&1 | tail -20",
    "✔ safe path (1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0",
    false
  );
  const projected = projectRepairContext([user, ...fileEdit, ...pipedPass]);
  assert.match(projected.messages.at(-1).content[0].text, /piped or chained/i);
  assert.doesNotMatch(projected.messages.at(-1).content[0].text, /Failing tests detected/);

  // POSIX $TMPDIR / ${TMPDIR} 临时验证脚本写入不得被误判为仓库源码编辑
  const tmpdirVerify = shell(
    "td1",
    'cat > "$TMPDIR/t.mjs" <<\'EOF\'\nimport assert from "node:assert/strict";\nassert.equal(1, 1);\nEOF\nnode "$TMPDIR/t.mjs"',
    "all ok"
  );
  const collectedTmp = collect([user, ...fileEdit, ...validPass, ...tmpdirVerify]);
  assert.equal(collectedTmp.records.find((r) => r.id === "td1").changed, false);
  assert.equal(reviewAtSettle(boundary([user, ...fileEdit, ...validPass, ...tmpdirVerify])), undefined);
});

test("runnerOf strips POSIX and PowerShell trailing exit wrappers linearly without ReDoS", () => {
  const posixWrapped = collect([
    user,
    ...edit,
    ...shell("px1", 'node --test tests; rc=$?; rm -f tmp; echo ok; exit "$rc"', "# pass 2\n# fail 0")
  ]);
  const pxTest = posixWrapped.records.find((r) => r.id === "px1").test;
  assert.equal(pxTest?.summary, true);
  assert.equal(pxTest?.incomplete, false);
  assert.equal(pxTest?.failed, false);

  const psWrapped = collect([
    user,
    ...edit,
    ...shell("ps1", "node --test tests; $rc = $LASTEXITCODE; Remove-Item tmp; exit $rc", "# pass 2\n# fail 0")
  ]);
  const psTest = psWrapped.records.find((r) => r.id === "ps1").test;
  assert.equal(psTest?.summary, true);
  assert.equal(psTest?.incomplete, false);
  assert.equal(psTest?.failed, false);

  // 变量名不匹配时不剥离尾部 exit 包装，仍按含 shell 复合符标记 incomplete=true
  const mismatched = collect([
    user,
    ...edit,
    ...shell("mm1", 'node --test tests; rc=$?; exit "$other"', "# pass 2\n# fail 0")
  ]);
  const mmTest = mismatched.records.find((r) => r.id === "mm1").test;
  assert.equal(mmTest?.incomplete, true);
  assert.equal(mmTest?.failed, true);

  // CodeQL ReDoS 负载必须在极短时间内线性完成
  const redosPayload = ";0=$?;rm" + "\t\t;rm".repeat(60);
  const startedAt = performance.now();
  collect([user, ...shell("rd1", `node --test tests${redosPayload}`, "# pass 1\n# fail 0")]);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 100, `ReDoS payload took too long: ${elapsedMs.toFixed(2)}ms`);
});
