import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { acquireFileLease } from "#protocol/file-lease";
import { redactSecretText } from "#protocol/secrets";
import { createCheckpoint } from "#sandbox/workspace-guard";
import { containsSecretLikeInput } from "./policy/input-validation.mjs";
import { safeMutationTarget } from "./session-checkpoint.mjs";
import { diffBuffersSimple } from "./checkpoint-fallback.mjs";
import { loadEquaxisConfig, mergeConfig, validateEquaxisConfig } from "./equaxis-config.mjs";
import { parseSkillFile } from "./skill-store.mjs";

const digest = (buf) => (buf === null ? null : createHash("sha256").update(buf).digest("hex"));
const configTarget = ".equaxis/equaxis.json";
const denied =
  /^(?:src\/(?:policy|harness|config|equaxis-config|session-checkpoint|refine-store|rsi-engine|scheduled-tasks-store|user-notifier)|packages\/(?:protocol|sandbox)\/|\.pi\/|\.equaxis\/(?!instructions\.md$)|\.github\/workflows\/|desktop\/src\/main\/|package(?:-lock)?\.json$)/i;
const doc = /^(?:AGENTS\.md|CLAUDE\.md|EQUAXIS\.md|\.equaxis\/instructions\.md|docs\/(?:[^/]+\/)*[^/]+\.md)$/;
const skillTargetRe = /^\.equaxis\/skills\/[a-z0-9][a-z0-9_-]{0,63}\/SKILL\.md$/;
const allowedConfig =
  /^(?:memory\.(?:recallLimit|maxContextChars|autoRecall)|compaction\.contextHygiene\.(?:maxPins|maxPinItemBytes|maxPinTotalBytes|maxDiscardedBranches|spillLineLimit|spillByteLimit|headLines|tailLines)|reliability\.costBrake\.(?:warnThresholds|slowToolThresholdMs))$/;

const VALID_KINDS = new Set(["note", "prompt", "file", "config", "skill"]);
const VALID_SOURCES = new Set([
  "manual",
  "agent",
  "friction_miner",
  "trace_analysis",
  "skill_lifecycle",
  "memory_drift",
  "policy_audit"
]);
const SKILL_MCP_FRONTMATTER_RE = /^mcp\s*:/im;

