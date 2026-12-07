/**
 * 已注册项目与项目级配置覆写协议类型。
 */

import type {
  PermissionMode,
  ReliabilityMode,
  RuntimeProfileId,
  WorktreeLocationMode
} from "./governance.js";
import type { ModelDescriptor } from "./models.js";

export interface RegisteredProjectItem {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  lastOpenedAt: number;
  addedAt: number;
  exists: boolean;
  hasEquaxisConfig: boolean;
  hasPiSettings: boolean;
  sessionCount: number;
}

export type ExternalEditPolicy = "prompt" | "auto" | "deny";

export interface ProjectEnvEntry {
  key: string;
  value: string;
}

export interface ProjectConfigData {
  projectPath: string;
  exists: boolean;
  equaxisConfigPath: string;
  piSettingsPath: string;
  hasEquaxisConfig: boolean;
  hasPiSettings: boolean;
  instructions: string;
  defaultProvider: string;
  defaultModel: string;
  effectiveDefaultProvider?: string;
  effectiveDefaultModel?: string;
  effectiveDefaultSource?: "project" | "global" | "none";
  defaultPermissionMode: PermissionMode | "";
  runtimeProfile: RuntimeProfileId;
  reliabilityMode: ReliabilityMode;
  externalEditPolicy?: ExternalEditPolicy;
  externalEditRoots?: string[];
  worktreeEnabled: boolean;
  worktreeLocation: WorktreeLocationMode;
  env: ProjectEnvEntry[];
  availableModels: ModelDescriptor[];
  validationError?: string;
}

export interface ProjectConfigPatch {
  instructions?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultPermissionMode?: PermissionMode | "";
  runtimeProfile?: RuntimeProfileId;
  reliabilityMode?: ReliabilityMode;
  externalEditPolicy?: ExternalEditPolicy;
  externalEditRoots?: string[];
  worktreeEnabled?: boolean;
  worktreeLocation?: WorktreeLocationMode;
  env?: ProjectEnvEntry[];
}
