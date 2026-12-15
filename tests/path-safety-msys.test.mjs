import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  assertPathInsideBase,
  assertSafePathSegments,
  isSameOrInside,
  normalizeMsysDrivePath,
  resolveSafeRealPath
} from "#protocol/path-safety";
import {
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchesProtectedPath,
  normalizeForPolicy
} from "../src/policy/path-protection.mjs";

function toMsysPath(winPath) {
  const normalized = path.resolve(winPath).replaceAll("\\", "/");
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (!match) return normalized;
  return `/${match[1].toLowerCase()}/${match[2]}`;
}

test("normalizeMsysDrivePath converts /<drive>/... on win32 while preserving UNC and non-win32 POSIX paths", () => {
  assert.equal(normalizeMsysDrivePath("/c/Users/EDY/repo/src/app.ts", "win32"), "C:/Users/EDY/repo/src/app.ts");
  assert.equal(normalizeMsysDrivePath("/D/work/file.txt", "win32"), "D:/work/file.txt");
  assert.equal(normalizeMsysDrivePath("/c/", "win32"), "C:/");
  // UNC paths must NOT be rewritten into drive paths
  assert.equal(normalizeMsysDrivePath("//server/share/file.txt", "win32"), "//server/share/file.txt");
  assert.equal(normalizeMsysDrivePath("//c/share/file.txt", "win32"), "//c/share/file.txt");
  // Non-drive paths and non-Windows platforms remain unchanged
  assert.equal(normalizeMsysDrivePath("/tmp/workspace/a.ts", "win32"), "/tmp/workspace/a.ts");
  assert.equal(normalizeMsysDrivePath("src/app.ts", "win32"), "src/app.ts");
  assert.equal(normalizeMsysDrivePath("/c/Users/EDY/repo/src/app.ts", "linux"), "/c/Users/EDY/repo/src/app.ts");
  assert.equal(normalizeMsysDrivePath("/c/Users/EDY/repo/src/app.ts", "darwin"), "/c/Users/EDY/repo/src/app.ts");
});

test("Windows MSYS /<drive>/... paths inside workspace are not misclassified as escapes and still enforce security boundaries", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-specific MSYS drive path resolution");
    return;
  }

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-msys-path-"));
  const ws = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  const extraRoot = path.join(base, "extra");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(extraRoot, { recursive: true });
  const insideFile = path.join(ws, "src", "app.ts");
  fs.writeFileSync(insideFile, "export const ok = true;\n", "utf8");
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope\n", "utf8");
  fs.writeFileSync(path.join(extraRoot, "shared.txt"), "shared\n", "utf8");
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));

  const msysWs = toMsysPath(ws);
  const msysInsideFile = toMsysPath(insideFile);
  const msysNewFile = toMsysPath(path.join(ws, "src", "new-file.ts"));
  const msysOutsideFile = toMsysPath(path.join(outside, "secret.txt"));
  const msysExtraFile = toMsysPath(path.join(extraRoot, "shared.txt"));
  const msysExtraRoot = toMsysPath(extraRoot);

  // 1. Inside-workspace MSYS paths are accepted (no C:\c\Users\... false-positive escape)
  assert.equal(isSameOrInside(ws, msysInsideFile), true);
  assert.equal(isSameOrInside(msysWs, insideFile), true);
  assert.equal(isSameOrInside(ws, msysOutsideFile), false);

  const checkedExisting = assertPathInsideBase(msysInsideFile, ws);
  assert.equal(checkedExisting.relPath, "src/app.ts");
  assert.equal(checkedExisting.absPath.toLowerCase(), path.resolve(insideFile).toLowerCase());

  const checkedMissing = assertPathInsideBase(msysNewFile, ws);
  assert.equal(checkedMissing.relPath, "src/new-file.ts");

  const resolvedReal = resolveSafeRealPath(msysInsideFile, ws);
  assert.equal(resolvedReal.toLowerCase(), fs.realpathSync.native(insideFile).toLowerCase());

  assert.equal(isOutsideWorkspace(msysInsideFile, ws), false);
  assert.equal(isOutsideWorkspace(msysNewFile, ws), false);
  assert.equal(isOutsideWorkspace(msysOutsideFile, ws), true);
  assert.equal(isOutsideWorkspace(`${msysWs}/../outside/secret.txt`, ws), true);

  // 2. Configured external roots accept MSYS paths symmetrically
  assert.equal(isWithinConfiguredRoot(msysExtraFile, ws, [extraRoot]), true);
  assert.equal(isWithinConfiguredRoot(path.join(extraRoot, "shared.txt"), ws, [msysExtraRoot]), true);
  assert.equal(isWithinConfiguredRoot(msysOutsideFile, ws, [extraRoot]), false);

  // 3. Policy normalization aligns MSYS drive paths with Windows drive paths
  assert.equal(normalizeForPolicy(msysInsideFile), normalizeForPolicy(insideFile));
  assert.equal(matchesProtectedPath(`${msysWs}/.env`, [`${ws.replaceAll("\\", "/")}/.env`]), `${ws.replaceAll("\\", "/")}/.env`);

  // 4. Security invariants stay intact for MSYS paths: escape, symlink bounce, ADS, reserved devices, allowAbsolute=false
  assert.throws(() => assertPathInsideBase(msysOutsideFile, ws), /escapes sandbox root/);
  assert.throws(() => assertSafePathSegments(`${msysWs}/CON.txt`), /reserved device name/);
  assert.throws(() => assertSafePathSegments(`${msysWs}/file.txt:Zone.Identifier`), /alternate data stream/);
  assert.throws(() => assertSafePathSegments(msysInsideFile, { allowAbsolute: false }), /drive path rejected|absolute path rejected/);

  const escapeLink = path.join(ws, "escape-link");
  fs.symlinkSync(outside, escapeLink, "junction");
  assert.throws(() => assertPathInsideBase(`${msysWs}/escape-link/secret.txt`, ws), /Symlink escapes sandbox root/);
  assert.throws(() => assertPathInsideBase(`${msysWs}/escape-link/../src/app.ts`, ws), /Symlink escapes sandbox root/);
});
