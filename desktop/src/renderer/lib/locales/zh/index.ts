import { zhA11y } from "./a11y";
import { zhCcsChat } from "./ccs-chat";
import { zhCcsComposer } from "./ccs-composer";
import { zhChat } from "./chat";
import { zhChatTools } from "./chat-tools";
import { zhCommon } from "./common";
import { zhDiagnostics } from "./diagnostics";
import { zhEvalBench } from "./eval-bench";
import { zhHooks } from "./hooks";
import { zhPreview } from "./preview";
import { zhProjects } from "./projects";
import { zhSettings } from "./settings";
import { zhWorkspace } from "./workspace";

export const zhMessages = {
  ...zhCommon,
  ...zhDiagnostics,
  ...zhA11y,
  ...zhWorkspace,
  ...zhChat,
  ...zhCcsChat,
  ...zhCcsComposer,
  ...zhChatTools,
  ...zhPreview,
  ...zhHooks,
  ...zhSettings,
  ...zhProjects,
  ...zhEvalBench
} as const;

export {
  zhA11y,
  zhCcsChat,
  zhCcsComposer,
  zhChat,
  zhChatTools,
  zhCommon,
  zhDiagnostics,
  zhEvalBench,
  zhHooks,
  zhPreview,
  zhProjects,
  zhSettings,
  zhWorkspace
};
