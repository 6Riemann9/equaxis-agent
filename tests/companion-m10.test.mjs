import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import {
  buildSshInvocation,
  createContainerSession,
  listSshHosts,
  parseSshConfigContent,
  probeSandboxEnvironments,
  probeSshBackend,
  shellQuotePosix
} from "#sandbox";

function fakeExecFile({ present = [], sshVersion = "OpenSSH_9.6p1" }) {
  return (command, args, optionsOrCb, maybeCb) => {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    if (command === "which" || command === "where") {
      const binary = String(args?.[0] ?? "").trim();
      return present.includes(binary) ? cb(null, `/usr/bin/${binary}\n`, "") : cb(new Error("not found"), "", "");
    }
    if (args?.includes("-V") && String(command).includes("ssh")) {
      return cb(null, "", `${sshVersion}\n`);
    }
    if (args?.includes("--version")) return cb(null, `${command} version\n`, "");
    if (args?.includes("version")) return cb(new Error("no daemon"), "", "");
    return cb(new Error("unexpected"), "", "");
  };
}

test("m10 ssh backend: parses ~/.ssh/config, quotes POSIX args, and guards against option injection", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m10-ssh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "config");
  fs.writeFileSync(
    cfgPath,
    [
      "# comment",
      "Host * !bastion",
      "  ServerAliveInterval 60",
      "Host prod-gpu staging-gpu",
      "  HostName 10.0.1.42",
      "  User deploy",
      "  Port 2222",
      "  IdentityFile ~/.ssh/id_ed25519",
      "Host -evil-alias",
      "  HostName 1.2.3.4"
    ].join("\n"),
    "utf8"
  );

  const hosts = listSshHosts(cfgPath);
  assert.equal(hosts.length, 2);
  assert.deepEqual(hosts.map((h) => h.alias), ["prod-gpu", "staging-gpu"]);
  assert.equal(hosts[0].hostName, "10.0.1.42");
  assert.equal(hosts[0].user, "deploy");
  assert.equal(hosts[0].port, 2222);
  assert.equal(hosts[0].identityFile, "~/.ssh/id_ed25519");

  assert.equal(parseSshConfigContent("Host web\n  Port 99999\n")[0].port, undefined);
  assert.equal(shellQuotePosix("it's clean"), "'it'\\''s clean'");

  const spec = createSandboxSpec({
    cwd: "/local",
    projectRoot: "/local",
    tier: "ssh",
    network: "full",
    ssh: { host: "prod-gpu", user: "deploy", port: 2222, remoteCwd: "/srv/app" },
    envPolicy: { scrub: true, extra: { SAFE_FLAG: "1", OPENAI_API_KEY: "must-drop" } }
  });

  // POSIX 启用 ControlMaster，Windows 禁用 ControlMaster（无 Unix socket）
  const posixInv = buildSshInvocation(spec, "npm", ["test"], { platform: "linux", sshPath: "/usr/bin/ssh" });
  assert.equal(posixInv.command, "/usr/bin/ssh");
  assert.ok(posixInv.args.includes("BatchMode=yes"));
  assert.ok(posixInv.args.some((a) => a.includes("ControlMaster=auto")));
  const sepIdx = posixInv.args.indexOf("--");
  assert.ok(sepIdx > 0);
  assert.equal(posixInv.args[sepIdx + 1], "deploy@prod-gpu");
  assert.match(posixInv.args[sepIdx + 2], /^sh -lc '/);
  assert.match(posixInv.args[sepIdx + 2], /cd '\\''\/srv\/app'\\''/);
  assert.match(posixInv.args[sepIdx + 2], /export SAFE_FLAG='\\''1'\\''/);
  assert.ok(!posixInv.args[sepIdx + 2].includes("must-drop"));

  const winInv = buildSshInvocation(spec, "npm", ["test"], { platform: "win32", sshPath: "ssh.exe" });
  assert.ok(!winInv.args.some((a) => a.includes("ControlMaster")));

  // 手工篡改绕过 createSandboxSpec 的危险 host 仍被 buildSshInvocation 拦截
  assert.throws(
    () => buildSshInvocation({ ...spec, ssh: { host: "-oProxyCommand=calc" } }, "ls", []),
    /Unsafe|Invalid/i
  );
});

test("m10 probe & ContainerSession: detects ssh hosts and reuses single daemon container", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m10-ctr-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sshCfg = path.join(dir, "ssh_config");
  fs.writeFileSync(sshCfg, "Host dev-box\n  HostName 198.51.100.10\n", "utf8");

  const sshProbe = await probeSshBackend({
    platform: "linux",
    execFileImpl: fakeExecFile({ present: ["ssh"] }),
    sshConfigPath: sshCfg
  });
  assert.equal(sshProbe.available, true);
  assert.equal(sshProbe.engine, "openssh");
  assert.equal(sshProbe.configuredHosts, 1);
  assert.match(sshProbe.detail, /1 configured host/);

  const fullProbe = await probeSandboxEnvironments({
    platform: "linux",
    execFileImpl: fakeExecFile({ present: ["git", "bwrap", "ssh"] }),
    sshConfigPath: sshCfg
  });
  assert.deepEqual(
    fullProbe.tiers.map((x) => x.tier),
    ["host", "worktree", "os-sandbox", "container", "ssh"]
  );
  assert.equal(fullProbe.byTier.ssh.available, true);

  // ContainerSession 单飞 run -d -> 两次 exec -> rm -f
  const cliCalls = [];
  const spawnCalls = [];
  const spec = createSandboxSpec({
    cwd: dir,
    projectRoot: dir,
    tier: "container",
    writablePaths: [dir],
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"],
    container: { image: "node:22-alpine", reuseSession: true, memoryMb: 1024, pidsLimit: 128 }
  });

  const ctr = createContainerSession({
    spec,
    engine: "docker",
    proxyPort: 45123,
    execFileImpl: (_cmd, args, _opts, cb) => {
      cliCalls.push(args);
      if (args[0] === "run") return cb(null, "ctr-deadbeef1234\n", "");
      if (args[0] === "rm") return cb(null, "ctr-deadbeef1234\n", "");
      return cb(new Error(`unexpected cli: ${args[0]}`));
    },
    spawnImpl: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      const callIdx = spawnCalls.length;
      const child = new EventEmitter();
      child.pid = 9100 + callIdx;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.once("end", () => {
          child.emit("close", 0, null);
        });
        child.stdout.end(`ok-${callIdx}\n`);
        child.stderr.end("");
      });
      return child;
    }
  });

  const streamed = [];
  const [r1, r2] = await Promise.all([
    ctr.exec("node", ["-v"], { onData: (b) => streamed.push(b.toString("utf8")) }),
    ctr.exec("npm", ["-v"])
  ]);
  assert.equal(r1.exitCode, 0);
  assert.equal(r2.exitCode, 0);
  assert.equal(cliCalls.filter((c) => c[0] === "run").length, 1, "concurrent calls must reuse one docker run -d");
  assert.ok(cliCalls[0].includes("--pids-limit=128"));
  assert.ok(cliCalls[0].includes("--memory=1024m"));
  assert.ok(cliCalls[0].includes("HTTP_PROXY=http://host.docker.internal:45123"));
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[0].args[0], "exec");
  assert.ok(streamed.join("").includes("ok-1"));

  await ctr.dispose();
  assert.equal(cliCalls.filter((c) => c[0] === "rm").length, 1);
  assert.deepEqual(cliCalls.at(-1), ["rm", "-f", "ctr-deadbeef1234"]);
});
