import type {
  DesktopSettings,
  DesktopSettingsPatch,
  ExtensionsListData,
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
  privacyOverview: {
    params: { cwd: string };
    result: PrivacyOverviewData;
  };
  usageSummary: {
    params: { cwd: string; days?: 7 | 30 | 90 };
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
      profile?: "raw" | "minimal" | "standard" | "full";
      extensionId?: string;
      enabled?: boolean;
    };
    result: ExtensionsListData;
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
