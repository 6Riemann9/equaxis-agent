import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sbx-write-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

test("sandbox write preflight is read-only, uses the authorized workspace and tolerates older engines", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-write-conditions-"));
  const cwd = path.join(root, "current");
  const other = path.join(root, "other");
  for (const dir of [cwd, other]) fs.mkdirSync(dir);
  const runtime = new DesktopRuntime({
    repoRoot, defaultCwd: cwd, settingsFile: path.join(root, "settings.json"),
    piAgentHomeDir: root, autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const overview = () => runtime.invokeRpc("privacyOverview", { cwd });
  const before = fs.readdirSync(cwd);
  await assert.rejects(runtime.invokeRpc("privacyOverview", { cwd: other }), /Unauthorized workspace/);
  let expected;
  if (process.platform === "win32") {
    const health = await runtime.nativeClient.health();
    expected = "unknown";
    if (health.ok) {
      try {
        expected = await runtime.nativeClient.request("sandbox.writeConditions", { cwd });
        assert.ok(["ready", "limited", "unknown"].includes(expected));
      } catch (error) {
        assert.match(error.message, /Unknown method/);
      }
    }
  }
  assert.equal((await overview()).sandboxWriteConditions, expected);
  assert.equal((await overview()).sandboxWriteConditions, expected);
  assert.deepEqual(fs.readdirSync(cwd), before);
});
