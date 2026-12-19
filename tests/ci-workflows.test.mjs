import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyChangedPaths,
  isDocOrAssetPath,
  isPaOrSharedProtocolPath
} from "../.github/scripts/classify-changes.mjs";
import {
  evaluateSigningGate,
  isStableReleaseTag,
  runReleaseSigningVerification,
  verifyChangelogForTag,
  verifyReleaseWorkflowConfig
} from "../desktop/scripts/verify-release-signing.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const workflowsDir = path.join(repoRoot, ".github", "workflows");

/**
 * 轻量缩进式 YAML 解析器（零第三方依赖），专门提取 GitHub Actions 工作流的
 * 顶层属性（name / on / permissions / concurrency / jobs）、各 job 配置与 steps。
 */
function parseWorkflowYaml(text, fileName) {
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    assert.equal(/^\t/.test(lines[idx]), false, `${fileName}:${idx + 1} must not use tabs for indentation`);
  }

  const cleanScalar = (raw) => {
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  const parseInlineArray = (raw) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => cleanScalar(item)).filter(Boolean);
  };

  const collectBlockScalar = (startIndex, baseIndent) => {
    const blockLines = [];
    let i = startIndex + 1;
    let contentIndent = null;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        blockLines.push("");
        i += 1;
        continue;
      }
      const indent = line.search(/\S/);
      if (indent <= baseIndent) break;
      if (contentIndent === null) contentIndent = indent;
      blockLines.push(line.slice(Math.min(contentIndent, indent)));
      i += 1;
    }
    return { text: blockLines.join("\n"), nextIndex: i - 1 };
  };

  const parseKeyValueMap = (startIndex, expectedIndent) => {
    const map = {};
    let i = startIndex;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith("#")) {
        i += 1;
        continue;
      }
      const indent = line.search(/\S/);
      if (indent < expectedIndent) break;
      if (indent > expectedIndent) {
        i += 1;
        continue;
      }
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
      if (!match) break;
      const [, key, rest] = match;
      if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
        const block = collectBlockScalar(i, indent);
        map[key] = block.text;
        i = block.nextIndex + 1;
      } else {
        map[key] = cleanScalar(rest);
        i += 1;
      }
    }
    return { map, nextIndex: i - 1 };
  };

  const parseJobSteps = (startIndex, stepsIndent) => {
    const steps = [];
    let i = startIndex;
    let current = null;
    let section = null;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith("#")) {
        i += 1;
        continue;
      }
      const indent = line.search(/\S/);
      if (indent < stepsIndent) break;

      const trimmed = line.trim();
      if (indent === stepsIndent && trimmed.startsWith("- ")) {
        if (current) steps.push(current);
        current = { with: {}, env: {} };
        section = null;
        const afterDash = trimmed.slice(2).trim();
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(afterDash);
        if (kv) {
          const [, key, rest] = kv;
          if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
            const block = collectBlockScalar(i, indent + 2);
            current[key] = block.text;
            i = block.nextIndex + 1;
            continue;
          }
          current[key] = cleanScalar(rest);
        }
        i += 1;
        continue;
      }

      if (!current) {
        i += 1;
        continue;
      }

      if (indent === stepsIndent + 2) {
        section = null;
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (kv) {
          const [, key, rest] = kv;
          if ((key === "with" || key === "env") && rest === "") {
            section = key;
          } else if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
            const block = collectBlockScalar(i, indent);
            current[key] = block.text;
            i = block.nextIndex + 1;
            continue;
          } else {
            current[key] = cleanScalar(rest);
          }
        }
        i += 1;
        continue;
      }

      if (section && indent >= stepsIndent + 4) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (kv) {
          const [, key, rest] = kv;
          if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
            const block = collectBlockScalar(i, indent);
            current[section][key] = block.text;
            i = block.nextIndex + 1;
            continue;
          }
          current[section][key] = cleanScalar(rest);
        }
      }

      i += 1;
    }

    if (current) steps.push(current);
    return { steps, nextIndex: i - 1 };
  };

  const doc = {
    name: "",
    permissions: null,
    concurrency: null,
    jobs: {},
    raw: text
  };

  let inJobs = false;
  let currentJob = null;
  let inMatrixInclude = false;
  let matrixIncludeItem = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.search(/\S/);
    const trimmed = line.trim();

    if (indent === 0) {
      inJobs = false;
      currentJob = null;
      inMatrixInclude = false;
      matrixIncludeItem = null;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const [, key, rest] = kv;
      if (key === "name") {
        doc.name = cleanScalar(rest);
      } else if (key === "permissions") {
        if (rest) {
          doc.permissions = cleanScalar(rest);
        } else {
          const parsed = parseKeyValueMap(i + 1, 2);
          doc.permissions = parsed.map;
          i = parsed.nextIndex;
        }
      } else if (key === "concurrency") {
        const parsed = parseKeyValueMap(i + 1, 2);
        doc.concurrency = parsed.map;
        i = parsed.nextIndex;
      } else if (key === "jobs") {
        inJobs = true;
      }
      continue;
    }

    if (!inJobs) continue;

    if (indent === 2) {
      const jobMatch = /^([A-Za-z0-9_-]+):\s*$/.exec(trimmed);
      if (jobMatch) {
        currentJob = {
          id: jobMatch[1],
          name: "",
          needs: [],
          if: "",
          runsOn: "",
          timeoutMinutes: null,
          permissions: null,
          env: {},
          outputs: {},
          matrixOs: [],
          matrixLanguage: [],
          matrixLanguageRaw: "",
          matrixInclude: [],
          steps: []
        };
        doc.jobs[currentJob.id] = currentJob;
        inMatrixInclude = false;
        matrixIncludeItem = null;
      }
      continue;
    }

    if (!currentJob) continue;

    if (indent === 4) {
      inMatrixInclude = false;
      matrixIncludeItem = null;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const [, key, rest] = kv;
      if (key === "name") currentJob.name = cleanScalar(rest);
      else if (key === "environment") currentJob.environment = cleanScalar(rest);
      else if (key === "if") currentJob.if = cleanScalar(rest);
      else if (key === "runs-on") currentJob.runsOn = cleanScalar(rest);
      else if (key === "timeout-minutes") currentJob.timeoutMinutes = Number(rest);
      else if (key === "needs") {
        const arr = parseInlineArray(rest);
        currentJob.needs = arr ?? (rest ? [cleanScalar(rest)] : []);
      } else if (key === "env") {
        const parsed = parseKeyValueMap(i + 1, 6);
        currentJob.env = parsed.map;
        i = parsed.nextIndex;
      } else if (key === "outputs") {
        const parsed = parseKeyValueMap(i + 1, 6);
        currentJob.outputs = parsed.map;
        i = parsed.nextIndex;
      } else if (key === "permissions") {
        if (rest) {
          currentJob.permissions = cleanScalar(rest);
        } else {
          const parsed = parseKeyValueMap(i + 1, 6);
          currentJob.permissions = parsed.map;
          i = parsed.nextIndex;
        }
      } else if (key === "steps") {
        const parsedSteps = parseJobSteps(i + 1, 6);
        currentJob.steps = parsedSteps.steps;
        i = parsedSteps.nextIndex;
      }
      continue;
    }

    if (indent === 8 && trimmed.startsWith("os:")) {
      const arr = parseInlineArray(trimmed.slice(3));
      if (arr) currentJob.matrixOs = arr;
      continue;
    }

    if (indent === 8 && trimmed.startsWith("language:")) {
      currentJob.matrixLanguageRaw = cleanScalar(trimmed.slice(9));
      const arr = parseInlineArray(trimmed.slice(9));
      if (arr) currentJob.matrixLanguage = arr;
      continue;
    }

    if (indent === 8 && trimmed === "include:") {
      inMatrixInclude = true;
      matrixIncludeItem = null;
      continue;
    }

    if (inMatrixInclude && indent === 10 && trimmed.startsWith("- ")) {
      matrixIncludeItem = {};
      currentJob.matrixInclude.push(matrixIncludeItem);
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed.slice(2).trim());
      if (kv) matrixIncludeItem[kv[1]] = cleanScalar(kv[2]);
      continue;
    }

    if (inMatrixInclude && matrixIncludeItem && indent === 12) {
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (kv) {
        if (kv[2] === "|" || kv[2] === "|-") {
          const block = collectBlockScalar(i, indent);
          matrixIncludeItem[kv[1]] = block.text;
          i = block.nextIndex;
        } else {
          matrixIncludeItem[kv[1]] = cleanScalar(kv[2]);
        }
      }
    }
  }

  return doc;
}

function loadAllWorkflows() {
  const files = fs.readdirSync(workflowsDir).filter((name) => /\.(yml|yaml)$/.test(name)).sort();
  return Object.fromEntries(
    files.map((name) => [name, parseWorkflowYaml(fs.readFileSync(path.join(workflowsDir, name), "utf8"), name)])
  );
}

function resolveBashBinary() {
  if (process.platform !== "win32") return "bash";
  try {
    const gitOut = execFileSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true });
    for (const line of gitOut
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)) {
      const candidate = path.resolve(path.dirname(line), "..", "bin", "bash.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // catch-ok: fall back to standard Git Bash installation path on Windows
  }
  const fallback = "C:\\Program Files\\Git\\bin\\bash.exe";
  return fs.existsSync(fallback) ? fallback : null;
}

test("all GitHub workflows declare bounded timeout-minutes, minimal top-level permissions, and concurrency", () => {
  const workflows = loadAllWorkflows();
  assert.deepEqual(Object.keys(workflows), [
    "bump-pi.yml",
    "codeql.yml",
    "docker-hub.yml",
    "pr.yml",
    "release.yml",
    "security.yml",
    "verify.yml"
  ]);

  for (const [fileName, wf] of Object.entries(workflows)) {
    assert.ok(wf.name, `${fileName} must declare workflow name`);
    assert.ok(wf.permissions && typeof wf.permissions === "object", `${fileName} must declare explicit top-level permissions map`);
    for (const [scope, access] of Object.entries(wf.permissions)) {
      assert.equal(access, "read", `${fileName} top-level permission ${scope} must be read-only (got ${access})`);
    }

    assert.ok(wf.concurrency?.group, `${fileName} must declare concurrency.group`);
    if (fileName === "release.yml" || fileName === "bump-pi.yml") {
      assert.equal(wf.concurrency["cancel-in-progress"], "false", `${fileName} must not cancel in-progress runs`);
    } else {
      assert.equal(wf.concurrency["cancel-in-progress"], "true", `${fileName} must set cancel-in-progress: true`);
    }

    const jobIds = Object.keys(wf.jobs);
    assert.ok(jobIds.length > 0, `${fileName} must define at least one job`);
    for (const job of Object.values(wf.jobs)) {
      assert.equal(
        (job.if ?? "").includes("secrets."),
        false,
        `${fileName}:${job.id} job.if must not reference secrets context directly (actionlint)`
      );
      assert.equal(
        (job.if ?? "").includes("matrix."),
        false,
        `${fileName}:${job.id} job.if must not reference matrix context before matrix expansion (actionlint)`
      );
      for (const step of job.steps) {
        assert.equal(
          (step.if ?? "").includes("secrets."),
          false,
          `${fileName}:${job.id} step.if must not reference secrets context directly (actionlint)`
        );
      }
      assert.equal(
        Number.isInteger(job.timeoutMinutes) && job.timeoutMinutes > 0 && job.timeoutMinutes <= 60,
        true,
        `${fileName}:${job.id} must define timeout-minutes in 1..60 (got ${job.timeoutMinutes})`
      );
      if (job.permissions && typeof job.permissions === "object") {
        for (const [scope, access] of Object.entries(job.permissions)) {
          if (access === "write") {
            if (fileName === "release.yml") {
              assert.ok(
                job.id === "publish-release" || job.id === "publish-npm" || job.id === "publish-docker-hub",
                `unexpected write permission on ${fileName}:${job.id}.${scope}`
              );
            } else if (fileName === "docker-hub.yml") {
              assert.equal(job.id, "build-and-push", `unexpected write permission on ${fileName}:${job.id}.${scope}`);
              assert.ok(
                scope === "packages" || scope === "id-token" || scope === "attestations",
                `unexpected write permission scope on ${fileName}:${job.id}.${scope}`
              );
            } else if (fileName === "bump-pi.yml") {
              assert.equal(job.id, "bump-pi", `unexpected write permission on ${fileName}:${job.id}.${scope}`);
              assert.ok(
                scope === "contents" || scope === "pull-requests",
                `unexpected write permission scope on ${fileName}:${job.id}.${scope}`
              );
            } else if (fileName === "codeql.yml") {
              assert.equal(job.id, "analyze", `unexpected write permission on ${fileName}:${job.id}.${scope}`);
              assert.equal(scope, "security-events", `unexpected write permission scope on ${fileName}:${job.id}.${scope}`);
            } else {
              assert.fail(`unexpected write permission (${fileName}:${job.id}.${scope})`);
            }
          }
        }
      }
    }
  }
});

