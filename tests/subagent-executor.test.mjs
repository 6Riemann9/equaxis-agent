import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sub-exec-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { createPiJsonExecutor } from "../src/subagent-executor.mjs";
import { EventEmitter } from "node:events";

function fakeSpawnCollector(calls) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    calls.push({ command, args, options, child });
    return child;
  };
}

test("spawns Pi JSON mode with the prompt as the final argument", async () => {
  const calls = [];
  const executor = createPiJsonExecutor({ piEntry: "/pi/cli.js", spawnImpl: fakeSpawnCollector(calls) });
  const run = executor({ id: "a", label: "a", prompt: "inspect the repo" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const [command, args] = [calls[0].command, calls[0].args];
  assert.equal(command, process.execPath);
  assert.equal(args[0], "/pi/cli.js");
  assert.ok(args.includes("--mode"));
  assert.ok(args.includes("json"));
  assert.equal(args[args.length - 1], "inspect the repo");
  // resolve the pending promise so the test does not leak
  run.finally(() => {});
});

test("resolves ok with captured stdout on clean exit", async () => {
  const calls = [];
  const executor = createPiJsonExecutor({ piEntry: "/pi/cli.js", spawnImpl: fakeSpawnCollector(calls) });
  const promise = executor({ id: "a", label: "a", prompt: "do it" });
  await new Promise((resolve) => setImmediate(resolve));
  const child = calls[0] && calls[0].child;
  if (!child) throw new Error("child not created");
  child.stdout.emit("data", Buffer.from("summary done"));
  child.emit("close", 0);
  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.id, "a");
  assert.equal(result.output, "summary done");
});

test("rejects when the pi json subprocess exits nonzero and spills output", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-subagent-executor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const executor = createPiJsonExecutor({ piEntry: "/pi/cli.js", projectRoot: root, spawnImpl: fakeSpawnCollector(calls) });
  const promise = executor({ id: "a", prompt: "fail", attempt: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  const child = calls[0] && calls[0].child;
  if (!child) throw new Error("child not created");
  child.stderr.emit("data", Buffer.from("boom"));
  child.stdout.emit("data", Buffer.from("partial stdout"));
  child.emit("close", 1);
  await assert.rejects(promise, /exited 1: boom \(full output:/);
  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");
  const artifact = path.join(resolveProjectRuntimeDir(root, { defaultSubdir: "subagents" }), "artifacts", "a-attempt1.out");
  assert.equal(fs.existsSync(artifact), true);
  assert.equal(fs.existsSync(path.join(root, ".pi")), false);
  assert.match(fs.readFileSync(artifact, "utf8"), /partial stdout/);
  assert.match(fs.readFileSync(artifact, "utf8"), /boom/);
});

test("rejects immediately when the prompt is missing", async () => {
  const executor = createPiJsonExecutor({ piEntry: "/pi/cli.js", spawnImpl: fakeSpawnCollector([]) });
  await assert.rejects(executor({ id: "a" }), /prompt is required/);
});

test("isolates subagent cwd, env, and output directory by default", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-subagent-executor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const executor = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    projectRoot: root,
    cwd: ".",
    env: { OPENAI_API_KEY: "secret", PATH: "/bin", SAFE_FLAG: "1" },
    spawnImpl: fakeSpawnCollector(calls)
  });
  const promise = executor({ id: "a", label: "a", prompt: "do it" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, root);
  assert.equal(calls[0].options.env.PATH, "/bin");
  assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
  assert.equal(calls[0].options.env.SAFE_FLAG, undefined);
  assert.equal(calls[0].options.env.EQUAXIS_ISOLATED_RUN, "1");
  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");
  assert.equal(
    calls[0].options.env.EQUAXIS_ISOLATION_OUTPUT_DIR,
    path.join(resolveProjectRuntimeDir(root, { defaultSubdir: "isolated" }), "subagent", "a")
  );
  assert.equal(fs.existsSync(calls[0].options.env.EQUAXIS_ISOLATION_OUTPUT_DIR), true);
  assert.equal(fs.existsSync(path.join(root, ".pi")), false);
  calls[0].child.emit("close", 0);
  await promise;
});

test("enforces --no-extensions by default, controlled extensions list, and role tool allowlist", async () => {
  const calls = [];
  const executor = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    extensions: ["/controlled/ext-a.ts"],
    spawnImpl: fakeSpawnCollector(calls)
  });

  const p1 = executor({ id: "r1", label: "r1", prompt: "review", allowedTools: ["read", "glob", "bash", "lsp"] });
  await new Promise((resolve) => setImmediate(resolve));
  const args = calls[0].args;
  assert.ok(args.includes("--no-extensions"), "subagent spawn must pass --no-extensions by default");
  assert.ok(args.includes("--no-approve"), "subagent spawn must pass --no-approve by default");
  assert.ok(args.includes("--no-session"), "subagent spawn must pass --no-session by default");
  const extIdx = args.indexOf("--extension");
  assert.ok(extIdx > 0 && args[extIdx + 1] === "/controlled/ext-a.ts");
  const toolsIdx = args.indexOf("--tools");
  assert.ok(toolsIdx > 0 && args[toolsIdx + 1] === "read,find,bash");
  calls[0].child.emit("close", 0);
  await p1;
});

test("respects explicit --approve/--session overrides and resolves function-form isolation.extraEnv", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-subagent-exec-extra-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  let mode = "default";
  const executor = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    projectRoot: root,
    args: ["--approve", "--session=keep.jsonl"],
    isolation: {
      enabled: true,
      extraEnv: () => ({ EQUAXIS_DESKTOP_PERMISSION_MODE: mode })
    },
    spawnImpl: fakeSpawnCollector(calls)
  });

  mode = "auto";
  const promise = executor({ id: "dyn-1", prompt: "inspect" });
  await new Promise((resolve) => setImmediate(resolve));
  const args = calls[0].args;
  assert.equal(args.includes("--no-approve"), false);
  assert.equal(args.includes("--no-session"), false);
  assert.equal(calls[0].options.env.EQUAXIS_DESKTOP_PERMISSION_MODE, "auto");
  calls[0].child.emit("close", 0);
  await promise;
});
