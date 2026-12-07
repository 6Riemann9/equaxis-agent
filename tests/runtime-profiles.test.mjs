import test from "node:test";
import assert from "node:assert/strict";
import { RUNTIME_PROFILES, isRuntimeProfile, profileExtensionSelection } from "../src/runtime-profiles.mjs";

test("profile extension sets keep only raw/minimal/full with full as default", () => {
  // minimal: governance core only (policy/approval/trace/budget live in reliability).
  const minimal = profileExtensionSelection("minimal");
  assert.ok(minimal.enabled.includes("harness-panel"));
  assert.ok(!minimal.enabled.includes("memory"));
  assert.ok(!minimal.enabled.includes("web-crawler"));

  const withCodeGraph = profileExtensionSelection("minimal", { enabled: ["ast-tools", "code-graph"] });
  assert.ok(withCodeGraph.enabled.includes("ast-tools"));
  assert.ok(withCodeGraph.enabled.includes("code-graph"));
  // full: empty enabled list means "every manifest contract".
  assert.deepEqual(profileExtensionSelection("full"), { enabled: [] });
  // raw: no Equaxis extensions at all.
  assert.equal(profileExtensionSelection("raw"), null);
  // standard was intentionally removed in favor of full + lazy tool activation.
  assert.throws(() => profileExtensionSelection("standard"), /unknown runtime profile/);
});

test("explicit extensions.enabled/disabled override the profile", () => {
  const withMemory = profileExtensionSelection("minimal", { enabled: ["memory", "skills"] });
  assert.ok(withMemory.enabled.includes("memory"));
  assert.ok(withMemory.enabled.includes("skills"));
  const withoutCatalog = profileExtensionSelection("minimal", { disabled: ["harness-panel"] });
  assert.ok(!withoutCatalog.enabled.includes("harness-panel"));
  const explicitWins = profileExtensionSelection("full", { enabled: ["memory"], disabled: ["memory"] });
  assert.ok(!explicitWins.enabled.includes("memory"));
});

test("unknown profiles are rejected and profile constants are stable", () => {
  assert.throws(() => profileExtensionSelection("turbo"), /unknown runtime profile/);
  assert.equal(isRuntimeProfile("standard"), false);
  assert.equal(isRuntimeProfile("minimal"), true);
  assert.equal(isRuntimeProfile("full"), true);
  assert.equal(isRuntimeProfile("raw"), true);
  assert.equal(isRuntimeProfile("other"), false);
  assert.equal(RUNTIME_PROFILES.raw.extensionIds.length, 0);
  assert.equal(RUNTIME_PROFILES.full.extensionIds, null);
  assert.equal("standard" in RUNTIME_PROFILES, false);
});

test("profile sets never include the fatal core extensions twice", () => {
  // provider/reliability are fatal and always loaded by extensionPaths;
  // profile sets must not depend on listing them.
  for (const profile of ["raw", "minimal"]) {
    const selection = profileExtensionSelection(profile);
    if (selection) {
      assert.equal(new Set(selection.enabled).size, selection.enabled.length, profile + " has no duplicate ids");
    }
  }
});