test("all GitHub Actions uses references are pinned to 40-char commit SHAs with version comments", () => {
  const expectedPins = new Map([
    ["actions/checkout", "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09"],
    ["actions/setup-node", "a0853c24544627f65ddf259abe73b1d18a591444"],
    ["actions/setup-python", "ece7cb06caefa5fff74198d8649806c4678c61a1"],
    ["actions/cache", "caa296126883cff596d87d8935842f9db880ef25"],
    ["actions/upload-artifact", "b7c566a772e6b6bfb58ed0dc250532a479d7789f"],
    ["actions/download-artifact", "37930b1c2abaa49bbe596cd826c3c89aef350131"],
    ["actions/attest-build-provenance", "e8998f949152b193b063cb0ec769d69d929409be"],
    ["Swatinem/rust-cache", "d1527c8f67ef9af357290475d4af4b0fab8f12e0"],
    ["amannn/action-semantic-pull-request", "48f256284bd46cdaab1048c3721360e808335d50"],
    ["actions/dependency-review-action", "bbc44d14a204704ccc493733616cd1e93a0321ec"],
    ["github/codeql-action/init", "536ab0cf61cdc964bbc218ac93b5274e7c297b2c"],
    ["github/codeql-action/analyze", "536ab0cf61cdc964bbc218ac93b5274e7c297b2c"],
    ["actions/create-github-app-token", "acaece7d8da19e4b5d04e168913c70a76932682e"],
    ["taiki-e/install-action", "ba5e746c23a7afe3397118297613968c6e2d46e6"],
    ["docker/setup-qemu-action", "c7c53464625b32c7a7e944ae62b3e17d2b600130"],
    ["docker/setup-buildx-action", "8d2750c68a42422c14e847fe6c8ac0403b4cbd6f"],
    ["docker/login-action", "c94ce9fb468520275223c153574b00df6fe4bcc9"],
    ["docker/metadata-action", "c299e40c65443455700f0fdfc63efafe5b349051"],
    ["docker/build-push-action", "10e90e3645eae34f1e60eeb005ba3a3d33f178e8"]
  ]);

  const workflows = loadAllWorkflows();
  for (const [fileName, wf] of Object.entries(workflows)) {
    assert.equal(
      /uses:\s*.*@v[0-9]/.test(wf.raw),
      false,
      `${fileName} must not reference unpinned @v* action tags`
    );
    for (const job of Object.values(wf.jobs)) {
      for (const step of job.steps) {
        if (!step.uses) continue;
        const match = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)@([0-9a-f]{40})\s+#\s*v\d+(?:\.\d+)*$/.exec(step.uses);
        assert.ok(match, `${fileName}:${job.id} uses must be pinned to 40-char SHA with # vX comment (got ${step.uses})`);
        const [, actionName, sha] = match;
        assert.equal(
          expectedPins.get(actionName),
          sha,
          `${fileName}:${job.id} action ${actionName} SHA mismatch (got ${sha})`
        );
      }
    }
  }
});

