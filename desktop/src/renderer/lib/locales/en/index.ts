import { enA11y } from "./a11y";
import { enCcsChat } from "./ccs-chat";
import { enCcsComposer } from "./ccs-composer";
import { enChat } from "./chat";
import { enChatTools } from "./chat-tools";
import { enCommon } from "./common";
import { enDiagnostics } from "./diagnostics";
import { enEvalBench } from "./eval-bench";
import { enHooks } from "./hooks";
import { enM18NetworkSsh } from "./m18-network-ssh";
import { enM19Ecosystem } from "./m19-ecosystem";
import { enPa } from "./pa";
import { enPreview } from "./preview";
import { enProjects } from "./projects";
import { enSettings } from "./settings";
import { enSxSettings } from "./sx-settings";
import { enSxSidebar } from "./sx-sidebar";
import { enVmModals } from "./vm-modals";
import { enVmViews } from "./vm-views";
import { enWorkspace } from "./workspace";
import type { zhMessages } from "../zh";

export const enMessages = {
  ...enCommon,
  ...enDiagnostics,
  ...enA11y,
  ...enWorkspace,
  ...enChat,
  ...enCcsChat,
  ...enCcsComposer,
  ...enChatTools,
  ...enPreview,
  ...enHooks,
  ...enM18NetworkSsh,
  ...enM19Ecosystem,
  ...enPa,
  ...enSettings,
  ...enSxSettings,
  ...enSxSidebar,
  ...enProjects,
  ...enEvalBench,
  ...enVmViews,
  ...enVmModals
} as const satisfies Record<keyof typeof zhMessages, string>;

export {
  enA11y,
  enCcsChat,
  enCcsComposer,
  enChat,
  enChatTools,
  enCommon,
  enDiagnostics,
  enEvalBench,
  enHooks,
  enM18NetworkSsh,
  enM19Ecosystem,
  enPa,
  enPreview,
  enProjects,
  enSettings,
  enSxSettings,
  enSxSidebar,
  enVmModals,
  enVmViews,
  enWorkspace
};
