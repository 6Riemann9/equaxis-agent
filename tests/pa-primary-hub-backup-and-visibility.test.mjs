import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPersonalTodo, listPersonalTodos } from "../src/personal/todo-store.mjs";
import { createReminder, listReminders } from "../src/personal/reminder-store.mjs";
import { getPersonalVaultSecret, setPersonalVaultSecret } from "../src/personal/credential-vault.mjs";
import { createWatcher, listWatchers } from "../src/hub-daemon/watcher-pool.mjs";
import { filterPersonalMemoryForNode } from "../src/personal/memory-visibility.mjs";
import {
  exportEncryptedPrimaryBackup,
  restoreEncryptedPrimaryBackup
} from "../src/personal/primary-backup.mjs";

const __repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("memoryVisibility enforces strict multi-device privacy isolation and expiration filtering", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const entries = [
    { id: "pref1", category: "preference", assertionKind: "user_explicit", content: "默认中文回复" },
    { id: "priv1", category: "health", assertionKind: "model_inferred", content: "体检报告细节" },
    { id: "priv2", category: "preference", scope: "private", content: "私密银行偏号" },
    { id: "exp1", category: "preference", assertionKind: "user_explicit", expiresAt: "2026-12-01T00:00:00Z", content: "过期偏好" }
  ];

  // Work / executor computer default: none -> zero personal memories leaked
  assert.deepEqual(filterPersonalMemoryForNode(entries, { nodeRole: "executor", memoryVisibility: "none", now }), []);

  // preferences_only -> only non-private, non-expired explicit preferences
  const prefs = filterPersonalMemoryForNode(entries, { nodeRole: "executor", memoryVisibility: "preferences_only", now });
  assert.equal(prefs.length, 1);
  assert.equal(prefs[0].id, "pref1");

  // Primary node full -> all non-expired entries
  const full = filterPersonalMemoryForNode(entries, { nodeRole: "primary", memoryVisibility: "full", now });
  assert.equal(full.length, 3);
  assert.equal(full.some((e) => e.id === "exp1"), false);
});

test("Encrypted Primary Node migration backup exports & restores todos, reminders, watchers, and Vault secrets intact", async () => {
  const sourceHome = makeTempDir("equaxis-m33-src-home-");
  const targetHome = makeTempDir("equaxis-m33-dst-home-");

  try {
    await createPersonalTodo({ homeDir: sourceHome }, { title: "迁移到家用小主机后的待办" });
    await createReminder({ homeDir: sourceHome }, { title: "早间例行检查", schedule: "in 2h" });
    createWatcher({ name: "Release Feed", kind: "rss", target: "https://example.com/rss" }, { homeDir: sourceHome });
    setPersonalVaultSecret("mail.qq.authCode", "qq_migrated_secret_42", { homeDir: sourceHome });

    const passphrase = "Equaxis-Migration-Passphrase-2026!";
    const bundle = exportEncryptedPrimaryBackup({ homeDir: sourceHome, passphrase, includeVault: true });
    assert.ok(bundle.fileCount >= 4);
    assert.equal(JSON.stringify(bundle).includes("qq_migrated_secret_42"), false);

    // Wrong passphrase must fail closed
    assert.throws(() => restoreEncryptedPrimaryBackup(bundle, { targetHomeDir: targetHome, passphrase: "wrong-passphrase-123" }));

    // Tampered tag must fail closed
    const tampered = { ...bundle, tagB64: Buffer.alloc(16, 9).toString("base64") };
    assert.throws(() => restoreEncryptedPrimaryBackup(tampered, { targetHomeDir: targetHome, passphrase }));

    // Valid restore onto clean target home recovers every personal artifact + encrypted vault secret
    const restored = restoreEncryptedPrimaryBackup(bundle, { targetHomeDir: targetHome, passphrase });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCount, bundle.fileCount);

    assert.equal(listPersonalTodos({ homeDir: targetHome })[0].title, "迁移到家用小主机后的待办");
    assert.equal(listReminders({ homeDir: targetHome })[0].title, "早间例行检查");
    assert.equal(listWatchers({ homeDir: targetHome })[0].name, "Release Feed");
    assert.equal(getPersonalVaultSecret("mail.qq.authCode", { homeDir: targetHome }), "qq_migrated_secret_42");

    // Re-running restore without overwrite=true must refuse to clobber existing state
    assert.throws(
      () => restoreEncryptedPrimaryBackup(bundle, { targetHomeDir: targetHome, passphrase, overwrite: false }),
      /already exists/
    );
  } finally {
    fs.rmSync(sourceHome, { recursive: true, force: true });
    fs.rmSync(targetHome, { recursive: true, force: true });
  }
});

test("Always-on self-hosted Hub deploy templates include personal state persistence and M30-M33 Hub closure", () => {
  const dockerfile = fs.readFileSync(path.join(__repoRoot, "deploy", "Dockerfile.hub"), "utf8");
  const compose = fs.readFileSync(path.join(__repoRoot, "deploy", "docker-compose.yml"), "utf8");
  const systemd = fs.readFileSync(path.join(__repoRoot, "deploy", "equaxis-hub.service"), "utf8");
  const winScript = fs.readFileSync(path.join(__repoRoot, "deploy", "install-windows-hub-task.ps1"), "utf8");

  assert.match(dockerfile, /src\/personal/);
  assert.match(dockerfile, /src\/channels/);
  assert.match(dockerfile, /src\/connectors/);
  assert.match(dockerfile, /packages\/memory/);
  assert.match(dockerfile, /\/home\/equaxis\/\.equaxis\/personal/);

  assert.match(compose, /equaxis-personal-data:\/home\/equaxis\/\.equaxis\/personal/);
  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /127\.0\.0\.1:/);

  assert.match(systemd, /NoNewPrivileges=true/);
  assert.match(winScript, /Register-ScheduledTask/);
  assert.match(winScript, /hub-daemon\.mjs/);
});
