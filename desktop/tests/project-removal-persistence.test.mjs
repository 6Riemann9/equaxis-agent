import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "equaxis-removed-"));
  const home = path.join(dir, "home");
  const state = path.join(home, ".equaxis");
  const projectsFile = path.join(state, "desktop-projects.json");
  const first = path.join(dir, "first");
  const second = path.join(dir, "second");
  for (const folder of [first, second, path.join(state, "agent", "sessions")]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const runtimes = [];
  t.after(async () => {
    for (const runtime of runtimes) await runtime.dispose();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  function launch(defaultCwd = first) {
    const runtime = new DesktopRuntime({
      repoRoot, defaultCwd, piAgentHomeDir: home, projectsFile,
      settingsFile: path.join(state, "desktop-settings.json"),
      uiStateFile: path.join(state, "ui-state.json"),
      scratchSessionsDir: path.join(state, "scratch-sessions"),
      autoStartScheduleRunner: false
    });
    runtimes.push(runtime);
    return runtime;
  }
  return { first, second, projectsFile, launch };
}

async function listed(runtime) {
  return (await runtime.projectsList()).map(project => project.path);
}

test("removing the last project survives workspace activity, relaunch and reopening a saved session", async t => {
  const { first, projectsFile, launch } = fixture(t);
  const app = launch();
  assert.deepEqual(await listed(app), [first]);
  const { session } = await app.sessionsCreate({ cwd: first });
  const history = JSON.stringify({
    type: "session", version: 3, id: session.id, timestamp: session.createdAt, cwd: first
  }) + "\n";
  fs.mkdirSync(path.dirname(session.path), { recursive: true });
  fs.writeFileSync(session.path, history);
  assert.deepEqual(await app.projectsRemove({ projectPath: first }), []);
  assert.equal(app.workspaceAuth.isAuthorizedPath(first), true);
  app.recordWorkspace(first);
  await app.sessionsCreate({ cwd: first });
  await app.switchWorkspace({ cwd: first });
  assert.deepEqual(await listed(app), []);
  assert.deepEqual(app.workspaceAuth.recentWorkspaces, []);
  assert.equal(app.workspaceAuth.registeredWorkspaceRoots.has(first), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectsFile, "utf8")).projects, []);

  const reopened = launch();
  assert.deepEqual(await listed(reopened), []);
  const restored = await reopened.sessionsRead({ sessionPath: session.path });
  assert.equal(restored.session.id, session.id);
  assert.equal(fs.readFileSync(session.path, "utf8"), history);
  assert.deepEqual(await listed(reopened), []);
  assert.deepEqual(reopened.workspaceAuth.recentWorkspaces, []);
  await reopened.projectsAdd({ path: first, name: "Restored" });
  assert.deepEqual(await listed(reopened), [first]);
  assert.equal(reopened.workspaceAuth.registeredWorkspaceRoots.has(first), true);
  assert.equal((await launch().projectsList())[0].name, "Restored");
});

test("existing project registries do not acquire absent startup, historical, nested or scratch folders", async t => {
  const { first, second, projectsFile, launch } = fixture(t);
  const nested = path.join(second, "nested");
  fs.mkdirSync(nested);
  fs.writeFileSync(projectsFile, JSON.stringify({
    version: 1, projects: [{ path: second, pinned: true, name: "Saved" }]
  }));
  const app = launch();
  assert.deepEqual(await listed(app), [second]);
  const before = fs.readFileSync(projectsFile, "utf8");
  await app.switchWorkspace({ cwd: nested });
  await app.sessionsCreate({ cwd: first });
  await app.sessionsCreateUnassigned();
  assert.equal(fs.readFileSync(projectsFile, "utf8"), before);
  assert.deepEqual(app.workspaceAuth.recentWorkspaces, [second]);
  await app.projectsAdd({ path: nested });
  await app.switchWorkspace({ cwd: second });
  await app.projectsRemove({ projectPath: nested });
  await app.switchWorkspace({ cwd: nested });
  assert.deepEqual(await listed(app), [second]);
  assert.deepEqual(app.workspaceAuth.recentWorkspaces, [second]);
});