test("verify.yml configures actionlint, static-check, Linux/Windows core & inline-native desktop, decoupled pa-relay/mobile-flutter, macos-verify, and fail-closed verify-summary", (t) => {
  const { "verify.yml": verify } = loadAllWorkflows();
  assert.match(verify.raw, /schedule:\r?\n\s+-\s+cron:\s*["']0 2 \* \* \*["']/);
  assert.equal(/^\s+paths(?:-ignore)?:/m.test(verify.raw.split(/^jobs:/m)[0]), false, "verify.yml must never add on.paths or paths-ignore");
  assert.equal(
    verify.concurrency.group,
    "verify-v2-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}"
  );
  assert.equal(verify.concurrency["cancel-in-progress"], "true");

  assert.deepEqual(Object.keys(verify.jobs), [
    "changes",
    "actionlint",
    "static-check",
    "core",
    "desktop",
    "pa-relay",
    "mobile-flutter",
    "macos-verify",
    "verify-summary"
  ]);

  const {
    changes,
    actionlint,
    "static-check": staticCheck,
    core,
    desktop,
    "pa-relay": paRelay,
    "mobile-flutter": mobileFlutter,
    "macos-verify": macosVerify,
    "verify-summary": summary
  } = verify.jobs;

  // 1. changes 前置检测（fetch-depth: 0 + 原生 git diff 分流脚本 + 10 路 verify 输出）
  assert.deepEqual(changes.needs, []);
  assert.equal(changes.runsOn, "ubuntu-latest");
  assert.equal(changes.timeoutMinutes, 5);
  assert.deepEqual(Object.keys(changes.outputs).sort(), [
    "docs_only",
    "native_changed",
    "renderer_only",
    "run_check",
    "run_core",
    "run_desktop",
    "run_mobile",
    "run_native",
    "run_native_live",
    "run_pa"
  ]);
  const changesCheckout = changes.steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(changesCheckout?.with["fetch-depth"], "0");
  const classifyStep = changes.steps.find((s) => (s.run ?? "").includes("node .github/scripts/classify-changes.mjs"));
  assert.ok(classifyStep, "verify.yml changes must run .github/scripts/classify-changes.mjs");
  assert.equal(classifyStep.env.PR_BASE_SHA, "${{ github.event.pull_request.base.sha }}");
  assert.equal(classifyStep.env.PUSH_BEFORE_SHA, "${{ github.event.before }}");

  // 1.5 actionlint 静态校验作业（无条件并行）
  assert.deepEqual(actionlint.needs, []);
  assert.equal(actionlint.if, "");
  assert.equal(actionlint.runsOn, "ubuntu-latest");
  assert.equal(actionlint.timeoutMinutes, 5);
  const actionlintRunStep = actionlint.steps.find((s) => (s.run ?? "").includes("actionlint"));
  assert.ok(actionlintRunStep, "verify.yml actionlint must install with checksum verification and run actionlint");
  assert.ok(actionlintRunStep.run.includes("sha256sum -c"), "verify.yml actionlint download must verify SHA256 checksum");

  // 2. 拓扑依赖、条件门槛与矩阵维度
  assert.deepEqual(staticCheck.needs, ["changes"]);
  assert.equal(staticCheck.if, "needs.changes.outputs.run_check == 'true'");
  assert.equal(staticCheck.runsOn, "ubuntu-latest");
  assert.equal(staticCheck.timeoutMinutes, 10);

  assert.deepEqual(core.needs, ["changes"]);
  assert.equal(core.if, "needs.changes.outputs.run_core == 'true'");
  assert.deepEqual(core.matrixOs, ["ubuntu-latest", "windows-latest"]);
  assert.equal(core.timeoutMinutes, 15);
  assert.ok(
    core.matrixInclude.some((item) => item.os === "ubuntu-latest" && item["node-version"] === "22.19.0"),
    "verify.yml core must retain ubuntu-latest Node 22.19.0 compatibility leg"
  );

  assert.deepEqual(desktop.needs, ["changes"]);
  assert.equal(desktop.if, "needs.changes.outputs.run_desktop == 'true'");
  assert.deepEqual(desktop.matrixOs, ["ubuntu-latest", "windows-latest"]);
  assert.equal(desktop.timeoutMinutes, 30);

  assert.deepEqual(paRelay.needs, ["changes"]);
  assert.equal(paRelay.if, "needs.changes.outputs.run_pa == 'true'");
  assert.equal(paRelay.runsOn, "ubuntu-latest");
  assert.equal(paRelay.timeoutMinutes, 10);

  assert.deepEqual(mobileFlutter.needs, ["changes"]);
  assert.equal(mobileFlutter.if, "needs.changes.outputs.run_mobile == 'true'");
  assert.equal(mobileFlutter.runsOn, "ubuntu-latest");
  assert.equal(mobileFlutter.timeoutMinutes, 15);

  assert.deepEqual(macosVerify.needs, ["changes"]);
  assert.equal(
    macosVerify.if,
    "github.event_name != 'pull_request' && (needs.changes.outputs.run_core == 'true' || needs.changes.outputs.run_desktop == 'true' || needs.changes.outputs.run_native == 'true')"
  );
  assert.equal(macosVerify.runsOn, "macos-latest");
  assert.equal(macosVerify.timeoutMinutes, 45);

  assert.equal(summary.name, "Verify All");
  assert.deepEqual(summary.needs, [
    "changes",
    "actionlint",
    "static-check",
    "core",
    "desktop",
    "pa-relay",
    "mobile-flutter",
    "macos-verify"
  ]);
  assert.equal(summary.if, "always()");
  assert.equal(summary.runsOn, "ubuntu-latest");
  assert.equal(summary.timeoutMinutes, 5);

  // 2.5 static-check: 无 Python/debugpy，承载 npm run check / 100755 / npm pack 及 run_core=false 时的 5 项轻量根仓契约测试
  assert.equal(
    staticCheck.steps.some((s) => (s.uses ?? "").startsWith("actions/setup-python@")),
    false,
    "verify.yml static-check must not install Python/debugpy"
  );
  const gitModeStep = staticCheck.steps.find((s) => (s.run ?? "").includes("git ls-files --stage scripts/equaxis.mjs"));
  assert.ok(gitModeStep && gitModeStep.run.includes("100755"));
  assert.ok(staticCheck.steps.some((s) => (s.run ?? "").includes("npm run check")));
  assert.ok(staticCheck.steps.some((s) => (s.run ?? "").includes("npm pack --dry-run --json")));
  assert.equal(
    staticCheck.steps.some((s) => (s.run ?? "").includes("node scripts/check-file-size.mjs")),
    false,
    "verify.yml static-check must not duplicate check-file-size.mjs outside npm run check"
  );
  const rootContractStep = staticCheck.steps.find(
    (s) => (s.run ?? "").includes("tests/preview-inspect.test.mjs")
  );
  assert.ok(rootContractStep, "verify.yml static-check must run 5 root contract tests when core is skipped");
  assert.equal(rootContractStep.if, "needs.changes.outputs.run_core == 'false'");
  assert.equal(rootContractStep.env.EQUAXIS_HUB_PORT, "0");
  for (const testFile of [
    "tests/preview-inspect.test.mjs",
    "tests/e2e-workflow.test.mjs",
    "tests/error-visibility-lint.test.mjs",
    "tests/ci-workflows.test.mjs",
    "tests/file-size-gate.test.mjs"
  ]) {
    assert.ok(rootContractStep.run.includes(testFile), `static-check contract test step missing ${testFile}`);
  }

  // 3. core: debugpy-site 缓存含 runner.arch、不含已迁至 static-check 的步骤
  assert.equal(core.steps.some((s) => (s.run ?? "").includes("npm run check")), false);
  assert.equal(core.steps.some((s) => (s.run ?? "").includes("git ls-files --stage scripts/equaxis.mjs")), false);
  assert.equal(core.steps.some((s) => (s.run ?? "").includes("npm pack --dry-run --json")), false);

  const coreSetupPython = core.steps.find((s) => (s.uses ?? "").startsWith("actions/setup-python@"));
  assert.ok(coreSetupPython, "verify.yml core must set up Python");
  assert.equal(coreSetupPython.with.cache, undefined, "setup-python must not use cache: pip without requirements file");

  const debugpyCache = core.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").includes("debugpy-site")
  );
  assert.ok(debugpyCache, "verify.yml core must cache ~/.equaxis-ci/debugpy-site");
  assert.equal(debugpyCache.with.path, "~/.equaxis-ci/debugpy-site");
  assert.equal(debugpyCache.with.key, "${{ runner.os }}-${{ runner.arch }}-py312-debugpy-site-v1");

  const installDebugpy = core.steps.find((s) => (s.run ?? "").includes("pip install") && (s.run ?? "").includes("debugpy"));
  assert.ok(installDebugpy, "verify.yml core must install debugpy into debugpy-site on cache miss");
  assert.ok((installDebugpy.if ?? "").includes("cache-hit != 'true'"));

  const verifyDebugpy = core.steps.find((s) => (s.run ?? "").includes("import debugpy.adapter"));
  assert.ok(verifyDebugpy, "verify.yml core must inject PYTHONPATH and verify import debugpy.adapter");
  assert.ok(verifyDebugpy.run.includes("GITHUB_ENV"));
  assert.ok(verifyDebugpy.run.includes("PYTHONPATH"));

  for (const allOsCmd of [
    "npm ci --prefer-offline --no-audit --no-fund",
    "npm test",
    "npm run eval:bench -- --baseline --json",
    "npm run test:protocols"
  ]) {
    const step = core.steps.find((s) => (s.run ?? "").includes(allOsCmd));
    assert.ok(step, `verify.yml core missing command: ${allOsCmd}`);
    assert.equal(step.if, undefined, `verify.yml core step '${allOsCmd}' must run on all core matrix entries`);
  }

  const evalUpload = core.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/upload-artifact@") && (s.with.name ?? "").includes("eval-benchmark")
  );
  assert.ok(evalUpload, "verify.yml core must upload eval-benchmark JSON artifact");
  assert.ok((evalUpload.with.name ?? "").includes("${{ matrix.os }}") && (evalUpload.with.name ?? "").includes("${{ matrix.node-version }}"));
  assert.ok((evalUpload.with.path ?? "").includes("eval-benchmark.json"));

  // 4. desktop: 内联 native 二进制缓存（含 runner.arch、rustc 版本与 rust-toolchain.toml，无 restore-keys）、无 download-artifact、先 build 后 test
  assert.equal(
    desktop.steps.some((s) => (s.uses ?? "").startsWith("actions/download-artifact@")),
    false,
    "verify.yml desktop must inline native cache/build without cross-OS download-artifact barrier"
  );
  const rustcVerStep = desktop.steps.find((s) => s.id === "rustc-ver");
  assert.ok(rustcVerStep && rustcVerStep.shell === "bash" && rustcVerStep.run.includes("rustc -V"));
  assert.equal(rustcVerStep.run.includes("sha256sum"), false, "rustc-ver step must not depend on sha256sum");

  const nativeBinCache = desktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").includes("native-bin")
  );
  assert.ok(nativeBinCache, "verify.yml desktop must cache ~/.equaxis-ci/native-bin");
  assert.equal(nativeBinCache.id, "native-bin-cache");
  assert.equal(nativeBinCache.with.path, "~/.equaxis-ci/native-bin");
  assert.equal(
    nativeBinCache.with.key,
    "equaxis-native-bin-${{ runner.os }}-${{ runner.arch }}-${{ steps.rustc-ver.outputs.version }}-${{ hashFiles('crates/equaxis-native/**', 'rust-toolchain.toml') }}"
  );
  assert.equal(nativeBinCache.with["restore-keys"], undefined, "native binary cache must not use restore-keys");

  const nativeRustCache = desktop.steps.find((s) => (s.uses ?? "").startsWith("Swatinem/rust-cache@"));
  assert.ok(nativeRustCache, "verify.yml desktop must use Swatinem/rust-cache");
  assert.ok((nativeRustCache.if ?? "").includes("native-bin-cache.outputs.cache-hit != 'true'"));
  assert.ok((nativeRustCache.if ?? "").includes("needs.changes.outputs.native_changed == 'true'"));

  const nativeLintIdx = desktop.steps.findIndex(
    (s) =>
      (s.run ?? "").includes("cargo fmt --manifest-path crates/equaxis-native/Cargo.toml -- --check") &&
      (s.run ?? "").includes("cargo clippy --manifest-path crates/equaxis-native/Cargo.toml --all-targets -- -D warnings")
  );
  const nativeTestIdx = desktop.steps.findIndex((s) =>
    (s.run ?? "").includes("cargo test --manifest-path crates/equaxis-native/Cargo.toml")
  );
  const nativeBuildIdx = desktop.steps.findIndex((s) =>
    (s.run ?? "").includes("cargo build --release --manifest-path crates/equaxis-native/Cargo.toml")
  );
  assert.ok(nativeLintIdx !== -1 && nativeTestIdx !== -1 && nativeBuildIdx !== -1);
  assert.ok(nativeLintIdx < nativeTestIdx && nativeTestIdx < nativeBuildIdx, "native fmt/clippy -> test -> build order required");
  assert.equal(desktop.steps[nativeLintIdx].if, "needs.changes.outputs.native_changed == 'true'");
  assert.equal(desktop.steps[nativeTestIdx].if, "needs.changes.outputs.native_changed == 'true'");
  assert.equal(
    desktop.steps[nativeBuildIdx].if,
    "steps.native-bin-cache.outputs.cache-hit != 'true' || needs.changes.outputs.native_changed == 'true'"
  );
  for (const idx of [nativeLintIdx, nativeTestIdx, nativeBuildIdx]) {
    assert.equal(
      desktop.steps[idx].shell,
      undefined,
      "cargo steps must keep default shell so Windows PATH keeps System32 before Git usr/bin"
    );
  }

  const nativeSave = desktop.steps.find((s) => (s.name ?? "").includes("Save compiled native binary"));
  assert.ok(nativeSave && nativeSave.run.includes(".equaxis-ci/native-bin"));
  assert.equal(nativeSave.if, desktop.steps[nativeBuildIdx].if);

  const nativeRestore = desktop.steps.find((s) => (s.name ?? "").includes("Restore cached native binary"));
  assert.ok(nativeRestore && nativeRestore.run.includes("chmod +x"));
  assert.ok((nativeRestore.if ?? "").includes("native-bin-cache.outputs.cache-hit == 'true'"));
  assert.ok((nativeRestore.if ?? "").includes("needs.changes.outputs.native_changed != 'true'"));

  const electronVerStep = desktop.steps.find((s) => s.id === "electron-ver");
  assert.ok(electronVerStep && electronVerStep.run.includes("desktop/package-lock.json") && electronVerStep.run.includes("node_modules/electron"));
  const electronCache = desktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").toLowerCase().includes("electron")
  );
  assert.ok(electronCache, "verify.yml desktop must cache Electron download directory");
  assert.equal(electronCache.with.key, "${{ runner.os }}-${{ runner.arch }}-electron-v${{ steps.electron-ver.outputs.version }}");
  assert.equal(electronCache.with["restore-keys"], undefined, "Electron cache must not use restore-keys");

  const winNativeStep = desktop.steps.find((s) => (s.run ?? "").includes("tests/sandbox-kernel.test.mjs"));
  assert.ok(winNativeStep, "verify.yml desktop must run Windows live native sandbox test");
  assert.equal(winNativeStep.if, "runner.os == 'Windows' && needs.changes.outputs.run_native_live == 'true'");
  assert.equal(winNativeStep.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX, "1");

  const contentSearchStep = desktop.steps.find((s) => (s.run ?? "").includes("tests/content-search.test.mjs"));
  assert.ok(contentSearchStep);
  assert.equal(contentSearchStep.if, "needs.changes.outputs.run_native_live == 'true'");
  assert.equal(contentSearchStep.env.EQUAXIS_REQUIRE_NATIVE_SEARCH, "1");

  const desktopLint = desktop.steps.find((s) => (s.run ?? "").includes("npm --prefix desktop run lint"));
  assert.ok(desktopLint && desktopLint.if === "runner.os == 'Linux'", "verify.yml desktop lint runs on Linux only");
  const desktopTypecheck = desktop.steps.find((s) => (s.run ?? "").includes("npm --prefix desktop run typecheck"));
  assert.ok(desktopTypecheck && desktopTypecheck.if === "runner.os == 'Linux'", "verify.yml desktop typecheck runs on Linux only");

  const desktopBuildIdx = desktop.steps.findIndex((s) => (s.run ?? "").trim() === "npm --prefix desktop run build");
  const desktopTestIdx = desktop.steps.findIndex((s) => (s.run ?? "").trim() === "npm --prefix desktop test");
  assert.ok(desktopBuildIdx !== -1 && desktopTestIdx !== -1 && desktopBuildIdx < desktopTestIdx, "Desktop build must precede Desktop test suite");
  assert.equal(desktop.steps[desktopTestIdx].env.EQUAXIS_BUNDLE_DIST_DIR, "dist/renderer");
  assert.equal(desktop.steps[desktopTestIdx].env.EQUAXIS_HUB_PORT, "0");

  const paWebBuild = desktop.steps.find((s) => (s.run ?? "").includes("npm --prefix desktop run build:pa-web"));
  assert.ok(paWebBuild && paWebBuild.if === "runner.os == 'Linux' && needs.changes.outputs.run_pa == 'true'");

  const packagedSmoke = desktop.steps.find((s) => (s.run ?? "").includes("verify-packaged-layout.mjs --stage-check"));
  assert.ok(packagedSmoke && packagedSmoke.if === "runner.os == 'Windows' && needs.changes.outputs.run_native_live == 'true'");

  const desktopSmoke = desktop.steps.find((s) => (s.run ?? "").trim() === "npm run smoke:desktop");
  assert.ok(desktopSmoke && desktopSmoke.if === undefined, "Desktop smoke suite must always run (including renderer_only)");

  const playwrightLocate = desktop.steps.find((s) => (s.run ?? "").includes("equaxis-playwright-e2e-results"));
  const playwrightUpload = desktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/upload-artifact@") && (s.with.name ?? "").includes("playwright-e2e-results")
  );
  assert.ok(playwrightLocate && (playwrightLocate.if ?? "").includes("failure()"));
  assert.ok(playwrightUpload && (playwrightUpload.if ?? "").includes("failure()"));
  assert.equal(playwrightUpload.with["if-no-files-found"], "ignore");

  // 5. pa-relay: 干净环境安装 Worker 依赖、在安装 root 依赖前执行 Relay 类型检查并运行 PA 协议与中继测试
  const paRelaySetupNode = paRelay.steps.find((s) => (s.uses ?? "").startsWith("actions/setup-node@"));
  assert.ok(paRelaySetupNode, "verify.yml pa-relay must set up Node.js");
  assert.equal(paRelaySetupNode.with["node-version"], "24");
  assert.equal(paRelaySetupNode.with.cache, "npm");
  assert.ok((paRelaySetupNode.with["cache-dependency-path"] ?? "").includes("package-lock.json"));
  assert.ok((paRelaySetupNode.with["cache-dependency-path"] ?? "").includes("relay/package-lock.json"));

  const relayCiIdx = paRelay.steps.findIndex((s) =>
    (s.run ?? "").includes("npm --prefix relay ci --prefer-offline --no-audit --no-fund")
  );
  const relayTypecheckIdx = paRelay.steps.findIndex((s) =>
    (s.run ?? "").includes("npm --prefix relay run typecheck")
  );
  const rootCiIdx = paRelay.steps.findIndex((s) =>
    (s.run ?? "").trim() === "npm ci --prefer-offline --no-audit --no-fund"
  );
  const paTestIdx = paRelay.steps.findIndex((s) =>
    (s.run ?? "").includes("node --test tests/pa-pairing-and-protocol-v1.test.mjs tests/pa-relay-and-warm-pool.test.mjs")
  );
  assert.ok(relayCiIdx !== -1 && relayTypecheckIdx > relayCiIdx && rootCiIdx > relayTypecheckIdx && paTestIdx > rootCiIdx);
  assert.equal(paRelay.steps[paTestIdx].env.EQUAXIS_HUB_PORT, "0");

  // 5.5 mobile-flutter: 使用 SHA 固定 actions/cache + 官方 SHA-256 校验 Flutter 3.50.1 安装（兼容仓库强制 SHA 锁定），由 run_mobile 独立触发
  assert.equal(
    mobileFlutter.steps.some((s) => (s.uses ?? "").startsWith("subosito/flutter-action@")),
    false,
    "verify.yml mobile-flutter must not depend on subosito/flutter-action (unpinned inner actions/cache@v5)"
  );
  const flutterCache = mobileFlutter.steps.find((s) => s.id === "flutter-cache");
  assert.ok(flutterCache && (flutterCache.uses ?? "").startsWith("actions/cache@"));
  const flutterInstall = mobileFlutter.steps.find((s) => (s.run ?? "").includes("flutter_linux_3.50.1-stable.tar.xz"));
  assert.ok(flutterInstall, "verify.yml mobile-flutter must download official Flutter 3.50.1 tarball");
  assert.ok((flutterInstall.run ?? "").includes("sha256sum -c -"), "Flutter SDK tarball must verify SHA-256");
  const flutterPubGetIdx = mobileFlutter.steps.findIndex((s) => (s.run ?? "").includes("flutter pub get --enforce-lockfile"));
  const flutterAnalyzeIdx = mobileFlutter.steps.findIndex((s) => (s.run ?? "").includes("flutter analyze --no-pub"));
  const flutterTestIdx = mobileFlutter.steps.findIndex((s) => (s.run ?? "").includes("flutter test --no-pub"));
  assert.ok(flutterPubGetIdx !== -1 && flutterAnalyzeIdx > flutterPubGetIdx && flutterTestIdx > flutterAnalyzeIdx);
  for (const idx of [flutterPubGetIdx, flutterAnalyzeIdx, flutterTestIdx]) {
    assert.equal(mobileFlutter.steps[idx]["working-directory"], "mobile");
  }

  // 5.6 macos-verify: 单机顺序执行 core（按 run_core）与内联 native+desktop（按 run_desktop || run_native）
  const macCoreTest = macosVerify.steps.find((s) => (s.run ?? "").trim() === "npm test");
  assert.ok(macCoreTest && macCoreTest.if === "needs.changes.outputs.run_core == 'true'");
  const macEvalUpload = macosVerify.steps.find((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.equal(macEvalUpload?.with.name, "eval-benchmark-macos-latest-node-24");
  const macNativeCache = macosVerify.steps.find((s) => s.id === "native-bin-cache");
  assert.ok(macNativeCache && macNativeCache.with["restore-keys"] === undefined);
  assert.equal(macNativeCache.with.key, nativeBinCache.with.key);
  for (const cargoStep of macosVerify.steps.filter((s) => (s.run ?? "").includes("cargo "))) {
    assert.equal(cargoStep.shell, undefined, "macos-verify cargo steps must keep default shell");
  }
  const macElectronCache = macosVerify.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").toLowerCase().includes("electron")
  );
  assert.ok(macElectronCache && macElectronCache.with["restore-keys"] === undefined);
  assert.equal(macElectronCache.with.key, electronCache.with.key);
  const macBuildIdx = macosVerify.steps.findIndex((s) => (s.run ?? "").trim() === "npm --prefix desktop run build");
  const macTestIdx = macosVerify.steps.findIndex((s) => (s.run ?? "").trim() === "npm --prefix desktop test");
  assert.ok(macBuildIdx !== -1 && macTestIdx !== -1 && macBuildIdx < macTestIdx);
  assert.equal(macosVerify.steps[macTestIdx].env.EQUAXIS_BUNDLE_DIST_DIR, "dist/renderer");
  assert.ok(macosVerify.steps.some((s) => (s.run ?? "").trim() === "npm run smoke:desktop"));

  // 6. verify-summary: 反向 fail-closed 检查、expected_run 严格同构与实跑 bash 行为验证
  const summaryStep = summary.steps.find((s) => (s.run ?? "").includes("CHANGES_RESULT"));
  assert.ok(summaryStep, "verify-summary must validate changes and upstream job results");
  assert.equal(summaryStep.env.EVENT_NAME, "${{ github.event_name }}");
  assert.equal(summaryStep.env.CHANGES_RESULT, "${{ needs.changes.result }}");
  assert.equal(summaryStep.env.ACTIONLINT_RESULT, "${{ needs.actionlint.result }}");
  assert.equal(summaryStep.env.RUN_CHECK, "${{ needs.changes.outputs.run_check }}");
  assert.equal(summaryStep.env.STATIC_CHECK_RESULT, "${{ needs.static-check.result }}");
  assert.equal(summaryStep.env.RUN_CORE, "${{ needs.changes.outputs.run_core }}");
  assert.equal(summaryStep.env.CORE_RESULT, "${{ needs.core.result }}");
  assert.equal(summaryStep.env.RUN_NATIVE, "${{ needs.changes.outputs.run_native }}");
  assert.equal(summaryStep.env.RUN_DESKTOP, "${{ needs.changes.outputs.run_desktop }}");
  assert.equal(summaryStep.env.DESKTOP_RESULT, "${{ needs.desktop.result }}");
  assert.equal(summaryStep.env.RUN_PA, "${{ needs.changes.outputs.run_pa }}");
  assert.equal(summaryStep.env.PA_RELAY_RESULT, "${{ needs.pa-relay.result }}");
  assert.equal(summaryStep.env.RUN_MOBILE, "${{ needs.changes.outputs.run_mobile }}");
  assert.equal(summaryStep.env.MOBILE_FLUTTER_RESULT, "${{ needs.mobile-flutter.result }}");
  assert.equal(summaryStep.env.MACOS_VERIFY_RESULT, "${{ needs.macos-verify.result }}");
  assert.ok(summaryStep.run.includes('if [ "${expected_run}" = "false" ]; then'));
  assert.ok(summaryStep.run.includes('check_job "static-check" "${RUN_CHECK}" "${STATIC_CHECK_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "core" "${RUN_CORE}" "${CORE_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "desktop" "${RUN_DESKTOP}" "${DESKTOP_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "pa-relay" "${RUN_PA}" "${PA_RELAY_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "mobile-flutter" "${RUN_MOBILE}" "${MOBILE_FLUTTER_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "macos-verify" "${RUN_MACOS}" "${MACOS_VERIFY_RESULT}"'));
  assert.ok(summaryStep.run.includes("GITHUB_STEP_SUMMARY"));

  const bashBin = resolveBashBinary();
  if (bashBin) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-verify-summary-"));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const runSummary = (overrides) => {
      const summaryFile = path.join(tmpDir, `summary-${Math.random().toString(16).slice(2)}.md`);
      const env = {
        PATH: process.env.PATH ?? "",
        EVENT_NAME: "pull_request",
        DOCS_ONLY: "false",
        CHANGES_RESULT: "success",
        ACTIONLINT_RESULT: "success",
        RUN_CHECK: "true",
        STATIC_CHECK_RESULT: "success",
        RUN_CORE: "true",
        CORE_RESULT: "success",
        RUN_NATIVE: "false",
        RUN_DESKTOP: "true",
        DESKTOP_RESULT: "success",
        RUN_PA: "false",
        PA_RELAY_RESULT: "skipped",
        RUN_MOBILE: "false",
        MOBILE_FLUTTER_RESULT: "skipped",
        MACOS_VERIFY_RESULT: "skipped",
        GITHUB_STEP_SUMMARY: summaryFile,
        ...overrides
      };
      try {
        execFileSync(bashBin, ["-c", summaryStep.run], { env, encoding: "utf8", stdio: "pipe", windowsHide: true });
        return { ok: true, summaryText: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "" };
      } catch (error) {
        return {
          ok: false,
          status: error?.status,
          stderr: String(error?.stderr ?? "")
        };
      }
    };

    const prOk = runSummary({});
    assert.equal(prOk.ok, true, "PR with macOS skipped must succeed");
    assert.match(prOk.summaryText, /macos-verify/);

    const prDocs = runSummary({
      DOCS_ONLY: "true",
      RUN_CHECK: "false",
      STATIC_CHECK_RESULT: "skipped",
      RUN_CORE: "false",
      CORE_RESULT: "skipped",
      RUN_DESKTOP: "false",
      DESKTOP_RESULT: "skipped"
    });
    assert.equal(prDocs.ok, true);
    assert.equal(prDocs.summaryText, "", "docs-only PR must not emit macOS deferral notice");

    const emptyExpected = runSummary({ RUN_CORE: "", CORE_RESULT: "skipped" });
    assert.equal(emptyExpected.ok, false, "empty expected_run must fail-closed when job skipped");

    const unknownExpected = runSummary({ RUN_PA: "maybe", PA_RELAY_RESULT: "skipped" });
    assert.equal(unknownExpected.ok, false, "unknown expected_run must fail-closed when job skipped");

    const pushMissingMac = runSummary({ EVENT_NAME: "push", MACOS_VERIFY_RESULT: "skipped" });
    assert.equal(pushMissingMac.ok, false, "push with core/desktop/native must require macos-verify success");

    const pushWithMac = runSummary({ EVENT_NAME: "push", MACOS_VERIFY_RESULT: "success" });
    assert.equal(pushWithMac.ok, true);
    assert.equal(pushWithMac.summaryText, "");

    const pushDocs = runSummary({
      EVENT_NAME: "push",
      DOCS_ONLY: "true",
      RUN_CHECK: "false",
      STATIC_CHECK_RESULT: "skipped",
      RUN_CORE: "false",
      CORE_RESULT: "skipped",
      RUN_DESKTOP: "false",
      DESKTOP_RESULT: "skipped",
      MACOS_VERIFY_RESULT: "skipped"
    });
    assert.equal(pushDocs.ok, true);

    const pushAmbiguousMac = runSummary({
      EVENT_NAME: "push",
      RUN_CORE: "false",
      CORE_RESULT: "skipped",
      RUN_DESKTOP: "false",
      DESKTOP_RESULT: "skipped",
      RUN_NATIVE: "",
      MACOS_VERIFY_RESULT: "skipped"
    });
    assert.equal(pushAmbiguousMac.ok, false, "push with empty RUN_NATIVE and skipped macos-verify must fail-closed");

    const skippedFailed = runSummary({ RUN_MOBILE: "false", MOBILE_FLUTTER_RESULT: "failure" });
    assert.equal(skippedFailed.ok, false, "expected-skipped job that failed must fail verify-summary");
  }
});

