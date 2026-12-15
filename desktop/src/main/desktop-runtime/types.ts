import type {
  DesktopSettings,
  VoiceTranscribeInput,
  VoiceTranscribeResult
} from "../../shared/protocol.js";
import type { AutoUpdaterOptions } from "../auto-updater.js";
import type { UpdaterInstallDeps } from "../updater-installer.js";
import type { SideChatCliRunner } from "../desktop-extras.js";
import type { HubDaemonClient } from "../hub-daemon-client.js";
import type { NotificationDispatchDeps } from "../notifications-service.js";
import type { PrExecImpl, PrService } from "../pr-service.js";
import type {
  CaptureWorktreePatchHook,
  ScheduleExecutionContext,
  ScheduleExecutionResult
} from "../schedule-runner.js";
import type { TeleportService } from "../teleport-service.js";
import type { CompanionWorkerManagerOptions } from "../companion-worker-manager.js";
import type { StartupTracer } from "../startup-trace.js";
import type { EvalBenchLiveRunner, ModelCompareRunner } from "../model-eval-service.js";
import type { SshWorkspaceTransport } from "../ssh-workspace-manager.js";
import type { VoiceSttDeps } from "../voice-stt-service.js";
import type { NodeSqliteModule } from "../session-index.js";

export type EquaxisAutoUpdaterOptions = AutoUpdaterOptions;

export interface DesktopRuntimeOptions {
  desktopRoot?: string;
  repoRoot?: string;
  defaultCwd?: string;
  pickDirectoryImpl?: () => Promise<string | null>;
  uiStateFile?: string;
  sshConfigFile?: string;
  schedulesFile?: string;
  scheduleRunsFile?: string;
  connectorPoliciesFile?: string;
  settingsFile?: string;
  hooksGlobalFile?: string;
  mcpServersFile?: string;
  userSkillsDir?: string;
  piAgentHomeDir?: string;
  projectsFile?: string;
  scratchSessionsDir?: string;
  onSettingsChanged?: (settings: DesktopSettings) => void;
  isWindowFocused?: () => boolean;
  showNativeNotification?: NotificationDispatchDeps["showNativeNotification"];
  flashAttention?: () => void;
  notificationFetchImpl?: typeof fetch;
  voiceSttDeps?: VoiceSttDeps;
  voiceTranscribeImpl?: (
    input: VoiceTranscribeInput,
    voiceSettings: NonNullable<DesktopSettings["voice"]>
  ) => Promise<VoiceTranscribeResult>;
  appVersion?: string;
  agentCliPath?: string;
  hubClient?: HubDaemonClient;
  eventBufferSize?: number;
  browserControllerOptions?: Record<string, unknown>;
  sideChatCliRunner?: SideChatCliRunner;
  scheduleRunnerExecutor?: (
    context: ScheduleExecutionContext
  ) => Promise<void | ScheduleExecutionResult>;
  scheduleCaptureWorktreePatch?: CaptureWorktreePatchHook;
  autoStartScheduleRunner?: boolean;
  prExecImpl?: PrExecImpl;
  prService?: PrService;
  teleportStateDir?: string;
  teleportService?: TeleportService;
  autoUpdaterOptions?: Partial<EquaxisAutoUpdaterOptions>;
  updaterInstallDeps?: UpdaterInstallDeps;
  sessionIndexDbPath?: string;
  sessionIndexSqliteLoader?: () => NodeSqliteModule | null;
  sessionIndexWorkerPath?: string;
  autoStartSessionIndexWatcher?: boolean;
  autoStartCompanionWorker?: boolean;
  autoStartPaFleet?: boolean;
  paHomeDir?: string;
  companionWorkerOptions?: Partial<CompanionWorkerManagerOptions>;
  startupTracer?: StartupTracer;
  modelCompareRunner?: ModelCompareRunner;
  evalBenchLiveRunner?: EvalBenchLiveRunner;
  otlpFetchImpl?: typeof fetch;
  sshWorkspaceTransport?: SshWorkspaceTransport;
}
