import type {
  CrossProjectChange, CrossProjectOverview,
  DesktopSettings,
  DesktopSettingsPatch,
  ExtensionsListData,
  MarketplaceCatalogParams,
  MarketplaceCatalogResult,
  MarketplaceInstallParams,
  MarketplaceInstallResult,
  MarketplaceReviewParams,
  MarketplaceReviewResult,
  MarketplaceRollbackParams,
  MarketplaceRollbackResult,
  McpConfigData,
  McpServerEntry,
  PrivacyOverviewData,
  SettingsExportBundle,
  SettingsImportResult,
  SkillItem,
  SkillUpsertInput,
  StorageStatsData,
  UsageSummaryData,
  VoiceTranscribeInput,
  VoiceTranscribeResult
} from "../../protocol.js";

/** 全局设置、隐私与用量统计、存储管理、MCP、Skills、扩展、语音 STT 与导入导出领域 RPC 方法列表 */
export const SETTINGS_RPC_METHODS = [
  "settingsGet",
  "settingsUpdate",
  "crossProjectMemoryGet", "crossProjectMemoryUpdate", "crossProjectMemoryForget",
  "privacyOverview",
  "usageSummary",
  "storageStats",
  "storageClearCache",
  "mcpServersGet",
  "mcpServersSave",
  "skillsList",
  "skillsUpsert",
  "skillsDelete",
  "extensionsList",
  "extensionsUpdate",
  "marketplaceCatalog",
  "marketplaceReview",
  "marketplaceInstall",
  "marketplaceRollback",
  "settingsExport",
  "settingsImport",
  "settingsVoiceTranscribe"
] as const;

/** 设置与定制能力领域 RPC 参数与返回类型契约 */
export interface SettingsRpcSchema {
  settingsGet: {
    params: void;
    result: DesktopSettings;
  };
  settingsUpdate: {
    params: { patch: DesktopSettingsPatch };
    result: DesktopSettings;
  };
  crossProjectMemoryGet: { params: void; result: CrossProjectOverview };
  crossProjectMemoryUpdate: { params: CrossProjectChange; result: CrossProjectOverview };
  crossProjectMemoryForget: { params: {id:string}; result: CrossProjectOverview };
  privacyOverview: {
    params: { cwd: string; activeModel?: { provider: string; id: string } };
    result: PrivacyOverviewData;
  };
  usageSummary: {
    params: { cwd: string; days?: 7 | 30 | 90; scope?: "project" | "all" };
    result: UsageSummaryData;
  };
  storageStats: {
    params: { cwd: string };
    result: StorageStatsData;
  };
  storageClearCache: {
    params: { cwd: string; target: "logs" | "cache" };
    result: StorageStatsData;
  };
  mcpServersGet: {
    params: { cwd: string };
    result: McpConfigData;
  };
  mcpServersSave: {
    params: { cwd: string; servers: McpServerEntry[]; rawJson?: string };
    result: McpConfigData;
  };
  skillsList: {
    params: { cwd: string };
    result: SkillItem[];
  };
  skillsUpsert: {
    params: { cwd: string; skill: SkillUpsertInput };
    result: SkillItem[];
  };
  skillsDelete: {
    params: { cwd: string; filePath: string };
    result: SkillItem[];
  };
  extensionsList: {
    params: { cwd: string };
    result: ExtensionsListData;
  };
  extensionsUpdate: {
    params: {
      cwd: string;
      profile?: "raw" | "minimal" | "full";
      extensionId?: string;
      enabled?: boolean;
    };
    result: ExtensionsListData;
  };
  marketplaceCatalog: {
    params: MarketplaceCatalogParams;
    result: MarketplaceCatalogResult;
  };
  marketplaceReview: {
    params: MarketplaceReviewParams;
    result: MarketplaceReviewResult;
  };
  marketplaceInstall: {
    params: MarketplaceInstallParams;
    result: MarketplaceInstallResult;
  };
  marketplaceRollback: {
    params: MarketplaceRollbackParams;
    result: MarketplaceRollbackResult;
  };
  settingsExport: {
    params: { cwd: string; includeSessions?: boolean };
    result: SettingsExportBundle;
  };
  settingsImport: {
    params: { cwd: string; bundle: unknown };
    result: SettingsImportResult;
  };
  settingsVoiceTranscribe: {
    params: VoiceTranscribeInput;
    result: VoiceTranscribeResult;
  };
}