test("classify-changes handles 12-flag routing matrix, rename bypass, and fail-closed fallbacks", (t) => {
  const flags = (overrides = {}) => ({
    docs_only: false,
    run_check: false,
    run_core: false,
    run_native: false,
    native_changed: false,
    run_desktop: false,
    run_native_live: false,
    renderer_only: false,
    run_pa: false,
    run_mobile: false,
    run_codeql_js: false,
    run_codeql_rust: false,
    ...overrides
  });
  const ALL_RUN = flags({
    run_check: true,
    run_core: true,
    run_native: true,
    native_changed: true,
    run_desktop: true,
    run_native_live: true,
    run_pa: true,
    run_mobile: true,
    run_codeql_js: true,
    run_codeql_rust: true
  });
  const DOCS_ONLY = flags({ docs_only: true });

  // 1. 纯文档与静态资产（含 .gitignore / LICENSE*，不含 CHANGELOG.md / .gitattributes）
  for (const eventName of ["pull_request", "push"]) {
    assert.deepEqual(
      classifyChangedPaths(
        [
          "README.md",
          "README.zh-CN.md",
          "assets/equaxis-logo-dark.svg",
          "docs/guide.md",
          "docs/pa/PA_MOBILE_DEVELOPMENT.md",
          "docs/engineering/PROTOCOLS_MAP.md",
          ".gitignore",
          "LICENSE",
          "LICENSE.md"
        ],
        { eventName }
      ),
      DOCS_ONLY
    );
  }
  assert.equal(isDocOrAssetPath(".gitattributes"), false);
  assert.equal(isDocOrAssetPath("CHANGELOG.md"), false);
  assert.equal(isDocOrAssetPath("./CHANGELOG.md"), false);
  assert.equal(isDocOrAssetPath(".pi/skills/demo.md"), false);
  assert.equal(isDocOrAssetPath("desktop/README.md"), false);
  assert.equal(isDocOrAssetPath("docs/../src/a.mjs"), false);
  assert.equal(isDocOrAssetPath(null), false);

  // 2. 精确 12 标志分流矩阵
  const matrixCases = [
    [
      ["desktop/src/renderer/App.tsx"],
      flags({ run_check: true, run_desktop: true, renderer_only: true, run_codeql_js: true })
    ],
    [
      ["README.md", "assets/equaxis-logo-dark.svg", "desktop/src/renderer/components/EquaxisMark.tsx"],
      flags({ run_check: true, run_desktop: true, renderer_only: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/pa-web/pa-relay-client.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/main/index.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/preload/index.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["desktop/tests/bundle-size.test.mjs"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/main/pa-fleet/node-downlink.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/main/pa-fleet-manager.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["desktop/tests/pa-fleet-manager.test.mjs"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/shared/fonts.ts"],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/shared/protocol.ts"],
      flags({
        run_check: true,
        run_core: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_mobile: true,
        run_codeql_js: true
      })
    ],
    [
      ["desktop/src/shared/protocol/pa.ts"],
      flags({
        run_check: true,
        run_core: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_mobile: true,
        run_codeql_js: true
      })
    ],
    ...[
      "desktop/package.json",
      "desktop/package-lock.json",
      "desktop/scripts/build.mjs",
      "desktop/build/icon.png",
      "desktop/vite.config.ts",
      "desktop/tsconfig.json",
      "desktop/index.html",
      "desktop/eslint.config.mjs",
      "desktop/playwright.config.ts"
    ].map((file) => [
      [file],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ]),
    [
      ["desktop/vite.pa-web.config.ts"],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["src/runtime-profiles.mjs"],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["src/pa-relay/uplink.mjs"],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_pa: true, run_codeql_js: true })
    ],
    [
      ["src/pa-relay/protocol.mjs"],
      flags({
        run_check: true,
        run_core: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_mobile: true,
        run_codeql_js: true
      })
    ],
    [
      ["packages/memory/dreamer.mjs"],
      flags({ run_check: true, run_core: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["packages/protocol/permission.mjs"],
      flags({
        run_check: true,
        run_core: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_mobile: true,
        run_codeql_js: true
      })
    ],
    [
      ["crates/equaxis-native/src/git_engine.rs"],
      flags({
        run_check: true,
        run_native: true,
        native_changed: true,
        run_desktop: true,
        run_native_live: true,
        run_codeql_rust: true
      })
    ],
    ...[
      "crates/equaxis-native/Cargo.toml",
      "crates/equaxis-native/Cargo.lock",
      "crates/equaxis-native/deny.toml",
      "crates/equaxis-native/build.rs",
      "rust-toolchain.toml"
    ].map((file) => [
      [file],
      flags({
        run_check: true,
        run_core: true,
        run_native: true,
        native_changed: true,
        run_desktop: true,
        run_native_live: true,
        run_codeql_rust: true
      })
    ]),
    [["mobile/lib/models/pa_protocol.dart"], flags({ run_check: true, run_mobile: true })],
    [["mobile/pubspec.yaml"], flags({ run_check: true, run_mobile: true })],
    [["relay/src/index.ts"], flags({ run_check: true, run_pa: true, run_codeql_js: true })],
    [["./relay\\src\\pairing.ts"], flags({ run_check: true, run_pa: true, run_codeql_js: true })],
    [["relay/package.json"], flags({ run_check: true, run_pa: true, run_codeql_js: true })],
    [["relay/package-lock.json"], flags({ run_check: true, run_pa: true, run_codeql_js: true })],
    [["relay/tsconfig.json"], flags({ run_check: true, run_pa: true, run_codeql_js: true })],
    [["relay/README.md"], flags({ run_check: true, run_pa: true })],
    [["relay/wrangler.jsonc"], flags({ run_check: true, run_pa: true })],
    // 混合路径逻辑或合并 + renderer_only 收缩
    [
      ["desktop/src/renderer/App.tsx", "desktop/src/main/index.ts"],
      flags({ run_check: true, run_desktop: true, run_native_live: true, run_codeql_js: true })
    ],
    [
      ["desktop/src/renderer/App.tsx", "mobile/lib/main.dart"],
      flags({ run_check: true, run_desktop: true, run_mobile: true, run_codeql_js: true })
    ],
    [
      ["crates/equaxis-native/src/lib.rs", "relay/README.md"],
      flags({
        run_check: true,
        run_native: true,
        native_changed: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_codeql_rust: true
      })
    ],
    [
      ["docs/pa/PA_MOBILE_DEVELOPMENT.md", "packages/protocol/secrets.mjs"],
      flags({
        run_check: true,
        run_core: true,
        run_desktop: true,
        run_native_live: true,
        run_pa: true,
        run_mobile: true,
        run_codeql_js: true
      })
    ]
  ];

  for (const [paths, expected] of matrixCases) {
    const actual = classifyChangedPaths(paths, { eventName: "pull_request" });
    assert.deepEqual(actual, expected, `mismatch for ${JSON.stringify(paths)}`);
    if (actual.run_native || actual.native_changed) {
      assert.equal(actual.run_desktop, true, `native flag requires run_desktop for ${JSON.stringify(paths)}`);
    }
  }

  // 3. isPaOrSharedProtocolPath 与 run_pa/mobile 解耦
  assert.equal(isPaOrSharedProtocolPath("mobile/pubspec.yaml"), false);
  for (const paPath of [
    "relay/src/index.ts",
    "./relay\\src\\pairing.ts",
    "src/pa-relay/protocol.mjs",
    "desktop/src/shared/protocol/pa.ts",
    "desktop/src/shared/protocol.ts",
    "desktop/src/pa-web/pa-relay-client.ts",
    "desktop/src/main/pa-fleet/node-downlink.ts",
    "desktop/src/main/pa-fleet-manager.ts",
    "packages/protocol/permission.mjs",
    "desktop/tests/pa-fleet-manager.test.mjs",
    "tests/pa-pairing-and-protocol-v1.test.mjs",
    ".github/workflows/verify.yml",
    ".github/scripts/classify-changes.mjs"
  ]) {
    assert.equal(isPaOrSharedProtocolPath(paPath), true, `${paPath} must be treated as PA/shared-protocol`);
  }

  // 4. 严格 fail-closed 兜底（未知路径、配置根文件、.github/**、.pi/**、scripts/**、tests/**、.gitattributes、CHANGELOG.md、异常输入、schedule/workflow_dispatch）
  for (const failClosedPath of [
    ".gitattributes",
    "CHANGELOG.md",
    ".github/workflows/verify.yml",
    ".github/workflows/pr.yml",
    ".github/workflows/codeql.yml",
    ".github/scripts/classify-changes.mjs",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    ".nvmrc",
    ".pi/skills/demo.md",
    "scripts/check-types.mjs",
    "tests/ci-workflows.test.mjs",
    "tests/pa-pairing-and-protocol-v1.test.mjs",
    "desktop/README.md",
    "desktop/public/logo.png",
    "deploy/Dockerfile.hub",
    "unknown-top-level/file.txt",
    "docs/../src/a.mjs",
    "src/"
  ]) {
    assert.deepEqual(
      classifyChangedPaths([failClosedPath], { eventName: "pull_request" }),
      ALL_RUN,
      `${failClosedPath} must fail-closed to ALL_RUN`
    );
  }
  for (const args of [
    [["README.md", "unknown.txt"], { eventName: "pull_request" }],
    [["desktop/src/renderer/App.tsx", ".gitattributes"], { eventName: "pull_request" }],
    [["README.md", null], { eventName: "pull_request" }],
    [[123], { eventName: "pull_request" }],
    [["README.md", ""], { eventName: "pull_request" }],
    [["README.md"], { eventName: "workflow_dispatch" }],
    [["README.md"], { eventName: "schedule" }],
    [[], { eventName: "pull_request" }],
    [null, { eventName: "push" }]
  ]) {
    assert.deepEqual(classifyChangedPaths(args[0], args[1]), ALL_RUN, `must fail-closed for ${JSON.stringify(args)}`);
  }

  // 5. CLI 真实输出到 GITHUB_OUTPUT（校验全部 12 个键）
  const scriptPath = path.join(repoRoot, ".github", "scripts", "classify-changes.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-classify-cli-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const parseOutputs = (raw) =>
    Object.fromEntries(
      raw
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.split("="))
    );
  for (const eventName of ["workflow_dispatch", "schedule"]) {
    const outputPath = path.join(tmpDir, `gh-out-${eventName}.txt`);
    execFileSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_OUTPUT: outputPath },
      encoding: "utf8",
      windowsHide: true
    });
    const parsed = parseOutputs(fs.readFileSync(outputPath, "utf8"));
    assert.deepEqual(Object.keys(parsed).sort(), Object.keys(ALL_RUN).sort());
    for (const [k, v] of Object.entries(ALL_RUN)) {
      assert.equal(parsed[k], v ? "true" : "false", `${eventName} ${k}`);
    }
  }

  // 6. 真实 git 重命名绕过回归（src/a.mjs -> docs/a.md 100% 相似度不得误判 docs_only）
  const gitRepo = path.join(tmpDir, "rename-repo");
  fs.mkdirSync(path.join(gitRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, "docs"), { recursive: true });
  const git = (args) =>
    execFileSync("git", args, {
      cwd: gitRepo,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "ci-test",
        GIT_AUTHOR_EMAIL: "ci-test@example.com",
        GIT_COMMITTER_NAME: "ci-test",
        GIT_COMMITTER_EMAIL: "ci-test@example.com"
      }
    }).trim();
  git(["init", "-b", "main"]);
  git(["config", "diff.renames", "true"]);
  fs.writeFileSync(path.join(gitRepo, "src", "a.mjs"), "export const sentinel = 'rename-bypass-test';\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  git(["checkout", "-b", "feat-rename"]);
  git(["mv", "src/a.mjs", "docs/a.md"]);
  git(["commit", "-m", "rename src to docs"]);
  const headSha = git(["rev-parse", "HEAD"]);

  // push 分支 (before..head)
  const pushOut = path.join(tmpDir, "rename-push.txt");
  execFileSync(process.execPath, [scriptPath], {
    cwd: gitRepo,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "push",
      PUSH_BEFORE_SHA: baseSha,
      GITHUB_SHA: headSha,
      GITHUB_OUTPUT: pushOut
    },
    encoding: "utf8",
    windowsHide: true
  });
  const pushFlags = parseOutputs(fs.readFileSync(pushOut, "utf8"));
  assert.equal(pushFlags.docs_only, "false", "push rename src->docs must not bypass docs_only");
  assert.equal(pushFlags.run_core, "true");
  assert.equal(pushFlags.run_codeql_js, "true");

  // pull_request 无 merge commit (PR_BASE_SHA...HEAD)
  const prOut = path.join(tmpDir, "rename-pr.txt");
  execFileSync(process.execPath, [scriptPath], {
    cwd: gitRepo,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      PR_BASE_SHA: baseSha,
      GITHUB_OUTPUT: prOut
    },
    encoding: "utf8",
    windowsHide: true
  });
  const prFlags = parseOutputs(fs.readFileSync(prOut, "utf8"));
  assert.equal(prFlags.docs_only, "false", "PR rename src->docs must not bypass docs_only");
  assert.equal(prFlags.run_core, "true");

  // pull_request 合成 merge commit (HEAD^1 HEAD)
  git(["checkout", "main"]);
  git(["merge", "--no-ff", "feat-rename", "-m", "merge feat-rename"]);
  const prMergeOut = path.join(tmpDir, "rename-pr-merge.txt");
  execFileSync(process.execPath, [scriptPath], {
    cwd: gitRepo,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_OUTPUT: prMergeOut
    },
    encoding: "utf8",
    windowsHide: true
  });
  const prMergeFlags = parseOutputs(fs.readFileSync(prMergeOut, "utf8"));
  assert.equal(prMergeFlags.docs_only, "false", "PR merge-commit rename src->docs must not bypass docs_only");
  assert.equal(prMergeFlags.run_core, "true");
});

