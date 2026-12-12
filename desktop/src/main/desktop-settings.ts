/**
 * 桌面端设置中心主进程入口（轻量 Barrel Re-export）。
 * 按领域拆分为 `desktop/src/main/settings/*` 子模块，100% 保留原有公开导出与函数签名。
 */

export {
  defaultBrowserProfileDir,
  defaultCoworkArtifactsDir,
  defaultEquaxisHomeDir,
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultSettingsPath,
  defaultUserSkillsDir,
  resolveEquaxisAgentDir,
  resolvePiAgentDir,
  resolveReadableAgentFile
} from "./settings/shared.js";

export {
  createDefaultDesktopSettings,
  exportSettingsBundle,
  importSettingsBundle,
  readDesktopSettings,
  sanitizeAvatarValue,
  updateDesktopSettings
} from "./settings/settings.js";

export { getPrivacyOverview } from "./settings/privacy.js";
export { getUsageSummary } from "./settings/usage.js";
export { clearStorageTarget, getStorageStats } from "./settings/storage.js";

export {
  probeMcpServer,
  probeRemoteMcpServers,
  readMcpConfig,
  saveMcpServers,
  type McpProbeResult
} from "./settings/mcp.js";

export {
  deleteDesktopSkill,
  listDesktopSkills,
  upsertDesktopSkill
} from "./settings/skills.js";

export {
  listExtensionsAndProfile,
  updateExtensionsOrProfile
} from "./settings/extensions.js";

export {
  getHooksSchemaProtocolDiagnostics,
  getHooksSchemaProtocolSource,
  isHooksSchemaProtocolLoaded,
  preloadHooksSchemaProtocol,
  readDesktopHooksConfig,
  saveDesktopHooksConfig,
  validateHooksConfigDocument
} from "./settings/hooks.js";
