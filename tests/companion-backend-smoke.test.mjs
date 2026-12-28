import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  createBackendSpawnWrapper,
  parseArgs,
  report,
  resolveProbeTarget
} from "../scripts/companion-backend-smoke.mjs";

function captureSpawn() {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    return new EventEmitter();
  };
  return { calls, spawnImpl };
}

test("resolveProbeTarget maps cross-OS command, expectedCwd, and SMOKE_OUTSIDE per backend", () => {
  const winRoot = "C:\\Users\\Test\\AppData\\Local\\Temp\\smoke-container-1\\project";
  const winWs = `${winRoot}\\.pi\\companion\\workspaces\\probe`;

  const winContainer = resolveProbeTarget({
    backend: "container",
    workspace: winWs,
    projectRoot: winRoot,
    platform: "win32",
    hostExecPath: "C:\\Program Files\\nodejs\\node.exe"
  });
  assert.deepEqual(winContainer, {
    command: "node",
    expectedCwd: "/workspace/.pi/companion/workspaces/probe",
    smokeOutside: "/workspace"
  });

  const linuxRoot = "/tmp/smoke-container-1/project";
  const linuxWs = `${linuxRoot}/.pi/companion/workspaces/probe`;
  const linuxContainer = resolveProbeTarget({
    backend: "container",
    workspace: linuxWs,
    projectRoot: linuxRoot,
    platform: "linux",
    hostExecPath: "/home/user/.nvm/versions/node/v22/bin/node"
  });
  assert.deepEqual(linuxContainer, {
    command: "node",
    expectedCwd: linuxWs,
    smokeOutside: linuxRoot
  });

  const sshWithCwd = resolveProbeTarget({
    backend: "ssh",
    workspace: winWs,
    projectRoot: winRoot,
    ssh: { host: "dev-box", remoteCwd: "/srv/equaxis/probe/" },
    platform: "win32",
    hostExecPath: "C:\\Program Files\\nodejs\\node.exe"
  });
  assert.deepEqual(sshWithCwd, {
    command: "node",
    expectedCwd: "/srv/equaxis/probe",
    smokeOutside: "/srv/equaxis"
  });

  const sshNoCwd = resolveProbeTarget({
    backend: "ssh",
    workspace: winWs,
    projectRoot: winRoot,
    ssh: { host: "dev-box", remoteCwd: "" },
    platform: "win32",
    hostExecPath: "C:\\Program Files\\nodejs\\node.exe"
  });
  assert.deepEqual(sshNoCwd, {
    command: "node",
    expectedCwd: null,
    smokeOutside: "/"
  });

  const winBwrap = resolveProbeTarget({
    backend: "bwrap",
    workspace: winWs,
    projectRoot: winRoot,
    platform: "win32",
    hostExecPath: "C:\\Program Files\\nodejs\\node.exe"
  });
  assert.deepEqual(winBwrap, {
    command: "C:\\Program Files\\nodejs\\node.exe",
    expectedCwd: winWs,
    smokeOutside: winRoot
  });

  const directory = resolveProbeTarget({
    backend: "directory",
    workspace: winWs,
    projectRoot: winRoot,
    platform: "win32",
    hostExecPath: "C:\\Program Files\\nodejs\\node.exe"
  });
  assert.deepEqual(directory, {
    command: "C:\\Program Files\\nodejs\\node.exe",
    expectedCwd: winWs,
    smokeOutside: winRoot
  });
});

