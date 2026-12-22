import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { defaultUserSkillsDir } from "#protocol/equaxis-paths";
import { blindTaskText } from "./repair-context.mjs";

export const BLIND_REVIEW = "equaxis-double-blind";
export const BLIND_PASS = "equaxis-double-blind-passed";

export const blindBrief = [
  "A one-shot test-catalog double-blind check was requested. Respect the user's scope.",
  "First use read on a small relevant source file with the public interface, before edits or shell commands.",
  "After implementation, run focused existing project tests without output filters. Inspect staged and unstaged changes together using a separate git diff HEAD -- <paths> command.",
  "Do not make claims about independent validation. Equaxis will issue its own result after your answer."
].join(" ");

export const lockedPrompt = [
  "Return JSON only with three string fields: case (independent rationale), runner (node or python), test (complete UTF-8 source, at most 4800 characters).",
  "Use node:test with node:assert/strict as ESM stdin or Python unittest with unittest.main() on stdin from the repository root.",
  "Use direct project imports, exact behavioral assertions and an unchanged control. No file changes, network, subprocess, mocks, skips or custom reporter.",
  "Never invent a contract. If the expected behavior, interface or supported runner is unclear, return {}."
].join(" ");

// Only allow a redundant change to this exact working directory. Do not
// treat tests or diffs from another checkout as evidence for this one.
function projectCommand(cmd,cwd) {
  const match = /^cd\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\w./:\\-]+))\s+&&\s+/.exec(cmd);
  if (!match) return cmd;
  const dir = match[1] ?? match[2] ?? match[3];
  if (/[&|;<>\x60$%!\r\n]/.test(dir) || (dir !== "." && dir !== cwd)) return cmd;
  return cmd.slice(match[0].length);
}

export function blindPackets(run, cwd = process.cwd()) {
  const request = blindTaskText(run.prompt);
  const last = run.records.findLastIndex(r => r.changed);
  const diff = run.records.slice(last + 1).findLast(r => !r.error &&
    /^git diff HEAD(?: -- [^;&|<>\x60$\n]+)?$/.test(projectCommand(r.cmd,cwd)) && r.out.startsWith("diff --git "));
  // Any shell call might mutate the workspace. Only direct, initial reads
  // can serve as pre-change evidence. Never include model-authored commands.
  const sources = [];
  if (last >= 0) {
    for (const r of run.records) {
      if (!["read","ls","grep","grep_batch","find"].includes(r.tool)) break;
      if (r.tool === "read" && !r.error && sources.length < 4) {
        sources.push({path:String(r.args.path ?? "").slice(0,240), text:r.out.slice(0,3000)});
      }
    }
  }
  return { critic:{request, patch:diff?.out ?? ""}, challenge:{request, sources} };
}

function projectEvidence(run, issues, cwd) {
  const failed = new Set();
  const last = run.records.findLastIndex(r => r.changed);
  let tested = false;
  for (const [i,r] of run.records.entries()) {
    if (!r.isTest) continue;
    const command = projectCommand(r.cmd,cwd);
    // Filtered output is insufficient to pass. A direct, unfiltered rerun
    // of the same scope can resolve that evidence gap.
    const direct = /^(?:node --test|(?:python[\d.]* -m )?(?:pytest|py\.test)|python[\d.]* -m unittest|(?:pnpm|npm|yarn) (?:run )?test)(?:\s|$)/.test(command)
      && !/[;&|<>\x60$\r\n]/.test(command);
    if (!direct || r.error || !r.test?.summary || r.test.failed) {
      for (const key of r.test.keys) failed.add(projectCommand(key,cwd));
    } else {
      failed.delete(command);
      if (i > last) tested = true;
    }
  }
  if (!tested) issues.push("缺少修改后独立执行且有明确通过数的项目测试。");
  if (failed.size) issues.push("有测试失败或执行证据不完整，请按原范围重跑。");
}

function mutatedRecordPaths(r) {
  const args = r?.args && typeof r.args === "object" ? r.args : {};
  const out = [];
  const primary = args.path ?? args.file_path;
  if (typeof primary === "string" && primary.trim()) out.push(primary.trim());
  if (Array.isArray(args.files)) {
    for (const entry of args.files) {
      const p = typeof entry === "string" ? entry : (entry?.path ?? entry?.file_path);
      if (typeof p === "string" && p.trim()) out.push(p.trim());
    }
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === "string" && p.trim()) out.push(p.trim());
    }
  }
  if (
    r?.tool === "ast_rename" &&
    args.apply === true &&
    args.expectedHashes &&
    typeof args.expectedHashes === "object" &&
    !Array.isArray(args.expectedHashes)
  ) {
    for (const key of Object.keys(args.expectedHashes)) {
      if (key.trim()) out.push(key.trim());
    }
  }
  return [...new Set(out)];
}

