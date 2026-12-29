import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  resolvePersonalDataPath,
  resolvePersonalHomeDir,
  resolvePersonalWorkspaceDir
} from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import { createDefaultPersonalProfile, normalizePersonalProfile } from "#protocol/personal-space";
import { containsSecretInValue } from "#protocol/secrets";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pauseSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // bounded retry wait on Windows rename lock
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
        pauseSyncMs(attempt * 8);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function resolvePersonalProfilePath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("profile.json", { homeDir, env, platform });
}

/** 幂等初始化 `~/.equaxis/personal/`、默认工作区与个人记忆目录。 */
export function ensurePersonalHomeLayout({ homeDir, env = process.env, platform = process.platform } = {}) {
  const personalHome = resolvePersonalHomeDir(homeDir, env, platform);
  const workspaceDir = resolvePersonalWorkspaceDir(homeDir, env, platform);
  const memoryDir = path.join(personalHome, "memory");
  fs.mkdirSync(personalHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  return { personalHome, workspaceDir, memoryDir };
}

/** 读取个人空间档案（文件缺失或畸形时安全回退默认值）。 */
export function readPersonalProfile({ homeDir, env = process.env, platform = process.platform } = {}) {
  const filePath = resolvePersonalProfilePath({ homeDir, env, platform });
  if (!fs.existsSync(filePath)) {
    return createDefaultPersonalProfile();
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return normalizePersonalProfile(raw);
  } catch {
    // catch-ok: 畸形 profile.json 回退安全默认值而不阻断启动
    return createDefaultPersonalProfile();
  }
}

/** 更新个人空间档案（受文件租约锁与防凭据泄露守卫保护）。 */
export async function updatePersonalProfile(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  patch
) {
  if (containsSecretInValue(patch)) {
    throw new Error("Credentials cannot be stored in personal profile");
  }
  const filePath = resolvePersonalProfilePath({ homeDir, env, platform });
  ensurePersonalHomeLayout({ homeDir, env, platform });
  return withFileLease(`${filePath}.lock`, () => {
    const current = readPersonalProfile({ homeDir, env, platform });
    const input = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
    const merged = normalizePersonalProfile({
      ...current,
      ...input,
      quietHours: { ...current.quietHours, ...(input.quietHours ?? {}) },
      digestSchedule: { ...current.digestSchedule, ...(input.digestSchedule ?? {}) },
      preferredChannels: { ...current.preferredChannels, ...(input.preferredChannels ?? {}) },
      updatedAt: (now instanceof Date ? now : new Date(now)).toISOString()
    });
    atomicWriteJson(filePath, merged);
    return merged;
  });
}
