import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Loaded through jiti so the module's own extensionless imports resolve the way
// the app resolves them (tsconfig moduleResolution: "bundler"); bare
// `import("./path-security.ts")` only works while that file has no imports.
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url, { tsconfigPaths: true }).import("./path-security.ts");
}

async function loadFileAccess() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url, { tsconfigPaths: true }).import("./file-access.ts");
}

test("rejects an existing path that escapes an allowed root through a symlink", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const link = path.join(allowed, "link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "secret.txt");
  const roots = new Set([allowed]);

  assert.equal(isPathWithinRoots(target, roots), true);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});

test("rejects Windows UNC paths, drive-relative paths, trailing dot/space spoofing, NUL bytes, and ADS", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const { isExistingFilePathAllowed, isFilePathAllowed } = await loadFileAccess();

  const winRoots = new Set(["C:\\Users\\dev\\repo", "D:/Projects/app"]);
  const posixRoots = new Set(["/srv/repo"]);

  // Valid paths still pass (case-insensitive & separator-agnostic on Windows paths, dotfiles allowed)
  assert.equal(isPathWithinRoots("c:/users/dev/repo/src/.env", winRoots), true);
  assert.equal(isFilePathAllowed("D:\\Projects\\app\\README.md", winRoots), true);
  assert.equal(isPathWithinRoots("/srv/repo/.gitignore", posixRoots), true);

  // UNC and Win32 device namespace paths must be rejected even if present in roots
  const uncRoots = new Set(["\\\\server\\share\\repo", "//server/share/repo", "C:\\Users\\dev\\repo"]);
  for (const uncTarget of [
    "\\\\server\\share\\repo\\secret.txt",
    "//server/share/repo/secret.txt",
    "\\\\?\\C:\\Users\\dev\\repo\\secret.txt",
    "\\\\.\\C:\\Users\\dev\\repo\\secret.txt",
    "\\/server/share/repo/secret.txt",
    "/\\server\\share\\repo\\secret.txt",
  ]) {
    assert.equal(isPathWithinRoots(uncTarget, uncRoots), false, `expected UNC/device reject: ${uncTarget}`);
    assert.equal(isFilePathAllowed(uncTarget, uncRoots), false, `expected file-access UNC reject: ${uncTarget}`);
  }

  // Drive-relative and plain relative paths must never resolve against process.cwd()
  const cwdRoots = new Set([process.cwd(), "C:\\Users\\dev\\repo"]);
  for (const relTarget of ["C:foo", "c:package.json", "C:", "D:../secret", "relative/file.txt"]) {
    assert.equal(isPathWithinRoots(relTarget, cwdRoots), false, `expected relative/drive-rel reject: ${relTarget}`);
    assert.equal(isExistingPathWithinRoots(relTarget, cwdRoots), false);
  }

  // Trailing dots and spaces on segments (Win32 normalization bypass attempts)
  for (const spoofed of [
    "C:\\Users\\dev\\repo\\secret.txt.",
    "C:\\Users\\dev\\repo\\secret.txt ",
    "C:\\Users\\dev\\repo\\sub.\\file.txt",
    "C:\\Users\\dev\\repo\\sub \\file.txt",
    "C:\\Users\\dev\\repo\\...",
    "/srv/repo/secret.txt.",
    "/srv/repo/secret.txt ",
    "/srv/repo/sub./file.txt",
  ]) {
    assert.equal(isPathWithinRoots(spoofed, new Set([...winRoots, ...posixRoots])), false, `expected trailing dot/space reject: ${spoofed}`);
  }

  // NUL bytes / control characters & Windows ADS
  for (const malformed of [
    "C:\\Users\\dev\\repo\\file.txt\0.png",
    "/srv/repo/file.txt\0.png",
    "C:\\Users\\dev\\repo\\file\n.txt",
    "C:\\Users\\dev\\repo\\file.txt::$DATA",
    "C:\\Users\\dev\\repo\\file.txt:stream",
  ]) {
    assert.equal(isPathWithinRoots(malformed, new Set([...winRoots, ...posixRoots])), false, `expected malformed reject: ${malformed}`);
  }

  // Existing path check rejects trailing dot/space & drive-relative before touching realpath
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-winsec-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realFile = path.join(base, "notes.txt");
  fs.writeFileSync(realFile, "ok", "utf8");
  const tmpRoots = new Set([base]);
  assert.equal(isExistingFilePathAllowed(realFile, tmpRoots), true);
  assert.equal(isExistingFilePathAllowed(`${realFile}.`, tmpRoots), false);
  assert.equal(isExistingFilePathAllowed(`${realFile} `, tmpRoots), false);
  assert.equal(isExistingFilePathAllowed(`${realFile}\0`, tmpRoots), false);
});
