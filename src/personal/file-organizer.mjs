import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { matchesProtectedPath } from "../policy.mjs";

const MAX_PLAN_FILES = 1000;
const PROTECTED_FILENAME_RE = /^(?:\.env(?:\..+)?|auth\.json|vault\.enc\.json|\.vault\.key|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore))$/i;

const CATEGORY_MAP = Object.freeze({
  Documents: new Set(["pdf", "doc", "docx", "txt", "md", "rtf", "odt", "xls", "xlsx", "csv", "tsv", "ppt", "pptx"]),
  Images: new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "heic", "ico"]),
  Media: new Set(["mp3", "wav", "flac", "m4a", "ogg", "mp4", "mkv", "mov", "avi", "webm"]),
  Archives: new Set(["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"]),
  Code: new Set(["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go", "java", "kt", "dart", "json", "yaml", "yml", "toml", "sh", "ps1"])
});

export function resolveOrganizerUndoLogPath({ homeDir } = {}) {
  return resolvePersonalDataPath("organizer-undo-log.jsonl", { homeDir });
}

function sha256File(absPath) {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(absPath);
  hash.update(data);
  return hash.digest("hex");
}

function isInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function classifyCategory(fileName) {
  const ext = path.extname(fileName).replace(/^\./, "").toLowerCase();
  for (const [category, exts] of Object.entries(CATEGORY_MAP)) {
    if (exts.has(ext)) return category;
  }
  return "Other";
}

function isProtectedOrganizeTarget(relPath, fileName) {
  if (PROTECTED_FILENAME_RE.test(fileName)) return true;
  if (matchesProtectedPath(relPath)) return true;
  return false;
}

function buildNonCollidingRelPath(relPath, reservedSet, rootReal) {
  const parsed = path.posix.parse(relPath);
  for (let i = 1; i <= 999; i += 1) {
    const candidate = parsed.dir
      ? `${parsed.dir}/${parsed.name}-${i}${parsed.ext}`
      : `${parsed.name}-${i}${parsed.ext}`;
    const abs = path.resolve(rootReal, candidate);
    if (!reservedSet.has(candidate.toLowerCase()) && !fs.existsSync(abs)) {
      return candidate;
    }
  }
  return null;
}

/**
 * 为非 Git 本地目录生成可预览、可恢复的文件整理方案（只读，不修改磁盘）。
 * 自动跳过符号链接、受保护凭据文件、`.git` / `node_modules` 及零移动项。
 */
