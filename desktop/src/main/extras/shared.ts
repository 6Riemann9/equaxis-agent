import fs from "node:fs";
import path from "node:path";

/**
 * Windows 下短暂文件句柄冲突（AV/索引器 EPERM/EBUSY/EACCES）时有界重试 renameSync。
 */
export function renameSyncWithRetry(srcPath: string, destPath: string): void {
  const retryable = new Set(["EPERM", "EBUSY", "EACCES"]);
  const maxAttempts = process.platform === "win32" ? 6 : 2;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (attempt >= maxAttempts || !code || !retryable.has(code)) {
        throw err;
      }
      Atomics.wait(sleeper, 0, 0, Math.min(40, attempt * 8));
    }
  }
}

/**
 * 原子写入 JSON 文件（写入同目录临时文件后 rename 覆盖目标文件）。
 */
export function atomicWriteJsonFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSyncWithRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // catch-ok: 原子写入失败后的临时文件清理为 best-effort，外层立即抛出原始写入异常
    }
    throw err;
  }
}

/**
 * 安全读取并解析 JSON 对象文件；文件缺失、损坏或顶层非普通对象时返回 null（自动剥离 UTF-8 BOM）。
 */
export function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