function cleanShortString(value, maxLen = 240) {
  if (typeof value !== "string") return "";
  return redactSecretText(value, { mode: "full" })
    .replace(/[\r\n\0]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanMultilineNote(value, maxLen = 2000) {
  if (typeof value !== "string") return "";
  return redactSecretText(value, { mode: "full" }).replace(/\0/g, "").trim().slice(0, maxLen);
}

/**
 * 显式白名单构造提案证据血缘，杜绝未校验字段透传或凭证泄露。
 */
function sanitizeEvidence(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const traceIds = Array.isArray(raw.traceIds)
    ? [...new Set(raw.traceIds.map((v) => cleanShortString(String(v ?? ""), 80)).filter(Boolean))].slice(0, 12)
    : [];
  const signalIds = Array.isArray(raw.signalIds)
    ? [...new Set(raw.signalIds.map((v) => cleanShortString(String(v ?? ""), 80)).filter(Boolean))].slice(0, 16)
    : [];
  const clusterId = cleanShortString(raw.clusterId, 80);
  const summary = cleanMultilineNote(raw.summary, 600);
  const metrics = {};
  if (raw.metrics && typeof raw.metrics === "object" && !Array.isArray(raw.metrics)) {
    let count = 0;
    for (const [k, v] of Object.entries(raw.metrics)) {
      if (count >= 12) break;
      const key = cleanShortString(k, 48);
      if (!key) continue;
      if (typeof v === "number" && Number.isFinite(v)) {
        metrics[key] = v;
        count += 1;
      }
    }
  }
  if (!traceIds.length && !signalIds.length && !clusterId && !summary && Object.keys(metrics).length === 0) {
    return undefined;
  }
  return {
    ...(clusterId ? { clusterId } : {}),
    ...(traceIds.length ? { traceIds } : {}),
    ...(signalIds.length ? { signalIds } : {}),
    ...(summary ? { summary } : {}),
    ...(Object.keys(metrics).length ? { metrics } : {})
  };
}

function sanitizeSource(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return VALID_SOURCES.has(s) ? s : "agent";
}

function sanitizeOutcome(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const verdict = ["insufficient_data", "improved", "neutral", "degraded"].includes(raw.verdict)
    ? raw.verdict
    : "insufficient_data";
  const pickSlice = (slice) => {
    if (!slice || typeof slice !== "object") return undefined;
    return {
      eventCount: Number(slice.eventCount ?? 0) || 0,
      toolCalls: Number(slice.toolCalls ?? 0) || 0,
      toolErrors: Number(slice.toolErrors ?? 0) || 0,
      toolSuccessRate: Number(slice.toolSuccessRate ?? 1),
      frictionSignals: Number(slice.frictionSignals ?? 0) || 0,
      frictionRate: Number(slice.frictionRate ?? 0) || 0,
      avgToolLatencyMs: Number(slice.avgToolLatencyMs ?? 0) || 0
    };
  };
  return {
    verdict,
    evaluatedAt: cleanShortString(raw.evaluatedAt, 48) || new Date().toISOString(),
    windowHours: Number(raw.windowHours ?? 72) || 72,
    summary: cleanShortString(raw.summary, 320),
    ...(pickSlice(raw.before) ? { before: pickSlice(raw.before) } : {}),
    ...(pickSlice(raw.after) ? { after: pickSlice(raw.after) } : {}),
    ...(raw.deltas && typeof raw.deltas === "object"
      ? {
          deltas: {
            toolSuccessRateDelta: Number(raw.deltas.toolSuccessRateDelta ?? 0) || 0,
            frictionRateDelta: Number(raw.deltas.frictionRateDelta ?? 0) || 0,
            avgToolLatencyDeltaMs: Number(raw.deltas.avgToolLatencyDeltaMs ?? 0) || 0
          }
        }
      : {})
  };
}

function write(file, bytes, mode = 0o600, check = () => true) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(tmp, bytes, { flag: "wx", mode });
  try {
    if (!check()) throw new Error("File changed during approval");
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const save = (file, data) => write(file, JSON.stringify(data, null, 2) + "\n");

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.nlink !== 1 || !stat.isFile() || stat.size > 512 * 1024) throw new Error("Unsafe or oversized file");
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes)) {
    throw new Error("Only UTF-8 text files are supported");
  }
  return bytes;
}

function store(opts, mutate) {
  const root = fs.realpathSync(opts.projectRoot);
  const cfg = loadEquaxisConfig(root);
  if (cfg.refine?.enabled === false) throw new Error("Proposals disabled");
  const dir = resolveProjectRuntimeDir(root, { rawDir: cfg.refine?.rootDir, defaultSubdir: "refine" });
  const normal = resolveProjectRuntimeDir(root, { defaultSubdir: "refine" });
  if (dir !== normal) safeMutationTarget(root, path.join(dir, "proposals.json"));
  const file = path.join(dir, "proposals.json");
  const load = () => {
    if (!fs.existsSync(file)) return [];
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid ledger");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(rows)) throw new Error("Invalid proposal ledger");
    return rows;
  };
  if (!mutate) return load();
  const release = acquireFileLease(path.join(dir, ".refine.lock"));
  if (!release) throw new Error("Another proposal is being reviewed");
  try {
    const rows = load();
    const result = mutate({ rows, root, dir, cfg });
    if (!result?.conflict) save(file, rows);
    return result;
  } finally {
    release();
  }
}

function assertValidSkillContent(content) {
  if (SKILL_MCP_FRONTMATTER_RE.test(content)) {
    throw new Error("Skill proposals cannot declare MCP servers");
  }
  const parsed = parseSkillFile(content, "SKILL.md");
  if (parsed.mcpServers && parsed.mcpServers.length > 0) {
    throw new Error("Skill proposals cannot declare MCP servers");
  }
  if (!parsed.body || parsed.body.trim().length < 4) {
    throw new Error("Skill proposal body must be non-empty");
  }
  return parsed;
}

