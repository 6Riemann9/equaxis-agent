import fs from "node:fs";
import path from "node:path";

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
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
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
 * 安全读取并解析 JSON 对象文件；文件缺失、损坏或顶层非普通对象时返回 null。
 */
export function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