test("relay/package-lock.json and mobile/pubspec.lock lock Worker and Flutter dependencies", () => {
  const relayPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "relay", "package.json"), "utf8"));
  const relayLockPath = path.join(repoRoot, "relay", "package-lock.json");
  assert.equal(fs.existsSync(relayLockPath), true, "relay/package-lock.json must exist for npm ci");
  const relayLock = JSON.parse(fs.readFileSync(relayLockPath, "utf8"));
  assert.equal(relayLock.lockfileVersion, 3);
  assert.equal(relayLock.name, relayPkg.name);
  assert.equal(typeof relayPkg.scripts?.typecheck, "string");
  assert.ok(relayPkg.scripts.typecheck.includes("tsc --noEmit"));
  assert.equal(fs.existsSync(path.join(repoRoot, "relay", "tsconfig.json")), true);

  for (const dep of ["@cloudflare/workers-types", "typescript", "wrangler"]) {
    assert.ok(relayLock.packages?.[`node_modules/${dep}`]?.version, `relay/package-lock.json missing ${dep}`);
    assert.ok(relayLock.packages?.[`node_modules/${dep}`]?.integrity, `relay/package-lock.json missing integrity for ${dep}`);
  }
  for (const workerdPlat of ["linux-64", "linux-arm64", "windows-64", "darwin-64", "darwin-arm64"]) {
    assert.ok(
      relayLock.packages?.[`node_modules/@cloudflare/workerd-${workerdPlat}`],
      `relay/package-lock.json missing optional workerd platform binary ${workerdPlat}`
    );
  }

  assert.equal(fs.existsSync(path.join(repoRoot, "mobile", "pubspec.yaml")), true);
  assert.equal(fs.existsSync(path.join(repoRoot, "mobile", "pubspec.lock")), true);
});

test("pr.yml configures concurrency cancellation and 5-minute timeout", () => {
  const { "pr.yml": pr } = loadAllWorkflows();
  assert.equal(pr.permissions["pull-requests"], "read");
  assert.equal(pr.concurrency["cancel-in-progress"], "true");
  assert.equal(pr.jobs["semantic-title"]?.timeoutMinutes, 5);
});

test("tag signing and every publisher require the protected release environment", () => {
  const { jobs } = loadAllWorkflows()["release.yml"];
  const tagBuild = "startsWith(github.ref, 'refs/tags/v') || startsWith(inputs.tag, 'v')";
  assert.equal(jobs["build-desktop"].environment,
    "${{ (" + tagBuild + ") && 'release' || 'release-rehearsal' }}");
  for (const id of ["publish-release", "publish-npm", "publish-docker-hub"]) {
    assert.equal(jobs[id].environment, "release", id);
    assert.ok(jobs[id].if.includes(tagBuild), id);
  }
  for (const id of ["verify-and-pack", "build-native"]) {
    assert.equal(jobs[id].environment, undefined, id);
  }
  for (const job of Object.values(jobs)) {
    for (const step of job.steps.filter(s => s.uses?.startsWith("actions/checkout@"))) {
      assert.equal(step.with.ref, "${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.ref }}", job.id);
    }
  }
});

