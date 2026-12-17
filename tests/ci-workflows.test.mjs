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
    ["actions/cache", "0057852bfaa89a56745cba8c7296529d2fc39830"],
    ["actions/upload-artifact", "ea165f8d65b6e75b540449e92b4886f43607fa02"],
    ["actions/download-artifact", "d3f86a106a0bac45b974a628896c90dbdf5c8093"],
    ["actions/attest-build-provenance", "e8998f949152b193b063cb0ec769d69d929409be"],
    ["Swatinem/rust-cache", "d1527c8f67ef9af357290475d4af4b0fab8f12e0"],
    ["amannn/action-semantic-pull-request", "48f256284bd46cdaab1048c3721360e808335d50"],
    ["actions/dependency-review-action", "2031cfc080254a8a887f58cffee85186f0e49e48"],
    ["github/codeql-action/init", "74c1aea9df7c0f02e9b7bfe4a8935abf2e5e3aa6"],
    ["github/codeql-action/analyze", "74c1aea9df7c0f02e9b7bfe4a8935abf2e5e3aa6"],
    ["actions/create-github-app-token", "fee1f7d63c2ff003460e3d139729b119787bc349"],
    ["taiki-e/install-action", "ba5e746c23a7afe3397118297613968c6e2d46e6"],
    ["docker/setup-qemu-action", "c7c53464625b32c7a7e944ae62b3e17d2b600130"],
    ["docker/setup-buildx-action", "8d2750c68a42422c14e847fe6c8ac0403b4cbd6f"],
    ["docker/login-action", "c94ce9fb468520275223c153574b00df6fe4bcc9"],
    ["docker/metadata-action", "c299e40c65443455700f0fdfc63efafe5b349051"],
    ["docker/build-push-action", "10e90e3645eae34f1e60eeb005ba3a3d33f178e8"],
    ["subosito/flutter-action", "65e5822761c45b7f5db6a348c78e39e77e3ff2dc"]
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