function validate(root, cfg, row) {
  const { kind, target, content, reason, dotPath, value, title, humanNotes } = row;
  if (containsSecretLikeInput({ target, content, reason, dotPath, value, title, humanNotes })) {
    throw new Error("Credentials are not allowed in proposals");
  }
  if (!VALID_KINDS.has(kind) || typeof target !== "string" || !target.trim()) {
    throw new Error("Invalid proposal");
  }
  if (kind !== "config" && (typeof content !== "string" || Buffer.byteLength(content) > 131072)) {
    throw new Error("Expected text up to 128 KiB");
  }
  if (kind === "note") return null;
  if (kind === "config" && (target !== configTarget || !allowedConfig.test(String(dotPath ?? "")))) {
    throw new Error("Configuration setting is not editable here");
  }
  if (kind === "skill") {
    if (!skillTargetRe.test(target)) {
      throw new Error("Skill target must match .equaxis/skills/<slug>/SKILL.md");
    }
    assertValidSkillContent(content);
  }
  const { absPath, relPath } = safeMutationTarget(root, target, cfg.reliability.protectPaths);
  const normRel = relPath.replaceAll("\\", "/");
  if (
    normRel !== target ||
    /(^|\/)\.env(?:\.|$)/i.test(target) ||
    (kind !== "config" && kind !== "skill" && denied.test(target)) ||
    (kind === "prompt" && !doc.test(target))
  ) {
    throw new Error("Protected proposal target");
  }
  return absPath;
}

function prepare(root, cfg, row) {
  const file = validate(root, cfg, row);
  const original = file ? read(file) : null;
  if (original && containsSecretLikeInput(original.toString())) {
    throw new Error("Target contains credentials");
  }
  let text = row.content;
  if (row.kind === "config") {
    const layer = original ? JSON.parse(original.toString().replace(/^\uFEFF/, "")) : { schemaVersion: 1 };
    const parts = row.dotPath.split(".");
    const key = parts.pop();
    let node = layer;
    for (const part of parts) node = node[part] ??= {};
    if (row.value === undefined) throw new Error("A setting value is required");
    node[key] = row.value;
    validateEquaxisConfig(mergeConfig(cfg, layer), file);
    text = JSON.stringify(layer, null, 2) + "\n";
  }
  const after = Buffer.from(text);
  const diff = redactSecretText(diffBuffersSimple(row.target, original, after)?.patch ?? "", { mode: "full" });
  return { file, original, after, diff, baseSha256: digest(original) };
}

function projectRowPublic(row) {
  const { content: _content, value: _value, ...rest } = row;
  return rest;
}

/**
 * 列出当前项目的全部自改进提案（轻量脱敏视图，不含完整大正文）。
 */
export function listProposals(opts) {
  return store(opts).map(projectRowPublic);
}

/**
 * 读取单条提案详情（含完整 `content` / `value`，供人机协同在线编辑）。
 */
export function getProposalDetail(opts) {
  if (!/^[0-9a-f-]{36}$/.test(String(opts.id ?? ""))) throw new Error("Invalid proposal ID");
  const row = store(opts).find((r) => r.id === opts.id);
  if (!row) throw new Error("Proposal not found");
  return { ...row };
}

/**
 * 创建待人工审核的自改进提案（绝不直接写目标文件）。
 */
