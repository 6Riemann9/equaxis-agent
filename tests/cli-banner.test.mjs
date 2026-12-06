import assert from "node:assert/strict";
import test from "node:test";
import { formatEquaxisBanner, shouldShowBanner } from "../src/cli-banner.mjs";
import { stripAnsi, visibleLength } from "../src/cli-terminal.mjs";

test("formatEquaxisBanner renders official quad emblem + 3D shadow wordmark with clean fallbacks", () => {
  const plainUnicode = formatEquaxisBanner({ color: false, unicode: true, columns: 90, version: "0.1.0", profile: "standard" });
  assert.doesNotMatch(plainUnicode, /\*\(\*\)/);
  assert.doesNotMatch(plainUnicode, /\x1b\[/);
  assert.doesNotMatch(plainUnicode, /◇─◈─◇/);
  assert.match(plainUnicode, /▗▄███▙▄▖/);
  assert.match(plainUnicode, /▜███▖/);
  assert.match(plainUnicode, /███████╗/);
  assert.match(plainUnicode, /E Q U A X I S/);
  assert.match(plainUnicode, /reliable agent runtime/);
  assert.match(plainUnicode, /v0\.1\.0/);
  for (const line of plainUnicode.trimEnd().split("\n")) {
    assert.ok(visibleLength(line) <= 90, `90-col banner line overflow: ${line}`);
  }

  const balanced = formatEquaxisBanner({ color: false, unicode: true, columns: 74, version: "0.1.0", profile: "standard" });
  assert.match(balanced, /▗▄███▙▄/);
  assert.match(balanced, /███████╗/);
  for (const line of balanced.trimEnd().split("\n")) {
    assert.ok(visibleLength(line) <= 74, `74-col banner line overflow: ${line}`);
  }

  const plainAscii = formatEquaxisBanner({ color: false, unicode: false, columns: 90 });
  assert.doesNotMatch(plainAscii, /[▗█╔╗╚╝═║]/);
  assert.match(plainAscii, /______/);
  assert.match(plainAscii, /\/ ____\//);
  assert.match(plainAscii, /E Q U A X I S/);

  const compact = formatEquaxisBanner({ color: false, unicode: true, columns: 48 });
  assert.match(compact, /◈ EQUAXIS/);

  const colored = formatEquaxisBanner({ color: "truecolor", unicode: true, columns: 90 });
  assert.match(colored, /\x1b\[38;2;34;197;94m/);
  assert.match(colored, /\x1b\[38;2;125;207;182m/);
  const stripped = stripAnsi(colored);
  assert.match(stripped, /███████╗/);
  assert.match(stripped, /E Q U A X I S/);
});

test("shouldShowBanner suppresses outer banner on non-TTY, structured flags, subcommands, and TUI handoff", () => {
  assert.equal(shouldShowBanner([], { isTTY: true, env: {} }), true);
  assert.equal(shouldShowBanner(["帮我重构这个模块"], { isTTY: true, env: {} }), true);
  assert.equal(shouldShowBanner([], { isTTY: true, env: {}, suppressForTui: true }), false);
  assert.equal(shouldShowBanner([], { isTTY: false, env: {} }), false);
  assert.equal(shouldShowBanner([], { isTTY: true, env: { EQUAXIS_NO_BANNER: "1" } }), false);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--profile", "standard"], env: { TERM: "dumb" } }), true);
  assert.equal(shouldShowBanner({ isTTY: true, args: ["--profile", "doctor"] }), true);

  for (const args of [
    ["--no-banner"],
    ["--json"],
    ["--help"],
    ["-h"],
    ["--version"],
    ["-v"],
    ["--doctor"],
    ["--diagnostics"],
    ["--list-models"],
    ["-p", "hi"],
    ["--print"],
    ["--acp"],
    ["--mode", "json"],
    ["--mode=rpc"],
    ["doctor"],
    ["status"],
    ["model", "list"]
  ]) {
    assert.equal(shouldShowBanner(args, { isTTY: true, env: {} }), false, `expected false for ${args.join(" ")}`);
  }
});