test("verify.yml configures actionlint, 3-OS core/native/desktop matrices, pa-relay, mobile-flutter, eval-benchmark upload, and verify-summary", () => {
  const { "verify.yml": verify } = loadAllWorkflows();
  assert.deepEqual(Object.keys(verify.jobs), [
    "changes",
    "actionlint",
    "core",
    "native",
    "desktop",
    "pa-relay",
    "mobile-flutter",
    "verify-summary"
  ]);

  const {
    changes,
    actionlint,
    core,
    native: nativeJob,
    desktop,
    "pa-relay": paRelay,
    "mobile-flutter": mobileFlutter,
    "verify-summary": summary
  } = verify.jobs;

  // 1. changes 前置检测（fetch-depth: 0 + 原生 git diff 分流脚本 + 6 路输出）
  assert.deepEqual(changes.needs, []);
  assert.equal(changes.runsOn, "ubuntu-latest");
  assert.equal(changes.timeoutMinutes, 5);
  assert.deepEqual(
    Object.keys(changes.outputs).sort(),
    ["docs_only", "native_changed", "run_core", "run_desktop", "run_native", "run_pa"]
  );
  const changesCheckout = changes.steps.find((s) => (s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(changesCheckout?.with["fetch-depth"], "0");
  const classifyStep = changes.steps.find((s) => (s.run ?? "").includes("node .github/scripts/classify-changes.mjs"));
  assert.ok(classifyStep, "verify.yml changes must run .github/scripts/classify-changes.mjs");
  assert.equal(classifyStep.env.PR_BASE_SHA, "${{ github.event.pull_request.base.sha }}");
  assert.equal(classifyStep.env.PUSH_BEFORE_SHA, "${{ github.event.before }}");

  // 1.5 actionlint 静态校验作业
  assert.deepEqual(actionlint.needs, []);
  assert.equal(actionlint.runsOn, "ubuntu-latest");
  assert.equal(actionlint.timeoutMinutes, 5);
  const actionlintRunStep = actionlint.steps.find((s) => (s.run ?? "").includes("actionlint"));
  assert.ok(actionlintRunStep, "verify.yml actionlint must install with checksum verification and run actionlint");
  assert.ok(actionlintRunStep.run.includes("sha256sum -c"), "verify.yml actionlint download must verify SHA256 checksum");

  // 2. 拓扑依赖与条件门槛
  assert.deepEqual(core.needs, ["changes"]);
  assert.equal(core.if, "needs.changes.outputs.run_core == 'true'");
  assert.deepEqual(nativeJob.needs, ["changes"]);
  assert.equal(nativeJob.if, "needs.changes.outputs.run_native == 'true' || needs.changes.outputs.run_desktop == 'true'");
  assert.deepEqual(desktop.needs, ["changes", "native"]);
  assert.equal(desktop.if, "needs.changes.outputs.run_desktop == 'true' && needs.native.result == 'success'");
  assert.deepEqual(paRelay.needs, ["changes"]);
  assert.equal(paRelay.if, "needs.changes.outputs.run_pa == 'true'");
  assert.equal(paRelay.runsOn, "ubuntu-latest");
  assert.equal(paRelay.timeoutMinutes, 10);
  assert.deepEqual(mobileFlutter.needs, ["changes"]);
  assert.equal(mobileFlutter.if, "needs.changes.outputs.run_pa == 'true'");
  assert.equal(mobileFlutter.runsOn, "ubuntu-latest");
  assert.equal(mobileFlutter.timeoutMinutes, 15);
  assert.deepEqual(summary.needs, ["changes", "actionlint", "core", "native", "desktop", "pa-relay", "mobile-flutter"]);
  assert.equal(summary.if, "always()");
  assert.equal(summary.runsOn, "ubuntu-latest");
  assert.equal(summary.timeoutMinutes, 5);

  assert.deepEqual(core.matrixOs, ["ubuntu-latest", "windows-latest", "macos-latest"]);
  assert.deepEqual(nativeJob.matrixOs, ["ubuntu-latest", "windows-latest", "macos-latest"]);
  assert.deepEqual(desktop.matrixOs, ["ubuntu-latest", "windows-latest", "macos-latest"]);
  assert.equal(core.timeoutMinutes, 15);
  assert.equal(nativeJob.timeoutMinutes, 20);
  assert.equal(desktop.timeoutMinutes, 20);

  // 3. core: debugpy-site 缓存 + PYTHONPATH 验证、全平台门禁与 eval-benchmark 产物上传
  const coreGitModeStep = core.steps.find((s) => (s.run ?? "").includes("git ls-files --stage scripts/equaxis.mjs"));
  assert.ok(coreGitModeStep && coreGitModeStep.run.includes("100755"));
  assert.equal(coreGitModeStep.if, "runner.os == 'Linux'");

  const coreSetupPython = core.steps.find((s) => (s.uses ?? "").startsWith("actions/setup-python@"));
  assert.ok(coreSetupPython, "verify.yml core must set up Python");
  assert.equal(coreSetupPython.with.cache, undefined, "setup-python must not use cache: pip without requirements file");

  const debugpyCache = core.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").includes("debugpy-site")
  );
  assert.ok(debugpyCache, "verify.yml core must cache ~/.equaxis-ci/debugpy-site");
  assert.equal(debugpyCache.with.path, "~/.equaxis-ci/debugpy-site");
  assert.ok((debugpyCache.with.key ?? "").includes("debugpy-site"));

  const installDebugpy = core.steps.find((s) => (s.run ?? "").includes("pip install") && (s.run ?? "").includes("debugpy"));
  assert.ok(installDebugpy, "verify.yml core must install debugpy into debugpy-site on cache miss");
  assert.ok((installDebugpy.if ?? "").includes("cache-hit != 'true'"));

  const verifyDebugpy = core.steps.find((s) => (s.run ?? "").includes("import debugpy.adapter"));
  assert.ok(verifyDebugpy, "verify.yml core must inject PYTHONPATH and verify import debugpy.adapter");
  assert.ok(verifyDebugpy.run.includes("GITHUB_ENV"));
  assert.ok(verifyDebugpy.run.includes("PYTHONPATH"));

  const packStep = core.steps.find((s) => (s.run ?? "").includes("npm pack --dry-run --json"));
  assert.ok(packStep, "verify.yml core must include npm pack hygiene check");
  assert.equal(packStep.if, "runner.os == 'Linux'");

  const duplicateFileSizeStep = core.steps.find((s) => (s.run ?? "").includes("node scripts/check-file-size.mjs"));
  assert.equal(duplicateFileSizeStep, undefined, "verify.yml core must not duplicate check-file-size.mjs outside npm run check");

  for (const allOsCmd of [
    "npm ci --prefer-offline --no-audit --no-fund",
    "npm run check",
    "npm test",
    "npm --prefix .pi/extensions/vendor/my-pi-setup test",
    "npm run eval:bench -- --baseline --json",
    "npm run test:protocols"
  ]) {
    const step = core.steps.find((s) => (s.run ?? "").includes(allOsCmd));
    assert.ok(step, `verify.yml core missing command: ${allOsCmd}`);
    assert.equal(step.if, undefined, `verify.yml core step '${allOsCmd}' must run on Linux, Windows, and macOS`);
  }

  const evalUpload = core.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/upload-artifact@") && (s.with.name ?? "").includes("eval-benchmark")
  );
  assert.ok(evalUpload, "verify.yml core must upload eval-benchmark JSON artifact");
  assert.ok((evalUpload.with.name ?? "").includes("${{ matrix.os }}") && (evalUpload.with.name ?? "").includes("${{ matrix.node-version }}"));
  assert.ok((evalUpload.with.path ?? "").includes("eval-benchmark.json"));

  // 4. native: 精确二进制缓存、fmt + clippy 门禁、条件执行 rust-cache/cargo、恢复与上传
  const nativeBinCache = nativeJob.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").includes("native-bin")
  );
  assert.ok(nativeBinCache, "verify.yml native must cache ~/.equaxis-ci/native-bin");
  assert.equal(nativeBinCache.with.path, "~/.equaxis-ci/native-bin");
  assert.ok((nativeBinCache.with.key ?? "").includes("hashFiles('crates/equaxis-native/**')"));
  assert.equal(nativeBinCache.with["restore-keys"], undefined, "native binary cache must not use restore-keys");

  const nativeRustCache = nativeJob.steps.find((s) => (s.uses ?? "").startsWith("Swatinem/rust-cache@"));
  assert.ok(nativeRustCache, "verify.yml native must use Swatinem/rust-cache");
  assert.ok((nativeRustCache.if ?? "").includes("native-bin-cache.outputs.cache-hit != 'true'"));
  assert.ok((nativeRustCache.if ?? "").includes("needs.changes.outputs.native_changed == 'true'"));

  const nativeLintIdx = nativeJob.steps.findIndex(
    (s) =>
      (s.run ?? "").includes("cargo fmt --manifest-path crates/equaxis-native/Cargo.toml -- --check") &&
      (s.run ?? "").includes("cargo clippy --manifest-path crates/equaxis-native/Cargo.toml --all-targets -- -D warnings")
  );
  const nativeBuildIdx = nativeJob.steps.findIndex((s) =>
    (s.run ?? "").includes("cargo build --release --manifest-path crates/equaxis-native/Cargo.toml")
  );
  assert.ok(nativeLintIdx !== -1, "verify.yml native must run cargo fmt --check and cargo clippy -D warnings");
  assert.ok(nativeBuildIdx !== -1 && nativeLintIdx < nativeBuildIdx, "native fmt/clippy must run before cargo test/build");

  const nativeBuild = nativeJob.steps[nativeBuildIdx];
  assert.ok(nativeBuild && nativeBuild.run.includes("cargo test --manifest-path crates/equaxis-native/Cargo.toml"));
  assert.equal(nativeBuild.shell, undefined, "cargo test must run in runner default shell so Windows PATH keeps System32 before Git usr/bin");
  assert.ok((nativeBuild.if ?? "").includes("native-bin-cache.outputs.cache-hit != 'true'"));
  assert.ok((nativeBuild.if ?? "").includes("needs.changes.outputs.native_changed == 'true'"));

  const nativeSave = nativeJob.steps.find((s) => (s.name ?? "").includes("Save compiled native binary"));
  assert.ok(nativeSave && nativeSave.run.includes(".equaxis-ci/native-bin"), "verify.yml native must save binary to cache");
  assert.equal(nativeSave.if, nativeBuild.if);

  const nativeRestore = nativeJob.steps.find((s) => (s.name ?? "").includes("Restore cached native binary"));
  assert.ok(nativeRestore, "verify.yml native must restore cached binary on cache hit");
  assert.ok((nativeRestore.if ?? "").includes("native-bin-cache.outputs.cache-hit == 'true'"));
  assert.ok((nativeRestore.if ?? "").includes("needs.changes.outputs.native_changed != 'true'"));

  const nativeUpload = nativeJob.steps.find((s) => (s.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok(nativeUpload, "verify.yml native must upload binary artifact");
  assert.equal(nativeUpload.with["retention-days"], "1");
  assert.equal(nativeUpload.with.name, "equaxis-native-${{ matrix.os }}");

  // 5. desktop: 3 平台全量 lint/typecheck/test/build/smoke、macOS Electron 缓存、失败 E2E 产物上传
  const desktopDownload = desktop.steps.find((s) => (s.uses ?? "").startsWith("actions/download-artifact@"));
  assert.ok(desktopDownload, "verify.yml desktop must download native binary artifact");
  assert.equal(desktopDownload.with.name, nativeUpload.with.name, "desktop artifact download name must match native upload name");
  assert.equal(desktopDownload.with.path, "crates/equaxis-native/target/release");

  const chmodStep = desktop.steps.find((s) => (s.run ?? "").includes("chmod +x crates/equaxis-native/target/release/equaxis-native"));
  assert.ok(chmodStep && (chmodStep.if ?? "").includes("Windows"), "desktop must chmod +x native binary on non-Windows");

  const electronCache = desktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/cache@") && (s.with.path ?? "").toLowerCase().includes("electron")
  );
  assert.ok(electronCache, "verify.yml desktop must cache Electron download directory");
  assert.ok(electronCache.with.path.includes("~/.cache/electron"));
  assert.ok(electronCache.with.path.includes("~/Library/Caches/electron"));
  assert.ok(electronCache.with.path.includes("AppData/Local/electron/Cache"));

  const desktopLint = desktop.steps.find((s) => (s.run ?? "").includes("npm --prefix desktop run lint"));
  assert.ok(desktopLint, "verify.yml desktop must include ESLint lint step");
  assert.equal(desktopLint.if, undefined, "verify.yml desktop lint must run on Linux, Windows, and macOS");

  const desktopTypecheck = desktop.steps.find((s) => (s.run ?? "").includes("npm --prefix desktop run typecheck"));
  assert.ok(desktopTypecheck, "verify.yml desktop must include typecheck");
  assert.equal(desktopTypecheck.if, undefined, "verify.yml desktop typecheck must run on Linux, Windows, and macOS");

  const desktopAllRuns = desktop.steps.map((s) => s.run ?? "").join("\n");
  for (const requiredCmd of [
    "npm ci --prefer-offline --no-audit --no-fund",
    'node --test --test-name-pattern="Windows live native" tests/sandbox-kernel.test.mjs',
    "npm --prefix desktop ci --prefer-offline --no-audit --no-fund",
    "npm --prefix desktop test",
    "npm --prefix desktop run build",
    "npm run smoke:desktop"
  ]) {
    assert.ok(desktopAllRuns.includes(requiredCmd), `verify.yml desktop missing command: ${requiredCmd}`);
  }

  const winNativeStep = desktop.steps.find((s) => (s.run ?? "").includes("tests/sandbox-kernel.test.mjs"));
  assert.ok(winNativeStep, "verify.yml desktop must run Windows live native sandbox test");
  assert.equal(winNativeStep.if, "runner.os == 'Windows'");
  assert.equal(winNativeStep.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX, "1");

  const playwrightLocate = desktop.steps.find((s) => (s.run ?? "").includes("equaxis-playwright-e2e-results"));
  const playwrightUpload = desktop.steps.find(
    (s) => (s.uses ?? "").startsWith("actions/upload-artifact@") && (s.with.name ?? "").includes("playwright-e2e-results")
  );
  assert.ok(playwrightLocate && (playwrightLocate.if ?? "").includes("failure()"));
  assert.ok(playwrightUpload && (playwrightUpload.if ?? "").includes("failure()"));
  assert.equal(playwrightUpload.with["if-no-files-found"], "ignore");

  // 5.5 pa-relay: 干净环境安装 Worker 依赖、在安装 root 依赖前执行 Relay 类型检查并运行 PA 协议与中继测试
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
  assert.ok(relayCiIdx !== -1, "verify.yml pa-relay must install relay with npm ci");
  assert.ok(relayTypecheckIdx > relayCiIdx, "verify.yml pa-relay must run relay typecheck after relay npm ci");
  assert.ok(
    rootCiIdx > relayTypecheckIdx,
    "verify.yml pa-relay must run relay typecheck before installing root node_modules to verify isolated environment"
  );
  assert.ok(paTestIdx > rootCiIdx, "verify.yml pa-relay must run PA & Relay tests after root npm ci");
  assert.equal(paRelay.steps[paTestIdx].env.EQUAXIS_HUB_PORT, "0");

  // 5.6 mobile-flutter: 使用 SHA 固定 flutter-action，在 mobile/ 执行 lockfile 校验、analyze 与 test
  const flutterSetup = mobileFlutter.steps.find((s) => (s.uses ?? "").startsWith("subosito/flutter-action@"));
  assert.ok(flutterSetup, "verify.yml mobile-flutter must use subosito/flutter-action");
  assert.equal(flutterSetup.with.channel, "stable");
  assert.equal(flutterSetup.with["flutter-version"], "3.50.1");
  assert.equal(flutterSetup.with.cache, "true");

  const flutterPubGetIdx = mobileFlutter.steps.findIndex((s) =>
    (s.run ?? "").includes("flutter pub get --enforce-lockfile")
  );
  const flutterAnalyzeIdx = mobileFlutter.steps.findIndex((s) =>
    (s.run ?? "").includes("flutter analyze --no-pub")
  );
  const flutterTestIdx = mobileFlutter.steps.findIndex((s) =>
    (s.run ?? "").includes("flutter test --no-pub")
  );
  assert.ok(flutterPubGetIdx !== -1, "verify.yml mobile-flutter must run flutter pub get");
  assert.ok(flutterAnalyzeIdx > flutterPubGetIdx, "verify.yml mobile-flutter must run flutter analyze after pub get");
  assert.ok(flutterTestIdx > flutterAnalyzeIdx, "verify.yml mobile-flutter must run flutter test after analyze");
  for (const idx of [flutterPubGetIdx, flutterAnalyzeIdx, flutterTestIdx]) {
    assert.equal(mobileFlutter.steps[idx]["working-directory"], "mobile");
  }

  // 6. verify-summary: 核对 changes 与 actionlint 成功且 RUN_* 与实际 *_RESULT 严格配对
  const summaryStep = summary.steps.find((s) => (s.run ?? "").includes("CHANGES_RESULT"));
  assert.ok(summaryStep, "verify-summary must validate changes and upstream job results");
  assert.equal(summaryStep.env.CHANGES_RESULT, "${{ needs.changes.result }}");
  assert.equal(summaryStep.env.ACTIONLINT_RESULT, "${{ needs.actionlint.result }}");
  assert.equal(summaryStep.env.RUN_CORE, "${{ needs.changes.outputs.run_core }}");
  assert.equal(summaryStep.env.CORE_RESULT, "${{ needs.core.result }}");
  assert.equal(summaryStep.env.RUN_NATIVE, "${{ needs.changes.outputs.run_native }}");
  assert.equal(summaryStep.env.NATIVE_RESULT, "${{ needs.native.result }}");
  assert.equal(summaryStep.env.RUN_DESKTOP, "${{ needs.changes.outputs.run_desktop }}");
  assert.equal(summaryStep.env.DESKTOP_RESULT, "${{ needs.desktop.result }}");
  assert.equal(summaryStep.env.RUN_PA, "${{ needs.changes.outputs.run_pa }}");
  assert.equal(summaryStep.env.PA_RELAY_RESULT, "${{ needs.pa-relay.result }}");
  assert.equal(summaryStep.env.MOBILE_FLUTTER_RESULT, "${{ needs.mobile-flutter.result }}");
  assert.ok(summaryStep.run.includes('check_job "pa-relay" "${RUN_PA}" "${PA_RELAY_RESULT}"'));
  assert.ok(summaryStep.run.includes('check_job "mobile-flutter" "${RUN_PA}" "${MOBILE_FLUTTER_RESULT}"'));
});

