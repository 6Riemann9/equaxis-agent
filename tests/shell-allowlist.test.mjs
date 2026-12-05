import test from "node:test";
import assert from "node:assert/strict";
import { classifyBash, RISK } from "../src/policy.mjs";
import { isAllowlistedCommand, leadingCommandToken } from "../src/shell-allowlist.mjs";

test("leadingCommandToken normalizes paths quotes and wrappers", () => {
  assert.equal(leadingCommandToken("ls -la"), "ls");
  assert.equal(leadingCommandToken("  \"C:\\Program Files\\git\\bin\\git\" status"), "git");
  assert.equal(leadingCommandToken("python -m unittest"), "python");
  assert.equal(leadingCommandToken("(cd /tmp && ls)"), "cd");
  assert.equal(leadingCommandToken(""), null);
});

test("allowlisted read and dev commands classify as low risk unless disabled", () => {
  assert.equal(classifyBash("ls -la .").risk, RISK.LOW);
  assert.equal(classifyBash("cat package.json").risk, RISK.LOW);
  assert.equal(classifyBash("grep -r \"foo\" src").risk, RISK.LOW);
  assert.equal(classifyBash("git status --short").risk, RISK.LOW);
  assert.equal(classifyBash("git diff HEAD").risk, RISK.LOW);
  assert.equal(classifyBash("git -C repo status").risk, RISK.LOW);
  // Default devCommands allows pure version probes & standard checks, while
  // inline code execution (`node -e`) remains audited and allowDevCommands=false blocks them.
  assert.equal(classifyBash("node -v").risk, RISK.LOW);
  assert.equal(classifyBash("npm test").risk, RISK.LOW);
  assert.equal(classifyBash("node -v", { allowDevCommands: false }).risk, RISK.MEDIUM);
  assert.equal(classifyBash("npm test", { allowDevCommands: false }).risk, RISK.MEDIUM);
  assert.equal(classifyBash('node -e "console.log(1)"').risk, RISK.MEDIUM);
});

test("unrecognized commands default to medium risk", () => {
  assert.equal(classifyBash("mystery-binary --purge").risk, RISK.MEDIUM);
  assert.equal(classifyBash("git stash").risk, RISK.MEDIUM, "git stash mutates and is not allowlisted");
  assert.equal(classifyBash("git fetch origin").risk, RISK.MEDIUM, "fetch writes refs");
  assert.equal(classifyBash("custom-tool deploy").risk, RISK.MEDIUM);
});

test("destructive and mutating commands keep their existing classification", () => {
  assert.equal(classifyBash("git reset --hard HEAD~1").risk, RISK.HIGH);
  assert.equal(classifyBash("rm --recursive ./out").risk, RISK.HIGH);
  assert.equal(classifyBash("npm install fastify").risk, RISK.MEDIUM);
});

test("extraCommands extends the allowlist", () => {
  assert.equal(classifyBash("my-readonly-tool").risk, RISK.MEDIUM);
  assert.equal(classifyBash("my-readonly-tool", { extraCommands: ["my-readonly-tool"] }).risk, RISK.LOW);
  assert.equal(classifyBash("my-readonly-tool", { allowlist: false }).risk, RISK.MEDIUM);
});

test("isAllowlistedCommand accepts extra commands", () => {
  assert.equal(isAllowlistedCommand("ls"), true);
  assert.equal(isAllowlistedCommand("git log --oneline"), true);
  assert.equal(isAllowlistedCommand("git reset --hard"), false);
  assert.equal(isAllowlistedCommand("rando", ["rando"]), true);
});

test("rg --pre and mutating git branch/tag are rejected by allowlist while safe forms remain LOW", () => {
  assert.equal(isAllowlistedCommand("rg -n foo src"), true);
  assert.equal(classifyBash("rg -n foo src").risk, RISK.LOW);
  assert.equal(isAllowlistedCommand("rg --pre cat foo src"), false);
  assert.equal(isAllowlistedCommand("rg --pre=sh foo src"), false);
  assert.equal(isAllowlistedCommand("rg --pre-glob '*.sh' foo"), false);
  assert.equal(classifyBash("rg --pre sh foo").risk, RISK.MEDIUM);

  assert.equal(isAllowlistedCommand("git branch"), true);
  assert.equal(isAllowlistedCommand("git branch -a"), true);
  assert.equal(isAllowlistedCommand("git branch --show-current"), true);
  assert.equal(isAllowlistedCommand("git branch new-feature"), false);
  assert.equal(isAllowlistedCommand("git branch -m a b"), false);
  assert.equal(isAllowlistedCommand("git tag"), true);
  assert.equal(isAllowlistedCommand("git tag -l \"v*\""), true);
  assert.equal(isAllowlistedCommand("git tag v1.2.3"), false);
  assert.equal(isAllowlistedCommand("git tag -a v1.2.3 -m release"), false);
});