export function createProposal(opts) {
  return store(opts, ({ root, cfg, rows }) => {
    const { kind, dotPath, value, reason = "", content } = opts;
    const target = kind === "config" ? configTarget : String(opts.target ?? "").replaceAll("\\", "/");
    const title = cleanShortString(opts.title, 140);
    const source = sanitizeSource(opts.source);
    const evidence = sanitizeEvidence(opts.evidence);
    const fingerprint = cleanShortString(opts.fingerprint, 120);
    const humanNotes = cleanMultilineNote(opts.humanNotes, 1000);
    const row = {
      id: randomUUID(),
      kind,
      target,
      content,
      reason: String(reason ?? ""),
      dotPath,
      value,
      status: "pending",
      createdAt: new Date().toISOString(),
      source,
      ...(title ? { title } : {}),
      ...(evidence ? { evidence } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(humanNotes ? { humanNotes } : {}),
      verification: { status: "unverified" }
    };
    const { baseSha256, diff } = prepare(root, cfg, row);
    Object.assign(row, { baseSha256, diff });
    rows.unshift(row);
    return row;
  });
}

/**
 * 人机协同编辑：允许人类在批准前直接修改待审提案的内容、配置值、理由与批注，并自动重检安全边界与 Diff。
 */
export function editProposal(opts) {
  if (opts.editedBy !== "human" && opts.approvedBy !== "human") {
    throw new Error("Human editor required");
  }
  if (!/^[0-9a-f-]{36}$/.test(String(opts.id ?? ""))) throw new Error("Invalid proposal ID");
  return store(opts, ({ root, cfg, rows }) => {
    const row = rows.find((r) => r.id === opts.id);
    if (!row || row.status !== "pending") throw new Error("Only pending proposals can be edited");
    const candidate = {
      ...row,
      ...(opts.reason !== undefined ? { reason: String(opts.reason) } : {}),
      ...(opts.title !== undefined ? { title: cleanShortString(opts.title, 140) } : {}),
      ...(opts.humanNotes !== undefined ? { humanNotes: cleanMultilineNote(opts.humanNotes, 2000) } : {}),
      ...(row.kind === "config"
        ? (opts.value !== undefined ? { value: opts.value } : {})
        : (opts.content !== undefined ? { content: String(opts.content) } : {}))
    };
    const prepared = prepare(root, cfg, candidate);
    row.reason = candidate.reason;
    if (candidate.title) row.title = candidate.title;
    if (candidate.humanNotes !== undefined) row.humanNotes = candidate.humanNotes;
    if (row.kind === "config") row.value = candidate.value;
    else row.content = candidate.content;
    row.baseSha256 = prepared.baseSha256;
    row.diff = prepared.diff;
    row.editedAt = new Date().toISOString();
    row.verification = { status: "unverified" };
    return projectRowPublic(row);
  });
}

/**
 * 提案写前确定性验证门禁：核对路径白名单、凭证零泄露、基线无并发漂移、配置 Schema 或 Skill 规范，生成可审计验证报告。
 */
export function verifyProposal(opts) {
  if (!/^[0-9a-f-]{36}$/.test(String(opts.id ?? ""))) throw new Error("Invalid proposal ID");
  return store(opts, ({ root, cfg, rows }) => {
    const row = rows.find((r) => r.id === opts.id);
    if (!row) throw new Error("Proposal not found");
    const checks = [];
    let allOk = true;
    const record = (name, ok, detail) => {
      checks.push({ name, ok, detail });
      if (!ok) allOk = false;
    };

    try {
      const file = validate(root, cfg, row);
      record("policy_and_secrets", true, "通过路径白名单与密钥零泄露校验");
      if (row.kind !== "note") {
        const prepared = prepare(root, cfg, row);
        const expectedSha = row.status === "applied" ? row.appliedSha256 : row.baseSha256;
        const currentSha = digest(file ? read(file) : null);
        const aligned = currentSha === expectedSha;
        record(
          "baseline_integrity",
          aligned,
          aligned ? "目标文件 SHA-256 与提案基线一致" : "目标文件已发生外部变更，建议刷新或重新起草提案"
        );
        if (row.kind === "config") {
          record("config_schema", true, `配置键 ${row.dotPath} 通过 Equaxis Schema 校验`);
        }
        if (row.kind === "skill") {
          const parsed = assertValidSkillContent(row.content);
          const hasEvidence =
            Boolean(row.evidence?.traceIds?.length || row.evidence?.clusterId || row.evidence?.summary) ||
            (Array.isArray(parsed.evidence) && parsed.evidence.length > 0);
          const isUpdate = prepared.original !== null;
          if (isUpdate && !hasEvidence) {
            record("skill_evidence_gate", false, "更新已有技能缺少可追溯证据链（建议补充来源 Trace 或理由）");
          } else {
            record("skill_governance", true, `技能 ${parsed.name} 通过无 MCP 声明与结构校验`);
          }
        }
      } else {
        record("note_integrity", true, "备注类提案不直接修改磁盘文件");
      }
    } catch (err) {
      record("validation_error", false, err instanceof Error ? err.message : String(err));
    }

    const verification = {
      status: allOk ? "passed" : "failed",
      checkedAt: new Date().toISOString(),
      summary: allOk
        ? `全部 ${checks.length} 项写前门禁检查通过`
        : checks
            .filter((c) => !c.ok)
            .map((c) => `${c.name}: ${c.detail}`)
            .join("; "),
      checks
    };
    row.verification = verification;
    return { id: row.id, verification, proposal: projectRowPublic(row) };
  });
}

/**
 * 写回某条已应用提案的生效前后窗口归因结果，便于在桌面与 CLI 持续监控退化。
 */
export function recordProposalOutcome(opts) {
  if (!/^[0-9a-f-]{36}$/.test(String(opts.id ?? ""))) throw new Error("Invalid proposal ID");
  return store(opts, ({ rows }) => {
    const row = rows.find((r) => r.id === opts.id);
    if (!row) throw new Error("Proposal not found");
    const outcome = sanitizeOutcome(opts.outcome);
    if (!outcome) throw new Error("Invalid outcome payload");
    row.outcome = outcome;
    return projectRowPublic(row);
  });
}

function review(opts, next) {
  if (opts.approvedBy !== "human") throw new Error("Human review required");
  return store(opts, ({ root, cfg, rows, dir }) => {
    if (!/^[0-9a-f-]{36}$/.test(opts.id)) throw new Error("Invalid proposal ID");
    const row = rows.find((r) => r.id === opts.id);
    const rollback = next === "rolled_back";
    if (!row || row.status !== (rollback ? "applied" : "pending")) throw new Error("Proposal state changed");
    if (opts.humanNotes !== undefined) {
      const cleanedNote = cleanMultilineNote(opts.humanNotes, 2000);
      if (cleanedNote) row.humanNotes = cleanedNote;
    }
    if (next !== "rejected" && row.kind !== "note") {
      const file = validate(root, cfg, row);
      const expected = rollback ? row.appliedSha256 : row.baseSha256;
      const matches = () => validate(root, cfg, row) === file && digest(read(file)) === expected;
      if (!matches()) return { conflict: true };
      const backup = path.join(dir, "backups", row.id + ".json");
      if (fs.lstatSync(path.dirname(backup), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Linked backup directory");
      }
      let bytes;
      if (rollback) {
        const saved = JSON.parse(fs.readFileSync(backup, "utf8"));
        bytes = saved.data === null ? null : Buffer.from(saved.data, "base64");
        if (digest(bytes) !== row.baseSha256) throw new Error("Backup changed");
      } else {
        const prepared = prepare(root, cfg, row);
        if (prepared.diff !== row.diff || prepared.baseSha256 !== expected) return { conflict: true };
        save(backup, { data: prepared.original?.toString("base64") ?? null });
        bytes = prepared.after;
      }
      createCheckpoint({ projectRoot: root, files: [row.target], reason: "refine " + next + " " + row.id });
      if (!matches()) return { conflict: true };
      if (bytes === null) fs.unlinkSync(file);
      else write(file, bytes, fs.statSync(file, { throwIfNoEntry: false })?.mode, matches);
      if (!rollback) row.appliedSha256 = digest(bytes);
    }
    row.status = next;
    row.reviewedAt = new Date().toISOString();
    if (next === "applied") {
      row.appliedAt = row.reviewedAt;
    }
    return row;
  });
}

export const approveAndApplyProposal = (opts) => review(opts, "applied");
export const rejectProposal = (opts) => review(opts, "rejected");
export const rollbackProposal = (opts) => review(opts, "rolled_back");
