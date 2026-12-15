import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-mcp-policy-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const { isValidConnectorPolicyKey, readConnectorPolicies, writeConnectorPolicies } =
  await loadMainModule("desktop-extras");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");

test("isValidConnectorPolicyKey 与 writeConnectorPolicies 支持安全两级键并严格拦截非法键", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mcp-policy-keys-"));
  const policiesFile = path.join(tempDir, ".equaxis", "desktop-connector-policies.json");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const validPolicies = {
    github: "ask",
    "github:create_issue": "allow",
    "github/delete_repo": "block",
    "github:*": "block",
    "rust-native:fs.tree": "allow",
    "mcp-bridge:lsp_probe": "ask",
    "builtin:web-search": "block",
    mcp__custom_srv__run: "allow"
  };

  for (const key of Object.keys(validPolicies)) {
    assert.equal(isValidConnectorPolicyKey(key), true, `expected valid key: ${key}`);
  }

  // 边界长度 <= 140 允许，141 拒绝
  const key140 = `${"srv".padEnd(69, "a")}:${"tool".padEnd(70, "b")}`;
  assert.equal(key140.length, 140);
  assert.equal(isValidConnectorPolicyKey(key140), true);
  assert.equal(isValidConnectorPolicyKey("a".repeat(141)), false);

  const saved = writeConnectorPolicies({ ...validPolicies, [key140]: "allow" }, policiesFile);
  assert.deepEqual(saved, { ...validPolicies, [key140]: "allow" });
  assert.deepEqual(readConnectorPolicies(policiesFile), saved);
  assert.deepEqual(fs.readdirSync(path.dirname(policiesFile)), ["desktop-connector-policies.json"]);

  // 拒绝 ..、空白、控制字符、空键、多级路径与通配符滥用
  const rejectedKeys = [
    "",
    "   ",
    " github",
    "github ",
    "bad key",
    "github:create issue",
    "github\t",
    "github\n",
    "github\r",
    "github\x00",
    "github:\x1b",
    "..",
    "../etc",
    "github:..",
    "github/../secret",
    "a..b",
    "*",
    "*:create_issue",
    "github:*foo",
    "github:foo*",
    "github:",
    ":create_issue",
    "github/",
    "/create_issue",
    "a:b:c",
    "a/b/c",
    "a:b/c",
    ".hidden",
    "github:.hidden",
    "a".repeat(141)
  ];

  for (const badKey of rejectedKeys) {
    assert.equal(isValidConnectorPolicyKey(badKey), false, `expected rejected key: ${JSON.stringify(badKey)}`);
    assert.throws(
      () => writeConnectorPolicies({ [badKey]: "allow" }, policiesFile),
      /Invalid connector policy key/i
    );
  }

  // 非法策略值与非对象输入拒绝
  for (const badDecision of ["bypass", "deny", "ALLOW", "", null, 123]) {
    assert.throws(
      () => writeConnectorPolicies({ github: badDecision }, policiesFile),
      /expected allow \| ask \| block/i
    );
  }
  for (const badPayload of [null, [], "github=allow", 42]) {
    assert.throws(
      () => writeConnectorPolicies(badPayload, policiesFile),
      /JSON object/i
    );
  }
});

test("readConnectorPolicies 安全过滤磁盘上篡改的非法键并保持合法两级策略", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mcp-policy-read-"));
  const policiesFile = path.join(tempDir, "desktop-connector-policies.json");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  fs.writeFileSync(
    policiesFile,
    JSON.stringify(
      {
        version: 1,
        policies: {
          github: "ask",
          "github:create_issue": "allow",
          "github:*": "block",
          "../escape": "allow",
          "bad key": "block",
          "ctrl\n": "allow",
          "github:evil": "bypass",
          ["x".repeat(141)]: "allow"
        }
      },
      null,
      2
    ),
    "utf8"
  );

  assert.deepEqual(readConnectorPolicies(policiesFile), {
    github: "ask",
    "github:create_issue": "allow",
    "github:*": "block"
  });
});

test("DesktopRuntime connectorPoliciesGet/Set 支持按 Server 与工具级细粒度策略闭环", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mcp-policy-runtime-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const policiesFile = path.join(tempDir, "desktop-connector-policies.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const projectsFile = path.join(tempDir, "desktop-projects.json");
  const uiStateFile = path.join(tempDir, "desktop-ui-state.json");
  const defaultProjectsFile = path.join(os.homedir(), ".equaxis", "desktop-projects.json");

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    connectorPoliciesFile: policiesFile,
    projectsFile,
    uiStateFile
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // 确认隔离测试仅写入 tempDir 内的 projectsFile，绝不向宿主默认注册表写入测试目录
  assert.equal(fs.existsSync(projectsFile), true);
  if (fs.existsSync(defaultProjectsFile)) {
    const hostDoc = JSON.parse(fs.readFileSync(defaultProjectsFile, "utf8"));
    const hostProjects = Array.isArray(hostDoc?.projects) ? hostDoc.projects : [];
    assert.equal(
      hostProjects.some((p) => path.resolve(String(p.path ?? "")) === path.resolve(workspaceDir)),
      false
    );
  }

  assert.deepEqual(await runtime.connectorPoliciesGet(), {});

  const updated = await runtime.connectorPoliciesSet({
    policies: {
      github: "ask",
      "github:list_issues": "allow",
      "github:delete_repo": "block",
      "github:*": "block",
      "mcp-bridge:lsp_probe": "allow"
    }
  });

  assert.deepEqual(updated, {
    github: "ask",
    "github:list_issues": "allow",
    "github:delete_repo": "block",
    "github:*": "block",
    "mcp-bridge:lsp_probe": "allow"
  });
  assert.deepEqual(await runtime.connectorPoliciesGet(), updated);
});
