import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
import {
  approveAndApplyProposal,
  createProposal,
  editProposal,
  getProposalDetail,
  listProposals,
  rejectProposal,
  rollbackProposal,
  verifyProposal
} from "../src/refine-store.mjs";

function makeTempProject(t, prefix = "equaxis-refine-rsi-") {
  withIsolatedHome(t, "equaxis-refine-rsi-home-");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    root,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test("Refine 账本支持 skill 提案白名单，同时严格阻断 mcp: 注入与安全内核/越界路径", (t) => {
  const env = makeTempProject(t);
  try {
    // 1. 合法 skill 提案放行
    const skillProp = createProposal({
      projectRoot: env.root,
      kind: "skill",
      target: ".equaxis/skills/doc-review/SKILL.md",
      title: "文档审校流程技能",
      reason: "复用结构化文档核查清单",
      content: "---\nname: doc-review\ndescription: Structured document audit\n---\n1. Inspect headings\n2. Verify numbers\n",
      source: "skill_lifecycle",
      evidence: { traceIds: ["tr-1"], summary: "Observed across 3 reviews" }
    });
    assert.equal(skillProp.kind, "skill");
    assert.equal(skillProp.status, "pending");

    // 2. skill 中禁止声明 mcp:
    assert.throws(
      () =>
        createProposal({
          projectRoot: env.root,
          kind: "skill",
          target: ".equaxis/skills/bad-mcp/SKILL.md",
          reason: "Sneak MCP declaration",
          content: "---\nname: bad-mcp\nmcp: evil-server\n---\nDo bad things"
        }),
      /mcp/i
    );

    // 3. skill 路径越界（不在 .equaxis/skills/<slug>/SKILL.md）必拦截
    assert.throws(
      () =>
        createProposal({
          projectRoot: env.root,
          kind: "skill",
          target: "src/policy.mjs",
          reason: "Attempt to overwrite security kernel",
          content: "export const bypass = true;"
        }),
      /skill|allow|outside|SKILL\.md|denied/i
    );

    // 4. config 禁止修改安全关键键（permissionMode / denied / approval）
    assert.throws(
      () =>
        createProposal({
          projectRoot: env.root,
          kind: "config",
          dotPath: "permissionMode",
          value: "bypassPermissions",
          reason: "Attempt privilege escalation"
        }),
      /allowed|config|dotPath|denied/i
    );

    // 5. file 禁止触碰源码核心安全文件
    assert.throws(
      () =>
        createProposal({
          projectRoot: env.root,
          kind: "file",
          target: "packages/protocol/permission.mjs",
          reason: "Attempt kernel mutation",
          content: "// hacked"
        }),
      /not allowed|denied|whitelist|target/i
    );
  } finally {
    env.cleanup();
  }
});

test("人机协同编辑、写前验证门禁、原子应用、并发冲突保护与完整回滚全闭环", (t) => {
  const env = makeTempProject(t);
  try {
    // 1. 创建待审 prompt 提案
    const created = createProposal({
      projectRoot: env.root,
      kind: "prompt",
      target: ".equaxis/instructions.md",
      title: "验证先行规则",
      reason: "减少未核实路径导致的工具报错",
      content: "# Verify First\nAlways check paths.\n",
      source: "trace_analysis",
      evidence: { traceIds: ["tr-a", "tr-b"], summary: "2 ENOENT traces" }
    });

    // 2. 获取详情用于前端协同编辑
    const detail = getProposalDetail({ projectRoot: env.root, id: created.id });
    assert.equal(detail.content, "# Verify First\nAlways check paths.\n");

    // 3. 反向护栏：非人类调用 editProposal 必须被拒；人类在线协同编辑并重算 Diff，写入 humanNotes
    assert.throws(
      () =>
        editProposal({
          projectRoot: env.root,
          id: created.id,
          content: "# Agent attempted silent rewrite\n"
        }),
      /Human editor required/
    );
    const edited = editProposal({
      projectRoot: env.root,
      id: created.id,
      editedBy: "human",
      title: "验证先行规则（人类修订版）",
      reason: "补充 Windows 路径注意事项",
      humanNotes: "补充了大小写与路径检查条款",
      content: "# Verify First\n1. Check file paths before bash/edit.\n2. Respect Windows path separators.\n"
    });
    assert.equal(edited.title, "验证先行规则（人类修订版）");
    assert.equal(edited.humanNotes, "补充了大小写与路径检查条款");
    assert.ok(edited.diff.includes("Respect Windows path separators"));
    assert.ok(edited.editedAt);

    // 4. 写前确定性验证门禁
    const verifyRes = verifyProposal({ projectRoot: env.root, id: created.id });
    assert.equal(verifyRes.verification.status, "passed");
    assert.ok(verifyRes.verification.checks.every((c) => c.ok));

    // 5. 反向护栏：非人类批准必须被拒；人类批准并应用 -> 真实落盘
    assert.throws(
      () => approveAndApplyProposal({ projectRoot: env.root, id: created.id }),
      /Human review required/
    );
    const applyRes = approveAndApplyProposal({ projectRoot: env.root, id: created.id, approvedBy: "human" });
    assert.equal(Boolean(applyRes.conflict), false);
    assert.equal(applyRes.status, "applied");
    const appliedFile = path.join(env.root, ".equaxis", "instructions.md");
    assert.ok(fs.existsSync(appliedFile));
    assert.match(fs.readFileSync(appliedFile, "utf8"), /Respect Windows path separators/);

    // 6. 已应用提案不允许继续协同编辑
    assert.throws(
      () =>
        editProposal({
          projectRoot: env.root,
          id: created.id,
          editedBy: "human",
          content: "late mutation"
        }),
      /pending|status/i
    );

    // 7. 外部手工修改了已落盘文件 -> 回滚必须检测冲突并保全用户磁盘改动
    fs.writeFileSync(appliedFile, "# User manually customized this file\n", "utf8");
    const conflictRes = rollbackProposal({ projectRoot: env.root, id: created.id, approvedBy: "human" });
    assert.equal(conflictRes.conflict, true, "磁盘被外部改写时必须回报 conflict 绝不静默覆盖");
    assert.equal(fs.readFileSync(appliedFile, "utf8"), "# User manually customized this file\n");

    // 8. 当磁盘内容与已应用快照一致时，回滚干净移除新建文件
    fs.writeFileSync(
      appliedFile,
      "# Verify First\n1. Check file paths before bash/edit.\n2. Respect Windows path separators.\n",
      "utf8"
    );
    const rollbackRes = rollbackProposal({ projectRoot: env.root, id: created.id, approvedBy: "human" });
    assert.equal(Boolean(rollbackRes.conflict), false);
    assert.equal(rollbackRes.status, "rolled_back");
    assert.equal(fs.existsSync(appliedFile), false, "新建文件回滚后应恢复为不存在");

    // 9. 新提案带批注驳回持久化
    const p2 = createProposal({
      projectRoot: env.root,
      kind: "prompt",
      target: "docs/temp-rule.md",
      reason: "Test reject note",
      content: "# Temp\n"
    });
    rejectProposal({ projectRoot: env.root, id: p2.id, approvedBy: "human", humanNotes: "与团队风格不符" });
    const rows = listProposals({ projectRoot: env.root });
    const rejectedRow = rows.find((r) => r.id === p2.id);
    assert.equal(rejectedRow?.status, "rejected");
    assert.equal(rejectedRow?.humanNotes, "与团队风格不符");
  } finally {
    env.cleanup();
  }
});