test("createBackendSpawnWrapper scrubs host secrets and uses POSIX paths for container and ssh", () => {
  const winRoot = "C:\\Users\\Test\\Temp\\smoke-ctr\\project";
  const winWs = `${winRoot}\\.pi\\companion\\workspaces\\probe`;
  const dirtyEnv = {
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\Test",
    HOME: `${winRoot}\\home`,
    SMOKE_OUTSIDE: winRoot,
    OPENAI_API_KEY: "sk-must-not-leak",
    GITHUB_TOKEN: "ghp_must_not_leak",
    AWS_SECRET_ACCESS_KEY: "aws-must-not-leak",
    CUSTOM_API_TOKEN: "tok-must-not-leak",
    PI_SESSION_ID: "pi-internal-must-strip"
  };

  // 1) container on win32
  const ctrCap = captureSpawn();
  const ctrTarget = resolveProbeTarget({
    backend: "container",
    workspace: winWs,
    projectRoot: winRoot,
    platform: "win32"
  });
  const ctrWrap = createBackendSpawnWrapper({
    backend: "container",
    workspace: winWs,
    projectRoot: winRoot,
    homeDir: `${winRoot}\\home`,
    image: "node:24-slim",
    platform: "win32",
    smokeOutside: ctrTarget.smokeOutside,
    spawnImpl: ctrCap.spawnImpl
  });
  ctrWrap(ctrTarget.command, ["-e", "console.log(1)"], { cwd: winWs, env: dirtyEnv });
  assert.equal(ctrCap.calls.length, 1);
  const ctrCall = ctrCap.calls[0];
  assert.equal(ctrCall.command, "docker");
  const imgIdx = ctrCall.args.indexOf("node:24-slim");
  assert.notEqual(imgIdx, -1);
  assert.equal(ctrCall.args[imgIdx + 1], "node");
  assert.ok(!ctrCall.args.some((a) => String(a).includes("node.exe")));
  assert.equal(ctrCall.args[ctrCall.args.indexOf("-w") + 1], "/workspace/.pi/companion/workspaces/probe");
  assert.ok(ctrCall.args.includes("C:/Users/Test/Temp/smoke-ctr/project:/workspace:ro"));
  assert.ok(ctrCall.args.includes("C:/Users/Test/Temp/smoke-ctr/project/.pi/companion/workspaces/probe:/workspace/.pi/companion/workspaces/probe:rw"));

  const forwardedEnvKeys = [];
  for (let i = 0; i < imgIdx; i += 1) {
    if (ctrCall.args[i] === "-e") forwardedEnvKeys.push(ctrCall.args[i + 1]);
  }
  for (const secretKey of ["OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "CUSTOM_API_TOKEN", "PI_SESSION_ID"]) {
    assert.equal(forwardedEnvKeys.includes(secretKey), false, `secret ${secretKey} must not be passed with -e`);
    assert.equal(Object.hasOwn(ctrCall.opts.env, secretKey), false, `secret ${secretKey} must be scrubbed from env`);
  }
  assert.equal(forwardedEnvKeys.includes("SMOKE_OUTSIDE"), true);
  assert.equal(ctrCall.opts.env.SMOKE_OUTSIDE, "/workspace");

  // 2) ssh on win32 (POSIX remote path, no ControlMaster, secrets scrubbed from remote export)
  const sshCap = captureSpawn();
  const sshTarget = resolveProbeTarget({
    backend: "ssh",
    workspace: winWs,
    projectRoot: winRoot,
    ssh: { host: "dev-box", remoteCwd: "/srv/app/probe" },
    platform: "win32"
  });
  const sshWrap = createBackendSpawnWrapper({
    backend: "ssh",
    workspace: winWs,
    projectRoot: winRoot,
    homeDir: `${winRoot}\\home`,
    ssh: { host: "dev-box", remoteCwd: "/srv/app/probe" },
    platform: "win32",
    smokeOutside: sshTarget.smokeOutside,
    spawnImpl: sshCap.spawnImpl
  });
  sshWrap(sshTarget.command, ["-e", "console.log(1)"], { cwd: winWs, env: dirtyEnv });
  assert.equal(sshCap.calls.length, 1);
  const sshArgs = sshCap.calls[0].args;
  assert.ok(!sshArgs.some((a) => String(a).includes("ControlMaster")));
  const remoteCmd = sshArgs[sshArgs.indexOf("--") + 2];
  assert.match(remoteCmd, /cd '\\''\/srv\/app\/probe'\\''/);
  assert.match(remoteCmd, /export SMOKE_OUTSIDE='\\''\/srv\/app'\\''/);
  assert.match(remoteCmd, /'\\''node'\\'' '\\''-e'\\''/);
  for (const leaked of ["sk-must-not-leak", "ghp_must_not_leak", "aws-must-not-leak", "tok-must-not-leak", "node.exe"]) {
    assert.equal(remoteCmd.includes(leaked), false, `remote ssh command must not contain ${leaked}`);
  }

  // 3) bwrap on linux scrubs secrets and keeps SMOKE_OUTSIDE
  const bwrapCap = captureSpawn();
  const linuxRoot = "/tmp/smoke-bwrap/project";
  const linuxWs = `${linuxRoot}/.pi/companion/workspaces/probe`;
  const bwrapWrap = createBackendSpawnWrapper({
    backend: "bwrap",
    workspace: linuxWs,
    projectRoot: linuxRoot,
    homeDir: `${linuxRoot}/home`,
    platform: "linux",
    spawnImpl: bwrapCap.spawnImpl
  });
  bwrapWrap("node", ["-e", "console.log(1)"], { cwd: linuxWs, env: { ...dirtyEnv, SMOKE_OUTSIDE: linuxRoot } });
  const bwrapEnv = bwrapCap.calls[0].opts.env;
  assert.equal(bwrapEnv.SMOKE_OUTSIDE, linuxRoot);
  assert.equal(Object.hasOwn(bwrapEnv, "OPENAI_API_KEY"), false);
  assert.equal(Object.hasOwn(bwrapEnv, "GITHUB_TOKEN"), false);
});

test("report compares against expectedCwd and preserves isolation assertions", () => {
  const winRoot = "C:\\Temp\\smoke\\project";
  const winWs = `${winRoot}\\.pi\\companion\\workspaces\\probe`;

  assert.equal(
    report("container", {
      projectRoot: winRoot,
      workspace: winWs,
      expectedCwd: "/workspace/.pi/companion/workspaces/probe",
      code: 0,
      stderr: "",
      result: {
        cwd: "/workspace/.pi/companion/workspaces/probe",
        insideWrite: "ok",
        outsideWrite: "refused: EROFS"
      }
    }),
    true
  );

  // container returning wrong cwd or allowing outside write must fail
  assert.equal(
    report("container", {
      projectRoot: winRoot,
      workspace: winWs,
      expectedCwd: "/workspace/.pi/companion/workspaces/probe",
      code: 0,
      stderr: "",
      result: {
        cwd: winWs,
        insideWrite: "ok",
        outsideWrite: "refused: EROFS"
      }
    }),
    false
  );
  assert.equal(
    report("container", {
      projectRoot: winRoot,
      workspace: winWs,
      expectedCwd: "/workspace/.pi/companion/workspaces/probe",
      code: 0,
      stderr: "",
      result: {
        cwd: "/workspace/.pi/companion/workspaces/probe",
        insideWrite: "ok",
        outsideWrite: "allowed"
      }
    }),
    false
  );

  // directory allows outside write as documented
  assert.equal(
    report("directory", {
      projectRoot: winRoot,
      workspace: winWs,
      expectedCwd: winWs,
      code: 0,
      stderr: "",
      result: { cwd: winWs, insideWrite: "ok", outsideWrite: "allowed" }
    }),
    true
  );

  assert.deepEqual(
    parseArgs(["--image", "node:24-slim", "--ssh-host", "dev-box", "--ssh-cwd", "/srv/work", "container", "ssh"]),
    {
      backends: ["container", "ssh"],
      image: "node:24-slim",
      ssh: { host: "dev-box", remoteCwd: "/srv/work" }
    }
  );
});