test("release.yml enforces multi-arch matrix, conditional signing, update metadata, and signing gates", () => {
  const { "release.yml": release } = loadAllWorkflows();
  const {
    "verify-and-pack": verifyPack,
    "build-native": buildNative,
    "build-desktop": buildDesktop,
    "publish-release": publishRelease,
    "publish-npm": publishNpm,
    "publish-docker-hub": publishDockerHub
  } = release.jobs;

  assert.ok(verifyPack && buildNative && buildDesktop && publishRelease && publishNpm && publishDockerHub);

  // 所有 upload-artifact 均设置 retention-days: 7
  const allUploads = Object.values(release.jobs).flatMap((job) =>
    job.steps
      .filter((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"))
      .map((s) => ({ job: job.id, step: s }))
  );
  assert.equal(allUploads.length, 4);
  for (const { job, step } of allUploads) {
    assert.equal(step.with["retention-days"], "7", `release.yml:${job} upload-artifact must set retention-days: 7`);
  }

  // 五路原生二进制（Linux x64/arm64、Windows x64/arm64、macOS universal）upload / download 命名精确配对
  const nativeAssets = new Set(buildNative.matrixInclude.map((item) => item.asset));
  const desktopNativeAssets = new Set(buildDesktop.matrixInclude.map((item) => item.nativeAsset));
  assert.deepEqual(
    [...nativeAssets].sort(),
    [
      "equaxis-native-linux-arm64",
      "equaxis-native-linux-x64",
      "equaxis-native-macos-universal",
      "equaxis-native-windows-arm64.exe",
      "equaxis-native-windows-x64.exe"
    ]
  );
  assert.deepEqual([...desktopNativeAssets].sort(), [...nativeAssets].sort());

  const linuxArm64Native = buildNative.matrixInclude.find(
    (item) => item.asset === "equaxis-native-linux-arm64"
  );
  assert.equal(linuxArm64Native?.os, "ubuntu-24.04-arm");
  assert.equal(linuxArm64Native?.rustTarget, "aarch64-unknown-linux-gnu");
  assert.equal(linuxArm64Native?.crossCompile, "false");

  const winArm64Native = buildNative.matrixInclude.find(
    (item) => item.asset === "equaxis-native-windows-arm64.exe"
  );
  assert.equal(winArm64Native?.os, "windows-11-arm");
  assert.equal(winArm64Native?.rustTarget, "aarch64-pc-windows-msvc");
  assert.equal(winArm64Native?.crossCompile, "false");

  const macUniversalNative = buildNative.matrixInclude.find(
    (item) => item.asset === "equaxis-native-macos-universal"
  );
  assert.equal(macUniversalNative?.os, "macos-latest");
  assert.equal(macUniversalNative?.rustTarget, "universal");

  const nativeRuns = buildNative.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(nativeRuns.includes("aarch64-apple-darwin"));
  assert.ok(nativeRuns.includes("x86_64-apple-darwin"));
  assert.ok(nativeRuns.includes("lipo -create"));

  // npm tarball 产物 upload / download 命名精确配对
  const packUpload = verifyPack.steps.find((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"));
  const npmDownload = publishNpm.steps.find((s) => (s.uses ?? "").startsWith("actions/download-artifact@"));
  assert.equal(packUpload?.with.name, "release-npm-tarball");
  assert.equal(npmDownload?.with.name, "release-npm-tarball");

  // build-desktop 矩阵覆盖 Win x64/arm64、macOS universal、Linux x64/arm64 且收集 latest*.yml 与 blockmap
  assert.deepEqual(
    buildDesktop.matrixInclude.map((m) => m.artifactName).sort(),
    [
      "release-desktop-linux",
      "release-desktop-linux-arm64",
      "release-desktop-macos",
      "release-desktop-windows-arm64",
      "release-desktop-windows-x64"
    ]
  );
  for (const m of buildDesktop.matrixInclude) {
    assert.ok(m.electronCache && m.electronBuilderCache, `${m.artifactName} must define Electron caches`);
    assert.ok(m.targetArch, `${m.artifactName} must define targetArch`);
    assert.ok((m.artifactGlob ?? "").includes("latest*.yml"), `${m.artifactName} must upload latest*.yml`);
    if (m.os.startsWith("ubuntu-")) {
      assert.ok((m.artifactGlob ?? "").includes("*.AppImage"));
      assert.ok((m.artifactGlob ?? "").includes("*.deb"));
      assert.ok((m.artifactGlob ?? "").includes("*.rpm"));
    } else {
      assert.ok((m.artifactGlob ?? "").includes("*.blockmap"), `${m.artifactName} must upload *.blockmap`);
    }
    if (m.os === "macos-latest") {
      assert.ok((m.artifactGlob ?? "").includes("*.dmg") && (m.artifactGlob ?? "").includes("*.zip"));
    }
  }

  const desktopCache = buildDesktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").includes("electronCache")
  );
  assert.ok(desktopCache, "release.yml build-desktop must cache Electron and electron-builder");

  const desktopRuns = buildDesktop.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(desktopRuns.includes("npm --prefix desktop ci --prefer-offline --no-audit --no-fund"));
  const typecheckIdx = desktopRuns.indexOf("npm --prefix desktop run typecheck");
  const buildIdx = desktopRuns.indexOf("npm --prefix desktop run build");
  assert.ok(typecheckIdx !== -1 && buildIdx !== -1 && typecheckIdx < buildIdx, "desktop typecheck must run before build");

  // 条件式代码签名与 Apple 公证（禁止在 env 写死 CSC_IDENTITY_AUTO_DISCOVERY: "false"）
  const packageStep = buildDesktop.steps.find((s) => (s.name ?? "").includes("Package Equaxis Desktop"));
  assert.ok(packageStep, "release.yml build-desktop must define Package Equaxis Desktop step");
  assert.equal(
    packageStep.env.CSC_IDENTITY_AUTO_DISCOVERY,
    undefined,
    "release.yml must not hardcode CSC_IDENTITY_AUTO_DISCOVERY in step env"
  );
  assert.equal(packageStep.env.WIN_CSC_LINK, "${{ secrets.WIN_CSC_LINK }}");
  assert.equal(packageStep.env.WIN_CSC_KEY_PASSWORD, "${{ secrets.WIN_CSC_KEY_PASSWORD }}");
  assert.equal(packageStep.env.CSC_LINK, "${{ secrets.CSC_LINK }}");
  assert.equal(packageStep.env.CSC_KEY_PASSWORD, "${{ secrets.CSC_KEY_PASSWORD }}");
  assert.equal(packageStep.env.APPLE_ID, "${{ secrets.APPLE_ID }}");
  assert.equal(packageStep.env.APPLE_APP_SPECIFIC_PASSWORD, "${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}");
  assert.equal(packageStep.env.APPLE_TEAM_ID, "${{ secrets.APPLE_TEAM_ID }}");
  assert.equal(packageStep.env.APPLE_API_KEY, "${{ secrets.APPLE_API_KEY }}");
  assert.equal(packageStep.env.APPLE_API_KEY_ID, "${{ secrets.APPLE_API_KEY_ID }}");
  assert.equal(packageStep.env.APPLE_API_ISSUER, "${{ secrets.APPLE_API_ISSUER }}");
  assert.equal(packageStep.env.AZURE_TENANT_ID, "${{ secrets.AZURE_TENANT_ID }}");
  assert.equal(packageStep.env.SM_HOST, "${{ secrets.SM_HOST }}");
  assert.equal(packageStep.env.INPUT_TAG, "${{ inputs.tag }}");
  assert.equal(packageStep.env.GITHUB_REF, "${{ github.ref }}");
  assert.equal(packageStep.env.GITHUB_REF_NAME, "${{ github.ref_name }}");
  const packageRun = packageStep.run ?? "";
  assert.ok(packageRun.includes("[signing-audit]"));
  assert.ok(packageRun.includes('export CSC_IDENTITY_AUTO_DISCOVERY="false"'));
  const signingGateCmd = "node desktop/scripts/verify-release-signing.mjs --mode signing-gate";
  const distRunCmd = "npm --prefix desktop run ${{ matrix.distScript }}";
  assert.ok(packageRun.includes(signingGateCmd), "build-desktop must invoke --mode signing-gate before packaging");
  assert.ok(
    packageRun.indexOf(signingGateCmd) < packageRun.indexOf(distRunCmd),
    "signing-gate check must execute prior to desktop packaging"
  );

  // verify-and-pack 校验三端版本号（root / desktop / Cargo.toml）对齐、支持 -rc 核心版本匹配与静态签名门禁
  const versionStep = verifyPack.steps.find((s) => (s.name ?? "").includes("tri-manifest version"));
  assert.ok(versionStep, "release.yml verify-and-pack must include tri-manifest version alignment step");
  assert.ok(versionStep.run.includes("package.json"));
  assert.ok(versionStep.run.includes("desktop/package.json"));
  assert.ok(versionStep.run.includes("crates/equaxis-native/Cargo.toml"));
  assert.ok(versionStep.run.includes("isPrerelease") && versionStep.run.includes("coreVersion"));

  const verifyPackRuns = verifyPack.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(
    verifyPackRuns.includes("node desktop/scripts/verify-release-signing.mjs"),
    "verify-and-pack must run verify-release-signing.mjs"
  );

  // publish-release 汇总产物、合并 Windows latest.yml、支持 CHANGELOG 核心版回退、--prerelease 标记与 SHA256SUMS 门禁
  const publishDownload = publishRelease.steps.find((s) => (s.uses ?? "").startsWith("actions/download-artifact@"));
  assert.ok(publishDownload);
  assert.notEqual(
    publishDownload.with["merge-multiple"],
    "true",
    "publish-release must download into per-artifact subdirectories so Windows x64/arm64 latest.yml do not clobber"
  );
  const publishRuns = publishRelease.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(publishRuns.includes("SHA256SUMS.txt"));
  assert.ok(publishRuns.includes("verify-release-signing.mjs --mode release"));
  assert.ok(publishRuns.includes("--tag \"$TAG\"") || publishRuns.includes("--tag '$TAG'"));
  assert.ok(publishRuns.includes("verifyChangelogForTag"), "publish-release must validate CHANGELOG.md via verifyChangelogForTag");
  assert.ok(publishRuns.includes("--prerelease"), "publish-release must pass --prerelease for prerelease tags");
  assert.ok(
    (publishNpm.if ?? "").includes("!contains(inputs.tag || github.ref_name, '-')") &&
      (publishNpm.if ?? "").includes("startsWith(inputs.tag, 'v')"),
    "publish-npm must support both tag push and dispatch inputs.tag while skipping prerelease tags containing '-'"
  );
  assert.ok(desktopRuns.includes("Get-AuthenticodeSignature"));
  assert.ok(desktopRuns.includes("codesign --verify"));
  assert.ok(desktopRuns.includes("xcrun stapler validate"));
  assert.ok(publishRuns.includes("--require-signed"));
  assert.equal(/gh\s+release\s+upload[^\n]*--clobber/.test(publishRuns), false);
});

test("release.yml integrates CycloneDX 1.5 SBOM, job-scoped OIDC provenance, and least-privilege permissions", () => {
  const { "release.yml": release } = loadAllWorkflows();
  const {
    "verify-and-pack": verifyPack,
    "build-desktop": buildDesktop,
    "publish-release": publishRelease,
    "publish-npm": publishNpm,
    "publish-docker-hub": publishDockerHub
  } = release.jobs;

  // 1. 顶层权限严格保持 contents: read（不可提升至 write）
  assert.deepEqual(release.permissions, { contents: "read" });

  // 2. verify-and-pack 生成并校验 equaxis-agent-<ver>.cdx.json，随 npm tarball 一并上传
  const verifyPackRuns = verifyPack.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(
    verifyPackRuns.includes("node scripts/generate-sbom.mjs --target npm --out-dir release-assets"),
    "verify-and-pack must generate npm CycloneDX SBOM"
  );
  assert.ok(
    verifyPackRuns.includes('node scripts/generate-sbom.mjs --verify "release-assets/equaxis-agent-${VERSION}.cdx.json"'),
    "verify-and-pack must verify generated npm SBOM"
  );
  const packUpload = verifyPack.steps.find((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok((packUpload?.with.path ?? "").includes("release-assets/*.tgz"));
  assert.ok((packUpload?.with.path ?? "").includes("release-assets/*.cdx.json"));

  // 3. build-desktop 生成并校验桌面聚合 SBOM equaxis-desktop-<ver>.cdx.json 并纳入各平台 artifact
  const desktopRuns = buildDesktop.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(
    desktopRuns.includes("node scripts/generate-sbom.mjs --target desktop --out-dir desktop/release"),
    "build-desktop must generate desktop aggregated CycloneDX SBOM"
  );
  assert.ok(
    desktopRuns.includes('node scripts/generate-sbom.mjs --verify "desktop/release/equaxis-desktop-${VERSION}.cdx.json"'),
    "build-desktop must verify desktop aggregated SBOM"
  );
  for (const m of buildDesktop.matrixInclude) {
    assert.ok(
      (m.artifactGlob ?? "").includes("desktop/release/*.cdx.json"),
      `${m.artifactName} must upload desktop/release/*.cdx.json`
    );
  }

  // 4. publish-release 仅在 job 级声明 contents/id-token/attestations: write，并签发来源证明
  assert.deepEqual(publishRelease.permissions, {
    contents: "write",
    "id-token": "write",
    attestations: "write"
  });
  const publishRuns = publishRelease.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(publishRuns.includes("Non-deterministic SBOM mismatch across matrix builds"));

  const attestStepIdx = publishRelease.steps.findIndex((s) =>
    (s.uses ?? "").startsWith("actions/attest-build-provenance@e8998f949152b193b063cb0ec769d69d929409be")
  );
  const gateStepIdx = publishRelease.steps.findIndex((s) =>
    (s.run ?? "").includes("verify-release-signing.mjs --mode release")
  );
  const releaseUploadIdx = publishRelease.steps.findIndex((s) =>
    (s.run ?? "").includes("gh release")
  );
  assert.ok(attestStepIdx > gateStepIdx, "attest-build-provenance must run after --mode release gate");
  assert.ok(attestStepIdx < releaseUploadIdx, "attest-build-provenance must run before GitHub Release upload");

  const attestStep = publishRelease.steps[attestStepIdx];
  const subjectPath = attestStep.with["subject-path"] ?? "";
  for (const requiredPattern of [
    "release-assets/*.exe",
    "release-assets/*.zip",
    "release-assets/*.dmg",
    "release-assets/*.AppImage",
    "release-assets/*.deb",
    "release-assets/*.rpm",
    "release-assets/equaxis-native-*",
    "release-assets/*.tgz",
    "release-assets/*.cdx.json"
  ]) {
    assert.ok(subjectPath.includes(requiredPattern), `attest subject-path missing ${requiredPattern}`);
  }

  assert.deepEqual(publishDockerHub.permissions, {
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write"
  });

  // 5. publish-npm 在 job 级声明 id-token: write 且使用 npm publish --provenance（支持 OIDC，禁止静默 exit 0）
  assert.deepEqual(publishNpm.permissions, {
    contents: "read",
    "id-token": "write"
  });
  const publishNpmRuns = publishNpm.steps.map((s) => s.run ?? "").join("\n");
  assert.match(publishNpmRuns, /npm publish[^\n]*--provenance/);
  assert.equal(publishNpmRuns.includes("exit 0"), false, "publish-npm must not silently exit 0 without publishing");

  // 6. verifyReleaseWorkflowConfig 必须能拦截缺失 SBOM/provenance/签名检验、顶层权限越权或 --clobber
  const rawRelease = release.raw;
  verifyReleaseWorkflowConfig(rawRelease);
  assert.throws(
    () =>
      verifyReleaseWorkflowConfig(
        rawRelease.replace("gh release upload \"$TAG\" release-assets/*", "gh release upload \"$TAG\" release-assets/* --clobber")
      ),
    /--clobber/
  );
  assert.throws(
    () => verifyReleaseWorkflowConfig(rawRelease.replaceAll("actions/attest-build-provenance@e8998f949152b193b063cb0ec769d69d929409be", "actions/noop@v1")),
    /attest-build-provenance/
  );
  assert.throws(
    () => verifyReleaseWorkflowConfig(rawRelease.replaceAll("--provenance", "")),
    /--provenance/
  );
  assert.throws(
    () => verifyReleaseWorkflowConfig(rawRelease.replaceAll("generate-sbom.mjs", "noop.mjs")),
    /generate-sbom\.mjs/
  );
  assert.throws(
    () =>
      verifyReleaseWorkflowConfig(
        rawRelease.replace(/permissions:\r?\n  contents: read/, "permissions:\n  contents: write")
      ),
    /顶层 permissions/
  );
});

test("verify-release-signing enforces fail-closed gate on stable tags and allows -rc / empty drill", () => {
  assert.equal(isStableReleaseTag("v1.0.0"), true);
  assert.equal(isStableReleaseTag("v0.6.0"), true);
  assert.equal(isStableReleaseTag("v1.0.0-rc.1"), false);
  assert.equal(isStableReleaseTag("v1.0.0-beta.1"), false);
  assert.equal(isStableReleaseTag(""), false);

  // 正式稳定 tag 缺失凭据必须 fail-closed
  const winMissing = evaluateSigningGate({ tag: "v1.0.0", platform: "Windows", env: {} });
  assert.equal(winMissing.ok, false);
  assert.equal(winMissing.requireSigning, true);
  assert.ok(winMissing.errors.length > 0);

  const macNoNotarize = evaluateSigningGate({
    tag: "v1.0.0",
    platform: "macOS",
    env: { CSC_LINK: "cert", CSC_KEY_PASSWORD: "pass" }
  });
  assert.equal(macNoNotarize.ok, false);
  assert.equal(macNoNotarize.requireSigning, true);
  assert.ok(macNoNotarize.errors.some((e) => e.includes("公证")));

  // 预发布 -rc tag 与无 tag workflow_dispatch 允许 unsigned 并输出 [signing-audit] 告警
  for (const drillTag of ["v1.0.0-rc.1", ""]) {
    for (const plat of ["Windows", "macOS"]) {
      const res = evaluateSigningGate({ tag: drillTag, platform: plat, env: {} });
      assert.equal(res.ok, true);
      assert.equal(res.requireSigning, false);
      assert.ok(res.warnings.some((w) => w.includes("[signing-audit]")));
    }
  }

  // 动态读取当前仓库清单版本验证 --tag 与 CLI --mode signing-gate
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  const staticRc = runReleaseSigningVerification({
    repoRoot,
    mode: "static",
    tag: `v${desktopPkg.version}-rc.1`
  });
  assert.equal(staticRc.ok, true);
  assert.equal(staticRc.version, desktopPkg.version);

  const signingScript = path.join(repoRoot, "desktop", "scripts", "verify-release-signing.mjs");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [signingScript, "--mode", "signing-gate", "--tag", "v1.0.0", "--platform", "Windows"],
        {
          cwd: repoRoot,
          env: { PATH: process.env.PATH ?? "" },
          encoding: "utf8",
          stdio: "pipe"
        }
      ),
    (err) => err?.status !== 0
  );

  const rcCliOut = execFileSync(
    process.execPath,
    [signingScript, "--mode", "signing-gate", "--tag", "v1.0.0-rc.1", "--platform", "Windows"],
    {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8"
    }
  );
  assert.match(rcCliOut, /release-signing: OK/);
});

test("verifyChangelogForTag enforces dated stable entries and blocks stale fallback on mismatched prerelease", () => {
  const datedChangelog = [
    "# Changelog",
    "",
    "## [1.5.0] - 2026-12-06 — GA",
    "- Stable notes.",
    "",
    "## [1.0.0] - 2026-12-01 — Old",
    "- Old notes.",
    ""
  ].join("\n");

  const stableOk = verifyChangelogForTag({
    changelogText: datedChangelog,
    tag: "v1.5.0",
    manifestVersion: "1.5.0"
  });
  assert.equal(stableOk.matchedVersion, "1.5.0");
  assert.equal(stableOk.date, "2026-12-06");
  assert.equal(stableOk.isFallbackToCore, false);

  // 稳定版缺少日期必须拦截
  const undatedChangelog = "# Changelog\n\n## [1.5.0] — No Date\n- Notes.\n";
  assert.throws(
    () => verifyChangelogForTag({ changelogText: undatedChangelog, tag: "v1.5.0", manifestVersion: "1.5.0" }),
    /合法日期/
  );

  // 预发布 v1.5.0-rc.1 面对只有旧版 1.0.0 的 CHANGELOG 必须拦截，不得静默回退
  const staleOnlyChangelog = "# Changelog\n\n## [1.0.0] - 2026-12-01\n- Old notes.\n";
  assert.throws(
    () => verifyChangelogForTag({ changelogText: staleOnlyChangelog, tag: "v1.5.0-rc.1", manifestVersion: "1.5.0" }),
    /禁止误用旧版|不一致/
  );
  assert.throws(
    () => verifyChangelogForTag({ changelogText: staleOnlyChangelog, tag: "v1.5.0-rc.1", manifestVersion: "1.0.0" }),
    /不一致/
  );

  // 预发布 v1.5.0-rc.1 在 manifestVersion=1.5.0 且存在 [1.5.0] 章节时允许同周期回退
  const rcFallbackOk = verifyChangelogForTag({
    changelogText: datedChangelog,
    tag: "v1.5.0-rc.1",
    manifestVersion: "1.5.0"
  });
  assert.equal(rcFallbackOk.matchedVersion, "1.5.0");
  assert.equal(rcFallbackOk.isFallbackToCore, true);
  assert.equal(rcFallbackOk.notesHeading, "1.5.0-rc.1 (1.5.0)");

  // 若存在精确预发布章节则优先命中
  const exactRcChangelog = `# Changelog\n\n## [1.5.0-rc.1] - 2026-12-05\n- RC1 notes.\n\n## [1.5.0] - 2026-12-06\n- GA notes.\n`;
  const rcExactOk = verifyChangelogForTag({
    changelogText: exactRcChangelog,
    tag: "v1.5.0-rc.1",
    manifestVersion: "1.5.0"
  });
  assert.equal(rcExactOk.matchedVersion, "1.5.0-rc.1");
  assert.equal(rcExactOk.isFallbackToCore, false);
});

test("repository manifests stay version-aligned and scripts/equaxis.mjs retains 100755 git mode", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  const cargoToml = fs.readFileSync(path.join(repoRoot, "crates", "equaxis-native", "Cargo.toml"), "utf8");
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

  assert.equal(rootPkg.version, desktopPkg.version);
  assert.equal(rootPkg.version, cargoVersion);

  const equaxisEntry = path.join(repoRoot, "scripts", "equaxis.mjs");
  assert.equal(fs.existsSync(equaxisEntry), true);
  if (fs.existsSync(path.join(repoRoot, ".git"))) {
    const stage = execFileSync("git", ["ls-files", "--stage", "scripts/equaxis.mjs"], {
      cwd: repoRoot,
      encoding: "utf8"
    }).trim();
    assert.match(stage, /^100755\s+/);
  }
});

test("verify.yml delegates file size warning gate to npm run check and check-file-size.mjs supports --json and --strict", () => {
  const { "verify.yml": verify } = loadAllWorkflows();
  const { "static-check": staticCheck, core } = verify.jobs;

  const checkStep = staticCheck.steps.find((s) => (s.run ?? "").includes("npm run check"));
  assert.ok(checkStep, "verify.yml static-check must run npm run check");
  assert.equal(checkStep.if, undefined, "verify.yml static-check npm run check must run unconditionally in static-check");
  assert.equal(
    core.steps.some((s) => (s.run ?? "").includes("npm run check")),
    false,
    "verify.yml core must not duplicate npm run check after extraction to static-check"
  );
  assert.equal(
    staticCheck.steps.some((s) => (s.run ?? "").includes("node scripts/check-file-size.mjs")),
    false,
    "verify.yml static-check must not keep a duplicate check-file-size.mjs step"
  );

  const scriptPath = path.join(repoRoot, "scripts", "check-file-size.mjs");
  assert.equal(fs.existsSync(scriptPath), true);

  // 默认 --json 输出应正常返回退出码 0，并确认 ComposerBox 与拆分模块均 <= 1500 行
  const jsonStdout = execFileSync(process.execPath, [scriptPath, "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  const report = JSON.parse(jsonStdout);
  assert.equal(report.maxLines, 1500);
  assert.equal(report.strict, false);
  assert.equal(report.ok, true);
  assert.ok(report.totalFiles > 0);
  assert.ok(Array.isArray(report.oversized));
  assert.equal(
    report.oversized.some(
      (item) =>
        item.file === "desktop/src/renderer/components/ComposerBox.tsx" ||
        item.file.startsWith("desktop/src/renderer/components/composer/")
    ),
    false,
    "ComposerBox.tsx and composer/* subcomponents must all stay <= 1500 lines"
  );

  // 非严格模式下即使阈值较小也应输出 ::warning 且返回退出码 0
  const warnStdout = execFileSync(process.execPath, [scriptPath, "--max-lines", "50"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  assert.match(warnStdout, /::warning file=/);

  // 严格模式下超限时必须返回非零退出码
  assert.throws(
    () =>
      execFileSync(process.execPath, [scriptPath, "--max-lines", "50", "--strict"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: "pipe"
      }),
    (err) => err?.status === 1
  );
});

test("security.yml configures PR dependency review and scheduled dual-side npm/cargo audits", () => {
  const { "security.yml": security } = loadAllWorkflows();
  assert.deepEqual(security.permissions, { contents: "read" });
  assert.match(security.raw, /cron:\s*["']0 3 \* \* \*["']/);
  assert.match(security.raw, /workflow_dispatch:/);
  assert.deepEqual(Object.keys(security.jobs), ["dependency-review", "audit-and-deny"]);

  const { "dependency-review": depReview, "audit-and-deny": auditDeny } = security.jobs;
  assert.equal(depReview.if, "github.event_name == 'pull_request'");
  assert.equal(depReview.runsOn, "ubuntu-latest");
  const depStep = depReview.steps.find((s) => (s.uses ?? "").startsWith("actions/dependency-review-action@"));
  assert.ok(depStep, "security.yml dependency-review must run actions/dependency-review-action");
  assert.equal(depStep.with["fail-on-severity"], "high");

  assert.equal(auditDeny.if, "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
  assert.equal(auditDeny.runsOn, "ubuntu-latest");
  const auditSetupNode = auditDeny.steps.find((s) => (s.uses ?? "").startsWith("actions/setup-node@"));
  assert.ok(auditSetupNode, "security.yml audit-and-deny must set up Node.js");
  assert.equal(auditSetupNode.with.cache, undefined, "security.yml audit-and-deny must not configure unused cache: npm");
  assert.equal(auditSetupNode.with["cache-dependency-path"], undefined);
  const auditRuns = auditDeny.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(auditRuns.includes("npm audit --audit-level=high"));
  assert.ok(auditRuns.includes("npm --prefix desktop audit --audit-level=high"));
  assert.ok(auditRuns.includes("npm --prefix relay audit --audit-level=high"));
  const installStep = auditDeny.steps.find((s) => (s.uses ?? "").startsWith("taiki-e/install-action@"));
  assert.ok(installStep, "security.yml audit-and-deny must install cargo-audit and cargo-deny");
  assert.ok((installStep.with.tool ?? "").includes("cargo-audit"));
  assert.ok((installStep.with.tool ?? "").includes("cargo-deny"));
  assert.ok(auditRuns.includes("cargo audit -f crates/equaxis-native/Cargo.lock"));
  assert.ok(auditRuns.includes("cargo deny --manifest-path crates/equaxis-native/Cargo.toml check licenses bans sources"));
});

test("dependabot.yml covers root, desktop, relay npm, mobile pub, cargo, and github-actions with open-pull-requests-limit 0", () => {
  const raw = fs.readFileSync(path.join(repoRoot, ".github", "dependabot.yml"), "utf8");
  assert.match(raw, /^version:\s*2/m);
  const blocks = raw
    .split(/\r?\n(?=\s*-\s+package-ecosystem:)/)
    .filter((chunk) => /^\s*-\s+package-ecosystem:/.test(chunk));
  assert.equal(blocks.length, 6, `expected 6 dependabot update entries (got ${blocks.length})`);
  const entries = blocks.map((block) => ({
    ecosystem: /package-ecosystem:\s*["']([^"']+)["']/.exec(block)?.[1] ?? "",
    directory: /directory:\s*["']([^"']+)["']/.exec(block)?.[1] ?? "",
    interval: /interval:\s*["']([^"']+)["']/.exec(block)?.[1] ?? "",
    limit: /open-pull-requests-limit:\s*(\d+)/.exec(block)?.[1] ?? ""
  }));
  for (const entry of entries) {
    assert.equal(entry.interval, "weekly", `dependabot ${entry.ecosystem}:${entry.directory} must be weekly`);
    assert.equal(entry.limit, "0", `dependabot ${entry.ecosystem}:${entry.directory} must set open-pull-requests-limit: 0`);
  }
  assert.deepEqual(
    entries.map((e) => `${e.ecosystem}:${e.directory}`).sort(),
    ["cargo:/crates/equaxis-native", "github-actions:/", "npm:/", "npm:/desktop", "npm:/relay", "pub:/mobile"]
  );
});

test("codeql.yml configures read-only changes routing, JS/TS & Rust dynamic matrix, least-privilege permissions, and explicit cargo check", (t) => {
  const { "codeql.yml": codeql } = loadAllWorkflows();
  assert.deepEqual(codeql.permissions, { contents: "read" });
  assert.match(codeql.raw, /branches:\s*\[main,\s*master\]/);
  assert.match(codeql.raw, /schedule:/);
  assert.match(codeql.raw, /workflow_dispatch:/);
  assert.deepEqual(Object.keys(codeql.jobs), ["changes", "analyze"]);

  const { changes, analyze } = codeql.jobs;
  assert.deepEqual(changes.permissions, { contents: "read" });
  assert.equal(changes.permissions["security-events"], undefined, "codeql changes job must remain read-only");
  assert.equal(changes.runsOn, "ubuntu-latest");
  assert.equal(changes.timeoutMinutes, 5);
  assert.deepEqual(Object.keys(changes.outputs).sort(), ["languages", "run_codeql_js", "run_codeql_rust"]);
  const changesCheckout = changes.steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(changesCheckout?.with["fetch-depth"], "0");
  const classifyStep = changes.steps.find((s) => (s.run ?? "").includes("node .github/scripts/classify-changes.mjs"));
  assert.ok(classifyStep);
  assert.equal(classifyStep.env.PR_BASE_SHA, "${{ github.event.pull_request.base.sha }}");
  assert.equal(classifyStep.env.PUSH_BEFORE_SHA, "${{ github.event.before }}");

  assert.deepEqual(analyze.needs, ["changes"]);
  assert.equal(analyze.if.includes("matrix."), false, "codeql analyze job.if must not reference matrix context");
  assert.equal(
    analyze.if,
    "github.event_name != 'pull_request' || needs.changes.outputs.run_codeql_js != 'false' || needs.changes.outputs.run_codeql_rust != 'false'"
  );
  assert.deepEqual(analyze.permissions, {
    actions: "read",
    contents: "read",
    "security-events": "write"
  });
  assert.equal(analyze.matrixLanguageRaw, "${{ fromJSON(needs.changes.outputs.languages) }}");

  const initIdx = analyze.steps.findIndex((s) => (s.uses ?? "").startsWith("github/codeql-action/init@"));
  const rustBuildIdx = analyze.steps.findIndex(
    (s) =>
      s.if === "matrix.language == 'rust'" &&
      (s.run ?? "").includes("cargo check --manifest-path crates/equaxis-native/Cargo.toml")
  );
  const analyzeIdx = analyze.steps.findIndex((s) => (s.uses ?? "").startsWith("github/codeql-action/analyze@"));
  assert.ok(initIdx !== -1 && rustBuildIdx !== -1 && analyzeIdx !== -1);
  assert.ok(initIdx < rustBuildIdx && rustBuildIdx < analyzeIdx, "Rust cargo check must run between CodeQL init and analyze");
  assert.equal(analyze.steps[initIdx].with.languages, "${{ matrix.language }}");
  assert.equal(
    analyze.steps.some((s) => (s.uses ?? "").includes("codeql-action/autobuild")),
    false,
    "codeql.yml must not rely on autobuild when root has no Cargo.toml"
  );

  const langStep = changes.steps.find((s) => s.id === "languages");
  assert.ok(langStep && langStep.shell === "bash");
  const bashBin = resolveBashBinary();
  if (bashBin) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-codeql-lang-"));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const evalLangs = (eventName, runJs, runRust) => {
      const outFile = path.join(tmpDir, `out-${Math.random().toString(16).slice(2)}.txt`);
      execFileSync(bashBin, ["-c", langStep.run], {
        env: {
          PATH: process.env.PATH ?? "",
          EVENT_NAME: eventName,
          RUN_JS: runJs,
          RUN_RUST: runRust,
          GITHUB_OUTPUT: outFile
        },
        encoding: "utf8",
        windowsHide: true
      });
      const line = fs.readFileSync(outFile, "utf8").trim();
      assert.ok(line.startsWith("languages="));
      return JSON.parse(line.slice("languages=".length));
    };
    assert.deepEqual(evalLangs("push", "false", "false"), ["javascript-typescript", "rust"]);
    assert.deepEqual(evalLangs("schedule", "false", "false"), ["javascript-typescript", "rust"]);
    assert.deepEqual(evalLangs("pull_request", "true", "false"), ["javascript-typescript"]);
    assert.deepEqual(evalLangs("pull_request", "false", "true"), ["rust"]);
    assert.deepEqual(evalLangs("pull_request", "true", "true"), ["javascript-typescript", "rust"]);
    assert.deepEqual(evalLangs("pull_request", "false", "false"), []);
    assert.deepEqual(evalLangs("pull_request", "", "false"), ["javascript-typescript"]);
    assert.deepEqual(evalLangs("pull_request", "false", ""), ["rust"]);
    assert.deepEqual(evalLangs("pull_request", "", ""), ["javascript-typescript", "rust"]);
  }
});

test("bump-pi.yml hardens token resolution, prevents input injection, avoids continue-on-error, and stages docs/contracts", () => {
  const { "bump-pi.yml": bumpPi } = loadAllWorkflows();
  const job = bumpPi.jobs["bump-pi"];
  assert.ok(job, "bump-pi.yml must define bump-pi job");
  assert.equal(bumpPi.raw.includes("continue-on-error: true"), false, "bump-pi.yml must not mask failures with continue-on-error: true");

  const appTokenStep = job.steps.find((s) => (s.uses ?? "").startsWith("actions/create-github-app-token@"));
  assert.ok(appTokenStep, "bump-pi.yml must support optional actions/create-github-app-token");
  assert.ok((job.env.HAS_BUMP_PI_APP_TOKEN ?? "").includes("secrets.BUMP_PI_APP_ID"));
  assert.ok((job.env.HAS_BUMP_PI_APP_TOKEN ?? "").includes("secrets.BUMP_PI_APP_PRIVATE_KEY"));
  assert.equal(appTokenStep.if, "env.HAS_BUMP_PI_APP_TOKEN == 'true'");

  const checkoutStep = job.steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(checkoutStep?.with.token, "${{ steps.app-token.outputs.token || secrets.BUMP_PI_PAT || secrets.GITHUB_TOKEN }}");

  const checkStep = job.steps.find((s) => s.id === "check");
  assert.ok(checkStep, "bump-pi.yml must define check step");
  assert.equal(checkStep.env.INPUT_TARGET_VERSION, "${{ inputs.target_version }}");
  assert.equal((checkStep.run ?? "").includes("${{ inputs.target_version }}"), false, "inputs.target_version must not be interpolated directly in bash run");
  assert.ok((checkStep.run ?? "").includes("$INPUT_TARGET_VERSION"));

  for (const gateId of ["gate_check", "gate_core", "gate_protocols", "gate_desktop"]) {
    const gateStep = job.steps.find((s) => s.id === gateId);
    assert.ok(gateStep, `bump-pi.yml missing ${gateId} step`);
    assert.equal(gateStep["continue-on-error"], undefined);
    assert.ok((gateStep.run ?? "").includes("GITHUB_OUTPUT"));
  }

  const commitStep = job.steps.find((s) => (s.name ?? "").includes("Commit bump branch"));
  assert.ok(commitStep, "bump-pi.yml must define Commit bump branch step");
  assert.equal(commitStep.env.GH_TOKEN, "${{ steps.app-token.outputs.token || secrets.BUMP_PI_PAT || secrets.GITHUB_TOKEN }}");
  for (const stagedTarget of ["package.json", "package-lock.json", "README.md", "README.zh-CN.md", "docs", ".pi/extensions/contracts.json"]) {
    assert.ok((commitStep.run ?? "").includes(stagedTarget), `bump-pi.yml commit step must stage ${stagedTarget}`);
  }
  assert.ok((commitStep.run ?? "").includes("--draft"));
  assert.ok((commitStep.run ?? "").includes("needs-attention"));
  assert.ok((commitStep.run ?? "").includes("exit 1"));
});

test(".nvmrc pins Node.js 24 aligned with CI workflows", () => {
  const nvmrcPath = path.join(repoRoot, ".nvmrc");
  assert.equal(fs.existsSync(nvmrcPath), true, "repository root must contain .nvmrc");
  assert.equal(fs.readFileSync(nvmrcPath, "utf8").replace(/\r\n/g, "\n"), "24\n");
});
