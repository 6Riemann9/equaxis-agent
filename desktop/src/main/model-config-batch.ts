import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tightenWindowsAclBestEffort } from "./credential-vault.js";
import { renameSyncWithRetry } from "./extras/shared.js";

function readCurrent(file: string): Buffer | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error("Expected a regular settings file at " + file);
    return fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameBytes(file: string, bytes: Buffer | null): boolean {
  const now = readCurrent(file);
  return bytes === null ? now === null : Boolean(now?.equals(bytes));
}

/**
 * Prepare the complete edit before replacing any file. Each rename is atomic.
 * On failure, undo only replacements still holding the bytes we wrote.
 */
export function saveModelDocuments(documents: ReadonlyMap<string, unknown>, personal = false) {
  const tempFiles = new Set<string>();
  const committed: Array<{ file: string; previous: Buffer | null; next: Buffer }> = [];
  function stage(file: string, data: Buffer) {
    const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + randomUUID() + ".tmp");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(tmp, "wx", 0o600);
    tempFiles.add(tmp);
    try {
      if (personal) tightenWindowsAclBestEffort(tmp);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return tmp;
  }
  try {
    const pending = Array.from(documents, ([file, document]) => {
      const previous = readCurrent(file);
      if (previous) {
        let old;
        try { old = JSON.parse(previous.toString("utf8").replace(/^\uFEFF/, "")); }
        catch { throw new Error("Invalid JSON in " + file); }
        if (!old || typeof old !== "object" || Array.isArray(old)) throw new Error("Invalid settings in " + file);
      }
      const next = Buffer.from(JSON.stringify(document, null, 2) + "\n");
      return { file, previous, next, tmp: stage(file, next) };
    });
    for (const item of pending) {
      if (!sameBytes(item.file, item.previous)) throw new Error("Settings changed. Reload " + item.file);
      renameSyncWithRetry(item.tmp, item.file);
      tempFiles.delete(item.tmp);
      committed.push(item);
    }
  } catch (error) {
    const failed: string[] = [];
    for (const { file, previous, next } of committed.reverse()) {
      try {
        if (!sameBytes(file, next)) {
          failed.push(file);
        } else if (previous) {
          const tmp = stage(file, previous);
          renameSyncWithRetry(tmp, file);
          tempFiles.delete(tmp);
        } else {
          fs.unlinkSync(file);
        }
      } catch {
        failed.push(file);
      }
    }
    if (failed.length) throw new Error("Could not restore changed settings. Review " + failed.join(", "));
    throw error;
  } finally {
    for (const tmp of tempFiles) fs.rmSync(tmp, { force: true });
  }
}