test("classify-changes handles docs-only, mixed desktop/assets, native, workflow, PA/Relay/Mobile/shared-protocol, and fail-closed fallbacks", (t) => {
  // 纯文档与静态资产（PR 与 push main 均跳过重构建，含 docs/pa/** 与 docs/engineering/**）
  for (const eventName of ["pull_request", "push"]) {
    assert.deepEqual(
      classifyChangedPaths(
        [
          "README.md",
          "README.zh-CN.md",
          "assets/equaxis-logo-dark.svg",
          "docs/guide.md",
          "docs/pa/PA_MOBILE_DEVELOPMENT.md",
          "docs/engineering/PROTOCOLS_MAP.md"
        ],
        {
          eventName
        }
      ),
      {
        docs_only: true,
        run_core: false,
        run_native: false,
        run_desktop: false,
        run_pa: false,
        native_changed: false
      }
    );
  }

  // .pi/** 与 CHANGELOG.md 等不可跳过 CI（fail-closed）
  assert.equal(isDocOrAssetPath("CHANGELOG.md"), false);
  assert.equal(isDocOrAssetPath("./CHANGELOG.md"), false);
  assert.equal(isDocOrAssetPath(".pi/skills/demo.md"), false);
  assert.equal(isDocOrAssetPath("desktop/README.md"), false);
  assert.deepEqual(classifyChangedPaths(["CHANGELOG.md"], { eventName: "pull_request" }), {
    docs_only: false,
    run_core: true,
    run_native: true,
    run_desktop: true,
    run_pa: false,
    native_changed: false
  });
  assert.deepEqual(classifyChangedPaths([".pi/skills/demo.md"], { eventName: "pull_request" }), {
    docs_only: false,
    run_core: true,
    run_native: true,
    run_desktop: true,
    run_pa: false,
    native_changed: false
  });

  // 类似 PR #31：仅改 desktop/ + assets/ + README，需跑 core/native/desktop 但 native_changed=false、run_pa=false
  assert.deepEqual(
    classifyChangedPaths(
      ["README.md", "assets/equaxis-logo-dark.svg", "desktop/src/renderer/components/EquaxisMark.tsx"],
      { eventName: "pull_request" }
    ),
    {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: false,
      native_changed: false
    }
  );

  // 改动 Rust native 源码：native_changed=true（强制编译与测试），run_pa=false
  assert.deepEqual(
    classifyChangedPaths(["crates/equaxis-native/src/git_engine.rs"], { eventName: "pull_request" }),
    {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: false,
      native_changed: true
    }
  );

  // 改动 verify.yml 或 classify-changes.mjs：native_changed=true 且 run_pa=true（全量流水线与 PA/Flutter 复验）
  for (const ciFile of [".github/workflows/verify.yml", ".github/scripts/classify-changes.mjs"]) {
    assert.deepEqual(classifyChangedPaths([ciFile], { eventName: "pull_request" }), {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: true,
      native_changed: true
    });
  }

  // 改动其他非 PA 工作流文件（如 pr.yml）：native_changed=true 但 run_pa=false
  assert.deepEqual(classifyChangedPaths([".github/workflows/pr.yml"], { eventName: "pull_request" }), {
    docs_only: false,
    run_core: true,
    run_native: true,
    run_desktop: true,
    run_pa: false,
    native_changed: true
  });

  // PA / Relay / Mobile / 共享协议变更：触发 run_pa=true（含 Windows 反斜杠与 ./ 前缀路径归一化）
  const paTriggerCases = [
    "mobile/lib/models/pa_protocol.dart",
    "mobile/pubspec.yaml",
    "relay/src/index.ts",
    "relay/package-lock.json",
    "src/pa-relay/protocol.mjs",
    "desktop/src/shared/protocol/pa.ts",
    "desktop/src/pa-web/pa-relay-client.ts",
    "desktop/src/main/pa-fleet/node-downlink.ts",
    "desktop/src/main/pa-fleet-manager.ts",
    "packages/protocol/permission.mjs",
    "tests/pa-pairing-and-protocol-v1.test.mjs",
    "./relay\\src\\pairing.ts"
  ];
  for (const triggerPath of paTriggerCases) {
    assert.equal(isPaOrSharedProtocolPath(triggerPath), true, `${triggerPath} must trigger run_pa`);
    assert.deepEqual(classifyChangedPaths([triggerPath], { eventName: "pull_request" }), {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: true,
      native_changed: false
    });
  }

  // 混合文档与共享协议变更：docs_only=false 且 run_pa=true
  assert.deepEqual(
    classifyChangedPaths(["docs/pa/PA_MOBILE_DEVELOPMENT.md", "packages/protocol/secrets.mjs"], {
      eventName: "push"
    }),
    {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: true,
      native_changed: false
    }
  );

  // workflow_dispatch 与空列表/null 均 fail-closed 全量执行
  for (const args of [
    [["README.md"], { eventName: "workflow_dispatch" }],
    [[], { eventName: "pull_request" }],
    [null, { eventName: "push" }]
  ]) {
    assert.deepEqual(classifyChangedPaths(args[0], args[1]), {
      docs_only: false,
      run_core: true,
      run_native: true,
      run_desktop: true,
      run_pa: true,
      native_changed: true
    });
  }

  // CLI 真实输出到 GITHUB_OUTPUT（workflow_dispatch 必须写入 run_pa=true）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-classify-cli-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outputPath = path.join(tmpDir, "github-output.txt");
  execFileSync(process.execPath, [path.join(repoRoot, ".github", "scripts", "classify-changes.mjs")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_OUTPUT: outputPath
    },
    encoding: "utf8"
  });
  const ghOut = fs.readFileSync(outputPath, "utf8");
  assert.match(ghOut, /^docs_only=false$/m);
  assert.match(ghOut, /^run_pa=true$/m);
  assert.match(ghOut, /^native_changed=true$/m);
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
  const { core } = verify.jobs;

  const checkStep = core.steps.find((s) => (s.run ?? "").includes("npm run check"));
  assert.ok(checkStep, "verify.yml core must run npm run check");
  assert.equal(checkStep.if, undefined, "verify.yml npm run check must run on all OSes");
  assert.equal(
    core.steps.some((s) => (s.run ?? "").includes("node scripts/check-file-size.mjs")),
    false,
    "verify.yml core must not keep a duplicate check-file-size.mjs step"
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
  const auditRuns = auditDeny.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(auditRuns.includes("npm audit --audit-level=high"));
  assert.ok(auditRuns.includes("npm --prefix desktop audit --audit-level=high"));
  const installStep = auditDeny.steps.find((s) => (s.uses ?? "").startsWith("taiki-e/install-action@"));
  assert.ok(installStep, "security.yml audit-and-deny must install cargo-audit and cargo-deny");
  assert.ok((installStep.with.tool ?? "").includes("cargo-audit"));
  assert.ok((installStep.with.tool ?? "").includes("cargo-deny"));
  assert.ok(auditRuns.includes("cargo audit -f crates/equaxis-native/Cargo.lock"));
  assert.ok(auditRuns.includes("cargo deny --manifest-path crates/equaxis-native/Cargo.toml check licenses bans"));
});

test("codeql.yml configures JS/TS & Rust matrix, least-privilege permissions, and explicit cargo check", () => {
  const { "codeql.yml": codeql } = loadAllWorkflows();
  assert.deepEqual(codeql.permissions, { contents: "read" });
  assert.match(codeql.raw, /branches:\s*\[main,\s*master\]/);
  assert.match(codeql.raw, /schedule:/);
  assert.match(codeql.raw, /workflow_dispatch:/);

  const { analyze } = codeql.jobs;
  assert.ok(analyze, "codeql.yml must define analyze job");
  assert.deepEqual(analyze.permissions, {
    actions: "read",
    contents: "read",
    "security-events": "write"
  });
  assert.deepEqual(analyze.matrixLanguage, ["javascript-typescript", "rust"]);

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
