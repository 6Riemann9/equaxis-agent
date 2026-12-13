import { zhA11y } from "./a11y";
import { zhCcsChat } from "./ccs-chat";
import { zhCcsComposer } from "./ccs-composer";
import { zhChat } from "./chat";
import { zhChatTools } from "./chat-tools";
import { zhCommon } from "./common";
import { zhDiagnostics } from "./diagnostics";
import { zhEvalBench } from "./eval-bench";
import { zhHooks } from "./hooks";
import { zhM18NetworkSsh } from "./m18-network-ssh";
import { zhM19Ecosystem } from "./m19-ecosystem";
import { zhPa } from "./pa";
import { zhPreview } from "./preview";
import { zhProjects } from "./projects";
import { zhSettings } from "./settings";
import { zhSxSettings } from "./sx-settings";
import { zhSxSidebar } from "./sx-sidebar";
import { zhVmModals } from "./vm-modals";
import { zhVmViews } from "./vm-views";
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
  ...zhM18NetworkSsh,
  ...zhM19Ecosystem,
  ...zhPa,
  ...zhSettings,
  ...zhSxSettings,
  ...zhSxSidebar,
  ...zhProjects,
  ...zhEvalBench,
  ...zhVmViews,
  ...zhVmModals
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
  zhM18NetworkSsh,
  zhM19Ecosystem,
  zhPa,
  zhPreview,
  zhProjects,
  zhSettings,
  zhSxSettings,
  zhSxSidebar,
  zhVmModals,
  zhVmViews,
  zhWorkspace
};