export function planFileOrganization(
  rootDir,
  {
    strategy = "by_category",
    includeHidden = false,
    autoRenameConflicts = false,
    customRules = []
  } = {}
) {
  const absRaw = path.resolve(String(rootDir ?? ""));
  if (!absRaw || !fs.existsSync(absRaw)) {
    throw new Error(`Target directory does not exist: ${rootDir}`);
  }
  const rootReal = fs.realpathSync(absRaw);
  const stat = fs.statSync(rootReal);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${rootDir}`);
  }

  const entries = fs.readdirSync(rootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const ops = [];
  const skipped = [];
  const conflicts = [];
  const reservedTargets = new Set();

  for (const entry of entries) {
    if (ops.length >= MAX_PLAN_FILES) break;
    if (entry.name === ".git" || entry.name === "node_modules") {
      skipped.push({ fromRel: entry.name, reason: "system_directory" });
      continue;
    }
    if (!includeHidden && entry.name.startsWith(".")) {
      skipped.push({ fromRel: entry.name, reason: "hidden_entry" });
      continue;
    }
    if (entry.isSymbolicLink()) {
      skipped.push({ fromRel: entry.name, reason: "symlink_skipped" });
      continue;
    }
    if (!entry.isFile()) continue;

    const fromRel = entry.name;
    if (isProtectedOrganizeTarget(fromRel, entry.name)) {
      skipped.push({ fromRel, reason: "protected_file" });
      continue;
    }

    const absFrom = path.join(rootReal, entry.name);
    const st = fs.statSync(absFrom);
    let targetDir = "";

    if (strategy === "by_date") {
      const dt = st.mtime;
      targetDir = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
    } else if (strategy === "custom" && Array.isArray(customRules)) {
      const matched = customRules.find((rule) => {
        const ext = path.extname(entry.name).replace(/^\./, "").toLowerCase();
        return Array.isArray(rule?.extensions) && rule.extensions.map((e) => String(e).toLowerCase()).includes(ext);
      });
      targetDir = matched && typeof matched.folder === "string" && matched.folder.trim()
        ? matched.folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
        : classifyCategory(entry.name);
    } else {
      targetDir = classifyCategory(entry.name);
    }

    if (!targetDir || targetDir.includes("..") || path.isAbsolute(targetDir)) {
      skipped.push({ fromRel, reason: "invalid_target_folder" });
      continue;
    }

    let toRel = `${targetDir}/${entry.name}`;
    const absTo = path.resolve(rootReal, toRel);
    if (!isInsideRoot(rootReal, absTo)) {
      skipped.push({ fromRel, reason: "target_outside_root" });
      continue;
    }

    const collides = reservedTargets.has(toRel.toLowerCase()) || fs.existsSync(absTo);
    if (collides) {
      if (autoRenameConflicts) {
        const renamed = buildNonCollidingRelPath(toRel, reservedTargets, rootReal);
        if (!renamed) {
          conflicts.push({ fromRel, toRel, reason: "target_exists" });
          continue;
        }
        toRel = renamed;
      } else {
        conflicts.push({ fromRel, toRel, reason: "target_exists" });
        continue;
      }
    }

    reservedTargets.add(toRel.toLowerCase());
    ops.push({
      fromRel,
      toRel,
      category: targetDir,
      sizeBytes: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      sha256: sha256File(absFrom)
    });
  }

  return {
    ok: true,
    planId: `plan_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    rootDir: rootReal,
    strategy,
    ops,
    skipped,
    conflicts
  };
}

function moveFileSafely(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(src);
  }
}

/**
 * 执行整理方案并将每一条成功移动记录（含 `sha256` / `mtimeMs`）以追加式写入 `organizer-undo-log.jsonl`。
 * 遇同名目标已存在或源文件哈希变更时显式跳过并报告，绝不静默覆写用户文件。
 */