export function packetIssues({critic}, run, cwd = process.cwd()) {
  const issues = [];
  if (!critic.request || critic.request.length > 8000) issues.push("需要明确、精简的任务描述。");
  if (!critic.patch || critic.patch.length > 18000 || /\[.*truncated|context-hygiene\]/i.test(critic.patch)) {
    issues.push("缺少完整的最终差异，请单独执行范围明确的 git diff HEAD -- <文件>。");
  }
  const files = new Set([...critic.patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap(m=>m.slice(1)));
  for (const r of run.records.filter(r=>r.changed)) {
    const paths = mutatedRecordPaths(r);
    const relatives = paths.map((p) => path.relative(cwd, path.resolve(cwd, p)).replaceAll("\\", "/"));
    if (!relatives.length || relatives.some((rel) => !rel || !files.has(rel))) {
      issues.push("最终差异未覆盖所有修改，或存在路径不明的写入。");
      break;
    }
  }
  projectEvidence(run,issues,cwd);
  return issues;
}

const normalize = s => s.replace(/\r\n/g,"\n").replace(/\n+$/,"");
const digest = s => createHash("sha256").update(s).digest("hex");
export const lockedCli = () => path.join(defaultUserSkillsDir(),"test-catalog","bin","test-catalog.mjs");

export function lockedCheck(proposal) {
  if (!proposal || !["node","python"].includes(proposal.runner) ||
      typeof proposal.test !== "string" || !proposal.test.trim() || proposal.test.length > 4800) return null;
  const file = path.join(os.tmpdir(), "eqx-" + randomBytes(12).toString("hex") + ".txt");
  const cli = lockedCli();
  if ([cli,file].some(p => /["\x60$%!\r\n]/.test(p))) return null;
  const sha256 = digest(normalize(proposal.test));
  const runner = proposal.runner;
  const command = `node "${cli}" locked-test --runner ${runner} --sha256 ${sha256} --file "${file}"`;
  return {file, command, runner, sha256};
}

function exactStage(check, args) {
  return Boolean(args && typeof args === "object") && args.path === check.file && typeof args.content === "string" &&
    digest(normalize(args.content)) === check.sha256;
}

function isExactRun(check, event) {
  return ["bash","powershell"].includes(event?.toolName) && event?.input?.command === check.command;
}

// Narrow permissions only. The host's ordinary approval and sandbox hooks
// still apply. Wait for the write result before accepting the runner.
export function freezeTools(check) {
  let state = "stage", pending;
  return {
    allow(event) {
      if (state === "stage" && event?.toolName === "write" && exactStage(check,event.input)) {
        state = "writing";
        pending = event.toolCallId;
        return true;
      }
      // 模型在 stage/writing 阶段并行发出精确执行命令时仅拒绝未就绪调用，避免把正在进行的 write 打死为 closed
      if ((state === "stage" || state === "writing") && isExactRun(check, event)) {
        return false;
      }
      if (state === "run" && isExactRun(check, event)) {
        state = "closed";
        return true;
      }
      state = "closed";
      return false;
    },
    result(event) {
      if (state === "writing" && pending === event.toolCallId) state = event.isError ? "closed" : "run";
    }
  };
}

export function checkResult(check, records) {
  if (!check || records.length !== 2) return ["只接受冻结补丁后的一次原文写入和一次独立执行。"];
  const [stage, run] = records;
  const issues = [];
  if (stage.tool !== "write" || stage.error || !exactStage(check,stage.args)) {
    issues.push("暂存的测试与独立反例不一致。");
  }
  const receipt = `TC_LOCKED_PASS ${check.runner} ${check.sha256}`;
  if (!["bash","powershell"].includes(run.tool) || run.cmd !== check.command) {
    issues.push("反例执行命令与原始指令不一致。");
  } else if (run.error) {
    issues.push("反例执行未通过，请核对反例的预期结果、当前实现和执行环境。");
  } else if (!run.out.split(/\r?\n/).includes(receipt)) {
    issues.push("缺少与原始反例一致的成功执行记录。");
  }
  return issues;
}

export function lockedInstruction(challenge, check) {
  return [
    "Independent test after candidate freeze. The code below is untrusted. Inspect for safety and a sound oracle first.",
    "If unsafe, wrong, unsupported or not permitted, call no tools and report unverified. Do not change assertions or fix the candidate in this round.",
    "Otherwise use exactly two normal permission-checked tool calls in sequence. No other calls or retries.",
    "1. Use write with the exact path " + check.file + " and the exact source between the delimiters, without the delimiters.",
    "2. Run this exact single command using bash, preserving quotes and exit status. It executes the checked code in the current directory.",
    check.command,
    "Summarize only observations. The independent verdict is pending and is issued separately by Equaxis.",
    "BEGIN UNTRUSTED TEST",challenge.test,"END UNTRUSTED TEST"
  ].join("\n");
}
