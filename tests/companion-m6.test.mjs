import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import {
  buildContainerInvocation,
  buildLinuxBwrapInvocation
} from "#sandbox/os-backends";
import { probeSandboxEnvironments } from "#sandbox/probe";

function fakeExecFile({ present = [], versions = {}, daemon = null }) {
  return (command, args, optionsOrCb, maybeCb) => {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    if (command === "which" || command === "where") {
      const binary = String(args?.[0] ?? "").trim();
      return present.includes(binary) ? cb(null, `/usr/bin/${binary}\n`, "") : cb(new Error("not found"), "", "");
    }
    if (args?.includes("--version")) {
      const base = path.basename(String(command));
      const version = versions[command] ?? versions[base];
      return version ? cb(null, `${version}\n`, "") : cb(new Error("no version"), "", "");
    }
    if (args?.includes("version")) {
      return daemon ? cb(null, `${daemon}\n`, "") : cb(new Error("daemon unreachable"), "", "");
    }
    return cb(new Error(`unexpected call: ${command} ${JSON.stringify(args)}`), "", "");
  };
}

const LINUX_PROBE = {
  platform: "linux",
  existsSyncImpl: (targetPath) => targetPath === "/dev/kvm" || fs.existsSync(targetPath)
};

test("m6 sandbox probe: host is always available without pretending kernel isolation", async () => {
  const probe = await probeSandboxEnvironments({
    platform: "linux",
    execFileImpl: fakeExecFile({})
  });
  assert.equal(probe.byTier.host.available, true);
  assert.equal(probe.byTier.host.kernelIsolated, false);
  assert.deepEqual(
    probe.tiers.map((t) => t.tier),
    ["host", "worktree", "os-sandbox", "container", "ssh"]
  );
});

test("m6 sandbox probe: bwrap detection reports missing binary and version honestly", async () => {
  const missing = await probeSandboxEnvironments({
    ...LINUX_PROBE,
    execFileImpl: fakeExecFile({ present: [] })
  });
  assert.equal(missing.byTier["os-sandbox"].available, false);
  assert.match(missing.byTier["os-sandbox"].detail, /not installed/i);

  const present = await probeSandboxEnvironments({
    ...LINUX_PROBE,
    execFileImpl: fakeExecFile({ present: ["bwrap"], versions: { bwrap: "bubblewrap 0.13.0" } })
  });
  assert.equal(present.byTier["os-sandbox"].available, true);
  assert.equal(present.byTier["os-sandbox"].kernelIsolated, true);
  assert.equal(present.byTier["os-sandbox"].detail, "bubblewrap 0.13.0");
});

test("m6 sandbox probe: container requires a reachable daemon, not just a binary", async () => {
  const noEngine = await probeSandboxEnvironments({
    ...LINUX_PROBE,
    execFileImpl: fakeExecFile({ present: [] })
  });
  assert.equal(noEngine.byTier.container.available, false);
  assert.match(noEngine.byTier.container.detail, /neither docker nor podman/);

  const binaryOnly = await probeSandboxEnvironments({
    ...LINUX_PROBE,
    execFileImpl: fakeExecFile({ present: ["docker"], daemon: null })
  });
  assert.equal(binaryOnly.byTier.container.available, false);
  assert.match(binaryOnly.byTier.container.detail, /unreachable/i);

  const reachable = await probeSandboxEnvironments({
    ...LINUX_PROBE,
    execFileImpl: fakeExecFile({ present: ["docker"], daemon: "29.8.1" })
  });
  assert.equal(reachable.byTier.container.available, true);
  assert.equal(reachable.byTier.container.engine, "docker");
  assert.match(reachable.byTier.container.detail, /docker 29\.8\.1/);
});

test("m6 container invocation: locks down caps, rootfs, network=none and writable mounts", () => {
  const spec = createSandboxSpec({
    cwd: "/proj/.pi/companion/workspaces/scout",
    projectRoot: "/proj",
    tier: "container",
    containerImage: "node:22-slim",
    writablePaths: ["/proj/.pi/companion/workspaces/scout"],
    network: "none"
  });
  const inv = buildContainerInvocation(spec, "node", ["/app/cli.js"], { engine: "docker" });
  const joined = inv.args.join(" ");
  assert.equal(inv.command, "docker");
  assert.equal(inv.args[0], "run");
  assert.ok(inv.args.includes("--rm"));
  assert.ok(inv.args.includes("--read-only"));
  assert.ok(inv.args.includes("--cap-drop=ALL"));
  assert.ok(inv.args.includes("--security-opt=no-new-privileges"));
  assert.ok(inv.args.includes("--network=none"));
  assert.match(joined, /-v \/proj:\/proj:ro/);
  assert.match(joined, /-v \/proj\/\.pi\/companion\/workspaces\/scout:\/proj\/\.pi\/companion\/workspaces\/scout:rw/);
  assert.ok(!joined.includes("--privileged"));
  assert.ok(!joined.includes("--publish"));
});

test("m6 bwrap invocation: builds isolated argv from SandboxSpec", () => {
  const spec = createSandboxSpec({
    cwd: "/p/w",
    projectRoot: "/p",
    tier: "os-sandbox",
    writablePaths: ["/p/w"],
    network: "none"
  });
  const inv = buildLinuxBwrapInvocation(spec, "node", ["/app/cli.js"]);
  assert.equal(inv.command, "bwrap");
  assert.ok(inv.args.includes("--unshare-ipc"));
  assert.ok(inv.args.includes("--unshare-net"));
  assert.deepEqual(inv.args.slice(-3), ["--", "node", "/app/cli.js"]);
});
