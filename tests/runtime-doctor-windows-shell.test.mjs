import assert from "node:assert/strict";
import test from "node:test";
import { formatDoctorReport } from "#observability";
import { formatPrettyDoctorReport } from "../src/cli-formatters.mjs";
import { createEquaxisDoctorRegistry } from "../src/runtime-doctor.mjs";

function shellReport(platform, existsSyncImpl) {
  const { registry, ctx } = createEquaxisDoctorRegistry({
    platform,
    env: { PATH: "C:\\tools;C:\\Program Files\\PowerShell\\7" },
    existsSyncImpl
  });
  // Isolate the probe from credentials, extensions and local protocol adapters.
  for (const { id } of registry.list()) {
    if (id !== "windows-shell") registry.unregister(id);
  }
  return registry.runAll(ctx);
}

test("doctor detects native Win32 busybox.exe as PASS without PowerShell 5.1 warning", () => {
  const report = shellReport("win32", name => name === "C:\\tools\\busybox.exe");
  assert.equal(report.ok, true);
  assert.equal(report.checks[0].warning, undefined);
  assert.match(formatDoctorReport(report), /PASS  Windows sandbox shell: Native Win32 POSIX sh \(busybox\)/);
});

test("doctor uses the sandbox PATH resolver to detect PowerShell 7 without launching it", () => {
  const report = shellReport("win32", name => name === "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.equal(report.ok, true);
  assert.equal(report.checks[0].warning, undefined);
  assert.match(formatDoctorReport(report), /PASS  Windows sandbox shell: PowerShell 7/);
});

test("PowerShell 5.1 fallback gives an actionable warning and keeps the system ready", () => {
  const report = shellReport("win32", () => false);
  assert.equal(report.ok, true);
  assert.equal(report.checks[0].warning, true);
  assert.match(formatDoctorReport(report), /WARN .*5\.1.*winget install Microsoft\.PowerShell/);
  assert.match(formatDoctorReport(report), /READY WITH WARNINGS \(1\)$/);
  assert.match(formatPrettyDoctorReport(report), /READY WITH WARNINGS \(1\)/);
  assert.doesNotMatch(formatPrettyDoctorReport(report), /NOT READY|require attention/);
});

test("other platforms never probe for a Windows shell", () => {
  for (const platform of ["linux", "darwin"]) {
    const report = shellReport(platform, () => assert.fail("unexpected Windows PATH lookup"));
    assert.deepEqual(report.checks, []);
  }
});