export function applyFileOrganization(plan, { homeDir, undoLogPath } = {}) {
  if (!plan || !plan.rootDir || !Array.isArray(plan.ops)) {
    throw new Error("Valid file organization plan is required");
  }
  const rootReal = fs.realpathSync(path.resolve(plan.rootDir));
  const logPath = undoLogPath ? path.resolve(undoLogPath) : resolveOrganizerUndoLogPath({ homeDir });
  const txId = `orgtx_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const appliedAt = new Date().toISOString();

  const applied = [];
  const skipped = [];
  const failed = [];

  withFileLeaseSync(`${logPath}.lock`, () => {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    for (const op of plan.ops) {
      const absFrom = path.resolve(rootReal, op.fromRel);
      const absTo = path.resolve(rootReal, op.toRel);
      if (!isInsideRoot(rootReal, absFrom) || !isInsideRoot(rootReal, absTo)) {
        failed.push({ ...op, reason: "outside_root" });
        continue;
      }
      if (!fs.existsSync(absFrom)) {
        skipped.push({ ...op, reason: "source_missing" });
        continue;
      }
      if (fs.existsSync(absTo)) {
        skipped.push({ ...op, reason: "destination_exists" });
        continue;
      }
      try {
        const currentHash = sha256File(absFrom);
        if (op.sha256 && currentHash !== op.sha256) {
          skipped.push({ ...op, reason: "source_modified_since_plan", currentHash });
          continue;
        }
        const st = fs.statSync(absFrom);
        moveFileSafely(absFrom, absTo);
        const record = {
          type: "move",
          txId,
          appliedAt,
          rootDir: rootReal,
          fromRel: op.fromRel,
          toRel: op.toRel,
          sha256: currentHash,
          sizeBytes: st.size,
          mtimeMs: Math.floor(st.mtimeMs)
        };
        fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
        applied.push(record);
      } catch (err) {
        failed.push({ ...op, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  return {
    ok: failed.length === 0,
    txId,
    appliedAt,
    rootDir: rootReal,
    undoLogPath: logPath,
    applied,
    skipped,
    failed
  };
}

/**
 * 可恢复事务回滚（Recoverable Transaction Undo）：
 * 逆序还原指定 `txId` 的移动记录；逐项校验目标存在性、目标 `sha256` 未被后续修改、原路径无新建同名文件冲突。
 * 冲突或已修改项显式跳过并逐条报告，绝不静默覆写或丢弃用户新内容。
 */
export function undoFileOrganization({ txId, homeDir, undoLogPath } = {}) {
  const cleanTxId = String(txId ?? "").trim();
  if (!cleanTxId) throw new Error("txId is required for undo");
  const logPath = undoLogPath ? path.resolve(undoLogPath) : resolveOrganizerUndoLogPath({ homeDir });
  if (!fs.existsSync(logPath)) {
    return { ok: false, txId: cleanTxId, error: "undo_log_not_found", restored: [], conflicts: [], missing: [], errors: [] };
  }

  return withFileLeaseSync(`${logPath}.lock`, () => {
    const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const records = [];
    let alreadyUndone = false;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed?.txId !== cleanTxId) continue;
        if (parsed.type === "undo_done") alreadyUndone = true;
        if (parsed.type === "move") records.push(parsed);
      } catch {
        // catch-ok: ignore corrupted trailing JSONL lines safely
      }
    }

    if (records.length === 0) {
      return { ok: false, txId: cleanTxId, error: "tx_not_found", restored: [], conflicts: [], missing: [], errors: [] };
    }
    if (alreadyUndone) {
      return { ok: true, txId: cleanTxId, alreadyUndone: true, restored: [], conflicts: [], missing: [], errors: [] };
    }

    const restored = [];
    const conflicts = [];
    const missing = [];
    const errors = [];

    for (const rec of records.slice().reverse()) {
      const rootReal = fs.realpathSync(path.resolve(rec.rootDir));
      const absFrom = path.resolve(rootReal, rec.fromRel);
      const absTo = path.resolve(rootReal, rec.toRel);
      if (!isInsideRoot(rootReal, absFrom) || !isInsideRoot(rootReal, absTo)) {
        errors.push({ ...rec, reason: "outside_root" });
        continue;
      }
      if (!fs.existsSync(absTo)) {
        missing.push({ fromRel: rec.fromRel, toRel: rec.toRel, reason: "moved_target_missing" });
        continue;
      }
      if (fs.existsSync(absFrom)) {
        conflicts.push({
          fromRel: rec.fromRel,
          toRel: rec.toRel,
          reason: "skipped_source_conflict"
        });
        continue;
      }
      const actualHash = sha256File(absTo);
      if (actualHash !== rec.sha256) {
        conflicts.push({
          fromRel: rec.fromRel,
          toRel: rec.toRel,
          reason: "skipped_modified",
          expectedSha256: rec.sha256,
          actualSha256: actualHash
        });
        continue;
      }
      try {
        moveFileSafely(absTo, absFrom);
        restored.push({ fromRel: rec.fromRel, toRel: rec.toRel, sha256: actualHash });
      } catch (err) {
        errors.push({ fromRel: rec.fromRel, toRel: rec.toRel, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        type: "undo_done",
        txId: cleanTxId,
        undoneAt: new Date().toISOString(),
        restoredCount: restored.length,
        conflictCount: conflicts.length,
        missingCount: missing.length
      })}\n`,
      { encoding: "utf8", mode: 0o600 }
    );

    return {
      ok: errors.length === 0,
      txId: cleanTxId,
      restored,
      conflicts,
      missing,
      errors
    };
  });
}
